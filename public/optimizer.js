/* =============================================================================
   PitchIQ — squad optimiser
   -----------------------------------------------------------------------------
   Picks the 15 that maximise expected points over the whole horizon, gameweek
   by gameweek — not one blurred average gameweek. For every candidate squad and
   every gameweek it re-solves:

     · the best legal XI (all 12 formations, exact, via prefix sums)
     · the captain, valued as E[captain] + P(captain misses) × E[vice]
     · auto-subs: bench points weighted by the probability that enough starters
       fail to appear, from a Poisson approximation of the number of no-shows

   so a squad whose defenders blank in GW3 but haul in GW4 is valued correctly,
   doubles and blanks are handled, and a genuinely playing bench is rewarded
   instead of being priced with a flat fudge factor.

   Search: exact per-position knapsack DP seeds (club limits repaired
   afterwards) + greedy value seeds → multi-restart simulated annealing with
   single swaps, double swaps and ruin-and-recreate moves → deterministic
   full-neighbourhood polish until no single swap improves the squad.

   The search is deterministic: the "randomness" comes from a seeded PRNG, so
   the same data and settings always produce the same squad. It is also
   incumbent-aware — pass the squad you already own and it becomes a seed, and
   the result only replaces it when the gain clears a hysteresis threshold.
   Between them, opening the app twice never reshuffles your team over a
   fraction of a point of search noise.
   ========================================================================== */

'use strict';

