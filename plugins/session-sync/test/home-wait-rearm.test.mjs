/**
 * 0.11.0 home wake path (lib/home/cmd.mjs): `home wait` loops to a life cap instead of waking the chat for a timeout, ends on a plugin update, takes
 * `--ack` before its first poll and `--check` on a `new` exit; `home run` is the cold-start entry and starts nothing.
 * Time is injected (a fake clock and a sleep that advances it), so no test waits real minutes. Fixtures only: a synthetic root or a cworld sandbox home,
 * never the live store or ~/.claude/session-sync.
 */
import './sandbox-env.mjs';   // must stay the first import: a run without --import must still never touch ~/.claude/session-sync (guard: sandbox.test.mjs)
import { test, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, unlinkSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { homeCommand, pluginUpdated, newerCopy, cliOfCopy, installedCopies, WAIT_LIFE_MS, UPDATE_MIN_RUN_MS } from '../lib/home/cmd.mjs';
import { readHome, writeHome, readAck, readAlive, readUpdateSeen } from '../lib/home/state.mjs';
import { homeRunning } from '../lib/home/route.mjs';
import { addWatch, writeRegistry, readRegistry } from '../lib/home/comments.mjs';
import { saveConfig, CONFIG_FILE } from '../lib/config.mjs';
import { makeRoot, addFolder, putRecord, uuid } from './fixtures/store.mjs';
import { cworld, cleanupWorlds } from './fixtures/cliworld.mjs';
import { parseTree } from '../lib/accounts/rcbusy.mjs';

after(cleanupWorlds);
const roots = [];
afterEach(() => { for (const d of roots.splice(0)) try { rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } });

const MIN = 60_000;
const SID = uuid('d', 1);        // cliSessionId of fixture record 1
const OTHER = uuid('d', 2);
const NO_ENV = { CLAUDE_CODE_SESSION_ID: '', CLAUDE_SESSION_ID: '', CLAUDE_PLUGIN_OPTION_ACCOUNTLINK: 'off' };
const CFG = { accountLink: 'off', home: { routing: true, pollSec: 60, waitMaxMin: 480 } };
const GOLIVE_KEY = 'golive:gl1-ok';

/** A synthetic root for in-process runs: a fake clock, one record, and (optionally) this session already the home. */
function world({ home = true } = {}) {
  const r = makeRoot('rearm');
  roots.push(r.root);
  const acc = join(r.root, 'accounts');
  mkdirSync(acc, { recursive: true });
  let t = 1_800_000_000_000;
  const ctx = { ...r.ctx, acc, now: () => t };
  putRecord(addFolder(r.store, uuid('a', 1), uuid('1', 1)).path, 1);
  if (home) writeHome(ctx, { cliSessionId: SID, localId: null, title: 'A 1', setAt: t });
  const w = { ...r, ctx, acc, clock: { get now() { return t; }, advance(ms) { t += ms; } } };
  w.putGoLive = (id = 'gl1') => writeFileSync(join(acc, 'go-live-result.json'), JSON.stringify({ id, status: 'ok', log: 'go-live.log' }));
  return w;
}
/** `home <sub> <args>` in process; the sleep advances the fake clock and counts the polls. */
async function runHome(w, sub, args, { cfg = CFG, deps = {} } = {}) {
  const lines = [];
  const sleeps = [];
  const code = await homeCommand(sub, args, {
    ctx: w.ctx, cfg, out: (s) => lines.push(s),
    deps: { sleep: async (ms) => { sleeps.push(ms); w.clock.advance(ms); }, installed: () => [], ...deps },
  });
  const last = lines[lines.length - 1];
  return { code, lines, sleeps, text: lines.join('\n'), line: last && last.startsWith('{') ? JSON.parse(last) : null };
}

/* ---------------------------------------------------------------- the exit line */

test('plain home wait --session keeps the old exit line shape (timeout, new, moved, already-running)', () => {
  const w = cworld({ accounts: 1, config: { accountLink: 'off', home: { routing: true } } });
  const run = (args, env = {}) => w.run(['home', ...args], { ...NO_ENV, ...env });
  const lastLine = (r) => { assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout.trim().split('\n').pop()); };
  assert.equal(lastLine(run(['wait', '--session', SID, '--poll-sec', '0.1', '--max-min', '1'])).reason, 'moved', 'no home yet');
  assert.deepEqual(lastLine(run(['wait', '--session', SID, '--poll-sec', '0.1', '--max-min', '1'])), { reason: 'moved', home: null });
  run(['set', '--session', SID]);
  assert.deepEqual(lastLine(run(['wait', '--session', SID, '--poll-sec', '0.1', '--max-min', '0.02'])), { reason: 'timeout' }, '--max-min keeps the old timeout exit, no extra field');
  mkdirSync(w.acc, { recursive: true });
  writeFileSync(join(w.acc, 'go-live-result.json'), JSON.stringify({ id: 'gl1', status: 'ok', log: 'go-live.log' }));
  const n = lastLine(run(['wait', '--session', SID, '--poll-sec', '0.1', '--max-min', '1']));
  assert.deepEqual(Object.keys(n), ['reason', 'fp', 'items'], 'without --check the new exit is exactly the old line');
  assert.equal(n.reason, 'new');
  assert.deepEqual(n.items.map((i) => i.key), [GOLIVE_KEY]);
  writeFileSync(join(w.acc, 'home-alive.json'), JSON.stringify({ cliSessionId: SID, pid: process.pid, at: Date.now(), pollSec: 60 }));
  assert.deepEqual(lastLine(run(['wait', '--session', SID, '--poll-sec', '0.1', '--max-min', '1'])), { reason: 'already-running', pid: process.pid });
});

