/**
 * winalert.mjs - Windows desktop alerts under a name Windows really knows.
 *
 * SELF-CONTAINED ON PURPOSE: node built-ins only, no import from the rest of
 * session-sync, so the module can move to a shared alert component later.
 * What gets alerted, when, the config keys and the logging policy all live in
 * the callers (notify.mjs, sync.mjs, cli.mjs).
 *
 * WHY NOT `HKCU:` FROM POWERSHELL
 * The Claude desktop app is an MSIX package. A registry write it makes through
 * the normal API (the `HKCU:` drive, reg.exe, Node) lands in the package's
 * PRIVATE copy of the registry, which Windows' notification system never
 * reads. A name registered that way is silently unknown to Windows, and an
 * alert sent under it is lost. The CIM class StdRegProv (namespace
 * root/default) is executed by the WMI service, outside the package, so it
 * reads and writes the REAL registry. Both functions here go through it:
 * register writes with CreateKey/SetStringValue and only reports success after
 * GetStringValue returns the same values from the real registry; show asks
 * GetStringValue whether the id is registered there before using it.
 *
 * Exports:
 *   registerSender({ id, name, icon }, deps)  -> { ok, reason }   (synchronous, bounded by a timeout)
 *   showAlert({ id, appName, icon, title, text, tag, persist, logFile }, deps)
 *        -> Promise<{ shown, as, reason }>    ("as" is the name it was shown under)
 *   unregisterSender({ id }, deps)            -> { ok, reason }
 *   psArgs(script)                            the argv used to run a script (encoded, so no quoting issues)
 *   REGISTER_TIMEOUT_MS, SHOW_TIMEOUT_MS, POWERSHELL_APP_ID
 */

import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, statSync, readFileSync, writeFileSync } from 'node:fs';
import { platform } from 'node:os';

export const REGISTER_TIMEOUT_MS = 5000;
export const SHOW_TIMEOUT_MS = 20000;
/** Windows PowerShell's own sender: always known to Windows. Used as the fallback. */
export const POWERSHELL_APP_ID = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe';

/** Windows PowerShell argv for a script: -EncodedCommand (UTF-16LE base64) avoids every quoting problem. */
export function psArgs(script) {
  return ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')];
}

// Shared head of both scripts: the HKCU\Software\Classes hive as the real registry names it (HKU\<SID>_Classes).
const REG_HEAD = String.raw`
$ErrorActionPreference = 'Stop'
$hive = [uint32]2147483651
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$sub = $sid + '_Classes\AppUserModelId\' + $env:SS_ID
function Reg([string]$m, [hashtable]$a) { Invoke-CimMethod -Namespace root/default -ClassName StdRegProv -MethodName $m -Arguments $a }
function RegGet([string]$n) {
  $g = Reg 'GetStringValue' @{ hDefKey = $hive; sSubKeyName = $sub; sValueName = $n }
  if ($g.ReturnValue -eq 0) { return [string]$g.sValue } else { return $null }
}
`;

export const REGISTER_SCRIPT = REG_HEAD + String.raw`
$r = Reg 'CreateKey' @{ hDefKey = $hive; sSubKeyName = $sub }
if ($r.ReturnValue -ne 0) { throw ('CreateKey returned ' + $r.ReturnValue) }
$r = Reg 'SetStringValue' @{ hDefKey = $hive; sSubKeyName = $sub; sValueName = 'DisplayName'; sValue = $env:SS_NAME }
if ($r.ReturnValue -ne 0) { throw ('SetStringValue DisplayName returned ' + $r.ReturnValue) }
if ($env:SS_ICON) {
  $r = Reg 'SetStringValue' @{ hDefKey = $hive; sSubKeyName = $sub; sValueName = 'IconUri'; sValue = $env:SS_ICON }
  if ($r.ReturnValue -ne 0) { throw ('SetStringValue IconUri returned ' + $r.ReturnValue) }
} else {
  [void](Reg 'DeleteValue' @{ hDefKey = $hive; sSubKeyName = $sub; sValueName = 'IconUri' })
}
$name = RegGet 'DisplayName'
if ($name -ne $env:SS_NAME) { throw 'the name did not read back from the real registry' }
if ($env:SS_ICON -and (RegGet 'IconUri') -ne $env:SS_ICON) { throw 'the icon did not read back from the real registry' }
Write-Output ('REGISTERED ' + $env:SS_ID)
`;

export const UNREGISTER_SCRIPT = REG_HEAD + String.raw`
$r = Reg 'DeleteKey' @{ hDefKey = $hive; sSubKeyName = $sub }
if ($r.ReturnValue -ne 0 -and $r.ReturnValue -ne 2) { throw ('DeleteKey returned ' + $r.ReturnValue) }
if ($null -ne (RegGet 'DisplayName')) { throw 'the key is still in the real registry' }
Write-Output ('UNREGISTERED ' + $env:SS_ID)
`;

