/**
 * remote-check.test.mjs - 0.10.1: the SessionStart hook never waits for the remote, and every chat that
 * starts inside one window shares ONE check (lib/remote-check.mjs + the auto-pull block of lib/cli.mjs).
 *
 * Two layers:
 *   - the gate, claim and stamp functions, on temp folders, including 60 real processes racing for one claim;
 *   - the real CLI against a fake rclone (test/fake-rclone.cjs) that counts how often the marker is read,
 *     can hang, fail or answer, so no test touches the network or the real remote.
 */

import './sandbox-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, copyFileSync, chmodSync, utimesSync, readdirSync } from 'node:fs';
import { tmpdir, platform } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { gate, windowFresh, tryClaim, claimLive, readClaim, recordOwner, adoptClaim, releaseClaim, markDone,
  CLAIM_GRACE_MS, CHECK_MAX_MS, PULL_MAX_MS, CLAIM_SKEW_MS } from '../lib/remote-check.mjs';
import { remoteCheck } from '../lib/sync.mjs';
import { runRclone } from '../lib/rclone.mjs';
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
    assert.equal(recordOwner(f.claimFile, a.id, process.pid), true);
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
    const first = gate({ ...f, windowMs: WINDOW });
    assert.equal(first.run, true);
    releaseClaim(f.claimFile, first.id);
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

// WHY THIS FAILED ON WINDOWS AND MACOS: the claim's time is then the file's mtime, and a file system's clock is
// read at another moment than Date.now() (coarse timer, cached time): the mtime was a few ms AHEAD of the gate's
// "now", and a claim dated in the future was taken for a clock change and retaken at once. The mtime is pushed ahead
// here, so the failure no longer depends on the platform's timer.
test('gate: a half-written claim file counts as just made, then ages out', () => {
  const f = folder();
  try {
    writeFileSync(f.claimFile, '{"pid":');
    const ahead = new Date(Date.now() + 2000);
    utimesSync(f.claimFile, ahead, ahead);
    assert.equal(gate({ ...f, windowMs: WINDOW }).run, false, 'a file time a little ahead of our clock is still "just made"');
    assert.equal(gate({ ...f, windowMs: WINDOW, now: Date.now() + CLAIM_GRACE_MS + 5000 }).run, true);
  } finally { rm(f.dir); }
});

test('gate: a half-written claim whose file time is far in the future (clock change) does not block', () => {
  const f = folder();
  try {
    writeFileSync(f.claimFile, '{"pid":');
    const far = new Date(Date.now() + 3 * 3600 * 1000);
    utimesSync(f.claimFile, far, far);
    assert.equal(gate({ ...f, windowMs: WINDOW }).run, true);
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
    const mine = tryClaim(f.claimFile);
    assert.equal(mine.claimed, true);
    assert.equal(adoptClaim(f.claimFile, mine.id, process.pid), true);
    assert.equal(readClaim(f.claimFile).pid, process.pid);
    assert.equal(releaseClaim(f.claimFile, 'deadbeef'), false, 'not ours');
    assert.equal(existsSync(f.claimFile), true);
    assert.equal(adoptClaim(f.claimFile, 'deadbeef', process.pid + 1), false, 'a claim with another id is not adopted over');
    assert.equal(readClaim(f.claimFile).pid, process.pid);
    assert.equal(releaseClaim(f.claimFile, mine.id), true);
    assert.equal(existsSync(f.claimFile), false);
  } finally { rm(f.dir); }
});

// REGRESSION (clock skew): gate()/tryClaim read the clock once at entry, so a start that read it a millisecond
// EARLIER than the owner that created the claim saw that claim dated in the future, called it stale and took it.
test('claim: a live claim stamped a little ahead of our clock is held, not taken (skew)', () => {
  const f = folder();
  try {
    const T = Date.now();
    const a = tryClaim(f.claimFile, T + 1);
    assert.equal(a.claimed, true);
    for (const behind of [0, 1, 5, 50, 1000, CLAIM_SKEW_MS - 1000]) {
      const b = tryClaim(f.claimFile, T + 1 - behind);
      assert.equal(b.claimed, false, `a clock ${behind} ms behind the owner's must not retake the claim`);
      assert.equal(b.why, 'held');
    }
    assert.equal(readClaim(f.claimFile).id, a.id, 'the owner still holds it');
  } finally { rm(f.dir); }
});

test('gate: two starts whose clocks differ by a millisecond give one check (skew)', () => {
  const f = folder();
  try {
    const T = Date.now();
    const late = gate({ ...f, windowMs: WINDOW, now: T + 1 });   // reached the create first, with the later clock
    const early = gate({ ...f, windowMs: WINDOW, now: T });
    assert.equal(late.run, true);
    assert.equal(early.run, false);
    assert.equal(early.why, 'held');
  } finally { rm(f.dir); }
});

