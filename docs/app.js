// Dashboard: plain JS, no libraries. Talks only to the bot's Edge Function.
// The link from the bot carries #api=...&k=... ; it is saved in this browser and
// removed from the address bar right away. Nothing project-specific is in this file.

const LS_KEY = 'deutsch-tracker:v1';
const API_RE = /^(https:\/\/[a-z0-9]{20}\.supabase\.co\/functions\/v1\/bot|http:\/\/127\.0\.0\.1:\d{2,5}\/bot)$/;
const TOKEN_RE = /^[0-9a-f]{48}$/;
const MINUTES = [10, 15, 20, 30, 45, 60];

let cfg = loadConfig();
let state = null;
let openPicker = null;
let tableOpen = false;
let busy = false;
let loadedAt = 0;

// ---------------------------------------------------------------- tiny DOM helpers

const $ = (sel) => document.querySelector(sel);

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style') Object.assign(el.style, v);
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : String(c));
  }
  return el;
}

/** [a, b, c] -> [a, sep, b, sep, c] (keeps nodes as nodes). */
function joinNodes(items, sep) {
  return items.flatMap((x, i) => (i === 0 ? [x] : [sep, x]));
}

function s(tag, attrs = {}) {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  return el;
}

// ---------------------------------------------------------------- formatting (same wording as the bot)

