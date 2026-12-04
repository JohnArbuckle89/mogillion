// Mogillion API: crowd rarity and the rejected-answer log, stored in Cloudflare D1 (binding name: DB).
import { KEYS, BAN } from '../../lib/dict.js';

const SETS = Object.fromEntries(Object.entries(KEYS).map(([p, ks]) => [p, new Set(ks)]));
const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS picks (u TEXT NOT NULL, p TEXT NOT NULL, k TEXT NOT NULL, PRIMARY KEY (u, p, k)) WITHOUT ROWID',
  'CREATE TABLE IF NOT EXISTS players (u TEXT NOT NULL, p TEXT NOT NULL, PRIMARY KEY (u, p)) WITHOUT ROWID',
  'CREATE TABLE IF NOT EXISTS counts (p TEXT NOT NULL, k TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (p, k)) WITHOUT ROWID',
  'CREATE TABLE IF NOT EXISTS pcount (p TEXT PRIMARY KEY, n INTEGER NOT NULL) WITHOUT ROWID',
  'CREATE TABLE IF NOT EXISTS scores (d INTEGER NOT NULL, u TEXT NOT NULL, s INTEGER NOT NULL, PRIMARY KEY (d, u)) WITHOUT ROWID',
  'CREATE TABLE IF NOT EXISTS clicks (p TEXT NOT NULL, k TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (p, k)) WITHOUT ROWID',
  'CREATE TABLE IF NOT EXISTS misses (p TEXT NOT NULL, w TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (p, w)) WITHOUT ROWID',
];
let ready = false;
async function setup(db) {
  if (ready) return;
  await db.batch(SCHEMA.map((q) => db.prepare(q)));
  ready = true;
}

const UID = /^[A-Za-z0-9_-]{8,40}$/;
const KEY = /^[a-z0-9]{1,60}$/;
const banned = (k) => BAN.some((b) => b.length > 2 && k.includes(b));
// Made-up words the game accepts as Overmaxxed without being in the dictionary
const coined = (p, k) =>
  ((p === 'maxx' || p === 'lingo') && /^[a-z0-9]{3,}maxx(ing|ed)?$/.test(k) && !/^maxx/.test(k)) ||
  (p === 'lingo' && /^[a-z]{3,}mog(ged|ging)?$/.test(k));
const valid = (p, k) => SETS[p] && KEY.test(k) && (SETS[p].has(k) || (!banned(k) && coined(p, k)));

const json = (body, status = 200, extra = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...extra } });

async function readBody(request) {
  const text = await request.text();
  if (text.length > 4000) return null;
  try { return JSON.parse(text); } catch { return null; }
}

