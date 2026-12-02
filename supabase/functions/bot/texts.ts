// All bot wording (Egyptian Arabic) and keyboards. Messages use Telegram HTML mode.

import { cairoNow } from './util.ts';

export type Source = { code: string; name: string; emoji: string; daily_task: boolean; optional: boolean };
export type NextVideo = { pos: number; youtube_id: string; label: string; lektion: number | null; minutes: number };
export type Playlist = {
  code: string; title: string; list_id: string; done: number; total: number; pct: number;
  remaining_minutes: number; next: NextVideo | null;
};
export type Busuu = {
  chapter: number; chapters_total: number; lessons_done: number; lessons_total: number | null;
  finished: boolean; pct: number;
};
export type Book = { page: number | null; pages_total: number; pct: number };
export type Anki = {
  cards_today: number; cards_week: number; cards_total: number;
  // filled once the PC sync (AnkiConnect) has run
  words?: number | null; due?: number | null; synced_at?: string | null;
  decks?: { name: string; total: number; due: number }[] | null;
};

/** Did the PC send Anki data today (Cairo date)? null = the PC sync was never set up. */
export function ankiSyncedToday(s: Stats): boolean | null {
  if (!s.anki.synced_at) return null;
  return cairoNow(new Date(s.anki.synced_at)).date === s.today;
}
export type Stats = {
  today: string; streak: number; best_streak: number; total_minutes: number; total_days: number;
  today_minutes: number; week_minutes: number; week_days: number; prev_week_minutes: number;
  today_sources: string[]; minutes_by_source: Record<string, number>; a1_pct: number;
  badges_earned: number; badges_total: number; sources: Source[]; playlists: Playlist[];
  busuu: Busuu; book: Book; anki: Anki;
  today_units: Record<string, number>; week_units: Record<string, number>;
};
export type Badge = { code: string; emoji: string; title: string };
export type Quran = {
  today: number; week: number; week_days: number; total: number; days: number; streak: number; best_streak: number;
};
export type Surah = { surah: number; name: string; ayat: number; done: number };
export type Hifz = {
  surahs_total: number; surahs_done: number; ayat_total: number; ayat_done: number; pct: number;
  today_ayat: number; week_ayat: number; current: Surah | null; surahs: Surah[];
};
/** The next video to watch, with its playlist. */
export type Current = NextVideo & { playlist: Playlist };

export const BTN = {
  log: '📝 سجّل مذاكرة',
  next: '▶️ الدرس الجاي',
  progress: '📊 تقدّمي',
  dashboard: '🌐 الداشبورد',
  sync: '🔄 زامن Anki',
  quran: '📖 الورد',
  hifz: '📗 الحفظ',
};

export const MAIN_KB = {
  keyboard: [
    [{ text: BTN.log }, { text: BTN.next }],
    [{ text: BTN.progress }, { text: BTN.dashboard }],
    [{ text: BTN.quran }, { text: BTN.hifz }, { text: BTN.sync }],
  ],
  resize_keyboard: true,
  is_persistent: true,
};

export const COMMANDS = [
  { command: 'log', description: 'سجّل مذاكرة' },
  { command: 'next', description: 'الدرس الجاي في الكورس' },
  { command: 'progress', description: 'تقدّمي' },
  { command: 'busuu', description: 'Busuu: الفصل والدروس' },
  { command: 'anki', description: 'Anki: راجعت كام كلمة' },
  { command: 'sync', description: 'زامن Anki من الكمبيوتر' },
  { command: 'quran', description: 'ورد القرآن: قريت كام صفحة' },
  { command: 'hifz', description: 'حفظ جزء عمّ' },
  { command: 'book', description: 'كتاب Menschen: وصلت صفحة كام' },
  { command: 'dashboard', description: 'لينك الداشبورد' },
  { command: 'undo', description: 'امسح آخر تسجيل' },
  { command: 'newlink', description: 'لينك داشبورد جديد (القديم يبطل)' },
  { command: 'help', description: 'المساعدة' },
];

export const MINUTE_CHOICES = [10, 15, 20, 30, 45, 60];
export const ANKI_CHOICES = [10, 20, 30, 50, 80, 100];
/** Sources logged in minutes. Busuu = lessons, Anki = cards, book = pages. */
export const MINUTE_SOURCES = ['course', 'stories'];

// ---------------------------------------------------------------- helpers

export const esc = (s: unknown) =>
  String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Escaped + wrapped in Unicode isolates, so Latin names ("Busuu", "Lektion 7 · Teil 1")
 *  don't scramble the order of the Arabic text and numbers around them. */
export const iso = (s: unknown) => `⁨${esc(s)}⁩`;

export function bar(pct: number, width = 10): string {
  const p = Math.max(0, Math.min(100, Number(pct) || 0));
  const full = Math.round((p / 100) * width);
  return '█'.repeat(full) + '░'.repeat(width - full);
}