function plural(n, one, two, few, many) {
  if (n === 1) return one;
  if (n === 2) return two;
  if (n >= 3 && n <= 10) return `${n} ${few}`;
  return `${n} ${many}`;
}
const days = (n) => plural(n, 'يوم', 'يومين', 'أيام', 'يوم');
const lessonsW = (n) => plural(n, 'درس', 'درسين', 'دروس', 'درس');
const wordsW = (n) => plural(n, 'كلمة', 'كلمتين', 'كلمات', 'كلمة');
const pagesW = (n) => plural(n, 'صفحة', 'صفحتين', 'صفحات', 'صفحة');
/** "درسين" / "50 كلمة" / "وصلت صفحة 34 (+صفحتين)" for an entry, or its minutes. */
function amountText(r) {
  if (r.unit === 'lesson') return lessonsW(r.units);
  if (r.unit === 'card') return wordsW(r.units);
  if (r.unit === 'page') return r.units > 0 ? `${r.note} (+${pagesW(r.units)})` : r.note;
  return fmtMin(r.minutes);
}
function fmtMin(total) {
  const m = Math.max(0, Math.round(total));
  if (m === 0) return '0 دقيقة';
  if (m < 60) return plural(m, 'دقيقة', 'دقيقتين', 'دقايق', 'دقيقة');
  const hh = Math.floor(m / 60);
  const r = m % 60;
  return r ? `${hh} س ${r} د` : plural(hh, 'ساعة', 'ساعتين', 'ساعات', 'ساعة');
}
const asDate = (day) => new Date(`${day}T00:00:00Z`);
const longFmt = new Intl.DateTimeFormat('ar-EG-u-nu-latn', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });
const shortFmt = new Intl.DateTimeFormat('ar-EG-u-nu-latn', { day: 'numeric', month: 'short', timeZone: 'UTC' });
const syncFmt = new Intl.DateTimeFormat('ar-EG-u-nu-latn', { timeZone: 'Africa/Cairo', weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
const fmtDateLong = (day) => longFmt.format(asDate(day));
const fmtDateShort = (day) => shortFmt.format(asDate(day));
const tickFmt = (day) => { const d = asDate(day); return `${d.getUTCDate()}/${d.getUTCMonth() + 1}`; };

// ---------------------------------------------------------------- config & API

function loadConfig() {
  const hash = new URLSearchParams(location.hash.slice(1));
  const api = hash.get('api');
  const k = hash.get('k');
  if (api || k) history.replaceState(null, '', location.pathname + location.search);
  if (api && k && API_RE.test(api) && TOKEN_RE.test(k)) {
    const c = { api, k };
    localStorage.setItem(LS_KEY, JSON.stringify(c));
    return c;
  }
  try {
    const c = JSON.parse(localStorage.getItem(LS_KEY) || 'null');
    if (c && API_RE.test(c.api) && TOKEN_RE.test(c.k)) return c;
  } catch { /* ignore */ }
  return null;
}

async function call(path, body) {
  let res;
  try {
    res = await fetch(cfg.api + path, {
      method: body ? 'POST' : 'GET',
      headers: body ? { 'x-dash-token': cfg.k, 'content-type': 'application/json' } : { 'x-dash-token': cfg.k },
      body: body ? JSON.stringify(body) : undefined,
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
    });
  } catch {
    throw new Error('مفيش اتصال. جرّب تاني.');
  }
  if (res.status === 401) {
    localStorage.removeItem(LS_KEY);
    cfg = null;
    state = null;
    render();
    throw new Error('اللينك ده مبقاش شغال. ابعت /dashboard للبوت.');
  }
  if (res.status === 409) {
    // Something changed from the bot meanwhile: refresh instead of logging into the wrong chapter.
    load();
    throw new Error('الصفحة كانت قديمة واتحدثت، جرّب تاني.');
  }
  if (!res.ok) throw new Error('حصلت مشكلة، جرّب تاني.');
  return res.json();
}

async function load() {
  if (!cfg) return render();
  try {
    state = await call('/api/state');
    loadedAt = Date.now();
    render();
  } catch (e) {
    if (cfg) {
      $('#app').replaceChildren(h('div', { class: 'notice' },
        h('p', {}, e.message),
        h('p', {}, h('button', { type: 'button', onclick: load }, 'جرّب تاني'))));
    }
  }
}

async function act(path, body, okMsg) {
  if (busy) return;
  busy = true;
  document.body.setAttribute('aria-busy', 'true');
  try {
    state = await call(path, body);
    loadedAt = Date.now();
    openPicker = null;
    render();
    toast(okMsg);
  } catch (e) {
    toast(e.message || 'حصلت مشكلة، جرّب تاني.');
  } finally {
    busy = false;
    document.body.removeAttribute('aria-busy');
  }
}

function logMinutes(code, n) {
  if (!Number.isInteger(n) || n < 1 || n > 600) return toast('الرقم لازم يكون من 1 لـ 600 دقيقة.');
  act('/api/log', { source: code, minutes: n }, `✅ اتسجّل ${fmtMin(n)}`);
}

function logCards(n) {
  if (!Number.isInteger(n) || n < 1 || n > 5000) return toast('الرقم لازم يكون من 1 لـ 5000 كلمة.');
  act('/api/anki', { cards: n }, `✅ اتسجّل ${wordsW(n)}`);
}

async function requestSync() {
  try {
    await call('/api/anki-request-sync', {});
    toast('🔄 بعت للكمبيوتر يزامن. النتيجة هتوصلك على تليجرام خلال دقيقة لو الجهاز شغال.');
    setTimeout(load, 75_000); // refresh after the PC had time to answer
  } catch (e) {
    toast(e.message || 'حصلت مشكلة، جرّب تاني.');
  }
}

function logPage(page) {
  const bk = state.book;
  if (!Number.isInteger(page) || page < 1 || page > bk.pages_total) return toast(`رقم الصفحة لازم يكون من 1 لـ ${bk.pages_total}.`);
  if (page === bk.page) return toast(`صفحة ${page} متسجّلة قبل كده.`);
  act('/api/book', { page }, `✅ وصلت صفحة ${page}`);
}

function busuuLessons(n) {
  act('/api/busuu', { chapter: state.busuu.chapter, lessons: n }, `✅ اتسجّل ${lessonsW(n)}`);
}

function busuuTotal(n) {
  act('/api/busuu', { chapter: state.busuu.chapter, total: n }, `الفصل ${state.busuu.chapter} فيه ${lessonsW(n)}`);
}

function busuuChangeChapter() {
  const b = state.busuu;
  const v = prompt(`رقم الفصل اللي إنت فيه في Busuu (من 1 لـ ${b.chapters_total})`, String(b.chapter));
  if (v === null) return;
  const n = Number(v.trim());
  if (!Number.isInteger(n) || n < 1 || n > b.chapters_total) return toast(`رقم الفصل لازم يكون من 1 لـ ${b.chapters_total}.`);
  act('/api/busuu', { set_chapter: n }, `بقيت في الفصل ${n}`);
}

function setVideo(v, done) {
  act('/api/video', { playlist: v.playlist, pos: v.pos, done }, done ? `✅ خلصت ${v.label}` : `اتشالت العلامة من ${v.label}`);
}

let toastTimer;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 2600);
}

// ---------------------------------------------------------------- derived data

const sourceOf = (code) => state.sources.find((x) => x.code === code);
const currentPlaylist = () => state.playlists.find((p) => p.next) ?? state.playlists.at(-1) ?? null;
function currentVideo() {
  for (const p of state.playlists) if (p.next) return { ...p.next, playlist: p };
  return null;
}
const videoUrl = (v, listId) =>
  `https://www.youtube.com/watch?v=${encodeURIComponent(v.youtube_id)}&list=${encodeURIComponent(listId)}&index=${v.pos}`;
const dayTotal = (d) => Object.values(d.by_source).reduce((a, b) => a + b, 0);

// ---------------------------------------------------------------- render

function render() {
  const app = $('#app');
  $('#refresh').hidden = !cfg;
  hideTip();
  if (!cfg) {
    $('#today-label').textContent = '';
    app.replaceChildren(h('div', { class: 'notice' },
      h('p', {}, '🔒 الداشبورد ده شخصي.'),
      h('p', { class: 'muted' }, 'افتحه من بوت تليجرام: ابعت /dashboard ودوس على الزرار.')));
    return;
  }
  if (!state) {
    app.replaceChildren(h('p', { class: 'muted center' }, 'بيحمّل…'));
    return;
  }
  $('#today-label').textContent = fmtDateLong(state.today);
  app.replaceChildren(
    h('div', { class: 'grid' },
      heroCard(), tilesCard(), tasksCard(), quranCard(), chartCard(), courseCard(), badgesCard(), recentCard()),
    h('footer', {}, 'اللينك ده شخصي، متبعتهوش لحد. لو اتسرّب ابعت /newlink للبوت.'));
  drawChart();
}

