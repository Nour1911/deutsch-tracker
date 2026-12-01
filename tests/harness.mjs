// Test helpers: a real Postgres (PGlite, in memory) with the real schema,
// a fake Telegram that records calls, and an rpc() that behaves like supabase-js.

import { PGlite } from '@electric-sql/pglite';
import { readFile } from 'node:fs/promises';
import { handle, webhookSecret } from '../supabase/functions/bot/app.ts';

const root = new URL('../', import.meta.url);

export async function readSchema() {
  return readFile(new URL('supabase/sql/01_schema.sql', root), 'utf8');
}

export async function createDb() {
  const pg = new PGlite();
  // Roles that exist on Supabase.
  await pg.exec(`
    do $$ begin
      if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon; end if;
      if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated; end if;
      if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role; end if;
    end $$;`);
  await pg.exec(await readSchema());
  return pg;
}

/** Calls a SQL function with named arguments, like PostgREST /rpc does. */
export function makeRpc(pg) {
  const cache = new Map();
  async function argTypes(fn) {
    if (cache.has(fn)) return cache.get(fn);
    const r = await pg.query(
      `select p.proargnames as names,
              array(select format_type(t, null) from unnest(p.proargtypes) t) as types
         from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.proname = $1`, [fn]);
    if (!r.rows.length) throw new Error(`no function ${fn}`);
    const { names, types } = r.rows[0];
    const map = Object.fromEntries(names.map((n, i) => [n, types[i]]));
    cache.set(fn, map);
    return map;
  }
  return async (fn, args = {}) => {
    const types = await argTypes(fn);
    const keys = Object.keys(args);
    const params = keys.map((k) => {
      if (!types[k]) throw new Error(`unknown argument ${k} for ${fn}`);
      return types[k] === 'jsonb' ? JSON.stringify(args[k]) : args[k];
    });
    const sql = `select public.${fn}(${keys.map((k, i) => `${k} => $${i + 1}::${types[k]}`).join(', ')}) as r`;
    const res = await pg.query(sql, params);
    return res.rows[0].r;
  };
}

export function makeTg() {
  const calls = [];
  let nextId = 100;
  let failNext = 0;
  return {
    calls,
    failSends(n = 1) { failNext = n; },
    async call(method, body) {
      calls.push({ method, body });
      if (method === 'sendMessage' && failNext > 0) {
        failNext--;
        throw new Error('telegram sendMessage failed: test failure');
      }
      if (method === 'sendMessage') return { message_id: ++nextId };
      if (method === 'getMe') return { username: 'test_bot' };
      return true;
    },
  };
}

export const TEST_ENV = {
  botToken: '123456:TEST-TOKEN-NOT-REAL',
  ownerChatId: '555',
  cronSecret: 'cron-secret-test-value-0123456789',
  dashboardUrl: 'https://example.github.io/deutsch-tracker/',
  functionUrl: 'https://example.supabase.co/functions/v1/bot',
};

export function makeDeps(pg, { now = '2026-12-01T08:00:00Z', env = {} } = {}) {
  const tg = makeTg();
  const clock = { t: new Date(now) };
  const logs = [];
  const deps = {
    rpc: makeRpc(pg),
    tg,
    env: { ...TEST_ENV, ...env },
    now: () => clock.t,
    log: (...a) => logs.push(a),
  };
  return { deps, tg, clock, logs, setNow: (iso) => { clock.t = new Date(iso); } };
}

let updateId = 1;
export const textMsg = (chatId, text, type = 'private') => ({
  update_id: updateId++,
  message: { message_id: updateId, chat: { id: Number(chatId), type }, from: { id: Number(chatId) }, text },
});
export const cbQuery = (chatId, data, messageId = 101) => ({
  update_id: updateId++,
  callback_query: { id: `cb${updateId}`, data, message: { message_id: messageId, chat: { id: Number(chatId), type: 'private' } } },
});

export async function postUpdate(deps, update, secret) {
  const req = new Request('https://example.supabase.co/functions/v1/bot/telegram', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-telegram-bot-api-secret-token': secret ?? await webhookSecret(deps.env.botToken),
    },
    body: JSON.stringify(update),
  });
  return handle(req, deps);
}

export function tick(deps, secret) {
  return handle(new Request('https://example.supabase.co/functions/v1/bot/tick', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-cron-secret': secret ?? deps.env.cronSecret },
    body: '{}',
  }), deps);
}

export function api(deps, path, { method = 'GET', token, body, origin } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers['x-dash-token'] = token;
  if (origin) headers.origin = origin;
  return handle(new Request(`https://example.supabase.co/functions/v1/bot${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  }), deps);
}
