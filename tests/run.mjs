// Runs every check against a real Postgres (PGlite) and a fake Telegram.
// Usage: npm test

import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { PGlite } from '@electric-sql/pglite';
import { handle, routePath, webhookSecret } from '../supabase/functions/bot/app.ts';
import { telegramClient } from '../supabase/functions/bot/telegram.ts';
import * as T from '../supabase/functions/bot/texts.ts';
import { cairoNow, parseMinutes } from '../supabase/functions/bot/util.ts';
import { api, cbQuery, createDb, makeDeps, makeRpc, postUpdate, readSchema, textMsg, tick } from './harness.mjs';

let passed = 0;
const failures = [];
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failures.push(name);
    console.log(`  ✗ ${name}\n      ${e.message.split('\n').join('\n      ')}`);
  }
}
const section = (s) => console.log(`\n${s}`);
const OWNER = '555';
// Bidi isolates (U+2066..U+2069) are stripped so the checks read like the message on screen.
const clean = (t) => (typeof t === 'string' ? t.replace(/[⁦-⁩]/g, '') : t);
const sent = (tg, method = 'sendMessage') =>
  tg.calls.filter((c) => c.method === method).map((c) => ({ ...c, body: { ...c.body, text: clean(c.body.text) } }));
const lastText = (tg) => clean(tg.calls.filter((c) => c.method === 'sendMessage' || c.method === 'editMessageText').at(-1)?.body.text ?? '');
const rows = async (pg, sql, params) => (await pg.query(sql, params)).rows;

// --------------------------------------------------------------------------
section('Helpers');

await test('fmtMin speaks natural Egyptian Arabic', () => {
  assert.equal(T.fmtMin(0), '0 دقيقة');
  assert.equal(T.fmtMin(1), 'دقيقة');
  assert.equal(T.fmtMin(2), 'دقيقتين');
  assert.equal(T.fmtMin(5), '5 دقايق');
  assert.equal(T.fmtMin(30), '30 دقيقة');
  assert.equal(T.fmtMin(60), 'ساعة');
  assert.equal(T.fmtMin(120), 'ساعتين');
  assert.equal(T.fmtMin(200), '3 س 20 د');
  assert.equal(T.days(1), 'يوم');
  assert.equal(T.days(5), '5 أيام');
  assert.equal(T.days(14), '14 يوم');
});

await test('progress bar', () => {
  assert.equal(T.bar(0), '░░░░░░░░░░');
  assert.equal(T.bar(57.6), '██████░░░░');
  assert.equal(T.bar(150), '██████████');
});

await test('Latin names are isolated so Arabic lines keep their order', () => {
  assert.equal(T.iso('Busuu'), '⁨Busuu⁩');
  assert.equal(T.iso('<b>'), '⁨&lt;b&gt;⁩', 'still HTML-escaped');
});

await test('routePath strips the function prefix', () => {
  assert.equal(routePath('/functions/v1/bot/api/state'), '/api/state');
  assert.equal(routePath('/bot/telegram'), '/telegram');
  assert.equal(routePath('/bot'), '/');
});

await test('typed minutes accept Arabic digits', () => {
  assert.equal(parseMinutes('٢٠'), 20);
  assert.equal(parseMinutes(' 45 '), 45);
  assert.equal(parseMinutes('20 دقيقة'), null);
});

await test('Cairo time: winter UTC+2 and summer UTC+3', () => {
  const winter = cairoNow(new Date('2026-12-01T08:00:00Z'));
  assert.deepEqual(winter, { date: '2026-12-01', minutes: 600, weekday: 'Tue' });
  const summer = cairoNow(new Date('2027-07-02T07:00:00Z'));
  assert.equal(summer.minutes, 600, 'July 2027 07:00Z should be 10:00 in Cairo (summer time)');
  const lateNight = cairoNow(new Date('2026-12-01T22:30:00Z'));
  assert.equal(lateNight.date, '2026-12-02', '00:30 Cairo is already the next day');
});

await test('Telegram client never puts the token in errors', async () => {
  const token = '999:SECRET-TOKEN';
  const fakeFetch = async () => new Response(JSON.stringify({ ok: false, description: 'Bad Request: chat not found' }));
  const tg = telegramClient(token, fakeFetch);
  await assert.rejects(tg.call('sendMessage', {}), (e) => !e.message.includes('SECRET') && e.message.includes('chat not found'));
});

// --------------------------------------------------------------------------
section('Database');

const pg = await createDb();
const { deps, tg, setNow } = makeDeps(pg);
const rpc = deps.rpc;

await test('schema can be run a second time without errors or duplicates', async () => {
  await pg.exec(await readSchema());
  const [{ n }] = await rows(pg, 'select count(*)::int as n from videos');
  assert.equal(n, 33);
  const [{ d }] = await rows(pg, 'select count(*)::int as d from videos where done_at is not null');
  assert.equal(d, 19);
});

await test('starting point: 19 of 33 videos, A1 = 28.8%, next is Lektion 7 Teil 1', async () => {
  const s = await rpc('stats_core', { p_today: '2026-12-01' });
  const p = s.playlists[0];
  assert.equal(p.done, 19);
  assert.equal(p.total, 33);
  assert.equal(p.pct, 57.6);
  assert.equal(p.next.pos, 20);
  assert.equal(p.next.youtube_id, '4ROO6A7JIAU');
  assert.equal(p.next.label, 'Lektion 7 · Teil 1');
  assert.equal(p.remaining_minutes, 367);
  assert.equal(s.a1_pct, 28.8);
  assert.equal(s.streak, 0);
  assert.equal(s.total_minutes, 0);
});

await test('starting badges are given silently (quarter of A1, half of A1.1, half of Busuu)', async () => {
  const got = (await rows(pg, 'select code from badges_earned order by code')).map((r) => r.code);
  assert.deepEqual(got, ['a11_half', 'a1_25', 'busuu_50']);
});

await test('Busuu starts at chapter 23 of 31 (71%), lesson count not known yet', async () => {
  const s = await rpc('stats_core', { p_today: '2026-12-01' });
  assert.deepEqual(s.busuu, { chapter: 23, chapters_total: 31, lessons_done: 0, lessons_total: null, finished: false, pct: 71 });
  assert.deepEqual(s.book, { page: null, pages_total: 100, pct: 0 });
  assert.deepEqual(s.anki, { cards_today: 0, cards_week: 0, cards_total: 0 });
});