function meter(pct, thin = false) {
  return h('div', { class: thin ? 'meter thin' : 'meter', role: 'progressbar', 'aria-valuenow': pct, 'aria-valuemin': 0, 'aria-valuemax': 100 },
    h('span', { style: { width: `${Math.max(0, Math.min(100, pct))}%` } }));
}

function heroCard() {
  const pl = currentPlaylist();
  return h('section', { class: 'card span-6' },
    h('p', { class: 'hero-label' }, 'مستوى A1'),
    h('p', { class: 'hero-num' }, `${state.a1_pct}%`),
    meter(state.a1_pct),
    h('p', { class: 'muted small' }, 'محسوبة من كورس اليوتيوب (A1.1 = نص المستوى)'),
    pl && track('📺 ', h('bdi', {}, pl.title), `: ${pl.done} من ${pl.total} فيديو`,
      pl.total > pl.done ? ` · فاضل ${pl.total - pl.done} (حوالي ${fmtMin(pl.remaining_minutes)})` : ' · خلص 🎉',
      pl.pct),
    busuuTrack(),
    bookTrack());
}

/** A labelled thin progress bar; the last argument is the percent. */
function track(...parts) {
  const pct = parts.pop();
  return h('div', { class: 'track' }, h('p', { class: 'muted' }, parts), meter(pct, true));
}

function busuuTrack() {
  const b = state.busuu;
  if (!b) return null; // older bot version without Busuu chapters
  const where = b.finished
    ? ' · خلص كله 🏆'
    : ` · الفصل ${b.chapter} من ${b.chapters_total}` + (b.lessons_total ? ` (${b.lessons_done}/${b.lessons_total})` : '');
  return track('📱 ', h('bdi', {}, 'Busuu A1'), `: ${b.pct}%`, where, b.pct);
}

function bookTrack() {
  const bk = state.book;
  if (!bk) return null;
  return track('📘 كتاب ', h('bdi', {}, 'Menschen'),
    bk.page == null ? ': لسه ماسجّلتش صفحة' : `: ${bk.pct}% · صفحة ${bk.page} من ${bk.pages_total}`, bk.pct);
}

function tile(label, value, delta, up) {
  return h('div', { class: 'tile' },
    h('p', { class: 'label' }, label),
    h('p', { class: 'value' }, value),
    delta && h('p', { class: up ? 'delta up' : 'delta' }, delta));
}

function tilesCard() {
  const diff = state.week_minutes - state.prev_week_minutes;
  let delta = 'زي الـ 7 أيام اللي قبلها';
  if (state.prev_week_minutes === 0 && state.week_minutes === 0) delta = '—';
  else if (diff > 0) delta = `↑ ${fmtMin(diff)} عن الـ 7 أيام اللي قبلها`;
  else if (diff < 0) delta = `↓ ${fmtMin(-diff)} عن الـ 7 أيام اللي قبلها`;
  return h('section', { class: 'card span-6' },
    h('div', { class: 'tiles' },
      tile('🔥 السلسلة', state.streak > 0 ? days(state.streak) : 'لسه هتبدأ',
        state.best_streak > 0 ? `أحسن سلسلة: ${days(state.best_streak)}` : null),
      tile('📅 النهارده', fmtMin(state.today_minutes)),
      tile('⏱️ آخر 7 أيام', fmtMin(state.week_minutes), delta, diff > 0),
      tile('🏅 الأوسمة', `${state.badges_earned} من ${state.badges_total}`)));
}

const toggleBtn = (code, label) => h('button', {
  type: 'button',
  'aria-expanded': openPicker === code,
  onclick: () => { openPicker = openPicker === code ? null : code; render(); },
}, label);