export const SHOW_SCRIPT = REG_HEAD + String.raw`
$ErrorActionPreference = 'Stop'
$title = [string]$env:SS_TITLE
function Say([string]$m) {
  if ($env:SS_LOG) {
    try { [System.IO.File]::AppendAllText($env:SS_LOG, [DateTime]::UtcNow.ToString('o') + '  alert ' + $m + [Environment]::NewLine) } catch { }
  }
}
function Short([string]$s) { if ($s.Length -gt 70) { return $s.Substring(0, 67) + '...' } else { return $s } }
$reasons = @()
try {
  [void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
  [void][Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]
  $own = $false
  try {
    if ($null -ne (RegGet 'DisplayName')) { $own = $true } else { $reasons += ($env:SS_APP + ': not registered in the real registry') }
  } catch { $reasons += ($env:SS_APP + ': the registry check failed: ' + $_.Exception.Message) }
  $senders = @()
  if ($own) { $senders += @{ Name = $env:SS_APP; Id = $env:SS_ID; Prefix = '' } }
  $senders += @{ Name = 'PowerShell'; Id = $env:SS_FALLBACK_ID; Prefix = ($env:SS_APP + ': ') }
  foreach ($s in $senders) {
    try {
      $e = [System.Security.SecurityElement]
      $xml = New-Object Windows.Data.Xml.Dom.XmlDocument
      $scn = ''; $act = ''
      # urgent: the only kind Windows lets through over a full-screen app (plain and reminder alerts are held back). Exactly one button.
      if ($env:SS_URGENT -eq '1') { $scn = ' scenario="urgent" duration="long"'; $act = '<actions><action content="Got it" arguments="dismiss" activationType="system"/></actions>' }
      elseif ($env:SS_PERSIST -eq '1') { $scn = ' scenario="reminder"'; $act = '<actions><action content="Dismiss" arguments="dismiss" activationType="system"/></actions>' }
      $xml.LoadXml('<toast' + $scn + '><visual><binding template="ToastGeneric"><text>' + $e::Escape($s.Prefix + $title) + '</text><text>' + $e::Escape([string]$env:SS_TEXT) + '</text></binding></visual>' + $act + '</toast>')
      $t = New-Object Windows.UI.Notifications.ToastNotification $xml
      if ($env:SS_TAG) { $t.Tag = [string]$env:SS_TAG }
      $n = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($s.Id)
      $st = ''
      try { $st = [string]$n.Setting } catch { }
      # A newly registered sender reads an empty Setting until its first alert was shown: empty is not "blocked".
      if ($s.Prefix) { if ($st -ne 'Enabled') { throw ('Windows blocks this sender: ' + $st) } }
      elseif ($st -and $st -ne 'Enabled') { throw ('Windows blocks this sender: ' + $st) }
      $n.Show($t)
      Say ('shown as ' + $s.Name + ': ' + (Short $title))
      Write-Output ('SHOWN ' + $s.Name)
      exit 0
    } catch { $reasons += ($s.Name + ': ' + $_.Exception.Message) }
  }
} catch { $reasons += $_.Exception.Message }
$why = ($reasons -join '; ')
Say ('NOT shown (' + $why + '): ' + (Short $title))
Write-Output ('NOT_SHOWN ' + $why)
exit 1
`;

function noWindow(extra = {}) {
  return { windowsHide: true, ...extra };
}

/**
 * Write a sender into the REAL registry and read it back there.
 * ok:true only when PowerShell exited 0 AND printed the REGISTERED line, which
 * the script emits only after GetStringValue (outside the package) returned the
 * same name (and icon) it wrote. Never throws; bounded by `timeoutMs`.
 * @param {{id: string, name: string, icon?: string|null}} s
 * @param {{spawnFn?: Function, platformFn?: Function, timeoutMs?: number}} deps  test-only injection points
 */
export function registerSender({ id, name, icon = null }, { spawnFn = spawnSync, platformFn = platform, timeoutMs = REGISTER_TIMEOUT_MS } = {}) {
  return runRegistry(REGISTER_SCRIPT, 'REGISTERED', { id, name, icon }, { spawnFn, platformFn, timeoutMs });
}

/** Remove the sender from the REAL registry (the undo of registerSender). */
export function unregisterSender({ id }, { spawnFn = spawnSync, platformFn = platform, timeoutMs = REGISTER_TIMEOUT_MS } = {}) {
  return runRegistry(UNREGISTER_SCRIPT, 'UNREGISTERED', { id, name: '', icon: null }, { spawnFn, platformFn, timeoutMs });
}

