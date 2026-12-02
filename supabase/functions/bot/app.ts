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
    // keep Telegram's command menu in sync with this version of the bot
    await deps.tg.call('setMyCommands', { commands: T.COMMANDS }).catch((e) => deps.log('setMyCommands failed', errMsg(e)));
    return;
  }
  if (text === T.BTN.log || cmd === '/log') return showSourcePicker(deps, chatId, today);
  if (text === T.BTN.next || cmd === '/next') return showNext(deps, chatId, today);
  if (text === T.BTN.progress || cmd === '/progress') {
    const q = await deps.rpc('quran_stats', { p_today: today });
    const h = await deps.rpc('hifz_stats', { p_today: today });
    await send(deps, chatId, T.progress(await stats(deps, today), q, h), { reply_markup: T.MAIN_KB });
    return;
  }
  if (text === T.BTN.quran || cmd === '/quran') return showQuran(deps, chatId, today);
  if (text === T.BTN.hifz || cmd === '/hifz') return showHifz(deps, chatId, today);
  if (text === T.BTN.dashboard || cmd === '/dashboard') return showDashboardLink(deps, chatId, false);
  if (cmd === '/newlink') return showDashboardLink(deps, chatId, true);
  if (cmd === '/pclink') {
    const url = await dashboardUrlWithToken(deps, false);
    await send(deps, chatId, url ? T.pcLink(url) : T.noDashboardUrl());
    return;
  }
  if (text === T.BTN.sync || cmd === '/sync') return requestPcSync(deps, chatId);
  if (cmd === '/busuu') return showBusuu(deps, chatId, today);
  if (cmd === '/anki') return showAnki(deps, chatId, today);
  if (cmd === '/book') return showBook(deps, chatId, today);
  if (cmd === '/undo') {
    const r = await deps.rpc('undo_activity', { p_today: today });
    await send(deps, chatId, T.undone(r.deleted, r.stats), { reply_markup: T.MAIN_KB });
    return;
  }

  const n = parseMinutes(text);
  if (n !== null) {
    const pending = await takePending(deps);
    if (pending) return onTypedNumber(pending, n, chatId, today, deps);
  }
  await send(deps, chatId, T.unknown(), { reply_markup: T.MAIN_KB });
}

// A typed number answers the last question the bot asked (within 30 minutes).
type Pending = { kind: 'minutes' | 'anki' | 'book' | 'busuu_chapter' | 'quran'; source?: string; at: string };

async function setPending(deps: Deps, kind: Pending['kind'], source?: string) {
  await deps.rpc('set_setting', { p_key: 'pending_log', p_value: { kind, source, at: deps.now().toISOString() } });
}

async function takePending(deps: Deps): Promise<Pending | null> {
  const p = await deps.rpc('get_setting', { p_key: 'pending_log' });
  if (!p?.at || deps.now().getTime() - Date.parse(p.at) >= PENDING_TTL_MS) return null;
  const kind = p.kind ?? (p.source ? 'minutes' : null); // older entries had only {source}
  if (!kind) return null;
  return { kind, source: p.source, at: p.at };
}

const clearPending = (deps: Deps) => deps.rpc('set_setting', { p_key: 'pending_log', p_value: {} });

async function onTypedNumber(p: Pending, n: number, chatId: string, today: string, deps: Deps) {
  if (p.kind === 'minutes') {
    if (!isValidMinutes(n)) return void (await send(deps, chatId, T.badMinutes()));
    await clearPending(deps);
    return logAndReply(deps, chatId, today, p.source!, n);
  }
  if (p.kind === 'anki') {
    if (!Number.isInteger(n) || n < 1 || n > 5000) return void (await send(deps, chatId, T.badNumber('anki', 5000)));
    await clearPending(deps);
    return logAnki(deps, chatId, today, n);
  }
  if (p.kind === 'quran') {
    if (!Number.isInteger(n) || n < 1 || n > 604) return void (await send(deps, chatId, T.badNumber('quran', 604)));
    await clearPending(deps);
    return logQuran(deps, chatId, today, n);
  }
  const s = await stats(deps, today);
  if (p.kind === 'book') {
    if (n < 1 || n > s.book.pages_total) return void (await send(deps, chatId, T.badNumber('book', s.book.pages_total)));
    await clearPending(deps);
    return logBook(deps, chatId, today, n, s);
  }
  if (p.kind === 'busuu_chapter') {
    if (n < 1 || n > s.busuu.chapters_total) {
      return void (await send(deps, chatId, T.badNumber('busuu_chapter', s.busuu.chapters_total)));
    }
    await clearPending(deps);
    const b = await deps.rpc('busuu_set_chapter', { p_chapter: n });
    await send(deps, chatId, T.busuuPanel(b), { reply_markup: T.busuuKb(b) });
  }
}

