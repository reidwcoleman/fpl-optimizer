// PitchIQ — local server: serves ./public and proxies the official FPL API
// (the FPL API blocks browser CORS, so the frontend calls /api/* here instead).
//
// Beyond the plain proxy it exposes /api/history-bulk, which fans out to
// /api/element-summary/{id}/ for every player (~560 requests, 12 at a time),
// and returns one compact payload of multi-season per-player history. That
// feed is what powers the defensive-contribution, minutes-role and
// multi-season regression parts of the projection model — none of which are
// available from bootstrap-static alone (it zeroes CBIT/tackles/recoveries
// between seasons). Cached in memory + on disk so the ~8s fan-out happens once.
//
// Zero dependencies. Run: node server.js  →  http://localhost:4600

const http = require('http');
const https = require('https');
const zlib = require('zlib');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 4600;
const PUBLIC_DIR = path.join(__dirname, 'public');
const CACHE_DIR = path.join(__dirname, '.cache');
const FPL_HOST = 'fantasy.premierleague.com';
const CACHE_TTL_MS = 10 * 60 * 1000;
const HISTORY_TTL_MS = 12 * 60 * 60 * 1000;
const HISTORY_CONCURRENCY = 12;

const cache = new Map(); // url -> { at, body }

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

/* ---------------- raw FPL fetch ---------------- */
function fplGet(fplPath) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      { hostname: FPL_HOST, path: fplPath, headers: { 'User-Agent': 'Mozilla/5.0 (PitchIQ local analyzer)' } },
      (up) => {
        if (up.statusCode !== 200) {
          up.resume();
          return reject(new Error(`FPL API ${up.statusCode} for ${fplPath}`));
        }
        const chunks = [];
        up.on('data', (c) => chunks.push(c));
        up.on('end', () => resolve(Buffer.concat(chunks)));
      }
    );
    req.on('error', reject);
    req.setTimeout(20000, () => req.destroy(new Error('timeout')));
  });
}

function sendJson(res, buf, req, extraHeaders = {}) {
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'private, max-age=300',   // a reload inside 5 min never re-fetches
    ...extraHeaders,
  };
  const wantsGzip = (req.headers['accept-encoding'] || '').includes('gzip');
  if (wantsGzip && buf.length > 4096) {
    zlib.gzip(buf, (err, gz) => {
      if (err) {
        res.writeHead(200, headers);
        return res.end(buf);
      }
      res.writeHead(200, { ...headers, 'Content-Encoding': 'gzip' });
      res.end(gz);
    });
  } else {
    res.writeHead(200, headers);
    res.end(buf);
  }
}

/* ---------------- plain proxy ---------------- */
function proxyFpl(fplPath, req, res) {
  const hit = cache.get(fplPath);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return sendJson(res, hit.body, req, { 'X-Cache': 'hit' });
  fplGet(fplPath)
    .then((body) => {
      cache.set(fplPath, { at: Date.now(), body });
      sendJson(res, body, req, { 'X-Cache': 'miss' });
    })
    .catch((err) => {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    });
}

/* ---------------- bulk multi-season history ----------------
   Compact schema, one row per season per player:
   [season, mins, pts, starts, goals, assists, xG, xA, xGC, cs, gc,
    saves, penSaved, penMissed, bonus, bps, yellow, red, defActions, ownGoals]
   Numeric values rounded to 2dp — the whole player set lands around 1MB raw,
   ~180KB gzipped. -------------------------------------------------------- */
const HISTORY_FIELDS = [
  'season_name', 'minutes', 'total_points', 'starts', 'goals_scored', 'assists',
  'expected_goals', 'expected_assists', 'expected_goals_conceded', 'clean_sheets',
  'goals_conceded', 'saves', 'penalties_saved', 'penalties_missed', 'bonus', 'bps',
  'yellow_cards', 'red_cards', 'defensive_contribution', 'own_goals',
];

function packSeason(row) {
  return HISTORY_FIELDS.map((f) => {
    const v = row[f];
    if (f === 'season_name') return v;
    const n = typeof v === 'string' ? parseFloat(v) : v;
    return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
  });
}

let historyState = { at: 0, body: null, building: null, progress: null };

