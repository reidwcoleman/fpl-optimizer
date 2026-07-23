/* ============================================================
   PitchIQ — FPL data model + squad optimizer
   Model: per-player expected points per fixture from
     - attacking: blended xG/xA per-90 + actual returns per-90
     - defending: team clean-sheet probability (Poisson on team xGC/90)
     - keepers: save points + concession penalty
     - appearance + bonus rates, minutes security, availability flags
     - fixture difficulty (official FDR) with home/away lean
     - anchored 40% to points-per-game history so quirky components
       (defensive contribution, pens won, etc.) are absorbed
   Optimizer: constraint-aware greedy seed + hill-climb over
     15-man squads (£budget, 2/5/5/3, max 3 per club), objective =
     best legal XI + captain double + light bench weight.
   ============================================================ */

'use strict';

const POS = { 1: 'GK', 2: 'DEF', 3: 'MID', 4: 'FWD' };
const SQUAD_QUOTA = { 1: 2, 2: 5, 3: 5, 4: 3 };
const GOAL_PTS = { 1: 10, 2: 6, 3: 5, 4: 4 };
const CS_PTS = { 1: 4, 2: 4, 3: 1, 4: 0 };
// FDR → attacking output multiplier / opponent-goals (lambda) multiplier
const ATK_MULT = { 2: 1.22, 3: 1.0, 4: 0.86, 5: 0.72 };
const LAMBDA_MULT = { 2: 0.72, 3: 1.0, 4: 1.28, 5: 1.55 };
const HIST_MULT = { 2: 1.14, 3: 1.0, 4: 0.9, 5: 0.79 };

const TEAM_COLORS = {
  ARS: '#EF0107', AVL: '#67122e', BOU: '#B50E12', BRE: '#e30613', BHA: '#0057B8',
  CHE: '#034694', COV: '#59a3d8', CRY: '#1B458F', EVE: '#003399', FUL: '#37383b',
  HUL: '#f18a00', IPS: '#3a64a3', LEE: '#c8a24c', LIV: '#C8102E', MCI: '#6CABDD',
  MUN: '#DA291C', NEW: '#241F20', NFO: '#DD0000', TOT: '#132257', SUN: '#eb172b',
  WHU: '#7A263A', WOL: '#FDB913', BUR: '#6C1D45', SOU: '#D71920', LEI: '#003090',
};

const S = {
  boot: null, fixtures: null,
  teams: new Map(), players: [],
  gwFrom: 1, horizon: 3, budget: 100, fitOnly: true,
  squad: null, sortKey: 'proj', sortDir: -1, posFilter: 0, search: '', maxPrice: 15.5,
};

const $ = (id) => document.getElementById(id);
const fmt1 = (n) => (Math.round(n * 10) / 10).toFixed(1);
const price = (p) => ((p.cost ?? p.now_cost) / 10).toFixed(1);

/* ---------------- data load ---------------- */
async function loadData() {
  $('loading').classList.add('show');
  const [boot, fixtures] = await Promise.all([
    fetch('/api/bootstrap-static/').then((r) => r.json()),
    fetch('/api/fixtures/').then((r) => r.json()),
  ]);
  S.boot = boot;
  S.fixtures = fixtures;
  for (const t of boot.teams) S.teams.set(t.id, t);

  const next = boot.events.find((e) => e.is_next) || boot.events.find((e) => !e.finished) || boot.events[0];
  S.gwFrom = next ? next.id : 1;

  const sel = $('gwFrom');
  sel.innerHTML = boot.events
    .map((e) => `<option value="${e.id}" ${e.id === S.gwFrom ? 'selected' : ''}>GW ${e.id}${e.is_next ? ' (next)' : ''}</option>`)
    .join('');

  const y = new Date(next ? next.deadline_time : Date.now()).getFullYear();
  const preseason = !boot.events.some((e) => e.finished);
  $('seasonChip').textContent = `${y - (next && next.id > 20 ? 1 : 0)}/${String((y % 100) + (next && next.id > 20 ? 0 : 1)).padStart(2, '0')} · ${preseason ? 'pre-season' : 'GW ' + S.gwFrom + ' next'} · ${boot.elements.length} players tracked`;
  $('loading').classList.remove('show');
}

