/**
 * remote-check.test.mjs - 0.10.1: the SessionStart hook never waits for the remote, and every chat that
 * starts inside one window shares ONE check (lib/remote-check.mjs + the auto-pull block of lib/cli.mjs).
 *
 * Two layers:
 *   - the gate, claim and stamp functions, on temp folders, including 60 real processes racing for one claim;
 *   - the real CLI against a fake rclone (test/fake-rclone.cjs) that counts how often the marker is read,
 *     can hang, fail or answer, so no test touches the network or the real remote.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, copyFileSync, chmodSync } from 'node:fs';
import { tmpdir, platform } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { gate, windowFresh, tryClaim, claimLive, readClaim, recordOwner, adoptClaim, releaseClaim, markDone,
  CLAIM_GRACE_MS, CHECK_MAX_MS, PULL_MAX_MS } from '../lib/remote-check.mjs';
import { remoteCheckMinutes, loadConfig, DEFAULTS } from '../lib/config.mjs';
import { acquireLock } from '../lib/lock.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = join(HERE, '..', 'lib', 'cli.mjs');
const FAKE = join(HERE, 'fake-rclone.cjs');
const REMOTE_MARKER = 'othermachine|2099-01-01T00:00:00.000Z';
const WIN = platform() === 'win32';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(pred, { timeoutMs = 20000, stepMs = 100 } = {}) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) { if (pred()) return true; await wait(stepMs); }
  return pred();
}
function deadPid() {
  const r = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8', windowsHide: true });
  return Number(r.stdout);
}
const tmp = (p) => mkdtempSync(join(tmpdir(), p));
function rm(...dirs) { for (const d of dirs) { try { rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* a stray child may still hold it */ } } }

// ---------------------------------------------------------------- the gate, on temp folders

function folder() {
  const dir = tmp('ss-rc-gate-');
  return { dir, claimFile: join(dir, 'remote-check.claim'), doneFile: join(dir, 'remote-check-done.txt') };
}
const WINDOW = 5 * 60 * 1000;

test('gate: first start runs, and its claim blocks the next start while it can be alive', () => {
  const f = folder();
  try {
    const a = gate({ ...f, windowMs: WINDOW });
    assert.equal(a.run, true);
    recordOwner(f.claimFile, process.pid);
    const b = gate({ ...f, windowMs: WINDOW });
    assert.equal(b.run, false);
    assert.equal(b.why, 'held');
  } finally { rm(f.dir); }
});

test('gate: an answered check starts the window, and the window expires', () => {
  const f = folder();
  try {
    const t0 = Date.now();
    markDone(f.doneFile, t0);
    const inside = gate({ ...f, windowMs: WINDOW, now: t0 + 60 * 1000 });
    assert.equal(inside.run, false);
    assert.equal(inside.why, 'fresh');
    const after = gate({ ...f, windowMs: WINDOW, now: t0 + WINDOW + 1000 });
    assert.equal(after.run, true, 'after the window the next start checks again');
  } finally { rm(f.dir); }
});

test('gate: a stamp in the future (clock change) does not block checks', () => {
  const f = folder();
  try {
    writeFileSync(f.doneFile, new Date(Date.now() + 3 * 3600 * 1000).toISOString());
    assert.equal(windowFresh(f.doneFile, WINDOW).fresh, false);
    assert.equal(gate({ ...f, windowMs: WINDOW }).run, true);
  } finally { rm(f.dir); }
});

test('gate: a garbled or missing stamp does not block checks', () => {
  const f = folder();
  try {
    assert.equal(gate({ ...f, windowMs: WINDOW }).run, true);
    releaseClaim(f.claimFile, 0);
    writeFileSync(f.doneFile, 'not a date');
    assert.equal(gate({ ...f, windowMs: WINDOW }).run, true);
  } finally { rm(f.dir); }
});

