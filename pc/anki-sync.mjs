// Reads your Anki reviews on this PC (through the AnkiConnect add-on) and sends the
// daily counts to the bot. It only reads: it never adds, edits or deletes cards, and it
// never chooses a full sync (Anki asks you, with "Cancel" as the default).
//
// Usage:
//   node pc/anki-sync.mjs --auto    (Task Scheduler, every minute: syncs only when you pressed
//                                    "🔄 زامن Anki" in the bot, or once a day after 18:00)
//   node pc/anki-sync.mjs --force   (desktop shortcut: always runs)
//   add --pause to keep the window open at the end
//
// Settings live outside the repo: %LOCALAPPDATA%\deutsch-tracker\anki-sync.json (made by pc/setup.mjs)

import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join } from 'node:path';

export const DIR = process.env.DEUTSCH_TRACKER_DIR || join(process.env.LOCALAPPDATA || '.', 'deutsch-tracker');
export const CONFIG = join(DIR, 'anki-sync.json');
const STATE = join(DIR, 'anki-sync-state.json');
const LOG = join(DIR, 'anki-sync.log');
const ANKI_URL = 'http://127.0.0.1:8765';
const DAYS = 14;
export const API_RE = /^(https:\/\/[a-z0-9]{20}\.supabase\.co\/functions\/v1\/bot|http:\/\/127\.0\.0\.1:\d{2,5}\/bot)$/;
export const TOKEN_RE = /^[0-9a-f]{48}$/;

const args = new Set(process.argv.slice(2));
const mode = args.has('--auto') ? 'auto' : 'force';

// ---------------------------------------------------------------- helpers

const cairoFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
function cairo(d) {
  const p = Object.fromEntries(cairoFmt.formatToParts(d).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, minutes: Number(p.hour) * 60 + Number(p.minute) };
}
const shiftDate = (date, days) => new Date(Date.parse(`${date}T12:00:00Z`) - days * 86400000).toISOString().slice(0, 10);

async function log(msg) {
  const line = `${new Date().toISOString()}  ${msg}`;
  console.log(msg);
  await mkdir(DIR, { recursive: true });
  await appendFile(LOG, line + '\n', 'utf8').catch(() => {});
}

function withTimeout(promise, ms, label) {
  return Promise.race([promise, new Promise((_, rej) => setTimeout(() => rej(new Error(`timeout: ${label}`)), ms))]);
}

async function anki(action, params = {}, ms = 15000) {
  const res = await withTimeout(fetch(ANKI_URL, { method: 'POST', body: JSON.stringify({ action, version: 6, params }) }), ms, action);
  const j = await res.json();
  if (j.error) throw new Error(`${action}: ${j.error}`);
  return j.result;
}

async function ankiV1(method, params = {}) {
  const res = await withTimeout(fetch(`${ANKI_URL}/api/v1`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  }), 30000, method);
  const j = await res.json();
  if (j.error) throw new Error(`${method}: ${JSON.stringify(j.error)}`);
  return j.result;
}

const ankiUp = () => anki('version', {}, 3000).then(() => true, () => false);

// ---------------------------------------------------------------- what we read

/** Reviews per Cairo day for the last DAYS days (days without reviews are included as 0). */
export async function reviewsByDay(now = new Date()) {
  const today = cairo(now).date;
  const per = {};
  for (let i = 0; i < DAYS; i++) per[shiftDate(today, i)] = { cards: 0, seconds: 0 };
  const afterMs = Date.parse(`${shiftDate(today, DAYS)}T00:00:00Z`);
  let cursor = null;
  for (let page = 0; page < 100; page++) {
    const r = await ankiV1('reviews.list', { afterId: String(afterMs), includeManual: false, limit: 500, ...(cursor ? { cursor } : {}) });
    for (const item of r.items) {
      const day = cairo(new Date(Number(item.id))).date;
      if (!per[day]) continue;
      per[day].cards += 1;
      per[day].seconds += Math.round((item.elapsedMs || 0) / 1000);
    }
    cursor = r.nextCursor;
    if (!cursor) break;
  }
  return Object.entries(per).map(([day, v]) => ({ day, cards: v.cards, seconds: Math.min(v.seconds, 86400) }));
}

/** Words in your decks and how many are due now. */
export async function deckStatus() {
  const names = await anki('deckNames');
  const stats = Object.values(await anki('getDeckStats', { decks: names }));
  const topLevel = new Set(names.filter((n) => !n.includes('::')).map((n) => n));
  let due = 0;
  let words = 0;
  const decks = [];
  for (const s of stats) {
    words += s.total_in_deck; // each card lives in exactly one deck
    if (s.total_in_deck > 0) decks.push({ name: String(s.name).slice(0, 60), total: s.total_in_deck, due: s.review_count + s.learn_count });
  }
  // a parent deck's counts already include its subdecks
  for (const s of stats) if (topLevel.has(s.name)) due += s.review_count + s.learn_count;
  return { words, due, decks: decks.slice(0, 50) };
}

// ---------------------------------------------------------------- talking to the bot

async function postBot(cfg, path, body) {
  const res = await withTimeout(fetch(cfg.api + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-dash-token': cfg.k },
    body: JSON.stringify(body),
  }), 30000, path);
  if (res.status === 401) throw new Error('unauthorized: the link changed (/newlink). Run: node pc/setup.mjs');
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
  return res.json();
}

