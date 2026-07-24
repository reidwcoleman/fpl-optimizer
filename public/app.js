/* =============================================================================
   PitchIQ — app shell: data loading, state, rendering
   Model lives in engine.js, squad selection in optimizer.js.
   ========================================================================== */

'use strict';

const POS = { 1: 'GK', 2: 'DEF', 3: 'MID', 4: 'FWD' };

const TEAM_COLORS = {
  ARS: '#EF0107', AVL: '#67122e', BOU: '#B50E12', BRE: '#e30613', BHA: '#0057B8',
  CHE: '#034694', COV: '#59a3d8', CRY: '#1B458F', EVE: '#003399', FUL: '#37383b',
  HUL: '#f18a00', IPS: '#3a64a3', LEE: '#c8a24c', LIV: '#C8102E', MCI: '#6CABDD',
  MUN: '#DA291C', NEW: '#241F20', NFO: '#DD0000', TOT: '#132257', SUN: '#eb172b',
  WHU: '#7A263A', WOL: '#FDB913', BUR: '#6C1D45', SOU: '#D71920', LEI: '#003090',
};

const S = {
  boot: null, fixtures: null, history: null, stamp: null, snapAt: 0,
  teams: new Map(),
  model: null, result: null,
  gwFrom: 1, horizon: 3, budget: 100, fitOnly: true, risk: 'balanced', tilt: 0,
  planGw: 0,
  locks: new Set(), bans: new Set(),
  sortKey: 'proj', sortDir: -1, posFilter: 0, search: '', maxPrice: 15.5, minStart: 0,
  capGw: 0,
  saved: null,          // the squad we already showed you, from a previous visit
};

/* =============================================================================
   Persistence. Two things live in localStorage: the data snapshot, so a revisit
   paints before the network answers, and the squad itself, so the app shows the
   same team every time you open it instead of re-rolling the search.
   ========================================================================== */
const LS = { snap: 'pitchiq.snapshot.v2', squad: 'pitchiq.squad.v2' };
const SNAP_MAX_AGE = 6 * 60 * 60 * 1000;

function lsGet(key) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
}
function lsSet(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); return true; }
  catch { return false; }   // private mode or quota — the app just runs without a cache
}

// what the squad depends on: change any of it and re-optimising is correct
const settingsKey = () =>
  [S.gwFrom, S.horizon, S.budget, S.risk, S.tilt, S.fitOnly,
    [...S.locks].sort().join('.'), [...S.bans].sort().join('.')].join('|');

function saveSquad(result) {
  if (!result || result.error) return;
  S.saved = {
    ids: result.squad.map((p) => p.id),
    settingsKey: settingsKey(),
    stamp: S.stamp,
    gwFrom: S.gwFrom,
    savedAt: Date.now(),
  };
  lsSet(LS.squad, S.saved);
}

const $ = (id) => document.getElementById(id);
const fmt1 = (n) => (Math.round(n * 10) / 10).toFixed(1);
const fmt2 = (n) => (Math.round(n * 100) / 100).toFixed(2);
const pct = (n) => `${Math.round(n * 100)}%`;
const price = (p) => (p.cost / 10).toFixed(1);
const byId = (id) => S.model.players.find((p) => p.id === id);

/* ---------------- data load ----------------
   One request carries the whole model input (slimmed and gzipped by the server).
   A copy is kept locally, so a revisit renders from it immediately and the
   network fetch only matters if the data has actually moved on. */
function applySnapshot(snap) {
  S.boot = { events: snap.events, teams: snap.teams, elements: snap.elements };
  S.fixtures = snap.fixtures;
  S.history = snap.history ? { players: snap.history } : null;
  S.stamp = snap.stamp;
  S.snapAt = snap.built;
  S.teams = new Map(snap.teams.map((t) => [t.id, t]));

  const next = snap.events.find((e) => e.is_next) || snap.events.find((e) => !e.finished) || snap.events[0];
  const nextId = next ? next.id : 1;
  if (!S.gwLocked) S.gwFrom = nextId;

  $('gwFrom').innerHTML = snap.events
    .map((e) => `<option value="${e.id}" ${e.id === S.gwFrom ? 'selected' : ''}>GW ${e.id}${e.is_next ? ' (next)' : ''}</option>`)
    .join('');

  const y = new Date(next ? next.deadline_time : Date.now()).getFullYear();
  const preseason = !snap.events.some((e) => e.finished);
  const seasonLabel = `${y - (nextId > 20 ? 1 : 0)}/${String((y % 100) + (nextId > 20 ? 0 : 1)).padStart(2, '0')}`;
  $('seasonChip').textContent =
    `${seasonLabel} · ${preseason ? 'pre-season' : 'GW ' + nextId + ' next'} · ${snap.elements.length} players · ${S.history ? 'multi-season' : 'single-season'} model`;
}