function tasksCard() {
  const todayBy = state.daily.at(-1)?.by_source ?? {};
  const units = state.today_units ?? {};
  const cur = currentVideo();
  const ordered = [...state.sources].sort((a, b) => (b.daily_task - a.daily_task) || 0);
  const rows = ordered.map((src) => {
    const done = (todayBy[src.code] || 0) > 0;
    const notes = [];
    const actions = [];
    let picker = null;

    if (src.code === 'course') {
      if (done) notes.push(`النهارده: ${fmtMin(todayBy.course)}`);
      if (cur) {
        notes.push(h('span', {}, 'الجاي: ', h('bdi', {}, cur.label), ` — ${fmtMin(cur.minutes)}`));
        actions.push(
          h('a', { class: 'btn', href: videoUrl(cur, cur.playlist.list_id), target: '_blank', rel: 'noopener noreferrer' }, '▶️ افتح'),
          h('button', { type: 'button', class: 'primary', onclick: () => setVideo({ ...cur, playlist: cur.playlist.code }, true) }, '✅ خلصته'));
      }
      actions.push(toggleBtn('course', '+ دقايق'));
      picker = () => minutesPicker('course');
    } else if (src.code === 'busuu' && state.busuu) {
      const b = state.busuu;
      if (units.busuu) notes.push(`النهارده: ${lessonsW(units.busuu)}`);
      if (b.finished) {
        notes.push('خلصت Busuu A1 كله 🏆');
      } else if (b.lessons_total == null) {
        notes.push(`الفصل ${b.chapter} — عدد الدروس لسه مش متسجّل`);
        actions.push(toggleBtn('busuu', 'الفصل فيه كام درس؟'));
        picker = busuuTotalPicker;
      } else {
        const left = b.lessons_total - b.lessons_done;
        notes.push(`الفصل ${b.chapter}: ${b.lessons_done} من ${b.lessons_total} دروس`);
        actions.push(h('button', { type: 'button', class: 'primary', onclick: () => busuuLessons(1) }, left === 1 ? '🏁 آخر درس' : '✅ درس'));
        actions.push(toggleBtn('busuu', '+ أكتر'));
        picker = () => busuuLessonsPicker(left);
      }
    } else if (src.code === 'anki' && state.anki) {
      const a = state.anki;
      if (units.anki) notes.push(`النهارده: ${wordsW(units.anki)}`);
      if (a.due != null) notes.push(`مستني مراجعة: ${wordsW(a.due)} · عندك ${wordsW(a.words || 0)}`);
      notes.push(a.synced_at ? `آخر مزامنة من الكمبيوتر: ${syncFmt.format(new Date(a.synced_at))}` : 'لسه مااتربطش بالكمبيوتر');
      if (a.synced_at) {
        actions.push(h('button', { type: 'button', onclick: () => requestSync() }, '🔄 زامن'));
      }
      actions.push(toggleBtn('anki', '+ سجّل'));
      picker = ankiPicker;
    } else if (src.code === 'book' && state.book) {
      const bk = state.book;
      if (units.book) notes.push(`النهارده: ${pagesW(units.book)}`);
      notes.push(bk.page == null ? 'لما تفتحه، سجّل الصفحة اللي وصلتلها' : `آخر صفحة: ${bk.page} من ${bk.pages_total}`);
      actions.push(toggleBtn('book', '+ سجّل'));
      picker = bookPicker;
    } else {
      if (done) notes.push(`النهارده: ${fmtMin(todayBy[src.code])}`);
      else if (src.optional) notes.push('اختياري');
      actions.push(toggleBtn(src.code, '+ سجّل'));
      picker = () => minutesPicker(src.code);
    }

    const row = [
      h('span', { class: 'mark', 'aria-label': done ? 'اتعمل' : 'لسه' }, done ? '✅' : '▫️'),
      h('div', { class: 'name' },
        h('span', { class: 'dot', style: { background: `var(--s-${src.code})` } }), ' ',
        `${src.emoji} `, h('bdi', {}, src.name),
        notes.map((n) => h('small', {}, n))),
      h('div', { class: 'actions' }, actions),
    ];
    if (openPicker === src.code && picker) row.push(picker());
    return h('div', { class: 'task' }, row);
  });
  return h('section', { class: 'card' }, h('h2', {}, 'مهام النهارده'), rows);
}

function numberEntry(placeholder, label, max, onSubmit) {
  const input = h('input', { type: 'number', min: 1, max, inputmode: 'numeric', placeholder, 'aria-label': label });
  return [input, h('button', { type: 'button', class: 'primary', onclick: () => onSubmit(Number(input.value)) }, 'سجّل')];
}

function minutesPicker(code) {
  return h('div', { class: 'picker' },
    MINUTES.map((n) => h('button', { type: 'button', class: 'chip', onclick: () => logMinutes(code, n) }, `${n} د`)),
    numberEntry('رقم', 'عدد الدقايق', 600, (n) => logMinutes(code, n)));
}

function ankiPicker() {
  return h('div', { class: 'picker' },
    h('span', { class: 'muted' }, 'راجعت كام كلمة؟'),
    [10, 20, 30, 50, 80, 100].map((n) => h('button', { type: 'button', class: 'chip', onclick: () => logCards(n) }, String(n))),
    numberEntry('كلمة', 'عدد الكلمات', 5000, logCards));
}

function bookPicker() {
  const bk = state.book;
  const quick = bk.page == null ? [] : [1, 2, 5].filter((n) => bk.page + n <= bk.pages_total)
    .map((n) => h('button', { type: 'button', class: 'chip', onclick: () => logPage(bk.page + n) }, `+${n} ← ${bk.page + n}`));
  return h('div', { class: 'picker' },
    h('span', { class: 'muted' }, 'وصلت صفحة كام؟'),
    quick,
    numberEntry('صفحة', 'رقم الصفحة', bk.pages_total, logPage));
}

