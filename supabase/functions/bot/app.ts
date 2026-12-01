// Request router and bot logic. Depends only on injected `deps`, so the same code
// runs in the Supabase Edge Function (Deno) and in the local Node tests.

import type { Tg } from './telegram.ts';
import * as T from './texts.ts';
import type { Badge, Stats } from './texts.ts';
import { cairoNow, hhmmToMinutes, hmacHex, isValidMinutes, parseMinutes, randomToken, safeEqual } from './util.ts';

export type Rpc = (fn: string, args?: Record<string, unknown>) => Promise<any>;
export type Env = {
  botToken: string;
  ownerChatId: string | null;
  cronSecret: string;
  dashboardUrl: string | null;
  functionUrl: string; // https://<ref>.supabase.co/functions/v1/bot
};
export type Deps = {
  rpc: Rpc;
  tg: Tg;
  env: Env;
  now: () => Date;
  log: (...args: unknown[]) => void;
};

const REMINDER_WINDOW_MIN = 180; // a missed reminder is still sent up to 3 hours late
const PENDING_TTL_MS = 30 * 60_000;

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers },
  });

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** "/functions/v1/bot/api/state" -> "/api/state" */
export function routePath(pathname: string): string {
  const m = pathname.match(/\/bot(\/.*)?$/);
  return m ? (m[1] || '/') : pathname;
}

export const webhookSecret = (botToken: string) => hmacHex(botToken, 'telegram-webhook');

export async function handle(req: Request, deps: Deps): Promise<Response> {
  const path = routePath(new URL(req.url).pathname);
  try {
    if (path === '/telegram' && req.method === 'POST') return await onTelegram(req, deps);
    if (path === '/tick' && req.method === 'POST') return await onTick(req, deps);
    if (path === '/setup' && req.method === 'GET') return await onSetup(req, deps);
    if (path.startsWith('/api/')) return await onApi(req, path, deps);
    return json({ error: 'not found' }, 404);
  } catch (e) {
    deps.log('handler error', path, errMsg(e));
    // Telegram retries non-200 answers, so always acknowledge its updates.
    if (path === '/telegram') return json({ ok: true });
    return json({ error: 'internal error' }, 500, path.startsWith('/api/') ? cors(deps.env) : {});
  }
}

// ---------------------------------------------------------------- Telegram

async function onTelegram(req: Request, deps: Deps): Promise<Response> {
  if (!deps.env.botToken) return json({ error: 'not configured' }, 503);
  const got = req.headers.get('x-telegram-bot-api-secret-token') ?? '';
  if (!safeEqual(got, await webhookSecret(deps.env.botToken))) return json({ error: 'forbidden' }, 403);
  const update = await req.json().catch(() => null);
  if (update) await routeUpdate(update, deps);
  return json({ ok: true });
}

async function routeUpdate(u: any, deps: Deps): Promise<void> {
  const msg = u.message;
  const cb = u.callback_query;
  const chat = msg?.chat ?? cb?.message?.chat;
  if (!chat || chat.type !== 'private') return;
  const chatId = String(chat.id);
  const owner = deps.env.ownerChatId;

  if (cb) await deps.tg.call('answerCallbackQuery', { callback_query_id: cb.id }).catch(() => {});

  if (!owner) {
    // Setup mode: only tell the person their own chat id.
    if (typeof msg?.text === 'string' && msg.text.startsWith('/start')) await send(deps, chatId, T.setupChatId(chatId));
    return;
  }
  if (chatId !== owner) return; // anyone else is ignored silently

  const today = cairoNow(deps.now()).date;
  if (cb) return onCallback(String(cb.data ?? ''), cb.message?.message_id, chatId, today, deps);
  if (typeof msg?.text === 'string') return onText(msg.text.trim(), chatId, today, deps);
}