/* ---------------- fixture helpers ---------------- */
// fixtures for a team in one GW → [{opp, home, diff}]
function teamFixtures(teamId, gw) {
  const out = [];
  for (const f of S.fixtures) {
    if (f.event !== gw) continue;
    if (f.team_h === teamId) out.push({ opp: f.team_a, home: true, diff: f.team_h_difficulty || 3 });
    else if (f.team_a === teamId) out.push({ opp: f.team_h, home: false, diff: f.team_a_difficulty || 3 });
  }
  return out;
}
function horizonFixtures(teamId) {
  const out = [];
  for (let gw = S.gwFrom; gw < S.gwFrom + S.horizon && gw <= 38; gw++) out.push(...teamFixtures(teamId, gw));
  return out;
}

/* ---------------- projection model ---------------- */
function buildModel() {
  const els = S.boot.elements;

  // team xGC/90 estimated from that team's keepers' on-pitch xGC
  const teamXgc90 = new Map();
  for (const t of S.teams.keys()) {
    let xgc = 0, mins = 0;
    for (const p of els) {
      if (p.team !== t || p.element_type !== 1) continue;
      xgc += parseFloat(p.expected_goals_conceded) || 0;
      mins += p.minutes;
    }
    teamXgc90.set(t, mins > 900 ? (xgc / mins) * 90 : 1.45); // league-avg fallback
  }

  S.players = els.map((p) => {
    const mins = p.minutes;
    const per90 = (v) => (mins >= 400 ? ((parseFloat(v) || 0) / mins) * 90 : 0);
    const ppg = parseFloat(p.points_per_game) || 0;
    const form = parseFloat(p.form) || 0;
    const epNext = parseFloat(p.ep_next) || 0;

    // availability
    let avail = 1;
    if (p.chance_of_playing_next_round != null) avail = p.chance_of_playing_next_round / 100;
    if (p.status === 'i' || p.status === 's' || p.status === 'u' || p.status === 'n') avail = Math.min(avail, 0.15);
    const flagged = p.status !== 'a';

    // minutes security from last season's load
    const expMins = Math.min(mins / 38, 92);
    const pPlay = Math.min(expMins / 30, 1);
    const p60 = Math.min(expMins / 74, 1);
    const minShare = Math.min(expMins / 90, 1);

    // attacking per-90: blend expected with actual
    const xg90 = per90(p.expected_goals), xa90 = per90(p.expected_assists);
    const g90 = mins >= 400 ? (p.goals_scored / mins) * 90 : 0;
    const a90 = mins >= 400 ? (p.assists / mins) * 90 : 0;
    const goals90 = 0.65 * xg90 + 0.35 * g90;
    const assists90 = 0.65 * xa90 + 0.35 * a90;
    const attack90 = GOAL_PTS[p.element_type] * goals90 + 3 * assists90;

    const bonus90 = mins >= 400 ? (p.bonus / mins) * 90 : 0;
    const saves90 = p.element_type === 1 && mins >= 400 ? (p.saves / mins) * 90 : 0;
    const lambda0 = teamXgc90.get(p.team) || 1.45;

    const perFixture = (fx) => {
      const homeLean = fx.home ? 1.05 : 0.95;
      const atk = attack90 * minShare * ATK_MULT[fx.diff] * homeLean;
      const lambda = lambda0 * LAMBDA_MULT[fx.diff] * (fx.home ? 0.92 : 1.08);
      const cs = CS_PTS[p.element_type] * Math.exp(-lambda) * p60;
      let keeper = 0;
      if (p.element_type === 1) keeper = (saves90 / 3) * minShare - (lambda / 2) * minShare;
      const concede = p.element_type === 2 ? -(lambda / 2) * 0.5 * minShare : 0;
      const appear = pPlay * 1 + p60 * 1;
      const component = appear + atk + cs + keeper + concede + bonus90 * minShare;
      // history anchor absorbs everything the components miss (DC pts, pens, saves bonuses…)
      const histBase = mins >= 700 ? ppg : Math.max(ppg, epNext);
      const hist = histBase * HIST_MULT[fx.diff] * homeLean * Math.max(pPlay, 0.3);
      // in-season: let recent form pull the anchor
      const anchor = form > 0 ? 0.6 * hist + 0.4 * form * HIST_MULT[fx.diff] : hist;
      let pts = 0.58 * component + 0.42 * anchor;
      // thin data (new signings / promoted-club players): trust FPL's ep_next
      if (mins < 700) pts = 0.35 * pts + 0.65 * epNext * HIST_MULT[fx.diff];
      return Math.max(pts * avail, 0);
    };

    const fixtures = horizonFixtures(p.team);
    const proj = fixtures.reduce((s, fx) => s + perFixture(fx), 0);
    const gwCount = Math.max(S.horizon, 1);

    return {
      id: p.id, raw: p,
      name: p.web_name, pos: p.element_type, team: p.team,
      teamShort: S.teams.get(p.team).short_name,
      cost: p.now_cost,
      proj, perGw: proj / gwCount,
      ppg, xgi90: mins >= 400 ? per90(p.expected_goal_involvements) : 0,
      own: parseFloat(p.selected_by_percent) || 0,
      avail, flagged, mins,
      fixtures,
    };
  });
  S.players.sort((a, b) => b.proj - a.proj);
}