function busuuTotalPicker() {
  return h('div', { class: 'picker' },
    h('span', { class: 'muted' }, 'افتح الفصل في Busuu، هتلاقي «اكتمل الدرس 0/…»:'),
    [3, 4, 5, 6, 7, 8, 9, 10].map((n) => h('button', { type: 'button', class: 'chip', onclick: () => busuuTotal(n) }, String(n))),
    h('button', { type: 'button', onclick: busuuChangeChapter }, '✏️ أنا في فصل تاني'));
}

function busuuLessonsPicker(left) {
  return h('div', { class: 'picker' },
    [2, 3].filter((n) => n < left)
      .map((n) => h('button', { type: 'button', class: 'chip', onclick: () => busuuLessons(n) }, lessonsW(n))),
    h('button', { type: 'button', class: 'chip', onclick: () => busuuLessons(left) }, `🏁 خلصت الفصل (${lessonsW(left)})`),
    h('button', { type: 'button', onclick: busuuChangeChapter }, '✏️ أنا في فصل تاني'));
}

// ---------------------------------------------------------------- Quran: wird + hifz

const ayatW = (n) => plural(n, 'آية', 'آيتين', 'آيات', 'آية');

function quranCard() {
  const q = state.quran;
  const hz = state.hifz;
  if (!q || !hz) return null; // older bot version

  // wird: pages only
  const strip = h('div', { class: 'strip', role: 'img', 'aria-label': 'صفحات الورد في آخر 14 يوم' },
    q.daily.map((d) => {
      const max = Math.max(5, ...q.daily.map((x) => x.pages));
      return h('span', { title: `${fmtDateShort(d.day)}: ${pagesW(d.pages)}`, class: d.pages ? 'on' : '',
        style: { height: `${Math.max(3, Math.round((d.pages / max) * 36))}px` } });
    }));
  const wird = h('div', { class: 'half' },
    h('h3', {}, '📖 الورد'),
    h('div', { class: 'tiles' },
      tile('النهارده', q.today ? pagesW(q.today) : 'لسه'),
      tile('🔥 ورا بعض', q.streak ? days(q.streak) : '—', q.best_streak > 1 ? `أحسن: ${days(q.best_streak)}` : null),
      tile('آخر 7 أيام', pagesW(q.week)),
      tile('من الأول', pagesW(q.total))),
    strip,
    h('div', { class: 'picker flat' },
      h('span', { class: 'muted' }, 'قريت كام صفحة؟'),
      [1, 2, 3, 5, 10, 20].map((n) => h('button', { type: 'button', class: 'chip', onclick: () => logWird(n) }, String(n))),
      numberEntry('صفحة', 'عدد الصفحات', 604, logWird),
      q.recent.length > 0 && h('button', { type: 'button', onclick: undoWird }, '↩️ امسح آخر تسجيل')));

  // hifz: Juz' 'Amma
  const c = hz.current;
  const left = c ? c.ayat - c.done : 0;
  const hifz = h('div', { class: 'half' },
    h('h3', {}, '📗 حفظ جزء عمّ'),
    h('p', { class: 'muted' }, `حافظ ${hz.surahs_done} من ${hz.surahs_total} سورة · ${ayatW(hz.ayat_done)} من ${hz.ayat_total}`,
      hz.today_ayat ? ` · النهارده ${ayatW(hz.today_ayat)}` : ''),
    meter(hz.pct, true),
    c
      ? h('div', { class: 'current' },
        h('p', {}, '▶️ بتحفظ دلوقتي: ', h('b', {}, `سورة ${c.name}`), ` — ${c.done} من ${c.ayat} آية`),
        h('div', { class: 'actions' },
          [1, 3, 5].filter((n) => n < left).map((n) => h('button', { type: 'button', class: 'chip', onclick: () => hifzPost({ surah: c.surah, ayat: n }, `✅ ${ayatW(n)}`) }, `+${ayatW(n)}`)),
          h('button', { type: 'button', class: 'primary', onclick: () => hifzPost({ surah: c.surah, memorized: true }, `🎉 خلصت سورة ${c.name}`) }, '✅ خلصت السورة')))
      : h('p', {}, '🤲 ختمت حفظ جزء عمّ!'),
    h('div', { class: 'surahs' }, [...hz.surahs].sort((a, b) => b.surah - a.surah).map((s) => {
      const full = s.done === s.ayat;
      const cls = `chip${full ? ' done' : ''}${!full && s.done > 0 ? ' part' : ''}${c && c.surah === s.surah ? ' next' : ''}`;
      return h('button', {
        type: 'button', class: cls, 'aria-pressed': full,
        title: `سورة ${s.name}: ${s.done} من ${s.ayat} آية`,
        onclick: () => {
          if (full) {
            if (confirm(`تشيل علامة الحفظ من سورة ${s.name}؟`)) hifzPost({ surah: s.surah, memorized: false }, `اتشالت العلامة من ${s.name}`);
          } else if (confirm(`تعلّم إنك حفظت سورة ${s.name} كلها؟`)) {
            hifzPost({ surah: s.surah, memorized: true }, `✅ سورة ${s.name}`);
          }
        },
      }, full ? `✓ ${s.name}` : s.done > 0 ? `${s.name} ${s.done}/${s.ayat}` : s.name);
    })),
    h('div', { class: 'actions' },
      h('button', { type: 'button', onclick: hifzUpto }, '🧭 أنا حافظ لحد سورة…'),
      hz.ayat_done > 0 && h('button', { type: 'button', onclick: () => act('/api/hifz-undo', {}, '↩️ اتراجعت عن آخر خطوة') }, '↩️ تراجع')));

  return h('section', { class: 'card quran' }, h('h2', {}, 'القرآن'), h('div', { class: 'halves' }, wird, hifz));
}