test('home ack --all --session keeps working', () => {
  const w = cworld({ accounts: 1, config: { accountLink: 'off', home: { routing: true } } });
  const run = (args) => w.run(['home', ...args, '--json'], NO_ENV);
  run(['set', '--session', SID]);
  mkdirSync(w.acc, { recursive: true });
  writeFileSync(join(w.acc, 'go-live-result.json'), JSON.stringify({ id: 'gl1', status: 'ok', log: 'go-live.log' }));
  const r = run(['ack', '--all', '--session', SID]);
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.deepEqual(j.added, [GOLIVE_KEY]);
  assert.deepEqual(j.acked, [GOLIVE_KEY]);
});

/* ---------------------------------------------------------------- the loop */

test('no --max-min: the poll passes the old 480 min limit without exiting; the life cap exits timeout', async () => {
  const w = world();
  const t0 = w.clock.now;
  const r = await runHome(w, 'wait', ['--session', SID, '--poll-sec', '600'], { deps: { lifeMs: 10 * 3600 * 1000 } });
  assert.equal(r.code, 0);
  assert.deepEqual(r.line, { reason: 'timeout', why: 'life-cap' });
  assert.equal(w.clock.now - t0, 10 * 3600 * 1000, 'ran to its life cap, well past 480 min');
  assert.ok(r.sleeps.length >= 60, `polled ${r.sleeps.length} times`);
  assert.equal(existsSync(join(w.acc, 'home-alive.json')), false, 'no heartbeat is left');
  assert.equal(WAIT_LIFE_MS, 7 * 24 * 3600 * 1000, 'the real life is 7 days');
});

test('--max-min 1: exits timeout as before, and so does a non-default home.waitMaxMin', async () => {
  const w = world();
  const t0 = w.clock.now;
  const r = await runHome(w, 'wait', ['--session', SID, '--poll-sec', '10', '--max-min', '1']);
  assert.deepEqual(r.line, { reason: 'timeout' });
  assert.equal(w.clock.now - t0, MIN);
  assert.equal(r.sleeps.length, 6);
  const w480 = world();
  const e = await runHome(w480, 'wait', ['--session', SID, '--poll-sec', '600', '--max-min', '480']);
  assert.deepEqual(e.line, { reason: 'timeout' }, 'an explicit --max-min 480 is a limit (only the configured default 480 means none)');
  assert.equal(w480.clock.now - 1_800_000_000_000, 480 * MIN);
  const w2 = world();
  const c = await runHome(w2, 'wait', ['--session', SID, '--poll-sec', '600'], { cfg: { ...CFG, home: { ...CFG.home, waitMaxMin: 30 } } });
  assert.deepEqual(c.line, { reason: 'timeout' });
  assert.equal(w2.clock.now - 1_800_000_000_000, 30 * MIN, 'a configured limit still ends the wait');
});

