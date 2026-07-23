// PitchIQ — local server: serves ./public and proxies the official FPL API
// (the FPL API blocks browser CORS, so the frontend calls /api/* here instead).
// Zero dependencies. Run: node server.js  →  http://localhost:4600

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 4600;
const PUBLIC_DIR = path.join(__dirname, 'public');
const FPL_HOST = 'fantasy.premierleague.com';
const CACHE_TTL_MS = 10 * 60 * 1000;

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

function proxyFpl(fplPath, res) {
  const hit = cache.get(fplPath);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'X-Cache': 'hit' });
    return res.end(hit.body);
  }
  const opts = {
    hostname: FPL_HOST,
    path: fplPath,
    headers: { 'User-Agent': 'Mozilla/5.0 (PitchIQ local analyzer)' },
  };
  https
    .get(opts, (up) => {
      if (up.statusCode !== 200) {
        res.writeHead(up.statusCode || 502, { 'Content-Type': 'application/json' });
        up.resume();
        return res.end(JSON.stringify({ error: `FPL API returned ${up.statusCode}` }));
      }
      const chunks = [];
      up.on('data', (c) => chunks.push(c));
      up.on('end', () => {
        const body = Buffer.concat(chunks);
        cache.set(fplPath, { at: Date.now(), body });
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'X-Cache': 'miss' });
        res.end(body);
      });
    })
    .on('error', (err) => {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    });
}

http
  .createServer((req, res) => {
    const url = new URL(req.url, `http://localhost:${PORT}`);
    if (url.pathname.startsWith('/api/')) {
      // pass through to fantasy.premierleague.com/api/...
      return proxyFpl(url.pathname + (url.search || ''), res);
    }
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
  });