/* ---------------- optimizer ---------------- */
function candidatePool() {
  const ok = (p) => (S.fitOnly ? !p.flagged : p.avail > 0.5);
  const pool = [];
  for (let pos = 1; pos <= 4; pos++) {
    const byPos = S.players.filter((p) => p.pos === pos && ok(p));
    const top = byPos.slice(0, 48);
    const cheap = byPos.slice().sort((a, b) => a.cost - b.cost || b.proj - a.proj).slice(0, 10);
    const seen = new Set();
    for (const p of [...top, ...cheap]) if (!seen.has(p.id)) { seen.add(p.id); pool.push(p); }
  }
  return pool;
}

function bestXI(squad) {
  const by = { 1: [], 2: [], 3: [], 4: [] };
  for (const p of squad) by[p.pos].push(p);
  for (const k in by) by[k].sort((a, b) => b.proj - a.proj);
  const pre = {};
  for (const k in by) {
    pre[k] = [0];
    for (const p of by[k]) pre[k].push(pre[k][pre[k].length - 1] + p.proj);
  }
  let best = null;
  for (let d = 3; d <= 5; d++)
    for (let m = 2; m <= 5; m++) {
      const f = 10 - d - m;
      if (f < 1 || f > 3) continue;
      if (by[2].length < d || by[3].length < m || by[4].length < f) continue;
      const total = pre[1][1] + pre[2][d] + pre[3][m] + pre[4][f];
      if (!best || total > best.total) best = { total, d, m, f };
    }
  if (!best) return null;
  const xi = [by[1][0], ...by[2].slice(0, best.d), ...by[3].slice(0, best.m), ...by[4].slice(0, best.f)];
  const benchGk = by[1][1];
  const bench = squad.filter((p) => !xi.includes(p) && p !== benchGk).sort((a, b) => b.proj - a.proj);
  return { xi, bench: [benchGk, ...bench].filter(Boolean), total: best.total, formation: `${best.d}-${best.m}-${best.f}` };
}

function objective(squad) {
  const r = bestXI(squad);
  if (!r) return -1e9;
  const cap = Math.max(...r.xi.map((p) => p.proj));
  const benchSum = r.bench.reduce((s, p) => s + p.proj, 0);
  return r.total + cap + 0.12 * benchSum;
}

function feasible(squad, budget) {
  const cost = squad.reduce((s, p) => s + p.cost, 0);
  if (cost > budget) return false;
  const clubs = {};
  for (const p of squad) {
    clubs[p.team] = (clubs[p.team] || 0) + 1;
    if (clubs[p.team] > 3) return false;
  }
  return true;
}

function greedySeed(pool, budget, jitter) {
  // greedy by projection with budget-feasibility lookahead; jitter randomizes
  // the pick order so annealing restarts explore different basins
  const byPos = {};
  for (let pos = 1; pos <= 4; pos++)
    byPos[pos] = pool.filter((p) => p.pos === pos).sort((a, b) => b.proj - a.proj);
  if (jitter)
    for (const pos in byPos)
      byPos[pos] = byPos[pos].filter(() => Math.random() > 0.25);
  const squad = [];
  const clubs = {};
  const cheapestRest = (needs) => {
    let sum = 0;
    for (let pos = 1; pos <= 4; pos++) {
      const remaining = byPos[pos].filter((p) => !squad.includes(p)).sort((a, b) => a.cost - b.cost);
      for (let i = 0; i < needs[pos]; i++) sum += remaining[i] ? remaining[i].cost : 999;
    }
    return sum;
  };
  const needs = { 1: 2, 2: 5, 3: 5, 4: 3 };
  const order = [];
  for (let pos = 1; pos <= 4; pos++) for (let i = 0; i < SQUAD_QUOTA[pos]; i++) order.push(pos);
  // interleave so premium spots spread across positions
  order.sort(() => 0); // stable; fill GK,GK,DEF... fine for a seed
  for (const pos of order) {
    for (const p of byPos[pos]) {
      if (squad.includes(p)) continue;
      if ((clubs[p.team] || 0) >= 3) continue;
      const cost = squad.reduce((s, q) => s + q.cost, 0) + p.cost;
      needs[pos]--;
      const restMin = cheapestRest(needs);
      needs[pos]++;
      if (cost + restMin - p.cost * 0 <= budget) {
        squad.push(p);
        clubs[p.team] = (clubs[p.team] || 0) + 1;
        needs[pos]--;
        break;
      }
    }
  }
  // if seed incomplete (edge case), pad with cheapest legal
  for (let pos = 1; pos <= 4; pos++) {
    while (squad.filter((p) => p.pos === pos).length < SQUAD_QUOTA[pos]) {
      const cand = byPos[pos]
        .filter((p) => !squad.includes(p) && (clubs[p.team] || 0) < 3)
        .sort((a, b) => a.cost - b.cost)[0];
      if (!cand) break;
      squad.push(cand);
      clubs[cand.team] = (clubs[cand.team] || 0) + 1;
    }
  }
  return squad;
}