const historyCacheFile = () => path.join(CACHE_DIR, 'history-bulk.json');

function loadHistoryFromDisk() {
  try {
    const stat = fs.statSync(historyCacheFile());
    if (Date.now() - stat.mtimeMs > HISTORY_TTL_MS) return null;
    const body = fs.readFileSync(historyCacheFile());
    JSON.parse(body); // validate
    return { at: stat.mtimeMs, body };
  } catch {
    return null;
  }
}

async function buildHistory() {
  const boot = JSON.parse(await fplGet('/api/bootstrap-static/'));
  const ids = boot.elements.map((e) => e.id);
  const players = {};
  let done = 0;
  historyState.progress = { done: 0, total: ids.length };

  const queue = ids.slice();
  const worker = async () => {
    while (queue.length) {
      const id = queue.shift();
      try {
        const sum = JSON.parse(await fplGet(`/api/element-summary/${id}/`));
        players[id] = (sum.history_past || []).map(packSeason);
      } catch {
        players[id] = []; // one failed player just falls back to bootstrap-only data
      }
      done++;
      historyState.progress = { done, total: ids.length };
    }
  };
  await Promise.all(Array.from({ length: HISTORY_CONCURRENCY }, worker));

  const body = Buffer.from(JSON.stringify({ built: Date.now(), fields: HISTORY_FIELDS, players }));
  try {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    fs.writeFileSync(historyCacheFile(), body);
  } catch (err) {
    console.warn('history cache write failed:', err.message);
  }
  historyState.progress = null;
  return body;
}

function startHistoryBuild() {
  if (historyState.building) return historyState.building;
  console.log('· building multi-season history (≈560 player requests)…');
  const t0 = Date.now();
  historyState.building = buildHistory()
    .then((body) => {
      historyState.at = Date.now();
      historyState.body = body;
      historyState.building = null;
      console.log(`· history ready in ${((Date.now() - t0) / 1000).toFixed(1)}s (${(body.length / 1024).toFixed(0)}KB)`);
      return body;
    })
    .catch((err) => {
      historyState.building = null;
      throw err;
    });
  return historyState.building;
}

function serveHistory(req, res) {
  if (historyState.body && Date.now() - historyState.at < HISTORY_TTL_MS)
    return sendJson(res, historyState.body, req, { 'X-Cache': 'hit' });

  const disk = loadHistoryFromDisk();
  if (disk) {
    historyState.at = disk.at;
    historyState.body = disk.body;
    return sendJson(res, disk.body, req, { 'X-Cache': 'disk' });
  }

  startHistoryBuild()
    .then((body) => sendJson(res, body, req, { 'X-Cache': 'built' }))
    .catch((err) => {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    });
}

/* ---------------- snapshot ----------------
   Everything the model needs, in one gzipped request, carrying only the fields
   it actually reads. bootstrap-static alone is 1.3MB of which the engine uses a
   fraction; stripping it cuts the transfer and, more importantly, the JSON parse
   on the client — and makes the payload small enough for the browser to keep a
   local copy for instant startup. */
const ELEMENT_FIELDS = [
  'id', 'first_name', 'second_name', 'web_name', 'element_type', 'team', 'now_cost',
  'status', 'chance_of_playing_next_round', 'news', 'ep_next', 'form', 'points_per_game',
  'selected_by_percent', 'total_points', 'minutes', 'starts', 'goals_scored', 'assists',
  'expected_goals', 'expected_assists', 'expected_goals_conceded', 'clean_sheets',
  'goals_conceded', 'saves', 'penalties_saved', 'penalties_missed', 'bonus', 'bps',
  'yellow_cards', 'red_cards', 'defensive_contribution', 'own_goals',
  'penalties_order', 'corners_and_indirect_freekicks_order', 'direct_freekicks_order',
  'transfers_in_event', 'transfers_out_event',
];
const EVENT_FIELDS = ['id', 'name', 'deadline_time', 'finished', 'is_next', 'is_current', 'is_previous'];
const TEAM_FIELDS = ['id', 'name', 'short_name', 'code', 'strength_overall_home', 'strength_overall_away'];
const FIXTURE_FIELDS = ['id', 'event', 'team_h', 'team_a', 'team_h_difficulty', 'team_a_difficulty', 'kickoff_time', 'finished'];

