/**
 * 0.11.0 `accounts ready`: auto rectify. When `behind-target` is the ONLY NO-GO reason, the existing hidden rectify child runs once, the behind copies
 * are counted again and the reason is dropped when none are left. Never with another reason, with `--no-fix`, or while a switch is in progress.
 * Fixture homes and stores only; the child process is replaced (child_process.spawnSync is stubbed), so no node, rectify or app is ever started.
 */

import './sandbox-env.mjs';   // must stay the first import: a run without --import must still never touch ~/.claude/session-sync (guard: sandbox.test.mjs)
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { runReady, formatReady } from '../lib/accounts/ready.mjs';
import { emptyState, saveState, accPath } from '../lib/accounts/state.mjs';
import { pairKey } from '../lib/accounts/folders.mjs';
import { makeRoot, makeClock, addFolder, putRecord, uuid, setMtime } from './fixtures/store.mjs';

const A = uuid('a', 1); const B = uuid('b', 1);
const OA = uuid('1', 1); const OB = uuid('2', 2);
const tmps = [];
afterEach(() => { for (const d of tmps.splice(0)) try { rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } });

test('sandbox: the home the tests run under is the sandbox, never the real one', () => {
  assert.ok(process.env.SESSION_SYNC_TEST_SANDBOX, 'run with --import ./test/sandbox-env.mjs');
  assert.ok(homedir().startsWith(process.env.SESSION_SYNC_TEST_SANDBOX), homedir());
});

const put = (p, text) => { mkdirSync(join(p, '..'), { recursive: true }); writeFileSync(p, text); };

/** A linked two-account world, a cache copy 0.5.17, a live waiter at 0.5.17 (so no takeover child runs) and one behind record copy in the target account B. */
function world({ behind = true } = {}) {
  const r = makeRoot('autofix');
  tmps.push(r.root);
  const home = mkdtempSync(join(tmpdir(), 'ss-autofix-home-'));
  tmps.push(home);
  const clock = makeClock();
  const fA = addFolder(r.store, A, OA);
  const fB = addFolder(r.store, B, OB);
  const state = emptyState(r.store);
  state.linked = true;
  state.pairs[pairKey(A, B)] = { answer: 'yes' };
  state.signed = { acct: A, at: 1, prev: B, cooling: {}, unloadedAt: { [B]: 1000 } };
  saveState(r.ctx, state);
  const cache = join(home, '.claude', 'plugins', 'cache', 'goodstuff', 'session-sync', '0.5.17');
  put(join(cache, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'session-sync', version: '0.5.17' }));
  put(join(cache, 'lib', 'cli.mjs'), 'new');
  writeFileSync(accPath(r.ctx, 'waiter.json'), JSON.stringify({ pid: process.pid, heartbeatAt: new Date(r.ctx.now()).toISOString(), armedAt: new Date(r.ctx.now()).toISOString(), reasons: ['watch'] }));
  writeFileSync(accPath(r.ctx, 'waiter.claim'), JSON.stringify({ pid: process.pid, at: r.ctx.now(), version: '0.5.17' }));
  const loser = join(fB.path, `local_${uuid('c', 1)}.json`);
  if (behind) {
    const base = clock.tick();
    putRecord(fA.path, 1, { lastActivityAt: '2026-10-01T12:00:00.000Z', completedTurns: 3 }, base + 5000);
    putRecord(fB.path, 1, { lastActivityAt: '2026-10-01T10:00:00.000Z', completedTurns: 1 }, 500);   // settled before the unload at 1000: behind, not running
    setMtime(join(fA.path, `local_${uuid('c', 1)}.json`), base + 5000);
  }
  const deps = { app: () => ({ running: true, signedIn: A, startedAtMs: 0 }), listProcs: async () => null, identityStored: () => true, sleep: async () => {}, waitMs: 0, config: () => ({ enabled: true }), share: () => ({ browsers: {} }), emails: () => ({}), goLive: () => null };
  return { r, ctx: r.ctx, home, clock, fA, fB, cache, loser, state, deps,
    run: (o = {}) => runReady(r.ctx, { home, self: { path: cache, version: '0.5.17' }, to: B, ...o, deps: { ...deps, ...(o.deps ?? {}) } }) };
}