function plural(n: number, one: string, two: string, few: string, many: string): string {
  if (n === 1) return one;
  if (n === 2) return two;
  if (n >= 3 && n <= 10) return `${n} ${few}`;
  return `${n} ${many}`;
}

export const days = (n: number) => plural(n, 'يوم', 'يومين', 'أيام', 'يوم');
export const lessons = (n: number) => plural(n, 'درس', 'درسين', 'دروس', 'درس');
export const words = (n: number) => plural(n, 'كلمة', 'كلمتين', 'كلمات', 'كلمة');
export const pages = (n: number) => plural(n, 'صفحة', 'صفحتين', 'صفحات', 'صفحة');
export const ayat = (n: number) => plural(n, 'آية', 'آيتين', 'آيات', 'آية');

export function fmtMin(total: number): string {
  const m = Math.max(0, Math.round(total));
  if (m === 0) return '0 دقيقة';
  if (m < 60) return plural(m, 'دقيقة', 'دقيقتين', 'دقايق', 'دقيقة');
  const h = Math.floor(m / 60);
  const r = m % 60;
  return r ? `${h} س ${r} د` : plural(h, 'ساعة', 'ساعتين', 'ساعات', 'ساعة');
}

const CHEERS = ['Sehr gut! 👏', 'Super! 🌟', 'Weiter so! 🚀', 'Prima! 💪', 'Toll gemacht! 🎉', 'Klasse! ⭐'];
/** Deterministic pick, so the same state gives the same message. */
export const cheer = (seed: number) => CHEERS[Math.abs(Math.round(seed)) % CHEERS.length];

export function videoUrl(v: Current): string {
  return `https://www.youtube.com/watch?v=${encodeURIComponent(v.youtube_id)}` +
    `&list=${encodeURIComponent(v.playlist.list_id)}&index=${v.pos}`;
}

export function currentVideo(s: Stats): Current | null {
  for (const p of s.playlists) if (p.next) return { ...p.next, playlist: p };
  return null;
}

/** The playlist the user is working on now (or the last one when all are finished). */
export function currentPlaylist(s: Stats): Playlist | null {
  return s.playlists.find((p) => p.next) ?? s.playlists[s.playlists.length - 1] ?? null;
}

function streakLine(n: number): string {
  return n > 0 ? days(n) : 'لسه هتبدأ';
}

function trendIcon(now: number, before: number): string {
  if (now > before) return '⬆️';
  if (now < before) return '⬇️';
  return '➖';
}

export function badgesLines(badges: Badge[] | null | undefined): string {
  if (!badges || badges.length === 0) return '';
  return '\n\n' + badges.map((b) => `🏅 وسام جديد: ${esc(b.emoji)} <b>${esc(b.title)}</b>`).join('\n');
}

function taskLines(s: Stats, cur: Current | null): string {
  const done = new Set(s.today_sources);
  return s.sources
    .filter((src) => src.daily_task)
    .map((src) => {
      const mark = done.has(src.code) ? '✅' : '▫️';
      if (src.code === 'course' && cur) {
        return `${mark} ${src.emoji} ${iso(cur.label)} (${fmtMin(cur.minutes)})`;
      }
      if (src.code === 'busuu' && !s.busuu.finished) {
        const b = s.busuu;
        const part = b.lessons_total ? ` (${b.lessons_done}/${b.lessons_total})` : '';
        return `${mark} ${src.emoji} ${iso(src.name)} — الفصل ${b.chapter}${part}`;
      }
      if (src.code === 'anki') {
        const bits = [];
        if (s.anki.cards_today > 0) bits.push(`راجعت ${words(s.anki.cards_today)}`);
        if (s.anki.due) bits.push(`مستني ${words(s.anki.due)}`);
        return `${mark} ${src.emoji} ${iso(src.name)}${bits.length ? ` — ${bits.join(' · ')}` : ''}`;
      }
      return `${mark} ${src.emoji} ${iso(src.name)}${src.optional ? ' (لو فاضي)' : ''}`;
    })
    .join('\n');
}

// ---------------------------------------------------------------- messages

export function welcome(times: { morning: string; evening: string }): string {
  return [
    '<b>أهلاً بيك في رحلة الألماني 🇩🇪</b>',
    '',
    'أنا هنا عشان:',
    `• أفكّرك كل يوم الساعة ${esc(times.morning)} الصبح و${esc(times.evening)} بالليل`,
    '• أسجّل مذاكرتك: فيديوهات الكورس، دروس Busuu، كلمات Anki، صفحات كتاب Menschen، والقصص',
    '• أوريك تقدّمك وسلسلة أيامك 🔥',
    '',
    'استخدم الزراير اللي تحت 👇',
  ].join('\n');
}

export function setupChatId(chatId: string): string {
  return [
    '👋 أهلاً!',
    `الـ Chat ID بتاعك: <code>${esc(chatId)}</code>`,
    '',
    'حطه في Supabase كـ secret اسمه <code>OWNER_CHAT_ID</code>، وبعدها ابعت /start تاني.',
  ].join('\n');
}

