-- Deutsch tracker: tables, functions and starting data.
-- Run in Supabase -> SQL Editor. Safe to run again at any time: it never deletes or
-- duplicates data, and running the newest version upgrades an older database.
--
-- Security model:
--   * Every table has Row Level Security ON and NO policies, and anon/authenticated
--     roles have no grants. The public (publishable) API key can read or write nothing.
--   * Only the Edge Function (server side, secret key) touches the data.

begin;

-- ---------------------------------------------------------------- tables

create table if not exists public.app_settings (
  key        text primary key,
  value      jsonb not null,
  updated_at timestamptz not null default now()
);

create table if not exists public.sources (
  code       text primary key,
  name_ar    text not null,
  emoji      text not null,
  sort       int  not null,
  daily_task boolean not null default true,
  optional   boolean not null default false
);

create table if not exists public.playlists (
  code            text primary key,
  title           text not null,
  youtube_list_id text not null,
  a1_weight       numeric not null default 0,   -- share of the whole A1 level (A1.1 = 0.5)
  sort            int not null
);

create table if not exists public.videos (
  playlist   text not null references public.playlists(code) on delete cascade,
  pos        int  not null,
  youtube_id text not null,
  label      text not null,
  lektion    int,
  minutes    int  not null check (minutes >= 0),
  done_at    timestamptz,
  done_before_tracking boolean not null default false,
  primary key (playlist, pos)
);

create table if not exists public.activity (
  id         bigint generated always as identity primary key,
  day        date not null,
  source     text not null references public.sources(code),
  minutes    int  not null check (minutes between 1 and 600),
  note       text check (char_length(note) <= 200),
  origin     text not null default 'bot' check (origin in ('bot', 'dashboard', 'anki')),
  video_playlist text,
  video_pos  int,
  created_at timestamptz not null default now(),
  foreign key (video_playlist, video_pos) references public.videos(playlist, pos) on delete set null
);
create index if not exists activity_day_idx on public.activity(day);

-- v2: things counted in lessons (Busuu), cards (Anki) or pages (workbook).
alter table public.activity add column if not exists units int check (units is null or units between 0 and 5000);
alter table public.activity add column if not exists unit text check (unit is null or unit in ('lesson', 'card', 'page'));
alter table public.activity add column if not exists ref int;   -- Busuu chapter, or the workbook page reached
alter table public.activity add column if not exists estimated boolean not null default false;  -- minutes are an estimate

create table if not exists public.busuu_chapters (
  chapter       int primary key check (chapter between 1 and 200),
  lessons_total int not null check (lessons_total between 1 and 50)
);

-- Quran: daily reading (wird, pages) and memorizing (hifz) Juz' 'Amma.
-- Kept apart from the German study stats on purpose.
create table if not exists public.quran_log (
  id         bigint generated always as identity primary key,
  day        date not null,
  pages      int  not null check (pages between 1 and 604),
  origin     text not null default 'bot' check (origin in ('bot', 'dashboard')),
  created_at timestamptz not null default now()
);
create index if not exists quran_log_day_idx on public.quran_log(day);

create table if not exists public.quran_surahs (
  surah        int primary key check (surah between 1 and 114),
  name_ar      text not null,
  ayat         int  not null check (ayat > 0),
  sort         int  not null,                 -- suggested memorizing order (An-Nas first)
  ayat_done    int  not null default 0,
  memorized_at timestamptz,
  check (ayat_done between 0 and ayat)
);

create table if not exists public.hifz_log (
  id         bigint generated always as identity primary key,
  day        date not null,
  surah      int  not null references public.quran_surahs(surah),
  ayat       int  not null check (ayat between 1 and 300),
  origin     text not null default 'bot' check (origin in ('bot', 'dashboard')),
  created_at timestamptz not null default now()
);
create index if not exists hifz_log_day_idx on public.hifz_log(day);

create table if not exists public.badge_defs (
  code      text primary key,
  emoji     text not null,
  title_ar  text not null,
  kind      text not null,
  threshold numeric not null,
  ref       text,
  sort      int not null
);
alter table public.badge_defs drop constraint if exists badge_defs_kind_check;
alter table public.badge_defs add constraint badge_defs_kind_check
  check (kind in ('days', 'streak', 'hours', 'a1_pct', 'playlist_pct', 'busuu_pct', 'anki_cards', 'book_pct',
                  'quran_streak', 'quran_pages', 'hifz_pct'));

create table if not exists public.badges_earned (
  code      text primary key references public.badge_defs(code) on delete cascade,
  earned_at timestamptz not null default now()
);

create table if not exists public.reminders_sent (
  day     date not null,
  kind    text not null,
  sent_at timestamptz not null default now(),
  primary key (day, kind)
);