test('claim: a claim dated far ahead of our clock (clock change) is stale, even with a live pid', () => {
  const f = folder();
  try {
    const T = Date.now();
    writeFileSync(f.claimFile, JSON.stringify({ id: 'abc123', pid: process.pid, at: T + CLAIM_SKEW_MS + 5000, phase: 'check' }));
    assert.equal(claimLive(readClaim(f.claimFile), T), false);
    assert.equal(tryClaim(f.claimFile, T).claimed, true);
  } finally { rm(f.dir); }
});

test('gate: a stamp a little ahead of our clock counts as just made', () => {
  const f = folder();
  try {
    const T = Date.now();
    markDone(f.doneFile, T + 3);
    assert.equal(gate({ ...f, windowMs: WINDOW, now: T }).run, false);
    assert.equal(gate({ ...f, windowMs: WINDOW, now: T }).why, 'fresh');
  } finally { rm(f.dir); }
});

// REGRESSION (stale takeover): after one start replaced a stale claim, a start that had read the clock earlier
// saw the NEW claim as future-dated, took it over too, and two starts ran a check.
test('claim: a stale claim is replaced by exactly one start, and later starts (even with an earlier clock) find it held', () => {
  const f = folder();
  try {
    const T = Date.now();
    writeFileSync(f.claimFile, JSON.stringify({ id: 'abc123', pid: deadPid(), at: T - 10 * 60 * 1000, phase: 'check' }));
    const winner = tryClaim(f.claimFile, T + 2);
    assert.equal(winner.claimed, true);
    for (const t of [T, T + 1, T + 2, T + 3]) {
      const r = tryClaim(f.claimFile, t);
      assert.equal(r.claimed, false, `clock ${t - T}`);
      assert.equal(r.why, 'held');
    }
    assert.equal(readClaim(f.claimFile).id, winner.id);
    assert.deepEqual(readdirSync(f.dir).filter((n) => /\.op-/.test(n)), [], 'no takeover token is left behind');
  } finally { rm(f.dir); }
});

test('claim: a start that judged a claim stale cannot take it once another start replaced it', () => {
  const f = folder();
  try {
    const T = Date.now();
    const stale = { id: 'abc123', pid: deadPid(), at: T - 10 * 60 * 1000, phase: 'check' };
    writeFileSync(f.claimFile, JSON.stringify(stale));
    const first = tryClaim(f.claimFile, T);
    assert.equal(first.claimed, true);
    // The new owner dies at once; its claim is stale too, and a second takeover is allowed.
    recordOwner(f.claimFile, first.id, deadPid(), 'check', T);
    const second = tryClaim(f.claimFile, T + 1);
    assert.equal(second.claimed, true);
    assert.notEqual(second.id, first.id);
  } finally { rm(f.dir); }
});

// REGRESSION (late owner): an overrun check used to delete, and a late parent used to overwrite, the claim of
// whoever took over.
test('claim: release and record by a start that no longer owns the claim change nothing', () => {
  const f = folder();
  try {
    const T = Date.now();
    const old = tryClaim(f.claimFile, T);
    assert.equal(recordOwner(f.claimFile, old.id, deadPid(), 'check', T), true);   // its owner crashed
    const next = tryClaim(f.claimFile, T + 1000);
    assert.equal(next.claimed, true);
    assert.notEqual(next.id, old.id);
    const before = readFileSync(f.claimFile, 'utf8');
    assert.equal(recordOwner(f.claimFile, old.id, 4242, 'pull', T + 2000), false, 'a late parent must not overwrite the new owner');
    assert.equal(readFileSync(f.claimFile, 'utf8'), before);
    assert.equal(releaseClaim(f.claimFile, old.id), false, 'an overrun check must not delete the new owner');
    assert.equal(readFileSync(f.claimFile, 'utf8'), before);
    assert.equal(adoptClaim(f.claimFile, old.id, 4242), false);
    assert.equal(recordOwner(f.claimFile, next.id, process.pid, 'check', T + 3000), true);
    assert.equal(readClaim(f.claimFile).pid, process.pid);
    assert.equal(releaseClaim(f.claimFile, next.id), true);
    assert.equal(existsSync(f.claimFile), false);
    assert.equal(releaseClaim(f.claimFile, next.id), false, 'releasing twice is harmless');
  } finally { rm(f.dir); }
});