function logWird(n) {
  if (!Number.isInteger(n) || n < 1 || n > 604) return toast('الرقم لازم يكون من 1 لـ 604.');
  act('/api/quran', { pages: n }, `✅ ${pagesW(n)} — تقبّل الله 🤲`);
}

function undoWird() {
  const last = state.quran.recent[0];
  if (last && confirm(`تمسح آخر تسجيل للورد (${pagesW(last.pages)})؟`)) act('/api/quran-undo', { id: last.id }, '🗑️ اتمسح');
}

const hifzPost = (body, msg) => act('/api/hifz', body, msg);

function hifzUpto() {
  const names = [...state.hifz.surahs].sort((a, b) => b.surah - a.surah).map((s) => s.name);
  const v = prompt(`حافظ من سورة الناس لحد أنهي سورة؟ اكتب اسمها (مثلاً: الضحى)\n${names.join('، ')}`);
  if (!v) return;
  const s = state.hifz.surahs.find((x) => x.name === v.trim().replace(/^سورة\s+/, ''));
  if (!s) return toast('مالقيتش السورة دي في جزء عمّ.');
  hifzPost({ upto: s.surah }, `🧭 اتسجّل إنك حافظ لحد سورة ${s.name}`);
}

// ---------------------------------------------------------------- chart

function chartCard() {
  return h('section', { class: 'card' },
    h('div', { class: 'chart-head' },
      h('h2', {}, 'دقايق المذاكرة — آخر 4 أسابيع'),
      h('button', { type: 'button', onclick: () => { tableOpen = !tableOpen; render(); } }, tableOpen ? 'إخفاء الجدول' : 'عرض كجدول')),
    h('div', { class: 'legend' },
      state.sources.map((src) => h('span', {}, h('i', { style: { background: `var(--s-${src.code})` } }), src.name))),
    h('div', { class: 'chart', id: 'chart' }),
    h('p', { class: 'muted small' }, '≈ وقت تقريبي: Busuu وAnki والكتاب بيتسجّلوا بالدروس والكلمات والصفحات، والوقت بيتحسب منهم.'),
    tableOpen && dataTable());
}

const UNIT_WORD = { busuu: lessonsW, anki: wordsW, book: pagesW };
/** "≈ 14 دقيقة · درسين" for one source on one day. */
function dayAmount(d, code) {
  const est = (d.estimated || []).includes(code);
  const u = d.units?.[code];
  return `${est ? '≈ ' : ''}${fmtMin(d.by_source[code] || 0)}${u && UNIT_WORD[code] ? ` · ${UNIT_WORD[code](u)}` : ''}`;
}

function niceMax(v) {
  for (const step of [30, 60, 90, 120, 180, 240, 300, 360, 480, 600]) if (v <= step) return step;
  return Math.ceil(v / 120) * 120;
}
function axisLabel(v) {
  if (v === 0) return '0';
  if (v < 60) return `${v} د`;
  return Number.isInteger(v / 60) ? `${v / 60} س` : `${(v / 60).toFixed(1)} س`;
}
function topRounded(x, y, w, hgt, r) {
  return `M${x},${y + hgt}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + hgt}Z`;
}
const rect = (x, y, w, hgt) => `M${x},${y}H${x + w}V${y + hgt}H${x}Z`;