const report = (cfg, kind) => postBot(cfg, '/api/anki-problem', { kind }).catch(() => {});

async function askBot(cfg) {
  const res = await withTimeout(fetch(cfg.api + '/api/anki-request', { headers: { 'x-dash-token': cfg.k } }), 15000, 'anki-request');
  if (!res.ok) throw new Error(`anki-request: HTTP ${res.status}`);
  return res.json();
}

// ---------------------------------------------------------------- main

const RETRY_MS = 15 * 60_000; // after a failed attempt, wait before opening Anki again

/** --auto runs every minute: decide quietly whether to sync now. */
async function decide(cfg, state) {
  if (mode === 'force') return { run: true, requestAt: null };
  let req = { requested: false, at: null };
  try { req = await askBot(cfg); } catch { /* offline, or an older bot: stay quiet */ }
  const now = Date.now();
  const sinceAttempt = state.lastAttempt ? now - Date.parse(state.lastAttempt) : Infinity;
  if (req.requested) {
    if (req.at !== state.lastRequestAt || sinceAttempt >= RETRY_MS) return { run: true, requestAt: req.at };
    return { run: false };
  }
  // once a day after 18:00 Cairo (or as soon as the PC is on after that)
  const n = cairo(new Date());
  const last = state.lastSuccess ? cairo(new Date(state.lastSuccess)) : null;
  const doneToday = last && last.date === n.date && last.minutes >= 18 * 60;
  if (n.minutes >= 18 * 60 && !doneToday && sinceAttempt >= RETRY_MS) return { run: true, requestAt: null };
  return { run: false };
}

export async function main() {
  let cfg;
  try {
    cfg = JSON.parse(await readFile(CONFIG, 'utf8'));
    if (!API_RE.test(cfg.api) || !TOKEN_RE.test(cfg.k)) throw new Error('bad values');
  } catch {
    if (mode === 'force') await log(`no valid settings in ${CONFIG}. Run: node pc/setup.mjs`);
    return 2;
  }
  let state = {};
  try { state = existsSync(STATE) ? JSON.parse(await readFile(STATE, 'utf8')) : {}; } catch { state = {}; }
  const decision = await decide(cfg, state);
  if (!decision.run) return 0; // the every-minute check stays silent
  if (decision.requestAt) await log('requested from the bot');
  state = { ...state, lastAttempt: new Date().toISOString(), lastRequestAt: decision.requestAt ?? state.lastRequestAt ?? null };
  await writeFile(STATE, JSON.stringify(state), 'utf8');

  let started = false;
  if (!(await ankiUp())) {
    const exe = cfg.ankiExe || join(process.env.LOCALAPPDATA || '', 'Programs', 'Anki', 'anki.exe');
    if (!existsSync(exe)) {
      await log(`Anki not found at ${exe}`);
      await report(cfg, 'anki_missing');
      return 1;
    }
    await log('starting Anki ...');
    spawn(exe, [], { detached: true, stdio: 'ignore' }).unref();
    started = true;
    for (let i = 0; i < 60 && !(await ankiUp()); i++) await new Promise((r) => setTimeout(r, 2000));
    if (!(await ankiUp())) {
      await log('AnkiConnect did not answer (is the add-on installed?)');
      await report(cfg, 'failed');
      return 1;
    }
  }

  // Anki already syncs when it opens; this asks once more. A full sync is never chosen
  // here: if Anki needs one, it waits for you, and we leave it open and tell you.
  try {
    await anki('sync', {}, 150000);
  } catch (e) {
    const msg = String(e.message);
    await log(`sync problem: ${msg}`);
    if (/auth/i.test(msg)) await report(cfg, 'not_logged_in');
    else if (/timeout|full sync|cancel/i.test(msg)) await report(cfg, 'full_sync');
    else await report(cfg, 'failed');
    if (started && !/timeout|full sync/i.test(msg)) await anki('guiExitAnki').catch(() => {});
    return 1;
  }

  const days = await reviewsByDay();
  const status = await deckStatus();
  let result;
  try {
    result = await postBot(cfg, '/api/anki-sync', { days, status });
  } catch (e) {
    await log(`sending failed: ${e.message}`);
    if (started) await anki('guiExitAnki').catch(() => {});
    return 3;
  }
  await writeFile(STATE, JSON.stringify({ ...state, lastSuccess: new Date().toISOString() }), 'utf8');
  if (started) await anki('guiExitAnki').catch(() => {});
  const week = days.slice(0, 7).reduce((a, d) => a + d.cards, 0);
  await log(`ok: today ${result.today} words, due ${status.due}, last 7 days ${week}, decks ${status.words} words`);
  return 0;
}

// Run only when started directly (setup.mjs imports the constants above).
if (process.argv[1]?.endsWith('anki-sync.mjs')) {
  const code = await main().catch(async (e) => { await log(`error: ${e.message}`); return 1; });
  if (args.has('--pause')) {
    console.log('\nدوس Enter عشان تقفل الشباك...');
    await new Promise((r) => process.stdin.once('data', r));
  }
  process.exit(code);
}
