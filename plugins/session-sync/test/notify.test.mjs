/**
 * registerWindowsSender() must be BOUNDED and NON-FATAL.
 *
 * It is the one deliberately synchronous PowerShell call in the plugin, and it
 * runs inside the hook-invoked process BEFORE the background hand-off. With no
 * timeout, a powershell.exe that hangs (AV intercepting a fresh launch, an
 * environment where -ExecutionPolicy Bypass still prompts) blocks the hook
 * until its own timeout with zero backup happening — and because the caller
 * only writes its "already done" marker on success, the hang repeats on every
 * subsequent push and pull. All this call buys is the toast reading
 * "Claude Session Sync" instead of "Windows PowerShell"; branding must never
 * cost a backup.
 *
 * The real call is never made here: spawnFn/platformFn are injected, so no
 * registry is touched (an HKCU write is a real change to the machine running
 * the tests, not something a suite should do as a side effect) and the cases
 * below run identically on any platform.
 */

import './sandbox-env.mjs';   // must stay the first import: a run without --import must still never touch ~/.claude/session-sync (guard: sandbox.test.mjs)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerWindowsSender, REGISTER_TIMEOUT_MS, ensureSender, notify, SENDER_ID, DEFAULT_SENDER_NAME, REGISTER_RETRY_MS } from '../lib/notify.mjs';
import { REGISTER_SCRIPT, SHOW_SCRIPT, showAlert, psArgs, POWERSHELL_APP_ID } from '../lib/winalert.mjs';

const REG_OK = { status: 0, stdout: `REGISTERED ${SENDER_ID}\n` };
const decode = (args) => Buffer.from(args[args.length - 1], 'base64').toString('utf16le');

const win32 = () => 'win32';

test('the PowerShell call is given a finite timeout — a hung shell cannot block session start forever', () => {
  let opts = null;
  const spawnFn = (_cmd, _args, o) => { opts = o; return REG_OK; };

  assert.equal(registerWindowsSender('Claude Session Sync', null, { spawnFn, platformFn: win32 }), true);
  assert.ok(Number.isFinite(opts.timeout) && opts.timeout > 0,
    'spawnSync must be passed a timeout; without one a hung powershell.exe blocks the hook indefinitely');
  assert.ok(opts.timeout <= 30000, `${opts.timeout}ms is too long to block a session start on cosmetic branding`);
  assert.equal(opts.timeout, REGISTER_TIMEOUT_MS);
  assert.equal(opts.windowsHide, true, 'and it must still not flash a console window');
});

test('a TIMED-OUT PowerShell is non-fatal: returns false, does not throw', () => {
  // Exactly what spawnSync returns when it kills a child on timeout.
  const timedOut = () => ({ error: Object.assign(new Error('spawnSync powershell ETIMEDOUT'), { code: 'ETIMEDOUT' }), status: null, signal: 'SIGKILL' });

  let result;
  assert.doesNotThrow(() => { result = registerWindowsSender('x', null, { spawnFn: timedOut, platformFn: win32 }); },
    'a hung registration must never propagate an error into the sync path');
  assert.equal(result, false,
    'a timeout must report failure so the caller does NOT write its one-time marker — branding retries later instead of being disabled forever');
});

test('a THROWING spawn (no powershell on PATH, locked-down host) is non-fatal too', () => {
  const boom = () => { throw new Error('spawnSync powershell ENOENT'); };
  let result;
  assert.doesNotThrow(() => { result = registerWindowsSender('x', null, { spawnFn: boom, platformFn: win32 }); });
  assert.equal(result, false);
});

test('a non-zero exit reports failure rather than a false success', () => {
  const failed = () => ({ status: 1, stderr: 'Access to the registry key is denied.' });
  assert.equal(registerWindowsSender('x', null, { spawnFn: failed, platformFn: win32 }), false);
});

test('off Windows it is a no-op and spawns nothing at all', () => {
  let calls = 0;
  const spawnFn = () => { calls++; return REG_OK; };
  assert.equal(registerWindowsSender('x', null, { spawnFn, platformFn: () => 'darwin' }), false);
  assert.equal(calls, 0, 'there is no HKCU to write on macOS or Linux — do not launch anything');
});

