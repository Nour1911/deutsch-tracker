// One-time setup of the Anki sync on this PC:
//   1. asks for the link the bot gives you with /pclink and saves it on this PC only
//   2. schedules the sync every day at 18:00 (and right after you open the PC if it was off)
//   3. puts a "زامن Anki" shortcut on the desktop
//   4. runs a first sync
// Usage (in the project folder):  node pc/setup.mjs

import { mkdir, writeFile } from 'node:fs/promises';
import { execFileSync, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { API_RE, CONFIG, DIR, TOKEN_RE } from './anki-sync.mjs';

const SCRIPT = fileURLToPath(new URL('./anki-sync.mjs', import.meta.url));
const NODE = process.execPath;
const TASK = 'Deutsch Anki Sync';

// -EncodedCommand (UTF-16) keeps Arabic text intact; plain -Command turns it into "????" on Windows PowerShell 5.1.
function ps(command) {
  const encoded = Buffer.from(command, 'utf16le').toString('base64');
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { encoding: 'utf8' });
}
const q = (s) => `'${String(s).replaceAll("'", "''")}'`; // PowerShell single-quoted string

const rl = createInterface({ input: process.stdin, output: process.stdout });
console.log('\n1) ابعت /pclink للبوت، ودوس على الكود عشان يتنسخ.');
const pasted = (await rl.question('   الصق الكود هنا ودوس Enter: ')).trim();
rl.close();

let api, k;
try {
  const u = new URL(pasted);
  const h = new URLSearchParams(u.hash.slice(1));
  api = h.get('api');
  k = h.get('k');
} catch { /* handled below */ }
if (!api || !k || !API_RE.test(api) || !TOKEN_RE.test(k)) {
  console.log('\n✗ الكود ده مش صح. ابعت /pclink للبوت تاني وانسخه كله.');
  process.exit(1);
}

await mkdir(DIR, { recursive: true });
await writeFile(CONFIG, JSON.stringify({ api, k }, null, 2), 'utf8');
// only your Windows user can read the file
ps(`icacls ${q(CONFIG)} /inheritance:r /grant:r "\${env:USERNAME}:(R,W)" | Out-Null`);
console.log(`   ✓ اتحفظ على الجهاز ده بس: ${CONFIG}`);

// 2) Task Scheduler: daily 18:00; StartWhenAvailable runs a missed 18:00 as soon as the PC is on again.
const args = `--headless ${'"' + NODE + '"'} ${'"' + SCRIPT + '"'} --auto`;
const baseTask = [
  `$action = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument ${q(args)}`,
  `$daily = New-ScheduledTaskTrigger -Daily -At 18:00`,
  `$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 10) -MultipleInstances IgnoreNew`,
];
const withLogon = [
  ...baseTask,
  `$logon = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME`,
  `$logon.Delay = 'PT2M'`,
  `Register-ScheduledTask -TaskName ${q(TASK)} -Action $action -Trigger $daily,$logon -Settings $settings -Description 'Sends Anki review counts to the Deutsch tracker bot' -Force | Out-Null`,
].join('; ');
const dailyOnly = [
  ...baseTask,
  `Register-ScheduledTask -TaskName ${q(TASK)} -Action $action -Trigger $daily -Settings $settings -Description 'Sends Anki review counts to the Deutsch tracker bot' -Force | Out-Null`,
].join('; ');
try {
  ps(withLogon);
  console.log('2) ✓ المزامنة هتشتغل كل يوم الساعة 6، وكمان بعد ما تفتح الجهاز بدقيقتين.');
} catch {
  ps(dailyOnly);
  console.log('2) ✓ المزامنة هتشتغل كل يوم الساعة 6. ولو الجهاز كان مقفول، هتشتغل أول ما يفتح.');
}

// 3) desktop shortcut for a manual sync (a problem here must not stop the setup)
try {
  createShortcut();
  console.log('3) ✓ اتعمل اختصار "زامن Anki" على سطح المكتب.');
} catch (e) {
  console.log('3) ⚠️ ماقدرتش أعمل الاختصار، بس ده مش مشكلة: المزامنة التلقائية شغالة.');
}

function createShortcut() {
  // WScript.Shell saves an ASCII name reliably; then rename it to the Arabic name.
  ps([
    `$desk = [Environment]::GetFolderPath('Desktop')`,
    `$tmp = Join-Path $desk 'Anki Sync.lnk'`,
    `$final = Join-Path $desk 'زامن Anki.lnk'`,
    `$s = (New-Object -ComObject WScript.Shell).CreateShortcut($tmp)`,
    `$s.TargetPath = ${q(NODE)}`,
    `$s.Arguments = ${q(`"${SCRIPT}" --force --pause`)}`,
    `$s.WorkingDirectory = ${q(DIR)}`,
    `$s.Description = 'Sync Anki reviews to the Deutsch tracker bot'`,
    `$s.Save()`,
    `if (Test-Path -LiteralPath $final) { Remove-Item -LiteralPath $final }`,
    `Rename-Item -LiteralPath $tmp -NewName 'زامن Anki.lnk'`,
  ].join('; '));
}

// 4) first sync
console.log('4) أول مزامنة ...\n');
const r = spawnSync(NODE, [SCRIPT, '--force'], { stdio: 'inherit' });
console.log(r.status === 0 ? '\n✓ خلصنا. هتلاقي رسالة من البوت لو فيه مراجعات جديدة النهارده.' : '\n✗ أول مزامنة ماكملتش، ابعت الكلام اللي فوق لـ Claude.');
process.exit(r.status ?? 1);
