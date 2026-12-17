/**
 * `accounts ready` (0.5.17): the copies list, the rpm backup and mirror, the waiter takeover, the behind and mid-turn checks, GO or NO-GO,
 * the CLI exit codes, and the SessionStart hook's takeover. Fixture homes and stores only; no real waiter or app is started.
 */

import './sandbox-env.mjs';   // must stay the first import: a run without --import must still never touch ~/.claude/session-sync (guard: sandbox.test.mjs)
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runReady, resolveTarget, waiterOlderThanSelf, formatReady, ReadyError } from '../lib/accounts/ready.mjs';
import { emptyState, saveState, accPath } from '../lib/accounts/state.mjs';
import { pairKey } from '../lib/accounts/folders.mjs';
import { addWaiver, removeWaiver } from '../lib/accounts/connsets.mjs';
import { makeRoot, makeClock, addFolder, putRecord, uuid, setMtime } from './fixtures/store.mjs';
import { CLI } from './fixtures/cliworld.mjs';

const A = uuid('a', 1); const B = uuid('b', 1);
const OA = uuid('1', 1); const OB = uuid('2', 2);
const tmps = [];
const tmp = (l) => { const d = mkdtempSync(join(tmpdir(), `ss-ready-${l}-`)); tmps.push(d); return d; };
afterEach(() => { for (const d of tmps.splice(0)) try { rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } });

const put = (p, text) => { mkdirSync(join(p, '..'), { recursive: true }); writeFileSync(p, text); };
const plugin = (root, version, files = {}) => {
  put(join(root, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'session-sync', version }));
  for (const [k, v] of Object.entries(files)) put(join(root, ...k.split('/')), v);
};

/** A linked two-account world, a home with a cache copy 0.5.17 and an app copy 0.5.11 under each account, a live waiter at `waiterVersion`. */
function world({ waiterVersion = '0.5.16', rpmVersion = '0.5.11', linked = true } = {}) {
  const r = makeRoot('ready');
  tmps.push(r.root);
  const home = tmp('home');
  const clock = makeClock();
  const fA = addFolder(r.store, A, OA);
  const fB = addFolder(r.store, B, OB);
  const state = emptyState(r.store);
  state.linked = linked;
  state.pairs[pairKey(A, B)] = { answer: 'yes' };
  state.signed = { acct: A, at: 1, prev: B, cooling: {}, unloadedAt: { [B]: 1000 } };
  saveState(r.ctx, state);
  const cache = join(home, '.claude', 'plugins', 'cache', 'goodstuff', 'session-sync', '0.5.17');
  plugin(cache, '0.5.17', { 'lib/cli.mjs': 'new', 'lib/new.mjs': 'n', 'skills/x/SKILL.md': 's' });
  const rpm = {};
  for (const [name, a, o] of [['a', A, OA], ['b', B, OB]]) {
    const root = join(r.userData, 'rpm', a.slice(0, 8), o.slice(0, 8), 'plugin_01TEST');
    plugin(root, rpmVersion, { 'lib/cli.mjs': 'old', 'lib/gone.mjs': 'g' });
    mkdirSync(join(root, '.in_use'), { recursive: true });
    rpm[name] = root;
  }
  const setWaiter = (version) => {
    if (version === null) { for (const f of ['waiter.json', 'waiter.claim']) try { unlinkSync(accPath(r.ctx, f)); } catch { /* none */ } return; }
    writeFileSync(accPath(r.ctx, 'waiter.json'), JSON.stringify({ pid: process.pid, heartbeatAt: new Date(r.ctx.now()).toISOString(), armedAt: new Date(r.ctx.now()).toISOString(), reasons: ['watch'] }));
    writeFileSync(accPath(r.ctx, 'waiter.claim'), JSON.stringify({ pid: process.pid, at: r.ctx.now(), version }));
  };
  setWaiter(waiterVersion);
  const calls = { replace: 0, launch: [], child: [] };
  const deps = {
    app: () => ({ running: true, signedIn: A, startedAtMs: 0 }),
    replaceOld: () => { calls.replace++; setWaiter(null); return { replaced: true }; },
    launch: (args, o) => { calls.launch.push({ args, cli: o.cli }); setWaiter('0.5.17'); return { ok: true, pid: 1 }; },
    child: (cli) => { calls.child.push(cli); setWaiter('0.5.17'); return { ok: true, status: 0 }; },
    listProcs: async () => null, identityStored: () => true,
    sleep: async () => {}, waitMs: 0, config: () => ({ enabled: true }), share: () => ({ browsers: {} }), emails: () => ({}),
  };
  return { r, ctx: r.ctx, home, clock, fA, fB, cache, rpm, calls, deps, setWaiter, state,
    run: (o = {}) => runReady(r.ctx, { home, self: { path: cache, version: '0.5.17' }, ...o, deps: { ...deps, ...(o.deps ?? {}) } }) };
}

/** Make `fn` of node:fs fail for the paths `bad(p)` accepts, for the duration of `body`; the ESM named imports follow through syncBuiltinESMExports. */
function failing(fn, bad, body) {
  const orig = fs[fn];
  fs[fn] = (p, ...rest) => { if (bad(String(p))) { const e = new Error(`injected ${fn} failure`); e.code = 'EPERM'; throw e; } return orig(p, ...rest); };
  syncBuiltinESMExports();
  const done = () => { fs[fn] = orig; syncBuiltinESMExports(); };
  let res;
  try { res = body(); } catch (e) { done(); throw e; }
  if (res && typeof res.then === 'function') return res.finally(done);
  done();
  return res;
}
const versionOf = (root) => JSON.parse(readFileSync(join(root, '.claude-plugin', 'plugin.json'), 'utf8')).version;
const norm = (p) => p.replace(/\\/g, '/');

test('resolveTarget: full id, unique prefix, ambiguous, unknown; default is the one other account', () => {
  const accts = [A, B];
  assert.equal(resolveTarget(accts, B, A), B);
  assert.equal(resolveTarget(accts, 'BBBB', A), B);
  assert.equal(resolveTarget(accts, null, A), B);
  assert.equal(resolveTarget(accts, null, B), A);
  assert.throws(() => resolveTarget(['aaaaaaaa-1', 'aaaabbbb-2'], 'aaaa', null), /matches 2/);
  assert.throws(() => resolveTarget(accts, 'zz', A), /no such account/);
  assert.throws(() => resolveTarget(accts, null, null), /not known/);
  assert.throws(() => resolveTarget([A, B, uuid('c', 1)], null, A), /several/);
});