-- Lock every table: RLS on, no policies, no grants for the public roles.
do $$
declare t text;
begin
  foreach t in array array['app_settings', 'sources', 'playlists', 'videos', 'activity',
                           'badge_defs', 'badges_earned', 'reminders_sent', 'busuu_chapters', 'quran_log',
                           'quran_surahs', 'hifz_log'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on table public.%I from anon, authenticated', t);
    execute format('grant all on table public.%I to service_role', t);
  end loop;
end $$;
grant usage on schema public to service_role;
grant usage, select on all sequences in schema public to service_role;

-- ---------------------------------------------------------------- functions
-- Every function takes the Cairo "today" from the caller, so results are predictable.

-- Where you are in Busuu. Derived from the logged lessons, so deleting an entry
-- moves you back automatically.
create or replace function public.busuu_state()
returns jsonb
language plpgsql stable
set search_path = public
as $$
declare
  cfg      jsonb := coalesce((select value from app_settings where key = 'busuu'), '{}'::jsonb);
  total_ch int   := coalesce((cfg->>'chapters_total')::int, 31);
  ch       int   := least(coalesce((cfg->>'start_chapter')::int, 1), total_ch);
  done     int;
  tot      int;
begin
  loop
    select coalesce(sum(units), 0) into done from activity where source = 'busuu' and unit = 'lesson' and ref = ch;
    select lessons_total into tot from busuu_chapters where chapter = ch;
    exit when tot is null or done < tot or ch >= total_ch;
    ch := ch + 1;
  end loop;
  return jsonb_build_object(
    'chapter',        ch,
    'chapters_total', total_ch,
    'lessons_done',   done,
    'lessons_total',  tot,
    'finished',       tot is not null and done >= tot and ch >= total_ch,
    'pct',            round(least(100, ((ch - 1) + case when tot > 0 then least(done, tot)::numeric / tot else 0 end)
                                       / total_ch * 100), 1));
end;
$$;

create or replace function public.book_state()
returns jsonb
language sql stable
set search_path = public
as $$
  with cfg as (
    select coalesce((select (value->>'pages_total')::int from app_settings where key = 'book'), 100) as total
  )
  select jsonb_build_object(
    'page',        (select max(ref) from activity where source = 'book' and unit = 'page'),
    'pages_total', cfg.total,
    'pct',         round(coalesce((select max(ref) from activity where source = 'book' and unit = 'page'), 0)::numeric
                         / cfg.total * 100, 1))
  from cfg;
$$;

-- Quran wird: pages per day and a streak of its own.
create or replace function public.quran_stats(p_today date)
returns jsonb
language sql stable
set search_path = public
as $$
with days as (
  select distinct day from quran_log where day <= p_today
), grp as (
  select day, day - (row_number() over (order by day))::int as g from days
), runs as (
  select max(day) as e, count(*)::int as n from grp group by g
), tot as (
  select coalesce(sum(pages), 0)::int as total,
         coalesce(sum(pages) filter (where day = p_today), 0)::int as today,
         coalesce(sum(pages) filter (where day between p_today - 6 and p_today), 0)::int as week,
         count(distinct day) filter (where day between p_today - 6 and p_today)::int as week_days,
         count(distinct day)::int as days
  from quran_log where day <= p_today
)
select jsonb_build_object(
  'today',       tot.today,
  'week',        tot.week,
  'week_days',   tot.week_days,
  'total',       tot.total,
  'days',        tot.days,
  'streak',      coalesce((select n from runs where e >= p_today - 1 order by e desc limit 1), 0),
  'best_streak', coalesce((select max(n) from runs), 0),
  'daily',       (select jsonb_agg(jsonb_build_object('day', d::date,
                    'pages', coalesce((select sum(pages) from quran_log q where q.day = d::date), 0)::int) order by d)
                  from generate_series((p_today - 13)::timestamp, p_today::timestamp, interval '1 day') d),
  'recent',      coalesce((select jsonb_agg(to_jsonb(r) order by r.id desc)
                           from (select id, day, pages, origin from quran_log order by id desc limit 10) r), '[]'::jsonb))
from tot;
$$;

-- Hifz (Juz' 'Amma): ayat memorized per surah, and the surah you're on now
-- (the one you picked, else a started one, else the next in the suggested order).
create or replace function public.hifz_stats(p_today date)
returns jsonb
language sql stable
set search_path = public
as $$
with cur as (
  select s.* from quran_surahs s
  where s.ayat_done < s.ayat
  order by (s.surah = coalesce((select (value->>'current')::int from app_settings where key = 'hifz'), -1)) desc,
           (s.ayat_done > 0) desc, s.sort
  limit 1
)
select jsonb_build_object(
  'surahs_total', (select count(*) from quran_surahs)::int,
  'surahs_done',  (select count(*) from quran_surahs where ayat_done = ayat)::int,
  'ayat_total',   coalesce((select sum(ayat) from quran_surahs), 0)::int,
  'ayat_done',    coalesce((select sum(ayat_done) from quran_surahs), 0)::int,
  'pct',          coalesce((select round(sum(ayat_done)::numeric / nullif(sum(ayat), 0) * 100, 1) from quran_surahs), 0),
  'today_ayat',   coalesce((select sum(ayat) from hifz_log where day = p_today), 0)::int,
  'week_ayat',    coalesce((select sum(ayat) from hifz_log where day between p_today - 6 and p_today), 0)::int,
  'current',      (select jsonb_build_object('surah', surah, 'name', name_ar, 'ayat', ayat, 'done', ayat_done) from cur),
  'surahs',       coalesce((select jsonb_agg(jsonb_build_object('surah', surah, 'name', name_ar, 'ayat', ayat,
                                                                'done', ayat_done) order by surah)
                            from quran_surahs), '[]'::jsonb));
$$;

create or replace function public.stats_core(p_today date)
returns jsonb
language sql stable
set search_path = public
as $$
with days as (
  select distinct day from activity where day <= p_today
), grp as (
  select day, day - (row_number() over (order by day))::int as g from days
), runs as (
  select max(day) as e, count(*)::int as n from grp group by g
), totals as (
  select coalesce(sum(minutes), 0)::int as total_min,
         count(distinct day)::int as total_days,
         coalesce(sum(minutes) filter (where day = p_today), 0)::int as today_min,
         coalesce(sum(minutes) filter (where day between p_today - 6 and p_today), 0)::int as week_min,
         count(distinct day) filter (where day between p_today - 6 and p_today)::int as week_days,
         coalesce(sum(minutes) filter (where day between p_today - 13 and p_today - 7), 0)::int as prev_week_min
  from activity where day <= p_today
), pl as (
  select p.code, p.title, p.youtube_list_id, p.a1_weight, p.sort,
         count(v.pos)::int as total,
         count(v.done_at)::int as done,
         coalesce(sum(v.minutes) filter (where v.done_at is null), 0)::int as remaining_min
  from playlists p left join videos v on v.playlist = p.code
  group by p.code
), nextv as (
  select distinct on (v.playlist) v.playlist, v.pos, v.youtube_id, v.label, v.lektion, v.minutes
  from videos v
  where v.done_at is null
  order by v.playlist, v.pos
)
select jsonb_build_object(
  'today',             p_today,
  'streak',            coalesce((select n from runs where e >= p_today - 1 order by e desc limit 1), 0),
  'best_streak',       coalesce((select max(n) from runs), 0),
  'total_minutes',     t.total_min,
  'total_days',        t.total_days,
  'today_minutes',     t.today_min,
  'week_minutes',      t.week_min,
  'week_days',         t.week_days,
  'prev_week_minutes', t.prev_week_min,
  'today_sources',     coalesce((select jsonb_agg(distinct source) from activity where day = p_today), '[]'::jsonb),
  'minutes_by_source', coalesce((select jsonb_object_agg(source, m)
                                   from (select source, sum(minutes)::int as m from activity
                                         where day <= p_today group by source) x), '{}'::jsonb),
  'a1_pct',            round(coalesce((select sum(case when total > 0 then done::numeric / total * a1_weight else 0 end)
                                         from pl), 0) * 100, 1),
  'badges_earned',     (select count(*) from badges_earned)::int,
  'badges_total',      (select count(*) from badge_defs)::int,
  'busuu',             busuu_state(),
  'book',              book_state(),
  'anki',              jsonb_build_object(
                         'cards_today', coalesce((select sum(units) from activity where source = 'anki' and unit = 'card' and day = p_today), 0)::int,
                         'cards_week',  coalesce((select sum(units) from activity where source = 'anki' and unit = 'card' and day between p_today - 6 and p_today), 0)::int,
                         'cards_total', coalesce((select sum(units) from activity where source = 'anki' and unit = 'card' and day <= p_today), 0)::int)
                       -- from the PC sync: words in your decks, due now, last sync time
                       || coalesce((select jsonb_build_object('words', value->'words', 'due', value->'due',
                                                              'decks', value->'decks', 'synced_at', value->'synced_at')
                                    from app_settings where key = 'anki_status'), '{}'::jsonb),
  'today_units',       coalesce((select jsonb_object_agg(source, u)
                                   from (select source, sum(units)::int as u from activity
                                         where day = p_today and units is not null group by source) x), '{}'::jsonb),
  'week_units',        coalesce((select jsonb_object_agg(source, u)
                                   from (select source, sum(units)::int as u from activity
                                         where day between p_today - 6 and p_today and units is not null group by source) x), '{}'::jsonb),
  'sources',           coalesce((select jsonb_agg(jsonb_build_object(
                                     'code', code, 'name', name_ar, 'emoji', emoji,
                                     'daily_task', daily_task, 'optional', optional) order by sort)
                                   from sources), '[]'::jsonb),
  'playlists',         coalesce((select jsonb_agg(jsonb_build_object(
                                     'code', pl.code, 'title', pl.title, 'list_id', pl.youtube_list_id,
                                     'done', pl.done, 'total', pl.total,
                                     'pct', case when pl.total > 0 then round(pl.done::numeric / pl.total * 100, 1) else 0 end,
                                     'remaining_minutes', pl.remaining_min,
                                     'next', (select jsonb_build_object('pos', n.pos, 'youtube_id', n.youtube_id,
                                                                        'label', n.label, 'lektion', n.lektion,
                                                                        'minutes', n.minutes)
                                              from nextv n where n.playlist = pl.code)
                                   ) order by pl.sort) from pl), '[]'::jsonb)
)
from totals t;
$$;

create or replace function public.check_badges(p_today date)
returns jsonb
language plpgsql
set search_path = public
as $$
declare
  s jsonb := stats_core(p_today);
  q jsonb := quran_stats(p_today);
  hz jsonb := hifz_stats(p_today);
  result jsonb;
begin
  with eligible as (
    select d.code
    from badge_defs d
    where not exists (select 1 from badges_earned e where e.code = d.code)
      and case d.kind
            when 'days'   then (s->>'total_days')::numeric >= d.threshold
            when 'streak' then greatest((s->>'streak')::numeric, (s->>'best_streak')::numeric) >= d.threshold
            when 'hours'  then (s->>'total_minutes')::numeric / 60 >= d.threshold
            when 'a1_pct' then (s->>'a1_pct')::numeric >= d.threshold
            when 'playlist_pct' then coalesce((select (p->>'pct')::numeric
                                               from jsonb_array_elements(s->'playlists') p
                                               where p->>'code' = d.ref), 0) >= d.threshold
            when 'busuu_pct'  then (s->'busuu'->>'pct')::numeric >= d.threshold
            when 'anki_cards' then (s->'anki'->>'cards_total')::numeric >= d.threshold
            when 'book_pct'   then (s->'book'->>'pct')::numeric >= d.threshold
            when 'quran_streak'  then greatest((q->>'streak')::numeric, (q->>'best_streak')::numeric) >= d.threshold
            when 'quran_pages'   then (q->>'total')::numeric >= d.threshold
            when 'hifz_pct'      then (hz->>'pct')::numeric >= d.threshold
            else false
          end
  ), ins as (
    insert into badges_earned(code) select code from eligible
    on conflict do nothing
    returning code
  )
  select coalesce(jsonb_agg(jsonb_build_object('code', d.code, 'emoji', d.emoji, 'title', d.title_ar)
                            order by d.sort), '[]'::jsonb)
    into result
  from ins join badge_defs d on d.code = ins.code;
  return result;
end;
$$;

create or replace function public.log_activity(
  p_today date, p_source text, p_minutes int,
  p_origin text default 'bot', p_day date default null, p_note text default null)
returns jsonb
language plpgsql
set search_path = public
as $$
declare
  v_day date := coalesce(p_day, p_today);
  v_id bigint;
begin
  if not exists (select 1 from sources where code = p_source) then
    raise exception 'unknown source: %', p_source;
  end if;
  if v_day > p_today or v_day < p_today - 7 then
    raise exception 'day out of range: %', v_day;
  end if;
  insert into activity(day, source, minutes, origin, note)
  values (v_day, p_source, p_minutes, p_origin, nullif(trim(p_note), ''))
  returning id into v_id;
  return jsonb_build_object('id', v_id, 'new_badges', check_badges(p_today), 'stats', stats_core(p_today));
end;
$$;

create or replace function public.setting_num(p_key text, p_field text, p_default numeric)
returns numeric
language sql stable
set search_path = public
as $$
  select coalesce((select (value->>p_field)::numeric from app_settings where key = p_key), p_default);
$$;

-- Busuu: log finished lessons in the current chapter (time is estimated).
create or replace function public.busuu_log(p_today date, p_lessons int, p_origin text default 'bot')
returns jsonb
language plpgsql
set search_path = public
as $$
declare
  st   jsonb := busuu_state();
  ch   int   := (st->>'chapter')::int;
  done int   := (st->>'lessons_done')::int;
  tot  int   := (st->>'lessons_total')::int;
  n    int;
  v_id bigint;
begin
  if tot is null then
    raise exception 'busuu: the number of lessons in chapter % is not set yet', ch;
  end if;
  if (st->>'finished')::boolean then
    raise exception 'busuu: the course is already finished';
  end if;
  n := least(greatest(coalesce(p_lessons, 1), 1), tot - done);
  insert into activity(day, source, minutes, origin, note, units, unit, ref, estimated)
  values (p_today, 'busuu',
          least(600, greatest(1, round(n * setting_num('estimates', 'busuu_lesson_min', 7))))::int,
          p_origin, format('الفصل %s · %s من %s', ch, done + n, tot), n, 'lesson', ch, true)
  returning id into v_id;
  return jsonb_build_object('id', v_id, 'lessons', n, 'chapter', ch, 'chapter_done', done + n >= tot,
                            'new_badges', check_badges(p_today), 'stats', stats_core(p_today));
end;
$$;

-- Busuu: how many lessons the current chapter has (the app shows "0/6" when you open it).
create or replace function public.busuu_set_total(p_total int)
returns jsonb
language plpgsql
set search_path = public
as $$
declare
  ch int := (busuu_state()->>'chapter')::int;
begin
  insert into busuu_chapters(chapter, lessons_total) values (ch, p_total)
  on conflict (chapter) do update set lessons_total = excluded.lessons_total;
  return busuu_state();
end;
$$;

-- Busuu: jump to a chapter (if you moved on outside the bot).
create or replace function public.busuu_set_chapter(p_chapter int)
returns jsonb
language plpgsql
set search_path = public
as $$
declare
  total_ch int := setting_num('busuu', 'chapters_total', 31)::int;
begin
  if p_chapter < 1 or p_chapter > total_ch then
    raise exception 'busuu: chapter must be between 1 and %', total_ch;
  end if;
  insert into app_settings(key, value) values ('busuu', jsonb_build_object('start_chapter', p_chapter, 'chapters_total', total_ch))
  on conflict (key) do update
    set value = jsonb_set(app_settings.value, '{start_chapter}', to_jsonb(p_chapter)), updated_at = now();
  return busuu_state();
end;
$$;

-- Anki: number of cards (words) reviewed (time is estimated).
create or replace function public.anki_log(p_today date, p_cards int, p_origin text default 'bot')
returns jsonb
language plpgsql
set search_path = public
as $$
declare
  v_id bigint;
begin
  if p_cards < 1 or p_cards > 5000 then
    raise exception 'anki: cards must be between 1 and 5000';
  end if;
  insert into activity(day, source, minutes, origin, note, units, unit, estimated)
  values (p_today, 'anki',
          least(600, greatest(1, ceil(p_cards * setting_num('estimates', 'anki_card_sec', 8) / 60.0)))::int,
          p_origin, format('%s كلمة', p_cards), p_cards, 'card', true)
  returning id into v_id;
  return jsonb_build_object('id', v_id, 'cards', p_cards,
                            'new_badges', check_badges(p_today), 'stats', stats_core(p_today));
end;
$$;

-- Anki on the PC (AnkiConnect): the real review count and time per day.
-- For a day with reviews, it replaces what was typed by hand (the real count includes it).
create or replace function public.anki_sync(p_today date, p_days jsonb, p_status jsonb)
returns jsonb
language plpgsql
set search_path = public
as $$
declare
  d       jsonb;
  v_day   date;
  v_cards int;
  v_secs  int;
  before_today int := coalesce((select sum(units) from activity
                                where source = 'anki' and unit = 'card' and day = p_today), 0)::int;
begin
  for d in select * from jsonb_array_elements(coalesce(p_days, '[]'::jsonb)) loop
    v_day   := (d->>'day')::date;
    v_cards := coalesce((d->>'cards')::int, 0);
    v_secs  := greatest(coalesce((d->>'seconds')::int, 0), 0);
    continue when v_day is null or v_day > p_today or v_day < p_today - 30 or v_cards < 0 or v_cards > 5000;
    delete from activity where source = 'anki' and origin = 'anki' and day = v_day;
    if v_cards > 0 then
      delete from activity where source = 'anki' and origin <> 'anki' and day = v_day;
      insert into activity(day, source, minutes, origin, note, units, unit, estimated)
      values (v_day, 'anki', least(600, greatest(1, ceil(v_secs / 60.0)))::int, 'anki',
              format('%s كلمة (من Anki)', v_cards), v_cards, 'card', false);
    end if;
  end loop;
  insert into app_settings(key, value)
  values ('anki_status', coalesce(p_status, '{}'::jsonb) || jsonb_build_object('synced_at', now()))
  on conflict (key) do update set value = excluded.value, updated_at = now();
  return jsonb_build_object(
    'before_today', before_today,
    'today', coalesce((select sum(units) from activity where source = 'anki' and unit = 'card' and day = p_today), 0)::int,
    'new_badges', check_badges(p_today),
    'stats', stats_core(p_today));
end;
$$;

-- Quran: log pages read (today, or a day in the last week).
create or replace function public.quran_log_pages(p_today date, p_pages int, p_origin text default 'bot', p_day date default null)
returns jsonb
language plpgsql
set search_path = public
as $$
declare
  v_day date := coalesce(p_day, p_today);
  v_id  bigint;
begin
  if p_pages < 1 or p_pages > 604 then
    raise exception 'quran: pages must be between 1 and 604';
  end if;
  if v_day > p_today or v_day < p_today - 7 then
    raise exception 'quran: day out of range: %', v_day;
  end if;
  insert into quran_log(day, pages, origin) values (v_day, p_pages, p_origin) returning id into v_id;
  return jsonb_build_object('id', v_id, 'pages', p_pages, 'day', v_day,
                            'new_badges', check_badges(p_today), 'quran', quran_stats(p_today));
end;
$$;

create or replace function public.quran_undo(p_today date, p_id bigint default null)
returns jsonb
language plpgsql
set search_path = public
as $$
declare
  r quran_log%rowtype;
begin
  select * into r from quran_log where p_id is null or id = p_id order by id desc limit 1;
  if not found then
    return jsonb_build_object('deleted', null, 'quran', quran_stats(p_today));
  end if;
  delete from quran_log where id = r.id;
  return jsonb_build_object('deleted', jsonb_build_object('id', r.id, 'day', r.day, 'pages', r.pages),
                            'quran', quran_stats(p_today));
end;
$$;

-- Hifz: add memorized ayat to a surah (capped at its length). p_ayat = null finishes the surah.
create or replace function public.hifz_add(p_today date, p_surah int, p_ayat int default null, p_origin text default 'bot')
returns jsonb
language plpgsql
set search_path = public
as $$
declare
  s quran_surahs%rowtype;
  n int;
begin
  select * into s from quran_surahs where surah = p_surah for update;
  if not found then
    raise exception 'hifz: surah % is not in the list', p_surah;
  end if;
  n := least(coalesce(p_ayat, s.ayat), s.ayat - s.ayat_done);
  if n <= 0 then
    return jsonb_build_object('added', 0, 'surah', p_surah, 'name', s.name_ar, 'finished', true,
                              'new_badges', '[]'::jsonb, 'hifz', hifz_stats(p_today));
  end if;
  update quran_surahs
     set ayat_done = ayat_done + n,
         memorized_at = case when ayat_done + n = ayat then now() else memorized_at end
   where surah = p_surah;
  insert into hifz_log(day, surah, ayat, origin) values (p_today, p_surah, n, p_origin);
  return jsonb_build_object('added', n, 'surah', p_surah, 'name', s.name_ar, 'finished', s.ayat_done + n = s.ayat,
                            'new_badges', check_badges(p_today), 'hifz', hifz_stats(p_today));
end;
$$;

-- Hifz: the surah you're working on now (null = follow the suggested order).
create or replace function public.hifz_set_current(p_today date, p_surah int)
returns jsonb
language plpgsql
set search_path = public
as $$
begin
  if p_surah is not null and not exists (select 1 from quran_surahs where surah = p_surah) then
    raise exception 'hifz: surah % is not in the list', p_surah;
  end if;
  insert into app_settings(key, value) values ('hifz', jsonb_build_object('current', p_surah))
  on conflict (key) do update set value = app_settings.value || jsonb_build_object('current', p_surah), updated_at = now();
  return hifz_stats(p_today);
end;
$$;

-- Hifz starting point: "I already know from An-Nas back to surah N" (not counted as today's work).
create or replace function public.hifz_upto(p_today date, p_surah int)
returns jsonb
language plpgsql
set search_path = public
as $$
begin
  if not exists (select 1 from quran_surahs where surah = p_surah) then
    raise exception 'hifz: surah % is not in the list', p_surah;
  end if;
  update quran_surahs set ayat_done = ayat, memorized_at = coalesce(memorized_at, now())
   where surah >= p_surah and ayat_done < ayat;
  return jsonb_build_object('new_badges', check_badges(p_today), 'hifz', hifz_stats(p_today));
end;
$$;

-- Hifz: set one surah as fully memorized or not memorized at all (dashboard taps).
create or replace function public.hifz_set_surah(p_today date, p_surah int, p_memorized boolean, p_origin text default 'dashboard')
returns jsonb
language plpgsql
set search_path = public
as $$
begin
  if p_memorized then
    return hifz_add(p_today, p_surah, null, p_origin);
  end if;
  update quran_surahs set ayat_done = 0, memorized_at = null where surah = p_surah;
  delete from hifz_log where surah = p_surah and day = p_today;
  return jsonb_build_object('added', 0, 'new_badges', '[]'::jsonb, 'hifz', hifz_stats(p_today));
end;
$$;

-- Hifz: undo the last logged step.
create or replace function public.hifz_undo(p_today date)
returns jsonb
language plpgsql
set search_path = public
as $$
declare
  r hifz_log%rowtype;
  v_name text;
begin
  select * into r from hifz_log order by id desc limit 1;
  if not found then
    return jsonb_build_object('deleted', null, 'hifz', hifz_stats(p_today));
  end if;
  update quran_surahs set ayat_done = greatest(ayat_done - r.ayat, 0), memorized_at = null
   where surah = r.surah returning name_ar into v_name;
  delete from hifz_log where id = r.id;
  return jsonb_build_object('deleted', jsonb_build_object('surah', r.surah, 'name', v_name, 'ayat', r.ayat, 'day', r.day),
                            'hifz', hifz_stats(p_today));
end;
$$;

-- Workbook: the page you reached (time is estimated from the pages since last time).
create or replace function public.book_log(p_today date, p_page int, p_origin text default 'bot')
returns jsonb
language plpgsql
set search_path = public
as $$
declare
  bs    jsonb := book_state();
  total int   := (bs->>'pages_total')::int;
  prev  int   := (bs->>'page')::int;
  pages int;
  v_id  bigint;
begin
  if p_page < 1 or p_page > total then
    raise exception 'book: page must be between 1 and %', total;
  end if;
  pages := case when prev is null then 1 else greatest(p_page - prev, 0) end;
  insert into activity(day, source, minutes, origin, note, units, unit, ref, estimated)
  values (p_today, 'book',
          least(600, greatest(1, round(greatest(pages, 1) * setting_num('estimates', 'book_page_min', 10))))::int,
          p_origin, format('وصلت صفحة %s', p_page), pages, 'page', p_page, true)
  returning id into v_id;
  return jsonb_build_object('id', v_id, 'page', p_page, 'pages', pages, 'previous', prev,
                            'new_badges', check_badges(p_today), 'stats', stats_core(p_today));
end;
$$;

create or replace function public.set_video_done(
  p_today date, p_playlist text, p_pos int, p_done boolean, p_origin text default 'bot')
returns jsonb
language plpgsql
set search_path = public
as $$
declare
  v videos%rowtype;
begin
  select * into v from videos where playlist = p_playlist and pos = p_pos for update;
  if not found then
    raise exception 'video not found: % #%', p_playlist, p_pos;
  end if;

  if p_done then
    if v.done_at is null then
      update videos set done_at = now(), done_before_tracking = false
       where playlist = p_playlist and pos = p_pos;
      insert into activity(day, source, minutes, origin, note, video_playlist, video_pos)
      values (p_today, 'course', least(greatest(v.minutes, 1), 600), p_origin, v.label, p_playlist, p_pos);
    end if;
  else
    update videos set done_at = null, done_before_tracking = false
     where playlist = p_playlist and pos = p_pos;
    delete from activity where video_playlist = p_playlist and video_pos = p_pos;
  end if;

  return jsonb_build_object(
    'video',      jsonb_build_object('playlist', p_playlist, 'pos', p_pos, 'label', v.label, 'minutes', v.minutes),
    'already',    p_done and v.done_at is not null,
    'new_badges', check_badges(p_today),
    'stats',      stats_core(p_today));
end;
$$;

create or replace function public.undo_activity(p_today date, p_id bigint default null)
returns jsonb
language plpgsql
set search_path = public
as $$
declare
  a activity%rowtype;
begin
  select * into a from activity where p_id is null or id = p_id order by id desc limit 1;
  if not found then
    return jsonb_build_object('deleted', null, 'stats', stats_core(p_today));
  end if;
  if a.video_playlist is not null then
    update videos set done_at = null, done_before_tracking = false
     where playlist = a.video_playlist and pos = a.video_pos;
  end if;
  delete from activity where id = a.id;
  return jsonb_build_object(
    'deleted', jsonb_build_object('id', a.id, 'source', a.source, 'minutes', a.minutes,
                                  'day', a.day, 'note', a.note, 'units', a.units, 'unit', a.unit),
    'stats', stats_core(p_today));
end;
$$;

create or replace function public.dashboard_state(p_today date)
returns jsonb
language sql stable
set search_path = public
as $$
select stats_core(p_today) || jsonb_build_object(
  'quran', quran_stats(p_today),
  'hifz', hifz_stats(p_today),
  'videos', coalesce((select jsonb_agg(jsonb_build_object(
                'playlist', playlist, 'pos', pos, 'youtube_id', youtube_id, 'label', label,
                'lektion', lektion, 'minutes', minutes, 'done', done_at is not null,
                'before_tracking', done_before_tracking) order by playlist, pos)
              from videos), '[]'::jsonb),
  'daily', (select jsonb_agg(jsonb_build_object(
                'day', d::date,
                'by_source', coalesce((select jsonb_object_agg(source, m)
                                       from (select source, sum(minutes)::int as m from activity a
                                             where a.day = d::date group by source) x), '{}'::jsonb),
                'units', coalesce((select jsonb_object_agg(source, u)
                                   from (select source, sum(units)::int as u from activity a
                                         where a.day = d::date and a.units is not null group by source) x), '{}'::jsonb),
                'estimated', coalesce((select jsonb_agg(distinct source) from activity a
                                       where a.day = d::date and a.estimated), '[]'::jsonb))
              order by d)
            from generate_series((p_today - 27)::timestamp, p_today::timestamp, interval '1 day') d),
  'recent', coalesce((select jsonb_agg(to_jsonb(r) order by r.id desc)
                      from (select id, day, source, minutes, note, origin, units, unit, ref, estimated
                            from activity order by id desc limit 15) r), '[]'::jsonb),
  'badges', coalesce((select jsonb_agg(jsonb_build_object(
                'code', d.code, 'emoji', d.emoji, 'title', d.title_ar, 'earned_at', e.earned_at)
                order by d.sort)
              from badge_defs d left join badges_earned e on e.code = d.code), '[]'::jsonb)
);
$$;

create or replace function public.claim_reminder(p_day date, p_kind text)
returns boolean
language plpgsql
set search_path = public
as $$
begin
  insert into reminders_sent(day, kind) values (p_day, p_kind) on conflict do nothing;
  return found;
end;
$$;

create or replace function public.release_reminder(p_day date, p_kind text)
returns void
language sql
set search_path = public
as $$
  delete from reminders_sent where day = p_day and kind = p_kind;
$$;

create or replace function public.get_setting(p_key text)
returns jsonb
language sql stable
set search_path = public
as $$
  select value from app_settings where key = p_key;
$$;

create or replace function public.set_setting(p_key text, p_value jsonb)
returns void
language sql
set search_path = public
as $$
  insert into app_settings(key, value) values (p_key, p_value)
  on conflict (key) do update set value = excluded.value, updated_at = now();
$$;

-- Only the server (service_role) may call these functions.
do $$
declare f record;
begin
  for f in
    select p.oid::regprocedure as sig
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname in ('stats_core', 'check_badges', 'log_activity', 'set_video_done', 'undo_activity',
                        'dashboard_state', 'claim_reminder', 'release_reminder', 'get_setting', 'set_setting',
                        'busuu_state', 'book_state', 'setting_num', 'busuu_log', 'busuu_set_total',
                        'busuu_set_chapter', 'anki_log', 'book_log', 'anki_sync',
                        'quran_stats', 'quran_log_pages', 'quran_undo', 'hifz_stats', 'hifz_add',
                        'hifz_set_current', 'hifz_upto', 'hifz_set_surah', 'hifz_undo')
  loop
    execute format('revoke all on function %s from public, anon, authenticated', f.sig);
    execute format('grant execute on function %s to service_role', f.sig);
  end loop;
end $$;

-- ---------------------------------------------------------------- data

insert into public.sources (code, name_ar, emoji, sort, daily_task, optional) values
  ('course',  'كورس اليوتيوب',   '📺', 1, true,  false),
  ('busuu',   'Busuu',          '📱', 2, true,  false),
  ('anki',    'Anki',           '🧠', 3, true,  false),
  ('book',    'كتاب Menschen',  '📘', 4, false, false),
  ('stories', 'قصص وفيديوهات',  '📖', 5, true,  true)
on conflict (code) do update set
  name_ar = excluded.name_ar, emoji = excluded.emoji, sort = excluded.sort,
  daily_task = excluded.daily_task, optional = excluded.optional;

insert into public.playlists (code, title, youtube_list_id, a1_weight, sort) values
  ('a1.1', 'كورس A1.1', 'PL_Lje8xtkLIrDBN78pbFG5r1xFOIHXIBj', 0.5, 1)
on conflict (code) do update set
  title = excluded.title, youtube_list_id = excluded.youtube_list_id,
  a1_weight = excluded.a1_weight, sort = excluded.sort;

insert into public.videos (playlist, pos, youtube_id, label, lektion, minutes) values
  ('a1.1',  1, '-EElWLA7BQ4', 'Lektion 1 · Teil 1',  1, 22),
  ('a1.1',  2, 'c_W_I4zL5VQ', 'Lektion 1 · Teil 2',  1, 23),
  ('a1.1',  3, 'dhd8cZOAshU', 'Lektion 1 · Teil 3',  1, 24),
  ('a1.1',  4, 'RGF-Ckgjqo0', 'Lektion 2 · Teil 1',  2, 45),
  ('a1.1',  5, 'tOjfjS3RgJY', 'Lektion 2 · Teil 2',  2, 25),
  ('a1.1',  6, 'jC0ixtlkbZY', 'Lektion 2 · Teil 3',  2, 25),
  ('a1.1',  7, 'yI3_cpxetNE', 'Lektion 3 · Teil 1',  3, 24),
  ('a1.1',  8, 'ynarL7M0O3E', 'Lektion 3 · Teil 2',  3, 27),
  ('a1.1',  9, 'R-nhq9XTF1o', 'Lektion 3 · Teil 3',  3, 26),
  ('a1.1', 10, 's8LjoxzA9dw', 'Lektion 4 · Teil 1',  4, 30),
  ('a1.1', 11, 'NJhMjdq6fNQ', 'Lektion 4 · Teil 2',  4, 32),
  ('a1.1', 12, 'Mkr2yZEEdPQ', 'Lektion 4 · Teil 3',  4, 18),
  ('a1.1', 13, 'aqdtJPbKLLc', 'Lektion 5 · Teil 1',  5, 22),
  ('a1.1', 14, 'HJKNPuR5xCk', 'Lektion 5 · Teil 2',  5, 21),
  ('a1.1', 15, 'YwqhAByfaFw', 'Lektion 5 · Teil 3',  5, 26),
  ('a1.1', 16, 'tjdgp2fBc4g', 'Lektion 6 · Teil 1',  6, 26),
  ('a1.1', 17, 'g64jFRCA5DQ', 'Lektion 6 · Teil 2',  6, 26),
  ('a1.1', 18, 'aAUXFIsrFQg', 'Lektion 6 · Teil 3',  6, 18),
  ('a1.1', 19, '-yrvetMD3nc', 'Wortschatz A1 · Teil 1', null, 5),
  ('a1.1', 20, '4ROO6A7JIAU', 'Lektion 7 · Teil 1',  7, 29),
  ('a1.1', 21, 'rLJw_lPRSgg', 'Lektion 7 · Teil 2',  7, 27),
  ('a1.1', 22, '2dQ6CYDNcFA', 'Lektion 8 · Teil 1',  8, 31),
  ('a1.1', 23, 'yM88p8O9SKA', 'Lektion 8 · Teil 2',  8, 27),
  ('a1.1', 24, 'M_BqygNuo_k', 'Lektion 8 · Teil 3',  8, 21),
  ('a1.1', 25, 'xENVA_Smcag', 'Lektion 9 · Teil 1',  9, 24),
  ('a1.1', 26, '5sC-X6I0gzM', 'Lektion 9 · Teil 2',  9, 23),
  ('a1.1', 27, '_7LvfVD4ids', 'Lektion 10 · Teil 1', 10, 30),
  ('a1.1', 28, 'RscFhO-93PM', 'Lektion 10 · Teil 2', 10, 28),
  ('a1.1', 29, 'IdIyQsOiQBY', 'Lektion 11 · Teil 1', 11, 26),
  ('a1.1', 30, 'atnxPQ_blko', 'Lektion 11 · Teil 2', 11, 36),
  ('a1.1', 31, 'VoBuV-sPdvw', 'Lektion 12 · Teil 1', 12, 20),
  ('a1.1', 32, 'rfGi3hG0tHQ', 'Lektion 12 · Teil 2', 12, 16),
  ('a1.1', 33, 'c4WcKrlbz2U', 'Lektion 12 · Teil 3', 12, 29)
on conflict (playlist, pos) do update set
  youtube_id = excluded.youtube_id, label = excluded.label,
  lektion = excluded.lektion, minutes = excluded.minutes;

insert into public.badge_defs (code, emoji, title_ar, kind, threshold, ref, sort) values
  ('days_1',      '🌱', 'أول يوم مذاكرة',            'days',          1, null,  1),
  ('streak_3',    '🔥', '3 أيام ورا بعض',            'streak',        3, null,  2),
  ('streak_7',    '🔥', 'أسبوع كامل من غير ما تقطع', 'streak',        7, null,  3),
  ('streak_14',   '⚡', 'أسبوعين ورا بعض',           'streak',       14, null,  4),
  ('streak_30',   '🏆', 'شهر كامل ورا بعض',          'streak',       30, null,  5),
  ('hours_5',     '⏱️', '5 ساعات مذاكرة',            'hours',         5, null,  6),
  ('hours_10',    '⏱️', '10 ساعات مذاكرة',           'hours',        10, null,  7),
  ('hours_25',    '📚', '25 ساعة مذاكرة',            'hours',        25, null,  8),
  ('hours_50',    '🎓', '50 ساعة مذاكرة',            'hours',        50, null,  9),
  ('hours_100',   '💎', '100 ساعة مذاكرة',           'hours',       100, null, 10),
  ('a1_25',       '🥉', 'ربع مستوى A1',              'a1_pct',       25, null, 11),
  ('a1_50',       '🥈', 'نص مستوى A1',               'a1_pct',       50, null, 12),
  ('a1_75',       '🥇', 'تلات تربع A1',              'a1_pct',       75, null, 13),
  ('a1_100',      '🎉', 'خلصت مستوى A1',             'a1_pct',      100, null, 14),
  ('a11_half',    '📺', 'نص كورس A1.1',              'playlist_pct', 50, 'a1.1', 15),
  ('a11_done',    '🏅', 'خلصت كورس A1.1',            'playlist_pct', 100, 'a1.1', 16),
  ('busuu_50',    '📱', 'نص Busuu A1',               'busuu_pct',    50, null, 17),
  ('busuu_75',    '📱', 'تلات تربع Busuu A1',         'busuu_pct',    75, null, 18),
  ('busuu_100',   '🏆', 'خلصت Busuu A1',             'busuu_pct',   100, null, 19),
  ('anki_500',    '🧠', '500 كلمة في Anki',          'anki_cards',  500, null, 20),
  ('anki_1000',   '🧠', '1000 كلمة في Anki',         'anki_cards', 1000, null, 21),
  ('anki_2500',   '🧠', '2500 كلمة في Anki',         'anki_cards', 2500, null, 22),
  ('book_25',     '📘', 'ربع كتاب التمارين',          'book_pct',     25, null, 23),
  ('book_50',     '📘', 'نص كتاب التمارين',           'book_pct',     50, null, 24),
  ('book_100',    '📘', 'خلصت كتاب التمارين',         'book_pct',    100, null, 25),
  ('quran_first', '📖', 'أول يوم ورد',                'quran_pages',    1, null, 26),
  ('quran_7',     '🌙', 'أسبوع ورد من غير ما تقطع',   'quran_streak',   7, null, 27),
  ('quran_30',    '🌟', 'شهر ورد من غير ما تقطع',     'quran_streak',  30, null, 28),
  ('quran_100',   '📖', '100 صفحة قرآن',              'quran_pages',  100, null, 29),
  ('hifz_25',     '📗', 'ربع جزء عمّ حفظ',            'hifz_pct',      25, null, 30),
  ('hifz_50',     '📗', 'نص جزء عمّ حفظ',             'hifz_pct',      50, null, 31),
  ('hifz_75',     '📗', 'تلات تربع جزء عمّ حفظ',      'hifz_pct',      75, null, 32),
  ('hifz_100',    '🤲', 'ختمت حفظ جزء عمّ',           'hifz_pct',     100, null, 33)
on conflict (code) do update set
  emoji = excluded.emoji, title_ar = excluded.title_ar, kind = excluded.kind,
  threshold = excluded.threshold, ref = excluded.ref, sort = excluded.sort;

-- Juz' 'Amma (surahs 78-114, 564 ayat). sort = suggested order: An-Nas first, An-Naba last.
insert into public.quran_surahs (surah, name_ar, ayat, sort) values
  (78, 'النبأ', 40, 37), (79, 'النازعات', 46, 36), (80, 'عبس', 42, 35), (81, 'التكوير', 29, 34),
  (82, 'الانفطار', 19, 33), (83, 'المطففين', 36, 32), (84, 'الانشقاق', 25, 31), (85, 'البروج', 22, 30),
  (86, 'الطارق', 17, 29), (87, 'الأعلى', 19, 28), (88, 'الغاشية', 26, 27), (89, 'الفجر', 30, 26),
  (90, 'البلد', 20, 25), (91, 'الشمس', 15, 24), (92, 'الليل', 21, 23), (93, 'الضحى', 11, 22),
  (94, 'الشرح', 8, 21), (95, 'التين', 8, 20), (96, 'العلق', 19, 19), (97, 'القدر', 5, 18),
  (98, 'البينة', 8, 17), (99, 'الزلزلة', 8, 16), (100, 'العاديات', 11, 15), (101, 'القارعة', 11, 14),
  (102, 'التكاثر', 8, 13), (103, 'العصر', 3, 12), (104, 'الهمزة', 9, 11), (105, 'الفيل', 5, 10),
  (106, 'قريش', 4, 9), (107, 'الماعون', 7, 8), (108, 'الكوثر', 3, 7), (109, 'الكافرون', 6, 6),
  (110, 'النصر', 3, 5), (111, 'المسد', 5, 4), (112, 'الإخلاص', 4, 3), (113, 'الفلق', 5, 2),
  (114, 'الناس', 6, 1)
on conflict (surah) do update set name_ar = excluded.name_ar, ayat = excluded.ayat, sort = excluded.sort;

insert into public.app_settings (key, value) values
  ('reminder_times',    '{"morning": "10:00", "evening": "18:30"}'::jsonb),
  ('weekly_report_day', '"Fri"'::jsonb),
  ('busuu',             '{"start_chapter": 23, "chapters_total": 31}'::jsonb),
  ('book',              '{"pages_total": 100}'::jsonb),
  -- rough time per unit, used only for the minutes totals and the chart (shown with ≈)
  ('estimates',         '{"busuu_lesson_min": 7, "anki_card_sec": 8, "book_page_min": 10}'::jsonb)
on conflict (key) do nothing;

-- Starting point (runs only once): videos 1-19 were watched before tracking started.
do $$
begin
  if not exists (select 1 from public.app_settings where key = 'seeded_progress') then
    update public.videos set done_at = now(), done_before_tracking = true
     where playlist = 'a1.1' and pos <= 19 and done_at is null;
    insert into public.app_settings (key, value) values ('seeded_progress', 'true'::jsonb);
  end if;
end $$;

-- Give the badges already earned by the starting point (no message is sent for these).
select public.check_badges((now() at time zone 'Africa/Cairo')::date);

commit;