function runRegistry(script, token, { id, name, icon }, { spawnFn, platformFn, timeoutMs }) {
  if (platformFn() !== 'win32') return { ok: false, reason: 'not Windows' };
  try {
    const r = spawnFn('powershell', psArgs(script), noWindow({
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
      encoding: 'utf8',
      env: { ...process.env, SS_ID: String(id), SS_NAME: String(name ?? ''), SS_ICON: icon ? String(icon) : '' },
    }));
    // A timeout surfaces as r.error (ETIMEDOUT) with a null status.
    if (!r) return { ok: false, reason: 'no result' };
    if (r.error) return { ok: false, reason: r.error.code === 'ETIMEDOUT' ? 'timed out' : `could not run PowerShell: ${r.error.message}` };
    const out = String(r.stdout ?? '');
    if (r.status === 0 && out.includes(`${token} ${id}`)) return { ok: true, reason: '' };
    const tail = `${String(r.stderr ?? '').trim()} ${out.trim()}`.trim().split(/\r?\n/)[0].slice(0, 200);
    return { ok: false, reason: `exit ${r.status}${tail ? `: ${tail}` : ''}` };
  } catch (e) { return { ok: false, reason: `could not run PowerShell: ${e?.message ?? e}` }; }
}

/**
 * Show one alert. If `id` is in the real registry it is sent under `appName`;
 * otherwise as Windows PowerShell with `appName: ` in front of the title, so it
 * is never lost to an unknown name. `logFile` (optional) gets one line from the
 * PowerShell child itself saying shown-as or not-shown-and-why, so the outcome
 * is recorded even when the caller exits before the child does.
 * The returned promise resolves when the child ends; callers may ignore it.
 * Never throws and never rejects.
 * `urgent` marks an alert the user must act on: scenario="urgent", long, one button. Windows shows only these over a full-screen app,
 * and asks the user once, on the first one from a new id, whether to allow important notifications (we never write that setting).
 * @param {{id: string, appName: string, icon?: string, title: string, text: string, tag?: string, persist?: boolean, urgent?: boolean, logFile?: string}} a
 * @param {{spawnFn?: Function, platformFn?: Function, timeoutMs?: number}} deps
 * @returns {Promise<{shown: boolean, as: string|null, reason: string}>}
 */
export function showAlert({ id, appName, icon = '', title, text, tag = '', persist = false, urgent = false, logFile = '' }, { spawnFn = spawn, platformFn = platform, timeoutMs = SHOW_TIMEOUT_MS } = {}) {
  const fail = (reason) => Promise.resolve({ shown: false, as: null, reason });
  if (platformFn() !== 'win32') return fail('not Windows');
  try {
    const env = {
      ...process.env,
      SS_ID: String(id), SS_APP: String(appName), SS_ICON: icon ? String(icon) : '', SS_TITLE: String(title), SS_TEXT: String(text),
      SS_TAG: String(tag).slice(0, 64), SS_PERSIST: persist ? '1' : '0', SS_URGENT: urgent ? '1' : '0', SS_LOG: logFile ? String(logFile) : '', SS_FALLBACK_ID: POWERSHELL_APP_ID,
    };
    // Not detached: a detached powershell.exe ignores windowsHide and shows a console. Windows does not kill children with the parent.
    const c = spawnFn('powershell', psArgs(SHOW_SCRIPT), noWindow({ stdio: ['ignore', 'pipe', 'ignore'], env }));
    return new Promise((resolve) => {
      let out = '';
      let done = false;
      const end = (v) => { if (!done) { done = true; clearTimeout(timer); resolve(v); } };
      const timer = setTimeout(() => { try { c.kill?.(); } catch { /* gone */ } end({ shown: false, as: null, reason: 'timed out' }); }, timeoutMs);
      timer.unref?.();
      c.stdout?.on?.('data', (d) => { out += d; });
      c.on?.('error', (e) => {
        if (logFile) appendLine(logFile, `alert NOT shown (could not start PowerShell: ${e?.message ?? e}): ${String(title).slice(0, 70)}`);
        end({ shown: false, as: null, reason: `could not start PowerShell: ${e?.message ?? e}` });
      });
      c.on?.('close', () => {
        const m = /^SHOWN (.+)/m.exec(out);
        if (m) return end({ shown: true, as: m[1].trim(), reason: '' });
        const w = /^NOT_SHOWN (.*)/m.exec(out);
        end({ shown: false, as: null, reason: w ? w[1].trim() : 'PowerShell gave no answer' });
      });
      c.unref?.();
    });
  } catch (e) { return fail(`could not start PowerShell: ${e?.message ?? e}`); }
}

/** One line to a small log, trimmed to its newest ~100 KB when it passes 200 KB. Never throws. */
export function appendLine(file, line, { now = () => new Date() } = {}) {
  try {
    try {
      if (statSync(file).size > 200 * 1024) {
        const t = readFileSync(file, 'utf8');
        writeFileSync(file, t.slice(t.length - 100 * 1024).replace(/^[^\n]*\n/, ''));
      }
    } catch { /* no file yet */ }
    appendFileSync(file, `${now().toISOString()}  ${line}\n`);
  } catch { /* a log line is never worth a failure */ }
}