// ---- the real-registry rules ---------------------------------------------------------------------------------------------

test('exit 0 without the REGISTERED line is NOT a success: a key that exists only in the private copy never reads back', () => {
  // This is what the old code treated as success. The new script prints REGISTERED only after the name read back from the real registry.
  const silent = () => ({ status: 0, stdout: '' });
  assert.equal(registerWindowsSender('x', null, { spawnFn: silent, platformFn: win32 }), false);
});

test('the register script writes and reads back through StdRegProv, never the HKCU: drive', () => {
  assert.match(REGISTER_SCRIPT, /StdRegProv/);
  assert.match(REGISTER_SCRIPT, /GetStringValue/);
  assert.match(REGISTER_SCRIPT, /_Classes\\AppUserModelId/);
  assert.doesNotMatch(REGISTER_SCRIPT, /HKCU:/);
  assert.doesNotMatch(SHOW_SCRIPT, /Test-Path/);
});

test('the id, name and icon travel in the environment, not in the script text (no quoting hazards)', () => {
  let env = null; let args = null;
  const spawnFn = (_c, a, o) => { args = a; env = o.env; return REG_OK; };
  registerWindowsSender('Name "with" quotes', 'C:/x y/icon.ico', { spawnFn, platformFn: win32 });
  assert.equal(env.SS_NAME, 'Name "with" quotes');
  assert.equal(env.SS_ICON, 'C:/x y/icon.ico');
  assert.equal(env.SS_ID, SENDER_ID);
  assert.equal(decode(args), REGISTER_SCRIPT);
});

// ---- ensureSender: the marker ---------------------------------------------------------------------------------------------

function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), 'ss-notify-'));
  const icon = join(dir, 'plugin-icon.ico');
  writeFileSync(icon, 'icon-bytes');
  return { dir, stateDir: join(dir, 'state'), markerFile: join(dir, 'state', 'sender-registered.json'), icon };
}

test('ensureSender registers once, copies the icon to the state folder, and the second call is current', () => {
  const s = sandbox();
  const calls = [];
  const registerFn = (name, icon) => { calls.push({ name, icon }); return { ok: true, reason: '' }; };
  const o = { stateDir: s.stateDir, markerFile: s.markerFile, name: 'Claude Session Sync', defaultIcon: s.icon };
  assert.equal(ensureSender(o, { platformFn: win32, registerFn }).action, 'registered');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].icon, join(s.stateDir, 'sender-icon.ico'), 'the registry points at the state folder, not the plugin folder');
  assert.equal(readFileSync(calls[0].icon, 'utf8'), 'icon-bytes');
  assert.equal(ensureSender(o, { platformFn: win32, registerFn }).action, 'current');
  assert.equal(calls.length, 1);
});

test('the OLD text marker (a bare timestamp) registers again', () => {
  const s = sandbox();
  writeFileSync(join(s.dir, 'old.txt'), '2026-09-08T10:00:00.000Z');
  let n = 0;
  const registerFn = () => { n++; return { ok: true, reason: '' }; };
  const mk = join(s.dir, 'old.txt');
  assert.equal(ensureSender({ stateDir: s.stateDir, markerFile: mk, defaultIcon: s.icon }, { platformFn: win32, registerFn }).action, 'registered');
  assert.equal(n, 1);
  assert.match(readFileSync(mk, 'utf8'), /"ok":true/, 'and the marker is now JSON saying what was registered');
});

test('a changed name or a changed icon file registers again', () => {
  const s = sandbox();
  let n = 0;
  const registerFn = () => { n++; return { ok: true, reason: '' }; };
  const base = { stateDir: s.stateDir, markerFile: s.markerFile, defaultIcon: s.icon };
  ensureSender({ ...base, name: 'A' }, { platformFn: win32, registerFn });
  assert.equal(ensureSender({ ...base, name: 'A' }, { platformFn: win32, registerFn }).action, 'current');
  assert.equal(ensureSender({ ...base, name: 'B' }, { platformFn: win32, registerFn }).action, 'registered');
  writeFileSync(s.icon, 'a different, longer icon');
  assert.equal(ensureSender({ ...base, name: 'B' }, { platformFn: win32, registerFn }).action, 'registered');
  assert.equal(n, 3);
});

