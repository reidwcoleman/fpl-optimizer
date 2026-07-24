/* =============================================================================
   PitchIQ — projection engine
   -----------------------------------------------------------------------------
   Produces, for every player and every fixture in the horizon, a full
   probability mass function over FPL points — not just a mean. Everything the
   app shows (mean, ceiling, floor, haul odds, captaincy edge) and everything
   the optimiser maximises is read off those distributions.

   Layers, in order:

   1. SEASON MERGE      multi-season history (element-summary/history_past) is
                        merged with the live bootstrap season, de-duplicated,
                        and weighted by recency.
   2. RATE ESTIMATION   per-90 rates via empirical-Bayes shrinkage toward
                        position-specific league priors, so 300-minute cameos
                        stop out-ranking 3000-minute starters.
   3. TEAM RATINGS      attack / defence ratings built bottom-up from the
                        projected minutes of the players currently at the club,
                        blended with FPL's own fixture-difficulty view, weighted
                        by how much real data the club has (promoted clubs lean
                        entirely on FDR).
   4. MINUTES & ROLE    a depth chart per club × position: starting slots are
                        allocated by role score (recent minutes, start share,
                        price rank, FPL's ep_next), giving P(start), P(60+),
                        P(cameo) and E[minutes | start].
   5. SCORING PMFs      per fixture, an exact points distribution assembled by
                        convolving component distributions: appearance, goals,
                        assists, clean sheet, goals-conceded deductions, keeper
                        saves & penalty saves, defensive-contribution points,
                        bonus, cards, penalty misses. Three minutes branches
                        (start / cameo / absent) are mixed, so rotation risk
                        lands in the floor instead of being smeared into the mean.
   6. AGGREGATION       fixtures convolve within a gameweek (doubles and blanks
                        fall out naturally) and then across the horizon.
   ========================================================================== */

'use strict';