function fetchSnapshot() {
  return fetch('/api/snapshot').then((r) => {
    if (!r.ok) throw new Error(`snapshot ${r.status}`);
    return r.json();
  });
}

/* ---------------- small render helpers ---------------- */
const shirtColor = (p) => TEAM_COLORS[p.teamShort] || '#3a4a38';

function fixChips(p, n = 5) {
  const chips = p.fixtures.slice(0, n).map((fx) =>
    `<span class="fx d${fx.diff}" title="${S.teams.get(fx.opp).name} · ${fx.home ? 'home' : 'away'} · ${fmt2(fx.mean)} pts">${S.teams.get(fx.opp).short_name}${fx.home ? '' : ' (a)'}</span>`);
  if (!chips.length) chips.push('<span class="fx dblank">BLANK</span>');
  return `<div class="fixchips">${chips.join('')}</div>`;
}

function setPieceBadges(p) {
  const out = [];
  if (p.setPieces.pen === 1) out.push('<span class="sp pen" title="First-choice penalties">P</span>');
  else if (p.setPieces.pen === 2) out.push('<span class="sp pen2" title="Second-choice penalties">p</span>');
  if (p.setPieces.ck === 1) out.push('<span class="sp ck" title="First-choice corners">C</span>');
  if (p.setPieces.fk === 1) out.push('<span class="sp fk" title="First-choice free kicks">F</span>');
  return out.join('');
}

function playerCard(p, opts = {}) {
  const badge = opts.captain ? '<div class="badge">C</div>' : opts.vice ? '<div class="badge vice">V</div>' : '';
  const gwPts = opts.gwIndex != null ? p.gwMean[opts.gwIndex] : p.proj;
  return `<div class="pcard" data-pid="${p.id}" style="--tc:${shirtColor(p)}; animation-delay:${(opts.idx || 0) * 40}ms">
    ${badge}
    <div class="shirt"></div>
    <div class="nm">${p.name}${p.flagged ? ' <span class="warn" title="' + (p.news || 'flagged') + '">⚠︎</span>' : ''}</div>
    <div class="meta">${p.teamShort} · £${price(p)}</div>
    <div class="pts">${fmt1(gwPts)} pts</div>
    <div class="mins" title="Expected minutes">${Math.round(p.xMins)}′</div>
  </div>`;
}

/* ---------------- squad tab ---------------- */
function renderGwStrip() {
  const r = S.result;
  if (!r || r.error) { $('gwStrip').innerHTML = ''; return; }
  $('gwStrip').innerHTML = r.plan.map((row, i) => `
    <button class="gwcard ${i === S.planGw ? 'active' : ''}" data-gw="${i}">
      <div class="g">GW ${row.gw}</div>
      <div class="v">${fmt1(row.expected)}</div>
      <div class="f">${row.formation} · C ${row.captain.name}</div>
    </button>`).join('');
  document.querySelectorAll('.gwcard').forEach((b) => b.addEventListener('click', () => {
    S.planGw = parseInt(b.dataset.gw, 10);
    renderSquad();
  }));
}

function renderSquad() {
  const r = S.result;
  if (!r || r.error) {
    $('pitch').innerHTML = `<p class="empty">${r ? r.error : 'No squad yet.'}</p>`;
    $('bench').innerHTML = '';
    $('squadStats').innerHTML = '';
    $('chipHints').innerHTML = '';
    return;
  }
  const row = r.plan[Math.min(S.planGw, r.plan.length - 1)];
  const gwIndex = r.plan.indexOf(row);
  const rows = { 1: [], 2: [], 3: [], 4: [] };
  for (const p of row.xi) rows[p.pos].push(p);
  let idx = 0;
  $('pitch').innerHTML = [1, 2, 3, 4]
    .map((pos) => `<div class="prow">${rows[pos]
      .map((p) => playerCard(p, { captain: p === row.captain, vice: p === row.vice, idx: idx++, gwIndex }))
      .join('')}</div>`)
    .join('');
  $('bench').innerHTML = '<div class="bench-label">Bench — in auto-sub order</div>' +
    row.bench.map((p, i) => playerCard(p, { idx: i, gwIndex })).join('');

  const horizonPts = r.plan.reduce((s, x) => s + x.expected, 0);
  const bank = Math.round(S.budget * 10) - r.cost;
  $('squadStats').innerHTML = `
    <div class="tile"><div class="v">${fmt1(horizonPts)}</div><div class="k">Proj pts, GW ${r.plan[0].gw}–${r.plan[r.plan.length - 1].gw} (C×2)</div></div>
    <div class="tile"><div class="v alt">${fmt1(row.expected)}</div><div class="k">GW ${row.gw} projection</div></div>
    <div class="tile"><div class="v">£${(r.cost / 10).toFixed(1)}m</div><div class="k">Squad cost</div></div>
    <div class="tile"><div class="v alt">£${(bank / 10).toFixed(1)}m</div><div class="k">In the bank</div></div>`;

  const tc = r.chips.tripleCaptain, bb = r.chips.benchBoost;
  $('chipHints').innerHTML = `
    <div class="chip-row"><b>Triple Captain</b><span>GW ${tc.gw} · ${tc.captain.name} · +${fmt1(tc.capExtra)} extra</span></div>
    <div class="chip-row"><b>Bench Boost</b><span>GW ${bb.gw} · bench worth ${fmt1(bb.benchFull)} pts</span></div>
    <div class="chip-row"><b>Auto-subs</b><span>${fmt1(r.plan.reduce((s, x) => s + x.benchVal, 0))} pts expected from the bench across the horizon</span></div>`;

  renderNotes(row);
  renderGwStrip();
  renderSquadState();
  wirePlayerCards();
}