function optimize() {
  const budget = Math.round(S.budget * 10);
  const pool = candidatePool();
  const byPos = {};
  for (let pos = 1; pos <= 4; pos++) byPos[pos] = pool.filter((p) => p.pos === pos);

  // simulated annealing with single- and double-swap moves: double swaps let
  // the search fund a premium upgrade by downgrading elsewhere in one move,
  // which plain hill-climbing can't do once the bank hits £0
  const ITERS = 12000;
  let bestSquad = null, bestScore = -Infinity;
  for (let restart = 0; restart < 4; restart++) {
    let squad = greedySeed(pool, budget, restart > 0);
    if (squad.length !== 15 || !feasible(squad, budget)) continue;
    let score = objective(squad);
    let localBest = squad, localBestScore = score;
    for (let it = 0; it < ITERS; it++) {
      const T = 1.4 * (1 - it / ITERS) + 0.02;
      const next = squad.slice();
      const swaps = Math.random() < 0.35 ? 2 : 1;
      let ok = true;
      const touched = new Set();
      for (let s = 0; s < swaps; s++) {
        let i;
        do { i = Math.floor(Math.random() * 15); } while (touched.has(i));
        touched.add(i);
        const cands = byPos[next[i].pos];
        const inn = cands[Math.floor(Math.random() * cands.length)];
        if (next.includes(inn)) { ok = false; break; }
        next[i] = inn;
      }
      if (!ok || !feasible(next, budget)) continue;
      const ns = objective(next);
      const d = ns - score;
      if (d > 0 || Math.random() < Math.exp(d / T)) {
        squad = next; score = ns;
        if (ns > localBestScore) { localBest = squad; localBestScore = ns; }
      }
    }
    if (localBestScore > bestScore) { bestScore = localBestScore; bestSquad = localBest; }
  }
  if (!bestSquad) return null;
  const r = bestXI(bestSquad);
  const sorted = r.xi.slice().sort((a, b) => b.proj - a.proj);
  return {
    squad: bestSquad, ...r,
    captain: sorted[0], vice: sorted[1],
    cost: bestSquad.reduce((s, p) => s + p.cost, 0),
  };
}

/* ---------------- rendering ---------------- */
function shirtColor(p) { return TEAM_COLORS[p.teamShort] || '#3a4a38'; }

function playerCard(p, opts = {}) {
  const cap = opts.captain ? '<div class="badge">C</div>' : opts.vice ? '<div class="badge vice">V</div>' : '';
  return `<div class="pcard" style="--tc:${shirtColor(p)}; animation-delay:${(opts.idx || 0) * 45}ms">
    ${cap}
    <div class="shirt"></div>
    <div class="nm">${p.name}</div>
    <div class="meta">${p.teamShort} · £${price(p)}</div>
    <div class="pts">${fmt1(p.proj)} pts</div>
  </div>`;
}

