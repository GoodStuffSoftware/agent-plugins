/**
 * Windows alerts go through the user's ONE shared sender script (lib/winalert.mjs, a thin runner).
 *
 * Nothing real is run here: spawnFn, platformFn and existsFn are injected, so no
 * PowerShell starts, no alert shows and no registry is touched. The cases run
 * identically on any platform.
 */

import './sandbox-env.mjs';   // must stay the first import: a run without --import must still never touch ~/.claude/session-sync (guard: sandbox.test.mjs)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { notify, configureNotify, DEFAULT_ALERT_SENDER, DEFAULT_ALERT_APP } from '../lib/notify.mjs';
import { showAlert, senderArgs, parseSenderResult, NOT_INSTALLED, SHOW_TIMEOUT_MS } from '../lib/winalert.mjs';
import { DEFAULTS } from '../lib/config.mjs';

const win32 = () => 'win32';
const yes = () => true;
const logFile = () => join(mkdtempSync(join(tmpdir(), 'ss-alert-')), 'alerts.log');
const readLog = (f) => (existsSync(f) ? readFileSync(f, 'utf8') : '');

/** A fake child that ends with `code` after printing `out`. */
function fakeSpawn({ out = '', code = 0, hang = false } = {}) {
  const calls = [];
  const fn = (cmd, args, opts) => {
    const c = new EventEmitter();
    c.stdout = new EventEmitter();
    c.kill = () => { c.killed = true; };
    c.unref = () => {};
    calls.push({ cmd, args, opts, child: c });
    if (!hang) setImmediate(() => { if (out) c.stdout.emit('data', out); c.emit('close', code); });
    return c;
  };
  fn.calls = calls;
  return fn;
}

test('no sender script: nothing is sent and the log says so', async () => {
  const f = logFile();
  const spawnFn = fakeSpawn();
  const r = await showAlert({ script: join(tmpdir(), 'no-such-sender.ps1'), app: 'A', title: 'T', text: 'B', logFile: f }, { spawnFn, platformFn: win32, existsFn: () => false });
  assert.deepEqual(r, { shown: false, as: null, reason: NOT_INSTALLED });
  assert.equal(spawnFn.calls.length, 0, 'no PowerShell is started');
  assert.match(readLog(f), /alert NOT shown \(shared sender not installed\): T/);
});

test('"shown (as <name>)" with exit 0 is shown, and the log names the app', async () => {
  const f = logFile();
  const spawnFn = fakeSpawn({ out: 'shown (as Session Sync)\r\n', code: 0 });
  const r = await showAlert({ script: 's.ps1', app: 'Session Sync', title: 'T', text: 'B', logFile: f }, { spawnFn, platformFn: win32, existsFn: yes });
  assert.deepEqual(r, { shown: true, as: 'Session Sync', reason: '' });
  assert.match(readLog(f), /alert shown \(as Session Sync\): T/);
});

test('"not shown: <reasons>" with exit 1 is not shown, with the reason in the log', async () => {
  const f = logFile();
  const spawnFn = fakeSpawn({ out: 'not shown: focus assist is on\n', code: 1 });
  const r = await showAlert({ script: 's.ps1', app: 'A', title: 'T', text: 'B', logFile: f }, { spawnFn, platformFn: win32, existsFn: yes });
  assert.equal(r.shown, false);
  assert.equal(r.reason, 'focus assist is on');
  assert.match(readLog(f), /alert NOT shown \(focus assist is on\): T/);
});

test('any other answer is not shown, with the reason', async () => {
  assert.equal(parseSenderResult('', 0).shown, false);
  assert.match(parseSenderResult('shown (as X)', 1).reason, /unexpected answer .*exit 1/);
  assert.match(parseSenderResult('boom', 2).reason, /exit 2: boom/);
  assert.equal(parseSenderResult('shown (as X)', 0).as, 'X');
});