async function onText(text: string, chatId: string, today: string, deps: Deps): Promise<void> {
  const cmd = text.split(/\s+/)[0].split('@')[0].toLowerCase();

  if (cmd === '/start' || cmd === '/help') {
    const times = await reminderTimes(deps);
    await send(deps, chatId, T.welcome(times), { reply_markup: T.MAIN_KB });
    return;
  }
  if (text === T.BTN.log || cmd === '/log') return showSourcePicker(deps, chatId, today);
  if (text === T.BTN.next || cmd === '/next') return showNext(deps, chatId, today);
  if (text === T.BTN.progress || cmd === '/progress') {
    await send(deps, chatId, T.progress(await stats(deps, today)), { reply_markup: T.MAIN_KB });
    return;
  }
  if (text === T.BTN.dashboard || cmd === '/dashboard') return showDashboardLink(deps, chatId, false);
  if (cmd === '/newlink') return showDashboardLink(deps, chatId, true);
  if (cmd === '/undo') {
    const r = await deps.rpc('undo_activity', { p_today: today });
    await send(deps, chatId, T.undone(r.deleted, r.stats), { reply_markup: T.MAIN_KB });
    return;
  }

  const n = parseMinutes(text);
  if (n !== null) {
    const pending = await deps.rpc('get_setting', { p_key: 'pending_log' });
    const fresh = pending?.source && deps.now().getTime() - Date.parse(pending.at) < PENDING_TTL_MS;
    if (fresh) {
      if (!isValidMinutes(n)) {
        await send(deps, chatId, T.badMinutes());
        return;
      }
      await deps.rpc('set_setting', { p_key: 'pending_log', p_value: {} });
      return logAndReply(deps, chatId, today, pending.source, n);
    }
  }
  await send(deps, chatId, T.unknown(), { reply_markup: T.MAIN_KB });
}

async function onCallback(data: string, msgId: number | undefined, chatId: string, today: string, deps: Deps) {
  const [kind, a, b] = data.split(':');
  switch (kind) {
    case 'log':
      return showSourcePicker(deps, chatId, today);
    case 'back':
      return showSourcePicker(deps, chatId, today, msgId);
    case 'src':
      return showMinutesPicker(deps, chatId, today, a, msgId);
    case 'min': {
      const n = Number(b);
      if (!isValidMinutes(n)) return;
      return logAndReply(deps, chatId, today, a, n, msgId);
    }
    case 'minx': {
      const s = await stats(deps, today);
      const src = s.sources.find((x) => x.code === a);
      if (!src) return;
      await deps.rpc('set_setting', { p_key: 'pending_log', p_value: { source: a, at: deps.now().toISOString() } });
      return edit(deps, chatId, msgId, T.typeMinutes(src));
    }
    case 'vid': {
      const pos = Number(b);
      if (!a || !Number.isInteger(pos)) return;
      return markVideo(deps, chatId, today, a, pos, msgId);
    }
    case 'next':
      return showNext(deps, chatId, today);
  }
}

async function showSourcePicker(deps: Deps, chatId: string, today: string, editId?: number) {
  const s = await stats(deps, today);
  const extra = { reply_markup: T.sourcePicker(s.sources) };
  return editId ? edit(deps, chatId, editId, T.pickSource(s), extra) : send(deps, chatId, T.pickSource(s), extra);
}

async function showMinutesPicker(deps: Deps, chatId: string, today: string, code: string, msgId?: number) {
  const s = await stats(deps, today);
  const src = s.sources.find((x) => x.code === code);
  if (!src) return;
  const cur = code === 'course' ? T.currentVideo(s) : null;
  return edit(deps, chatId, msgId, T.pickMinutes(src, cur), { reply_markup: T.minutesPicker(code, cur) });
}

async function logAndReply(deps: Deps, chatId: string, today: string, code: string, minutes: number, msgId?: number) {
  const r = await deps.rpc('log_activity', { p_today: today, p_source: code, p_minutes: minutes, p_origin: 'bot' });
  const s: Stats = r.stats;
  const src = s.sources.find((x) => x.code === code)!;
  const text = T.logged(src, minutes, s, r.new_badges);
  return msgId ? edit(deps, chatId, msgId, text) : send(deps, chatId, text, { reply_markup: T.MAIN_KB });
}

async function markVideo(deps: Deps, chatId: string, today: string, playlist: string, pos: number, msgId?: number) {
  const r = await deps.rpc('set_video_done', {
    p_today: today, p_playlist: playlist, p_pos: pos, p_done: true, p_origin: 'bot',
  });
  const s: Stats = r.stats;
  const text = r.already ? T.videoAlready(r.video.label) : T.videoDone(r.video.label, s, r.new_badges);
  const cur = T.currentVideo(s);
  const extra = cur ? { reply_markup: T.nextKb(cur) } : {};
  return edit(deps, chatId, msgId, text, extra);
}