test('gate: window 0 always runs, makes no claim and writes no stamp', () => {
  const f = folder();
  try {
    for (let i = 0; i < 3; i++) assert.deepEqual(gate({ ...f, windowMs: 0 }), { run: true, shared: false });
    assert.equal(existsSync(f.claimFile), false);
    assert.equal(existsSync(f.doneFile), false);
  } finally { rm(f.dir); }
});

test('gate: a dead owner does not block (retaken at once)', () => {
  const f = folder();
  try {
    writeFileSync(f.claimFile, JSON.stringify({ pid: deadPid(), at: Date.now(), phase: 'check' }));
    const g = gate({ ...f, windowMs: WINDOW });
    assert.equal(g.run, true);
  } finally { rm(f.dir); }
});

test('gate: a start that died before it recorded the pid holds the claim for the grace time only', () => {
  const f = folder();
  try {
    const now = Date.now();
    writeFileSync(f.claimFile, JSON.stringify({ pid: 0, at: now, phase: 'check' }));
    assert.equal(gate({ ...f, windowMs: WINDOW, now: now + 5000 }).run, false);
    assert.equal(gate({ ...f, windowMs: WINDOW, now: now + CLAIM_GRACE_MS + 1000 }).run, true);
  } finally { rm(f.dir); }
});

test('gate: a half-written claim file counts as just made, then ages out', () => {
  const f = folder();
  try {
    writeFileSync(f.claimFile, '{"pid":');
    assert.equal(gate({ ...f, windowMs: WINDOW }).run, false);
    assert.equal(gate({ ...f, windowMs: WINDOW, now: Date.now() + CLAIM_GRACE_MS + 5000 }).run, true);
  } finally { rm(f.dir); }
});

test('gate: a live owner that hangs blocks only up to the check bound; a pull has a longer one', () => {
  const f = folder();
  try {
    const now = Date.now();
    writeFileSync(f.claimFile, JSON.stringify({ pid: process.pid, at: now, phase: 'check' }));
    assert.equal(claimLive(readClaim(f.claimFile), now + CHECK_MAX_MS - 1000), true);
    assert.equal(claimLive(readClaim(f.claimFile), now + CHECK_MAX_MS + 1000), false);
    writeFileSync(f.claimFile, JSON.stringify({ pid: process.pid, at: now, phase: 'pull' }));
    assert.equal(claimLive(readClaim(f.claimFile), now + CHECK_MAX_MS + 1000), true);
    assert.equal(claimLive(readClaim(f.claimFile), now + PULL_MAX_MS + 1000), false);
  } finally { rm(f.dir); }
});

test('gate: a claim dated in the future (clock change) does not block', () => {
  const f = folder();
  try {
    writeFileSync(f.claimFile, JSON.stringify({ pid: process.pid, at: Date.now() + 3 * 3600 * 1000, phase: 'check' }));
    assert.equal(gate({ ...f, windowMs: WINDOW }).run, true);
  } finally { rm(f.dir); }
});

test('claim: adopt, record and release only touch our own claim', () => {
  const f = folder();
  try {
    assert.equal(tryClaim(f.claimFile).claimed, true);
    assert.equal(adoptClaim(f.claimFile, process.pid), true);
    assert.equal(readClaim(f.claimFile).pid, process.pid);
    releaseClaim(f.claimFile, process.pid + 1);   // not ours
    assert.equal(existsSync(f.claimFile), true);
    assert.equal(adoptClaim(f.claimFile, process.pid + 1), false, 'a live owner is not adopted over');
    releaseClaim(f.claimFile, process.pid);
    assert.equal(existsSync(f.claimFile), false);
  } finally { rm(f.dir); }
});

test('config: remoteCheckMinutes default 5, 0 allowed, invalid values fall back', () => {
  assert.equal(DEFAULTS.remoteCheckMinutes, 5);
  assert.equal(remoteCheckMinutes(0), 0);
  assert.equal(remoteCheckMinutes(12), 12);
  for (const bad of [-1, 'x', null, undefined, NaN, Infinity, 99999, {}]) assert.equal(remoteCheckMinutes(bad), 5, String(bad));
  assert.equal(typeof loadConfig().remoteCheckMinutes, 'number');
});