test('after a failed registration it holds for an hour, then tries again', () => {
  const s = sandbox();
  let n = 0;
  const registerFn = () => { n++; return { ok: false, reason: 'timed out' }; };
  const o = { stateDir: s.stateDir, markerFile: s.markerFile, defaultIcon: s.icon };
  let t = Date.parse('2026-12-20T10:00:00Z');
  const now = () => t;
  assert.equal(ensureSender(o, { platformFn: win32, registerFn, now }).action, 'failed');
  t += 30 * 60 * 1000;
  assert.equal(ensureSender(o, { platformFn: win32, registerFn, now }).action, 'held');
  assert.equal(n, 1);
  t += REGISTER_RETRY_MS;
  assert.equal(ensureSender(o, { platformFn: win32, registerFn, now }).action, 'failed');
  assert.equal(n, 2);
});

test('ensureSender off Windows does nothing', () => {
  const s = sandbox();
  const r = ensureSender({ stateDir: s.stateDir, markerFile: s.markerFile }, { platformFn: () => 'darwin', registerFn: () => { throw new Error('no'); } });
  assert.equal(r.action, 'skipped');
  assert.equal(existsSync(s.markerFile), false);
});

// ---- showing: the fallback name -------------------------------------------------------------------------------------------

function fakeChild(stdout) {
  const handlers = {};
  const c = {
    stdout: { on: (e, f) => { handlers['out'] = f; } },
    on: (e, f) => { handlers[e] = f; },
    unref() {}, kill() {},
  };
  setImmediate(() => { handlers.out?.(stdout); handlers.close?.(0); });
  return c;
}

test('showAlert: the show script falls back to PowerShell\'s own name with the display name in front of the title', async () => {
  let env = null; let args = null;
  const spawnFn = (_c, a, o) => { args = a; env = o.env; return fakeChild('SHOWN PowerShell\n'); };
  const r = await showAlert({ id: SENDER_ID, appName: 'Claude Session Sync', title: 'T', text: 'B' }, { spawnFn, platformFn: win32 });
  assert.deepEqual(r, { shown: true, as: 'PowerShell', reason: '' });
  assert.equal(env.SS_FALLBACK_ID, POWERSHELL_APP_ID);
  assert.equal(env.SS_APP, 'Claude Session Sync');
  assert.equal(decode(args), SHOW_SCRIPT);
  assert.match(SHOW_SCRIPT, /Prefix = \(\$env:SS_APP \+ ': '\)/, 'the fallback prefixes the title with the display name');
  assert.match(SHOW_SCRIPT, /not registered in the real registry/, 'and says why the own name was not used');
});

test('showAlert: not shown gives the reason, and a throwing spawn never throws', async () => {
  const r = await showAlert({ id: 'i', appName: 'n', title: 'T', text: 'B' }, { spawnFn: () => fakeChild('NOT_SHOWN PowerShell: Windows blocks this sender: Disabled\n'), platformFn: win32 });
  assert.equal(r.shown, false);
  assert.match(r.reason, /blocks/);
  const r2 = await showAlert({ id: 'i', appName: 'n', title: 'T', text: 'B' }, { spawnFn: () => { throw new Error('ENOENT'); }, platformFn: win32 });
  assert.equal(r2.shown, false);
  const r3 = await showAlert({ id: 'i', appName: 'n', title: 'T', text: 'B' }, { spawnFn: () => { throw new Error('x'); }, platformFn: () => 'linux' });
  assert.equal(r3.reason, 'not Windows');
});

test('showAlert spawns hidden and not detached', async () => {
  let o = null;
  await showAlert({ id: 'i', appName: 'n', title: 'T', text: 'B' }, { spawnFn: (_c, _a, opts) => { o = opts; return fakeChild('SHOWN n\n'); }, platformFn: win32 });
  assert.equal(o.windowsHide, true);
  assert.notEqual(o.detached, true);
});