export function pickSource(s: Stats): string {
  return `📝 <b>ذاكرت إيه؟</b>\nالنهارده لحد دلوقتي: ${fmtMin(s.today_minutes)}`;
}

export function sourcePicker(sources: Source[]) {
  const buttons = sources.map((src) => ({ text: `${src.emoji} ${src.name}`, callback_data: `src:${src.code}` }));
  const rows = [];
  for (let i = 0; i < buttons.length; i += 2) rows.push(buttons.slice(i, i + 2));
  return { inline_keyboard: rows };
}

export function pickMinutes(src: Source, cur: Current | null): string {
  let text = `${src.emoji} <b>${iso(src.name)}</b>\nكام دقيقة؟`;
  if (src.code === 'course' && cur) {
    text += `\n\nلو خلصت <b>${iso(cur.label)}</b> دوس ✅، والدقايق هتتحسب لوحدها.`;
  }
  return text;
}

export function minutesPicker(code: string, cur: Current | null) {
  const rows: { text: string; callback_data: string }[][] = [];
  if (code === 'course' && cur) {
    rows.push([{ text: `✅ خلصت ${cur.label}`, callback_data: `vid:${cur.playlist.code}:${cur.pos}` }]);
  }
  const mins = MINUTE_CHOICES.map((n) => ({ text: `${n} د`, callback_data: `min:${code}:${n}` }));
  rows.push(mins.slice(0, 3), mins.slice(3));
  rows.push([
    { text: '✏️ رقم تاني', callback_data: `minx:${code}` },
    { text: '↩️ رجوع', callback_data: 'back' },
  ]);
  return { inline_keyboard: rows };
}

export function typeMinutes(src: Source): string {
  return `${src.emoji} <b>${iso(src.name)}</b>\n✏️ اكتب عدد الدقايق (من 1 لـ 600)`;
}

export function logged(src: Source, minutes: number, s: Stats, badges: Badge[]): string {
  return [
    `✅ اتسجّل: ${src.emoji} ${iso(src.name)} — ${fmtMin(minutes)}`,
    '',
    `📅 النهارده: ${fmtMin(s.today_minutes)}`,
    `🔥 السلسلة: ${streakLine(s.streak)}`,
    cheer(s.total_minutes),
  ].join('\n') + badgesLines(badges);
}

export function nextCard(cur: Current): string {
  return [
    '▶️ <b>الدرس الجاي</b>',
    `<b>${iso(cur.label)}</b> — ${fmtMin(cur.minutes)}`,
    `📺 ${iso(cur.playlist.title)}: فيديو ${cur.pos} من ${cur.playlist.total}`,
  ].join('\n');
}

export function nextKb(cur: Current) {
  return {
    inline_keyboard: [
      [{ text: '▶️ افتحه على يوتيوب', url: videoUrl(cur) }],
      [{ text: '✅ خلصته', callback_data: `vid:${cur.playlist.code}:${cur.pos}` }],
    ],
  };
}

export function courseFinished(): string {
  return '🎉 خلصت كل فيديوهات الكورس! <b>Glückwunsch!</b>';
}

export function videoDone(label: string, s: Stats, badges: Badge[]): string {
  const pl = currentPlaylist(s);
  const cur = currentVideo(s);
  const lines = [`✅ خلصت <b>${iso(label)}</b> — ${cheer(s.total_minutes)}`, ''];
  if (pl) lines.push(`📺 ${iso(pl.title)}: ${bar(pl.pct)} ${pl.done}/${pl.total}`);
  lines.push(`🇩🇪 A1: ${bar(s.a1_pct)} ${s.a1_pct}%`);
  if (cur) lines.push('', `الجاي: <b>${iso(cur.label)}</b> (${fmtMin(cur.minutes)})`);
  else lines.push('', courseFinished());
  return lines.join('\n') + badgesLines(badges);
}

export function videoAlready(label: string): string {
  return `👌 <b>${iso(label)}</b> متسجّل إنه خلص قبل كده.`;
}

export function progress(s: Stats, q?: Quran, h?: Hifz): string {
  const extra = [q && quranSummaryLine(q), h && hifzSummaryLine(h)].filter(Boolean);
  return extra.length ? `${germanProgress(s)}\n\n${extra.join('\n')}` : germanProgress(s);
}

