// Supabase Edge Function entry point (Deno). All logic lives in app.ts.
//
// Secrets to set in Supabase (Edge Functions -> Secrets):
//   TELEGRAM_BOT_TOKEN  from @BotFather
//   CRON_SECRET         a long random value (also stored in Vault for the cron job)
//   OWNER_CHAT_ID       your Telegram chat id (the bot tells you on /start)
//   DASHBOARD_URL       the GitHub Pages address of the dashboard
// SUPABASE_URL and the secret API key are provided by Supabase automatically.

import { createClient } from 'npm:@supabase/supabase-js@2';
import { handle } from './app.ts';
import { telegramClient } from './telegram.ts';

const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? '';

function serverKey(): string {
  const keys = Deno.env.get('SUPABASE_SECRET_KEYS');
  if (keys) {
    try {
      const parsed = JSON.parse(keys);
      if (parsed?.default) return parsed.default;
    } catch { /* fall through to the legacy key */ }
  }
  const legacy = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (legacy) return legacy;
  throw new Error('No Supabase secret key in the environment');
}

const db = createClient(supabaseUrl, serverKey(), {
  auth: { persistSession: false, autoRefreshToken: false },
});

const botToken = Deno.env.get('TELEGRAM_BOT_TOKEN') ?? '';

const deps = {
  rpc: async (fn: string, args: Record<string, unknown> = {}) => {
    const { data, error } = await db.rpc(fn, args);
    if (error) throw new Error(`rpc ${fn}: ${error.message}`);
    return data;
  },
  tg: telegramClient(botToken),
  env: {
    botToken,
    ownerChatId: Deno.env.get('OWNER_CHAT_ID')?.trim() || null,
    cronSecret: Deno.env.get('CRON_SECRET')?.trim() ?? '',
    dashboardUrl: Deno.env.get('DASHBOARD_URL')?.trim() || null,
    functionUrl: `${supabaseUrl}/functions/v1/bot`,
  },
  now: () => new Date(),
  log: (...args: unknown[]) => console.error(...args),
};

Deno.serve((req) => handle(req, deps));
