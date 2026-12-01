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
const sample = [
  [20, 'busuu', 15], [20, 'anki', 10], [18, 'busuu', 20], [17, 'stories', 25], [16, 'anki', 15],
  [13, 'busuu', 15], [12, 'anki', 20], [12, 'book', 30], [11, 'busuu', 10], [9, 'stories', 15],
  [6, 'busuu', 20], [6, 'anki', 15], [5, 'busuu', 15], [4, 'anki', 10], [4, 'stories', 30],
  [3, 'busuu', 20], [2, 'anki', 15], [2, 'book', 25], [1, 'busuu', 15], [1, 'anki', 10],
];
for (const [ago, source, minutes] of sample) {
  const d = new Date(today);
  d.setDate(d.getDate() - ago);
  await pg.query(`insert into activity(day, source, minutes, origin) values ($1, $2, $3, 'bot')`, [iso(d), source, minutes]);
}
await rpc('set_video_done', { p_today: todayIso, p_playlist: 'a1.1', p_pos: 20, p_done: true });
await rpc('log_activity', { p_today: todayIso, p_source: 'busuu', p_minutes: 20 });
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