/** Replace child_process.spawnSync (ready.mjs imports it by name; syncBuiltinESMExports carries the swap to the live binding) for the duration of `body`. */
async function withSpawn(stub, body) {
  const orig = cp.spawnSync;
  const calls = [];
  cp.spawnSync = (cmd, args, opts) => { calls.push({ cmd, args, opts }); return stub(cmd, args, opts); };
  syncBuiltinESMExports();
  try { return await body(calls); } finally { cp.spawnSync = orig; syncBuiltinESMExports(); }
}
const fixed = (w) => () => { try { unlinkSync(w.loser); } catch { /* already gone */ } return { status: 0, error: null }; };   // "rectify": the behind copy is gone
const idle = () => ({ status: 0, error: null });                                                                     // a rectify that repaired nothing

test('auto rectify: only behind-target: the hidden rectify child runs (windowsHide on the spawn), the reason is dropped when it reaches 0', async () => {
  const w = world();
  await withSpawn(fixed(w), async (calls) => {
    const r = await w.run();
    assert.equal(calls.length, 1, 'exactly one child');
    assert.equal(calls[0].cmd, process.execPath);
    assert.deepEqual(calls[0].args, [join(w.cache, 'lib', 'cli.mjs'), 'accounts', 'rectify', '--json', '--no-remote']);
    assert.equal(calls[0].opts.windowsHide, true, 'the child must never open a window');
    assert.ok(calls[0].opts.timeout >= 5000 && calls[0].opts.timeout <= 60 * 1000, String(calls[0].opts.timeout));
    assert.equal(r.verdict, 'GO', JSON.stringify(r.reasons));
    assert.deepEqual(r.reasons, []);
    assert.deepEqual([r.behind.target, r.behind.source], [0, 0]);
    assert.deepEqual(r.autoRectify, { ran: true, ok: true, before: 1, after: 0, reason: null });
    assert.ok(formatReady(r).some((l) => /^auto rectify: ran, behind target copies 1 -> 0$/.test(l)), formatReady(r).join('\n'));
  });
});

test('auto rectify: still behind after rectify: the NO-GO stays and says how many are left', async () => {
  const w = world();
  await withSpawn(idle, async (calls) => {
    const r = await w.run();
    assert.equal(calls.length, 1);
    assert.equal(r.verdict, 'NO-GO');
    assert.deepEqual(r.reasons.map((x) => x.code), ['behind-target']);
    assert.equal(r.autoRectify.ran, true);
    assert.equal(r.autoRectify.ok, true);
    assert.equal(r.autoRectify.before, 1);
    assert.equal(r.autoRectify.after, 1);
    assert.ok(r.autoRectify.after > 0);
    assert.equal(r.behind.target, 1);
  });
});

test('auto rectify: a failing child (spawn error) is reported and the NO-GO stays', async () => {
  const w = world();
  await withSpawn(() => ({ status: null, error: new Error('spawn boom') }), async (calls) => {
    const r = await w.run();
    assert.equal(calls.length, 1);
    assert.equal(r.verdict, 'NO-GO');
    assert.equal(r.autoRectify.ran, true);
    assert.equal(r.autoRectify.ok, false);
    assert.match(r.autoRectify.reason, /spawn boom/);
  });
});

test('auto rectify: behind-target plus mid-turn: no rectify', async () => {
  const w = world();
  putRecord(w.fB.path, 2, { lastActivityAt: '2026-10-01T12:00:00.000Z' }, w.clock.tick());   // alone in the parked account's folder, written after the unload: still running
  await withSpawn(fixed(w), async (calls) => {
    const r = await w.run();
    assert.equal(calls.length, 0, 'no child');
    assert.equal(r.verdict, 'NO-GO');
    assert.deepEqual(r.reasons.map((x) => x.code).sort(), ['behind-target', 'mid-turn']);
    assert.deepEqual(r.autoRectify, { ran: false, ok: null, before: 1, after: 1, reason: 'other-reasons' });
    assert.equal(r.behind.target, 1);
  });
});