const CACHE_COPY = join(tmpdir(), 'ss-fixture-cache', 'session-sync', '0.12.0');
test('plugin-updated: exits timeout with why plugin-updated', async () => {
  // this copy changed on disk: at once
  const w = world();
  const a = await runHome(w, 'wait', ['--session', SID, '--poll-sec', '60'], { deps: { selfVersion: '0.11.0', installed: () => [{ kind: 'self', version: '0.12.0' }] } });
  assert.equal(a.line.reason, 'timeout');
  assert.equal(a.line.why, 'plugin-updated');
  assert.equal(a.line.version, '0.12.0', 'the exit line names the newer version');
  assert.match(a.line.cli, /cli\.mjs$/, 'and the cli to re-arm from (this copy for a changed own file)');
  assert.equal(a.sleeps.length, 0);
  // another copy is newer: only after the minimum run, so a re-arm from an old copy does not exit again at once
  const w2 = world();
  const b = await runHome(w2, 'wait', ['--session', SID, '--poll-sec', '600'], { deps: { selfVersion: '0.11.0', installed: () => [{ kind: 'cache', path: CACHE_COPY, version: '0.12.0' }] } });
  assert.deepEqual(b.line, { reason: 'timeout', why: 'plugin-updated', version: '0.12.0', cli: join(CACHE_COPY, 'lib', 'cli.mjs') });
  assert.ok(w2.clock.now - 1_800_000_000_000 >= UPDATE_MIN_RUN_MS && w2.clock.now - 1_800_000_000_000 < UPDATE_MIN_RUN_MS + 11 * MIN);
  // an equal or older copy is no update
  const w3 = world();
  const c = await runHome(w3, 'wait', ['--session', SID, '--poll-sec', '600', '--max-min', '60'], { deps: { selfVersion: '0.11.0', installed: () => [{ kind: 'self', version: '0.11.0' }, { kind: 'cache', version: '0.10.2' }] } });
  assert.deepEqual(c.line, { reason: 'timeout' });
});

test('plugin-updated exits at most once per newer copy: a second wait against the same copy keeps waiting, a still newer copy exits again', async () => {
  const w = world();
  const copy = { kind: 'cache', path: CACHE_COPY, version: '0.12.0' };
  const deps = { selfVersion: '0.11.0', installed: () => [copy] };
  const first = await runHome(w, 'wait', ['--session', SID, '--poll-sec', '600'], { deps });
  assert.equal(first.line.why, 'plugin-updated');
  assert.deepEqual(readUpdateSeen(w.ctx), [`${CACHE_COPY}@0.12.0`], 'remembered by path and version');
  // the re-arm came from the same stale root: the same copy is ahead again, and the waiter keeps waiting this time
  const t1 = w.clock.now;
  const second = await runHome(w, 'wait', ['--session', SID, '--poll-sec', '600', '--max-min', '120'], { deps });
  assert.deepEqual(second.line, { reason: 'timeout' }, 'no second plugin-updated exit for the same copy');
  assert.equal(w.clock.now - t1, 120 * MIN, 'it ran its whole limit');
  // an unrelated copy that is also ahead (another account\'s app copy) is a different key
  const desk = { kind: 'desktop', path: join(tmpdir(), 'ss-fixture-rpm', 'a', 'o', 'session-sync'), version: '0.12.0' };
  const third = await runHome(w, 'wait', ['--session', SID, '--poll-sec', '600', '--max-min', '120'], { deps: { ...deps, installed: () => [copy, desk] } });
  assert.deepEqual(third.line, { reason: 'timeout' }, 'same version, the cache copy still wins the tie: the same key');
  // a newer version is announced once more
  const fourth = await runHome(w, 'wait', ['--session', SID, '--poll-sec', '600'], { deps: { ...deps, installed: () => [copy, { ...copy, version: '0.12.1' }] } });
  assert.equal(fourth.line.why, 'plugin-updated');
  assert.equal(fourth.line.version, '0.12.1');
  assert.equal(readUpdateSeen(w.ctx).length, 2);
});

test('newerCopy: the highest version wins, a tie goes to this copy, then the cache, then the desktop copy; cliOfCopy points at lib/cli.mjs', () => {
  const copies = [{ kind: 'desktop', path: '/d', version: '0.12.0' }, { kind: 'cache', path: '/c', version: '0.12.0' }, { kind: 'cache', path: '/old', version: '0.11.5' }];
  assert.equal(newerCopy(copies, '0.11.0', UPDATE_MIN_RUN_MS).path, '/c');
  assert.equal(newerCopy(copies, '0.11.0', 0), null, 'another copy: not before the minimum run');
  assert.equal(newerCopy([...copies, { kind: 'self', path: '/s', version: '0.12.0' }], '0.11.0', 0).path, '/s', 'this copy changed on disk: at once, and first in a tie');
  assert.equal(newerCopy([{ kind: 'cache', path: '/c', version: '0.12.0' }], null, 1e12), null);
  assert.equal(cliOfCopy({ path: join('x', 'y') }), join('x', 'y', 'lib', 'cli.mjs'));
});