async function showNext(deps: Deps, chatId: string, today: string) {
  const s = await stats(deps, today);
  const cur = T.currentVideo(s);
  if (!cur) {
    await send(deps, chatId, T.courseFinished(), { reply_markup: T.MAIN_KB });
    return;
  }
  await send(deps, chatId, T.nextCard(cur), {
    reply_markup: T.nextKb(cur),
    link_preview_options: { url: T.videoUrl(cur), prefer_small_media: true },
  });
}

async function dashboardUrlWithToken(deps: Deps, rotate: boolean): Promise<string | null> {
  if (!deps.env.dashboardUrl) return null;
  let token = rotate ? null : await deps.rpc('get_setting', { p_key: 'dashboard_token' });
  if (typeof token !== 'string' || token.length < 32) {
    token = randomToken();
    await deps.rpc('set_setting', { p_key: 'dashboard_token', p_value: token });
  }
  // The fragment (#...) never leaves the browser, so the token is not sent to GitHub Pages.
  return `${deps.env.dashboardUrl}#api=${encodeURIComponent(deps.env.functionUrl)}&k=${token}`;
}

async function showDashboardLink(deps: Deps, chatId: string, rotate: boolean) {
  const url = await dashboardUrlWithToken(deps, rotate);
  if (!url) {
    await send(deps, chatId, T.noDashboardUrl());
    return;
  }
  await send(deps, chatId, T.dashboardLink(rotate), {
    reply_markup: { inline_keyboard: [[{ text: '🌐 افتح الداشبورد', url }]] },
  });
}

// ---------------------------------------------------------------- reminders (cron)

async function onTick(req: Request, deps: Deps): Promise<Response> {
  const got = req.headers.get('x-cron-secret') ?? '';
  if (!deps.env.cronSecret || !safeEqual(got, deps.env.cronSecret)) return json({ error: 'forbidden' }, 403);
  if (!deps.env.ownerChatId || !deps.env.botToken) return json({ sent: [], note: 'not configured' });

  const c = cairoNow(deps.now());
  const times = await reminderTimes(deps);
  const weeklyDay = (await deps.rpc('get_setting', { p_key: 'weekly_report_day' })) ?? 'Fri';

  const due: string[] = [];
  if (inWindow(c.minutes, times.morning)) due.push('morning');
  if (inWindow(c.minutes, times.evening)) {
    due.push('evening');
    if (c.weekday === weeklyDay) due.push('weekly');
  }

  const sent: string[] = [];
  for (const kind of due) {
    if (!(await deps.rpc('claim_reminder', { p_day: c.date, p_kind: kind }))) continue;
    try {
      await sendReminder(kind, deps, c.date);
      sent.push(kind);
    } catch (e) {
      await deps.rpc('release_reminder', { p_day: c.date, p_kind: kind });
      deps.log('reminder failed', kind, errMsg(e));
    }
  }
  return json({ sent });
}

function inWindow(nowMin: number, hhmm: string): boolean {
  const t = hhmmToMinutes(hhmm);
  return Number.isFinite(t) && nowMin >= t && nowMin < t + REMINDER_WINDOW_MIN;
}

async function sendReminder(kind: string, deps: Deps, today: string) {
  const chatId = deps.env.ownerChatId!;
  const s = await stats(deps, today);
  if (kind === 'morning') {
    await send(deps, chatId, T.morning(s), { reply_markup: T.reminderKb(s) });
  } else if (kind === 'evening') {
    await send(deps, chatId, T.evening(s), { reply_markup: T.reminderKb(s) });
  } else if (kind === 'weekly') {
    const url = await dashboardUrlWithToken(deps, false);
    const extra = url ? { reply_markup: { inline_keyboard: [[{ text: '🌐 افتح الداشبورد', url }]] } } : {};
    await send(deps, chatId, T.weekly(s), extra);
  }
}

// ---------------------------------------------------------------- one-time setup