test('ready: an old app copy is backed up and mirrored, the old waiter is replaced from this (newest) copy, an idle linked pair is GO', async () => {
  const w = world();
  const r = await w.run({ to: 'bbbb' });
  assert.equal(r.verdict, 'GO', JSON.stringify(r.reasons));
  assert.equal(r.target, B.slice(0, 8));
  const rpm = r.copies.filter((c) => c.kind === 'desktop');
  assert.equal(rpm.length, 2);
  for (const c of rpm) {
    assert.equal(c.action, 'mirrored');
    assert.equal(c.from, '0.5.11');
    assert.ok(existsSync(join(c.backup, 'lib', 'gone.mjs')), 'the backup holds the old copy');
    assert.ok(c.backup.includes('plugin-backups'), 'one backup location: accounts/plugin-backups');
  }
  for (const root of Object.values(w.rpm)) {
    assert.equal(JSON.parse(readFileSync(join(root, '.claude-plugin', 'plugin.json'), 'utf8')).version, '0.5.17');
    assert.equal(readFileSync(join(root, 'lib', 'cli.mjs'), 'utf8'), 'new');
    assert.ok(!existsSync(join(root, 'lib', 'gone.mjs')) && existsSync(join(root, '.in_use')));
  }
  assert.match(readFileSync(join(w.ctx.acc, 'plugin-mirror.log'), 'utf8'), /"via":"ready"/, 'one log');
  assert.equal(w.calls.replace, 1);
  assert.equal(w.calls.launch.length, 1);
  assert.deepEqual(w.calls.launch[0].args, ['accounts', 'wait', '--reason', 'watch']);
  assert.equal(w.calls.launch[0].cli, join(w.cache, 'lib', 'cli.mjs'), 'the new waiter starts from the newest copy');
  assert.equal(r.waiter.before.version, '0.5.16');
  assert.equal(r.waiter.after.version, '0.5.17');
  assert.deepEqual(w.calls.child, []);
  assert.ok(formatReady(r)[0] === 'GO');
});

test('ready: when this process is not the newest copy the takeover is a hidden child run from the newest copy', async () => {
  const w = world();
  const r = await w.run({ self: { path: w.rpm.a, version: '0.5.11' } });
  assert.equal(w.calls.replace, 0);
  assert.deepEqual(w.calls.child, [join(w.cache, 'lib', 'cli.mjs')]);
  assert.equal(r.waiter.takeover.mode, 'child');
  assert.equal(r.verdict, 'GO', JSON.stringify(r.reasons));
});

test('ready: a current waiter is left alone; no waiter with the app running is started; a takeover that fails is a NO-GO', async () => {
  const cur = world({ waiterVersion: '0.5.17' });
  const r1 = await cur.run();
  assert.equal(cur.calls.replace + cur.calls.launch.length + cur.calls.child.length, 0);
  assert.equal(r1.verdict, 'GO');

  const none = world({ waiterVersion: null });
  const r2 = await none.run();
  assert.equal(none.calls.launch.length, 1);
  assert.equal(r2.verdict, 'GO');

  const stuck = world();
  const r3 = await stuck.run({ deps: { replaceOld: () => ({ replaced: false, reason: 'busy' }) } });
  assert.equal(r3.verdict, 'NO-GO');
  assert.ok(r3.reasons.some((x) => x.code === 'waiter-old'), JSON.stringify(r3.reasons));
  assert.equal(r3.waiter.takeover.ok, false);

  const gone = world({ waiterVersion: null });
  const r4 = await gone.run({ deps: { app: () => ({ running: false, signedIn: null, startedAtMs: 0 }), } , to: 'bbbb' });
  assert.ok(r4.reasons.some((x) => x.code === 'waiter-not-running'));
});

test('ready: behind copies in the target account are a NO-GO; the source account\'s are info', async () => {
  const w = world({ waiterVersion: '0.5.17' });
  const base = w.clock.tick();
  putRecord(w.fA.path, 1, { lastActivityAt: '2026-10-01T12:00:00.000Z', completedTurns: 3 }, base + 5000);
  putRecord(w.fB.path, 1, { lastActivityAt: '2026-10-01T10:00:00.000Z', completedTurns: 1 }, base);
  setMtime(join(w.fA.path, `local_${uuid('c', 1)}.json`), base + 5000);
  const toB = await w.run({ to: B });
  assert.equal(toB.verdict, 'NO-GO');
  assert.deepEqual([toB.behind.target, toB.behind.source], [1, 0]);
  assert.ok(toB.reasons.some((x) => x.code === 'behind-target'));
  const toA = await w.run({ to: A });
  assert.ok(!toA.reasons.some((x) => x.code === 'behind-target'), JSON.stringify(toA.reasons));   // (the lone copy in the parked account's folder also reads as a session running there)
  assert.deepEqual([toA.behind.target, toA.behind.source], [0, 1]);
  assert.deepEqual(toA.behind.sourceIds, [uuid('c', 1).slice(0, 8)]);
});

test('ready: a behind copy on the source side only is a GO; equal rpm versions do nothing (no backup, no write)', async () => {
  const w = world({ waiterVersion: '0.5.17', rpmVersion: '0.5.17' });
  const base = w.clock.tick();
  putRecord(w.fB.path, 1, { lastActivityAt: '2026-10-01T12:00:00.000Z', completedTurns: 3 }, 500);   // target side is the winner (settled before the unload at 1000, so not mid-turn)
  putRecord(w.fA.path, 1, { lastActivityAt: '2026-10-01T10:00:00.000Z', completedTurns: 1 }, 400);   // source side is behind
  const r = await w.run({ to: B });
  assert.deepEqual([r.behind.target, r.behind.source], [0, 1]);
  assert.equal(r.verdict, 'GO', JSON.stringify(r.reasons));
  for (const c of r.copies.filter((x) => x.kind === 'desktop')) { assert.equal(c.action, 'current'); assert.equal(c.backup, undefined); }
  assert.ok(!existsSync(join(w.home, '.claude', 'backups')) && !existsSync(join(w.ctx.acc, 'plugin-backups')), 'an equal copy is never backed up');
  for (const root of Object.values(w.rpm)) assert.equal(readFileSync(join(root, 'lib', 'cli.mjs'), 'utf8'), 'old', 'and never rewritten');
});

test('ready: a mirror that fails (source folder unreadable) is reported failed, deletes nothing and is a NO-GO', async () => {
  const w = world({ waiterVersion: '0.5.17' });
  const r = await failing('readdirSync', (p) => norm(p) === norm(join(w.cache, 'lib')), () => w.run({ to: B }));
  const rpm = r.copies.filter((c) => c.kind === 'desktop');
  assert.ok(rpm.length === 2 && rpm.every((c) => c.action === 'failed' && /injected readdirSync/.test(c.error)), JSON.stringify(rpm));
  assert.equal(r.verdict, 'NO-GO');
  assert.ok(r.reasons.some((x) => x.code === 'rpm-copy-failed'));
  for (const root of Object.values(w.rpm)) {
    assert.equal(versionOf(root), '0.5.11', 'the label stays old');
    assert.ok(existsSync(join(root, 'lib', 'gone.mjs')) && existsSync(join(root, 'lib', 'cli.mjs')), 'nothing was deleted');
  }
});