test('claim: a takeover token left by a crash does not block the next takeover for ever', () => {
  const f = folder();
  try {
    const T = Date.now();
    writeFileSync(f.claimFile, JSON.stringify({ id: 'abc123', pid: deadPid(), at: T - 10 * 60 * 1000, phase: 'check' }));
    const tok = `${f.claimFile}.op-abc123-0`;
    writeFileSync(tok, '1');
    assert.equal(tryClaim(f.claimFile, T).claimed, false, 'a fresh token means a takeover is under way');
    const old = new Date(Date.now() - 5 * 60 * 1000);
    utimesSync(tok, old, old);
    assert.equal(tryClaim(f.claimFile, T).claimed, true, 'an abandoned token is passed over');
  } finally { rm(f.dir); }
});

const opTokens = (dir) => readdirSync(dir).filter((n) => /\.op-/.test(n));
const staleClaim = (f, ageMs) => writeFileSync(f.claimFile, JSON.stringify({ id: 'abc123', pid: deadPid(), at: Date.now() - ageMs, phase: 'check' }));

// CASE a: a stale claim and three abandoned tokens of its id used to block checks for good.
test('claim: three abandoned takeover tokens do not stop checks for good (bound: CLAIM_STUCK_MS)', () => {
  const f = folder();
  try {
    staleClaim(f, 40 * 60 * 1000);
    const old = new Date(Date.now() - 3 * 24 * 3600 * 1000);
    for (let g = 0; g < 3; g++) { const tok = `${f.claimFile}.op-abc123-${g}`; writeFileSync(tok, '1'); utimesSync(tok, old, old); }
    const soon = gate({ ...f, windowMs: WINDOW, now: Date.now() - 15 * 60 * 1000 });
    assert.equal(soon.run, false, 'inside the bound the claim still blocks');
    const later = gate({ ...f, windowMs: WINDOW });
    assert.equal(later.run, true, 'a claim far past its bound with unusable tokens runs the check unclaimed');
    assert.equal(later.degraded, true);
    assert.deepEqual(opTokens(f.dir), [], 'the abandoned tokens are swept');
  } finally { rm(f.dir); }
});

// CASE b: one abandoned token dated in the future (crash, then the clock was set back).
test('claim: a takeover token dated far in the future counts as abandoned', () => {
  const f = folder();
  try {
    staleClaim(f, 10 * 60 * 1000);
    const tok = `${f.claimFile}.op-abc123-0`;
    writeFileSync(tok, '1');
    const ahead = new Date(Date.now() + 24 * 3600 * 1000);
    utimesSync(tok, ahead, ahead);
    const g = gate({ ...f, windowMs: WINDOW });
    assert.equal(g.run, true);
    assert.equal(g.degraded, false, 'a normal takeover, not the unclaimed path');
    assert.equal(readClaim(f.claimFile).id, g.id);
    assert.deepEqual(opTokens(f.dir), [], 'the future-dated token is swept');
  } finally { rm(f.dir); }
});