async function onSetup(req: Request, deps: Deps): Promise<Response> {
  const secret = new URL(req.url).searchParams.get('secret') ?? '';
  if (!deps.env.cronSecret || !safeEqual(secret, deps.env.cronSecret)) return json({ error: 'forbidden' }, 403);
  if (!deps.env.botToken) return json({ error: 'TELEGRAM_BOT_TOKEN is not set' }, 400);
  await deps.tg.call('setWebhook', {
    url: `${deps.env.functionUrl}/telegram`,
    secret_token: await webhookSecret(deps.env.botToken),
    allowed_updates: ['message', 'callback_query'],
    drop_pending_updates: true,
  });
  await deps.tg.call('setMyCommands', { commands: T.COMMANDS });
  const me = await deps.tg.call('getMe', {});
  return json({
    ok: true,
    bot: me?.username ?? null,
    webhook: 'set',
    owner_chat_id_set: Boolean(deps.env.ownerChatId),
    dashboard_url_set: Boolean(deps.env.dashboardUrl),
  });
}

// ---------------------------------------------------------------- dashboard API

export function cors(env: Env): Record<string, string> {
  let origin = 'null';
  try {
    if (env.dashboardUrl) origin = new URL(env.dashboardUrl).origin;
  } catch { /* keep "null" */ }
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Headers': 'content-type, x-dash-token',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
}

async function onApi(req: Request, path: string, deps: Deps): Promise<Response> {
  const headers = cors(deps.env);
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers });

  const token = req.headers.get('x-dash-token') ?? '';
  const stored = await deps.rpc('get_setting', { p_key: 'dashboard_token' });
  if (typeof stored !== 'string' || !safeEqual(token, stored)) return json({ error: 'unauthorized' }, 401, headers);

  const today = cairoNow(deps.now()).date;
  if (path === '/api/state' && req.method === 'GET') {
    return json(await deps.rpc('dashboard_state', { p_today: today }), 200, headers);
  }
  if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405, headers);

  const body = await req.json().catch(() => ({}));
  let r: any;
  if (path === '/api/log') {
    const minutes = Number(body.minutes);
    const sources = (await stats(deps, today)).sources.map((s) => s.code);
    if (!sources.includes(body.source) || !isValidMinutes(minutes)) return json({ error: 'bad input' }, 400, headers);
    r = await deps.rpc('log_activity', { p_today: today, p_source: body.source, p_minutes: minutes, p_origin: 'dashboard' });
  } else if (path === '/api/video') {
    const pos = Number(body.pos);
    if (typeof body.playlist !== 'string' || !Number.isInteger(pos) || typeof body.done !== 'boolean') {
      return json({ error: 'bad input' }, 400, headers);
    }
    r = await deps.rpc('set_video_done', {
      p_today: today, p_playlist: body.playlist, p_pos: pos, p_done: body.done, p_origin: 'dashboard',
    });
  } else if (path === '/api/undo') {
    const id = Number(body.id);
    if (!Number.isInteger(id) || id <= 0) return json({ error: 'bad input' }, 400, headers);
    r = await deps.rpc('undo_activity', { p_today: today, p_id: id });
  } else {
    return json({ error: 'not found' }, 404, headers);
  }

  await announceBadges(deps, r?.new_badges);
  return json(await deps.rpc('dashboard_state', { p_today: today }), 200, headers);
}

async function announceBadges(deps: Deps, badges: Badge[] | undefined) {
  if (!badges?.length || !deps.env.ownerChatId || !deps.env.botToken) return;
  await send(deps, deps.env.ownerChatId, T.badgesAnnouncement(badges)).catch((e) => deps.log('badge msg failed', errMsg(e)));
}

// ---------------------------------------------------------------- shared

async function stats(deps: Deps, today: string): Promise<Stats> {
  return await deps.rpc('stats_core', { p_today: today });
}

async function reminderTimes(deps: Deps): Promise<{ morning: string; evening: string }> {
  const t = await deps.rpc('get_setting', { p_key: 'reminder_times' });
  return { morning: t?.morning ?? '10:00', evening: t?.evening ?? '18:30' };
}

function send(deps: Deps, chatId: string, text: string, extra: Record<string, unknown> = {}) {
  return deps.tg.call('sendMessage', {
    chat_id: chatId,
    text,
    parse_mode: 'HTML',
    link_preview_options: { is_disabled: true },
    ...extra,
  });
}

async function edit(deps: Deps, chatId: string, messageId: number | undefined, text: string, extra: Record<string, unknown> = {}) {
  if (!messageId) return send(deps, chatId, text, extra);
  try {
    return await deps.tg.call('editMessageText', {
      chat_id: chatId,
      message_id: messageId,
      text,
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
      ...extra,
    });
  } catch (e) {
    if (errMsg(e).includes('message is not modified')) return;
    throw e;
  }
}