test('ready: a waiter that is busy (holds the lock) is retried until the lock clears, then replaced', async () => {
  const w = world();
  let n = 0; const naps = [];
  const r = await w.run({ deps: {
    replaceOld: () => { n++; if (n < 4) return { replaced: false, reason: 'busy' }; w.setWaiter(null); return { replaced: true }; },
    sleep: async (ms) => { naps.push(ms); },
  } });
  assert.equal(r.verdict, 'GO', JSON.stringify(r.reasons));
  assert.equal(r.waiter.takeover.attempts, 4);
  assert.equal(r.waiter.takeover.waitedMs, 6000);
  assert.equal(r.waiter.takeover.replaced, true);
});

test('ready: a waiter busy throughout is a NO-GO after the bound, and the reason says to rerun', async () => {
  const w = world();
  let n = 0;
  const r = await w.run({ deps: { replaceOld: () => { n++; return { replaced: false, reason: 'busy' }; }, sleep: async () => {} } });
  assert.equal(r.verdict, 'NO-GO');
  assert.equal(r.waiter.takeover.ok, false);
  assert.equal(r.waiter.takeover.waitedMs, 45000);
  assert.equal(r.waiter.takeover.attempts, n);
  assert.ok(n > 2 && n <= 30);
  assert.match(r.waiter.takeover.reason, /rerun/);
  assert.ok(r.reasons.some((x) => x.code === 'waiter-old' && /rerun/.test(x.text)), JSON.stringify(r.reasons));
});

test('ready: the waiter takeover child gets a capped time, and the app-stopped NO-GO tells how to proceed', async () => {
  const w = world();
  const seen = [];
  await w.run({ self: { path: w.rpm.a, version: '0.5.11' }, deps: { child: (cli, ms) => { seen.push(ms); w.setWaiter('0.5.17'); return { ok: true, status: 0 }; } } });
  assert.equal(seen.length, 1);
  assert.ok(seen[0] <= 60 * 1000 && seen[0] >= 5000, String(seen[0]));
  const gone = world({ waiterVersion: null });
  const r = await gone.run({ deps: { app: () => ({ running: false, signedIn: null, startedAtMs: 0 }) }, to: 'bbbb' });
  assert.ok(r.reasons.find((x) => x.code === 'waiter-not-running').text.includes('start Claude'));
});

test('ready: a session still running in the account that is not loaded is a NO-GO', async () => {
  const w = world({ waiterVersion: '0.5.17' });
  putRecord(w.fB.path, 2, { lastActivityAt: '2026-10-01T12:00:00.000Z' }, w.clock.tick());   // alone in the parked account's folder, written after the unload
  const r = await w.run({ to: B });
  assert.equal(r.verdict, 'NO-GO');
  assert.equal(r.midTurn.length, 1);
  assert.equal(r.midTurn[0].id, uuid('c', 2).slice(0, 8));
  assert.ok(r.reasons.some((x) => x.code === 'mid-turn'));
});

test('ready (0.9.2): a held copy with no running CLI is a stale hold: told, not a NO-GO', async () => {
  const w = world({ waiterVersion: '0.5.17' });
  putRecord(w.fB.path, 2, { lastActivityAt: '2026-10-01T12:00:00.000Z', title: 'Old chat' }, w.clock.tick());
  const r = await w.run({ to: B, deps: { listProcs: async () => [{ pid: 7, ids: [uuid('d', 9)], resume: [uuid('d', 9)] }] } });
  assert.equal(r.verdict, 'GO', JSON.stringify(r.reasons));
  assert.equal(r.midTurn.length, 0);
  assert.equal(r.staleHolds.length, 1);
  assert.equal(r.staleHolds[0].title, 'Old chat');
  const wn = r.warnings.find((x) => x.code === 'held-stale');
  assert.ok(wn && /Old chat has no running CLI: stale hold, safe to switch/.test(wn.text), JSON.stringify(r.warnings));
  assert.ok(formatReady(r).includes('WARN held copy of Old chat has no running CLI: stale hold, safe to switch'));
});

test('ready (0.9.2): a held copy whose CLI runs (--resume or --session-id) stays a mid-turn NO-GO', async () => {
  for (const ids of [[uuid('d', 2)], [uuid('d', 2).toUpperCase()]]) {
    const w = world({ waiterVersion: '0.5.17' });
    putRecord(w.fB.path, 2, { lastActivityAt: '2026-10-01T12:00:00.000Z' }, w.clock.tick());
    const r = await w.run({ to: B, deps: { listProcs: async () => [{ pid: 7, ids, resume: [] }] } });
    assert.equal(r.verdict, 'NO-GO');
    assert.equal(r.midTurn.length, 1);
    assert.equal(r.staleHolds.length, 0);
    assert.ok(r.reasons.some((x) => x.code === 'mid-turn'));
    assert.ok(!r.warnings.some((x) => x.code === 'held-stale'));
  }
});

test('ready (0.9.2): an unreadable process list (null or a throw) keeps the mid-turn NO-GO', async () => {
  for (const listProcs of [async () => null, async () => { throw new Error('boom'); }]) {
    const w = world({ waiterVersion: '0.5.17' });
    putRecord(w.fB.path, 2, { lastActivityAt: '2026-10-01T12:00:00.000Z' }, w.clock.tick());
    const r = await w.run({ to: B, deps: { listProcs } });
    assert.equal(r.verdict, 'NO-GO');
    assert.equal(r.midTurn.length, 1);
    assert.equal(r.staleHolds.length, 0);
  }
});

test('ready (0.9.2): a clean empty list is stale; a record with no CLI session id or bad JSON stays NO-GO; held entries add no printed fields', async () => {
  const w = world({ waiterVersion: '0.5.17' });
  putRecord(w.fB.path, 2, { lastActivityAt: '2026-10-01T12:00:00.000Z' }, w.clock.tick());
  const empty = await w.run({ to: B, deps: { listProcs: async () => [] } });
  assert.equal(empty.verdict, 'GO');
  assert.equal(empty.staleHolds.length, 1);
  const no = world({ waiterVersion: '0.5.17' });
  putRecord(no.fB.path, 2, { lastActivityAt: '2026-10-01T12:00:00.000Z', cliSessionId: null }, no.clock.tick());
  const r1 = await no.run({ to: B, deps: { listProcs: async () => [] } });
  assert.equal(r1.verdict, 'NO-GO');
  assert.equal(r1.midTurn.length, 1);
  const bad = world({ waiterVersion: '0.5.17' });
  const p = putRecord(bad.fB.path, 2, { lastActivityAt: '2026-10-01T12:00:00.000Z' }, bad.clock.tick());
  writeFileSync(p, '{not json');
  setMtime(p, bad.clock.tick());
  const r2 = await bad.run({ to: B, deps: { listProcs: async () => [] } });
  assert.equal(r2.verdict, 'NO-GO');
  assert.equal(r2.midTurn.length, 1);
  assert.deepEqual(Object.keys(r2.midTurn[0]).sort(), ['id', 'runningIn']);
});