await test('public roles cannot read tables or call functions', async () => {
  for (const role of ['anon', 'authenticated']) {
    await pg.exec(`set role ${role}`);
    try {
      await assert.rejects(pg.query('select * from activity'), /permission denied/);
      await assert.rejects(pg.query('select * from app_settings'), /permission denied/);
      await assert.rejects(pg.query(`select stats_core('2026-12-01')`), /permission denied/);
      await assert.rejects(pg.query(`select set_setting('dashboard_token', '"x"')`), /permission denied/);
    } finally {
      await pg.exec('reset role');
    }
  }
});

await test('upgrading the first published database (v1) keeps its data', async () => {
  let v1;
  try {
    v1 = execSync('git show b7594ee:supabase/sql/01_schema.sql', { cwd: new URL('../', import.meta.url), encoding: 'utf8' });
  } catch {
    console.log('      (skipped: git history not available)');
    return;
  }
  const old = new PGlite();
  await old.exec(`create role anon; create role authenticated; create role service_role;`);
  await old.exec(v1);
  await old.exec(`insert into activity(day, source, minutes, origin) values ('2026-12-01', 'busuu', 15, 'bot')`);
  await old.exec(await readSchema());
  const oldRpc = makeRpc(old);
  const s = await oldRpc('stats_core', { p_today: '2026-12-01' });
  assert.equal(s.total_minutes, 15, 'old entries are still counted');
  assert.equal(s.busuu.chapter, 23);
  const r = await oldRpc('anki_log', { p_today: '2026-12-01', p_cards: 40 });
  assert.equal(r.stats.anki.cards_today, 40);
  await old.close();
});

await test('every table has row level security on', async () => {
  const r = await rows(pg, `select relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
                            where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity`);
  assert.deepEqual(r, []);
});

// --------------------------------------------------------------------------
section('Telegram security');

await test('wrong webhook secret is rejected and nothing is sent', async () => {
  const res = await postUpdate(deps, textMsg(OWNER, '/start'), 'wrong');
  assert.equal(res.status, 403);
  assert.equal(tg.calls.length, 0);
});

await test('strangers are ignored silently', async () => {
  const res = await postUpdate(deps, textMsg('999', '/start'));
  assert.equal(res.status, 200);
  assert.equal(tg.calls.length, 0);
});

await test('group chats are ignored', async () => {
  await postUpdate(deps, textMsg(OWNER, '/start', 'group'));
  assert.equal(tg.calls.length, 0);
});

await test('setup mode (no OWNER_CHAT_ID yet): /start only tells you your chat id', async () => {
  const m = makeDeps(pg, { env: { ownerChatId: null } });
  await postUpdate(m.deps, textMsg('777', '/start'));
  assert.equal(m.tg.calls.length, 1);
  assert.match(m.tg.calls[0].body.text, /<code>777<\/code>/);
  await postUpdate(m.deps, textMsg('777', T.BTN.progress));
  assert.equal(m.tg.calls.length, 1, 'nothing else works before setup');
});

// --------------------------------------------------------------------------
section('Bot flows');

await test('/start shows the welcome and the main keyboard with your reminder times', async () => {
  tg.calls.length = 0;
  await postUpdate(deps, textMsg(OWNER, '/start'));
  const m = sent(tg)[0].body;
  assert.match(m.text, /10:00/);
  assert.match(m.text, /18:30/);
  assert.deepEqual(m.reply_markup, T.MAIN_KB);
  const cmds = tg.calls.find((c) => c.method === 'setMyCommands');
  assert.ok(cmds && cmds.body.commands.some((c) => c.command === 'hifz'), 'command menu refreshed');
});

await test('log flow (minutes): source → minutes → saved', async () => {
  tg.calls.length = 0;
  await postUpdate(deps, textMsg(OWNER, T.BTN.log));
  const picker = sent(tg)[0].body.reply_markup.inline_keyboard.flat();
  assert.equal(picker.length, 5);
  assert.ok(picker.some((b) => b.callback_data === 'src:stories'));

  await postUpdate(deps, cbQuery(OWNER, 'src:stories'));
  const ed = sent(tg, 'editMessageText').at(-1).body;
  assert.match(ed.text, /قصص وفيديوهات/);
  const btns = ed.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
  assert.ok(btns.includes('min:stories:30'));
  assert.ok(sent(tg, 'answerCallbackQuery').length >= 1, 'callback is acknowledged');

  await postUpdate(deps, cbQuery(OWNER, 'min:stories:30'));
  const done = sent(tg, 'editMessageText').at(-1).body.text;
  assert.match(done, /اتسجّل: 📖 قصص وفيديوهات — 30 دقيقة/);
  assert.match(done, /أول يوم مذاكرة/, 'first-day badge is announced');
  const a = await rows(pg, `select day::text, source, minutes, origin from activity`);
  assert.deepEqual(a, [{ day: '2026-12-01', source: 'stories', minutes: 30, origin: 'bot' }]);
});

await test('Busuu, Anki and the book are not logged in minutes', async () => {
  tg.calls.length = 0;
  await postUpdate(deps, cbQuery(OWNER, 'min:busuu:30'));
  await postUpdate(deps, cbQuery(OWNER, 'minx:anki'));
  assert.equal(tg.calls.filter((c) => c.method !== 'answerCallbackQuery').length, 0);
  const [{ n }] = await rows(pg, `select count(*)::int as n from activity where source in ('busuu', 'anki', 'book')`);
  assert.equal(n, 0);
});

await test('next video card links the right YouTube video', async () => {
  tg.calls.length = 0;
  await postUpdate(deps, textMsg(OWNER, T.BTN.next));
  const m = sent(tg)[0].body;
  assert.match(m.text, /Lektion 7 · Teil 1/);
  assert.match(m.text, /فيديو 20 من 33/);
  const kb = m.reply_markup.inline_keyboard.flat();
  assert.ok(kb[0].url.includes('v=4ROO6A7JIAU'));
  assert.ok(kb[0].url.includes('list=PL_Lje8xtkLIrDBN78pbFG5r1xFOIHXIBj'));
  assert.equal(kb[1].callback_data, 'vid:a1.1:20');
});

await test('marking the video done counts its minutes and shows the next one', async () => {
  tg.calls.length = 0;
  await postUpdate(deps, cbQuery(OWNER, 'vid:a1.1:20'));
  const t = lastText(tg);
  assert.match(t, /خلصت <b>Lektion 7 · Teil 1<\/b>/);
  assert.match(t, /20\/33/);
  assert.match(t, /الجاي: <b>Lektion 7 · Teil 2<\/b>/);
  const a = await rows(pg, `select source, minutes from activity where video_pos = 20`);
  assert.deepEqual(a, [{ source: 'course', minutes: 29 }]);
});