function drawChart() {
  const box = document.getElementById('chart');
  if (!box) return;
  const W = Math.max(300, box.clientWidth);
  const H = 220;
  const m = { t: 12, r: 6, b: 26, l: 44 };
  const list = state.daily;
  const n = list.length;
  const totals = list.map(dayTotal);
  const max = niceMax(Math.max(30, ...totals));
  const iw = W - m.l - m.r;
  const ih = H - m.t - m.b;
  const band = iw / n;
  const bw = Math.min(24, band * 0.62);
  const y = (v) => m.t + ih - (v / max) * ih;
  const order = state.sources.map((x) => x.code);

  const root = s('svg', { viewBox: `0 0 ${W} ${H}`, width: W, height: H, role: 'img',
    'aria-label': `دقايق المذاكرة في آخر ${n} يوم. التفاصيل في الجدول.` });

  for (const v of [0, max / 2, max]) {
    const yy = Math.round(y(v)) + 0.5;
    root.append(s('line', { x1: m.l, x2: W - m.r, y1: yy, y2: yy, class: v === 0 ? 'baseline' : 'gridline' }));
    const t = s('text', { x: m.l - 8, y: yy + 4, 'text-anchor': 'end', class: 'tick' });
    t.textContent = axisLabel(v);
    root.append(t);
  }

  list.forEach((d, i) => {
    const x = m.l + band * i + (band - bw) / 2;
    const segs = order.filter((code) => (d.by_source[code] || 0) > 0);
    let acc = 0;
    segs.forEach((code, j) => {
      const v = d.by_source[code];
      const yBottom = y(acc);
      const yTop = y(acc + v);
      acc += v;
      const gap = j > 0 ? 2 : 0; // 2px surface gap between stacked segments
      const hgt = yBottom - yTop - gap;
      if (hgt < 0.5) return;
      const isTop = j === segs.length - 1;
      const p = s('path', { d: isTop ? topRounded(x, yTop, bw, hgt, Math.min(4, hgt, bw / 2)) : rect(x, yTop, bw, hgt) });
      p.style.fill = `var(--s-${code})`;
      root.append(p);
    });

    if ((n - 1 - i) % 7 === 0) {
      const t = s('text', { x: m.l + band * i + band / 2, y: H - 6, 'text-anchor': 'middle', class: i === n - 1 ? 'tick today-tick' : 'tick' });
      t.textContent = i === n - 1 ? 'النهارده' : tickFmt(d.day);
      root.append(t);
    }

    const hit = s('rect', { x: m.l + band * i, y: m.t, width: band, height: ih, class: 'hit', tabindex: 0,
      'aria-label': `${fmtDateLong(d.day)}: ${fmtMin(totals[i])}` });
    const show = () => showTip(hit, d, totals[i]);
    hit.addEventListener('pointerenter', show);
    hit.addEventListener('pointerdown', show);
    hit.addEventListener('focus', show);
    hit.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse') hideTip(); });
    hit.addEventListener('blur', hideTip);
    root.append(hit);
  });

  box.replaceChildren(root);
}

let tipAnchor = null;
function showTip(anchor, d, total) {
  const tip = $('#tip');
  if (tipAnchor && tipAnchor !== anchor) tipAnchor.classList.remove('active');
  tipAnchor = anchor;
  anchor.classList.add('active');
  const rows = state.sources
    .filter((src) => (d.by_source[src.code] || 0) > 0)
    .map((src) => h('div', { class: 'row' },
      h('span', {}, h('i', { class: 'dot', style: { background: `var(--s-${src.code})` } }), src.name),
      h('span', {}, dayAmount(d, src.code))));
  const parts = [h('b', {}, fmtDateLong(d.day))];
  if (rows.length === 0) parts.push(h('div', { class: 'muted' }, 'مفيش مذاكرة'));
  parts.push(...rows);
  const anyEst = (d.estimated || []).length > 0;
  if (rows.length > 1) {
    parts.push(h('div', { class: 'row' }, h('span', {}, 'المجموع'), h('span', {}, `${anyEst ? '≈ ' : ''}${fmtMin(total)}`)));
  }
  tip.replaceChildren(...parts);
  tip.hidden = false;
  const r = anchor.getBoundingClientRect();
  const tw = tip.offsetWidth;
  const th = tip.offsetHeight;
  const left = Math.min(Math.max(8, r.left + r.width / 2 - tw / 2), window.innerWidth - tw - 8);
  const top = r.top - th - 8 > 8 ? r.top - th - 8 : r.bottom + 8;
  tip.style.left = `${left}px`;
  tip.style.top = `${top}px`;
}
function hideTip() {
  const tip = $('#tip');
  if (tip) tip.hidden = true;
  if (tipAnchor) tipAnchor.classList.remove('active');
  tipAnchor = null;
}

function dataTable() {
  const used = state.sources.filter((src) => state.daily.some((d) => (d.by_source[src.code] || 0) > 0));
  const rows = [...state.daily].reverse().filter((d) => dayTotal(d) > 0);
  if (rows.length === 0) return h('p', { class: 'muted' }, 'مفيش مذاكرة متسجّلة في آخر 4 أسابيع.');
  return h('table', { class: 'data' },
    h('thead', {}, h('tr', {}, h('th', {}, 'اليوم'), used.map((src) => h('th', {}, src.name)), h('th', {}, 'المجموع'))),
    h('tbody', {}, rows.map((d) => h('tr', {},
      h('td', {}, fmtDateShort(d.day)),
      used.map((src) => h('td', {}, d.by_source[src.code] ? dayAmount(d, src.code) : '—')),
      h('td', {}, fmtMin(dayTotal(d)))))));
}

