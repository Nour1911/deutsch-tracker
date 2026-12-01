# Deutsch Tracker 🇩🇪

بوت تليجرام وداشبورد لمتابعة رحلتي في تعلّم الألماني (مستوى A1).

- **البوت:** بيفكّرني الساعة 10 الصبح و6:30 بالليل، وبيسجّل مذاكرتي، وبيبعت تقرير كل جمعة.
- **الداشبورد:** نسبة A1، وسلسلة الأيام 🔥، ومهام النهارده، ورسم بياني لآخر 4 أسابيع، وفيديوهات الكورس، والأوسمة.

| النوع | بيتسجّل إزاي |
|---|---|
| 📺 كورس اليوتيوب | بالفيديو. دقايقه بتتحسب لوحدها |
| 📱 Busuu | بالفصل (31 فصل) والدروس. عدد دروس الفصل بيتسأل مرة في أوله |
| 🧠 Anki | بعدد الكلمات اللي راجعتها |
| 📘 كتاب Menschen (التمارين) | برقم الصفحة اللي وصلتلها (من 100) |
| 📖 قصص وفيديوهات | بالدقايق |

وقت Busuu وAnki والكتاب تقريبي، والإعدادات بتاعته في `app_settings.estimates`.

## إزاي شغال

| الجزء | المكان |
|---|---|
| قاعدة البيانات + التذكيرات (Cron) | Supabase Postgres — `supabase/sql/` |
| البوت + API الداشبورد | Supabase Edge Function اسمها `bot` — `supabase/functions/bot/` |
| الداشبورد | صفحة ثابتة على GitHub Pages — `docs/` |

## الأمان

- **مفيش ولا مفتاح أو توكن في الريبو.** كل الأسرار في Supabase: في Edge Function Secrets وفي Vault.
- كل الجداول عليها Row Level Security ومن غير أي policy، يعني المفتاح العام مايقدرش يقرا أو يكتب أي حاجة. الـ Edge Function بس هي اللي بتوصل للبيانات.
- البوت بيرد على صاحبه بس (`OWNER_CHAT_ID`)، وأي طلب جاي من تليجرام بيتأكد منه بـ secret token.
- الداشبورد بيتفتح بلينك شخصي من البوت (`/dashboard`). الجزء السري اللي بعد `#` مابيتبعتش لـ GitHub، ولو اتسرّب ابعت `/newlink`.
- قبل أي رفع: `npm run check-secrets`.

## الأسرار المطلوبة في Supabase (Edge Functions → Secrets)

| الاسم | القيمة |
|---|---|
| `TELEGRAM_BOT_TOKEN` | من @BotFather |
| `CRON_SECRET` | قيمة عشوائية طويلة، ونفس القيمة تتحط في Vault باسم `bot_cron_secret` |
| `OWNER_CHAT_ID` | البوت بيقولهولك لما تبعتله `/start` |
| `DASHBOARD_URL` | لينك GitHub Pages بتاع الداشبورد |

## التشغيل على الجهاز

```powershell
npm install
npm test               # اختبارات على Postgres حقيقي (PGlite) وتليجرام وهمي
npm run dev            # معاينة الداشبورد على 127.0.0.1 ببيانات تجريبية
npm run check-secrets
```

## النشر

**الترتيب مهم:**
1. شغّل `supabase/sql/01_schema.sql` في SQL Editor. ينفع تشغّله أكتر من مرة، وكل مرة بيرقّي قاعدة البيانات من غير ما يمسح حاجة.
2. انشر الـ Edge Function.
3. ارفع الداشبورد.

```powershell
# npx.cmd (not npx) works even when PowerShell blocks scripts
npx.cmd supabase@3.5.0 login
npx.cmd supabase@3.5.0 functions deploy bot --remote=<project-ref> --use-api --no-verify-jwt
```

بعدها افتح مرة واحدة `https://<project-ref>.supabase.co/functions/v1/bot/setup?secret=<CRON_SECRET>`، عشان يتظبط الـ webhook وقايمة الأوامر.