test('ready: an app copy of the target account that cannot be brought up to the cache is a NO-GO; an unlinked pair is a NO-GO', async () => {
  const w = world({ waiterVersion: '0.5.17' });
  const r = await w.run({ to: B, home: tmp('empty-home'), self: { path: w.cache, version: '0.5.11' } });   // no cache copy at all: nothing to mirror from
  assert.ok(r.copies.filter((c) => c.kind === 'desktop').every((c) => c.action === 'no-cache'));
  const un = world({ linked: false });
  const r2 = await un.run({ to: B });
  assert.equal(r2.verdict, 'NO-GO');
  assert.ok(r2.reasons.some((x) => x.code === 'not-linked'));
  const bad = world({ waiterVersion: '0.5.17' });
  const r3 = await bad.run({ to: B, deps: {} });
  assert.equal(r3.verdict, 'GO');   // control: with the cache present the same world is GO
});

/** 0.5.28: one warm session of the loaded account, with a transcript under the world's home. */
function warmSession(w, n, { title = 'Warm session', minAgo = 10, cr = 130000 } = {}) {
  const now = w.ctx.now();
  putRecord(w.fA.path, n, { title, lastActivityAt: new Date(now - minAgo * 60000).toISOString() }, w.clock.tick());
  const dir = join(w.home, '.claude', 'projects', `C--synthetic-project-${n}`);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${uuid('d', n)}.jsonl`);
  const ts = new Date(now - minAgo * 60000).toISOString();
  writeFileSync(file, `${JSON.stringify({ message: { role: 'assistant', content: [{ type: 'text', text: 'BODY' }], usage: { input_tokens: 2, cache_creation_input_tokens: 10, cache_read_input_tokens: cr } }, type: 'assistant', timestamp: ts })}\n`);
  const m = (now - minAgo * 60000) / 1000;
  fs.utimesSync(file, m, m);
}

test('ready checkpoint (0.5.28): the sessions-active list is in the JSON and text and never changes the verdict; --checkpoint adds the send plan and one log line; without it nothing is logged', async () => {
  const w = world({ waiterVersion: '0.5.17' });
  warmSession(w, 5);
  const plain = await w.run({ to: B });
  assert.equal(plain.checkpoint.sessions.length, 1);
  assert.equal(plain.checkpoint.sessions[0].title, 'Warm session');
  assert.equal(plain.checkpoint.sessions[0].contextK, 130);
  assert.equal(plain.checkpoint.send, null);
  assert.equal(existsSync(accPath(w.ctx, 'checkpoint-sends.log')), false);
  const text = formatReady(plain).join('\n');
  assert.match(text, /sessions active in the last 60 min: 1/);
  assert.match(text, /Warm session .*~130k tokens, no checkpoint; run \/compact after the checkpoint/);
  assert.ok(!text.includes('BODY'));
  const sent = await w.run({ to: B, checkpoint: true, selfSessions: ['some-other-session'] });
  assert.equal(sent.verdict, plain.verdict);
  assert.deepEqual(sent.reasons, plain.reasons);
  assert.equal(sent.checkpoint.send.to.length, 1);
  assert.equal(readFileSync(accPath(w.ctx, 'checkpoint-sends.log'), 'utf8').trim().split('\n').length, 1);
  const me = await w.run({ to: B, checkpoint: true, selfSessions: [uuid('d', 5)] });
  assert.equal(me.checkpoint.send.to.length, 0);
  assert.equal(me.checkpoint.send.skipped[0].reason, 'self');
  assert.equal(readFileSync(accPath(w.ctx, 'checkpoint-sends.log'), 'utf8').trim().split('\n').length, 1);
});

test('ready checkpoint (0.5.28): a failing checkpoint read is a note in the JSON, not an error and not a NO-GO', async () => {
  const w = world({ waiterVersion: '0.5.17' });
  const base = await w.run({ to: B });
  const r = await w.run({ to: B, deps: { checkpoint: () => { throw new Error('boom'); } } });
  assert.equal(r.verdict, base.verdict);
  assert.equal(r.checkpoint.checked, false);
  assert.match(formatReady(r).join('\n'), /not checked \(boom\)/);
});

test('waiterOlderThanSelf: only a live older claim counts, and nothing else is read', () => {
  const w = world({ waiterVersion: '0.5.16' });
  assert.equal(waiterOlderThanSelf(w.ctx, '0.5.17'), true);
  assert.equal(waiterOlderThanSelf(w.ctx, '0.5.16'), false);
  assert.equal(waiterOlderThanSelf(w.ctx, '0.5.15'), false);
  assert.equal(waiterOlderThanSelf(w.ctx, '0.5.17', () => false), false, 'a dead pid is no waiter');
  w.setWaiter(null);
  assert.equal(waiterOlderThanSelf(w.ctx, '0.5.17'), false);
  writeFileSync(accPath(w.ctx, 'waiter.claim'), JSON.stringify({ pid: process.pid, at: 1 }));
  assert.equal(waiterOlderThanSelf(w.ctx, '0.5.17'), true, 'a claim without a version is an older waiter');
});

/* ---------------------------------------------------------------- the CLI and the hook (real cli.mjs, sandbox home) */

import { cworld, cleanupWorlds, A as CA, B as CB } from './fixtures/cliworld.mjs';
afterEach(() => cleanupWorlds());

test('cli: accounts ready exits 2 for an unknown --to and for --to without a value; prints one JSON object with --json', () => {
  const w = cworld();
  w.putState((s) => { s.linked = true; s.pairs[pairKey(CA, CB)] = { answer: 'yes' }; });
  const bad = w.run(['accounts', 'ready', '--to', 'zzzz', '--json']);
  assert.equal(bad.status, 2, bad.stderr);
  assert.equal(JSON.parse(bad.stdout).ok, false);
  const none = w.run(['accounts', 'ready', '--to']);
  assert.equal(none.status, 2);
  const eq = w.run(['accounts', 'ready', '--to=zzzz', '--json']);   // the equals form is parsed, not ignored
  assert.equal(eq.status, 2, eq.stderr);
  assert.match(JSON.parse(eq.stdout).error, /no such account/);
  w.setApp({ running: true, signedIn: CA });
  const r = w.run(['accounts', 'ready', '--to', CB.slice(0, 8), '--json']);
  assert.ok([0, 1].includes(r.status), `${r.status} ${r.stderr}`);
  const j = JSON.parse(r.stdout);
  assert.equal(j.command, 'ready');
  assert.equal(j.verdict, r.status === 0 ? 'GO' : 'NO-GO');
  assert.equal(j.target, CB.slice(0, 8));
  assert.ok(Array.isArray(j.copies) && typeof j.elapsedMs === 'number' && 'before' in j.waiter && 'after' in j.waiter);
  assert.ok('rc' in j, 'the Remote Control name report is part of the JSON');
  assert.ok('checkpoint' in j && Array.isArray(j.checkpoint.sessions) && j.checkpoint.send === null, '0.5.28: the sessions-active list is part of the JSON; nothing is planned without --checkpoint');
});

test('cli: accounts ready exits 2 (not 3) when the desktop store is missing', () => {
  const w = cworld();
  rmSync(w.store, { recursive: true, force: true });
  const r = w.run(['accounts', 'ready', '--json']);
  assert.equal(r.status, 2, `${r.status} ${r.stdout} ${r.stderr}`);
  const j = JSON.parse(r.stdout);
  assert.equal(j.ok, false);
  assert.equal(j.reason, 'no-store');
});

test('cli: launch-detached allows `accounts rectify --from-hook` and nothing longer', () => {
  const w = cworld();
  const log = join(w.home, 'launch.log');
  const ok = w.run(['accounts', 'launch-detached', 'accounts', 'rectify', '--from-hook'], { SESSION_SYNC_TEST_LAUNCH_LOG: log });
  assert.equal(ok.status, 0, ok.stderr);
  assert.deepEqual(JSON.parse(readFileSync(log, 'utf8').trim()), { args: ['accounts', 'rectify', '--from-hook'] });
  const no = w.run(['accounts', 'launch-detached', 'accounts', 'rectify', '--from-hook', '--json'], { SESSION_SYNC_TEST_LAUNCH_LOG: log });
  assert.equal(no.status, 0);   // --from-hook always exits 0; what matters is that nothing was launched (log below)
  const no2 = w.run(['accounts', 'launch-detached', 'accounts', 'rectify'], { SESSION_SYNC_TEST_LAUNCH_LOG: log });
  assert.equal(no2.status, 1);
  assert.equal(readFileSync(log, 'utf8').trim().split('\n').length, 1);
});

test('hook: a live waiter older than this copy starts the takeover through the launcher once; a current or absent waiter starts nothing', () => {
  const w = cworld();
  w.putState((s) => { s.linked = true; s.pairs[pairKey(CA, CB)] = { answer: 'yes' }; });
  const log = join(w.home, 'hook-launch.log');
  const claim = join(w.acc, 'waiter.claim');
  const stamp = join(w.acc, 'hook-rectify.stamp');
  const hook = () => { writeFileSync(stamp, String(Date.now())); return w.run(['auto-pull', '--from-hook'], { SESSION_SYNC_TEST_LAUNCH_LOG: log }); };   // the plain rectify of the hook is held off: only the takeover can launch
  const takeovers = () => (existsSync(log) ? readFileSync(log, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l).args.join(' ')).filter((l) => l === 'accounts rectify --from-hook').length : 0);
  hook();   // no waiter
  assert.equal(takeovers(), 0);
  writeFileSync(claim, JSON.stringify({ pid: process.pid, at: Date.now(), version: '0.0.1' }));   // this test process stands in for an older waiter
  rmSync(stamp, { force: true });
  w.run(['auto-pull', '--from-hook'], { SESSION_SYNC_TEST_LAUNCH_LOG: log });
  assert.equal(takeovers(), 1);
  assert.ok(existsSync(stamp), 'the takeover holds off the plain rectify of the same hook');
  w.run(['auto-pull', '--from-hook'], { SESSION_SYNC_TEST_LAUNCH_LOG: log });   // inside the debounce window
  assert.equal(takeovers(), 1);
  rmSync(log, { force: true });
  rmSync(join(w.acc, 'hook-takeover.stamp'), { force: true });
  const ver = JSON.parse(readFileSync(join(CLI, '..', '..', '.claude-plugin', 'plugin.json'), 'utf8')).version;
  writeFileSync(claim, JSON.stringify({ pid: process.pid, at: Date.now(), version: ver }));
  hook();   // a current waiter
  assert.equal(takeovers(), 0);
});

/* ------------------------------------------------------------------ 0.5.21: connector parity (leg A) */

const entry = (n, over = {}) => ({
  org: null, capturedAt: '2026-01-15T00:00:00.000Z', eventAt: new Date(1_800_000_000_000 - 3600_000).toISOString(), sessionId: `local_${uuid('c', 1)}`, serverCount: n, settled: true, withheld: false,
  intervalStart: null, connectors: Array.from({ length: n }, (_, i) => ({ name: ['Gmail', 'Drive', 'Calendar', 'Notes'][i], url: `https://${['gmail', 'drive', 'cal', 'notes'][i]}.example.test/mcp`, uuid: uuid(over.uuidSeed ?? 'e', i + 1) })), ...over.fields,
});
const putSets = (ctx, a, b) => writeFileSync(accPath(ctx, 'connector-sets.json'), JSON.stringify({ v: 1, cursor: null, accounts: { ...(a ? { [A]: a } : {}), ...(b ? { [B]: b } : {}) } }));
const codes = (r) => r.reasons.map((x) => x.code);
const warns = (r) => (r.warnings ?? []).map((x) => x.code);