test('gate: 60 processes racing for one check give exactly one', async () => {
  const f = folder();
  const script = join(f.dir, 'race.mjs');
  writeFileSync(script, `
    import { gate } from ${JSON.stringify(pathToFileURL(join(HERE, '..', 'lib', 'remote-check.mjs')).href)};
    const [claimFile, doneFile, go] = process.argv.slice(2);
    while (Date.now() < Number(go)) { /* spin until the common start time */ }
    const g = gate({ claimFile, doneFile, windowMs: 300000 });
    process.stdout.write(JSON.stringify({ run: g.run, why: g.why ?? null }));
  `);
  try {
    const go = String(Date.now() + 2500);
    const runs = await Promise.all(Array.from({ length: 60 }, () => new Promise((resolve) => {
      const c = spawn(process.execPath, [script, f.claimFile, f.doneFile, go], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
      let out = '';
      c.stdout.on('data', (d) => { out += d; });
      c.on('close', () => { try { resolve(JSON.parse(out)); } catch { resolve({ run: 'error', out }); } });
    })));
    assert.equal(runs.length, 60);
    assert.equal(runs.filter((r) => r.run === 'error').length, 0, 'every process answered');
    assert.equal(runs.filter((r) => r.run === true).length, 1, 'exactly one process owns the check');
    assert.equal(runs.filter((r) => r.run === false).every((r) => r.why === 'held' || r.why === 'lost'), true);
  } finally { rm(f.dir); }
});

test('claim: 60 processes racing to replace one STALE claim give one owner', async () => {
  const f = folder();
  const script = join(f.dir, 'race2.mjs');
  writeFileSync(script, `
    import { gate } from ${JSON.stringify(pathToFileURL(join(HERE, '..', 'lib', 'remote-check.mjs')).href)};
    const [claimFile, doneFile, go] = process.argv.slice(2);
    while (Date.now() < Number(go)) { /* spin */ }
    const g = gate({ claimFile, doneFile, windowMs: 300000 });
    process.stdout.write(JSON.stringify({ run: g.run }));
  `);
  try {
    writeFileSync(f.claimFile, JSON.stringify({ pid: deadPid(), at: Date.now() - 10 * 60 * 1000, phase: 'check' }));
    const go = String(Date.now() + 2500);
    const runs = await Promise.all(Array.from({ length: 60 }, () => new Promise((resolve) => {
      const c = spawn(process.execPath, [script, f.claimFile, f.doneFile, go], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
      let out = '';
      c.stdout.on('data', (d) => { out += d; });
      c.on('close', () => { try { resolve(JSON.parse(out)); } catch { resolve({ run: 'error' }); } });
    })));
    assert.equal(runs.filter((r) => r.run === true).length, 1);
  } finally { rm(f.dir); }
});

// ---------------------------------------------------------------- the real CLI against a fake rclone

let FAKE_BIN = null;
function fakeBin() {
  if (FAKE_BIN) return FAKE_BIN;
  const dir = tmp('ss-fake-bin-');
  if (WIN) {
    const exe = join(dir, 'rclone.exe');
    copyFileSync(process.execPath, exe);
    FAKE_BIN = { dir, exe, nodeOptions: `--require=${FAKE.replace(/\\/g, '/')}` };
  } else {
    const exe = join(dir, 'rclone');
    writeFileSync(exe, `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" "$@"\n`);
    chmodSync(exe, 0o755);
    FAKE_BIN = { dir, exe, nodeOptions: '' };
  }
  return FAKE_BIN;
}

function world({ config = {}, mode = 'ok', marker = REMOTE_MARKER } = {}) {
  const home = tmp('ss-rc-home-');
  const remote = tmp('ss-rc-remote-');
  const fakeDir = tmp('ss-rc-fake-');
  mkdirSync(join(home, '.claude'), { recursive: true });
  writeFileSync(join(home, '.claude', 'CLAUDE.md'), 'rules');
  const stateDir = join(home, '.claude', 'session-sync');
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, 'sender-registered.txt'), new Date().toISOString());
  writeFileSync(join(stateDir, 'config.json'), JSON.stringify({ notifications: false, ...config }));
  writeFileSync(join(fakeDir, 'mode.txt'), mode);
  writeFileSync(join(fakeDir, 'marker.txt'), marker);
  const w = {
    home, remote, fakeDir, stateDir,
    claim: join(stateDir, 'remote-check.claim'),
    done: join(stateDir, 'remote-check-done.txt'),
    lastPull: join(stateDir, 'last-pull.txt'),
    log: () => { try { return readFileSync(join(stateDir, 'sync.log'), 'utf8'); } catch { return ''; } },
    reads: () => { try { return readFileSync(join(fakeDir, 'calls.log'), 'utf8').split('\n').filter(Boolean).length; } catch { return 0; } },
    mode: (m) => writeFileSync(join(fakeDir, 'mode.txt'), m),
    release: () => writeFileSync(join(fakeDir, 'release.txt'), '1'),
    env: (extra = {}) => {
      const bin = fakeBin();
      return {
        ...process.env,
        USERPROFILE: home, HOME: home,
        APPDATA: join(home, 'AppData', 'Roaming'),
        XDG_CONFIG_HOME: join(home, '.config'),
        CLAUDE_SESSION_SYNC_REMOTE: remote,
        RCLONE_PATH: bin.exe,
        FAKE_RCLONE_DIR: fakeDir,
        ...(bin.nodeOptions ? { NODE_OPTIONS: bin.nodeOptions } : {}),
        ...extra,
      };
    },
    cleanup: () => { w.release(); rm(home, remote, fakeDir); },
  };
  return w;
}
const runCli = (w, args, opts = {}) => {
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [CLI, ...args], { env: w.env(), encoding: 'utf8', timeout: opts.timeout ?? 30000, windowsHide: true });
  return { ...r, ms: Date.now() - t0 };
};
const hook = (w) => runCli(w, ['auto-pull', '--from-hook']);
/** Wait until no check is running: the claim file is gone. */
const idle = (w) => until(() => !existsSync(w.claim) && !existsSync(`${w.claim}.takeover-0`), { timeoutMs: 30000 });