await test('pressing ✅ twice does not count the video twice', async () => {
  tg.calls.length = 0;
  await postUpdate(deps, cbQuery(OWNER, 'vid:a1.1:20'));
  assert.match(lastText(tg), /متسجّل إنه خلص قبل كده/);
  const [{ n }] = await rows(pg, `select count(*)::int as n from activity where video_pos = 20`);
  assert.equal(n, 1);
});

await test('typed minutes ("٢٠") after "رقم تاني"', async () => {
  tg.calls.length = 0;
  await postUpdate(deps, cbQuery(OWNER, 'minx:stories'));
  assert.match(lastText(tg), /اكتب عدد الدقايق/);
  await postUpdate(deps, textMsg(OWNER, '٢٠'));
  assert.match(lastText(tg), /قصص وفيديوهات — 20 دقيقة/);
  const pending = await rpc('get_setting', { p_key: 'pending_log' });
  assert.deepEqual(pending, {});
});

await test('a number without a pending choice is not logged', async () => {
  tg.calls.length = 0;
  const before = (await rows(pg, 'select count(*)::int as n from activity'))[0].n;
  await postUpdate(deps, textMsg(OWNER, '25'));
  assert.match(lastText(tg), /مش فاهم/);
  assert.equal((await rows(pg, 'select count(*)::int as n from activity'))[0].n, before);
});

await test('a pending choice expires after 30 minutes', async () => {
  await postUpdate(deps, cbQuery(OWNER, 'minx:stories'));
  setNow('2026-12-01T08:31:00Z');
  tg.calls.length = 0;
  await postUpdate(deps, textMsg(OWNER, '15'));
  assert.match(lastText(tg), /مش فاهم/);
  setNow('2026-12-01T08:00:00Z');
});

await test('out-of-range minutes are refused', async () => {
  await postUpdate(deps, cbQuery(OWNER, 'minx:stories'));
  tg.calls.length = 0;
  await postUpdate(deps, textMsg(OWNER, '700'));
  assert.match(lastText(tg), /من 1 لـ 600/);
  await rpc('set_setting', { p_key: 'pending_log', p_value: {} });
});

await test('/progress summary', async () => {
  tg.calls.length = 0;
  await postUpdate(deps, textMsg(OWNER, '/progress'));
  const t = lastText(tg);
  assert.match(t, /20\/33/);
  assert.match(t, /30\.3%/);
  assert.match(t, /النهارده: 1 س 19 د/); // 30 + 29 + 20
  assert.match(t, /فاضل 13 فيديو/);
});

await test('/undo removes the last entry', async () => {
  tg.calls.length = 0;
  await postUpdate(deps, textMsg(OWNER, '/undo'));
  assert.match(lastText(tg), /اتمسح: 📖 قصص وفيديوهات — 20 دقيقة/);
  const a = await rows(pg, `select minutes from activity where source = 'stories'`);
  assert.deepEqual(a, [{ minutes: 30 }]);
});