// CASE c: a stale claim that cannot be deleted or replaced (a directory stands at the claim path).
test('claim: a stale claim that cannot be replaced runs the check unclaimed once far past its bound', () => {
  const f = folder();
  try {
    mkdirSync(f.claimFile);
    assert.equal(gate({ ...f, windowMs: WINDOW }).run, false, 'a fresh unreadable claim is held');
    const stale = gate({ ...f, windowMs: WINDOW, now: Date.now() + 5 * 60 * 1000 });
    assert.equal(stale.run, false, 'stale but inside the bound: wait');
    assert.equal(stale.why, 'lost');
    const stuck = gate({ ...f, windowMs: WINDOW, now: Date.now() + PULL_MAX_MS + 5 * 60 * 1000 });
    assert.equal(stuck.run, true);
    assert.equal(stuck.degraded, true);
    assert.deepEqual(opTokens(f.dir), []);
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
    const [claimFile, doneFile, go, idx] = process.argv.slice(2);
    while (Date.now() < Number(go)) { /* spin until the common start time */ }
    const g = gate({ claimFile, doneFile, windowMs: 300000, now: Date.now() + (Number(idx) % 9) - 4 });   // clocks a few ms apart
    process.stdout.write(JSON.stringify({ run: g.run, why: g.why ?? null }));
  `);
  try {
    const go = String(Date.now() + 2500);
    const runs = await Promise.all(Array.from({ length: 60 }, (_, i) => new Promise((resolve) => {
      const c = spawn(process.execPath, [script, f.claimFile, f.doneFile, go, String(i)], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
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
    const [claimFile, doneFile, go, idx] = process.argv.slice(2);
    while (Date.now() < Number(go)) { /* spin */ }
    const g = gate({ claimFile, doneFile, windowMs: 300000, now: Date.now() + (Number(idx) % 9) - 4 });   // clocks a few ms apart
    process.stdout.write(JSON.stringify({ run: g.run }));
  `);
  try {
    writeFileSync(f.claimFile, JSON.stringify({ pid: deadPid(), at: Date.now() - 10 * 60 * 1000, phase: 'check' }));
    const go = String(Date.now() + 2500);
    const runs = await Promise.all(Array.from({ length: 60 }, (_, i) => new Promise((resolve) => {
      const c = spawn(process.execPath, [script, f.claimFile, f.doneFile, go, String(i)], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
      let out = '';
      c.stdout.on('data', (d) => { out += d; });
      c.on('close', () => { try { resolve(JSON.parse(out)); } catch { resolve({ run: 'error' }); } });
    })));
    assert.equal(runs.filter((r) => r.run === 'error').length, 0, 'every process answered');
    assert.equal(runs.filter((r) => r.run === true).length, 1, 'exactly one process replaced the stale claim');
    assert.deepEqual(readdirSync(f.dir).filter((n) => /\.op-/.test(n)), [], 'no takeover token is left behind');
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
const idle = (w) => until(() => !existsSync(w.claim), { timeoutMs: 30000 });
/** How many log lines contain this text. */
const logCount = (w, text) => w.log().split('\n').filter((l) => l.includes(text)).length;
const SKIP_FRESH = 'already checked in this window';
const SKIP_HELD = 'a check is already running';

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
    const freshBefore = logCount(w, SKIP_FRESH);   // a slow burst member may already have found the window answered
    const r = hook(w);
    assert.equal(r.status, 0);
    await wait(1500);
    assert.equal(w.reads(), 1, 'a start inside the window does not read the remote');
    assert.equal(logCount(w, SKIP_FRESH) - freshBefore, 1, 'the sixth start was skipped because the window was already answered');
  } finally { w.cleanup(); }
});

test('remoteCheck: a hung marker read is cut off at its timeout and says "unreadable", not "nothing newer"', async () => {
  const w = world({ mode: 'hang' });
  const saved = { ...process.env };
  try {
    Object.assign(process.env, w.env());
    const t0 = Date.now();
    const r = await remoteCheck(w.remote, null, { timeoutMs: 1500 });
    assert.equal(r.state, 'unreadable');
    assert.equal(r.timedOut, true);
    assert.ok(Date.now() - t0 < 20000, 'it returned long before the fake read would answer');
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
    w.cleanup();
  }
});

// A wrapper (cmd.exe, a shell script) whose own child keeps the output pipes open used to hold the call for the
// child's whole life: killing the wrapper does not close the pipes. The call must settle at the timeout.
test('runRclone: the timeout settles at once even when a grandchild holds the pipes open', async () => {
  // The wrapper's own child (ping, sleep) lives 12 s and keeps the pipes; killing the wrapper does not close them.
  const [rclone, args] = WIN ? ['cmd.exe', ['/c', 'ping -n 13 127.0.0.1']] : ['/bin/sh', ['-c', 'sleep 12; echo done']];
  const t0 = Date.now();
  const r = await runRclone(args, { rclone, conf: null, timeoutMs: 800 });
  const ms = Date.now() - t0;
  assert.equal(r.timedOut, true);
  assert.equal(r.code, null);
  assert.ok(ms < 8000, `settled after ${ms} ms (the grandchild lives 12 s)`);
  await wait(600);   // no late callback or unhandled error follows (a failure would surface as a test error)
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

test('hook: a failed pull leaves the window open; the next start checks again', async () => {
  const w = world();
  try {
    writeFileSync(join(w.fakeDir, 'pull.txt'), 'fail');
    hook(w);
    assert.ok(await until(() => /pull failed/.test(w.log())), w.log());
    assert.ok(await idle(w));
    assert.equal(w.reads(), 1);
    assert.equal(existsSync(w.done), false, 'a failed pull must not start the window');
    assert.equal(existsSync(w.lastPull), false);
    writeFileSync(join(w.fakeDir, 'pull.txt'), 'ok');
    hook(w);
    assert.ok(await until(() => w.reads() === 2), 'the next start reads again');
    assert.ok(await until(() => existsSync(w.done)), w.log());
    assert.ok(existsSync(w.lastPull));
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
    assert.equal(logCount(w, SKIP_HELD), 1, 'the start was skipped because a check is running');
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
    assert.equal(logCount(w, SKIP_FRESH), 1, 'the second start was skipped because the default window was already answered');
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
