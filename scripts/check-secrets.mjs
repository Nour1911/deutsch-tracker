// Scans the project for anything that must never reach a public repo:
// tokens, API keys, real Supabase project URLs, private keys, personal emails.
// Usage: npm run check-secrets   (exit code 1 if something is found)

import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const SKIP_DIRS = new Set(['node_modules', '.git', '.playwright-cli', '.temp', '.branches']);
const TEXT_EXT = /\.(m?js|ts|json|sql|toml|md|html|css|txt|ya?ml|env.*|gitignore)$/i;

const RULES = [
  ['Telegram bot token', /\b\d{8,11}:[A-Za-z0-9_-]{35}\b/],
  ['Supabase API key', /\bsb_(secret|publishable)_[A-Za-z0-9_-]{10,}/],
  ['JWT / legacy Supabase key', /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
  ['Real Supabase project URL', /\b[a-z0-9]{20}\.supabase\.co\b/],
  ['Google / Gemini API key', /\bAIza[0-9A-Za-z_-]{35}\b/],
  ['Anthropic API key', /\bsk-ant-[A-Za-z0-9_-]{10,}/],
  ['OpenAI-style key', /\bsk-[A-Za-z0-9]{32,}\b/],
  ['Private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['Postgres URL with password', /postgres(ql)?:\/\/[^:\s/]+:[^@\s]+@/],
  ['GitHub token', /\b(ghp|gho|ghs|github_pat)_[A-Za-z0-9_]{20,}/],
];
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const EMAIL_OK = /(@users\.noreply\.github\.com|@example\.(com|org)|@anthropic\.com)$/i;
// Obvious placeholders and test values are fine.
const FAKE = /(example|test|dev|not-?real|placeholder|<[^>]+>)/i;

async function* walk(dir) {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) yield* walk(join(dir, e.name));
    } else if (TEXT_EXT.test(e.name) || e.name.startsWith('.env')) {
      yield join(dir, e.name);
    }
  }
}

const findings = [];
for await (const file of walk(root)) {
  const rel = relative(root, file).replaceAll('\\', '/');
  if (rel === 'package-lock.json') continue;
  const lines = (await readFile(file, 'utf8')).split(/\r?\n/);
  lines.forEach((line, i) => {
    for (const [name, re] of RULES) {
      const m = line.match(re);
      if (m && !FAKE.test(m[0])) findings.push(`${rel}:${i + 1}  ${name}`);
    }
    for (const m of line.match(EMAIL) ?? []) {
      if (!EMAIL_OK.test(m)) findings.push(`${rel}:${i + 1}  Email address (${m.replace(/^(.).*(@.*)$/, '$1***$2')})`);
    }
  });
  if (/^\.env/.test(rel.split('/').pop())) findings.push(`${rel}  .env file inside the project`);
}

if (findings.length) {
  console.log('✗ Possible secrets or personal data found:');
  for (const f of findings) console.log('  ' + f);
  process.exit(1);
}
console.log('✓ No secrets, keys, project URLs or personal emails found.');