let dashToken = '';
await test('/dashboard gives a private link; /newlink replaces it', async () => {
  tg.calls.length = 0;
  await postUpdate(deps, textMsg(OWNER, '/dashboard'));
  const url1 = sent(tg)[0].body.reply_markup.inline_keyboard[0][0].url;
  assert.match(url1, /^https:\/\/example\.github\.io\/deutsch-tracker\/#api=https%3A%2F%2Fexample\.supabase\.co%2Ffunctions%2Fv1%2Fbot&k=[0-9a-f]{48}$/);
  await postUpdate(deps, textMsg(OWNER, T.BTN.dashboard));
  const url2 = sent(tg)[1].body.reply_markup.inline_keyboard[0][0].url;
  assert.equal(url2, url1, 'same link until you ask for a new one');
  await postUpdate(deps, textMsg(OWNER, '/newlink'));
  const url3 = sent(tg)[2].body.reply_markup.inline_keyboard[0][0].url;
  assert.notEqual(url3, url1);
  dashToken = url3.split('&k=')[1];
});

// --------------------------------------------------------------------------
section('Streak');

await test('streak grows day by day, survives until the end of the next day, then resets', async () => {
  const s1 = await rpc('stats_core', { p_today: '2026-12-01' });
  assert.equal(s1.streak, 1);
  await rpc('log_activity', { p_today: '2026-12-02', p_source: 'anki', p_minutes: 10 });
  const r3 = await rpc('log_activity', { p_today: '2026-12-03', p_source: 'anki', p_minutes: 10 });
  assert.equal(r3.stats.streak, 3);
  assert.ok(r3.new_badges.some((b) => b.code === 'streak_3'), '3-day badge');
  const s4 = await rpc('stats_core', { p_today: '2026-12-04' });
  assert.equal(s4.streak, 3, 'not studied yet today: streak still alive');
  const s5 = await rpc('stats_core', { p_today: '2026-12-05' });
  assert.equal(s5.streak, 0, 'a whole day missed: streak reset');
  assert.equal(s5.best_streak, 3);
});

await test('week totals compare with the previous 7 days', async () => {
  const s = await rpc('stats_core', { p_today: '2026-12-09' });
  assert.equal(s.week_minutes, 10, 'only 12-03 is inside 12-03..12-09');
  assert.equal(s.week_days, 1);
  assert.equal(s.prev_week_minutes, 69, '12-01 and 12-02 are in the previous 7 days');
});

// --------------------------------------------------------------------------
section('Busuu (chapters & lessons)');

const kbData = (tg) => {
  const m = tg.calls.filter((c) => c.method === 'sendMessage' || c.method === 'editMessageText').at(-1);
  return (m?.body.reply_markup?.inline_keyboard ?? []).flat().map((b) => b.callback_data ?? b.url);
};

await test('/busuu first asks how many lessons chapter 23 has', async () => {
  tg.calls.length = 0;
  await postUpdate(deps, textMsg(OWNER, '/busuu'));
  assert.match(lastText(tg), /الفصل 23 من 31/);
  assert.match(lastText(tg), /فيه كام درس/);
  assert.ok(kbData(tg).includes('bt:23:6'));
  assert.ok(kbData(tg).includes('bch'));
});

await test('set 6 lessons → lesson buttons for chapter 23', async () => {
  tg.calls.length = 0;
  await postUpdate(deps, cbQuery(OWNER, 'bt:23:6'));
  assert.match(lastText(tg), /خلصت 0 من 6/);
  assert.deepEqual(kbData(tg).filter((d) => d.startsWith('bl:')), ['bl:23:1', 'bl:23:2', 'bl:23:3', 'bl:23:6']);
});

await test('2 lessons → saved with estimated time, 2 of 6', async () => {
  tg.calls.length = 0;
  await postUpdate(deps, cbQuery(OWNER, 'bl:23:2'));
  const t = lastText(tg);
  assert.match(t, /اتسجّل: 📱 Busuu — درسين/);
  assert.match(t, /الفصل 23: 2 من 6/);
  const a = await rows(pg, `select units, unit, ref, minutes, estimated from activity where source = 'busuu'`);
  assert.deepEqual(a, [{ units: 2, unit: 'lesson', ref: 23, minutes: 14, estimated: true }]);
});

await test('finishing the chapter moves to 24 and asks its lesson count', async () => {
  tg.calls.length = 0;
  await postUpdate(deps, cbQuery(OWNER, 'bl:23:6'));
  const t = lastText(tg);
  assert.match(t, /اتسجّل: 📱 Busuu — 4 دروس/, 'capped at the 4 lessons left');
  assert.match(t, /خلصت الفصل 23/);
  assert.match(t, /الفصل 24 فيه كام درس/);
  assert.ok(kbData(tg).includes('bt:24:5'));
  const s = await rpc('stats_core', { p_today: '2026-12-01' });
  assert.equal(s.busuu.chapter, 24);
  assert.equal(s.busuu.pct, 74.2); // 23 of 31 chapters
});

await test('an old button from chapter 23 does not log anything', async () => {
  tg.calls.length = 0;
  const before = (await rows(pg, `select count(*)::int as n from activity where source = 'busuu'`))[0].n;
  await postUpdate(deps, cbQuery(OWNER, 'bl:23:1'));
  assert.match(lastText(tg), /الفصل 24/);
  assert.equal((await rows(pg, `select count(*)::int as n from activity where source = 'busuu'`))[0].n, before);
});

await test('/undo goes back to chapter 23 with 2 of 6', async () => {
  tg.calls.length = 0;
  await postUpdate(deps, textMsg(OWNER, '/undo'));
  assert.match(lastText(tg), /اتمسح: 📱 Busuu — 4 دروس/);
  const s = await rpc('stats_core', { p_today: '2026-12-01' });
  assert.equal(s.busuu.chapter, 23);
  assert.equal(s.busuu.lessons_done, 2);
});

await test('"أنا في فصل تاني" + typed chapter number', async () => {
  tg.calls.length = 0;
  await postUpdate(deps, cbQuery(OWNER, 'bch'));
  assert.match(lastText(tg), /اكتب رقم الفصل/);
  await postUpdate(deps, textMsg(OWNER, '40'));
  assert.match(lastText(tg), /من 1 لـ 31/);
  await postUpdate(deps, textMsg(OWNER, '23'));
  assert.match(lastText(tg), /الفصل 23 من 31/);
  assert.match(lastText(tg), /خلصت 2 من 6/);
});

section('Anki (cards)');

await test('/anki → 50 words, time estimated at 8 seconds a card', async () => {
  tg.calls.length = 0;
  await postUpdate(deps, textMsg(OWNER, '/anki'));
  assert.match(lastText(tg), /راجعت كام كلمة/);
  assert.ok(kbData(tg).includes('ak:50'));
  await postUpdate(deps, cbQuery(OWNER, 'ak:50'));
  assert.match(lastText(tg), /اتسجّل: 🧠 Anki — 50 كلمة/);
  const a = await rows(pg, `select units, unit, minutes from activity where source = 'anki' and day = '2026-12-01'`);
  assert.deepEqual(a, [{ units: 50, unit: 'card', minutes: 7 }]);
});

await test('typed number of words', async () => {
  tg.calls.length = 0;
  await postUpdate(deps, cbQuery(OWNER, 'akx'));
  await postUpdate(deps, textMsg(OWNER, '120'));
  const t = lastText(tg);
  assert.match(t, /Anki — 120 كلمة/);
  assert.match(t, /النهارده: 170 كلمة/);
});

section('Workbook (pages)');

await test('/book with no page yet → typed page 30', async () => {
  tg.calls.length = 0;
  await postUpdate(deps, textMsg(OWNER, '/book'));
  assert.match(lastText(tg), /اكتب رقم الصفحة/);
  await postUpdate(deps, textMsg(OWNER, '30'));
  assert.match(lastText(tg), /وصلت صفحة 30/);
  assert.match(lastText(tg), /صفحة 30 من 100/);
});

await test('+2 button → page 32, counts 2 pages', async () => {
  tg.calls.length = 0;
  await postUpdate(deps, textMsg(OWNER, '/book'));
  assert.ok(kbData(tg).includes('bk:32'));
  await postUpdate(deps, cbQuery(OWNER, 'bk:32'));
  assert.match(lastText(tg), /وصلت صفحة 32 \(\+صفحتين\)/);
  const a = await rows(pg, `select units, ref, minutes from activity where source = 'book' order by id`);
  assert.deepEqual(a, [{ units: 1, ref: 30, minutes: 10 }, { units: 2, ref: 32, minutes: 20 }]);
});

await test('same page again or page 150 is refused', async () => {
  tg.calls.length = 0;
  await postUpdate(deps, textMsg(OWNER, '/book'));
  await postUpdate(deps, textMsg(OWNER, '32'));
  assert.match(lastText(tg), /متسجّلة قبل كده/);
  await postUpdate(deps, textMsg(OWNER, '/book'));
  await postUpdate(deps, textMsg(OWNER, '150'));
  assert.match(lastText(tg), /من 1 لـ 100/);
  const [{ n }] = await rows(pg, `select count(*)::int as n from activity where source = 'book'`);
  assert.equal(n, 2);
  await rpc('set_setting', { p_key: 'pending_log', p_value: {} });
});

await test('/progress shows Busuu, the book and Anki', async () => {
  tg.calls.length = 0;
  await postUpdate(deps, textMsg(OWNER, '/progress'));
  const t = lastText(tg);
  assert.match(t, /Busuu A1: .* 72% — الفصل 23 من 31 \(2\/6\)/);
  assert.match(t, /كتاب Menschen: .* 32% — صفحة 32 من 100/);
  assert.match(t, /Anki: آخر 7 أيام 170 كلمة/);
});

section('Quran (wird)');

await test('/quran shows the panel; asks to set your place in the mushaf', async () => {
  tg.calls.length = 0;
  await postUpdate(deps, textMsg(OWNER, T.BTN.quran));
  const t = lastText(tg);
  assert.match(t, /ورد القرآن/);
  assert.match(t, /لسه ماسجّلتش ورد النهارده/);
  assert.doesNotMatch(t, /الختمة|حدد مكانك/, 'wird is pages only');
  assert.ok(kbData(tg).includes('q:3'));
  assert.ok(!kbData(tg).includes('qundo'), 'nothing to undo yet');
});

await test('3 pages → saved apart from German study, first-day badge', async () => {
  const before = await rpc('stats_core', { p_today: '2026-12-01' });
  tg.calls.length = 0;
  await postUpdate(deps, cbQuery(OWNER, 'q:3'));
  const t = lastText(tg);
  assert.match(t, /اتسجّل: 📖 3 صفحات/);
  assert.match(t, /النهارده: 3 صفحات · 🔥 يوم ورا بعض/);
  assert.match(t, /أول يوم ورد/);
  assert.match(t, /تقبّل الله/);
  const after = await rpc('stats_core', { p_today: '2026-12-01' });
  assert.equal(after.today_minutes, before.today_minutes, 'German minutes untouched');
  assert.equal(after.total_days, before.total_days);
});

await test('typed pages ("٢") after ✏️', async () => {
  tg.calls.length = 0;
  await postUpdate(deps, cbQuery(OWNER, 'qx'));
  await postUpdate(deps, textMsg(OWNER, '٢'));
  assert.match(lastText(tg), /النهارده: 5 صفحات/);
});

await test('↩️ undo removes the last wird entry', async () => {
  tg.calls.length = 0;
  await postUpdate(deps, cbQuery(OWNER, 'qundo'));
  assert.match(lastText(tg), /اتمسح من الورد: صفحتين/);
  const q = await rpc('quran_stats', { p_today: '2026-12-01' });
  assert.equal(q.today, 3);
});

section('Hifz (Juz\' \'Amma)');

await test('the surah list is Juz\' \'Amma: 37 surahs, 564 ayat', async () => {
  const [{ n, a }] = await rows(pg, 'select count(*)::int as n, sum(ayat)::int as a from quran_surahs');
  assert.deepEqual({ n, a }, { n: 37, a: 564 });
});

await test('/hifz first time: 0 of 37, suggests An-Nas, offers "I know up to…"', async () => {
  tg.calls.length = 0;
  await postUpdate(deps, textMsg(OWNER, T.BTN.hifz));
  const t = lastText(tg);
  assert.match(t, /حافظ 0 من 37 سورة · 0 آية من 564/);
  assert.match(t, /بتحفظ دلوقتي: <b>سورة الناس<\/b> — 0 من 6 آية/);
  assert.ok(kbData(tg).includes('h:upto'));
  assert.ok(kbData(tg).includes('h:a:114:3'));
});

await test('"I know from An-Nas up to Ad-Duha" marks 22 surahs, not counted as today', async () => {
  tg.calls.length = 0;
  await postUpdate(deps, cbQuery(OWNER, 'h:upto'));
  assert.ok(kbData(tg).includes('h:u:93'));
  await postUpdate(deps, cbQuery(OWNER, 'h:u:93'));
  const t = lastText(tg);
  assert.match(t, /حافظ من سورة الناس لحد سورة الضحى/);
  assert.match(t, /حافظ 22 من 37 سورة · 157 آية من 564/);
  assert.match(t, /ربع جزء عمّ حفظ/, 'badge');
  const h = await rpc('hifz_stats', { p_today: '2026-12-01' });
  assert.equal(h.today_ayat, 0);
  assert.equal(h.current.name, 'الليل');
});

await test('+3 ayat of Al-Layl, then finish it → next is Ash-Shams', async () => {
  tg.calls.length = 0;
  await postUpdate(deps, cbQuery(OWNER, 'h:a:92:3'));
  assert.match(lastText(tg), /اتسجّل: 📗 3 آيات من سورة الليل/);
  assert.match(lastText(tg), /الجاي: سورة الليل — 3 من 21 آية/);
  await postUpdate(deps, cbQuery(OWNER, 'h:f:92'));
  const t = lastText(tg);
  assert.match(t, /اتسجّل: 📗 18 آية من سورة الليل/);
  assert.match(t, /خلصت حفظ سورة الليل/);
  assert.match(t, /الجاي: سورة الشمس — 0 من 15 آية/);
  const h = await rpc('hifz_stats', { p_today: '2026-12-01' });
  assert.equal(h.today_ayat, 21);
});

await test('an old button for Al-Layl does nothing', async () => {
  const before = await rpc('hifz_stats', { p_today: '2026-12-01' });
  tg.calls.length = 0;
  await postUpdate(deps, cbQuery(OWNER, 'h:a:92:1'));
  assert.match(lastText(tg), /بتحفظ دلوقتي: <b>سورة الشمس<\/b>/);
  const after = await rpc('hifz_stats', { p_today: '2026-12-01' });
  assert.equal(after.ayat_done, before.ayat_done);
});

await test('pick another surah (An-Naba)', async () => {
  tg.calls.length = 0;
  await postUpdate(deps, cbQuery(OWNER, 'h:pick'));
  const picks = kbData(tg).filter((d) => d.startsWith('h:s:'));
  assert.ok(picks.includes('h:s:78'));
  assert.ok(!picks.includes('h:s:114'), 'memorized surahs are not offered');
  await postUpdate(deps, cbQuery(OWNER, 'h:s:78'));
  assert.match(lastText(tg), /بتحفظ دلوقتي: <b>سورة النبأ<\/b> — 0 من 40 آية/);
});

await test('↩️ undo the last hifz step', async () => {
  tg.calls.length = 0;
  await postUpdate(deps, cbQuery(OWNER, 'h:undo'));
  assert.match(lastText(tg), /اتشال: 18 آية من سورة الليل/);
  const h = await rpc('hifz_stats', { p_today: '2026-12-01' });
  assert.equal(h.surahs.find((s) => s.surah === 92).done, 3);
  assert.equal(h.today_ayat, 3);
});

await test('/progress ends with the wird and hifz lines', async () => {
  tg.calls.length = 0;
  await postUpdate(deps, textMsg(OWNER, '/progress'));
  const t = lastText(tg);
  assert.match(t, /📖 الورد: النهارده 3 صفحات · 🔥 يوم · آخر 7 أيام 3 صفحات/);
  assert.match(t, /📗 الحفظ: 22 من 37 سورة \(28\.4%\) · بتحفظ سورة النبأ/);
});

await test('wird streak counts days in a row on its own', async () => {
  await rpc('quran_log_pages', { p_today: '2026-12-02', p_pages: 1 });
  const q = await rpc('quran_stats', { p_today: '2026-12-03' });
  assert.equal(q.streak, 2, 'still alive the next day');
  const gap = await rpc('quran_stats', { p_today: '2026-12-04' });
  assert.equal(gap.streak, 0);
});

// --------------------------------------------------------------------------
section('Reminders (cron tick)');

await test('wrong cron secret is rejected', async () => {
  const res = await tick(deps, 'nope');
  assert.equal(res.status, 403);
});

const tickAt = async (iso) => {
  setNow(iso);
  tg.calls.length = 0;
  return (await (await tick(deps)).json()).sent;
};

await test('09:45 Cairo: nothing yet', async () => {
  assert.deepEqual(await tickAt('2026-12-04T07:45:00Z'), []);
});

await test('10:00 Cairo: morning tasks with the next video', async () => {
  assert.deepEqual(await tickAt('2026-12-04T08:00:00Z'), ['morning']);
  const t = sent(tg)[0].body.text;
  assert.match(t, /Guten Morgen/);
  assert.match(t, /▫️ 📺 Lektion 7 · Teil 2/);
  assert.match(t, /سلسلتك 3 أيام/);
});

await test('10:15 Cairo: not sent twice', async () => {
  assert.deepEqual(await tickAt('2026-12-04T08:15:00Z'), []);
});

await test('18:30 Cairo on Friday: evening + weekly report + wird question', async () => {
  assert.deepEqual(await tickAt('2026-12-04T16:30:00Z'), ['evening', 'weekly', 'quran']);
  assert.match(sent(tg)[2].body.text, /قريت كام صفحة النهارده/);
  assert.match(sent(tg)[1].body.text, /📖 الورد: 4 صفحات في 2 من 7 أيام/);
  assert.match(sent(tg)[1].body.text, /📗 الحفظ: 3 آيات الأسبوع ده/);
  assert.match(sent(tg)[0].body.text, /Guten Abend/);
  assert.match(sent(tg)[0].body.text, /لسه مفيش مذاكرة/);
  assert.match(sent(tg)[1].body.text, /تقرير الأسبوع/);
  assert.match(sent(tg)[1].body.text, /📱 درسين Busuu · 🧠 170 كلمة Anki · 📘 3 صفحات/);
  assert.ok(sent(tg)[1].body.reply_markup.inline_keyboard[0][0].url.includes('#api='));
});

await test('evening message after studying lists the tasks', async () => {
  await rpc('log_activity', { p_today: '2026-12-05', p_source: 'busuu', p_minutes: 15 });
  await rpc('quran_log_pages', { p_today: '2026-12-05', p_pages: 2 });
  assert.deepEqual(await tickAt('2026-12-05T16:30:00Z'), ['evening', 'quran']);
  assert.equal(sent(tg).length, 1, 'wird already logged today: no question');
  const t = sent(tg)[0].body.text;
  assert.match(t, /النهارده ذاكرت 15 دقيقة/);
  assert.match(t, /✅ 📱 Busuu/);
  assert.match(t, /▫️ 🧠 Anki/);
});

await test('a failed send is retried on the next tick', async () => {
  setNow('2026-12-06T08:00:00Z');
  tg.failSends(1);
  tg.calls.length = 0;
  const first = (await (await tick(deps)).json()).sent;
  assert.deepEqual(first, []);
  const second = await tickAt('2026-12-06T08:15:00Z');
  assert.deepEqual(second, ['morning']);
});

await test('more than 3 hours late: the reminder is skipped', async () => {
  assert.deepEqual(await tickAt('2026-12-07T11:30:00Z'), []); // 13:30 Cairo
});

await test('summer time: 10:00 Cairo is 07:00 UTC', async () => {
  assert.deepEqual(await tickAt('2027-07-02T07:00:00Z'), ['morning']);
});

setNow('2026-12-05T10:00:00Z');

// --------------------------------------------------------------------------
section('Dashboard API');

await test('CORS preflight allows only the dashboard origin', async () => {
  const res = await api(deps, '/api/state', { method: 'OPTIONS' });
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('access-control-allow-origin'), 'https://example.github.io');
});