test('a sender that does not end in time is killed and counts as not shown', async () => {
  const f = logFile();
  const spawnFn = fakeSpawn({ hang: true });
  const r = await showAlert({ script: 's.ps1', app: 'A', title: 'T', text: 'B', logFile: f }, { spawnFn, platformFn: win32, existsFn: yes, timeoutMs: 20 });
  assert.equal(r.shown, false);
  assert.equal(r.reason, 'timed out');
  assert.equal(spawnFn.calls[0].child.killed, true);
  assert.match(readLog(f), /NOT shown \(timed out\)/);
  assert.ok(SHOW_TIMEOUT_MS >= 10000 && SHOW_TIMEOUT_MS <= 30000, 'the default bound is about 15 s');
});

test('the call is an argument array with the text, -App and -Title, and windowsHide', async () => {
  const spawnFn = fakeSpawn({ out: 'shown (as N)', code: 0 });
  await showAlert({ script: 'sender.ps1', app: 'My "App"', title: 'Ti tle', text: 'Body with "quotes" and spaces', logFile: logFile() }, { spawnFn, platformFn: win32, existsFn: yes });
  const c = spawnFn.calls[0];
  assert.equal(c.cmd, 'powershell.exe');
  assert.deepEqual(c.args, ['-NoProfile', '-NonInteractive', '-File', 'sender.ps1', 'Body with "quotes" and spaces', '-App', 'My "App"', '-Title', 'Ti tle']);
  assert.deepEqual(c.args, senderArgs({ script: 'sender.ps1', app: 'My "App"', title: 'Ti tle', text: 'Body with "quotes" and spaces' }));
  assert.equal(c.opts.windowsHide, true);
  assert.notEqual(c.opts.detached, true);
});

test('a throwing spawn is non-fatal', async () => {
  const f = logFile();
  const r = await showAlert({ script: 's.ps1', app: 'A', title: 'T', text: 'B', logFile: f }, { spawnFn: () => { throw new Error('ENOENT'); }, platformFn: win32, existsFn: yes });
  assert.equal(r.shown, false);
  assert.match(r.reason, /could not start PowerShell/);
  assert.match(readLog(f), /NOT shown/);
});

test('off Windows the runner sends nothing', async () => {
  const spawnFn = fakeSpawn();
  const r = await showAlert({ script: 's.ps1', app: 'A', title: 'T', text: 'B' }, { spawnFn, platformFn: () => 'darwin', existsFn: yes });
  assert.equal(r.shown, false);
  assert.equal(spawnFn.calls.length, 0);
});

test('config defaults: the shared sender under the home folder, app "Session Sync"', () => {
  assert.equal(DEFAULTS.alertSender, join(homedir(), '.claude', 'tools', 'tell-me-when-alert.ps1'));
  assert.equal(DEFAULTS.alertApp, 'Session Sync');
  assert.equal(DEFAULT_ALERT_SENDER, DEFAULTS.alertSender);
  assert.equal(DEFAULT_ALERT_APP, DEFAULTS.alertApp);
  assert.equal('senderName' in DEFAULTS, false);
  assert.equal('senderIcon' in DEFAULTS, false);
});

test('notify() on Windows hands the script, app, title and text to the runner; configureNotify changes them', () => {
  const got = [];
  const o = { platformFn: win32, showFn: (a) => { got.push(a); }, logFile: 'x.log' };
  configureNotify({});
  notify('T', 'B', {}, o);
  assert.equal(got[0].script, DEFAULT_ALERT_SENDER);
  assert.equal(got[0].app, DEFAULT_ALERT_APP);
  assert.equal(got[0].title, 'T');
  assert.equal(got[0].text, 'B');
  assert.equal(got[0].logFile, 'x.log');
  configureNotify({ alertSender: 'other.ps1', alertApp: 'Other' });
  notify('T2', 'B2', { persist: true }, o);
  assert.equal(got[1].script, 'other.ps1');
  assert.equal(got[1].app, 'Other');
  configureNotify({});
});

test('notify() on Windows with no sender installed leaves one log line and sends nothing', async () => {
  const f = logFile();
  const spawnFn = fakeSpawn();
  configureNotify({ alertSender: join(tmpdir(), 'ss-none', 'missing.ps1') });
  const r = notify('Claude backup is FAILING', 'x', {}, { platformFn: win32, showFn: (a) => showAlert(a, { spawnFn, platformFn: win32 }), logFile: f });
  await r;
  configureNotify({});
  assert.equal(spawnFn.calls.length, 0);
  assert.match(readLog(f), /shared sender not installed/);
});