function germanProgress(s: Stats): string {
  const pl = currentPlaylist(s);
  const lines = ['📊 <b>تقدّمك في الألماني</b>', '', `🇩🇪 مستوى A1: ${bar(s.a1_pct)} ${s.a1_pct}%`];
  if (pl) {
    lines.push(`📺 ${iso(pl.title)}: ${bar(pl.pct)} ${pl.done}/${pl.total}`);
    const left = pl.total - pl.done;
    if (left > 0) lines.push(`     فاضل ${left} فيديو (حوالي ${fmtMin(pl.remaining_minutes)})`);
  }
  lines.push('', ...trackLines(s));
  lines.push(
    '',
    `🔥 السلسلة: ${streakLine(s.streak)} (أحسن سلسلة: ${streakLine(s.best_streak)})`,
    `📅 النهارده: ${fmtMin(s.today_minutes)}`,
    `⏱️ آخر 7 أيام: ${fmtMin(s.week_minutes)} ${trendIcon(s.week_minutes, s.prev_week_minutes)}`,
    `     (الـ 7 أيام اللي قبلهم: ${fmtMin(s.prev_week_minutes)})`,
    `⌛ من أول ما بدأنا نسجّل: ${fmtMin(s.total_minutes)} في ${days(s.total_days)}`,
    `🏅 الأوسمة: ${s.badges_earned} من ${s.badges_total}`,
  );
  return lines.join('\n');
}

export function morning(s: Stats): string {
  const cur = currentVideo(s);
  const streak = s.streak > 0
    ? `🔥 سلسلتك ${days(s.streak)} — كمّلها النهارده 💪`
    : '💪 يلا نبدأ سلسلة جديدة النهارده';
  return ['☀️ <b>Guten Morgen!</b>', 'مهام النهارده:', taskLines(s, cur), '', streak].join('\n');
}

export function evening(s: Stats): string {
  const cur = currentVideo(s);
  const pcLine = ankiSyncedToday(s) === false
    ? ['', '💻 Anki ماتزامنش النهارده من الكمبيوتر (يمكن كان مقفول). أول ما تفتح الجهاز هيزامن لوحده.']
    : [];
  if (s.today_minutes === 0) {
    return [
      '🌙 <b>Guten Abend!</b>',
      'لسه مفيش مذاكرة متسجّلة النهارده.',
      s.streak > 0
        ? `🔥 سلسلتك ${days(s.streak)} — 10 دقايق بس تحافظ عليها!`
        : '10 دقايق بس النهارده تفرق 💪',
      ...pcLine,
    ].join('\n');
  }
  return [
    '🌙 <b>Guten Abend!</b>',
    `النهارده ذاكرت ${fmtMin(s.today_minutes)} 👏`,
    taskLines(s, cur),
    '',
    `🔥 السلسلة: ${streakLine(s.streak)}`,
    ...pcLine,
  ].join('\n');
}

// ---------------------------------------------------------------- Anki sync from the PC

export function syncRequested(pcOnline: boolean): string {
  return pcOnline
    ? '🔄 بعت للكمبيوتر يزامن Anki… النتيجة هتوصلك هنا خلال دقيقة.'
    : '🔄 بعت للكمبيوتر يزامن Anki.\n💻 الكمبيوتر شكله مقفول دلوقتي، فهيزامن أول ما تفتحه ويبعتلك النتيجة.';
}

// ---------------------------------------------------------------- Quran (wird)

export const QURAN_CHOICES = [1, 2, 3, 5, 10, 20];

export function quranPanel(q: Quran): string {
  return [
    '📖 <b>ورد القرآن</b>',
    q.today > 0 ? `النهارده: ${pages(q.today)} ✅` : 'لسه ماسجّلتش ورد النهارده',
    q.streak > 0 ? `🔥 الورد ${days(q.streak)} ورا بعض` : '🔥 ابدأ سلسلة الورد النهارده',
    `آخر 7 أيام: ${pages(q.week)}`,
    '',
    'قريت كام صفحة؟',
  ].join('\n');
}

export function quranKb(q: Quran) {
  const nums = QURAN_CHOICES.map((n) => ({ text: String(n), callback_data: `q:${n}` }));
  const rows: { text: string; callback_data: string }[][] = [nums.slice(0, 3), nums.slice(3), [{ text: '✏️ رقم تاني', callback_data: 'qx' }]];
  if (q.total > 0) rows.push([{ text: '↩️ امسح آخر تسجيل', callback_data: 'qundo' }]);
  return { inline_keyboard: rows };
}

export const typeQuranPages = () => '📖 اكتب عدد الصفحات اللي قريتها (من 1 لـ 604)';

export function quranLogged(n: number, q: Quran, badges: Badge[]): string {
  return [
    `✅ اتسجّل: 📖 ${pages(n)}`,
    '',
    `النهارده: ${pages(q.today)} · 🔥 ${days(q.streak)} ورا بعض`,
    `آخر 7 أيام: ${pages(q.week)}`,
    '',
    'تقبّل الله 🤲',
  ].join('\n') + badgesLines(badges);
}

export function quranUndone(d: { pages: number; day: string } | null): string {
  return d ? `🗑️ اتمسح من الورد: ${pages(d.pages)} (${esc(d.day)})` : 'مفيش ورد متسجّل أمسحه.';
}