await test('no token / old token → 401', async () => {
  assert.equal((await api(deps, '/api/state')).status, 401);
  assert.equal((await api(deps, '/api/state', { token: 'a'.repeat(48) })).status, 401);
});

await test('state has everything the page needs', async () => {
  const res = await api(deps, '/api/state', { token: dashToken });
  assert.equal(res.status, 200);
  const s = await res.json();
  assert.equal(s.videos.length, 33);
  assert.equal(s.daily.length, 28);
  assert.equal(s.daily.at(-1).day, '2026-12-05');
  assert.equal(s.badges.length, 33);
  assert.equal(s.hifz.surahs.length, 37);
  assert.ok(s.recent.some((r) => r.unit === 'card' && r.estimated === true), 'recent entries carry units');
  assert.ok(s.daily.at(-5).units.anki === 170, 'daily units for the chart tooltip (12-01)');
  assert.ok(s.recent.length > 0);
  assert.equal(s.sources.length, 5);
});

await test('log from the dashboard', async () => {
  const res = await api(deps, '/api/log', { method: 'POST', token: dashToken, body: { source: 'stories', minutes: 15 } });
  assert.equal(res.status, 200);
  const s = await res.json();
  assert.ok(s.today_sources.includes('stories'));
  const a = await rows(pg, `select minutes from activity where source = 'stories' and origin = 'dashboard'`);
  assert.deepEqual(a, [{ minutes: 15 }]);
});