export async function onRequest({ request, env, params, waitUntil }) {
  const route = (params.path || []).join('/');
  if (!env.DB) return json({ error: 'database not connected' }, 503);
  await setup(env.DB);
  const db = env.DB;

  // Record a player's answers: each (player, prompt, answer) counts once, ever.
  if (route === 'answers' && request.method === 'POST') {
    const b = await readBody(request);
    if (!b || !UID.test(b.u) || !Array.isArray(b.a)) return json({ error: 'bad request' }, 400);
    let saved = 0;
    for (const item of b.a.slice(0, 20)) {
      if (!Array.isArray(item)) continue;
      const [p, k] = item;
      if (typeof p !== 'string' || typeof k !== 'string' || !valid(p, k)) continue;
      const mine = await db.prepare('SELECT COUNT(*) AS c FROM picks WHERE u = ? AND p = ?').bind(b.u, p).first();
      if (mine && mine.c >= 40) continue;
      const r = await db.prepare('INSERT OR IGNORE INTO picks (u, p, k) VALUES (?, ?, ?)').bind(b.u, p, k).run();
      if (!r.meta.changes) continue;
      saved++;
      const stmts = [db.prepare('INSERT INTO counts (p, k, n) VALUES (?, ?, 1) ON CONFLICT (p, k) DO UPDATE SET n = n + 1').bind(p, k)];
      const first = await db.prepare('INSERT OR IGNORE INTO players (u, p) VALUES (?, ?)').bind(b.u, p).run();
      if (first.meta.changes) stmts.push(db.prepare('INSERT INTO pcount (p, n) VALUES (?, 1) ON CONFLICT (p) DO UPDATE SET n = n + 1').bind(p));
      await db.batch(stmts);
    }
    return json({ saved });
  }

  // Crowd counts for up to 10 prompts. Cached for a minute at the edge to save database reads.
  if (route === 'tally' && request.method === 'GET') {
    const url = new URL(request.url);
    const ps = [...new Set((url.searchParams.get('p') || '').split(','))].filter((p) => SETS[p]).slice(0, 10).sort();
    if (!ps.length) return json({});
    const cacheKey = new Request(url.origin + '/api/tally?p=' + ps.join(','));
    const cache = caches.default;
    const hit = await cache.match(cacheKey);
    if (hit) return hit;
    const marks = ps.map(() => '?').join(',');
    const [pc, cs] = await db.batch([
      db.prepare(`SELECT p, n FROM pcount WHERE p IN (${marks})`).bind(...ps),
      db.prepare(`SELECT p, k, n FROM counts WHERE p IN (${marks})`).bind(...ps),
    ]);
    const out = Object.fromEntries(ps.map((p) => [p, { n: 0, c: {} }]));
    for (const r of pc.results) out[r.p].n = r.n;
    for (const r of cs.results) out[r.p].c[r.k] = r.n;
    const res = json(out, 200, { 'cache-control': 'public, max-age=60' });
    waitUntil(cache.put(cacheKey, res.clone()));
    return res;
  }

  // Log a rejected answer so missing words can be added later.
  if (route === 'miss' && request.method === 'POST') {
    const b = await readBody(request);
    if (!b || !UID.test(b.u) || !SETS[b.p] || typeof b.w !== 'string') return json({ error: 'bad request' }, 400);
    const w = b.w.toLowerCase().replace(/[^\p{L}\p{N} '’.&+-]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 40);
    if (!w) return json({ ok: false });
    await db.prepare('INSERT INTO misses (p, w, n) VALUES (?, ?, 1) ON CONFLICT (p, w) DO UPDATE SET n = n + 1').bind(b.p, w).run();
    return json({ ok: true });
  }

  // Save a player's final daily score (first one counts) and return today's distribution.
  if (route === 'score' && request.method === 'POST') {
    const b = await readBody(request);
    const today = Math.floor((Date.now() - Date.UTC(2026, 11, 2)) / 864e5) + 1;
    if (!b || !UID.test(b.u) || !Number.isInteger(b.d) || Math.abs(b.d - today) > 1 || !Number.isInteger(b.s) || b.s < 0 || b.s > 700)
      return json({ error: 'bad request' }, 400);
    await db.prepare('INSERT OR IGNORE INTO scores (d, u, s) VALUES (?, ?, ?)').bind(b.d, b.u, b.s).run();
    const { results } = await db.prepare('SELECT s, COUNT(*) AS c FROM scores WHERE d = ? GROUP BY s').bind(b.d).all();
    const sc = {}; let n = 0;
    for (const r of results) { sc[r.s] = r.c; n += r.c; }
    return json({ n, sc });
  }

  // Count clicks on shop links (which answers people want to buy). No player ID stored.
  if (route === 'click' && request.method === 'POST') {
    const b = await readBody(request);
    if (!b || !SETS[b.p] || typeof b.k !== 'string' || !KEY.test(b.k)) return json({ error: 'bad request' }, 400);
    await db.prepare('INSERT INTO clicks (p, k, n) VALUES (?, ?, 1) ON CONFLICT (p, k) DO UPDATE SET n = n + 1').bind(b.p, b.k).run();
    return json({ ok: true });
  }

  return json({ error: 'not found' }, 404);
}