export function quranAsk(q: Quran): string {
  const lines = ['📖 <b>ورد القرآن</b>', 'قريت كام صفحة النهارده؟'];
  if (q.streak > 0) lines.push(`🔥 سلسلة الورد ${days(q.streak)} — متقطعهاش`);
  return lines.join('\n');
}

export const quranSummaryLine = (q: Quran) =>
  `📖 الورد: النهارده ${pages(q.today)} · 🔥 ${days(q.streak)} · آخر 7 أيام ${pages(q.week)}`;

// ---------------------------------------------------------------- Hifz (Juz' 'Amma)

const surahName = (s: { name: string }) => `سورة ${esc(s.name)}`;

export function hifzProgress(h: Hifz): string {
  return `حافظ ${h.surahs_done} من ${h.surahs_total} سورة · ${ayat(h.ayat_done)} من ${h.ayat_total}\n${bar(h.pct)} ${h.pct}%`;
}

export function hifzPanel(h: Hifz): string {
  const lines = ['📗 <b>حفظ جزء عمّ</b>', hifzProgress(h)];
  if (h.today_ayat) lines.push(`النهارده: ${ayat(h.today_ayat)} ✅`);
  const c = h.current;
  lines.push('', c ? `▶️ بتحفظ دلوقتي: <b>${surahName(c)}</b> — ${c.done} من ${c.ayat} آية` : '🤲 ختمت حفظ جزء عمّ!');
  if (h.ayat_done === 0) lines.push('', '🧭 لو حافظ سور قبل كده، دوس «أنا حافظ لحد سورة…» مرة واحدة.');
  return lines.join('\n');
}

export function hifzKb(h: Hifz) {
  const rows: { text: string; callback_data: string }[][] = [];
  const c = h.current;
  if (c) {
    const left = c.ayat - c.done;
    const steps = [1, 2, 3, 5].filter((n) => n < left)
      .map((n) => ({ text: `+${ayat(n)}`, callback_data: `h:a:${c.surah}:${n}` }));
    if (steps.length) rows.push(steps);
    rows.push([{ text: `✅ خلصت ${surahName(c)}`, callback_data: `h:f:${c.surah}` }]);
  }
  rows.push([{ text: '📋 سورة تانية', callback_data: 'h:pick' }, { text: '🧭 أنا حافظ لحد سورة…', callback_data: 'h:upto' }]);
  if (h.ayat_done > 0) rows.push([{ text: '↩️ تراجع عن آخر خطوة', callback_data: 'h:undo' }]);
  return { inline_keyboard: rows };
}

/** Surah buttons, An-Nas first. kind "s" = pick the surah to memorize, "u" = "I know up to here". */
export function surahPicker(h: Hifz, kind: 's' | 'u') {
  const list = [...h.surahs].sort((a, b) => b.surah - a.surah).filter((s) => kind === 'u' || s.done < s.ayat);
  const buttons = list.map((s) => ({ text: s.name, callback_data: `h:${kind}:${s.surah}` }));
  const rows: { text: string; callback_data: string }[][] = [];
  for (let i = 0; i < buttons.length; i += 3) rows.push(buttons.slice(i, i + 3));
  rows.push([{ text: '↩️ رجوع', callback_data: 'h:open' }]);
  return { inline_keyboard: rows };
}

export const pickSurahText = () => '📋 هتحفظ أنهي سورة؟';
export const uptoText = () => '🧭 حافظ من سورة الناس لحد أنهي سورة؟\n(السور دي هتتعلّم إنها محفوظة، ومش هتتحسب في حفظ النهارده)';

export function hifzLogged(r: { added: number; name: string; finished: boolean }, h: Hifz, badges: Badge[]): string {
  const lines = [];
  if (r.added > 0) lines.push(`✅ اتسجّل: 📗 ${ayat(r.added)} من ${surahName(r)}`);
  if (r.finished) lines.push(`🎉 خلصت حفظ ${surahName(r)}! بارك الله فيك`);
  lines.push('', hifzProgress(h));
  if (h.current) lines.push(`▶️ الجاي: ${surahName(h.current)} — ${h.current.done} من ${h.current.ayat} آية`);
  return lines.join('\n') + badgesLines(badges);
}

export const hifzUptoDone = (name: string, h: Hifz, badges: Badge[]) =>
  `🧭 تمام، اتسجّل إنك حافظ من سورة الناس لحد ${surahName({ name })}.\n\n${hifzProgress(h)}` + badgesLines(badges);

export const hifzUndone = (d: { ayat: number; name: string } | null) =>
  d ? `↩️ اتشال: ${ayat(d.ayat)} من ${surahName(d)}` : 'مفيش حاجة أتراجع عنها.';

export const hifzSummaryLine = (h: Hifz) =>
  `📗 الحفظ: ${h.surahs_done} من ${h.surahs_total} سورة (${h.pct}%)${h.current ? ` · بتحفظ ${surahName(h.current)}` : ''}`;

