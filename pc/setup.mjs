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

// 2) Task Scheduler: a hidden check every minute while you're signed in. It only opens Anki
//    when you press "🔄 زامن Anki" in the bot, or once a day after 18:00.
registerTask();
console.log('2) ✓ الكمبيوتر هيزامن لما تدوس "🔄 زامن Anki" في البوت، وكل يوم بعد الساعة 6 لوحده.');

function registerTask() {
  const args = `--headless "${NODE}" "${SCRIPT}" --auto`;
  ps([
    `$action = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument ${q(args)}`,
    `$every = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 1)`,
    `$logon = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME`,
    `$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 10) -MultipleInstances IgnoreNew`,
    `Register-ScheduledTask -TaskName ${q(TASK)} -Action $action -Trigger $every,$logon -Settings $settings -Description 'Deutsch tracker: checks every minute whether to sync Anki' -Force | Out-Null`,
  ].join('; '));
}

// 3) desktop shortcut for a manual sync (a problem here must not stop the setup)
try {
  createShortcut();
  console.log('3) ✓ اتعمل اختصار "زامن Anki" على سطح المكتب.');
} catch (e) {
  console.log('3) ⚠️ ماقدرتش أعمل الاختصار، بس ده مش مشكلة: المزامنة التلقائية شغالة.');
}

function createShortcut() {
  // On the desktop and in the Start menu (so Windows search finds it), with Anki's icon.
  // WScript.Shell saves an ASCII name reliably; then rename it to the Arabic name.
  const icon = `${process.env.LOCALAPPDATA}\\Programs\\Anki\\anki.exe,0`;
  for (const folder of ['Desktop', 'Programs']) {
    ps([
      `$folder = [Environment]::GetFolderPath('${folder}')`,
      `$tmp = Join-Path $folder 'Anki Sync.lnk'`,
      `$final = Join-Path $folder 'زامن Anki.lnk'`,
      `$s = (New-Object -ComObject WScript.Shell).CreateShortcut($tmp)`,
      `$s.TargetPath = ${q(NODE)}`,
      `$s.Arguments = ${q(`"${SCRIPT}" --force --pause`)}`,
      `$s.WorkingDirectory = ${q(DIR)}`,
      `$s.IconLocation = ${q(icon)}`,
      `$s.Description = 'Sync Anki reviews to the Deutsch tracker bot'`,
      `$s.Save()`,
      `if (Test-Path -LiteralPath $final) { Remove-Item -LiteralPath $final }`,
      `Rename-Item -LiteralPath $tmp -NewName 'زامن Anki.lnk'`,
    ].join('; '));
  }
}

// 4) first sync
console.log('4) أول مزامنة ...\n');
const r = spawnSync(NODE, [SCRIPT, '--force'], { stdio: 'inherit' });
console.log(r.status === 0 ? '\n✓ خلصنا. هتلاقي رسالة من البوت لو فيه مراجعات جديدة النهارده.' : '\n✗ أول مزامنة ماكملتش، ابعت الكلام اللي فوق لـ Claude.');
process.exit(r.status ?? 1);