const Engine = (() => {
  /* ---------------- FPL scoring constants ---------------- */
  const GOAL_PTS = { 1: 10, 2: 6, 3: 5, 4: 4 };
  const CS_PTS = { 1: 4, 2: 4, 3: 1, 4: 0 };
  const DC_THRESHOLD = { 2: 10, 3: 12, 4: 12 };   // defensive actions needed for the 2pt bonus
  const DC_PTS = 2;

  /* ---------------- model constants ---------------- */
  const LEAGUE_GOALS = 1.45;          // goals per team per match
  const HOME_ADJ = 0.11;              // log-scale home advantage (≈ ±11%)
  const FDR_BLEND = 0.35;             // weight on FPL's own per-fixture difficulty
  const FDR_K = 0.22;                 // log-goals per unit of perceived team strength
  const SEASON_DECAY = 0.55;          // weight multiplier per season back in time
  const LAMBDA_MULT = { 1: 0.6, 2: 0.74, 3: 1.0, 4: 1.26, 5: 1.5 }; // FDR → concession multiplier

  // empirical-Bayes shrinkage strengths, in minutes (higher = trust the prior longer)
  const K = {
    xg: 520, xa: 520, goals: 900, assists: 900, dc: 380, bonus: 700,
    bps: 500, saves: 420, yellow: 900, xgc: 600, penSaved: 1500,
  };

  const SLOTS = { 1: 1, 2: 4, 3: 4, 4: 2 };   // starting slots per club, per position

  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const logistic = (x) => 1 / (1 + Math.exp(-x));
  const normCdf = (z) => logistic(1.702 * z);  // logistic approximation, ±0.01 accurate

  /* =========================================================================
     PMF utilities — a distribution is { min, p } with p[i] = P(points = min+i)
     ====================================================================== */
  const pmfPoint = (v) => ({ min: v, p: [1] });

  function conv(a, b) {
    const out = new Float64Array(a.p.length + b.p.length - 1);
    for (let i = 0; i < a.p.length; i++) {
      const ai = a.p[i];
      if (ai < 1e-10) continue;
      for (let j = 0; j < b.p.length; j++) out[i + j] += ai * b.p[j];
    }
    return { min: a.min + b.min, p: out };
  }
  const convAll = (list) => list.reduce((acc, x) => (acc ? conv(acc, x) : x), null) || pmfPoint(0);

  function mix(parts) {
    let lo = Infinity, hi = -Infinity;
    for (const { pmf } of parts) {
      lo = Math.min(lo, pmf.min);
      hi = Math.max(hi, pmf.min + pmf.p.length - 1);
    }
    const p = new Float64Array(hi - lo + 1);
    for (const part of parts) {
      if (part.w <= 0) continue;
      const off = part.pmf.min - lo;
      for (let i = 0; i < part.pmf.p.length; i++) p[off + i] += part.w * part.pmf.p[i];
    }
    return { min: lo, p };
  }
  function pmfMean(d) {
    let s = 0;
    for (let i = 0; i < d.p.length; i++) s += d.p[i] * (d.min + i);
    return s;
  }
  function pmfVar(d) {
    const m = pmfMean(d);
    let s = 0;
    for (let i = 0; i < d.p.length; i++) { const x = d.min + i - m; s += d.p[i] * x * x; }
    return s;
  }
  function pmfQuantile(d, q) {
    let c = 0;
    for (let i = 0; i < d.p.length; i++) { c += d.p[i]; if (c >= q) return d.min + i; }
    return d.min + d.p.length - 1;
  }
  function pmfPGte(d, v) {
    let s = 0;
    for (let i = Math.max(0, v - d.min); i < d.p.length; i++) s += d.p[i];
    return clamp(s, 0, 1);
  }
  function pmfPLte(d, v) {
    let s = 0;
    for (let i = 0; i <= Math.min(d.p.length - 1, v - d.min); i++) s += d.p[i];
    return clamp(s, 0, 1);
  }
  function poissonProbs(lambda, maxK) {
    const probs = new Float64Array(maxK + 1);
    let term = Math.exp(-lambda), tail = 1;
    for (let k = 0; k <= maxK; k++) { probs[k] = term; tail -= term; term *= lambda / (k + 1); }
    probs[maxK] += Math.max(tail, 0);      // fold the tail into the top bucket
    return probs;
  }
  // Poisson counts × a positive per-unit point value
  function pmfPoissonPts(lambda, ptsPer, maxK) {
    const probs = poissonProbs(lambda, maxK);
    const p = new Float64Array(maxK * ptsPer + 1);
    for (let k = 0; k <= maxK; k++) p[k * ptsPer] += probs[k];
    return { min: 0, p };
  }
  // exact PMF of -floor(X/2), X ~ Poisson(λ) — the goals-conceded deduction
  function pmfConcede(lambda, maxK = 8) {
    const probs = poissonProbs(lambda, maxK);
    const worst = -Math.floor(maxK / 2);
    const p = new Float64Array(-worst + 1);
    for (let k = 0; k <= maxK; k++) p[-Math.floor(k / 2) - worst] += probs[k];
    return { min: worst, p };
  }
  // exact PMF of floor(X/3), X ~ Poisson(λ) — the keeper saves rule
  function pmfSaves(lambda, maxK = 12) {
    const probs = poissonProbs(lambda, maxK);
    const p = new Float64Array(Math.floor(maxK / 3) + 1);
    for (let k = 0; k <= maxK; k++) p[Math.floor(k / 3)] += probs[k];
    return { min: 0, p };
  }
  function pmfBernoulli(prob, value) {
    const q = clamp(prob, 0, 1);
    if (value > 0) {
      const p = new Float64Array(value + 1);
      p[0] = 1 - q; p[value] = q;
      return { min: 0, p };
    }
    const p = new Float64Array(-value + 1);
    p[0] = q; p[-value] = 1 - q;
    return { min: value, p };
  }
  // bonus 0–3 shaped to a target mean (real FPL bonus is heavily 1-weighted)
  const BONUS_SHAPE = [0.55, 0.28, 0.17];
  const BONUS_UNIT = BONUS_SHAPE[0] + 2 * BONUS_SHAPE[1] + 3 * BONUS_SHAPE[2];
  function pmfBonus(mean) {
    const s = clamp(mean / BONUS_UNIT, 0, 0.95 / (BONUS_SHAPE[0] + BONUS_SHAPE[1] + BONUS_SHAPE[2]));
    const p1 = BONUS_SHAPE[0] * s, p2 = BONUS_SHAPE[1] * s, p3 = BONUS_SHAPE[2] * s;
    return { min: 0, p: [1 - p1 - p2 - p3, p1, p2, p3] };
  }
  function trimPmf(d, eps = 1e-8) {
    let lo = 0, hi = d.p.length - 1;
    while (lo < hi && d.p[lo] < eps) lo++;
    while (hi > lo && d.p[hi] < eps) hi--;
    if (lo === 0 && hi === d.p.length - 1) return d;
    return { min: d.min + lo, p: d.p.slice(lo, hi + 1) };
  }
  // stretch a distribution about zero (used to pull thin-record players toward ep_next)
  function scalePmf(d, k) {
    if (Math.abs(k - 1) < 1e-3) return d;
    const min = Math.floor(d.min * Math.max(k, 1));
    const span = Math.ceil((d.min + d.p.length - 1) * Math.max(k, 1)) - min + 2;
    const out = new Float64Array(Math.max(span, d.p.length + 2));
    for (let i = 0; i < d.p.length; i++) {
      if (d.p[i] < 1e-10) continue;
      const v = (d.min + i) * k;
      const lo = Math.floor(v), frac = v - lo, idx = lo - min;
      if (idx >= 0 && idx < out.length) out[idx] += d.p[i] * (1 - frac);
      if (idx + 1 >= 0 && idx + 1 < out.length) out[idx + 1] += d.p[i] * frac;
    }
    return { min, p: out };
  }

  /* =========================================================================
     season merge
     ====================================================================== */
  const F = {
    season: 0, mins: 1, pts: 2, starts: 3, goals: 4, assists: 5, xg: 6, xa: 7,
    xgc: 8, cs: 9, gc: 10, saves: 11, penSaved: 12, penMissed: 13, bonus: 14,
    bps: 15, yellow: 16, red: 17, dc: 18, og: 19,
  };
  const STAT_KEYS = Object.keys(F).filter((k) => k !== 'season');

  function bootRow(p) {
    return {
      mins: p.minutes, pts: p.total_points, starts: p.starts || 0,
      goals: p.goals_scored, assists: p.assists,
      xg: parseFloat(p.expected_goals) || 0, xa: parseFloat(p.expected_assists) || 0,
      xgc: parseFloat(p.expected_goals_conceded) || 0,
      cs: p.clean_sheets, gc: p.goals_conceded, saves: p.saves,
      penSaved: p.penalties_saved, penMissed: p.penalties_missed,
      bonus: p.bonus, bps: p.bps, yellow: p.yellow_cards, red: p.red_cards,
      dc: p.defensive_contribution || 0, og: p.own_goals,
    };
  }
  function histRow(r) {
    const o = { season: r[F.season] };
    for (const k of STAT_KEYS) o[k] = r[F[k]] || 0;
    return o;
  }
  // Pre-season the bootstrap totals still hold LAST season's numbers, which are
  // also the newest history_past row — so count that season once. The two copies
  // are not identical: bootstrap zeroes the defensive-action counters between
  // seasons while history_past keeps them, so merge field-by-field and keep
  // whichever source actually has the stat. In-season the bootstrap row is a
  // fresh season and simply gets appended.
  function mergeSeasons(p, hist) {
    const rows = (hist || []).map(histRow);
    const cur = bootRow(p);
    const newest = rows[rows.length - 1];
    const dup = newest && Math.abs(newest.mins - cur.mins) < 2 && Math.abs(newest.pts - cur.pts) < 2;
    if (dup) {
      const merged = { season: newest.season };
      for (const k of STAT_KEYS) merged[k] = Math.max(cur[k] || 0, newest[k] || 0);
      rows[rows.length - 1] = merged;
    } else if (cur.mins > 0 || cur.pts > 0) rows.push({ ...cur, season: 'current' });
    return rows
      .map((r, i) => ({ r, w: Math.pow(SEASON_DECAY, rows.length - 1 - i) }))
      .filter((x) => x.r.mins > 0);
  }
  function weighted(seasons, key) {
    let s = 0;
    for (const { r, w } of seasons) s += (r[key] || 0) * w;
    return s;
  }

  /* =========================================================================
     main build
     ====================================================================== */
  function build(ctx) {
    const { boot, fixtures, history, teams, gwFrom, horizon } = ctx;
    const els = boot.elements;
    const inSeason = boot.events.some((e) => e.finished);
    const gws = [];
    for (let gw = gwFrom; gw < gwFrom + horizon && gw <= 38; gw++) gws.push(gw);

    /* ---- fixture index ---- */
    const fixByTeamGw = new Map();
    for (const f of fixtures) {
      if (!f.event) continue;
      const add = (team, opp, home, diff) => {
        const key = `${team}:${f.event}`;
        if (!fixByTeamGw.has(key)) fixByTeamGw.set(key, []);
        fixByTeamGw.get(key).push({ opp, home, diff: diff || 3, gw: f.event, id: f.id, kickoff: f.kickoff_time });
      };
      add(f.team_h, f.team_a, true, f.team_h_difficulty);
      add(f.team_a, f.team_h, false, f.team_a_difficulty);
    }
    const teamFixtures = (teamId, gw) => fixByTeamGw.get(`${teamId}:${gw}`) || [];

    /* ---- per-player season aggregates ---- */
    const agg = new Map();
    for (const p of els) {
      const seasons = mergeSeasons(p, history && history.players ? history.players[p.id] : null);
      const recent = seasons[seasons.length - 1];
      const totals = {};
      for (const k of STAT_KEYS) totals[k] = weighted(seasons, k);
      agg.set(p.id, {
        seasons, totals,
        wMins: totals.mins,
        wSum: seasons.reduce((s, x) => s + x.w, 0),
        recentMins: recent ? recent.r.mins : 0,
        recentStarts: recent ? recent.r.starts : 0,
        rawMins: seasons.reduce((s, x) => s + x.r.mins, 0),
        seasonCount: seasons.length,
      });
    }

    /* ---- positional league priors (per 90), minutes-weighted ---- */
    const PRIOR_KEYS = ['xg', 'xa', 'goals', 'assists', 'dc', 'bonus', 'bps', 'saves', 'yellow', 'xgc', 'penSaved'];
    const priors = {};
    for (let pos = 1; pos <= 4; pos++) {
      const acc = { mins: 0 };
      for (const k of PRIOR_KEYS) acc[k] = 0;
      for (const p of els) {
        if (p.element_type !== pos) continue;
        const a = agg.get(p.id);
        if (a.wMins < 900) continue;
        acc.mins += a.wMins;
        for (const k of PRIOR_KEYS) acc[k] += a.totals[k];
      }
      priors[pos] = {};
      for (const k of PRIOR_KEYS) priors[pos][k] = acc.mins > 0 ? (acc[k] / acc.mins) * 90 : 0;
      priors[pos].sampleMins = acc.mins;
    }
    // fallbacks if the API ever ships an empty stat block
    const FALLBACK = {
      1: { saves: 2.6, xgc: 1.45, bonus: 0.2, bps: 17 },
      2: { dc: 7.5, bonus: 0.22, bps: 17, xg: 0.05, xa: 0.06 },
      3: { dc: 7.0, bonus: 0.25, bps: 16, xg: 0.14, xa: 0.14 },
      4: { dc: 3.5, bonus: 0.3, bps: 16, xg: 0.3, xa: 0.12 },
    };
    for (let pos = 1; pos <= 4; pos++)
      for (const k in FALLBACK[pos]) if (!(priors[pos][k] > 0)) priors[pos][k] = FALLBACK[pos][k];

    // empirical-Bayes per-90 rate: observed total + prior worth K minutes
    const rate = (a, pos, key) => {
      const prior = priors[pos][key] || 0;
      const k = K[key] || 600;
      return ((a.totals[key] + (prior * k) / 90) / (a.wMins + k)) * 90;
    };

    /* ---- role / minutes model: a depth chart per club × position ---- */
    const buckets = new Map();
    for (const p of els) {
      const key = `${p.team}:${p.element_type}`;
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(p);
    }
    const minutesInfo = new Map();
    for (const [key, group] of buckets) {
      const pos = parseInt(key.split(':')[1], 10);
      const scored = group.map((p) => {
        const a = agg.get(p.id);
        const minsShare = clamp(a.recentMins / 3420, 0, 1);
        const startShare = clamp(a.recentStarts / 38, 0, 1);
        let avail = 1;
        if (p.chance_of_playing_next_round != null) avail = p.chance_of_playing_next_round / 100;
        if (p.status === 'i' || p.status === 's' || p.status === 'u' || p.status === 'n') avail = Math.min(avail, 0.1);
        avail = clamp(avail, 0, 1);
        return {
          p, a, avail, cost: p.now_cost,
          ep: parseFloat(p.ep_next) || 0,
          own: parseFloat(p.selected_by_percent) || 0,
          raw: 0.30 * minsShare + 0.26 * startShare,
        };
      });
      // price, FPL's own forecast and ownership all encode who the market
      // expects to start — the only role signal there is for a promoted club
      // whose whole squad has no Premier League minutes
      const maxCost = Math.max(...scored.map((s) => s.cost), 1);
      const maxEp = Math.max(...scored.map((s) => s.ep), 0.1);
      const maxOwn = Math.max(...scored.map((s) => s.own), 0.5);
      for (const s of scored) {
        s.raw += 0.22 * (s.cost / maxCost) + 0.12 * (s.ep / maxEp) + 0.10 * (s.own / maxOwn);
        s.raw *= 0.25 + 0.75 * s.avail;      // flagged players can't hold a starting slot
      }

      // soft slot allocation: softmax on role score scaled to the position's
      // starting slots, capped per player, spilling the remainder down the chart
      const slots = SLOTS[pos];
      const T = 0.11;
      const exps = scored.map((s) => Math.exp(s.raw / T));
      const sumExp = exps.reduce((x, y) => x + y, 0) || 1;
      let share = exps.map((e) => (e / sumExp) * slots);
      for (let iter = 0; iter < 6; iter++) {
        let spill = 0;
        share = share.map((v) => (v > 0.94 ? (spill += v - 0.94, 0.94) : v));
        if (spill < 1e-4) break;
        const room = share.map((v) => Math.max(0.94 - v, 0));
        const roomSum = room.reduce((x, y) => x + y, 0) || 1;
        share = share.map((v, i) => v + (spill * room[i]) / roomSum);
      }

      scored
        .map((s, i) => ({ s, alloc: share[i] }))
        .sort((x, y) => y.alloc - x.alloc)
        .forEach(({ s, alloc }, depth) => {
          const a = s.a;
          // historical start rate, regressed toward the allocation for thin samples
          const histStart = a.wSum > 0 ? clamp(a.totals.starts / (38 * a.wSum), 0, 1) : 0;
          const wHist = clamp(a.recentMins / 1800, 0, 1) * 0.55;
          let pStart = (1 - wHist) * alloc + wHist * histStart;
          pStart = clamp(pStart * (0.15 + 0.85 * s.avail), 0, 0.96);

          const avgStartMins = a.recentStarts > 3 ? clamp(a.recentMins / a.recentStarts, 55, 90) : 78;
          const q60 = clamp(logistic((avgStartMins - 66) / 8.5), 0.5, 0.97);   // P(60+ | started)

          // cameos: only outfielders, and less likely the deeper you sit
          const cameoRate = pos === 1 ? 0 : clamp(0.5 - depth * 0.06, 0.06, 0.5);
          const pCameo = clamp((1 - pStart) * cameoRate * s.avail, 0, 0.6);
          const cameoMins = 20 + clamp(0.5 - depth * 0.05, 0, 0.5) * 20;

          minutesInfo.set(s.p.id, {
            pStart, q60, pCameo, avgStartMins, cameoMins, depth, alloc, avail: s.avail,
            xMins: pStart * avgStartMins + pCameo * cameoMins,
            p60: pStart * q60,
            pPlay: clamp(pStart + pCameo, 0, 1),
          });
        });
    }

    /* ---- team attack / defence ratings ---- */
    const teamRating = new Map();
    const fdrStrength = new Map();     // how hard opponents rate facing this team
    for (const t of teams.keys()) {
      let sum = 0, n = 0;
      for (const f of fixtures) {
        if (f.team_h === t) { sum += f.team_a_difficulty || 3; n++; }
        else if (f.team_a === t) { sum += f.team_h_difficulty || 3; n++; }
      }
      fdrStrength.set(t, n ? sum / n : 3);
    }
    for (const t of teams.keys()) {
      let xgf = 0, coveredMins = 0, gkXgc = 0, gkW = 0;
      for (const p of els) {
        if (p.team !== t) continue;
        const a = agg.get(p.id), m = minutesInfo.get(p.id);
        if (!m) continue;
        if (a.wMins > 200) xgf += ((a.totals.xg / a.wMins) * 90) * (m.xMins / 90);
        if (a.wMins > 400) coveredMins += m.xMins;
        if (p.element_type === 1 && a.wMins > 600) {
          gkXgc += ((a.totals.xgc / a.wMins) * 90) * m.pStart;
          gkW += m.pStart;
        }
      }
      const dataXga = gkW > 0.15 ? gkXgc / gkW : null;
      const reliability = clamp(coveredMins / 900, 0, 1) * (dataXga == null ? 0.35 : 1);
      const s = fdrStrength.get(t);
      const priorXgf = LEAGUE_GOALS * Math.exp(FDR_K * (s - 3.2));
      const priorXga = LEAGUE_GOALS * Math.exp(-FDR_K * (s - 3.2));
      const blend = (data, prior) => (!(data > 0)
        ? prior
        : Math.exp(reliability * Math.log(data) + (1 - reliability) * Math.log(prior)));
      teamRating.set(t, {
        id: t, name: teams.get(t).name, short: teams.get(t).short_name,
        xgf: clamp(blend(xgf, priorXgf), 0.55, 2.9),
        xga: clamp(blend(dataXga, priorXga), 0.55, 2.9),
        reliability, fdrStrength: s,
      });
    }
    // normalise so the league averages back to LEAGUE_GOALS in both directions
    const meanXgf = [...teamRating.values()].reduce((s, r) => s + r.xgf, 0) / teamRating.size;
    const meanXga = [...teamRating.values()].reduce((s, r) => s + r.xga, 0) / teamRating.size;
    for (const r of teamRating.values()) {
      r.atk = Math.log(r.xgf / meanXgf);
      r.def = Math.log(r.xga / meanXga);
      r.baseFor = LEAGUE_GOALS * Math.exp(r.atk);
      r.baseAgainst = LEAGUE_GOALS * Math.exp(r.def);
    }

    function fixtureLambdas(teamId, fx) {
      const me = teamRating.get(teamId), opp = teamRating.get(fx.opp);
      const venue = fx.home ? HOME_ADJ : -HOME_ADJ;
      const modelFor = LEAGUE_GOALS * Math.exp(me.atk + opp.def + venue);
      const modelAgainst = LEAGUE_GOALS * Math.exp(opp.atk + me.def - venue);
      // FPL's own read on this exact fixture, as a second opinion
      const fdrAgainst = LEAGUE_GOALS * LAMBDA_MULT[fx.diff] * (fx.home ? 0.92 : 1.08);
      const fdrFor = LEAGUE_GOALS * (2 - LAMBDA_MULT[fx.diff] * 0.85) * (fx.home ? 1.08 : 0.92);
      const g = (x, y) => Math.exp((1 - FDR_BLEND) * Math.log(Math.max(x, 0.2)) + FDR_BLEND * Math.log(Math.max(y, 0.2)));
      return {
        lamFor: clamp(g(modelFor, fdrFor), 0.35, 4),
        lamAgainst: clamp(g(modelAgainst, fdrAgainst), 0.35, 4),
      };
    }

    /* ---- per-player projection ---- */
    const players = els.map((p) => {
      const pos = p.element_type;
      const a = agg.get(p.id);
      const m = minutesInfo.get(p.id);
      const tr = teamRating.get(p.team);

      const xg90 = rate(a, pos, 'xg');
      const xa90 = rate(a, pos, 'xa');
      const g90 = rate(a, pos, 'goals');
      const a90 = rate(a, pos, 'assists');
      const dc90 = rate(a, pos, 'dc');
      const bonus90 = rate(a, pos, 'bonus');
      const bps90 = rate(a, pos, 'bps');
      const saves90 = pos === 1 ? rate(a, pos, 'saves') : 0;
      const penSave90 = pos === 1 ? rate(a, pos, 'penSaved') : 0;
      const yc90 = rate(a, pos, 'yellow');
      const rc90 = (a.totals.red / (a.wMins + 2000)) * 90;
      const penMiss90 = (a.totals.penMissed / (a.wMins + 1500)) * 90;

      // set-piece duty — historical xG/xA already carries an established taker,
      // so this is a nudge for newly-appointed ones, not a full re-count
      const penOrder = p.penalties_order, ckOrder = p.corners_and_indirect_freekicks_order, fkOrder = p.direct_freekicks_order;
      const penBoost = penOrder === 1 ? 0.075 : penOrder === 2 ? 0.02 : 0;
      const ckBoost = ckOrder === 1 ? 0.045 : ckOrder === 2 ? 0.02 : 0;
      const fkBoost = fkOrder === 1 ? 0.025 : 0;

      // xG/xA lead the blend because they regress far better than raw returns
      const goals90 = Math.max(0.72 * xg90 + 0.28 * g90 + penBoost + fkBoost * 0.5, 0);
      const assists90 = Math.max(0.72 * xa90 + 0.28 * a90 + ckBoost + fkBoost * 0.5, 0);

      const flagged = p.status !== 'a';
      const epNext = parseFloat(p.ep_next) || 0;
      const thin = clamp(1 - a.wMins / 900, 0, 1);   // how little Premier League record exists

      // in-season, FPL's 30-day form is the only signal for things the season
      // aggregates lag: a new role, a hot streak, a lost place in the side
      const formVal = parseFloat(p.form) || 0;
      const ppgVal = parseFloat(p.points_per_game) || 0;
      const formScale = inSeason && ppgVal > 0.5 ? clamp(0.84 + 0.16 * (formVal / ppgVal), 0.85, 1.22) : 1;

      const fixturesAll = [];
      for (const gw of gws) for (const fx of teamFixtures(p.team, gw)) fixturesAll.push({ ...fx });

      const comps = { appearance: 0, goals: 0, assists: 0, cs: 0, conceded: 0, saves: 0, dc: 0, bonus: 0, cards: 0 };
      const byGw = new Map();
      const sf = m.avgStartMins / 90, cf = m.cameoMins / 90;

      for (const fx of fixturesAll) {
        const { lamFor, lamAgainst } = fixtureLambdas(p.team, fx);
        const atkMult = clamp(lamFor / tr.baseFor, 0.4, 2.2);
        const defMult = clamp(lamAgainst / tr.baseAgainst, 0.4, 2.4);
        const csProb = Math.exp(-lamAgainst);

        const bonusMean = (mf) => clamp(
          (0.62 * bonus90 + 0.38 * Math.max((bps90 - 14) / 11, 0)) * mf * Math.pow(atkMult, 0.35), 0, 2.2);
        const dcHit = (mf) => {
          if (!DC_THRESHOLD[pos]) return 0;
          const lamDc = dc90 * mf;
          const sd = Math.sqrt(Math.max(lamDc, 0.5) * 1.6);   // defensive actions are overdispersed
          return clamp(1 - normCdf((DC_THRESHOLD[pos] - 0.5 - lamDc) / sd), 0.005, 0.95);
        };

        // one branch = one minutes scenario, with every rate scaled to it
        const branch = (mf, isStart) => {
          const lamG = goals90 * mf * atkMult;
          const lamA = assists90 * mf * atkMult;
          const parts = [
            isStart ? mix([{ w: m.q60, pmf: pmfPoint(2) }, { w: 1 - m.q60, pmf: pmfPoint(1) }]) : pmfPoint(1),
            pmfPoissonPts(lamG, GOAL_PTS[pos], lamG < 0.06 ? 1 : lamG < 0.35 ? 2 : 4),
            pmfPoissonPts(lamA, 3, lamA < 0.06 ? 1 : lamA < 0.35 ? 2 : 3),
          ];
          if (CS_PTS[pos] > 0) parts.push(pmfBernoulli(csProb * (isStart ? m.q60 : 0.12), CS_PTS[pos]));
          if (pos === 1 || pos === 2) parts.push(pmfConcede(lamAgainst * mf));
          if (pos === 1) {
            parts.push(pmfSaves(saves90 * mf * Math.pow(defMult, 0.85)));
            parts.push(pmfBernoulli(penSave90 * mf, 5));
          }
          if (DC_THRESHOLD[pos]) parts.push(pmfBernoulli(isStart ? dcHit(mf) : dcHit(mf) * 0.15, DC_PTS));
          parts.push(pmfBonus(bonusMean(mf)));
          parts.push(pmfBernoulli(clamp(yc90 * mf, 0, 0.45), -1));
          if (rc90 > 0) parts.push(pmfBernoulli(clamp(rc90 * mf, 0, 0.05), -3));
          if (penMiss90 > 0) parts.push(pmfBernoulli(clamp(penMiss90 * mf, 0, 0.06), -2));
          return trimPmf(convAll(parts));
        };

        let fxPmf = mix([
          { w: m.pStart, pmf: branch(sf, true) },
          { w: m.pCameo, pmf: branch(cf, false) },
          { w: Math.max(1 - m.pStart - m.pCameo, 0), pmf: pmfPoint(0) },
        ]);

        // players with almost no Premier League record lean on FPL's own forecast
        if (thin > 0.05 && epNext > 0) {
          const cur = pmfMean(fxPmf);
          if (cur > 0.2) {
            const target = epNext * (0.5 + 0.5 * atkMult);
            const w = thin * 0.55;
            fxPmf = scalePmf(fxPmf, clamp((1 - w) + (w * target) / cur, 0.35, 2.5));
          }
        }
        if (formScale !== 1) fxPmf = scalePmf(fxPmf, formScale);
        fxPmf = trimPmf(fxPmf);

        fx.mean = pmfMean(fxPmf);
        fx.lamFor = lamFor;
        fx.lamAgainst = lamAgainst;
        fx.csProb = csProb;
        fx.atkMult = atkMult;

        // component attribution (means only) for the "why" breakdown
        const w = m.pStart, wc = m.pCameo, played = w * sf + wc * cf;
        comps.appearance += w * (1 + m.q60) + wc;
        comps.goals += GOAL_PTS[pos] * goals90 * atkMult * played;
        comps.assists += 3 * assists90 * atkMult * played;
        if (CS_PTS[pos] > 0) comps.cs += CS_PTS[pos] * csProb * (w * m.q60 + wc * 0.12);
        if (pos === 1 || pos === 2)
          comps.conceded += w * pmfMean(pmfConcede(lamAgainst * sf)) + wc * pmfMean(pmfConcede(lamAgainst * cf));
        if (pos === 1) comps.saves += w * pmfMean(pmfSaves(saves90 * sf * Math.pow(defMult, 0.85))) + w * penSave90 * sf * 5;
        comps.dc += DC_PTS * dcHit(sf) * w;
        comps.bonus += bonusMean(1) * played;
        comps.cards += -(yc90 * played) - 3 * rc90 * played;

        byGw.set(fx.gw, byGw.has(fx.gw) ? conv(byGw.get(fx.gw), fxPmf) : fxPmf);
      }

      if (formScale !== 1) for (const k in comps) comps[k] *= formScale;

      const gwPmf = gws.map((gw) => byGw.get(gw) || pmfPoint(0));
      const gwMean = gwPmf.map(pmfMean);
      const gwHaul = gwPmf.map((d) => pmfPGte(d, 10));
      const gwBlank = gwPmf.map((d) => pmfPLte(d, 2));
      const proj = gwMean.reduce((s, v) => s + v, 0);
      const variance = gwPmf.reduce((s, d) => s + pmfVar(d), 0);

      return {
        id: p.id, raw: p, name: p.web_name,
        fullName: `${p.first_name} ${p.second_name}`.trim(),
        pos, team: p.team, teamShort: teams.get(p.team).short_name, teamName: teams.get(p.team).name,
        cost: p.now_cost,
        proj, perGw: proj / Math.max(gws.length, 1),
        gwMean, gwPmf, gwHaul, gwBlank, comps,
        sd: Math.sqrt(variance),
        pHaul: gwHaul.length ? Math.max(...gwHaul) : 0,
        pBlank: gwBlank.length ? gwBlank.reduce((s, v) => s + v, 0) / gwBlank.length : 1,
        xMins: m.xMins, pStart: m.pStart, p60: m.p60, pPlay: m.pPlay, depth: m.depth,
        avail: m.avail, flagged, news: p.news || '',
        ppg: parseFloat(p.points_per_game) || 0,
        form: parseFloat(p.form) || 0,
        epNext, thin,
        xg90, xa90, xgi90: xg90 + xa90, goals90, assists90, dc90, bonus90, bps90, saves90,
        own: parseFloat(p.selected_by_percent) || 0,
        setPieces: { pen: penOrder, ck: ckOrder, fk: fkOrder },
        transfersNet: (p.transfers_in_event || 0) - (p.transfers_out_event || 0),
        fixtures: fixturesAll,
        mins: Math.round(a.wMins), rawMins: a.rawMins, seasonCount: a.seasonCount,
        teamRating: tr,
      };
    });

    /* ---- horizon distributions for the leaders, derived metrics for all ---- */
    const ranked = players.slice().sort((x, y) => y.proj - x.proj);
    const deepCount = Math.min(ranked.length, 340);
    ranked.forEach((pl, i) => {
      if (i < deepCount && pl.gwPmf.length) {
        pl.pmf = trimPmf(convAll(pl.gwPmf), 1e-7);
        pl.ceiling = pmfQuantile(pl.pmf, 0.9);
        pl.floor = pmfQuantile(pl.pmf, 0.1);
        pl.median = pmfQuantile(pl.pmf, 0.5);
      } else {
        pl.ceiling = pl.proj + 1.28 * pl.sd;
        pl.floor = Math.max(pl.proj - 1.28 * pl.sd, 0);
        pl.median = pl.proj;
      }
      pl.value = pl.proj / (pl.cost / 10);
    });

    // replacement level: the best you could get for near-minimum price
    const replacement = {};
    for (let pos = 1; pos <= 4; pos++) {
      const cheap = players
        .filter((p) => p.pos === pos && !p.flagged && p.cost <= (pos === 4 ? 50 : 45))
        .sort((x, y) => y.proj - x.proj);
      replacement[pos] = cheap.length ? cheap[Math.min(3, cheap.length - 1)].proj : 0;
    }
    for (const pl of players) {
      pl.vorp = pl.proj - replacement[pl.pos];
      pl.valuePerM = pl.vorp / Math.max(pl.cost / 10 - 4, 0.5);
    }

    players.sort((x, y) => y.proj - x.proj);

    return {
      players, gws, teamRating, priors, replacement, teamFixtures,
      horizonFixtures: (teamId) => gws.flatMap((gw) => teamFixtures(teamId, gw)),
      meta: {
        haveHistory: !!(history && history.players),
        seasonsUsed: players.reduce((s, p) => Math.max(s, p.seasonCount), 0),
      },
    };
  }

  return {
    build,
    pmf: { conv, convAll, mix, mean: pmfMean, variance: pmfVar, quantile: pmfQuantile, pGte: pmfPGte, pLte: pmfPLte, trim: trimPmf, point: pmfPoint },
    constants: { GOAL_PTS, CS_PTS, DC_THRESHOLD, LEAGUE_GOALS, SLOTS },
  };
})();

if (typeof module !== 'undefined') module.exports = Engine;