test('notify() on Windows hands the sender id and the configured display name to the show function', () => {
  let got = null;
  notify('Title', 'Body', { persist: true, tag: 'sync' }, { platformFn: win32, showFn: (a) => { got = a; return Promise.resolve({ shown: true }); }, logFile: join(tmpdir(), 'ss-unused.log') });
  assert.equal(got.id, SENDER_ID);
  assert.equal(got.appName, DEFAULT_SENDER_NAME);
  assert.equal(got.persist, true);
  assert.equal(got.title, 'Title');
});

test('every PowerShell script parses (checked by the PowerShell parser, nothing is run)', { skip: process.platform !== 'win32' }, async () => {
  const { spawnSync } = await import('node:child_process');
  const dir = mkdtempSync(join(tmpdir(), 'ss-parse-'));
  const checker = '$t = Get-Content -Raw -LiteralPath $env:PSFILE; $errs = $null; [void][System.Management.Automation.Language.Parser]::ParseInput($t, [ref]$null, [ref]$errs); if ($errs.Count) { $errs | ForEach-Object { "ERR " + $_.Extent.StartLineNumber + ": " + $_.Message }; exit 1 } else { "OK" }';
  const { UNREGISTER_SCRIPT } = await import('../lib/winalert.mjs');
  for (const [n, s] of Object.entries({ REGISTER_SCRIPT, UNREGISTER_SCRIPT, SHOW_SCRIPT })) {
    const f = join(dir, `${n}.ps1`);
    writeFileSync(f, s);
    const r = spawnSync('powershell', psArgs(checker), { windowsHide: true, encoding: 'utf8', env: { ...process.env, PSFILE: f }, timeout: 30000 });
    assert.equal(r.status, 0, `${n} does not parse: ${r.stdout}`);
  }
});

// ---- urgent: only alerts the user must act on -----------------------------------------------------------------------------

test('a needs-the-user alert builds urgent XML with exactly one action; a routine alert does not', async () => {
  // The XML is built inside the PowerShell script from SS_URGENT; check the script's urgent branch and what each kind sends it.
  const branch = /if \(\$env:SS_URGENT -eq '1'\) \{ \$scn = ' scenario="urgent" duration="long"'; \$act = '(<actions>.*?<\/actions>)' \}/.exec(SHOW_SCRIPT);
  assert.ok(branch, 'the show script has an urgent branch with scenario="urgent" and duration="long"');
  assert.equal((branch[1].match(/<action /g) || []).length, 1, 'exactly one button');
  assert.doesNotMatch(SHOW_SCRIPT.split('elseif')[1].split('\n')[0], /urgent/, 'the persist (reminder) branch is not urgent');
  const envs = [];
  const spawnFn = (_c, _a, o) => { envs.push(o.env); return fakeChild('SHOWN n\n'); };
  await showAlert({ id: 'i', appName: 'n', title: 'T', text: 'B', persist: true, urgent: true }, { spawnFn, platformFn: win32 });
  await showAlert({ id: 'i', appName: 'n', title: 'T', text: 'B', persist: true }, { spawnFn, platformFn: win32 });
  await showAlert({ id: 'i', appName: 'n', title: 'T', text: 'B' }, { spawnFn, platformFn: win32 });
  assert.deepEqual(envs.map((e) => e.SS_URGENT), ['1', '0', '0'], 'routine alerts (even sticky "please wait") are never urgent');
});

test('notify() passes urgent through, and defaults to not urgent', () => {
  const got = [];
  const o = { platformFn: win32, showFn: (a) => { got.push(a); return Promise.resolve({}); }, logFile: join(tmpdir(), 'ss-unused.log') };
  notify('T', 'B', { urgent: true }, o);
  notify('T', 'B', {}, o);
  assert.deepEqual(got.map((a) => a.urgent), [true, false]);
});

test('the script never writes AllowUrgentNotifications (Windows asks the user once)', () => {
  assert.doesNotMatch(SHOW_SCRIPT + REGISTER_SCRIPT, /AllowUrgentNotifications|Notifications\\Settings/);
});