await test('bad input is refused', async () => {
  for (const body of [{ source: 'x', minutes: 10 }, { source: 'busuu', minutes: 0 }, { source: 'busuu', minutes: 601 }, { source: 'busuu', minutes: 'abc' }]) {
    const res = await api(deps, '/api/log', { method: 'POST', token: dashToken, body });
    assert.equal(res.status, 400, JSON.stringify(body));
  }
  assert.equal((await api(deps, '/api/video', { method: 'POST', token: dashToken, body: { playlist: 'a1.1', pos: '21' } })).status, 400);
});

await test('tick a video on and off from the dashboard', async () => {
  let s = await (await api(deps, '/api/video', { method: 'POST', token: dashToken, body: { playlist: 'a1.1', pos: 21, done: true } })).json();
  assert.equal(s.playlists[0].done, 21);
  s = await (await api(deps, '/api/video', { method: 'POST', token: dashToken, body: { playlist: 'a1.1', pos: 21, done: false } })).json();
  assert.equal(s.playlists[0].done, 20);
  const a = await rows(pg, `select * from activity where video_pos = 21`);
  assert.equal(a.length, 0, 'its minutes are removed too');
});

await test('delete one entry from the dashboard', async () => {
  const [{ id }] = await rows(pg, `select id from activity where source = 'stories' and origin = 'dashboard'`);
  const s = await (await api(deps, '/api/undo', { method: 'POST', token: dashToken, body: { id } })).json();
  assert.ok(!s.today_sources.includes('stories'));
});