export const pcStillOff = () =>
  '💻 الكمبيوتر لسه مارادش على طلب المزامنة (شكله مقفول). أول ما تفتحه هيزامن Anki ويبعتلك.';

export function ankiSynced(s: Stats, newToday: number, badges: Badge[], requested = false): string {
  const lines = [`🧠 <b>Anki اتزامن من الكمبيوتر</b> ✅`];
  if (newToday > 0) lines.push(`النهارده راجعت ${words(s.anki.cards_today)}`);
  else if (requested) lines.push(`مفيش مراجعات جديدة من آخر مزامنة (النهارده: ${words(s.anki.cards_today)})`);
  if (s.anki.due != null) lines.push(s.anki.due > 0 ? `مستني مراجعة: ${words(s.anki.due)}` : 'مفيش كلمات مستنية مراجعة 🎉');
  if (s.anki.words) lines.push(`عندك ${words(s.anki.words)} في الكروت`);
  return lines.join('\n') + badgesLines(badges);
}

export const ANKI_PROBLEMS: Record<string, string> = {
  full_sync: '⚠️ <b>Anki على الكمبيوتر مستني منك قرار</b>\nAnki عايز مزامنة كاملة. افتح Anki على الكمبيوتر، ولو سألك اختار <b>Download</b> (تنزيل من AnkiWeb) عشان مراجعات الموبايل ماتضيعش.',
  not_logged_in: '⚠️ Anki على الكمبيوتر مش داخل على حساب AnkiWeb، فمش قادر يجيب مراجعات الموبايل. افتح Anki على الكمبيوتر ودوس <b>مزامنة</b> وادخل بحسابك.',
  anki_missing: '⚠️ مالقيتش برنامج Anki على الكمبيوتر في مكانه المعتاد.',
  failed: '⚠️ مزامنة Anki من الكمبيوتر ماكملتش. هتتجرّب تاني تلقائي.',
};

export function pcLink(url: string): string {
  return [
    '🔗 <b>كود ربط الكمبيوتر</b> (دوس عليه يتنسخ):',
    '',
    `<code>${esc(url)}</code>`,
    '',
    'الصقه في برنامج الإعداد على الكمبيوتر، ومتبعتهوش لحد. لو اتسرّب ابعت /newlink.',
  ].join('\n');
}

export function weekly(s: Stats, q?: Quran, h?: Hifz): string {
  const pl = currentPlaylist(s);
  const lines = [
    '📅 <b>تقرير الأسبوع</b>',
    `⏱️ ذاكرت ${fmtMin(s.week_minutes)} في ${s.week_days} من 7 أيام`,
  ];
  if (s.prev_week_minutes > 0) {
    const diff = s.week_minutes - s.prev_week_minutes;
    if (diff > 0) lines.push(`⬆️ أكتر من الأسبوع اللي فات بـ ${fmtMin(diff)}`);
    else if (diff < 0) lines.push(`⬇️ أقل من الأسبوع اللي فات بـ ${fmtMin(-diff)}`);
    else lines.push('➖ زي الأسبوع اللي فات بالظبط');
  }
  const wk = s.week_units;
  const parts = [];
  if (wk.busuu) parts.push(`📱 ${lessons(wk.busuu)} Busuu`);
  if (wk.anki) parts.push(`🧠 ${words(wk.anki)} Anki`);
  if (wk.book) parts.push(`📘 ${pages(wk.book)}`);
  if (parts.length) lines.push(parts.join(' · '));
  if (pl) lines.push(`📺 ${iso(pl.title)}: ${pl.done}/${pl.total}`);
  lines.push(`🇩🇪 A1: ${s.a1_pct}%`, `🔥 السلسلة: ${streakLine(s.streak)}`, '', cheer(s.week_minutes));
  const quran = [];
  if (q && q.total > 0) quran.push(`📖 الورد: ${pages(q.week)} في ${q.week_days} من 7 أيام`);
  if (h && h.week_ayat > 0) quran.push(`📗 الحفظ: ${ayat(h.week_ayat)} الأسبوع ده`);
  if (quran.length) lines.push('', ...quran);
  return lines.join('\n');
}

/** One line each for Busuu, the workbook and Anki. */
function trackLines(s: Stats): string[] {
  const b = s.busuu;
  const busuu = b.finished
    ? `📱 Busuu A1: ${bar(100)} 100% 🏆`
    : `📱 Busuu A1: ${bar(b.pct)} ${b.pct}% — الفصل ${b.chapter} من ${b.chapters_total}` +
      (b.lessons_total ? ` (${b.lessons_done}/${b.lessons_total})` : '');
  const bk = s.book;
  const book = bk.page == null
    ? '📘 كتاب Menschen: لسه ماسجّلتش صفحة'
    : `📘 كتاب Menschen: ${bar(bk.pct)} ${bk.pct}% — صفحة ${bk.page} من ${bk.pages_total}`;
  const a = s.anki;
  const anki = a.words
    ? `🧠 Anki: ${words(a.words)} في الكروت · مستني ${words(a.due ?? 0)} · آخر 7 أيام راجعت ${words(a.cards_week)}`
    : `🧠 Anki: آخر 7 أيام ${words(a.cards_week)} · من الأول ${words(a.cards_total)}`;
  return [busuu, book, anki];
}