test('config.json is reloaded when it changes: comments.relay turned on reaches a running waiter; an unchanged file is not read again', async () => {
  const w = world();
  const reg = readRegistry(w.ctx);
  addWatch(reg, { id: 'JkViLsWhDDhVg5HVK2q3Dt', cliId: SID, now: w.clock.now });
  writeRegistry(w.ctx, reg);
  const relayOff = { ...CFG, comments: { relay: false } };
  let loads = 0; let polls = 0;
  const sleep = async (ms) => { polls++; w.clock.advance(ms); if (polls === 3) saveConfig({ comments: { relay: true } }); };
  try {
    unlinkQuiet(CONFIG_FILE);
    const r = await runHome(w, 'wait', ['--session', SID, '--poll-sec', '60', '--max-min', '60'], { cfg: relayOff, deps: { sleep, loadConfig: () => { loads++; return { ...CFG, comments: { relay: true } }; } } });
    assert.equal(r.line.reason, 'new', 'the entry is due and relay is now on');
    assert.deepEqual(r.line.items.map((i) => i.kind), ['comments-due']);
    assert.equal(polls, 3, 'relay was off for three polls, then the changed file was read on the next one');
    assert.equal(loads, 1, 'read once, for the one change');
  } finally { unlinkQuiet(CONFIG_FILE); }
  // a reload that throws keeps the old settings and the wait goes on
  const w2 = world();
  const reg2 = readRegistry(w2.ctx);
  addWatch(reg2, { id: 'JkViLsWhDDhVg5HVK2q3Dt', cliId: SID, now: w2.clock.now });
  writeRegistry(w2.ctx, reg2);
  let n = 0;
  try {
    const r2 = await runHome(w2, 'wait', ['--session', SID, '--poll-sec', '60', '--max-min', '10'], { cfg: relayOff, deps: { sleep: async (ms) => { n++; w2.clock.advance(ms); if (n === 2) saveConfig({ comments: { relay: true } }); }, loadConfig: () => { throw new Error('unreadable'); } } });
    assert.deepEqual(r2.line, { reason: 'timeout' }, 'the failed reload left relay off');
  } finally { unlinkQuiet(CONFIG_FILE); }
});
const unlinkQuiet = (p) => { try { unlinkSync(p); } catch { /* none */ } };

test('pluginUpdated and installedCopies: newer only, no version no signal, never throws', () => {
  assert.equal(pluginUpdated([{ kind: 'self', version: '0.11.1' }], '0.11.0', 0), true);
  assert.equal(pluginUpdated([{ kind: 'desktop', version: '0.11.1' }], '0.11.0', 0), false, 'another copy: not before the minimum run');
  assert.equal(pluginUpdated([{ kind: 'desktop', version: '0.11.1' }], '0.11.0', UPDATE_MIN_RUN_MS), true);
  assert.equal(pluginUpdated([{ kind: 'self', version: '0.10.0' }, { kind: 'cache', version: 'junk' }], '0.11.0', 1e12), false);
  assert.equal(pluginUpdated([{ kind: 'self', version: '9.9.9' }], null, 1e12), false, 'own version unknown');
  const w = world();
  const copies = installedCopies(w.ctx);
  assert.ok(Array.isArray(copies));
  assert.equal(copies[0].kind, 'self', 'this copy as it is on disk comes first');
});

/* ---------------------------------------------------------------- --ack and --check */

test('--ack keys acks before the first poll, so the item does not wake the waiter; --ack all takes every item', async () => {
  const w = world();
  w.putGoLive();
  const r = await runHome(w, 'wait', ['--session', SID, '--poll-sec', '10', '--max-min', '1', '--ack', GOLIVE_KEY]);
  assert.deepEqual(r.line, { reason: 'timeout' }, 'acked before the first poll: no new exit');
  assert.deepEqual(readAck(w.ctx).keys, [GOLIVE_KEY]);
  const w2 = world();
  w2.putGoLive();
  const r2 = await runHome(w2, 'wait', ['--session', SID, '--poll-sec', '10', '--max-min', '1', '--ack', 'all']);
  assert.deepEqual(r2.line, { reason: 'timeout' });
  assert.deepEqual(readAck(w2.ctx).keys, [GOLIVE_KEY]);
  const w3 = world();
  w3.putGoLive();
  const r3 = await runHome(w3, 'wait', ['--session', SID, '--poll-sec', '10', '--max-min', '1', '--ack', 'some:other:key']);
  assert.equal(r3.line.reason, 'new', 'a key that is not the item acks nothing for it');
  const w4 = world();
  w4.putGoLive();
  const r4 = await runHome(w4, 'wait', ['--session', SID, '--poll-sec', '10', '--max-min', '1', '--ack']);
  assert.equal(r4.line.reason, 'new', '--ack with no keys acks nothing');
});