test('auto rectify: behind-target plus a waiter that is not running: no rectify', async () => {
  const w = world();
  for (const f of ['waiter.json', 'waiter.claim']) unlinkSync(accPath(w.ctx, f));
  await withSpawn(fixed(w), async (calls) => {
    const r = await w.run({ deps: { app: () => ({ running: false, signedIn: null, startedAtMs: 0 }) } });
    assert.ok(r.reasons.some((x) => x.code === 'waiter-not-running'));
    assert.equal(calls.length, 0);
    assert.equal(r.autoRectify.ran, false);
    assert.equal(r.autoRectify.reason, 'other-reasons');
  });
});

test('auto rectify: --no-fix: no rectify', async () => {
  const w = world();
  await withSpawn(fixed(w), async (calls) => {
    const r = await w.run({ noFix: true });
    assert.equal(calls.length, 0);
    assert.equal(r.verdict, 'NO-GO');
    assert.deepEqual(r.reasons.map((x) => x.code), ['behind-target']);
    assert.deepEqual(r.autoRectify, { ran: false, ok: null, before: 1, after: 1, reason: 'no-fix' });
  });
});

test('auto rectify: not while a switch is in progress (cooling window, a go-live, or an account the watcher has not noted)', async () => {
  for (const [label, tweak] of [
    ['cooling', (w) => { w.state.signed.cooling = { [B]: w.ctx.now() + 10 * 1000 }; saveState(w.ctx, w.state); return {}; }],
    ['go-live', () => ({ goLive: () => ({ result: { status: 'waiting' } }) })],
    ['unnoted sign-in', (w) => { w.state.signed.acct = B; saveState(w.ctx, w.state); return {}; }],   // the app is on A, the watcher has only noted B
  ]) {
    const w = world();
    const deps = tweak(w);
    await withSpawn(fixed(w), async (calls) => {
      const r = await w.run({ deps });
      assert.equal(calls.length, 0, label);
      assert.equal(r.autoRectify.ran, false, label);
      assert.equal(r.autoRectify.reason, 'switch-in-progress', `${label}: ${JSON.stringify(r.autoRectify)} ${JSON.stringify(r.reasons)}`);
    });
  }
});

test('auto rectify: nothing behind in the target: no child, autoRectify says not-needed', async () => {
  const w = world({ behind: false });
  await withSpawn(fixed(w), async (calls) => {
    const r = await w.run();
    assert.equal(calls.length, 0);
    assert.equal(r.verdict, 'GO', JSON.stringify(r.reasons));
    assert.deepEqual(r.autoRectify, { ran: false, ok: null, before: 0, after: 0, reason: 'not-needed' });
  });
});

test('auto rectify: when the takeover already ran the rectify child, it does not run a second one', async () => {
  const w = world();
  writeFileSync(accPath(w.ctx, 'waiter.claim'), JSON.stringify({ pid: process.pid, at: w.ctx.now(), version: '0.5.16' }));   // an old waiter: the takeover child runs
  const seen = [];
  const child = (cli) => { seen.push(cli); writeFileSync(accPath(w.ctx, 'waiter.claim'), JSON.stringify({ pid: process.pid, at: w.ctx.now(), version: '0.5.17' })); return { ok: true, status: 0 }; };
  const r = await w.run({ self: { path: w.cache, version: '0.5.11' }, deps: { child } });
  assert.equal(seen.length, 1, 'only the takeover child');
  assert.equal(r.waiter.take?.mode ?? r.waiter.takeover?.mode, 'child');
  assert.equal(r.autoRectify.ran, false);
  assert.equal(r.autoRectify.reason, 'rectified-by-takeover');
  assert.equal(r.verdict, 'NO-GO');
});