test('ready connectors: a target that lacks connectors the loaded account has is a NO-GO with one add line each; the JSON and text carry names and URLs, never uuids', async () => {
  const w = world();
  putSets(w.ctx, entry(4), entry(2, { uuidSeed: 'f' }));
  const r = await w.run({ to: 'bbbb', deps: { emails: () => ({ [B]: 'second@example.test' }) } });
  assert.equal(r.verdict, 'NO-GO');
  assert.ok(codes(r).includes('connectors-missing'));
  assert.match(r.reasons.find((x) => x.code === 'connectors-missing').text, /lacks 2 connector\(s\).*Calendar https:\/\/cal\.example\.test\/mcp.*Notes/);
  assert.deepEqual(r.connectors.missing.map((m) => m.name), ['Calendar', 'Notes']);
  assert.equal(r.connectors.source.count, 4);
  assert.equal(r.connectors.target.count, 2);
  assert.equal(r.connectors.missing[0].add.email, 'second@example.test');
  const text = formatReady(r);
  assert.ok(text.includes('connectors: target bbbbbbbb has 2, loaded aaaaaaaa has 4 (missing 2, waived 0)'), text.join('\n'));
  const add = text.filter((l) => l.startsWith('  add '));
  assert.equal(add.length, 2);
  assert.match(add[0], /^  add Calendar https:\/\/cal\.example\.test\/mcp: claude\.ai Settings > Connectors, signed in as second@example\.test/);
  const all = JSON.stringify(r) + text.join('\n');
  assert.ok(!all.includes(uuid('e', 1)) && !all.includes(uuid('f', 1)), 'no connector uuid is printed');
});

test('ready connectors: the same connectors under other uuids are no reason and no WARN; an extra one on the target is no reason, and a WARN (0.5.23) that the loaded account lacks it', async () => {
  const w = world();
  putSets(w.ctx, entry(3), entry(3, { uuidSeed: 'f' }));
  let r = await w.run({ to: 'bbbb' });
  assert.equal(r.verdict, 'GO', JSON.stringify(r.reasons));
  assert.deepEqual(warns(r), []);
  putSets(w.ctx, entry(3), entry(4, { uuidSeed: 'f' }));
  r = await w.run({ to: 'bbbb' });
  assert.equal(r.verdict, 'GO', JSON.stringify(r.reasons));
  assert.deepEqual(warns(r), ['connectors-active-missing']);
  assert.ok(formatReady(r).some((l) => l.startsWith('WARN ') && /lacks 1 connector\(s\).*Notes.*restore-connectors/.test(l)));
  assert.deepEqual(r.connectors.missing, []);
  assert.deepEqual(r.connectors.extra.map((c) => c.name), ['Notes']);
});

