/**
 * 0.11.0 home wake path (lib/home/cmd.mjs): `home wait` loops to a life cap instead of waking the chat for a timeout, ends on a plugin update, takes
 * `--ack` before its first poll and `--check` on a `new` exit; `home run` is the cold-start entry and starts nothing.
 * Time is injected (a fake clock and a sleep that advances it), so no test waits real minutes. Fixtures only: a synthetic root or a cworld sandbox home,
 * never the live store or ~/.claude/session-sync.
 */
import './sandbox-env.mjs';   // must stay the first import: a run without --import must still never touch ~/.claude/session-sync (guard: sandbox.test.mjs)
import { test, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, unlinkSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homeCommand, pluginUpdated, installedCopies, WAIT_LIFE_MS, UPDATE_MIN_RUN_MS } from '../lib/home/cmd.mjs';
import { readHome, writeHome, readAck, readAlive } from '../lib/home/state.mjs';
import { makeRoot, addFolder, putRecord, uuid } from './fixtures/store.mjs';
import { cworld, cleanupWorlds } from './fixtures/cliworld.mjs';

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
  const w2 = world();
  const c = await runHome(w2, 'wait', ['--session', SID, '--poll-sec', '600'], { cfg: { ...CFG, home: { ...CFG.home, waitMaxMin: 30 } } });
  assert.deepEqual(c.line, { reason: 'timeout' });
  assert.equal(w2.clock.now - 1_800_000_000_000, 30 * MIN, 'a configured limit still ends the wait');
});

test('plugin-updated: exits timeout with why plugin-updated', async () => {
  // this copy changed on disk: at once
  const w = world();
  const a = await runHome(w, 'wait', ['--session', SID, '--poll-sec', '60'], { deps: { selfVersion: '0.11.0', installed: () => [{ kind: 'self', version: '0.12.0' }] } });
  assert.deepEqual(a.line, { reason: 'timeout', why: 'plugin-updated' });
  assert.equal(a.sleeps.length, 0);
  // another copy is newer: only after the minimum run, so a re-arm from an old copy does not exit again at once
  const w2 = world();
  const b = await runHome(w2, 'wait', ['--session', SID, '--poll-sec', '600'], { deps: { selfVersion: '0.11.0', installed: () => [{ kind: 'cache', version: '0.12.0' }] } });
  assert.deepEqual(b.line, { reason: 'timeout', why: 'plugin-updated' });
  assert.ok(w2.clock.now - 1_800_000_000_000 >= UPDATE_MIN_RUN_MS && w2.clock.now - 1_800_000_000_000 < UPDATE_MIN_RUN_MS + 11 * MIN);
  // an equal or older copy is no update
  const w3 = world();
  const c = await runHome(w3, 'wait', ['--session', SID, '--poll-sec', '600', '--max-min', '60'], { deps: { selfVersion: '0.11.0', installed: () => [{ kind: 'self', version: '0.11.0' }, { kind: 'cache', version: '0.10.2' }] } });
  assert.deepEqual(c.line, { reason: 'timeout' });
});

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

test('--ack also runs when the waiter then exits already-running or moved', () => {
  const w = cworld({ accounts: 1, config: { accountLink: 'off', home: { routing: true } } });
  const run = (args) => { const r = w.run(['home', ...args], NO_ENV); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout.trim().split('\n').pop()); };
  assert.equal(w.run(['home', 'set', '--session', SID], NO_ENV).status, 0);
  mkdirSync(w.acc, { recursive: true });
  writeFileSync(join(w.acc, 'go-live-result.json'), JSON.stringify({ id: 'gl1', status: 'ok', log: 'go-live.log' }));
  writeFileSync(join(w.acc, 'home-alive.json'), JSON.stringify({ cliSessionId: SID, pid: process.pid, at: Date.now(), pollSec: 60 }));
  assert.deepEqual(run(['wait', '--session', SID, '--poll-sec', '0.1', '--max-min', '1', '--ack', GOLIVE_KEY]), { reason: 'already-running', pid: process.pid });
  assert.deepEqual(JSON.parse(readFileSync(join(w.acc, 'home-ack.json'), 'utf8')).keys, [GOLIVE_KEY], 'acked although it exited already-running');
  unlinkSync(join(w.acc, 'home-alive.json'));
  assert.equal(run(['wait', '--session', OTHER, '--poll-sec', '0.1', '--max-min', '1', '--ack', 'all']).reason, 'moved');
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