const Optimizer = (() => {
  const QUOTA = { 1: 2, 2: 5, 3: 5, 4: 3 };
  const MAX_PER_CLUB = 3;
  const SQUAD_SIZE = 15;
  const MISS_DAMP = 0.4;   // share of projected non-appearances that are genuine surprises

  // Risk is applied through the shape of each gameweek's distribution, not its
  // standard deviation: sd rewards "might not play at all" volatility, which is
  // how naive ceiling-chasers end up drafting backup goalkeepers. Upside is
  // q85 − mean and downside is mean − q15, both of which collapse to ~0 for a
  // player who probably isn't on the pitch.
  const RISK = {
    safe: { up: 0, down: -0.35, stack: -0.14 },
    balanced: { up: 0, down: 0, stack: 0 },
    aggressive: { up: 0.30, down: 0, stack: 0.12 },
  };

  // Runtime config for the hot loop. `stack` prices in the correlation the
  // linear objective can't see: two defenders from one club share a single
  // clean sheet, so a stack is the same expected points with fatter tails —
  // punished when playing safe, rewarded when chasing a rank climb.
  const cfg = { stack: 0 };
  const teamCount = new Int8Array(64);

  /* ---------------- deterministic randomness ----------------
     mulberry32: same seed → same stream → same squad, every single load. */
  let rngState = 1;
  function seedRng(seed) { rngState = (seed >>> 0) || 1; }
  function rnd() {
    rngState |= 0; rngState = (rngState + 0x6D2B79F5) | 0;
    let t = Math.imul(rngState ^ (rngState >>> 15), 1 | rngState);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  const rndInt = (n) => Math.floor(rnd() * n) % n;

  /* ---------------- candidate preparation ---------------- */
  function prepare(opts) {
    const { players, gws, risk = 'balanced', ownershipTilt = 0, fitOnly = true, bans = new Set(), locks = new Set() } = opts;
    const G = Math.max(gws.length, 1);
    const riskK = RISK[risk] || RISK.balanced;

    const cands = [];
    for (const p of players) {
      if (bans.has(p.id)) continue;
      const locked = locks.has(p.id);
      if (!locked) {
        if (fitOnly && p.flagged) continue;
        if (!fitOnly && p.avail < 0.5) continue;
        if (p.pPlay < 0.08) continue;               // fifth-choice bodies are noise
      }
      const tilt = 1 - ownershipTilt * 0.22 * Math.min(p.own / 40, 1.8);
      const ev = new Float64Array(G);
      const mu = new Float64Array(G);
      for (let g = 0; g < G; g++) {
        const mean = p.gwMean[g];
        mu[g] = mean;
        let adj = mean;
        if (riskK.up || riskK.down) {
          const d = p.gwPmf[g];
          const up = Math.max(Engine.pmf.quantile(d, 0.85) - mean, 0);
          const down = Math.max(mean - Engine.pmf.quantile(d, 0.15), 0);
          adj = mean + riskK.up * up + riskK.down * down;
        }
        ev[g] = Math.max(adj * tilt, 0);
      }
      cands.push({
        p, id: p.id, pos: p.pos, team: p.team, cost: p.cost, locked,
        ev, mu, evSum: ev.reduce((s, v) => s + v, 0), muSum: mu.reduce((s, v) => s + v, 0),
        pPlay: p.pPlay,
      });
    }

    // keep the pool tight enough that annealing actually explores it: the best
    // by projection, the best by value, and the cheapest legal fillers
    const pool = [];
    const seen = new Set();
    const take = (list, n) => {
      for (const c of list.slice(0, n)) if (!seen.has(c.id)) { seen.add(c.id); pool.push(c); }
    };
    for (let pos = 1; pos <= 4; pos++) {
      const byPos = cands.filter((c) => c.pos === pos);
      take(byPos.slice().sort((a, b) => b.evSum - a.evSum), pos === 1 ? 22 : 44);
      take(byPos.slice().sort((a, b) => b.evSum / b.cost - a.evSum / a.cost), 18);
      take(byPos.slice().sort((a, b) => a.cost - b.cost || b.evSum - a.evSum), 8);
    }
    for (const c of cands) if (c.locked && !seen.has(c.id)) { seen.add(c.id); pool.push(c); }
    return { pool, G, cands };
  }

  /* ---------------- objective ----------------
     Scratch arrays are module-level so the hot loop never allocates. */
  const buf = {
    pl: [[], [], [], [], []],
    pre: [new Float64Array(6), new Float64Array(6), new Float64Array(6), new Float64Array(6), new Float64Array(6)],
    bench: new Array(8),
  };

  function evaluate(squad, G, detail) {
    let total = 0;
    const plan = detail ? [] : null;

    for (let g = 0; g < G; g++) {
      // bucket by position, insertion-sorted by this gameweek's expected points
      for (let pos = 1; pos <= 4; pos++) buf.pl[pos].length = 0;
      for (let i = 0; i < squad.length; i++) {
        const c = squad[i];
        const list = buf.pl[c.pos];
        const v = c.ev[g];
        let j = list.length;
        while (j > 0 && list[j - 1].ev[g] < v) { list[j] = list[j - 1]; j--; }
        list[j] = c;
      }
      for (let pos = 1; pos <= 4; pos++) {
        const list = buf.pl[pos], pre = buf.pre[pos];
        pre[0] = 0;
        for (let i = 0; i < list.length; i++) pre[i + 1] = pre[i] + list[i].ev[g];
      }

      // exact best XI over every legal formation
      let bestTotal = -Infinity, bd = 3, bm = 4, bf = 3;
      const nd = buf.pl[2].length, nm = buf.pl[3].length, nf = buf.pl[4].length;
      for (let d = 3; d <= 5; d++) {
        if (d > nd) break;
        for (let mi = 2; mi <= 5; mi++) {
          if (mi > nm) break;
          const f = 10 - d - mi;
          if (f < 1 || f > 3 || f > nf) continue;
          const t = buf.pre[1][1] + buf.pre[2][d] + buf.pre[3][mi] + buf.pre[4][f];
          if (t > bestTotal) { bestTotal = t; bd = d; bm = mi; bf = f; }
        }
      }
      if (bestTotal === -Infinity) return detail ? null : -1e9;

      // captain: doubles unless he doesn't appear, in which case the vice does
      let cap = null, vice = null;
      const scan = (c) => {
        if (!cap || c.ev[g] > cap.ev[g]) { vice = cap; cap = c; }
        else if (!vice || c.ev[g] > vice.ev[g]) vice = c;
      };
      scan(buf.pl[1][0]);
      for (let i = 0; i < bd; i++) scan(buf.pl[2][i]);
      for (let i = 0; i < bm; i++) scan(buf.pl[3][i]);
      for (let i = 0; i < bf; i++) scan(buf.pl[4][i]);
      const capExtra = cap.ev[g] + (1 - cap.pPlay) * (vice ? vice.ev[g] : 0);

      // Auto-subs: expected no-shows in the XI drive how often the bench plays.
      // P(no appearance) is damped because most of a season-average starter's
      // missed weeks are known before the deadline — you'd have benched or
      // transferred him — so only the surprises actually trigger a sub.
      let misses = (1 - buf.pl[1][0].pPlay) * MISS_DAMP;
      for (let i = 0; i < bd; i++) misses += (1 - buf.pl[2][i].pPlay) * MISS_DAMP;
      for (let i = 0; i < bm; i++) misses += (1 - buf.pl[3][i].pPlay) * MISS_DAMP;
      for (let i = 0; i < bf; i++) misses += (1 - buf.pl[4][i].pPlay) * MISS_DAMP;

      // bench, best first — insertion-sorted into a reused buffer so the hot
      // loop stays allocation-free
      const benchOut = buf.bench;
      let bn = 0;
      const pushBench = (c) => {
        let j = bn++;
        const v = c.ev[g];
        while (j > 0 && benchOut[j - 1].ev[g] < v) { benchOut[j] = benchOut[j - 1]; j--; }
        benchOut[j] = c;
      };
      for (let i = bd; i < nd; i++) pushBench(buf.pl[2][i]);
      for (let i = bm; i < nm; i++) pushBench(buf.pl[3][i]);
      for (let i = bf; i < nf; i++) pushBench(buf.pl[4][i]);

      // P(at least j outfield no-shows) ≈ Poisson tail of the expected count
      let benchVal = 0, benchMu = 0;
      let cum = Math.exp(-misses), term = cum;
      for (let j = 0; j < bn; j++) {
        const pAtLeast = Math.min(Math.max(1 - cum, 0), 1);
        benchVal += benchOut[j].ev[g] * pAtLeast;
        benchMu += benchOut[j].mu[g] * pAtLeast;
        term *= misses / (j + 1);
        cum += term;
      }
      const benchGk = buf.pl[1][1];
      if (benchGk) {
        const pGkIn = 1 - buf.pl[1][0].pPlay;
        benchVal += benchGk.ev[g] * pGkIn;
        benchMu += benchGk.mu[g] * pGkIn;
      }

      let stackAdj = 0;
      if (cfg.stack) {
        teamCount.fill(0);
        const bump = (c) => { const n = ++teamCount[c.team & 63]; if (n > 1) stackAdj += cfg.stack * (n - 1); };
        bump(buf.pl[1][0]);
        for (let i = 0; i < bd; i++) bump(buf.pl[2][i]);
      }

      total += bestTotal + capExtra + benchVal + stackAdj;

      if (detail) {
        // the search optimises risk-adjusted points; what we report is the
        // honest expectation of the squad it landed on
        const xi = [buf.pl[1][0], ...buf.pl[2].slice(0, bd), ...buf.pl[3].slice(0, bm), ...buf.pl[4].slice(0, bf)];
        const xiMu = xi.reduce((s, c) => s + c.mu[g], 0);
        const capMu = cap.mu[g] + (1 - cap.pPlay) * (vice ? vice.mu[g] : 0);
        plan.push({
          gw: g, xi,
          bench: [benchGk, ...benchOut.slice(0, bn)].filter(Boolean),
          formation: `${bd}-${bm}-${bf}`,
          captain: cap, vice,
          xiPts: xiMu, capExtra: capMu, benchVal: benchMu,
          benchFull: benchOut.slice(0, bn).reduce((s, c) => s + c.mu[g], 0) + (benchGk ? benchGk.mu[g] : 0),
          expected: xiMu + capMu,
          misses,
        });
      }
    }
    return detail ? { total, plan } : total;
  }

  /* ---------------- feasibility ---------------- */
  function costOf(squad) {
    let c = 0;
    for (const p of squad) c += p.cost;
    return c;
  }
  function clubOk(squad) {
    const clubs = new Map();
    for (const p of squad) {
      const n = (clubs.get(p.team) || 0) + 1;
      if (n > MAX_PER_CLUB) return false;
      clubs.set(p.team, n);
    }
    return true;
  }
  const feasible = (squad, budget) => costOf(squad) <= budget && clubOk(squad);

  /* ---------------- seed 1: exact per-position knapsack DP ----------------
     Maximises the raw sum of expected points subject to price and quota, one
     position at a time, then combines the four tables over the budget split.
     Club limits are ignored here and repaired afterwards — they bind rarely
     enough that a repair pass plus annealing cleans it up. */
  function knapsackSeed(pool, budget, quotas, weights) {
    const STEP = 5;                                    // prices move in £0.5m
    const B = Math.floor(budget / STEP);
    const tables = {};
    for (let pos = 1; pos <= 4; pos++) {
      const need = quotas[pos];
      if (need === 0) { tables[pos] = { val: [new Float64Array(B + 1)], pick: [new Int32Array(B + 1).fill(-1)] }; continue; }
      const list = pool.filter((c) => c.pos === pos);
      const val = [], pick = [];
      for (let k = 0; k <= need; k++) {
        val.push(new Float64Array(B + 1).fill(-Infinity));
        pick.push(new Int32Array(B + 1).fill(-1));
      }
      val[0].fill(0);
      for (let i = 0; i < list.length; i++) {
        const c = list[i], ci = Math.round(c.cost / STEP);
        const w = c.evSum * (weights ? weights[pos] : 1);
        for (let k = need; k >= 1; k--) {
          const cur = val[k], prev = val[k - 1], pk = pick[k];
          for (let b = B; b >= ci; b--) {
            const alt = prev[b - ci];
            if (alt === -Infinity) continue;
            if (alt + w > cur[b]) { cur[b] = alt + w; pk[b] = i; }
          }
        }
      }
      // make each row monotone in budget so combining can read "cost ≤ b"
      tables[pos] = { val, pick, list, need };
    }

    // combine the four position tables over every split of the budget
    let combined = tables[1].val[quotas[1]].slice();
    const splits = [];
    for (let pos = 2; pos <= 4; pos++) {
      const next = new Float64Array(B + 1).fill(-Infinity);
      const at = new Int32Array(B + 1).fill(-1);
      const row = tables[pos].val[quotas[pos]];
      for (let b = 0; b <= B; b++) {
        let best = -Infinity, bestJ = -1;
        for (let j = 0; j <= b; j++) {
          const a = combined[j];
          if (a === -Infinity) continue;
          const c = row[b - j];
          if (c === -Infinity) continue;
          if (a + c > best) { best = a + c; bestJ = j; }
        }
        next[b] = best; at[b] = bestJ;
      }
      combined = next;
      splits.push(at);
    }
    let bestB = 0;
    for (let b = 0; b <= B; b++) if (combined[b] > combined[bestB]) bestB = b;
    if (combined[bestB] === -Infinity) return null;

    // walk the splits back out
    const budgets = { 1: 0, 2: 0, 3: 0, 4: 0 };
    let rem = bestB;
    for (let pos = 4; pos >= 2; pos--) {
      const at = splits[pos - 2];
      const j = at[rem];
      if (j < 0) return null;
      budgets[pos] = rem - j;
      rem = j;
    }
    budgets[1] = rem;

    const squad = [];
    for (let pos = 1; pos <= 4; pos++) {
      const t = tables[pos];
      if (!t.list) continue;
      let k = quotas[pos], b = budgets[pos];
      while (k > 0) {
        const i = t.pick[k][b];
        if (i < 0) return null;
        const c = t.list[i];
        squad.push(c);
        b -= Math.round(c.cost / STEP);
        k--;
      }
    }
    // knapsack back-pointers can occasionally reconstruct a duplicate; the seed
    // is only a starting point, so verify and discard rather than repair
    const ids = new Set(squad.map((c) => c.id));
    if (ids.size !== SQUAD_SIZE || squad.length !== SQUAD_SIZE) return null;
    for (let pos = 1; pos <= 4; pos++)
      if (squad.filter((c) => c.pos === pos).length !== quotas[pos]) return null;
    return costOf(squad) <= budget ? squad : null;
  }

  // swap out the cheapest-value offenders until no club has more than three
  function repairClubs(squad, pool, budget) {
    const out = squad.slice();
    for (let guard = 0; guard < 30; guard++) {
      const clubs = new Map();
      for (const c of out) clubs.set(c.team, (clubs.get(c.team) || 0) + 1);
      let bad = null;
      for (const [team, n] of clubs) if (n > MAX_PER_CLUB) { bad = team; break; }
      if (bad == null) return out;
      const offenders = out.filter((c) => c.team === bad && !c.locked).sort((a, b) => a.evSum - b.evSum);
      if (!offenders.length) return null;
      const victim = offenders[0];
      const idx = out.indexOf(victim);
      const spare = budget - costOf(out) + victim.cost;
      const replacement = pool
        .filter((c) => c.pos === victim.pos && c.cost <= spare && !out.includes(c) && (clubs.get(c.team) || 0) < MAX_PER_CLUB)
        .sort((a, b) => b.evSum - a.evSum)[0];
      if (!replacement) return null;
      out[idx] = replacement;
    }
    return null;
  }

  /* ---------------- seed 2: randomised greedy on value ---------------- */
  function greedySeed(pool, budget, locked, jitter) {
    const squad = locked.slice();
    const clubs = new Map();
    for (const c of squad) clubs.set(c.team, (clubs.get(c.team) || 0) + 1);
    const need = { ...QUOTA };
    for (const c of squad) need[c.pos]--;

    const byPos = {};
    for (let pos = 1; pos <= 4; pos++) {
      byPos[pos] = pool
        .filter((c) => c.pos === pos && !squad.includes(c))
        .sort((a, b) => b.evSum - a.evSum);
    }
    const cheapestRest = (needs, taken) => {
      let sum = 0;
      for (let pos = 1; pos <= 4; pos++) {
        if (needs[pos] <= 0) continue;
        const rest = byPos[pos].filter((c) => !taken.has(c)).sort((a, b) => a.cost - b.cost);
        for (let i = 0; i < needs[pos]; i++) sum += rest[i] ? rest[i].cost : 9999;
      }
      return sum;
    };

    const order = [];
    for (let pos = 1; pos <= 4; pos++) for (let i = 0; i < need[pos]; i++) order.push(pos);
    order.sort((a, b) => (a === 1 ? -1 : b === 1 ? 1 : 0));   // keepers first, they are cheapest to fix

    const taken = new Set(squad);
    for (const pos of order) {
      let placed = false;
      for (const c of byPos[pos]) {
        if (taken.has(c)) continue;
        if ((clubs.get(c.team) || 0) >= MAX_PER_CLUB) continue;
        if (jitter && rnd() < 0.3) continue;
        need[pos]--;
        const rest = cheapestRest(need, new Set([...taken, c]));
        need[pos]++;
        if (costOf(squad) + c.cost + rest <= budget) {
          squad.push(c); taken.add(c);
          clubs.set(c.team, (clubs.get(c.team) || 0) + 1);
          need[pos]--;
          placed = true;
          break;
        }
      }
      if (!placed) return null;
    }
    return squad.length === SQUAD_SIZE ? squad : null;
  }

  /* ---------------- local search ---------------- */
  function polish(squad, pool, budget, G) {
    let best = squad.slice();
    let bestScore = evaluate(best, G);
    let improved = true;
    let rounds = 0;
    while (improved && rounds++ < 6) {
      improved = false;
      for (let i = 0; i < SQUAD_SIZE; i++) {
        if (best[i].locked) continue;
        const cur = best[i];
        for (const cand of pool) {
          if (cand.pos !== cur.pos || cand === cur) continue;
          if (best.includes(cand)) continue;
          const trial = best.slice();
          trial[i] = cand;
          if (!feasible(trial, budget)) continue;
          const s = evaluate(trial, G);
          if (s > bestScore + 1e-9) { best = trial; bestScore = s; improved = true; }
        }
      }
    }
    return { squad: best, score: bestScore };
  }

  function anneal(seed, pool, budget, G, iters) {
    const byPos = { 1: [], 2: [], 3: [], 4: [] };
    for (const c of pool) byPos[c.pos].push(c);

    let squad = seed.slice();
    let score = evaluate(squad, G);
    let best = squad.slice(), bestScore = score;

    for (let it = 0; it < iters; it++) {
      const T = 2.2 * Math.pow(1 - it / iters, 1.6) + 0.03;
      let next;

      const r = rnd();
      if (r < 0.55) {
        // single swap
        next = squad.slice();
        const i = rndInt(SQUAD_SIZE);
        if (next[i].locked) continue;
        const list = byPos[next[i].pos];
        const inc = list[rndInt(list.length)];
        if (squad.includes(inc)) continue;
        next[i] = inc;
      } else if (r < 0.88) {
        // double swap — lets the search fund an upgrade by downgrading elsewhere
        next = squad.slice();
        const i = rndInt(SQUAD_SIZE);
        let j = rndInt(SQUAD_SIZE);
        if (i === j) j = (j + 1) % SQUAD_SIZE;
        if (next[i].locked || next[j].locked) continue;
        const li = byPos[next[i].pos], lj = byPos[next[j].pos];
        const a = li[rndInt(li.length)];
        const b = lj[rndInt(lj.length)];
        if (a === b || squad.includes(a) || squad.includes(b)) continue;
        next[i] = a; next[j] = b;
      } else {
        // ruin & recreate: tear out three players and rebuild greedily
        next = squad.slice();
        const drop = [];
        for (let k = 0; k < 3; k++) {
          const i = rndInt(SQUAD_SIZE);
          if (next[i].locked || drop.includes(i)) continue;
          drop.push(i);
        }
        if (!drop.length) continue;
        const kept = next.filter((_, i) => !drop.includes(i));
        let spare = budget - costOf(kept);
        const clubs = new Map();
        for (const c of kept) clubs.set(c.team, (clubs.get(c.team) || 0) + 1);
        let ok = true;
        let toFill = drop.length;
        for (const i of drop) {
          const pos = next[i].pos;
          const reserve = 40 * (toFill - 1);        // leave enough for the remaining slots
          const opts = byPos[pos].filter(
            (c) => !kept.includes(c) && (clubs.get(c.team) || 0) < MAX_PER_CLUB && c.cost <= spare - reserve
          );
          toFill--;
          if (!opts.length) { ok = false; break; }
          // sample from the top of the value distribution rather than the very best
          const ranked = opts.sort((a, b) => b.evSum - a.evSum).slice(0, 12);
          const pickC = ranked[rndInt(ranked.length)];
          next[i] = pickC;
          kept.push(pickC);
          spare -= pickC.cost;
          clubs.set(pickC.team, (clubs.get(pickC.team) || 0) + 1);
        }
        if (!ok) continue;
      }

      if (!feasible(next, budget)) continue;
      const ns = evaluate(next, G);
      const d = ns - score;
      if (d > 0 || rnd() < Math.exp(d / T)) {
        squad = next; score = ns;
        if (ns > bestScore) { best = squad.slice(); bestScore = ns; }
      }
    }
    return { squad: best, score: bestScore };
  }

  /* ---------------- entry point ---------------- */
  function optimize(opts) {
    const { pool, G } = prepare(opts);
    cfg.stack = (RISK[opts.risk] || RISK.balanced).stack;
    seedRng(opts.seed || 1);
    const budget = Math.round(opts.budget * 10);
    const locked = pool.filter((c) => c.locked);

    // the squad you already have, if it is still legal under today's prices,
    // quotas and club limits — it seeds the search and gets right of first refusal
    const incumbent = buildIncumbent(opts.incumbent, pool, budget);

    // Nothing has changed that could move the squad, so don't search at all —
    // just re-plan the saved 15 against the fresh projections. This is the
    // startup path, and it costs microseconds instead of a quarter second.
    if (incumbent && opts.planOnly) {
      const det = evaluate(incumbent, G, true);
      if (det) {
        const out = finish(incumbent, det, evaluate(incumbent, G), pool, opts, incumbent, true);
        out.replanned = true;      // re-planned, not re-searched
        return out;
      }
    }

    // locks must themselves be legal
    const lockCost = costOf(locked);
    const lockQuotaOk = [1, 2, 3, 4].every((pos) => locked.filter((c) => c.pos === pos).length <= QUOTA[pos]);
    if (locked.length > SQUAD_SIZE || lockCost > budget || !lockQuotaOk || !clubOk(locked))
      return { error: 'Your locked players break the squad rules (quota, budget or 3-per-club).' };

    const seeds = [];
    if (incumbent) seeds.push(incumbent);
    if (!locked.length) {
      // DP seeds: one plain, a couple tilted toward starters so the bench doesn't
      // eat the budget the XI needs
      const tilts = [null, { 1: 0.7, 2: 1, 3: 1.05, 4: 1 }, { 1: 0.55, 2: 0.95, 3: 1.1, 4: 1.05 }];
      for (const w of tilts) {
        const raw = knapsackSeed(pool, budget, QUOTA, w);
        if (!raw) continue;
        const fixed = clubOk(raw) ? raw : repairClubs(raw, pool, budget);
        if (fixed && fixed.length === SQUAD_SIZE && feasible(fixed, budget)) seeds.push(fixed);
      }
    }
    for (let i = 0; i < 4; i++) {
      const s = greedySeed(pool, budget, locked, i > 0);
      if (s && feasible(s, budget)) seeds.push(s);
    }
    if (!seeds.length) return { error: 'No feasible squad — raise the budget, relax the locks, or allow flagged players.' };

    // Anneal only the most promising basins. Seeds are cheap to score, annealing
    // is not, and starting from an incumbent or a knapsack seed means the search
    // begins close enough that four restarts add nothing a polish pass won't.
    const scored = seeds.map((s) => ({ squad: s, score: evaluate(s, G) })).sort((a, b) => b.score - a.score);
    const iters = Math.round((opts.effort || 1) * (incumbent ? 9000 : G <= 1 ? 30000 : G <= 3 ? 22000 : 15000));
    const runs = scored.slice(0, 3).map((s) => anneal(s.squad, pool, budget, G, iters))
      .sort((a, b) => b.score - a.score);
    // polish the best basins — annealing lands close, the deterministic
    // full-neighbourhood sweep is what squeezes out the last point
    let finished = null;
    for (const run of runs.slice(0, 2)) {
      const p = polish(run.squad, pool, budget, G);
      if (!finished || p.score > finished.score) finished = p;
    }
    if (!finished) return { error: 'No feasible squad — raise the budget, relax the locks, or allow flagged players.' };

    // Hysteresis: a squad you already own only gets torn up for a real gain, not
    // for the last fraction of a point of search noise. Without this, a price
    // change or a rounding difference reshuffles the team on every load.
    let kept = false, gap = null;
    if (incumbent && !opts.forceFresh) {
      const incScore = evaluate(incumbent, G);
      const threshold = opts.hysteresis != null ? opts.hysteresis : 0.6 + 0.25 * G;
      gap = finished.score - incScore;
      if (gap <= threshold) {
        finished = { squad: incumbent, score: incScore };
        kept = true;
      }
    }

    const det = evaluate(finished.squad, G, true);
    if (!det) return { error: 'No legal starting XI could be formed from the candidate pool.' };
    return finish(finished.squad, det, finished.score, pool, opts, incumbent, kept, gap);
  }

  function finish(squadCands, det, score, pool, opts, incumbent, kept, gap) {
    const plan = det.plan.map((row, i) => ({
      ...row,
      gw: opts.gws[i],
      xi: row.xi.map((c) => c.p),
      bench: row.bench.map((c) => c.p),
      captain: row.captain.p,
      vice: row.vice ? row.vice.p : null,
    }));
    const squad = squadCands.map((c) => c.p);

    // chip windows fall straight out of the per-gameweek plan — triple captain
    // wants the best single captain week, bench boost the fullest bench
    const chips = {
      tripleCaptain: plan.reduce((b, r) => (!b || r.capExtra > b.capExtra ? r : b), null),
      benchBoost: plan.reduce((b, r) => (!b || r.benchFull > b.benchFull ? r : b), null),
    };
    const incumbentIds = incumbent ? new Set(incumbent.map((c) => c.id)) : null;
    return {
      squad, plan, chips, kept: !!kept, score,
      cost: costOf(squadCands),
      hadIncumbent: !!incumbent,
      forgoneGain: gap != null ? gap : null,
      changes: incumbentIds ? squad.filter((p) => !incumbentIds.has(p.id)).length : null,
      poolSize: pool.length,
      totalProjected: plan.reduce((s, r) => s + r.expected, 0),
      benchProjected: plan.reduce((s, r) => s + r.benchVal, 0),
    };
  }

  /* Rebuild a saved squad against today's candidate objects. Returns null the
     moment it no longer stands up — a player left the league, prices moved it
     over budget, a lock or exclusion now contradicts it — which is exactly when
     the squad *should* be re-optimised rather than preserved. */
  function buildIncumbent(ids, pool, budget) {
    if (!ids || ids.length !== SQUAD_SIZE) return null;
    const byId = new Map(pool.map((c) => [c.id, c]));
    const squad = [];
    for (const id of ids) {
      const c = byId.get(id);
      if (!c) return null;
      squad.push(c);
    }
    if (new Set(ids).size !== SQUAD_SIZE) return null;
    for (let pos = 1; pos <= 4; pos++)
      if (squad.filter((c) => c.pos === pos).length !== QUOTA[pos]) return null;
    if (!feasible(squad, budget)) return null;
    for (const c of pool) if (c.locked && !squad.includes(c)) return null;
    return squad;
  }

  return { optimize, evaluate, buildIncumbent, QUOTA, MAX_PER_CLUB, RISK };
})();

if (typeof module !== 'undefined') module.exports = Optimizer;