test('notify() never throws, even when the runner does', () => {
  assert.doesNotThrow(() => notify('T', 'B', {}, { platformFn: win32, showFn: () => { throw new Error('x'); } }));
});

test('macOS and Linux paths are unchanged', () => {
  const calls = [];
  const spawnFn = (cmd, args, opts) => { calls.push({ cmd, args, opts }); return { on() {}, unref() {} }; };
  const lf = logFile();
  notify('T', 'B', {}, { platformFn: () => 'darwin', spawnFn, logFile: lf });
  notify('T', 'B', { persist: true }, { platformFn: () => 'linux', spawnFn, logFile: lf });
  assert.equal(calls[0].cmd, 'osascript');
  assert.equal(calls[1].cmd, 'notify-send');
  assert.deepEqual(calls[1].args, ['-a', 'Claude Session Sync', '-u', 'critical', 'T', 'B']);
  assert.ok(calls.every((c) => c.opts.windowsHide === true));
});

test('flushAlerts waits for every alert started so far', async () => {
  const { flushAlerts } = await import('../lib/notify.mjs');
  const spawnFn = fakeSpawn({ out: 'shown (as N)', code: 0 });
  const f = logFile();
  const p = showAlert({ script: 's.ps1', app: 'A', title: 'T', text: 'B', logFile: f }, { spawnFn, platformFn: win32, existsFn: yes });
  await flushAlerts();
  assert.match(readLog(f), /alert shown/, 'the log line exists once flushAlerts returns');
  await p;
});

test('a failing sender: its stderr (first line, trimmed, at most 200 characters) joins the not-shown reason', () => {
  const long = `   ${'x'.repeat(300)}   \nsecond line\n`;
  const r = parseSenderResult('not shown: no channel', 1, long);
  assert.equal(r.shown, false);
  assert.equal(r.reason, `no channel (stderr: ${'x'.repeat(200)})`);
  assert.equal(parseSenderResult('boom', 2, '\n  \n  first err  \nsecond\n').reason, 'unexpected answer from the shared sender (exit 2: boom) (stderr: first err)');
  assert.equal(parseSenderResult('not shown: a', 1, '').reason, 'a', 'no stderr, no suffix');
  assert.equal(parseSenderResult('shown (as X)', 0, 'noise').reason, '', 'a shown alert ignores stderr');
});

test('showAlert reads the sender stderr into the log line', async () => {
  const f = logFile();
  const spawnFn = (cmd, args, opts) => {
    const c = new EventEmitter();
    c.stdout = new EventEmitter();
    c.stderr = new EventEmitter();
    c.kill = () => {}; c.unref = () => {};
    assert.equal(opts.stdio[2], 'pipe');
    setImmediate(() => { c.stderr.emit('data', 'Access denied\nmore'); c.stdout.emit('data', 'not shown: no channel'); c.emit('close', 1); });
    return c;
  };
  const r = await showAlert({ script: 's.ps1', app: 'A', title: 'T', text: 'B', logFile: f }, { spawnFn, platformFn: win32, existsFn: yes });
  assert.equal(r.reason, 'no channel (stderr: Access denied)');
  assert.match(readLog(f), /NOT shown \(no channel \(stderr: Access denied\)\): T/);
});

test('"shown (as <name>)" counts as shown even when the name differs from alertApp, and the log keeps the reported name', async () => {
  const f = logFile();
  const spawnFn = fakeSpawn({ out: 'shown (as GSS Notifications)\n', code: 0 });
  const r = await showAlert({ script: 's.ps1', app: 'Session Sync', title: 'T', text: 'B', logFile: f }, { spawnFn, platformFn: win32, existsFn: yes });
  assert.equal(r.shown, true);
  assert.equal(r.as, 'GSS Notifications');
  assert.match(readLog(f), /alert shown \(as GSS Notifications\): T/);
  assert.equal(spawnFn.calls[0].args[spawnFn.calls[0].args.indexOf('-App') + 1], 'Session Sync', 'the call still passes alertApp');
});