const pick = (obj, fields) => {
  const out = {};
  for (const f of fields) out[f] = obj[f];
  return out;
};

let snapshotState = { at: 0, body: null, building: null };

async function buildSnapshot() {
  const [boot, fixtures, history] = await Promise.all([
    fplGet('/api/bootstrap-static/').then(JSON.parse),
    fplGet('/api/fixtures/').then(JSON.parse),
    (historyState.body && Date.now() - historyState.at < HISTORY_TTL_MS
      ? Promise.resolve(historyState.body)
      : startHistoryBuild()
    ).then((b) => JSON.parse(b)).catch(() => null),
  ]);
  // a stamp that moves when the picture really changes: the gameweek, prices
  // and availability. The client uses it to decide whether to re-optimise.
  const nextEvent = boot.events.find((e) => e.is_next) || boot.events.find((e) => !e.finished) || boot.events[0];
  let priceSum = 0, flagged = 0;
  for (const e of boot.elements) {
    priceSum += e.now_cost;
    if (e.status !== 'a') flagged++;
  }
  return Buffer.from(JSON.stringify({
    built: Date.now(),
    stamp: `${nextEvent ? nextEvent.id : 0}:${priceSum}:${flagged}:${boot.elements.length}`,
    nextEvent: nextEvent ? nextEvent.id : 1,
    events: boot.events.map((e) => pick(e, EVENT_FIELDS)),
    teams: boot.teams.map((t) => pick(t, TEAM_FIELDS)),
    elements: boot.elements.map((e) => pick(e, ELEMENT_FIELDS)),
    fixtures: fixtures.map((f) => pick(f, FIXTURE_FIELDS)),
    history: history ? history.players : null,
  }));
}

function serveSnapshot(req, res) {
  if (snapshotState.body && Date.now() - snapshotState.at < CACHE_TTL_MS)
    return sendJson(res, snapshotState.body, req, { 'X-Cache': 'hit' });
  if (!snapshotState.building) {
    snapshotState.building = buildSnapshot()
      .then((body) => {
        snapshotState = { at: Date.now(), body, building: null };
        return body;
      })
      .catch((err) => { snapshotState.building = null; throw err; });
  }
  snapshotState.building
    .then((body) => sendJson(res, body, req, { 'X-Cache': 'miss' }))
    .catch((err) => {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    });
}

/* ---------------- http ---------------- */
http
  .createServer((req, res) => {
    const url = new URL(req.url, `http://localhost:${PORT}`);

    if (url.pathname === '/api/snapshot') return serveSnapshot(req, res);
    if (url.pathname === '/api/history-bulk') return serveHistory(req, res);
    if (url.pathname === '/api/history-progress') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(historyState.progress || { done: 0, total: 0 }));
    }
    if (url.pathname.startsWith('/api/')) return proxyFpl(url.pathname + (url.search || ''), req, res);

    let file = url.pathname === '/' ? '/index.html' : url.pathname;
    file = path.normalize(file).replace(/^(\.\.[/\\])+/, '');
    const full = path.join(PUBLIC_DIR, file);
    if (!full.startsWith(PUBLIC_DIR)) {
      res.writeHead(403);
      return res.end('Forbidden');
    }
    fs.readFile(full, (err, data) => {
      if (err) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        return res.end('Not found');
      }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream' });
      res.end(data);
    });
  })
  .listen(PORT, () => {
    console.log(`PitchIQ running → http://localhost:${PORT}`);
    // warm history and the snapshot in the background so the first page load
    // never waits on the FPL API
    const disk = loadHistoryFromDisk();
    if (disk) { historyState.at = disk.at; historyState.body = disk.body; }
    Promise.resolve(disk ? null : startHistoryBuild())
      .then(() => buildSnapshot())
      .then((body) => {
        snapshotState = { at: Date.now(), body, building: null };
        console.log(`· snapshot warmed (${(body.length / 1024).toFixed(0)}KB)`);
      })
      .catch((err) => console.warn('warm failed:', err.message));
  });
