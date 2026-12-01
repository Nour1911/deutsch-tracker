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
      heroCard(), tilesCard(), tasksCard(), chartCard(), courseCard(), badgesCard(), recentCard()),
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
    pl && h('p', { class: 'muted' },
      h('bdi', {}, pl.title), `: ${pl.done} من ${pl.total} فيديو`,
      pl.total > pl.done ? ` · فاضل ${pl.total - pl.done} (حوالي ${fmtMin(pl.remaining_minutes)})` : ' · خلص 🎉'),
    pl && meter(pl.pct, true));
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
      tile('🔥 السلسلة', state.streak > 0 ? days(state.streak) : 'لسه هتبدأ', `أحسن سلسلة: ${days(state.best_streak)}`),
      tile('📅 النهارده', fmtMin(state.today_minutes)),
      tile('⏱️ آخر 7 أيام', fmtMin(state.week_minutes), delta, diff > 0),
      tile('🏅 الأوسمة', `${state.badges_earned} من ${state.badges_total}`)));
}

function tasksCard() {
  const todayBy = state.daily.at(-1)?.by_source ?? {};
  const cur = currentVideo();
  const ordered = [...state.sources].sort((a, b) => (b.daily_task - a.daily_task) || 0);
  const rows = ordered.map((src) => {
    const mins = todayBy[src.code] || 0;
    const done = mins > 0;
    const notes = [];
    if (done) notes.push(`النهارده: ${fmtMin(mins)}`);
    if (src.code === 'course' && cur) notes.push(h('span', {}, 'الجاي: ', h('bdi', {}, cur.label), ` — ${fmtMin(cur.minutes)}`));
    if (!done && src.optional) notes.push('اختياري');
    if (!done && !src.daily_task) notes.push('لما تذاكر منه');

    const actions = [];
    if (src.code === 'course' && cur) {
      actions.push(
        h('a', { class: 'btn', href: videoUrl(cur, cur.playlist.list_id), target: '_blank', rel: 'noopener noreferrer' }, '▶️ افتح'),
        h('button', { type: 'button', class: 'primary', onclick: () => setVideo({ ...cur, playlist: cur.playlist.code }, true) }, '✅ خلصته'));
    }
    actions.push(h('button', {
      type: 'button',
      'aria-expanded': openPicker === src.code,
      onclick: () => { openPicker = openPicker === src.code ? null : src.code; render(); },
    }, src.code === 'course' ? '+ دقايق' : '+ سجّل'));

    const row = [
      h('span', { class: 'mark', 'aria-label': done ? 'اتعمل' : 'لسه' }, done ? '✅' : '▫️'),
      h('div', { class: 'name' },
        h('span', { class: 'dot', style: { background: `var(--s-${src.code})` } }), ' ',
        `${src.emoji} `, h('bdi', {}, src.name),
        notes.map((n) => h('small', {}, n))),
      h('div', { class: 'actions' }, actions),
    ];
    if (openPicker === src.code) row.push(minutesPicker(src.code));
    return h('div', { class: 'task' }, row);
  });
  return h('section', { class: 'card' }, h('h2', {}, 'مهام النهارده'), rows);
}

function minutesPicker(code) {
  const input = h('input', { type: 'number', min: 1, max: 600, inputmode: 'numeric', placeholder: 'رقم', 'aria-label': 'عدد الدقايق' });
  return h('div', { class: 'picker' },
    MINUTES.map((n) => h('button', { type: 'button', class: 'chip', onclick: () => logMinutes(code, n) }, `${n} د`)),
    input,
    h('button', { type: 'button', class: 'primary', onclick: () => logMinutes(code, Number(input.value)) }, 'سجّل'));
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
    tableOpen && dataTable());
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
      h('span', {}, fmtMin(d.by_source[src.code]))));
  const parts = [h('b', {}, fmtDateLong(d.day))];
  if (rows.length === 0) parts.push(h('div', { class: 'muted' }, 'مفيش مذاكرة'));
  parts.push(...rows);
  if (rows.length > 1) parts.push(h('div', { class: 'row' }, h('span', {}, 'المجموع'), h('span', {}, fmtMin(total))));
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
      used.map((src) => h('td', {}, d.by_source[src.code] ? fmtMin(d.by_source[src.code]) : '—')),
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
        const bits = [fmtDateShort(r.day), fmtMin(r.minutes)];
        if (r.note) bits.push(h('bdi', {}, r.note));
        if (r.origin === 'dashboard') bits.push('من الداشبورد');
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