/* Says plainly whether this is the team you already had, and why. */
function renderSquadState() {
  const r = S.result;
  const el = $('squadState');
  if (!r || r.error) { el.innerHTML = ''; return; }
  const savedWhen = S.saved && S.saved.savedAt
    ? new Date(S.saved.savedAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
    : null;

  let icon = '◆', text;
  if (r.kept) {
    icon = '🔒';
    const gain = r.forgoneGain;
    text = `<b>Your saved squad</b> — same 15 as last time${savedWhen ? `, first built ${savedWhen}` : ''}.` +
      (r.replanned
        ? ` Nothing has changed that could move it, so it was re-planned against today's numbers rather than re-picked.`
        : gain != null && gain > 0.01
          ? ` The best alternative the search found is only <b>+${fmt1(gain)} pts</b> better, which isn't worth tearing the team up for.`
          : ` The search found nothing better.`);
  } else if (r.hadIncumbent && r.fresh) {
    text = r.changes === 0
      ? `<b>Fresh search run</b> — it landed on the same 15 you already had.`
      : `<b>Fresh search run</b> — ${r.changes} change${r.changes === 1 ? '' : 's'} from your saved team. Saved as your squad.`;
  } else if (r.hadIncumbent) {
    text = r.changes === 0
      ? `<b>Re-optimised</b> — your saved 15 are still the pick under these settings.`
      : `<b>Squad updated</b> — ${r.changes} change${r.changes === 1 ? '' : 's'} from your saved team, because your settings or the gameweek moved and the gain was worth taking. Saved as your squad.`;
  } else {
    text = `<b>New squad built and saved.</b> It stays put on every visit until the gameweek moves on or you change a setting.`;
  }
  el.innerHTML = `<span class="ss-icon">${icon}</span><span>${text}</span>
    <button id="freshBuild" class="ss-btn">Build a fresh squad</button>`;
  $('freshBuild').addEventListener('click', () => rebuildSquadOnly({ forceFresh: true }));
}

function renderNotes(row) {
  const preseason = !S.boot.events.some((e) => e.finished);
  const excluded = S.model.players.filter((p) => p.flagged).length;
  const r = S.result;
  const stackTeams = {};
  for (const p of row.xi) if (p.pos <= 2) stackTeams[p.teamShort] = (stackTeams[p.teamShort] || 0) + 1;
  const stacks = Object.entries(stackTeams).filter(([, n]) => n > 1).map(([t, n]) => `${n}× ${t}`);
  const riskWord = { safe: 'floor-protecting', balanced: 'expectation-maximising', aggressive: 'ceiling-chasing' }[S.risk];

  $('modelNotes').innerHTML = [
    `Every projection is a full points <b>distribution</b> per fixture — appearance, goals, assists, clean sheets, concessions, saves, defensive contribution, bonus and cards convolved together, mixed over start / cameo / absent minutes branches.`,
    `Squad chosen by a ${riskWord} search that re-picks the XI, captain and auto-subs <b>separately for each gameweek</b>, so ${r.plan.length > 1 ? 'fixture swings across GW ' + r.plan[0].gw + '–' + r.plan[r.plan.length - 1].gw : 'this gameweek'} are priced properly.`,
    `Captain <b>${row.captain.name}</b> for GW ${row.gw} (${fmt1(row.captain.gwMean[S.planGw])} pts, ${pct(row.captain.gwHaul[S.planGw])} chance of 10+). Vice ${row.vice ? row.vice.name : '—'}.`,
    stacks.length ? `Defensive stack: ${stacks.join(', ')} — shared clean-sheet exposure, ${S.risk === 'safe' ? 'kept minimal for a steadier floor' : S.risk === 'aggressive' ? 'deliberate for a higher ceiling' : 'accepted where the points justify it'}.` : `No defensive stack — clean-sheet exposure is spread across clubs.`,
    S.history
      ? `Rates blend every past season FPL exposes for a player, each one weighted 55% of the season after it, then shrunk toward the positional league average in proportion to how few minutes back them.`
      : `Multi-season history unavailable — running on the current bootstrap season only.`,
    preseason
      ? `Pre-season: role and minutes come from the club depth chart (last-season minutes, start share, price, ep_next and ownership), not from this season's team news.`
      : `In-season: 30-day form tilts every projection, and news flags feed straight into the minutes model.`,
    S.fitOnly
      ? `${excluded} flagged players excluded — switch off "Fully fit only" to include them weighted by chance of playing.`
      : `Flagged players included, weighted by their reported chance of playing.`,
    `Constraints: £${S.budget}m, 2 GK / 5 DEF / 5 MID / 3 FWD, max 3 per club${S.locks.size ? `, ${S.locks.size} locked` : ''}${S.bans.size ? `, ${S.bans.size} excluded` : ''}. ${r.poolSize} candidates searched.`,
    `The search is deterministic and remembers your squad, so identical inputs always give the identical team. It re-picks only when the gameweek advances, you change a setting, or one of your 15 stops being selectable — and even then it keeps them unless the alternative is clearly better.`,
  ].map((t) => `<li>${t}</li>`).join('');
}

/* ---------------- player rankings ---------------- */
function renderPlayers() {
  let list = S.model.players.filter((p) => p.cost / 10 <= S.maxPrice && p.pStart * 100 >= S.minStart);
  if (S.posFilter) list = list.filter((p) => p.pos === S.posFilter);
  if (S.search) {
    const q = S.search.toLowerCase();
    list = list.filter((p) =>
      p.fullName.toLowerCase().includes(q) || p.name.toLowerCase().includes(q) ||
      p.teamShort.toLowerCase().includes(q) || p.teamName.toLowerCase().includes(q));
  }
  list = list.slice().sort((a, b) =>
    S.sortDir === -1 ? b[S.sortKey] - a[S.sortKey] || b.proj - a.proj
      : a[S.sortKey] - b[S.sortKey] || b.proj - a.proj);

  const shown = list.slice(0, 140);
  $('playerRows').innerHTML = shown.map((p, i) => `
    <tr data-pid="${p.id}" class="${S.locks.has(p.id) ? 'locked' : ''}${S.bans.has(p.id) ? ' banned' : ''}">
      <td>${i + 1}</td>
      <td class="left"><span class="pname">${p.name}</span><span class="tm">${p.teamShort}</span>${setPieceBadges(p)}${p.flagged ? ' <span class="warn" title="' + (p.news || 'flagged') + '">⚠︎</span>' : ''}</td>
      <td><span class="posbadge pos${p.pos}">${POS[p.pos]}</span></td>
      <td>£${price(p)}</td>
      <td class="projcell">${fmt1(p.proj)}</td>
      <td>${fmt1(p.perGw)}</td>
      <td>${Math.round(p.xMins)}</td>
      <td>${Math.round(p.pStart * 100)}</td>
      <td class="up">${fmt1(p.ceiling)}</td>
      <td class="down">${fmt1(p.floor)}</td>
      <td>${Math.round(p.pHaul * 100)}</td>
      <td>${fmt2(p.value)}</td>
      <td>${p.own.toFixed(1)}</td>
      <td>${fixChips(p)}</td>
      <td class="pickcell">
        <button class="mini lock ${S.locks.has(p.id) ? 'on' : ''}" data-act="lock" data-pid="${p.id}" title="Force into the squad">🔒</button>
        <button class="mini ban ${S.bans.has(p.id) ? 'on' : ''}" data-act="ban" data-pid="${p.id}" title="Exclude from the squad">🚫</button>
      </td>
    </tr>`).join('');
  $('playerHint').textContent =
    `Showing ${shown.length} of ${list.length} matching players. Click any row for the full breakdown — components, fixture-by-fixture lambdas and the points distribution. Lock 🔒 or exclude 🚫 to steer the optimiser, then rebuild.`;
  wirePlayerRows();
}

/* ---------------- captaincy ---------------- */
function renderCaptains() {
  const gwIdx = Math.min(S.capGw, S.model.gws.length - 1);
  const pool = S.model.players
    .filter((p) => (S.fitOnly ? !p.flagged : p.avail > 0.4))
    .slice()
    .sort((a, b) => b.gwMean[gwIdx] - a.gwMean[gwIdx])
    .slice(0, 12);
  const max = pool[0] ? pool[0].gwMean[gwIdx] : 1;
  const gw = S.model.gws[gwIdx];

  $('capNote').textContent = `Doubled projections for GW ${gw}, with the chance of a 10+ haul and of a ≤2 blank from the same distribution.`;
  $('capList').innerHTML = pool.map((p, i) => {
    const fx = p.fixtures.filter((f) => f.gw === gw);
    const fxLabel = fx.length
      ? fx.map((f) => `${S.teams.get(f.opp).short_name}${f.home ? ' (H)' : ' (A)'}`).join(' + ')
      : 'BLANK';
    return `
    <div class="cap-row" data-pid="${p.id}" style="animation-delay:${i * 50}ms">
      <div class="rank">${String(i + 1).padStart(2, '0')}</div>
      <div>
        <div class="cap-name">${p.name}<span class="tm">${p.teamName} · ${POS[p.pos]} · £${price(p)} · ${fxLabel}</span></div>
        <div class="cap-bar"><i style="width:${(p.gwMean[gwIdx] / max) * 100}%"></i></div>
        <div class="cap-sub">
          <span class="up">haul 10+ ${Math.round(p.gwHaul[gwIdx] * 100)}%</span>
          <span class="down">blank ≤2 ${Math.round(p.gwBlank[gwIdx] * 100)}%</span>
          <span>start ${Math.round(p.pStart * 100)}%</span>
          <span>owned ${p.own.toFixed(1)}%</span>
        </div>
      </div>
      <div class="cap-pts"><div class="n">${fmt1(p.gwMean[gwIdx] * 2)}</div><div class="l">as captain</div></div>
    </div>`;
  }).join('');
  document.querySelectorAll('.cap-row').forEach((el) =>
    el.addEventListener('click', () => openDrawer(parseInt(el.dataset.pid, 10))));
}

/* ---------------- teams & fixtures ---------------- */
function renderFixtures() {
  const gws = [];
  for (let gw = S.gwFrom; gw < S.gwFrom + Math.max(S.horizon, 6) && gw <= 38; gw++) gws.push(gw);
  const rows = [...S.teams.values()].map((t) => {
    const cells = gws.map((gw) => S.model.teamFixtures(t.id, gw));
    const all = cells.flat();
    const avg = all.length ? all.reduce((s, f) => s + f.diff, 0) / all.length : 5;
    return { t, cells, avg, rating: S.model.teamRating.get(t.id) };
  }).sort((a, b) => a.avg - b.avg);

  $('fixTable').innerHTML = `
    <thead><tr>
      <th style="text-align:left;padding-left:16px">Team</th>
      <th title="Model expected goals scored per match">xGF</th>
      <th title="Model expected goals conceded per match">xGA</th>
      ${gws.map((g) => `<th>GW${g}</th>`).join('')}
      <th>Avg FDR</th>
    </tr></thead>
    <tbody>${rows.map(({ t, cells, avg, rating }) => `
      <tr>
        <td class="teamcell">${t.name}${rating.reliability < 0.5 ? ' <span class="tagline" title="Little or no Premier League data — rating leans on FPL difficulty">new</span>' : ''}</td>
        <td class="rate up">${rating.baseFor.toFixed(2)}</td>
        <td class="rate down">${rating.baseAgainst.toFixed(2)}</td>
        ${cells.map((fxs) => fxs.length
          ? `<td><div class="fixchips">${fxs.map((fx) => `<span class="fx d${fx.diff}">${S.teams.get(fx.opp).short_name}${fx.home ? '' : ' (a)'}</span>`).join('')}</div></td>`
          : '<td><span class="fx dblank">—</span></td>').join('')}
        <td class="avg">${avg.toFixed(2)}</td>
      </tr>`).join('')}
    </tbody>`;
}

/* ---------------- player drawer ---------------- */
const COMP_LABELS = {
  appearance: 'Appearance', goals: 'Goals', assists: 'Assists', cs: 'Clean sheets',
  conceded: 'Goals conceded', saves: 'Saves', dc: 'Defensive contribution',
  bonus: 'Bonus', cards: 'Cards',
};

function histogram(pmf) {
  if (!pmf) return '';
  const bars = [];
  const lo = Math.max(pmf.min, -2);
  const hi = Math.min(pmf.min + pmf.p.length - 1, Math.max(lo + 34, 18));
  let peak = 0;
  for (let v = lo; v <= hi; v++) peak = Math.max(peak, pmf.p[v - pmf.min] || 0);
  for (let v = lo; v <= hi; v++) {
    const pr = pmf.p[v - pmf.min] || 0;
    bars.push(`<div class="hbar" style="height:${peak ? (pr / peak) * 100 : 0}%" title="${v} pts · ${(pr * 100).toFixed(1)}%"></div>`);
  }
  return `<div class="hist">${bars.join('')}</div><div class="hist-axis"><span>${lo}</span><span>points over the horizon</span><span>${hi}</span></div>`;
}

function openDrawer(pid) {
  const p = byId(pid);
  if (!p) return;
  const comps = Object.entries(p.comps).filter(([, v]) => Math.abs(v) > 0.005);
  const maxAbs = Math.max(...comps.map(([, v]) => Math.abs(v)), 0.1);

  const fixtureRows = p.fixtures.map((fx) => `
    <tr>
      <td>GW${fx.gw}</td>
      <td class="left">${S.teams.get(fx.opp).short_name} ${fx.home ? '(H)' : '(A)'}</td>
      <td><span class="fx d${fx.diff}">${fx.diff}</span></td>
      <td>${fx.lamFor.toFixed(2)}</td>
      <td>${fx.lamAgainst.toFixed(2)}</td>
      <td>${Math.round(fx.csProb * 100)}%</td>
      <td class="projcell">${fmt2(fx.mean)}</td>
    </tr>`).join('') || '<tr><td colspan="7" class="left">No fixtures in this horizon — blank gameweek.</td></tr>';

  $('drawerBody').innerHTML = `
    <div class="dhead" style="--tc:${shirtColor(p)}">
      <div class="dshirt"></div>
      <div>
        <h2>${p.fullName}</h2>
        <p>${p.teamName} · <span class="posbadge pos${p.pos}">${POS[p.pos]}</span> · £${price(p)}m · ${p.own.toFixed(1)}% owned ${setPieceBadges(p)}</p>
        ${p.flagged ? `<p class="warnline">⚠︎ ${p.news || 'Flagged by FPL'}</p>` : ''}
      </div>
    </div>

    <div class="dgrid">
      <div class="dstat"><div class="v">${fmt1(p.proj)}</div><div class="k">Projected pts</div></div>
      <div class="dstat"><div class="v alt">${fmt1(p.perGw)}</div><div class="k">Per gameweek</div></div>
      <div class="dstat"><div class="v up">${fmt1(p.ceiling)}</div><div class="k">Ceiling (90th)</div></div>
      <div class="dstat"><div class="v down">${fmt1(p.floor)}</div><div class="k">Floor (10th)</div></div>
      <div class="dstat"><div class="v">${Math.round(p.xMins)}′</div><div class="k">Expected minutes</div></div>
      <div class="dstat"><div class="v">${Math.round(p.pStart * 100)}%</div><div class="k">Starts · depth #${p.depth + 1}</div></div>
      <div class="dstat"><div class="v">${Math.round(p.pHaul * 100)}%</div><div class="k">Best-GW haul 10+</div></div>
      <div class="dstat"><div class="v">${fmt2(p.value)}</div><div class="k">Pts per £m</div></div>
    </div>

    <h3 class="dsec">Where the points come from</h3>
    <div class="compbars">
      ${comps.map(([k, v]) => `
        <div class="crow">
          <span class="cl">${COMP_LABELS[k] || k}</span>
          <span class="ctrack"><i class="${v < 0 ? 'neg' : ''}" style="width:${(Math.abs(v) / maxAbs) * 100}%"></i></span>
          <span class="cv ${v < 0 ? 'down' : ''}">${v > 0 ? '+' : ''}${fmt2(v)}</span>
        </div>`).join('')}
    </div>

    <h3 class="dsec">Underlying rates (per 90, shrunk)</h3>
    <div class="ratesgrid">
      <div><b>${fmt2(p.xg90)}</b><span>xG</span></div>
      <div><b>${fmt2(p.xa90)}</b><span>xA</span></div>
      <div><b>${fmt1(p.dc90)}</b><span>def. actions</span></div>
      <div><b>${fmt2(p.bonus90)}</b><span>bonus</span></div>
      <div><b>${fmt1(p.bps90)}</b><span>BPS</span></div>
      ${p.pos === 1 ? `<div><b>${fmt1(p.saves90)}</b><span>saves</span></div>` : ''}
      <div><b>${Math.round(p.mins)}</b><span>weighted mins</span></div>
      <div><b>${p.seasonCount}</b><span>seasons used</span></div>
    </div>

    <h3 class="dsec">Fixture by fixture</h3>
    <table class="dtable">
      <thead><tr><th>GW</th><th class="left">Opp</th><th>FDR</th><th title="Model expected goals for the player's team">xGF</th><th title="Model expected goals against">xGA</th><th>CS</th><th>Pts</th></tr></thead>
      <tbody>${fixtureRows}</tbody>
    </table>

    <h3 class="dsec">Points distribution over the horizon</h3>
    ${p.pmf ? histogram(p.pmf) : '<p class="dnote">Distribution detail is computed for the top 340 projected players.</p>'}

    <div class="dactions">
      <button class="mini lock ${S.locks.has(p.id) ? 'on' : ''}" data-act="lock" data-pid="${p.id}">🔒 ${S.locks.has(p.id) ? 'Locked in' : 'Lock into squad'}</button>
      <button class="mini ban ${S.bans.has(p.id) ? 'on' : ''}" data-act="ban" data-pid="${p.id}">🚫 ${S.bans.has(p.id) ? 'Excluded' : 'Exclude'}</button>
    </div>`;

  $('drawer').hidden = false;
  $('drawerScrim').hidden = false;
  requestAnimationFrame(() => $('drawer').classList.add('open'));
  $('drawerBody').querySelectorAll('[data-act]').forEach((b) =>
    b.addEventListener('click', () => { togglePick(b.dataset.act, parseInt(b.dataset.pid, 10)); openDrawer(pid); }));
}

function closeDrawer() {
  $('drawer').classList.remove('open');
  setTimeout(() => { $('drawer').hidden = true; $('drawerScrim').hidden = true; }, 220);
}

/* ---------------- locks & bans ---------------- */
function togglePick(act, pid) {
  const set = act === 'lock' ? S.locks : S.bans;
  const other = act === 'lock' ? S.bans : S.locks;
  if (set.has(pid)) set.delete(pid);
  else { set.add(pid); other.delete(pid); }
  renderPinbar();
  renderPlayers();
}

function renderPinbar() {
  const bar = $('pinbar');
  if (!S.locks.size && !S.bans.size) { bar.hidden = true; bar.innerHTML = ''; return; }
  const chip = (pid, kind) => {
    const p = byId(pid);
    return `<span class="pin ${kind}">${kind === 'lock' ? '🔒' : '🚫'} ${p ? p.name : pid}<button data-act="${kind}" data-pid="${pid}" aria-label="remove">✕</button></span>`;
  };
  bar.hidden = false;
  bar.innerHTML =
    `<span class="pin-label">Constraints</span>` +
    [...S.locks].map((id) => chip(id, 'lock')).join('') +
    [...S.bans].map((id) => chip(id, 'ban')).join('') +
    `<button class="pin-apply" id="pinApply">Rebuild with these</button>
     <button class="pin-clear" id="pinClear">Clear</button>`;
  bar.querySelectorAll('[data-act]').forEach((b) =>
    b.addEventListener('click', () => togglePick(b.dataset.act, parseInt(b.dataset.pid, 10))));
  $('pinApply').addEventListener('click', () => {
    document.querySelector('.tab[data-tab="squad"]').click();   // show them what changed
    rebuildSquadOnly({ deliberate: true });
  });
  $('pinClear').addEventListener('click', () => { S.locks.clear(); S.bans.clear(); renderPinbar(); renderPlayers(); });
}

/* ---------------- wiring ---------------- */
function wirePlayerCards() {
  document.querySelectorAll('.pcard[data-pid]').forEach((el) =>
    el.addEventListener('click', () => openDrawer(parseInt(el.dataset.pid, 10))));
}
function wirePlayerRows() {
  $('playerRows').querySelectorAll('tr[data-pid]').forEach((tr) => {
    tr.addEventListener('click', (e) => {
      if (e.target.closest('[data-act]')) return;
      openDrawer(parseInt(tr.dataset.pid, 10));
    });
  });
  $('playerRows').querySelectorAll('[data-act]').forEach((b) =>
    b.addEventListener('click', () => togglePick(b.dataset.act, parseInt(b.dataset.pid, 10))));
}

/* ---------------- orchestration ---------------- */
function readControls() {
  S.gwFrom = parseInt($('gwFrom').value, 10);
  S.horizon = parseInt($('horizon').value, 10);
  S.budget = parseFloat($('budget').value) || 100;
  S.risk = $('risk').value;
  S.tilt = parseInt($('tilt').value, 10) / 100;
}

// A stable seed: the same settings and gameweek always drive the same search,
// so the squad doesn't wander between visits. It moves on when the gameweek does.
function searchSeed() {
  const str = settingsKey();
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

/* Re-optimise only when something that could legitimately move the squad has
   moved: your settings, the gameweek, or a saved player who is no longer
   selectable. Otherwise re-plan the saved 15 against the fresh projections. */
function runOptimizer(opts = {}) {
  const saved = S.saved;
  const sameSetup = saved && saved.settingsKey === settingsKey();
  const planOnly = !opts.forceFresh && sameSetup;
  // When you deliberately change a setting you are asking for a different
  // answer, so the bar for changing players drops. A passive reload or a new
  // gameweek keeps the high bar that stops the team wandering on its own.
  const hysteresis = opts.deliberate ? 0.15 : undefined;

  S.result = Optimizer.optimize({
    players: S.model.players,
    gws: S.model.gws,
    budget: S.budget,
    risk: S.risk,
    ownershipTilt: S.tilt,
    fitOnly: S.fitOnly,
    locks: S.locks,
    bans: S.bans,
    seed: searchSeed(),
    incumbent: saved ? saved.ids : null,
    planOnly, hysteresis,
    forceFresh: opts.forceFresh,
  });
  S.planGw = 0;
  if (!S.result.error) {
    S.result.fresh = !!opts.forceFresh;
    saveSquad(S.result);
  }
}

// Only curtain the page for work that will actually be felt — re-planning a
// saved squad finishes in a couple of milliseconds and a spinner flash for that
// reads as slower than doing nothing.
function withSpinner(msg, work, heavy = true) {
  if (!heavy) { work(); return; }
  $('loading').classList.add('show');
  $('loadingMsg').textContent = msg;
  document.querySelectorAll('.tabpane').forEach((el) => el.classList.remove('active'));
  requestAnimationFrame(() => {
    work();
    $('loading').classList.remove('show');
    document.querySelector('.tab.active').click();
  });
}

function buildModel() {
  S.model = Engine.build({
    boot: S.boot, fixtures: S.fixtures, history: S.history,
    teams: S.teams, gwFrom: S.gwFrom, horizon: S.horizon,
  });
  S.capGw = 0;
  $('capGw').innerHTML = S.model.gws.map((g, i) => `<option value="${i}">GW ${g}</option>`).join('');
}

function renderAll() {
  renderSquad(); renderPlayers(); renderCaptains(); renderFixtures(); renderPinbar();
}

// synchronous full pass — used for the first paint, where showing a spinner for
// a couple of hundred milliseconds is worse than just rendering
function buildNow(opts = {}) {
  const t0 = performance.now();
  readControls();
  buildModel();
  runOptimizer(opts);
  renderAll();
  console.log(`PitchIQ · model+plan in ${(performance.now() - t0).toFixed(0)}ms${S.result.kept ? ' (kept saved squad)' : ''}`);
}

function rebuild(opts = {}) {
  withSpinner(opts.forceFresh ? 'Searching for a new squad…' : 'Rebuilding projections…', () => buildNow(opts));
}

function rebuildSquadOnly(opts = {}) {
  readControls();
  const willSearch = opts.forceFresh || !S.saved || S.saved.settingsKey !== settingsKey();
  withSpinner(opts.forceFresh ? 'Searching for a new squad…' : 'Re-optimising squad…', () => {
    runOptimizer(opts);
    renderSquad();
  }, willSearch);
}

function wire() {
  document.querySelectorAll('.tab').forEach((btn) => btn.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b === btn));
    document.querySelectorAll('.tabpane').forEach((el) => el.classList.toggle('active', el.id === 'tab-' + btn.dataset.tab));
  }));
  $('rebuild').addEventListener('click', () => rebuildSquadOnly({ forceFresh: true }));
  $('gwFrom').addEventListener('change', () => { S.gwLocked = true; rebuild({ deliberate: true }); });
  $('horizon').addEventListener('change', () => rebuild({ deliberate: true }));
  $('risk').addEventListener('change', () => rebuildSquadOnly({ deliberate: true }));
  $('tilt').addEventListener('change', () => rebuildSquadOnly({ deliberate: true }));
  $('budget').addEventListener('change', () => rebuildSquadOnly({ deliberate: true }));
  $('fitOnly').addEventListener('click', () => {
    const b = $('fitOnly');
    b.classList.toggle('on');
    S.fitOnly = b.classList.contains('on');
    b.setAttribute('aria-checked', S.fitOnly);
    rebuildSquadOnly({ deliberate: true });
  });
  $('capGw').addEventListener('change', (e) => { S.capGw = parseInt(e.target.value, 10); renderCaptains(); });
  $('playerSearch').addEventListener('input', (e) => { S.search = e.target.value; renderPlayers(); });
  $('maxPrice').addEventListener('input', (e) => { S.maxPrice = parseFloat(e.target.value) || 16; renderPlayers(); });
  $('minStart').addEventListener('input', (e) => { S.minStart = parseFloat(e.target.value) || 0; renderPlayers(); });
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
  $('drawerClose').addEventListener('click', closeDrawer);
  $('drawerScrim').addEventListener('click', closeDrawer);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeDrawer(); });
}