test('ready connectors: WARN lines never block: no captured set for the target, an unsettled set, a capture older than 14 days', async () => {
  const w = world();
  putSets(w.ctx, entry(3), null);
  let r = await w.run({ to: 'bbbb' });
  assert.equal(r.verdict, 'GO', JSON.stringify(r.reasons));
  assert.deepEqual(warns(r), ['connectors-unknown']);
  assert.ok(formatReady(r).some((l) => l.startsWith('WARN ') && /no captured connector set for account bbbbbbbb/.test(l)));
  putSets(w.ctx, entry(3), entry(3, { fields: { settled: false } }));
  r = await w.run({ to: 'bbbb' });
  assert.equal(r.verdict, 'GO');
  assert.deepEqual(warns(r), ['connectors-unsettled']);
  putSets(w.ctx, entry(3), entry(3, { fields: { eventAt: new Date(w.ctx.now() - 20 * 86400_000).toISOString() } }));
  r = await w.run({ to: 'bbbb' });
  assert.equal(r.verdict, 'GO');
  assert.deepEqual(warns(r), ['connectors-stale-capture']);
  putSets(w.ctx, null, entry(3));
  r = await w.run({ to: 'bbbb' });
  assert.equal(r.verdict, 'GO');
  assert.ok(warns(r).includes('connectors-unknown'), 'no set for the loaded account: not compared, not blocked');
  assert.deepEqual(r.connectors.missing, []);
});

test('ready connectors: a waiver turns the NO-GO into a GO with a WARN naming it; it applies to its account only; removing it brings the NO-GO back', async () => {
  const w = world();
  putSets(w.ctx, entry(4), entry(3));
  let r = await w.run({ to: 'bbbb' });
  assert.deepEqual(codes(r), ['connectors-missing']);
  addWaiver(w.ctx, 'Notes', { account: A, reason: 'wrong account' });
  r = await w.run({ to: 'bbbb' });
  assert.deepEqual(codes(r), ['connectors-missing'], 'a waiver for the loaded account does not cover the target');
  addWaiver(w.ctx, 'https://notes.example.test/mcp', { account: B, reason: 'not needed here' });
  r = await w.run({ to: 'bbbb' });
  assert.equal(r.verdict, 'GO', JSON.stringify(r.reasons));
  assert.deepEqual(warns(r), ['connectors-waived']);
  assert.match(r.warnings[0].text, /1 connector\(s\) waived for account bbbbbbbb: Notes/);
  assert.deepEqual(r.connectors.waived.map((x) => x.name), ['Notes']);
  assert.deepEqual(r.connectors.missing, []);
  assert.ok(formatReady(r).includes('connectors: target bbbbbbbb has 3, loaded aaaaaaaa has 4 (missing 0, waived 1)'));
  assert.deepEqual(removeWaiver(w.ctx, 'Notes', { account: A }), { removed: 1 });
  assert.deepEqual(removeWaiver(w.ctx, 'https://notes.example.test/mcp', { account: B }), { removed: 1 });
  r = await w.run({ to: 'bbbb' });
  assert.deepEqual(codes(r), ['connectors-missing']);
  assert.deepEqual(warns(r), []);
});

/* ------------------------------------------------------------------ 0.5.21: connector parity (leg B1): restore key and the enabled gate */

test('ready connectors: the restore key is null with nothing missing, and names the pane route only when the pane is signed in as the target email', async () => {
  const w = world();
  putSets(w.ctx, entry(3), entry(3, { uuidSeed: 'f' }));
  let r = await w.run({ to: 'bbbb' });
  assert.equal(r.restore, null);
  assert.ok(!formatReady(r).some((l) => l.startsWith('restore:')));
  putSets(w.ctx, entry(4), entry(2, { uuidSeed: 'f', fields: { org: OB } }));
  r = await w.run({ to: 'bbbb', deps: { emails: () => ({ [B]: 'second@example.test' }) } });
  assert.equal(r.restore.possible, true);
  assert.equal(r.restore.browser, null);
  assert.match(r.restore.reason, /no browser pane is registered/);
  assert.deepEqual(r.restore.items.map((i) => i.name), ['Calendar', 'Notes']);
  assert.ok(formatReady(r).some((l) => /^restore: steps for a person/.test(l)));
  r = await w.run({ to: 'bbbb', deps: { emails: () => ({ [B]: 'second@example.test' }), share: () => ({ browsers: { pane: { email: 'Second@Example.test' } } }) } });
  assert.equal(r.restore.browser, 'pane');
  assert.ok(formatReady(r).some((l) => /^restore: the app browser pane can add them/.test(l)));
  r = await w.run({ to: 'bbbb', deps: { emails: () => ({ [B]: 'second@example.test' }), share: () => ({ browsers: { pane: { email: 'other@example.test' } } }) } });
  assert.equal(r.restore.browser, null);
  assert.match(r.restore.reason, /signed in as another account/);
  r = await w.run({ to: 'bbbb' });   // no email configured
  assert.equal(r.restore.possible, false);
  assert.match(r.restore.reason, /no email configured/);
  assert.ok(!(JSON.stringify(r.restore)).includes(uuid('e', 1)), 'no connector uuid in the restore data');
});

test('ready connectors: connectorParity.enabled false skips the comparison with one WARN and no restore data; a failing config read keeps it on', async () => {
  const w = world();
  putSets(w.ctx, entry(4), entry(2, { uuidSeed: 'f' }));
  let r = await w.run({ to: 'bbbb', deps: { config: () => ({ enabled: false }) } });
  assert.equal(r.verdict, 'GO', JSON.stringify(r.reasons));
  assert.deepEqual(warns(r), ['connectors-off']);
  assert.equal(r.connectors, null);
  assert.equal(r.restore, null);
  r = await w.run({ to: 'bbbb', deps: { config: () => { throw new Error('unreadable'); } } });
  assert.deepEqual(codes(r), ['connectors-missing']);
});

/* ------------------------------------------------------------------ 0.5.21 fix round 2: both sets judged (F5 F6 F7), no redacted URL printed */