async function onCallback(data: string, msgId: number | undefined, chatId: string, today: string, deps: Deps) {
  const [kind, a, b, c] = data.split(':');
  switch (kind) {
    case 'log':
      return showSourcePicker(deps, chatId, today);
    case 'back':
      return showSourcePicker(deps, chatId, today, msgId);
    case 'src':
      if (a === 'busuu') return showBusuu(deps, chatId, today, msgId);
      if (a === 'anki') return showAnki(deps, chatId, today, msgId);
      if (a === 'book') return showBook(deps, chatId, today, msgId);
      return showMinutesPicker(deps, chatId, today, a, msgId);
    case 'min': {
      const n = Number(b);
      if (!T.MINUTE_SOURCES.includes(a) || !isValidMinutes(n)) return;
      return logAndReply(deps, chatId, today, a, n, msgId);
    }
    case 'minx': {
      const s = await stats(deps, today);
      const src = s.sources.find((x) => x.code === a);
      if (!src || !T.MINUTE_SOURCES.includes(a)) return;
      await setPending(deps, 'minutes', a);
      return edit(deps, chatId, msgId, T.typeMinutes(src));
    }
    // Busuu: bt:<chapter>:<lessons in chapter>, bl:<chapter>:<lessons done now>, bch = change chapter
    case 'bt':
    case 'bl': {
      const s = await stats(deps, today);
      const ch = Number(a);
      const n = Number(b);
      if (ch !== s.busuu.chapter || !Number.isInteger(n) || n < 1 || n > 50) {
        return showBusuu(deps, chatId, today, msgId); // old message: show the current state instead
      }
      if (kind === 'bt') {
        const st = await deps.rpc('busuu_set_total', { p_total: n });
        return edit(deps, chatId, msgId, T.busuuPanel(st), { reply_markup: T.busuuKb(st) });
      }
      if (s.busuu.lessons_total == null || s.busuu.finished) return showBusuu(deps, chatId, today, msgId);
      const r = await deps.rpc('busuu_log', { p_today: today, p_lessons: n, p_origin: 'bot' });
      const after: T.Busuu = r.stats.busuu;
      const extra = r.chapter_done && !after.finished && after.lessons_total == null ? { reply_markup: T.busuuKb(after) } : {};
      return edit(deps, chatId, msgId, T.busuuLogged(r.lessons, r.chapter, r.chapter_done, r.stats, r.new_badges), extra);
    }
    case 'bch': {
      const s = await stats(deps, today);
      await setPending(deps, 'busuu_chapter');
      return edit(deps, chatId, msgId, T.typeBusuuChapter(s.busuu));
    }
    // Anki: ak:<cards>, akx = type a number
    case 'ak': {
      const n = Number(a);
      if (!Number.isInteger(n) || n < 1 || n > 5000) return;
      return logAnki(deps, chatId, today, n, msgId);
    }
    case 'akx':
      await setPending(deps, 'anki');
      return edit(deps, chatId, msgId, T.typeAnki());
    case 'aksync':
      return requestPcSync(deps, chatId);
    // Quran wird: q:<pages>, qx = type pages, qundo, qopen
    case 'q': {
      const n = Number(a);
      if (!Number.isInteger(n) || n < 1 || n > 604) return;
      return logQuran(deps, chatId, today, n, msgId);
    }
    case 'qx':
      await setPending(deps, 'quran');
      return edit(deps, chatId, msgId, T.typeQuranPages());
    case 'h':
      return onHifzCallback(a, Number(b), Number(c), msgId, chatId, today, deps);
    case 'qundo': {
      const r = await deps.rpc('quran_undo', { p_today: today });
      return edit(deps, chatId, msgId, T.quranUndone(r.deleted));
    }
    case 'qopen':
      return showQuran(deps, chatId, today);
    // Workbook: bk:<page reached>
    case 'bk': {
      const page = Number(a);
      if (!Number.isInteger(page)) return;
      await clearPending(deps);
      return logBook(deps, chatId, today, page, await stats(deps, today), msgId);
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

// ---------------------------------------------------------------- "🔄 زامن Anki" from the bot
// The bot can't reach the PC, so the PC asks every minute (GET /api/anki-request).
// Pressing the button leaves a request; the PC sees it, syncs, and the result comes back here.

const PC_ONLINE_MS = 3 * 60_000;     // the PC asked within the last 3 minutes
const PC_NO_ANSWER_MS = 5 * 60_000;  // tell the user if nothing happened after 5 minutes

async function requestPcSync(deps: Deps, chatId: string) {
  await deps.rpc('set_setting', { p_key: 'anki_sync_request', p_value: { at: deps.now().toISOString(), notified: false } });
  const seen = await deps.rpc('get_setting', { p_key: 'pc_seen' });
  const online = typeof seen?.at === 'string' && deps.now().getTime() - Date.parse(seen.at) < PC_ONLINE_MS;
  await send(deps, chatId, T.syncRequested(online), { reply_markup: T.MAIN_KB });
}

async function showQuran(deps: Deps, chatId: string, today: string, editId?: number) {
  const q: T.Quran = await deps.rpc('quran_stats', { p_today: today });
  const extra = { reply_markup: T.quranKb(q) };
  return editId ? edit(deps, chatId, editId, T.quranPanel(q), extra) : send(deps, chatId, T.quranPanel(q), extra);
}

async function logQuran(deps: Deps, chatId: string, today: string, n: number, msgId?: number) {
  const r = await deps.rpc('quran_log_pages', { p_today: today, p_pages: n, p_origin: 'bot' });
  const text = T.quranLogged(n, r.quran, r.new_badges);
  return msgId ? edit(deps, chatId, msgId, text) : send(deps, chatId, text, { reply_markup: T.MAIN_KB });
}

async function showHifz(deps: Deps, chatId: string, today: string, editId?: number) {
  const h: T.Hifz = await deps.rpc('hifz_stats', { p_today: today });
  const extra = { reply_markup: T.hifzKb(h) };
  return editId ? edit(deps, chatId, editId, T.hifzPanel(h), extra) : send(deps, chatId, T.hifzPanel(h), extra);
}

// h:open | h:a:<surah>:<ayat> | h:f:<surah> | h:pick | h:s:<surah> | h:upto | h:u:<surah> | h:undo
async function onHifzCallback(sub: string, surah: number, n: number, msgId: number | undefined, chatId: string, today: string, deps: Deps) {
  const h: T.Hifz = await deps.rpc('hifz_stats', { p_today: today });
  const known = h.surahs.some((s) => s.surah === surah);
  switch (sub) {
    case 'open':
      return showHifz(deps, chatId, today, msgId);
    case 'a':
    case 'f': {
      // only the surah currently shown; an old message just shows the panel again
      if (!known || h.current?.surah !== surah) return showHifz(deps, chatId, today, msgId);
      if (sub === 'a' && (!Number.isInteger(n) || n < 1 || n > 300)) return;
      const r = await deps.rpc('hifz_add', { p_today: today, p_surah: surah, p_ayat: sub === 'a' ? n : null, p_origin: 'bot' });
      return edit(deps, chatId, msgId, T.hifzLogged(r, r.hifz, r.new_badges), { reply_markup: T.hifzKb(r.hifz) });
    }
    case 'pick':
      return edit(deps, chatId, msgId, T.pickSurahText(), { reply_markup: T.surahPicker(h, 's') });
    case 'upto':
      return edit(deps, chatId, msgId, T.uptoText(), { reply_markup: T.surahPicker(h, 'u') });
    case 's': {
      if (!known) return;
      const after = await deps.rpc('hifz_set_current', { p_today: today, p_surah: surah });
      return edit(deps, chatId, msgId, T.hifzPanel(after), { reply_markup: T.hifzKb(after) });
    }
    case 'u': {
      if (!known) return;
      const r = await deps.rpc('hifz_upto', { p_today: today, p_surah: surah });
      const name = h.surahs.find((s) => s.surah === surah)!.name;
      return edit(deps, chatId, msgId, T.hifzUptoDone(name, r.hifz, r.new_badges), { reply_markup: T.hifzKb(r.hifz) });
    }
    case 'undo': {
      const r = await deps.rpc('hifz_undo', { p_today: today });
      return edit(deps, chatId, msgId, T.hifzUndone(r.deleted), { reply_markup: T.hifzKb(r.hifz) });
    }
  }
}

async function showBusuu(deps: Deps, chatId: string, today: string, editId?: number) {
  const b = (await stats(deps, today)).busuu;
  const extra = { reply_markup: T.busuuKb(b) };
  return editId ? edit(deps, chatId, editId, T.busuuPanel(b), extra) : send(deps, chatId, T.busuuPanel(b), extra);
}

async function showAnki(deps: Deps, chatId: string, today: string, editId?: number) {
  const s = await stats(deps, today);
  const extra = { reply_markup: T.ankiKb() };
  return editId ? edit(deps, chatId, editId, T.ankiPanel(s), extra) : send(deps, chatId, T.ankiPanel(s), extra);
}

async function showBook(deps: Deps, chatId: string, today: string, editId?: number) {
  const b = (await stats(deps, today)).book;
  await setPending(deps, 'book'); // so a typed page number works right away
  const extra = { reply_markup: T.bookKb(b) };
  return editId ? edit(deps, chatId, editId, T.bookPanel(b), extra) : send(deps, chatId, T.bookPanel(b), extra);
}

async function logAnki(deps: Deps, chatId: string, today: string, cards: number, msgId?: number) {
  const r = await deps.rpc('anki_log', { p_today: today, p_cards: cards, p_origin: 'bot' });
  const text = T.ankiLogged(cards, r.stats, r.new_badges);
  return msgId ? edit(deps, chatId, msgId, text) : send(deps, chatId, text, { reply_markup: T.MAIN_KB });
}

async function logBook(deps: Deps, chatId: string, today: string, page: number, s: Stats, msgId?: number) {
  if (page < 1 || page > s.book.pages_total) {
    return send(deps, chatId, T.badNumber('book', s.book.pages_total));
  }
  if (s.book.page === page) {
    return msgId ? edit(deps, chatId, msgId, T.bookSamePage(page)) : send(deps, chatId, T.bookSamePage(page));
  }
  const r = await deps.rpc('book_log', { p_today: today, p_page: page, p_origin: 'bot' });
  const text = T.bookLogged(page, r.pages, r.previous, r.stats, r.new_badges);
  return msgId ? edit(deps, chatId, msgId, text) : send(deps, chatId, text, { reply_markup: T.MAIN_KB });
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
  if (inWindow(c.minutes, times.quran)) due.push('quran');

  const sent: string[] = [];

  // A "🔄 زامن Anki" request nobody answered for 5 minutes: the PC is probably off.
  const syncReq = await deps.rpc('get_setting', { p_key: 'anki_sync_request' });
  if (typeof syncReq?.at === 'string' && !syncReq.notified && deps.now().getTime() - Date.parse(syncReq.at) > PC_NO_ANSWER_MS) {
    await deps.rpc('set_setting', { p_key: 'anki_sync_request', p_value: { ...syncReq, notified: true } });
    await send(deps, deps.env.ownerChatId, T.pcStillOff()).catch((e) => deps.log('pc off msg failed', errMsg(e)));
    sent.push('pc_off');
  }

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
    const q = await deps.rpc('quran_stats', { p_today: today });
    const h = await deps.rpc('hifz_stats', { p_today: today });
    await send(deps, chatId, T.weekly(s, q, h), extra);
  } else if (kind === 'quran') {
    // only asks if nothing was logged today
    const q: T.Quran = await deps.rpc('quran_stats', { p_today: today });
    if (q.today === 0) await send(deps, chatId, T.quranAsk(q), { reply_markup: T.quranKb(q) });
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
  if (path === '/api/anki-request' && req.method === 'GET') {
    // asked every minute by the PC; also tells the bot the PC is on
    await deps.rpc('set_setting', { p_key: 'pc_seen', p_value: { at: deps.now().toISOString() } });
    const r = await deps.rpc('get_setting', { p_key: 'anki_sync_request' });
    return json({ requested: typeof r?.at === 'string', at: r?.at ?? null }, 200, headers);
  }
  if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405, headers);

  const body = await req.json().catch(() => ({}));
  let r: any;
  const isInt = (v: unknown, min: number, max: number) => Number.isInteger(v) && (v as number) >= min && (v as number) <= max;
  if (path === '/api/log') {
    const minutes = Number(body.minutes);
    if (!T.MINUTE_SOURCES.includes(body.source) || !isValidMinutes(minutes)) return json({ error: 'bad input' }, 400, headers);
    r = await deps.rpc('log_activity', { p_today: today, p_source: body.source, p_minutes: minutes, p_origin: 'dashboard' });
  } else if (path === '/api/busuu') {
    const b = (await stats(deps, today)).busuu;
    if (body.set_chapter !== undefined) {
      if (!isInt(body.set_chapter, 1, b.chapters_total)) return json({ error: 'bad input' }, 400, headers);
      r = await deps.rpc('busuu_set_chapter', { p_chapter: body.set_chapter });
    } else {
      // The page sends the chapter it was showing; a stale page must not log into the wrong chapter.
      if (body.chapter !== b.chapter) return json({ error: 'stale' }, 409, headers);
      if (body.total !== undefined) {
        if (!isInt(body.total, 1, 50)) return json({ error: 'bad input' }, 400, headers);
        r = await deps.rpc('busuu_set_total', { p_total: body.total });
      } else {
        if (!isInt(body.lessons, 1, 50) || b.lessons_total == null || b.finished) return json({ error: 'bad input' }, 400, headers);
        r = await deps.rpc('busuu_log', { p_today: today, p_lessons: body.lessons, p_origin: 'dashboard' });
      }
    }
  } else if (path === '/api/anki') {
    if (!isInt(body.cards, 1, 5000)) return json({ error: 'bad input' }, 400, headers);
    r = await deps.rpc('anki_log', { p_today: today, p_cards: body.cards, p_origin: 'dashboard' });
  } else if (path === '/api/book') {
    const bk = (await stats(deps, today)).book;
    if (!isInt(body.page, 1, bk.pages_total) || body.page === bk.page) return json({ error: 'bad input' }, 400, headers);
    r = await deps.rpc('book_log', { p_today: today, p_page: body.page, p_origin: 'dashboard' });
  } else if (path === '/api/anki-sync') {
    // Sent by pc/anki-sync.mjs on the user's PC.
    const days = Array.isArray(body.days) ? body.days : null;
    const okDay = (d: any) => d && /^\d{4}-\d{2}-\d{2}$/.test(String(d.day)) && isInt(d.cards, 0, 5000) && isInt(d.seconds, 0, 86400);
    const st = body.status ?? {};
    const decks = Array.isArray(st.decks) ? st.decks : [];
    const okDeck = (d: any) => d && typeof d.name === 'string' && d.name.length <= 60 && isInt(d.total, 0, 100000) && isInt(d.due, 0, 100000);
    if (!days || days.length > 31 || !days.every(okDay) || !isInt(st.words, 0, 100000) || !isInt(st.due, 0, 100000) ||
        decks.length > 50 || !decks.every(okDeck)) {
      return json({ error: 'bad input' }, 400, headers);
    }
    const status = { words: st.words, due: st.due, decks: decks.map((d: any) => ({ name: d.name, total: d.total, due: d.due })) };
    const res = await deps.rpc('anki_sync', { p_today: today, p_days: days, p_status: status });
    const newToday = res.today - res.before_today;
    // a sync answers any pending "🔄 زامن Anki" request; then the result is always reported
    const pending = await deps.rpc('get_setting', { p_key: 'anki_sync_request' });
    const requested = typeof pending?.at === 'string';
    if (requested) await deps.rpc('set_setting', { p_key: 'anki_sync_request', p_value: {} });
    if (deps.env.ownerChatId && (requested || newToday > 0 || res.new_badges?.length)) {
      await send(deps, deps.env.ownerChatId, T.ankiSynced(res.stats, newToday, res.new_badges, requested))
        .catch((e) => deps.log('anki sync msg failed', errMsg(e)));
    }
    return json({ ok: true, today: res.today, due: status.due }, 200, headers);
  } else if (path === '/api/anki-request-sync') {
    // the "🔄" button on the dashboard
    await deps.rpc('set_setting', { p_key: 'anki_sync_request', p_value: { at: deps.now().toISOString(), notified: false } });
    return json({ ok: true }, 200, headers);
  } else if (path === '/api/anki-problem') {
    const kind = String(body.kind ?? '');
    if (!T.ANKI_PROBLEMS[kind]) return json({ error: 'bad input' }, 400, headers);
    // at most one message per problem per day
    if (deps.env.ownerChatId && await deps.rpc('claim_reminder', { p_day: today, p_kind: `anki_${kind}` })) {
      await send(deps, deps.env.ownerChatId, T.ANKI_PROBLEMS[kind]).catch((e) => deps.log('anki problem msg failed', errMsg(e)));
    }
    return json({ ok: true }, 200, headers);
  } else if (path === '/api/quran') {
    if (!isInt(body.pages, 1, 604)) return json({ error: 'bad input' }, 400, headers);
    r = await deps.rpc('quran_log_pages', { p_today: today, p_pages: body.pages, p_origin: 'dashboard' });
  } else if (path === '/api/hifz') {
    // {surah, ayat} add ayat | {surah, memorized: bool} set a whole surah | {upto} | {current}
    const h: T.Hifz = await deps.rpc('hifz_stats', { p_today: today });
    const known = (n: unknown) => h.surahs.some((s) => s.surah === n);
    if (body.upto !== undefined) {
      if (!known(body.upto)) return json({ error: 'bad input' }, 400, headers);
      r = await deps.rpc('hifz_upto', { p_today: today, p_surah: body.upto });
    } else if (body.current !== undefined) {
      if (!known(body.current)) return json({ error: 'bad input' }, 400, headers);
      await deps.rpc('hifz_set_current', { p_today: today, p_surah: body.current });
    } else if (known(body.surah) && typeof body.memorized === 'boolean') {
      r = await deps.rpc('hifz_set_surah', { p_today: today, p_surah: body.surah, p_memorized: body.memorized, p_origin: 'dashboard' });
    } else if (known(body.surah) && isInt(body.ayat, 1, 300)) {
      r = await deps.rpc('hifz_add', { p_today: today, p_surah: body.surah, p_ayat: body.ayat, p_origin: 'dashboard' });
    } else {
      return json({ error: 'bad input' }, 400, headers);
    }
  } else if (path === '/api/hifz-undo') {
    await deps.rpc('hifz_undo', { p_today: today });
  } else if (path === '/api/quran-undo') {
    if (!isInt(body.id, 1, Number.MAX_SAFE_INTEGER)) return json({ error: 'bad input' }, 400, headers);
    await deps.rpc('quran_undo', { p_today: today, p_id: body.id });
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

async function reminderTimes(deps: Deps): Promise<{ morning: string; evening: string; quran: string }> {
  const t = await deps.rpc('get_setting', { p_key: 'reminder_times' });
  const evening = t?.evening ?? '18:30';
  return { morning: t?.morning ?? '10:00', evening, quran: t?.quran ?? evening };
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