(async function main() {
  wire();
  S.saved = lsGet(LS.squad);

  const cached = lsGet(LS.snap);
  const cacheUsable = cached && cached.built && Date.now() - cached.built < SNAP_MAX_AGE;
  let painted = false;

  // 1. paint from the local copy straight away, if we have a fresh-enough one
  if (cacheUsable) {
    try {
      applySnapshot(cached);
      buildNow();               // fast enough that a spinner would only flicker
      $('loading').classList.remove('show');
      document.querySelector('.tab.active').click();
      painted = true;
    } catch (err) {
      console.warn('cached snapshot unusable, refetching', err);
    }
  }

  // 2. then go and see whether anything actually changed
  try {
    if (!painted) {
      $('loading').classList.add('show');
      $('loadingMsg').textContent = 'Pulling live FPL data…';
    }
    const snap = await fetchSnapshot();
    lsSet(LS.snap, snap);
    if (!painted) {
      applySnapshot(snap);
      buildNow();
      $('loading').classList.remove('show');
      document.querySelector('.tab.active').click();
    } else if (snap.stamp !== S.stamp) {
      // prices, news or the gameweek moved: refresh the numbers in place. The
      // squad is preserved unless one of its players is no longer selectable.
      const wasGw = S.gwFrom;
      applySnapshot(snap);
      buildNow();
      document.querySelector('.tab.active').click();
      console.log(`PitchIQ · data updated${S.gwFrom !== wasGw ? ` (now planning from GW ${S.gwFrom})` : ''}`);
    }
  } catch (err) {
    if (!painted) {
      $('loadingMsg').textContent = 'Could not reach the FPL API: ' + err.message;
      $('loading').classList.add('show');
    } else {
      console.warn('background refresh failed, showing cached data:', err.message);
    }
    console.error(err);
  }
})();