// ---------------------------------------------------------------- course, badges, recent

function courseCard() {
  const pl = currentPlaylist();
  if (!pl) return null;
  const cur = currentVideo();
  const vids = state.videos.filter((v) => v.playlist === pl.code);
  const groups = [];
  for (const v of vids) {
    const key = v.lektion ?? `w${v.pos}`;
    let g = groups.find((x) => x.key === key);
    if (!g) groups.push(g = { key, name: v.lektion ? `Lektion ${v.lektion}` : 'Wortschatz', items: [] });
    g.items.push(v);
  }
  return h('section', { class: 'card span-8' },
    h('div', { class: 'chart-head' },
      h('h2', {}, h('bdi', {}, pl.title), ` — ${pl.done} من ${pl.total}`),
      h('a', { href: `https://www.youtube.com/playlist?list=${encodeURIComponent(pl.list_id)}`, target: '_blank', rel: 'noopener noreferrer' }, 'الـ playlist ↗')),
    h('p', { class: 'muted' }, 'الأرقام هي أجزاء كل درس (Teil). دوس على أي جزء عشان تعلّم إنه خلص أو تشيل العلامة.'),
    groups.map((g) => h('div', { class: 'lektion' },
      h('span', { class: 'lname' }, g.name),
      g.items.map((v) => {
        const isNext = cur && cur.playlist.code === v.playlist && cur.pos === v.pos;
        const teil = (/Teil\s+(\d+)/.exec(v.label) || [])[1] ?? '1';
        return h('button', {
          type: 'button',
          class: `chip${v.done ? ' done' : ''}${isNext ? ' next' : ''}`,
          'aria-pressed': v.done,
          'aria-label': `${v.label}${v.done ? ' (خلص)' : isNext ? ' (الجاي)' : ''}`,
          title: `${v.label} — ${fmtMin(v.minutes)}`,
          onclick: () => {
            if (v.done) {
              if (confirm(`تشيل علامة "خلصت" من ${v.label}؟ دقايقه هتتشال من الإحصائيات.`)) setVideo(v, false);
            } else {
              setVideo(v, true);
            }
          },
        }, v.done ? `✓ ${teil}` : isNext ? `▶ ${teil}` : teil);
      }))));
}

function badgesCard() {
  return h('section', { class: 'card span-4' },
    h('h2', {}, `الأوسمة (${state.badges_earned} من ${state.badges_total})`),
    h('div', { class: 'badges' }, state.badges.map((b) => h('div', { class: b.earned_at ? 'badge' : 'badge locked' },
      h('span', { class: 'e', 'aria-hidden': 'true' }, b.emoji),
      b.title,
      h('small', {}, b.earned_at ? fmtDateShort(String(b.earned_at).slice(0, 10)) : 'لسه')))));
}

function recentCard() {
  return h('section', { class: 'card' },
    h('h2', {}, 'آخر التسجيلات'),
    state.recent.length === 0
      ? h('p', { class: 'muted' }, 'لسه مفيش تسجيلات. ابدأ من "مهام النهارده" أو من البوت.')
      : h('ul', { class: 'recent' }, state.recent.map((r) => {
        const src = sourceOf(r.source);
        const bits = [fmtDateShort(r.day), h('bdi', {}, amountText(r))];
        if (r.estimated) bits.push(`≈ ${fmtMin(r.minutes)}`);
        if (r.note && (!r.unit || r.unit === 'lesson')) bits.push(h('bdi', {}, r.note));
        if (r.origin === 'dashboard') bits.push('من الداشبورد');
        if (r.origin === 'anki') bits.push('من الكمبيوتر');
        return h('li', {},
          h('span', { class: 'dot', style: { background: `var(--s-${r.source})` } }),
          h('div', { class: 'what' },
            src ? [`${src.emoji} `, h('bdi', {}, src.name)] : h('bdi', {}, r.source),
            h('small', {}, joinNodes(bits, ' · '))),
          h('button', {
            type: 'button',
            'aria-label': 'امسح التسجيل ده',
            onclick: () => { if (confirm('تمسح التسجيل ده؟')) act('/api/undo', { id: r.id }, '🗑️ اتمسح'); },
          }, '🗑'));
      })));
}

// ---------------------------------------------------------------- events

$('#refresh').addEventListener('click', load);
// A new link from the bot opened in the same tab (e.g. after /newlink).
window.addEventListener('hashchange', () => {
  const next = loadConfig();
  if (next) {
    cfg = next;
    state = null;
    render();
    load();
  }
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && Date.now() - loadedAt > 60_000) load();
});
document.addEventListener('pointerdown', (e) => {
  if (!(e.target instanceof Element) || !e.target.closest('.hit')) hideTip();
});
let resizeTimer;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => { if (state) drawChart(); }, 150);
});

render();
load();