test('ready connectors: an unsettled, withheld or stale TARGET with connectors that look missing is a WARN naming them, never a NO-GO, and no restore plan', async () => {
  const w = world();
  const old = new Date(w.ctx.now() - 20 * 86400_000).toISOString();
  for (const [fields, code] of [[{ settled: false }, 'connectors-unsettled'], [{ withheld: true }, 'connectors-withheld'], [{ eventAt: old }, 'connectors-stale-capture']]) {
    putSets(w.ctx, entry(4), entry(2, { uuidSeed: 'f', fields }));
    const r = await w.run({ to: 'bbbb', deps: { emails: () => ({ [B]: 'second@example.test' }) } });
    assert.equal(r.verdict, 'GO', `${code}: ${JSON.stringify(r.reasons)}`);
    assert.deepEqual(codes(r), []);
    assert.ok(warns(r).includes('connectors-missing-unconfirmed') && warns(r).includes(code), `${code}: ${warns(r)}`);
    assert.match(r.warnings.find((x) => x.code === 'connectors-missing-unconfirmed').text, /Calendar.*Notes/);
    assert.equal(r.connectors.confirmed, false);
    assert.equal(r.restore, null, 'no restore plan for an unconfirmed gap');
  }
  putSets(w.ctx, entry(4), entry(2, { uuidSeed: 'f' }));   // settled, full, recent: the NO-GO stands
  const r = await w.run({ to: 'bbbb' });
  assert.deepEqual(codes(r), ['connectors-missing']);
  assert.equal(r.connectors.confirmed, true);
});

test('ready connectors: an unsettled, withheld or stale SOURCE gets its own WARN so a GO is not taken for a full match', async () => {
  const w = world();
  const old = new Date(w.ctx.now() - 20 * 86400_000).toISOString();
  for (const [fields, code] of [[{ settled: false }, 'connectors-source-unsettled'], [{ withheld: true }, 'connectors-source-withheld'], [{ eventAt: old }, 'connectors-source-stale-capture']]) {
    putSets(w.ctx, entry(2, { fields }), entry(2, { uuidSeed: 'f' }));
    const r = await w.run({ to: 'bbbb' });
    assert.equal(r.verdict, 'GO', `${code}: ${JSON.stringify(r.reasons)}`);
    assert.deepEqual(warns(r), [code]);
    assert.match(r.warnings[0].text, /may (be short|lack)|may be missing|connectors may be missing/);
  }
  putSets(w.ctx, entry(2, { fields: { settled: false } }), entry(1, { uuidSeed: 'f' }));   // source short but already shows a gap on a solid target: still a NO-GO
  const r = await w.run({ to: 'bbbb' });
  assert.deepEqual(codes(r), ['connectors-missing']);
  assert.ok(warns(r).includes('connectors-source-unsettled'));
});

test('ready connectors: the JSON says whether the sets were compared at all (compared:false when either set is unknown)', async () => {
  const w = world();
  putSets(w.ctx, entry(3), null);
  let r = await w.run({ to: 'bbbb' });
  assert.equal(r.connectors.compared, false);
  putSets(w.ctx, entry(3), entry(3, { uuidSeed: 'f' }));
  r = await w.run({ to: 'bbbb' });
  assert.equal(r.connectors.compared, true);
});

test('ready connectors: a connector whose URL was redacted is named without a URL everywhere ready prints it, with urlHidden set and the how-to in the restore data', async () => {
  const w = world();
  const secret = { name: 'Hooks', url: 'https://hooks.example.test/<redacted>', uuid: uuid('e', 9) };
  putSets(w.ctx, entry(3, { fields: { connectors: [...entry(3).connectors, secret], serverCount: 4 } }), entry(3, { uuidSeed: 'f' }));
  const r = await w.run({ to: 'bbbb', deps: { emails: () => ({ [B]: 'second@example.test' }) } });
  assert.deepEqual(codes(r), ['connectors-missing']);
  assert.match(r.reasons[0].text, /Hooks(?!\s*http)/);
  const m = r.connectors.missing.find((x) => x.name === 'Hooks');
  assert.equal(m.url, null);
  assert.equal(m.urlHidden, true);
  const item = r.restore.items.find((x) => x.name === 'Hooks');
  assert.equal(item.url, null);
  assert.equal(item.urlHidden, true);
  assert.ok(item.getUrl && item.byUrl === null);
  const all = JSON.stringify(r) + formatReady(r).join('\n');
  assert.ok(!all.includes('<redacted>'), 'no redacted URL printed');
  assert.ok(!all.includes('hooks.example.test'));
});

/* ------------------------------------------------------------------ J13 the Remote Control switch forecast (0.9.0) */

const DAYMS = 86400_000;
const isoAt = (ms) => new Date(ms).toISOString();
const SPAWN = 'cse_a';
const rname = (n) => `local_${uuid('c', n)}.json`;

/** `world()` plus the switch history (B 40 days back, A from 5 days back), a projects dir, and a helper for live-spawn sessions under A. */
function rcWorld() {
  const w = world();
  const T_A = w.clock.t - 5 * DAYMS;
  mkdirSync(w.r.acc, { recursive: true });
  writeFileSync(join(w.r.acc, 'switch-history.json'), JSON.stringify([{ at: isoAt(w.clock.t - 40 * DAYMS), acct: B }, { at: isoAt(T_A), acct: A }]));
  const projects = join(w.r.root, 'projects');
  mkdirSync(projects, { recursive: true });
  w.projects = projects;
  /** A live spawn record n in A's folder, dated after A signed in, with a transcript naming the spawn id after T_A (so it is A's). */
  w.live = (n, over = {}) => {
    const p = putRecord(w.fA.path, n, { createdAt: isoAt(T_A + DAYMS), remoteControlSpawn: { ccrSessionId: SPAWN, startedAt: T_A + DAYMS }, bridgeSessionIds: [SPAWN], title: `rc ${n}`, ...over }, w.clock.tick());
    const dir = join(projects, `C--synthetic-project-${n}`);
    mkdirSync(dir, { recursive: true });
    const line = (o) => JSON.stringify(o);
    writeFileSync(join(dir, `${uuid('d', n)}.jsonl`), [
      line({ type: 'user', timestamp: isoAt(T_A + DAYMS), message: 'again' }),
      line({ type: 'bridge-session', sessionId: uuid('d', n), bridgeSessionId: SPAWN, lastSequenceNum: 3 }),
      line({ type: 'assistant', timestamp: isoAt(T_A + DAYMS + 1000), message: 'yes' }),
    ].join('\n') + '\n');
    return p;
  };
  return w;
}

test('J13 ready --to: an own live spawn whose target copy is a hard link is pending, with the warning', async () => {
  const w = rcWorld();
  const src = w.live(1);
  fs.linkSync(src, join(w.fB.path, rname(1)));
  const r = await w.run({ to: 'bbbb', projects: w.projects });
  assert.equal(r.rcSpawn.own, 1);
  assert.equal(r.rcSpawn.safe, 0);
  assert.equal(r.rcSpawn.pending.length, 1);
  assert.equal(r.rcSpawn.pending[0].title, 'rc 1');
  assert.deepEqual(r.rcSpawn.unknown, []);
  const wn = r.warnings.find((x) => x.code === 'rc-spawn-pending');
  assert.ok(wn, JSON.stringify(r.warnings));
  assert.match(wn.text, /^1 session on Remote Control under aaaaaaaa: 0 ready for bbbbbbbb, 1 not yet\. Resuming that one under bbbbbbbb stops it \("policy"\) until the next quit\. The waiter writes the detached copy within seconds while it runs\.$/);
  assert.ok(!/—/.test(wn.text));
  assert.ok(!codes(r).includes('rc-spawn-pending'), 'never a NO-GO reason');
  assert.ok(formatReady(r).some((l) => l.startsWith('remote control sessions: 1 under aaaaaaaa, 0 ready for bbbbbbbb, 1 not yet')));
});