function renderSquad() {
  const r = S.squad;
  if (!r) { $('pitch').innerHTML = '<p style="margin:auto;color:var(--ink-dim)">No feasible squad — raise the budget or allow flagged players.</p>'; return; }
  const rows = { 1: [], 2: [], 3: [], 4: [] };
  for (const p of r.xi) rows[p.pos].push(p);
  let idx = 0;
  $('pitch').innerHTML = [1, 2, 3, 4]
    .map((pos) => `<div class="prow">${rows[pos].map((p) => playerCard(p, { captain: p === r.captain, vice: p === r.vice, idx: idx++ })).join('')}</div>`)
    .join('');
  $('bench').innerHTML =
    '<div class="bench-label">Bench</div>' + r.bench.map((p, i) => playerCard(p, { idx: i })).join('');

  const xiPts = r.total + r.captain.proj; // captain doubled
  $('squadStats').innerHTML = `
    <div class="tile"><div class="v">${fmt1(xiPts)}</div><div class="k">Proj. XI pts (C×2)</div></div>
    <div class="tile"><div class="v alt">${r.formation}</div><div class="k">Formation</div></div>
    <div class="tile"><div class="v">£${(r.cost / 10).toFixed(1)}m</div><div class="k">Squad cost</div></div>
    <div class="tile"><div class="v alt">£${((Math.round(S.budget * 10) - r.cost) / 10).toFixed(1)}m</div><div class="k">In the bank</div></div>`;

  const preseason = !S.boot.events.some((e) => e.finished);
  const excluded = S.players.filter((p) => p.flagged).length;
  $('modelNotes').innerHTML = [
    `Projections cover <b>GW ${S.gwFrom}${S.horizon > 1 ? '–' + Math.min(S.gwFrom + S.horizon - 1, 38) : ''}</b>, summed per real fixture (doubles boost, blanks zero).`,
    `Captain: <b>${r.captain.name}</b> — highest projection in the XI. Vice: ${r.vice.name}.`,
    preseason
      ? `Pre-season mode: model leans on 2025/26 xG/xA, minutes and PPG; new signings & promoted-club players lean on FPL's own expected-points feed.`
      : `In-season mode: recent form is blended into every projection.`,
    S.fitOnly
      ? `${excluded} flagged players (injured/doubtful/suspended) excluded — toggle "Fully fit only" to include them at reduced weight.`
      : `Flagged players included, weighted by their % chance of playing.`,
    `Constraints honoured: £${S.budget}m budget, 2 GK / 5 DEF / 5 MID / 3 FWD, max 3 per club.`,
  ].map((t) => `<li>${t}</li>`).join('');
}

function fixChips(p, n = 5) {
  const chips = p.fixtures.slice(0, n).map((fx) =>
    `<span class="fx d${fx.diff}">${S.teams.get(fx.opp).short_name}${fx.home ? '' : ' (a)'}</span>`);
  if (!chips.length) chips.push('<span class="fx dblank">BLANK</span>');
  return `<div class="fixchips">${chips.join('')}</div>`;
}

function renderPlayers() {
  let list = S.players.filter((p) => p.cost / 10 <= S.maxPrice);
  if (S.posFilter) list = list.filter((p) => p.pos === S.posFilter);
  if (S.search) {
    const q = S.search.toLowerCase();
    list = list.filter((p) => p.name.toLowerCase().includes(q) || p.teamShort.toLowerCase().includes(q) ||
      S.teams.get(p.team).name.toLowerCase().includes(q));
  }
  list = list.slice().sort((a, b) =>
    S.sortDir === -1
      ? b[S.sortKey] - a[S.sortKey] || b.proj - a.proj
      : a[S.sortKey] - b[S.sortKey] || b.proj - a.proj);
  $('playerRows').innerHTML = list.slice(0, 120).map((p, i) => `
    <tr>
      <td>${i + 1}</td>
      <td class="left">${p.name}<span class="tm">${p.teamShort}</span>${p.flagged ? ' <span title="flagged">⚠︎</span>' : ''}</td>
      <td><span class="posbadge pos${p.pos}">${POS[p.pos]}</span></td>
      <td>£${price(p)}</td>
      <td class="projcell">${fmt1(p.proj)}</td>
      <td>${fmt1(p.perGw)}</td>
      <td>${fmt1(p.ppg)}</td>
      <td>${p.xgi90.toFixed(2)}</td>
      <td>${p.own.toFixed(1)}%</td>
      <td>${fixChips(p)}</td>
    </tr>`).join('');
}

function renderCaptains() {
  const pool = S.players.filter((p) => (S.fitOnly ? !p.flagged : true)).slice(0, 10);
  const max = pool[0] ? pool[0].proj : 1;
  $('capList').innerHTML = pool.map((p, i) => `
    <div class="cap-row" style="animation-delay:${i * 60}ms">
      <div class="rank">${String(i + 1).padStart(2, '0')}</div>
      <div>
        <div class="cap-name">${p.name}<span class="tm">${S.teams.get(p.team).name} · ${POS[p.pos]} · £${price(p)}</span></div>
        <div class="cap-bar"><i style="width:${(p.proj / max) * 100}%"></i></div>
      </div>
      <div class="cap-pts"><div class="n">${fmt1(p.proj * 2)}</div><div class="l">as captain</div></div>
    </div>`).join('');
}

