// Local preview: serves the dashboard (docs/) and the real bot code on 127.0.0.1,
// backed by an in-memory Postgres with sample data. Nothing leaves this machine.
// Usage: npm run dev   (then open the printed link)

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { handle } from '../supabase/functions/bot/app.ts';
import { createDb, makeRpc } from './harness.mjs';

const PORT = Number(process.env.PORT || 8787);
const docs = fileURLToPath(new URL('../docs/', import.meta.url));
const TOKEN = 'de'.repeat(24);

const pg = await createDb();
const rpc = makeRpc(pg);
await rpc('set_setting', { p_key: 'dashboard_token', p_value: TOKEN });

// Sample history for the last few weeks (preview only).
const today = new Date();
const iso = (d) => d.toISOString().slice(0, 10);
const todayIso = iso(today);
const ago = (n) => { const d = new Date(today); d.setDate(d.getDate() - n); return iso(d); };
await rpc('busuu_set_chapter', { p_chapter: 22 });
await rpc('busuu_set_total', { p_total: 5 });
for (const [n, kind, amount] of [
  [20, 'stories', 25], [18, 'anki', 40], [17, 'busuu', 2], [16, 'anki', 60], [13, 'book', 12],
  [12, 'busuu', 2], [11, 'stories', 15], [9, 'anki', 50], [6, 'busuu', 1], [6, 'book', 15],
  [5, 'anki', 80], [4, 'stories', 30], [3, 'anki', 30], [2, 'book', 18], [1, 'anki', 45],
]) {
  if (kind === 'stories') await rpc('log_activity', { p_today: ago(n), p_source: 'stories', p_minutes: amount });
  if (kind === 'anki') await rpc('anki_log', { p_today: ago(n), p_cards: amount });
  if (kind === 'book') await rpc('book_log', { p_today: ago(n), p_page: amount });
  if (kind === 'busuu') await rpc('busuu_log', { p_today: ago(n), p_lessons: amount });
}
// chapter 22 is finished above (5 of 5); chapter 23 has 6 lessons, 2 done
await rpc('busuu_set_total', { p_total: 6 });
await rpc('busuu_log', { p_today: ago(1), p_lessons: 2 });
for (const [n, p] of [[9, 2], [6, 1], [5, 3], [4, 2], [3, 1], [2, 2], [1, 4]]) {
  await rpc('quran_log_pages', { p_today: ago(n), p_pages: p });
}
await rpc('hifz_upto', { p_today: todayIso, p_surah: 95 });
await rpc('hifz_add', { p_today: ago(1), p_surah: 94, p_ayat: 5 });
await rpc('set_video_done', { p_today: todayIso, p_playlist: 'a1.1', p_pos: 20, p_done: true });
await rpc('check_badges', { p_today: todayIso });

const deps = {
  rpc,
  tg: { call: async (method, body) => { console.log(`[telegram] ${method}`, body.text?.slice(0, 60) ?? ''); return { message_id: 1 }; } },
  env: {
    botToken: 'dev:not-a-real-token',
    ownerChatId: '1',
    cronSecret: 'dev-cron-secret',
    dashboardUrl: `http://127.0.0.1:${PORT}/`,
    functionUrl: `http://127.0.0.1:${PORT}/bot`,
  },
  now: () => new Date(),
  log: (...a) => console.error(...a),
};

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };

createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  if (url.pathname.startsWith('/bot/')) {
    const body = req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS' ? undefined : await new Promise((ok) => {
      let data = '';
      req.on('data', (c) => { data += c; });
      req.on('end', () => ok(data));
    });
    const headers = {};
    for (const name of ['content-type', 'x-dash-token', 'origin']) {
      if (typeof req.headers[name] === 'string') headers[name] = req.headers[name];
    }
    const r = await handle(new Request(url, { method: req.method, headers, body }), deps);
    res.writeHead(r.status, Object.fromEntries(r.headers));
    res.end(Buffer.from(await r.arrayBuffer()));
    return;
  }
  const rel = normalize(url.pathname === '/' ? 'index.html' : url.pathname.slice(1));
  if (rel.startsWith('..')) { res.writeHead(400).end(); return; }
  try {
    const file = await readFile(join(docs, rel));
    res.writeHead(200, { 'Content-Type': TYPES[extname(rel)] ?? 'application/octet-stream' });
    res.end(file);
  } catch {
    res.writeHead(404).end('not found');
  }
}).listen(PORT, '127.0.0.1', () => {
  console.log(`Dashboard preview: http://127.0.0.1:${PORT}/#api=${encodeURIComponent(`http://127.0.0.1:${PORT}/bot`)}&k=${TOKEN}`);
});