test('J13 ready --to: the waiter not running changes the sentence only', async () => {
  const w = rcWorld();
  fs.linkSync(w.live(1), join(w.fB.path, rname(1)));
  w.setWaiter(null);
  const r = await w.run({ to: 'bbbb', projects: w.projects, deps: { app: () => ({ running: false, signedIn: A, startedAtMs: 0 }) } });
  const wn = r.warnings.find((x) => x.code === 'rc-spawn-pending');
  assert.match(wn.text, /not running, so the copy is written at the next live pass or at quit\.$/);
  assert.ok(!/within seconds/.test(wn.text));
});

test('J13 ready --to: a target copy that is already a projection (spawn detached) is safe, no warning', async () => {
  const w = rcWorld();
  const src = w.live(1);
  const rec = JSON.parse(readFileSync(src, 'utf8'));
  rec.remoteControlSpawn = { ...rec.remoteControlSpawn, detachedAt: w.clock.t };
  rec.bridgeSessionIds = [];
  writeFileSync(join(w.fB.path, rname(1)), JSON.stringify(rec));
  const r = await w.run({ to: 'bbbb', projects: w.projects });
  assert.deepEqual(r.rcSpawn, { own: 1, safe: 1, pending: [], unknown: [] });
  assert.ok(!r.warnings.some((x) => x.code === 'rc-spawn-pending'));
});

test('J13 ready --to: no copy in the target account is safe (it will not load it)', async () => {
  const w = rcWorld();
  w.live(1);
  const r = await w.run({ to: 'bbbb', projects: w.projects });
  assert.deepEqual(r.rcSpawn, { own: 1, safe: 1, pending: [], unknown: [] });
  assert.ok(!r.warnings.some((x) => x.code === 'rc-spawn-pending'));
});

test('J13 ready --to: an undated live spawn is unknown, with the warning, and the verdict stays GO', async () => {
  const w = rcWorld();
  // no transcript, created before the history begins: its owner cannot be told
  putRecord(w.fA.path, 2, { createdAt: isoAt(w.clock.t - 60 * DAYMS), remoteControlSpawn: { ccrSessionId: 'cse_x', startedAt: 1 }, bridgeSessionIds: [], title: 'old' }, w.clock.tick());
  const r = await w.run({ to: 'bbbb', projects: w.projects });
  assert.equal(r.rcSpawn.own, 0);
  assert.equal(r.rcSpawn.unknown.length, 1);
  assert.equal(r.rcSpawn.unknown[0].reason, 'undated');
  assert.ok(r.warnings.some((x) => x.code === 'rc-spawn-pending'));
  assert.equal(r.verdict, 'GO');
  // the line is printed when only unknown sessions exist (own is 0), and says "undated or unreadable"
  assert.ok(formatReady(r).includes('remote control sessions: 0 under aaaaaaaa, 0 ready for bbbbbbbb, 0 not yet, 1 undated or unreadable'), formatReady(r).join('\n'));
});

test('J13 ready --to: own and unknown sessions together are counted in one line', async () => {
  const w = rcWorld();
  fs.linkSync(w.live(1), join(w.fB.path, rname(1)));
  putRecord(w.fA.path, 2, { createdAt: isoAt(w.clock.t - 60 * DAYMS), remoteControlSpawn: { ccrSessionId: 'cse_x', startedAt: 1 }, bridgeSessionIds: [], title: 'old' }, w.clock.tick());
  const r = await w.run({ to: 'bbbb', projects: w.projects });
  assert.equal(r.rcSpawn.own, 1);
  assert.equal(r.rcSpawn.pending.length, 1);
  assert.equal(r.rcSpawn.unknown.length, 1);
  assert.ok(formatReady(r).includes('remote control sessions: 1 under aaaaaaaa, 0 ready for bbbbbbbb, 1 not yet, 1 undated or unreadable'), formatReady(r).join('\n'));
});

test('J13 ready --to: no live spawns gives the key with zeros and no warning', async () => {
  const w = rcWorld();
  putRecord(w.fA.path, 3, { title: 'plain' }, w.clock.tick());
  const r = await w.run({ to: 'bbbb', projects: w.projects });
  assert.deepEqual(r.rcSpawn, { own: 0, safe: 0, pending: [], unknown: [] });
  assert.ok(!r.warnings.some((x) => x.code === 'rc-spawn-pending'));
  assert.ok(!formatReady(r).some((l) => l.startsWith('remote control sessions')));
});

test('J13 ready without --to skips the step (rcSpawn null, no warning)', async () => {
  const w = rcWorld();
  fs.linkSync(w.live(1), join(w.fB.path, rname(1)));
  const r = await w.run({ projects: w.projects });
  assert.equal(r.rcSpawn, null);
  assert.ok(!r.warnings.some((x) => x.code === 'rc-spawn-pending'));
});

test('0.11.0 fix C: a busy mirror row (another run holds the lock) is shown as retry, is never rpm-copy-failed, and a target copy still behind is NO-GO rpm-copy-older', async () => {
  const w = world({ waiterVersion: '0.5.17' });
  const lockFile = join(w.ctx.acc, 'plugin-mirror.lock');
  put(lockFile, JSON.stringify({ pid: process.pid, at: w.ctx.now() }));
  const r = await w.run({ to: B });
  const rpm = r.copies.filter((c) => c.kind === 'desktop');
  assert.ok(rpm.length === 2 && rpm.every((c) => c.action === 'retry'), JSON.stringify(rpm));
  assert.ok(!r.reasons.some((x) => x.code === 'rpm-copy-failed'), JSON.stringify(r.reasons));
  assert.ok(r.reasons.some((x) => x.code === 'rpm-copy-older'), JSON.stringify(r.reasons));
  assert.equal(r.verdict, 'NO-GO');
});

test('0.11.0 fix C: a busy copy that another run already brought to the target version is current, with no rpm-copy-older and no rpm-copy-failed', async () => {
  const w = world({ waiterVersion: '0.5.17' });
  put(join(w.ctx.acc, 'plugin-mirror.lock'), JSON.stringify({ pid: process.pid, at: w.ctx.now() }));
  // the other run finishes the copies while this one is told the lock is held
  const pidAlive = () => { for (const root of Object.values(w.rpm)) plugin(root, '0.5.17'); return true; };
  const r = await w.run({ to: B, deps: { mirror: { lock: { pidAlive } } } });
  const rpm = r.copies.filter((c) => c.kind === 'desktop');
  assert.ok(rpm.length === 2 && rpm.every((c) => c.action === 'current' && c.version === '0.5.17'), JSON.stringify(rpm));
  assert.ok(!r.reasons.some((x) => x.code === 'rpm-copy-failed' || x.code === 'rpm-copy-older'), JSON.stringify(r.reasons));
});