test('hook: returns without waiting for a hanging remote, and the background check finishes the job later', async () => {
  const w = world({ mode: 'hang' });
  try {
    const r = hook(w);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.ms < 15000, `the hook took ${r.ms} ms`);
    assert.equal(existsSync(w.done), false, 'the check has not answered yet');
    assert.ok(await until(() => w.reads() === 1), 'the background check started its one read');
    assert.equal(readClaim(w.claim)?.phase, 'check');
    w.release();
    assert.ok(await until(() => existsSync(w.done)), 'the answered check starts the window');
    assert.ok(await idle(w));
    assert.equal(w.reads(), 1);
  } finally { w.cleanup(); }
});

test('hook: starts inside one window share one check (5 at once, then 1 more inside the window)', async () => {
  const w = world();
  try {
    const procs = await Promise.all(Array.from({ length: 5 }, () => new Promise((resolve) => {
      const c = spawn(process.execPath, [CLI, 'auto-pull', '--from-hook'], { env: w.env(), stdio: 'ignore', windowsHide: true });
      c.on('close', resolve);
    })));
    assert.equal(procs.every((c) => c === 0), true);
    assert.ok(await until(() => existsSync(w.done)), 'the one check answered');
    assert.ok(await idle(w));
    assert.equal(w.reads(), 1, 'one read for five starts');
    const r = hook(w);
    assert.equal(r.status, 0);
    await wait(1500);
    assert.equal(w.reads(), 1, 'a start inside the window does not read the remote');
    assert.match(w.log(), /shared check - skipped|shared check — skipped/);
  } finally { w.cleanup(); }
});