function renderFixtures() {
  const gws = [];
  for (let gw = S.gwFrom; gw < S.gwFrom + Math.max(S.horizon, 6) && gw <= 38; gw++) gws.push(gw);
  const rows = [...S.teams.values()].map((t) => {
    const cells = gws.map((gw) => teamFixtures(t.id, gw));
    const all = cells.flat();
    const avg = all.length ? all.reduce((s, f) => s + f.diff, 0) / all.length : 5;
    return { t, cells, avg };
  }).sort((a, b) => a.avg - b.avg);
  $('fixTable').innerHTML = `
    <thead><tr><th style="text-align:left;padding-left:16px">Team</th>${gws.map((g) => `<th>GW${g}</th>`).join('')}<th>Avg FDR</th></tr></thead>
    <tbody>${rows.map(({ t, cells, avg }) => `
      <tr>
        <td class="teamcell">${t.name}</td>
        ${cells.map((fxs) => fxs.length
          ? `<td><div class="fixchips">${fxs.map((fx) => `<span class="fx d${fx.diff}">${S.teams.get(fx.opp).short_name}${fx.home ? '' : ' (a)'}</span>`).join('')}</div></td>`
          : '<td><span class="fx dblank">—</span></td>').join('')}
        <td class="avg">${avg.toFixed(2)}</td>
      </tr>`).join('')}
    </tbody>`;
}

/* ---------------- orchestration ---------------- */
function rebuild() {
  $('loading').classList.add('show');
  $('loadingMsg').textContent = 'Scoring 500+ players & optimizing squad…';
  document.querySelectorAll('.tabpane').forEach((el) => el.classList.remove('active'));
  requestAnimationFrame(() => setTimeout(() => {
    S.gwFrom = parseInt($('gwFrom').value, 10);
    S.horizon = parseInt($('horizon').value, 10);
    S.budget = parseFloat($('budget').value) || 100;
    buildModel();
    S.squad = optimize();
    renderSquad(); renderPlayers(); renderCaptains(); renderFixtures();
    $('loading').classList.remove('show');
    document.querySelector('.tab.active').click();
  }, 30));
}

function wire() {
  document.querySelectorAll('.tab').forEach((btn) => btn.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b === btn));
    document.querySelectorAll('.tabpane').forEach((el) => el.classList.toggle('active', el.id === 'tab-' + btn.dataset.tab));
  }));
  $('rebuild').addEventListener('click', rebuild);
  $('gwFrom').addEventListener('change', rebuild);
  $('horizon').addEventListener('change', rebuild);
  $('fitOnly').addEventListener('click', () => {
    const b = $('fitOnly');
    b.classList.toggle('on');
    S.fitOnly = b.classList.contains('on');
    b.setAttribute('aria-checked', S.fitOnly);
    rebuild();
  });
  $('playerSearch').addEventListener('input', (e) => { S.search = e.target.value; renderPlayers(); });
  $('maxPrice').addEventListener('input', (e) => { S.maxPrice = parseFloat(e.target.value) || 16; renderPlayers(); });
  document.querySelectorAll('.pf').forEach((btn) => btn.addEventListener('click', () => {
    document.querySelectorAll('.pf').forEach((b) => b.classList.toggle('active', b === btn));
    S.posFilter = parseInt(btn.dataset.pos, 10);
    renderPlayers();
  }));
  document.querySelectorAll('.ptable th.sortable').forEach((th) => th.addEventListener('click', () => {
    const k = th.dataset.k;
    if (S.sortKey === k) S.sortDir *= -1; else { S.sortKey = k; S.sortDir = -1; }
    document.querySelectorAll('.ptable th.sortable').forEach((h) => {
      h.textContent = h.textContent.replace(/ [▾▴]$/, '');
      if (h === th) h.textContent += S.sortDir === -1 ? ' ▾' : ' ▴';
    });
    renderPlayers();
  }));
}

(async function main() {
  wire();
  try {
    await loadData();
    rebuild();
  } catch (err) {
    $('loadingMsg').textContent = 'Could not reach the FPL API: ' + err.message;
    $('loading').classList.add('show');
    console.error(err);
  }
})();
