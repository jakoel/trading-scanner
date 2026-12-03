import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from './lib/db.js';
import { createApi, HttpError } from './lib/api.js';

const here = dirname(fileURLToPath(import.meta.url));
const pub = join(here, 'public');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css', '.gz': 'application/gzip', '.json': 'application/json' };

// naive per-IP limiter for the write/lookup endpoints (mitigates contact scraping)
const hits = new Map();
function limited(ip, max = 30, windowMs = 3600_000) {
  const now = Date.now();
  const arr = (hits.get(ip) ?? []).filter(t => now - t < windowMs);
  arr.push(now); hits.set(ip, arr);
  return arr.length > max;
}

export function createApp(db) {
  const api = createApi(db);
  return createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const send = (status, body, headers = {}) => {
      res.writeHead(status, { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', ...headers });
      res.end(body);
    };
    const json = (status, obj) => send(status, JSON.stringify(obj), { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });

    try {
      if (url.pathname.startsWith('/api/')) {
        const ip = (process.env.TRUST_PROXY && req.headers['x-forwarded-for']?.split(',')[0].trim()) || req.socket.remoteAddress;
        if (limited(ip)) throw new HttpError(429, 'Too many requests, try again later.');
        const token = req.headers['x-token'];
        if (req.method === 'POST' && url.pathname === '/api/entries') {
          let raw = ''; for await (const c of req) { raw += c; if (raw.length > 8192) throw new HttpError(413, 'Too large.'); }
          let body; try { body = JSON.parse(raw); } catch { throw new HttpError(400, 'Bad JSON.'); }
          return json(200, api.submit(body));
        }
        const m = /^\/api\/entries\/([\w-]+)(\/matches)?$/.exec(url.pathname);
        if (m && req.method === 'GET' && m[2]) return json(200, api.matches(m[1], token));
        if (m && req.method === 'DELETE' && !m[2]) return json(200, api.remove(m[1], token));
        throw new HttpError(404, 'Not found.');
      }

      if (req.method !== 'GET') throw new HttpError(405, 'Method not allowed.');
      const rel = url.pathname === '/' ? 'index.html' : normalize(decodeURIComponent(url.pathname)).replace(/^([/\\])+/, '');
      if (rel.includes('..')) throw new HttpError(400, 'Bad path.');
      const body = await readFile(join(pub, rel)).catch(() => { throw new HttpError(404, 'Not found.'); });
      send(200, body, { 'Content-Type': TYPES[extname(rel)] ?? 'application/octet-stream' });
    } catch (e) {
      if (e instanceof HttpError) return json(e.status, { error: e.message });
      console.error(e); json(500, { error: 'Server error.' });
    }
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT) || 3000;
  createApp(openDb(process.env.DB_FILE || join(here, 'data/twins.db'))).listen(port, () => console.log(`twin-finder on http://localhost:${port}`));
}