await test('Busuu, Anki and book from the dashboard', async () => {
  const post = (path, body) => api(deps, path, { method: 'POST', token: dashToken, body });
  assert.equal((await post('/api/log', { source: 'busuu', minutes: 10 })).status, 400, 'Busuu is not in minutes');
  assert.equal((await post('/api/busuu', { chapter: 22, lessons: 1 })).status, 409, 'stale chapter');
  let s = await (await post('/api/busuu', { chapter: 23, lessons: 1 })).json();
  assert.equal(s.busuu.lessons_done, 3);
  s = await (await post('/api/busuu', { chapter: 23, total: 7 })).json();
  assert.equal(s.busuu.lessons_total, 7);
  assert.equal((await post('/api/busuu', { set_chapter: 40 })).status, 400);
  s = await (await post('/api/anki', { cards: 30 })).json();
  assert.equal(s.anki.cards_today, 30);
  assert.equal((await post('/api/anki', { cards: 0 })).status, 400);
  s = await (await post('/api/book', { page: 35 })).json();
  assert.equal(s.book.page, 35);
  assert.equal((await post('/api/book', { page: 35 })).status, 400, 'same page twice');
  assert.equal((await post('/api/book', { page: 101 })).status, 400);
});

section('Anki sync from the PC');

const ankiBody = (days, status = { words: 311, due: 82, decks: [{ name: 'L1L2', total: 140, due: 39 }] }) => ({ days, status });

await test('real counts replace what was typed that day, with real time', async () => {
  tg.calls.length = 0;
  const before = await rows(pg, `select units from activity where source = 'anki' and day = '2026-12-05'`);
  assert.deepEqual(before, [{ units: 30 }], 'typed from the dashboard earlier');
  const res = await api(deps, '/api/anki-sync', { method: 'POST', token: dashToken,
    body: ankiBody([{ day: '2026-12-05', cards: 76, seconds: 499 }, { day: '2026-12-04', cards: 0, seconds: 0 }]) });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).today, 76);
  const after = await rows(pg, `select origin, units, minutes, estimated from activity where source = 'anki' and day = '2026-12-05'`);
  assert.deepEqual(after, [{ origin: 'anki', units: 76, minutes: 9, estimated: false }]);
  const msg = sent(tg).at(-1).body.text;
  assert.match(msg, /Anki اتزامن من الكمبيوتر/);
  assert.match(msg, /النهارده راجعت 76 كلمة/);
  assert.match(msg, /مستني مراجعة: 82 كلمة/);
  assert.match(msg, /عندك 311 كلمة في الكروت/);
  const s = await rpc('stats_core', { p_today: '2026-12-05' });
  assert.equal(s.anki.words, 311);
  assert.equal(s.anki.due, 82);
  assert.ok(s.anki.synced_at);
});

await test('the same sync again changes nothing and sends nothing', async () => {
  tg.calls.length = 0;
  await api(deps, '/api/anki-sync', { method: 'POST', token: dashToken, body: ankiBody([{ day: '2026-12-05', cards: 76, seconds: 499 }]) });
  assert.equal(sent(tg).length, 0);
  const [{ n }] = await rows(pg, `select count(*)::int as n from activity where source = 'anki' and day = '2026-12-05'`);
  assert.equal(n, 1);
});

await test('a day with no reviews on the PC keeps what was typed (phone not synced yet)', async () => {
  const before = await rows(pg, `select sum(units)::int as u from activity where source = 'anki' and day = '2026-12-01'`);
  await api(deps, '/api/anki-sync', { method: 'POST', token: dashToken, body: ankiBody([{ day: '2026-12-01', cards: 0, seconds: 0 }]) });
  const after = await rows(pg, `select sum(units)::int as u from activity where source = 'anki' and day = '2026-12-01'`);
  assert.deepEqual(after, before);
  assert.equal(before[0].u, 170);
});

await test('bad sync data is refused', async () => {
  const bad = [
    { days: 'x', status: { words: 1, due: 1, decks: [] } },
    ankiBody([{ day: '2026-12-05', cards: 6000, seconds: 1 }]),
    ankiBody([{ day: '5/12/2026', cards: 1, seconds: 1 }]),
    { days: [], status: { due: 1, decks: [] } },
    ankiBody([], { words: 1, due: 1, decks: [{ name: 'x'.repeat(61), total: 1, due: 0 }] }),
  ];
  for (const body of bad) {
    assert.equal((await api(deps, '/api/anki-sync', { method: 'POST', token: dashToken, body })).status, 400, JSON.stringify(body).slice(0, 80));
  }
  assert.equal((await api(deps, '/api/anki-sync', { method: 'POST', body: ankiBody([]) })).status, 401, 'needs the token');
});

await test('PC problems are reported at most once a day', async () => {
  tg.calls.length = 0;
  await api(deps, '/api/anki-problem', { method: 'POST', token: dashToken, body: { kind: 'full_sync' } });
  await api(deps, '/api/anki-problem', { method: 'POST', token: dashToken, body: { kind: 'full_sync' } });
  assert.equal(sent(tg).length, 1);
  assert.match(sent(tg)[0].body.text, /Download/);
  assert.equal((await api(deps, '/api/anki-problem', { method: 'POST', token: dashToken, body: { kind: '<script>' } })).status, 400);
});

await test('/pclink gives the link as tap-to-copy code', async () => {
  tg.calls.length = 0;
  await postUpdate(deps, textMsg(OWNER, '/pclink'));
  const t = sent(tg)[0].body.text;
  assert.ok(t.includes(`<code>https://example.github.io/deutsch-tracker/#api=https%3A%2F%2Fexample.supabase.co%2Ffunctions%2Fv1%2Fbot&amp;k=${dashToken}</code>`));
});