test('hook: the window expires, then the next start checks again', async () => {
  const w = world();
  try {
    hook(w);
    assert.ok(await until(() => existsSync(w.done)));
    assert.ok(await idle(w));
    writeFileSync(w.done, new Date(Date.now() - 6 * 60 * 1000).toISOString());
    hook(w);
    assert.ok(await until(() => w.reads() === 2));
    assert.ok(await idle(w));
  } finally { w.cleanup(); }
});

test('hook: a failed check does not count; the next start checks again', async () => {
  const w = world({ mode: 'fail' });
  try {
    hook(w);
    assert.ok(await until(() => w.reads() === 1));
    assert.ok(await idle(w));
    assert.equal(existsSync(w.done), false, 'a failed read must not start the window');
    assert.match(w.log(), /could not be read/);
    w.mode('ok');
    hook(w);
    assert.ok(await until(() => w.reads() === 2));
    assert.ok(await until(() => existsSync(w.done)));
  } finally { w.cleanup(); }
});

test('hook: a garbled marker is "could not tell", not "nothing newer"', async () => {
  const w = world({ mode: 'garbled' });
  try {
    hook(w);
    assert.ok(await until(() => w.reads() === 1));
    assert.ok(await idle(w));
    assert.equal(existsSync(w.done), false);
  } finally { w.cleanup(); }
});

test('hook: no marker on the remote is an answer (nothing newer) and starts the window', async () => {
  const w = world({ mode: 'missing' });
  try {
    hook(w);
    assert.ok(await until(() => existsSync(w.done)));
    assert.match(w.log(), /nothing newer/);
  } finally { w.cleanup(); }
});

test('hook: newer data is pulled by the background check and recorded', async () => {
  const w = world();
  try {
    hook(w);
    assert.ok(await until(() => existsSync(w.done)), w.log());
    assert.ok(await idle(w));
    assert.ok(existsSync(w.lastPull), 'the pull ran and recorded its time');
    assert.match(w.log(), /othermachine pushed at .* pulling/);
  } finally { w.cleanup(); }
});

test('hook: newer data while the sync lock is busy does not count; the next start pulls', async () => {
  const w = world();
  const lock = acquireLock(join(w.stateDir, 'sync.lock'));
  try {
    assert.equal(lock.acquired, true);
    hook(w);
    assert.ok(await until(() => w.reads() === 1));
    assert.ok(await idle(w));
    assert.equal(existsSync(w.done), false, 'a lock-blocked check must not start the window');
    assert.equal(existsSync(w.lastPull), false);
    assert.match(w.log(), /sync busy/);
    lock.release();
    hook(w);
    assert.ok(await until(() => existsSync(w.lastPull)), w.log());
    assert.ok(await until(() => existsSync(w.done)));
    assert.equal(w.reads(), 2);
  } finally { lock.release(); w.cleanup(); }
});

test('hook: the debounce still holds a hook-started pull back, and the answered check counts', async () => {
  const w = world();
  try {
    writeFileSync(w.lastPull, new Date(Date.now() - 60 * 1000).toISOString());
    const before = readFileSync(w.lastPull, 'utf8');
    hook(w);
    assert.ok(await until(() => existsSync(w.done)));
    assert.ok(await idle(w));
    assert.equal(readFileSync(w.lastPull, 'utf8'), before, 'no pull inside the debounce');
    assert.match(w.log(), /debounce/);
  } finally { w.cleanup(); }
});