// ---------------------------------------------------------------- Busuu (chapters & lessons)

export function busuuPanel(b: Busuu): string {
  if (b.finished) return '🏆 خلصت Busuu A1 كله! <b>Glückwunsch!</b>';
  const head = `📱 <b>Busuu</b> — الفصل ${b.chapter} من ${b.chapters_total}`;
  if (b.lessons_total == null) {
    return `${head}\n\nالفصل ده فيه كام درس؟\n(افتحه في Busuu، هتلاقي مكتوب «اكتمل الدرس 0/…»)`;
  }
  return [
    head,
    `خلصت ${b.lessons_done} من ${b.lessons_total} — ${bar((b.lessons_done / b.lessons_total) * 100)}`,
    '',
    'خلصت كام درس دلوقتي؟',
  ].join('\n');
}

export function busuuKb(b: Busuu) {
  const back = { text: '↩️ رجوع', callback_data: 'back' };
  const change = { text: '✏️ أنا في فصل تاني', callback_data: 'bch' };
  if (b.finished) return { inline_keyboard: [[back]] };
  if (b.lessons_total == null) {
    const nums = [3, 4, 5, 6, 7, 8, 9, 10].map((n) => ({ text: String(n), callback_data: `bt:${b.chapter}:${n}` }));
    return { inline_keyboard: [nums.slice(0, 4), nums.slice(4), [change, back]] };
  }
  const left = b.lessons_total - b.lessons_done;
  const rows = [];
  const few = [1, 2, 3].filter((n) => n < left)
    .map((n) => ({ text: n === 1 ? '✅ درس' : lessons(n), callback_data: `bl:${b.chapter}:${n}` }));
  if (few.length) rows.push(few);
  rows.push([{ text: `🏁 خلصت الفصل (${lessons(left)})`, callback_data: `bl:${b.chapter}:${left}` }]);
  rows.push([change, back]);
  return { inline_keyboard: rows };
}

export function busuuLogged(n: number, chapter: number, chapterDone: boolean, s: Stats, badges: Badge[]): string {
  const b = s.busuu;
  const lines = [`✅ اتسجّل: 📱 Busuu — ${lessons(n)}`];
  if (chapterDone) lines.push(`🎉 خلصت الفصل ${chapter}!`);
  else lines.push(`الفصل ${chapter}: ${b.lessons_done} من ${b.lessons_total}`);
  lines.push('', `📱 Busuu A1: ${bar(b.pct)} ${b.pct}%`, `🔥 السلسلة: ${streakLine(s.streak)}`, cheer(s.total_minutes));
  if (chapterDone && b.finished) lines.push('', busuuPanel(b));
  else if (chapterDone && b.lessons_total == null) lines.push('', `📱 الفصل ${b.chapter} فيه كام درس؟`);
  return lines.join('\n') + badgesLines(badges);
}

export const typeBusuuChapter = (b: Busuu) =>
  `📱 <b>Busuu</b>\n✏️ اكتب رقم الفصل اللي إنت فيه دلوقتي (من 1 لـ ${b.chapters_total})`;

// ---------------------------------------------------------------- Anki (cards)

export function ankiPanel(s: Stats): string {
  const today = s.anki.cards_today ? `\n(النهارده لحد دلوقتي: ${words(s.anki.cards_today)})` : '';
  return `🧠 <b>Anki</b>\nراجعت كام كلمة؟${today}`;
}

export function ankiKb() {
  const nums = ANKI_CHOICES.map((n) => ({ text: String(n), callback_data: `ak:${n}` }));
  return {
    inline_keyboard: [
      [{ text: '🔄 زامن من الكمبيوتر بدل ما تكتب', callback_data: 'aksync' }],
      nums.slice(0, 3), nums.slice(3),
      [{ text: '✏️ رقم تاني', callback_data: 'akx' }, { text: '↩️ رجوع', callback_data: 'back' }],
    ],
  };
}

export const typeAnki = () => '🧠 <b>Anki</b>\n✏️ اكتب عدد الكلمات اللي راجعتها';

export function ankiLogged(cards: number, s: Stats, badges: Badge[]): string {
  return [
    `✅ اتسجّل: 🧠 Anki — ${words(cards)}`,
    '',
    `🧠 النهارده: ${words(s.anki.cards_today)} · آخر 7 أيام: ${words(s.anki.cards_week)}`,
    `🔥 السلسلة: ${streakLine(s.streak)}`,
    cheer(s.anki.cards_total),
  ].join('\n') + badgesLines(badges);
}