test('--ack runs when the waiter then exits already-running, and not at all in a session that is not the home (moved)', () => {
  const w = cworld({ accounts: 1, config: { accountLink: 'off', home: { routing: true } } });
  const run = (args) => { const r = w.run(['home', ...args], NO_ENV); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout.trim().split('\n').pop()); };
  assert.equal(w.run(['home', 'set', '--session', SID], NO_ENV).status, 0);
  mkdirSync(w.acc, { recursive: true });
  writeFileSync(join(w.acc, 'go-live-result.json'), JSON.stringify({ id: 'gl1', status: 'ok', log: 'go-live.log' }));
  writeFileSync(join(w.acc, 'home-alive.json'), JSON.stringify({ cliSessionId: SID, pid: process.pid, at: Date.now(), pollSec: 60 }));
  assert.deepEqual(run(['wait', '--session', SID, '--poll-sec', '0.1', '--max-min', '1', '--ack', GOLIVE_KEY]), { reason: 'already-running', pid: process.pid });
  assert.deepEqual(JSON.parse(readFileSync(join(w.acc, 'home-ack.json'), 'utf8')).keys, [GOLIVE_KEY], 'acked although it exited already-running');
  assert.equal(JSON.parse(readFileSync(join(w.acc, 'home-alive.json'), 'utf8')).pid, process.pid, 'the live waiter\'s heartbeat is left alone');
  unlinkSync(join(w.acc, 'home-alive.json'));
  unlinkSync(join(w.acc, 'home-ack.json'));
  assert.equal(run(['wait', '--session', OTHER, '--poll-sec', '0.1', '--max-min', '1', '--ack', 'all']).reason, 'moved');
  assert.equal(existsSync(join(w.acc, 'home-ack.json')), false, 'a session that is not the home acknowledges nothing');
  assert.equal(readAck(w.ctx ?? { acc: w.acc, now: () => Date.now() }).keys.length, 0);
});

test('--check: the new exit carries the check object and takes the same claims as home check', async () => {
  const w = world();
  w.putGoLive();
  const r = await runHome(w, 'wait', ['--session', SID, '--poll-sec', '10', '--max-min', '1', '--check']);
  assert.equal(r.line.reason, 'new');
  assert.deepEqual(r.line.items.map((i) => i.key), [GOLIVE_KEY]);
  assert.equal(r.line.check.ok, true);
  assert.equal(r.line.check.mode, 'home');
  assert.deepEqual(r.line.check.items.map((i) => i.key), [GOLIVE_KEY]);
  assert.equal(r.line.check.text.length, 1, 'the go-live notice was taken');
  assert.match(r.line.check.text[0], /go-live finished/);
  assert.equal(r.lines.length, 1, 'still one line');
  // the claim is taken: a later `home check` no longer holds the notice
  const later = await runHome(w, 'check', ['--session', SID, '--json']);
  assert.deepEqual(later.line.text, []);
  // a plain exit has no check field
  const w2 = world();
  w2.putGoLive();
  const plain = await runHome(w2, 'wait', ['--session', SID, '--poll-sec', '10', '--max-min', '1']);
  assert.equal('check' in plain.line, false);
  // and the object equals what `home check --json` prints for the same world
  const w3 = world();
  w3.putGoLive();
  const viaCheck = await runHome(w3, 'check', ['--session', SID, '--json']);
  assert.deepEqual(r.line.check, viaCheck.line);
});

/* ---------------------------------------------------------------- home run */

