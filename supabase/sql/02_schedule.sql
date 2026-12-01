-- Deutsch tracker: run the bot's reminder check every 15 minutes.
--
-- Before running this file, create two Vault secrets ONCE in the SQL Editor
-- (replace the values; never commit them):
--   select vault.create_secret('https://<project-ref>.supabase.co', 'project_url');
--   select vault.create_secret('<same value as the CRON_SECRET function secret>', 'bot_cron_secret');
--
-- The bot itself decides (in Cairo time) whether a reminder is due, so this
-- schedule keeps working when Egypt switches to/from summer time.

create extension if not exists pg_cron;
create extension if not exists pg_net with schema extensions;

select cron.unschedule(jobid) from cron.job where jobname = 'deutsch-bot-tick';

select cron.schedule(
  'deutsch-bot-tick',
  '*/15 * * * *',
  $$
  select net.http_post(
    url     := (select decrypted_secret from vault.decrypted_secrets where name = 'project_url')
               || '/functions/v1/bot/tick',
    headers := jsonb_build_object(
                 'Content-Type', 'application/json',
                 'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'bot_cron_secret')),
    body    := '{}'::jsonb
  );
  $$
);