test('hook: a claim left by a start that died before recording its pid is retaken after the grace time', async () => {
  const w = world();
  try {
    writeFileSync(w.claim, JSON.stringify({ pid: 0, at: Date.now(), phase: 'check' }));
    hook(w);
    await wait(1500);
    assert.equal(w.reads(), 0, 'inside the grace time the claim holds');
    writeFileSync(w.claim, JSON.stringify({ pid: 0, at: Date.now() - CLAIM_GRACE_MS - 5000, phase: 'check' }));
    hook(w);
    assert.ok(await until(() => existsSync(w.done)));
  } finally { w.cleanup(); }
});

test('hook: a crashed owner (dead pid) does not block the next start', async () => {
  const w = world();
  try {
    writeFileSync(w.claim, JSON.stringify({ pid: deadPid(), at: Date.now(), phase: 'check' }));
    hook(w);
    assert.ok(await until(() => existsSync(w.done)));
  } finally { w.cleanup(); }
});

test('hook: remoteCheckMinutes 0 turns sharing off: every start checks, none waits, no claim or stamp', async () => {
  const w = world({ config: { remoteCheckMinutes: 0 }, mode: 'missing' });
  try {
    hook(w);
    hook(w);
    assert.ok(await until(() => w.reads() === 2));
    assert.equal(existsSync(w.done), false);
    assert.equal(existsSync(w.claim), false);
  } finally { w.cleanup(); }
});

test('hook: an invalid remoteCheckMinutes in the file uses the default window', async () => {
  const w = world({ config: { remoteCheckMinutes: 'soon' }, mode: 'missing' });
  try {
    hook(w);
    assert.ok(await until(() => existsSync(w.done)));
    hook(w);
    await wait(1500);
    assert.equal(w.reads(), 1);
  } finally { w.cleanup(); }
});

test('manual auto-pull never looks at the window and runs synchronously', () => {
  const w = world({ mode: 'missing' });
  try {
    markDone(w.done);   // a fresh window: a hook start would skip
    const r = runCli(w, ['auto-pull']);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(w.reads(), 1, 'read the remote in the foreground, window or not');
    assert.match(w.log(), /nothing newer/);
    assert.equal(existsSync(w.claim), false);
  } finally { w.cleanup(); }
});

test('hook: enabled=false still skips everything, with no remote read', async () => {
  const w = world({ config: { enabled: false } });
  try {
    const r = hook(w);
    assert.equal(r.status, 0);
    await wait(1000);
    assert.equal(w.reads(), 0);
    assert.match(w.log(), /disabled/);
  } finally { w.cleanup(); }
});

test('hook: adds at most one log line per start when the window skips it', async () => {
  const w = world({ mode: 'missing' });
  try {
    hook(w);
    assert.ok(await until(() => existsSync(w.done)));
    assert.ok(await idle(w));
    const n0 = w.log().split('\n').filter((l) => /auto-pull/.test(l)).length;
    hook(w);
    const n1 = w.log().split('\n').filter((l) => /auto-pull/.test(l)).length;
    assert.equal(n1 - n0, 1);
  } finally { w.cleanup(); }
});

test('config: the remoteCheckMinutes setter accepts 0 to 1440 and rejects the rest', () => {
  const w = world();
  try {
    const ok = runCli(w, ['config', 'remoteCheckMinutes', '15']);
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(JSON.parse(readFileSync(join(w.stateDir, 'config.json'), 'utf8')).remoteCheckMinutes, 15);
    assert.equal(runCli(w, ['config', 'remoteCheckMinutes', '0']).status, 0);
    for (const bad of ['-1', 'abc', '5000']) assert.equal(runCli(w, ['config', 'remoteCheckMinutes', bad]).status, 2, bad);
    assert.equal(JSON.parse(readFileSync(join(w.stateDir, 'config.json'), 'utf8')).remoteCheckMinutes, 0, 'a rejected value leaves the setting alone');
  } finally { w.cleanup(); }
});

test('cleanup: the fake rclone folder goes away', { concurrency: false }, () => { if (FAKE_BIN) rm(FAKE_BIN.dir); });