test('home run: sets the home, prints the items and the re-arm line; starts no process', async () => {
  const w = world({ home: false });
  w.putGoLive();
  let spawned = 0;
  w.ctx.spawnFn = () => { spawned++; throw new Error('home run must not spawn'); };
  const r = await runHome(w, 'run', ['--session', SID]);
  assert.equal(r.code, 0);
  assert.equal(readHome(w.ctx).cliSessionId, SID, 'set when this session was not the home');
  assert.match(r.text, /This is now the session-sync chat/);
  assert.match(r.text, new RegExp(`go-live  ${GOLIVE_KEY}`));
  assert.match(r.text, /re-arm: node ".*cli\.mjs" home wait --session [0-9a-f-]+ --check --ack golive:gl1-ok   \(run_in_background\)/);
  assert.equal(spawned, 0);
  assert.equal(existsSync(join(w.acc, 'home-alive.json')), false, 'no waiter started');
  assert.equal(readAlive(w.ctx), null);
  const w1 = world();   // the first run took the go-live notice (a check claims it), so the JSON form gets its own world
  w1.putGoLive();
  const j = await runHome(w1, 'run', ['--session', SID, '--json']);
  assert.equal(j.line.set, false, 'already the home: no set');
  assert.equal(j.line.rearm.running, false);
  assert.ok(j.line.rearm.command.endsWith(`--ack ${GOLIVE_KEY}`));
  assert.deepEqual(j.line.items.map((i) => i.key), [GOLIVE_KEY]);
  // the module starts nothing: no child_process import
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'home', 'cmd.mjs'), 'utf8');
  assert.equal(/child_process|\bspawn\(|\bexec\(|\bfork\(/.test(src), false);
});

test('home run: says when it replaces a live home that has a waiter, and re-arms from the newest installed copy or --cli', async () => {
  const w = world({ home: false });
  writeHome(w.ctx, { cliSessionId: OTHER, localId: null, title: 'Old home', setAt: w.clock.now });
  writeFileSync(join(w.acc, 'home-alive.json'), JSON.stringify({ cliSessionId: OTHER, pid: process.pid, at: w.clock.now, pollSec: 60 }));
  const newest = join(w.root, 'newest');
  mkdirSync(join(newest, 'lib'), { recursive: true });
  writeFileSync(join(newest, 'lib', 'cli.mjs'), '');
  const r = await runHome(w, 'run', ['--session', SID], { deps: { selfVersion: '0.11.0', installed: () => [{ kind: 'cache', path: newest, version: '0.12.0' }] } });
  assert.match(r.text, /It replaces "Old home"( which is still live| and|,)/, 'never silent');
  assert.match(r.text, /has a waiter running \(that waiter exits as moved\)/);
  assert.match(r.text, new RegExp(`node ".*newest.lib.cli\\.mjs" home wait --session `), 'the re-arm line comes from the newest copy');
  const w2 = world();
  const given = join(w2.root, 'given'); mkdirSync(join(given, 'lib'), { recursive: true }); writeFileSync(join(given, 'lib', 'cli.mjs'), '');
  const j = await runHome(w2, 'run', ['--session', SID, '--cli', join(given, 'lib', 'cli.mjs'), '--json'], { deps: { selfVersion: '0.11.0', installed: () => [] } });
  assert.equal(j.line.rearm.cli, join(given, 'lib', 'cli.mjs'));
  assert.ok(j.line.rearm.command.includes(join(given, 'lib', 'cli.mjs')));
  const bad = await runHome(world(), 'run', ['--session', SID, '--cli', join(w2.root, 'nope', 'cli.mjs'), '--json']);
  assert.match(bad.line.rearm.cli, /lib.cli\.mjs$/);
  assert.equal(bad.line.rearm.cli.includes('nope'), false, 'a --cli that does not exist is ignored');
});

test('home run: prints "running" and no re-arm when a waiter is alive; no items: a re-arm without --ack', async () => {
  const w = world();
  w.putGoLive();
  writeFileSync(join(w.acc, 'home-alive.json'), JSON.stringify({ cliSessionId: SID, pid: process.pid, at: w.clock.now, pollSec: 60 }));
  const r = await runHome(w, 'run', ['--session', SID]);
  assert.match(r.text, new RegExp(`waiter: running \\(pid ${process.pid}\\), do not start another`));
  assert.doesNotMatch(r.text, /re-arm:/);
  const j = await runHome(w, 'run', ['--session', SID, '--json']);
  assert.equal(j.line.rearm.running, true);
  assert.equal(j.line.rearm.pid, process.pid);
  assert.equal(j.line.rearm.command, null);
  const w2 = world();
  const quiet = await runHome(w2, 'run', ['--session', SID]);
  assert.match(quiet.text, /no items/);
  assert.match(quiet.text, /home wait --session [0-9a-f-]+ --check   \(run_in_background\)/);
  assert.doesNotMatch(quiet.text, /--ack/);
  const saved = { a: process.env.CLAUDE_CODE_SESSION_ID, b: process.env.CLAUDE_SESSION_ID };
  delete process.env.CLAUDE_CODE_SESSION_ID; delete process.env.CLAUDE_SESSION_ID;
  try { assert.equal((await runHome(w2, 'run', [])).code, 2, 'the session id is required'); } catch (e) { throw e; } finally { for (const [k, v] of [['CLAUDE_CODE_SESSION_ID', saved.a], ['CLAUDE_SESSION_ID', saved.b]]) if (v !== undefined) process.env[k] = v; }
});

test('plugin-updated: when the seen-list cannot be written the waiter keeps waiting and never exits for that copy', async () => {
  const w = world();
  mkdirSync(join(w.ctx.acc, 'home-update.json'), { recursive: true });   // a folder where the file belongs: every write fails
  const copy = { kind: 'cache', path: CACHE_COPY, version: '0.12.0' };
  const r = await runHome(w, 'wait', ['--session', SID, '--poll-sec', '600', '--max-min', '120'], { deps: { selfVersion: '0.11.0', installed: () => [copy] } });
  assert.deepEqual(r.line, { reason: 'timeout' }, 'no plugin-updated exit');
});

/* ---------------------------------------------------------------- 0.13.0 review W1: a waiter does not outlive the Claude process it was started from */

const tree = (...rows) => parseTree([[10, 1, 'claude.exe', `claude.exe --resume ${SID}`], [11, 10, 'bash.exe', 'bash -c "source shell-snapshots/s.sh"'], [4242, 11, 'node.exe', 'node cli.mjs home wait'], [30, 1, 'explorer.exe', 'explorer'], ...rows]
  .map(([pid, ppid, name, cmd]) => `P\t${pid}\t${ppid}\t${name}\t${cmd}`).join('\n') + '\nok-end\n');
/** deps for a waiter that is node pid 4242 below claude pid 10; `st.alive` is the pid's state, `st.checked` the pids asked about. */
const orphanDeps = (st, t = tree()) => ({ pid: 4242, listTree: async () => t, alive: (pid) => { st.checked.push(pid); return st.alive; } });

test('W1 the waiter ends when the claude process it was started from is gone: heartbeat removed, nothing consumed, the exit says cli-gone', async () => {
  const w = world(); const st = { alive: true, checked: [] };
  // two polls with the process alive, then it is stopped (an account switch, a repair)
  const r = await runHome(w, 'wait', ['--session', SID, '--poll-sec', '60'], { deps: { ...orphanDeps(st), sleep: async (ms) => { w.clock.advance(ms); if (w.clock.now > 1_800_000_000_000 + 100_000) st.alive = false; } } });
  assert.equal(r.code, 0); assert.deepEqual(r.line, { reason: 'cli-gone' });
  assert.equal(readAlive(w.ctx), null, 'the heartbeat is removed (home show no longer says "waiter running")');
  assert.ok(st.checked.length >= 2 && st.checked.every((p) => p === 10), 'it asked about the claude pid, each poll');
  assert.equal(existsSync(join(w.acc, 'home-alive.json')), false);
  assert.equal(existsSync(join(w.acc, 'home-wait.lock')) || existsSync(join(w.acc, 'home-wait.lock.json')), false, 'the wait lock is released, so the next waiter starts');
});

test('W1b when the process is already gone with an item waiting, nothing is acknowledged or consumed: no `new` exit, no last-new mark, no relay claim, the ack list untouched', async () => {
  const w = world(); w.putGoLive();
  const st = { alive: true, checked: [] };
  const ackBefore = JSON.stringify(readAck(w.ctx));
  // gone before the first poll's work (the check is the first step, before --ack and each poll)
  const r = await runHome(w, 'wait', ['--session', SID, '--poll-sec', '60', '--ack', 'all'], { deps: { ...orphanDeps(st), alive: (pid) => { st.checked.push(pid); return st.checked.length < 1; } } });
  assert.deepEqual(r.line, { reason: 'cli-gone' }, r.text);
  assert.equal(readAlive(w.ctx), null);
  assert.equal(JSON.stringify(readAck(w.ctx)), ackBefore, 'nothing acknowledged');
  assert.equal(existsSync(join(w.acc, 'home-wait.json')), false, 'no last-new mark: the item set is still owed to the next waiter');
});

test('W1c a live process leaves the waiter as it was; a process that cannot be found (no listing, no claude above it, not in the listing) behaves as today', async () => {
  for (const [what, deps] of [
    ['alive', orphanDeps({ alive: true, checked: [] })],
    ['no listing', { pid: 4242, listTree: async () => null, alive: () => assert.fail('nothing to ask about') }],
    ['listing throws', { pid: 4242, listTree: async () => { throw new Error('boom'); }, alive: () => assert.fail('nothing to ask about') }],
    ['no claude above', { pid: 4242, listTree: async () => tree([4243, 30, 'node.exe', 'node other']), alive: () => assert.fail('nothing to ask about'), ...{ pid: 4243 } }],
    ['own pid not listed', { pid: 5555, listTree: async () => tree(), alive: () => assert.fail('nothing to ask about') }],
  ]) {
    const w = world();
    const r = await runHome(w, 'wait', ['--session', SID, '--poll-sec', '60'], { deps: { ...deps, lifeMs: 3 * 3600 * 1000 } });
    assert.deepEqual(r.line, { reason: 'timeout', why: 'life-cap' }, what);
  }
});

test('W1d a test run never lists the real processes on its own: without an injected listing nothing is looked up (the sandbox preload sets SESSION_SYNC_TEST_SANDBOX)', async () => {
  assert.ok(process.env.SESSION_SYNC_TEST_SANDBOX, 'the preload ran');
  const w = world();
  const r = await runHome(w, 'wait', ['--session', SID, '--poll-sec', '60'], { deps: { alive: () => assert.fail('no claude process was looked up'), lifeMs: 3600 * 1000 } });
  assert.deepEqual(r.line, { reason: 'timeout', why: 'life-cap' });
});

/* ---------------------------------------------------------------- 0.13.0 item C: the lock and the heartbeat come before the (slow) process listing */

/** A `home wait` whose process listing stays pending until `release(tree)`; resolves to the exit line once it ends. */
function pendingWait(w, extraDeps = {}) {
  let release; const gate = new Promise((res) => { release = res; });
  const lines = []; let listed = 0;
  const run = homeCommand('wait', ['--session', SID, '--poll-sec', '60'], {
    ctx: w.ctx, cfg: CFG, out: (s) => lines.push(s),
    deps: { pid: 4242, listTree: async () => { listed++; return gate; }, alive: () => true, sleep: async (ms) => w.clock.advance(ms), installed: () => [], lifeMs: 3 * 3600 * 1000, ...extraDeps },
  });
  return { run, release, lines, listed: () => listed };
}
const realTick = (ms) => new Promise((res) => setTimeout(res, ms));
const lockFile = (w) => join(w.acc, 'home-wait.lock');

test('C while the process listing runs the waiter already holds the lock and the heartbeat (a second waiter is refused, home show sees one); both are gone on every way out', async () => {
  for (const [how, finishWith] of [
    ['the chat process is gone', (p, w) => p.release(tree())],                    // alive() says true below, so make it gone through the listing's pid
    ['the home moved meanwhile', (p, w) => { rmSync(join(w.acc, 'home.json'), { force: true }); p.release(null); }],
    ['the listing fails', (p) => p.release(Promise.reject(new Error('boom')))],
  ]) {
    const w = world(); const st = { alive: true };
    const p = pendingWait(w, how === 'the chat process is gone' ? { alive: () => st.alive } : {});
    await realTick(60);
    assert.equal(p.listed(), 1, `${how}: the listing was asked for`);
    const a = readAlive(w.ctx);
    assert.ok(a && a.pid === process.pid && a.cliSessionId === SID, `${how}: the heartbeat is written before the listing returns`);
    assert.equal(readFileSync(lockFile(w), 'utf8').trim(), String(process.pid), `${how}: the lock is taken before the listing returns`);
    assert.equal(homeRunning(w.ctx, readHome(w.ctx), w.clock.now), true, `${how}: home show says a waiter runs`);
    if (how === 'the chat process is gone') st.alive = false;
    finishWith(p, w);
    await p.run;
    assert.equal(readAlive(w.ctx), null, `${how}: heartbeat removed`);
    assert.equal(existsSync(lockFile(w)), false, `${how}: lock removed`);
    const last = JSON.parse(p.lines[p.lines.length - 1]);
    if (how === 'the chat process is gone') assert.deepEqual(last, { reason: 'cli-gone' });
    if (how === 'the home moved meanwhile') assert.equal(last.reason, 'moved');
  }
});

test('C the heartbeat and the lock are renewed while the listing is slow (they cannot go stale during it)', async () => {
  const w = world();
  const p = pendingWait(w, { keepaliveMs: 15 });
  await realTick(60);
  const at0 = readAlive(w.ctx).at;
  w.clock.advance(90_000);
  await realTick(120);
  assert.equal(readAlive(w.ctx).at, w.clock.now, 'the heartbeat carries the new time');
  assert.equal(statSync(lockFile(w)).mtimeMs, w.clock.now, 'the lock too');
  assert.ok(w.clock.now - at0 === 90_000);
  p.release(null);
  w.clock.advance(1);
  await realTick(30);
  // the waiter now polls on; end it through a moved home
  rmSync(join(w.acc, 'home.json'), { force: true });
  w.clock.advance(60_000); await p.run;
  assert.equal(readAlive(w.ctx), null); assert.equal(existsSync(lockFile(w)), false);
});

test('C a second waiter started during the listing is refused (already-running) and leaves the first one\'s files alone', async () => {
  const w = world();
  const p = pendingWait(w);
  await realTick(60);
  // the first waiter's heartbeat belongs to another process: the second is refused by it
  const a = readAlive(w.ctx);
  writeFileSync(join(w.acc, 'home-alive.json'), JSON.stringify({ ...a, pid: process.ppid }));
  writeFileSync(lockFile(w), String(process.ppid));
  const r = await runHome(w, 'wait', ['--session', SID, '--poll-sec', '60']);
  assert.deepEqual(r.line, { reason: 'already-running', pid: process.ppid });
  assert.equal(readFileSync(lockFile(w), 'utf8').trim(), String(process.ppid));
  p.release(null);
  rmSync(join(w.acc, 'home.json'), { force: true });
  await p.run;
});