await test('evening reminder says when the PC did not sync Anki today', async () => {
  const sentKinds = await tickAt('2026-12-06T16:30:00Z');
  assert.deepEqual(sentKinds, ['evening', 'quran']);
  assert.match(sent(tg)[0].body.text, /Anki ماتزامنش النهارده من الكمبيوتر/);
  setNow('2026-12-05T10:00:00Z');
});

await test('"🔄 زامن Anki" leaves a request; with the PC off, the bot says so', async () => {
  setNow('2026-12-05T12:00:00Z'); // 14:00 Cairo, outside the reminder windows
  tg.calls.length = 0;
  await postUpdate(deps, textMsg(OWNER, T.BTN.sync));
  assert.match(sent(tg)[0].body.text, /الكمبيوتر شكله مقفول/);
  const r = await rpc('get_setting', { p_key: 'anki_sync_request' });
  assert.equal(r.at, '2026-12-05T12:00:00.000Z');
});

await test('the PC asks every minute; then the bot knows it is on', async () => {
  assert.equal((await api(deps, '/api/anki-request')).status, 401, 'needs the token');
  const res = await (await api(deps, '/api/anki-request', { token: dashToken })).json();
  assert.deepEqual(res, { requested: true, at: '2026-12-05T12:00:00.000Z' });
  tg.calls.length = 0;
  await postUpdate(deps, cbQuery(OWNER, 'aksync'));
  assert.match(sent(tg)[0].body.text, /خلال دقيقة/);
});

await test('the PC sync answers the request and always reports, even with nothing new', async () => {
  tg.calls.length = 0;
  await api(deps, '/api/anki-sync', { method: 'POST', token: dashToken, body: ankiBody([{ day: '2026-12-05', cards: 76, seconds: 499 }]) });
  assert.equal(sent(tg).length, 1);
  assert.match(sent(tg)[0].body.text, /مفيش مراجعات جديدة من آخر مزامنة \(النهارده: 76 كلمة\)/);
  const res = await (await api(deps, '/api/anki-request', { token: dashToken })).json();
  assert.equal(res.requested, false);
});

await test('no answer for 5 minutes → the 15-minute check says the PC seems off, once', async () => {
  await postUpdate(deps, textMsg(OWNER, '/sync'));
  setNow('2026-12-05T12:06:00Z');
  tg.calls.length = 0;
  const first = (await (await tick(deps)).json()).sent;
  assert.deepEqual(first, ['pc_off']);
  assert.match(sent(tg)[0].body.text, /لسه مارادش/);
  setNow('2026-12-05T12:21:00Z');
  assert.deepEqual((await (await tick(deps)).json()).sent, []);
  await rpc('set_setting', { p_key: 'anki_sync_request', p_value: {} });
  setNow('2026-12-05T10:00:00Z');
});

await test('the dashboard 🔄 button leaves the same request', async () => {
  const res = await api(deps, '/api/anki-request-sync', { method: 'POST', token: dashToken, body: {} });
  assert.equal(res.status, 200);
  assert.equal((await (await api(deps, '/api/anki-request', { token: dashToken })).json()).requested, true);
  await rpc('set_setting', { p_key: 'anki_sync_request', p_value: {} });
});

await test('wird from the dashboard: log, undo, bad input', async () => {
  const post = (path, body) => api(deps, path, { method: 'POST', token: dashToken, body });
  const before = (await (await api(deps, '/api/state', { token: dashToken })).json()).quran.today;
  let s = await (await post('/api/quran', { pages: 4 })).json();
  assert.equal(s.quran.today, before + 4);
  assert.ok(Array.isArray(s.quran.daily) && s.quran.daily.length === 14);
  s = await (await post('/api/quran-undo', { id: s.quran.recent[0].id })).json();
  assert.equal(s.quran.today, before);
  assert.equal((await post('/api/quran', { pages: 0 })).status, 400);
});

await test('hifz from the dashboard: whole surah on/off, ayat, current, upto, undo', async () => {
  const post = (path, body) => api(deps, path, { method: 'POST', token: dashToken, body });
  const done = (s, n) => s.hifz.surahs.find((x) => x.surah === n).done;
  let s = await (await post('/api/hifz', { surah: 91, memorized: true })).json();
  assert.equal(done(s, 91), 15);
  s = await (await post('/api/hifz', { surah: 91, memorized: false })).json();
  assert.equal(done(s, 91), 0);
  s = await (await post('/api/hifz', { surah: 90, ayat: 4 })).json();
  assert.equal(done(s, 90), 4);
  s = await (await post('/api/hifz', { current: 89 })).json();
  assert.equal(s.hifz.current.surah, 89);
  s = await (await post('/api/hifz-undo', {})).json();
  assert.equal(done(s, 90), 0);
  assert.equal((await post('/api/hifz', { surah: 50, ayat: 1 })).status, 400, 'not in Juz\' \'Amma');
  assert.equal((await post('/api/hifz', { surah: 90, ayat: 0 })).status, 400);
  assert.equal((await post('/api/hifz', { upto: 12 })).status, 400);
});

await test('a new badge earned from the dashboard is announced on Telegram', async () => {
  tg.calls.length = 0;
  await api(deps, '/api/log', { method: 'POST', token: dashToken, body: { source: 'stories', minutes: 300 } });
  assert.match(sent(tg).at(-1).body.text, /مبروك/);
  assert.match(sent(tg).at(-1).body.text, /5 ساعات مذاكرة/);
});

// --------------------------------------------------------------------------
section('One-time setup endpoint');

await test('wrong secret → 403', async () => {
  const res = await handle(new Request('https://example.supabase.co/functions/v1/bot/setup?secret=nope'), deps);
  assert.equal(res.status, 403);
});

await test('sets the webhook with the derived secret and the command menu', async () => {
  tg.calls.length = 0;
  const res = await handle(new Request(`https://example.supabase.co/functions/v1/bot/setup?secret=${deps.env.cronSecret}`), deps);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  const wh = tg.calls.find((c) => c.method === 'setWebhook').body;
  assert.equal(wh.url, 'https://example.supabase.co/functions/v1/bot/telegram');
  assert.equal(wh.secret_token, await webhookSecret(deps.env.botToken));
  assert.match(wh.secret_token, /^[0-9a-f]{64}$/);
  assert.ok(tg.calls.some((c) => c.method === 'setMyCommands'));
});

await test('unknown paths → 404', async () => {
  const res = await handle(new Request('https://example.supabase.co/functions/v1/bot/whatever'), deps);
  assert.equal(res.status, 404);
});

// --------------------------------------------------------------------------
console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) process.exit(1);