// ---------------------------------------------------------------- workbook (pages)

export function bookPanel(b: Book): string {
  const head = '📘 <b>كتاب Menschen</b>';
  if (b.page == null) return `${head}\n✏️ اكتب رقم الصفحة اللي وصلتلها (من 1 لـ ${b.pages_total})`;
  return [
    head,
    `آخر صفحة: ${b.page} من ${b.pages_total} — ${bar(b.pct)} ${b.pct}%`,
    '',
    '✏️ اكتب رقم الصفحة اللي وصلتلها، أو دوس زرار:',
  ].join('\n');
}

export function bookKb(b: Book) {
  const rows = [];
  if (b.page != null) {
    const opts = [1, 2, 5].filter((n) => b.page! + n <= b.pages_total)
      .map((n) => ({ text: `+${n} ← صفحة ${b.page! + n}`, callback_data: `bk:${b.page! + n}` }));
    if (opts.length) rows.push(opts);
  }
  rows.push([{ text: '↩️ رجوع', callback_data: 'back' }]);
  return { inline_keyboard: rows };
}

export function bookLogged(page: number, pagesDone: number, previous: number | null, s: Stats, badges: Badge[]): string {
  const extra = previous != null && pagesDone > 0 ? ` (+${pages(pagesDone)})` : '';
  return [
    `✅ اتسجّل: 📘 وصلت صفحة ${page}${extra}`,
    '',
    `📘 الكتاب: ${bar(s.book.pct)} ${s.book.pct}% — صفحة ${s.book.page} من ${s.book.pages_total}`,
    `🔥 السلسلة: ${streakLine(s.streak)}`,
    cheer(page),
  ].join('\n') + badgesLines(badges);
}

export const bookSamePage = (page: number) => `👌 صفحة ${page} متسجّلة قبل كده.`;

export function badNumber(kind: string, max: number): string {
  if (kind === 'anki') return `الرقم لازم يكون من 1 لـ ${max} كلمة.`;
  if (kind === 'book') return `رقم الصفحة لازم يكون من 1 لـ ${max}.`;
  if (kind === 'busuu_chapter') return `رقم الفصل لازم يكون من 1 لـ ${max}.`;
  if (kind === 'quran') return `الرقم لازم يكون من 1 لـ ${max}.`;
  return badMinutes();
}

/** "2 دروس" / "50 كلمة" / "صفحة 34" for a logged entry, or its minutes. */
export function amountText(d: { minutes: number; units?: number | null; unit?: string | null; note?: string | null }): string {
  if (d.unit === 'lesson' && d.units != null) return lessons(d.units);
  if (d.unit === 'card' && d.units != null) return words(d.units);
  if (d.unit === 'page') return d.note ? d.note : pages(d.units ?? 0);
  return fmtMin(d.minutes);
}

export function reminderKb(s: Stats, withLog = true) {
  const cur = currentVideo(s);
  const rows: Record<string, string>[][] = [];
  if (cur) rows.push([{ text: `▶️ ${cur.label}`, url: videoUrl(cur) }]);
  if (withLog) rows.push([{ text: BTN.log, callback_data: 'log' }]);
  return { inline_keyboard: rows };
}

export function undone(
  d: { source: string; minutes: number; day: string; note: string | null; units?: number | null; unit?: string | null } | null,
  s: Stats,
): string {
  if (!d) return 'مفيش حاجة متسجّلة أمسحها.';
  const src = s.sources.find((x) => x.code === d.source);
  const what = src ? `${src.emoji} ${iso(src.name)}` : esc(d.source);
  if (d.unit) return `🗑️ اتمسح: ${what} — ${iso(amountText(d))} (${esc(d.day)})`;
  const note = d.note ? ` — ${iso(d.note)}` : '';
  return `🗑️ اتمسح: ${what}${note} — ${fmtMin(d.minutes)} (${esc(d.day)})`;
}

export function dashboardLink(rotated: boolean): string {
  return [
    rotated ? '🔄 عملتلك لينك جديد، والقديم بطّل يشتغل.' : '🌐 <b>الداشبورد بتاعك</b>',
    '',
    'اللينك ده شخصي، متبعتهوش لحد.',
    'لو حسّيت إنه اتسرّب ابعت /newlink، وهيتعمل لينك جديد والقديم يبطل.',
  ].join('\n');
}

export const noDashboardUrl = () => 'لسه الـ secret اللي اسمه <code>DASHBOARD_URL</code> مش متظبط في Supabase.';
export const unknown = () => 'مش فاهم 🤔 استخدم الزراير اللي تحت، أو ابعت /help';
export const badMinutes = () => 'الرقم لازم يكون من 1 لـ 600 دقيقة.';
export const badgesAnnouncement = (badges: Badge[]) => '🎉 <b>مبروك!</b>' + badgesLines(badges);
