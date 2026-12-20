/**
 * rc-repair, 0.13.0 stage 1: hidden history. The repair rewrites every link row into a clear row (links 'force'), settles the title rows, remembers the clear
 * (rc-links.json linksForgotten), reports link rows in the dry run, calls the owed-list seam after a stop, and never stops a CLI that has work in the
 * background (rcbusy.mjs). Synthetic stores and transcripts; the process lists and the stopper are injected.
 */
import './sandbox-env.mjs';   // must stay the first import (guard: sandbox.test.mjs)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, statSync, utimesSync, appendFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { makeRoot, addFolder, putRecord, uuid } from './fixtures/store.mjs';
import { rcRepair, runTurnEnd, serveTurnEndRequest, writeTurnEndRequest, turnEndFile, noteOwedAfterRepair } from '../lib/accounts/rcrepair.mjs';
import { readLedger, switchHistoryFile, noLinkResetMemory } from '../lib/accounts/rclinks.mjs';
import { parseTree } from '../lib/accounts/rcbusy.mjs';

const ME = '00000000-0000-4000-8000-0000000000a1';
const ORG = uuid('f', 1);
const NOW = Date.parse('2026-11-18T15:00:00Z');
const cli = (n) => uuid('d', n);
const keyOf = (n) => `C:\\synthetic\\project-${n}`.replace(/[^a-zA-Z0-9]/g, '-');
const HEALTHY = { ownerAccountUuid: ME, ownerOrganizationUuid: ORG };
const link = (n, id, extra = {}) => JSON.stringify({ type: 'bridge-session', sessionId: cli(n), lastSequenceNum: 3, bridgeSessionId: id, ...extra });
const clear = (n) => JSON.stringify({ type: 'bridge-session', sessionId: cli(n), bridgeSessionId: '', lastSequenceNum: 0 });
const noTitle = (s) => s.replace(/\{"type":"(?:custom-title|agent-name)"[^\n]*?\}\r?\n/g, '');

function world() {
  const r = makeRoot('replinks');
  writeFileSync(join(r.userData, 'config.json'), JSON.stringify({ lastKnownAccountUuid: ME }));
  const projects = join(r.root, 'projects'); mkdirSync(projects, { recursive: true });
  const folder = addFolder(r.store, ME, ORG);
  r.ctx.platform = 'win32'; r.ctx.setNow(NOW);
  return { ...r, projects, folder };
}
/** A session whose transcript holds `rows` (strings) between a user and an assistant row. */
function session(w, n, rows, rec = {}) {
  putRecord(w.folder.path, n, { title: `Session ${n}`, cliSessionId: cli(n), cwd: `C:\\synthetic\\project-${n}`, ...rec });
  mkdirSync(join(w.projects, keyOf(n)), { recursive: true });
  const tp = join(w.projects, keyOf(n), `${cli(n)}.jsonl`);
  writeFileSync(tp, [JSON.stringify({ type: 'user', message: 'hi' }), ...rows, JSON.stringify({ type: 'assistant', message: 'yo' })].join('\n') + '\n');
  return tp;
}
function procs(initial) {
  const st = { list: initial, stopped: [], order: [] };
  return {
    st,
    listProcs: async () => st.list.map((p) => ({ ...p })),
    stopPids: (pids) => { st.order.push('stop'); st.stopped.push(...pids); st.list = st.list.filter((p) => !pids.includes(p.pid)); return pids; },
  };
}
const proc = (pid, n) => ({ pid, ids: [cli(n)], resume: [cli(n)] });
const run = (w, id, o = {}) => rcRepair(w.ctx, { id, projects: w.projects, ...o });
const backups = (w) => { const root = join(w.acc, 'rc-restore', 'backup'); return existsSync(root) ? readdirSync(root) : []; };
/** A process tree text: claude pid 10 for chat 1, plus [pid, ppid, name, cmd] rows. */
const tree = (...rows) => parseTree([[10, 1, 'claude.exe', `claude.exe --resume ${cli(1)}`], ...rows].map(([pid, ppid, name, cmd, created]) => `P\t${pid}\t${ppid}\t${name}\t${cmd}${created === undefined ? '' : `\t@${created}`}`).join('\n') + '\nok-end\n');

test('L1 a link with no owner (hidden next) is stale on its own; a healthy owned link is not; the last row may be a clear row', async () => {
  const w = world();
  const noOwner = session(w, 1, [link(1, 'cse_a')]);
  const owned = session(w, 2, [link(2, 'cse_b', HEALTHY)]);
  const earlierMark = session(w, 3, [link(3, 'cse_c', { noHistoryBackfill: true, ...HEALTHY }), clear(3)]);   // a clear row came after: the CLI skips it, so the mark still shows
  const p = procs([]);
  const o = { listProcs: p.listProcs, stopPids: p.stopPids };
  assert.equal((await run(w, cli(2), o)).reason, 'not-stale');
  const a = await run(w, cli(1), o);
  assert.equal(a.status, 'cleared'); assert.match(a.text, /1 link row/);
  assert.ok(!readFileSync(noOwner, 'utf8').includes('cse_a'));
  const c = await run(w, cli(3), o);
  assert.equal(c.status, 'cleared', JSON.stringify(c));
  assert.ok(!readFileSync(earlierMark, 'utf8').includes('cse_c'), 'the earlier id row is gone');
  assert.ok(readFileSync(owned, 'utf8').includes('cse_b'), 'the owned chat was left alone');
});

test('L2 every link row becomes a clear row in place, nothing is appended, the title rows follow, the mtime is not moved up by more than 2 s, one backup', async () => {
  const w = world();
  const tp = session(w, 1, [link(1, 'cse_old1', HEALTHY), JSON.stringify({ type: 'user', message: 'again' }), link(1, 'cse_old2', { noHistoryBackfill: true })]);
  const before = readFileSync(tp, 'utf8');
  const t0 = statSync(tp).mtimeMs;
  const p = procs([]);
  const r = await run(w, cli(1), { listProcs: p.listProcs, stopPids: p.stopPids });
  assert.equal(r.status, 'cleared'); assert.equal(r.linkRows, 2);
  const now = readFileSync(tp, 'utf8');
  assert.equal(noTitle(now), before.replace(link(1, 'cse_old1', HEALTHY), clear(1)).replace(link(1, 'cse_old2', { noHistoryBackfill: true }), clear(1)));
  assert.match(now, /"type":"custom-title"[^\n]*Session 1/);
  assert.ok(statSync(tp).mtimeMs - t0 <= 2500, 'the title rows did not move the mtime up');
  assert.equal(backups(w).length, 1);
  assert.equal(readFileSync(join(w.acc, 'rc-restore', 'backup', backups(w)[0], `${cli(1)}.jsonl`), 'utf8'), before);
});

test('L3 the clear is remembered per sign-in (linksForgotten), so the live pass does not repeat it', async () => {
  const w = world(); session(w, 1, [link(1, 'cse_a')]);
  const p = procs([]);
  await run(w, cli(1), { listProcs: p.listProcs, stopPids: p.stopPids });
  const e = readLedger(w.ctx).linksForgotten?.[cli(1)];
  assert.ok(e, 'an entry'); assert.equal(e.why, 'no-owner'); assert.equal(e.at, new Date(NOW).toISOString());
  assert.ok('signInAt' in e);
});

test('L4 --dry-run reports the link rows it would rewrite and writes nothing (no backup, no ledger entry, no title rows)', async () => {
  const w = world(); const tp = session(w, 1, [link(1, 'cse_a'), link(1, 'cse_b', { noHistoryBackfill: true })]);
  const before = readFileSync(tp, 'utf8'); const m = statSync(tp).mtimeMs;
  const p = procs([proc(4242, 1)]);
  const r = await run(w, cli(1), { listProcs: p.listProcs, stopPids: p.stopPids, stopCli: true, dryRun: true });
  assert.equal(r.status, 'dry-run'); assert.equal(r.linkRows, 2); assert.match(r.text, /rewrite 2 link row/);
  assert.equal(readFileSync(tp, 'utf8'), before); assert.equal(statSync(tp).mtimeMs, m);
  assert.deepEqual(backups(w), []); assert.equal(readLedger(w.ctx).linksForgotten?.[cli(1)], undefined);
  assert.deepEqual(p.st.stopped, []);
});

test('L4b --dry-run reads a chat with no link row and writes nothing: no rc-nolink.json, the accounts folder as it was (also with --force)', async () => {
  const w = world(); const tp = session(w, 1, []);
  const files = (dir) => { const out = []; const walk = (d) => { for (const e of existsSync(d) ? readdirSync(d, { withFileTypes: true }) : []) { const p = join(d, e.name); if (e.isDirectory()) walk(p); else out.push([p, readFileSync(p).toString('hex')]); } }; walk(dir); return out; };
  noLinkResetMemory();
  const before = files(w.acc); const text = readFileSync(tp, 'utf8');
  const d1 = await run(w, cli(1), { dryRun: true });
  assert.equal(d1.reason, 'not-stale');
  // the process list is injected: without it the real machine is asked (PowerShell on win32, where this world's ctx.platform says so), and CI on ubuntu or macos has none ('unknown-processes')
  const d2 = await run(w, cli(1), { dryRun: true, force: true, listProcs: async () => [] });
  assert.equal(d2.status, 'dry-run', JSON.stringify(d2));
  assert.deepEqual(files(w.acc), before); assert.equal(existsSync(join(w.acc, 'rc-nolink.json')), false); assert.equal(readFileSync(tp, 'utf8'), text);
  noLinkResetMemory();
  await run(w, cli(1), {});   // not a dry run: the memory is kept as before
  assert.ok(existsSync(join(w.acc, 'rc-nolink.json')));
});

test('L5 with no identity target the old way stays: one clear row appended', async () => {
  const w = world(); const tp = session(w, 1, [link(1, 'cse_a', { noHistoryBackfill: true })]);
  const before = readFileSync(tp, 'utf8');
  const p = procs([]);
  const r = await run(w, cli(1), { listProcs: p.listProcs, stopPids: p.stopPids, identity: false });
  assert.equal(r.status, 'cleared'); assert.equal(r.linkRows, 0);
  assert.equal(noTitle(readFileSync(tp, 'utf8')), before + clear(1) + '\n');
  assert.equal(readLedger(w.ctx).linksForgotten?.[cli(1)], undefined, 'nothing was forgotten by a plain append');
});

test('L6 the noteOwed seam is called after a repair that stopped a process (and only then); a throwing seam never fails the repair', async () => {
  const w = world(); session(w, 1, [link(1, 'cse_a', { noHistoryBackfill: true })]); session(w, 2, [link(2, 'cse_b', { noHistoryBackfill: true })]);
  const calls = [];
  const p = procs([proc(4242, 1)]);
  const a = await run(w, cli(1), { listProcs: p.listProcs, stopPids: p.stopPids, stopCli: true, noteOwed: (ctx, c) => calls.push([ctx === w.ctx, c]) });
  assert.equal(a.status, 'cleared'); assert.deepEqual(calls, [[true, cli(1)]]);
  const b = await run(w, cli(2), { listProcs: p.listProcs, stopPids: p.stopPids, noteOwed: (ctx, c) => calls.push([ctx === w.ctx, c]) });
  assert.equal(b.status, 'cleared'); assert.equal(calls.length, 1, 'no process was stopped: not owed');
  // a throwing seam never fails the repair
  session(w, 3, [link(3, 'cse_c', { noHistoryBackfill: true })]);
  const p3 = procs([proc(4343, 3)]);
  assert.equal((await run(w, cli(3), { listProcs: p3.listProcs, stopPids: p3.stopPids, stopCli: true, noteOwed: () => { throw new Error('x'); } })).status, 'cleared');
});

test('L7 a CLI with a shell below it is not stopped: busy-background, nothing written, no backup, asked right before the stop', async () => {
  const w = world(); const tp = session(w, 1, [link(1, 'cse_a', { noHistoryBackfill: true })]); const before = readFileSync(tp, 'utf8');
  const p = procs([proc(10, 1)]);
  const r = await run(w, cli(1), { listProcs: p.listProcs, stopPids: p.stopPids, stopCli: true, listTree: async () => tree([11, 10, 'bash.exe', 'bash -c "npm run dev"']) });
  assert.equal(r.reason, 'busy-background'); assert.equal(r.ok, false); assert.equal(r.busy, 'child-process');
  assert.deepEqual(p.st.stopped, []); assert.equal(readFileSync(tp, 'utf8'), before); assert.deepEqual(backups(w), []);
  assert.equal(readLedger(w.ctx).linksForgotten?.[cli(1)], undefined);
});

test('L8 an unknown tree is busy too (no stop, no write); an idle one stops; the guard is asked once, fresh, after the lock and before the stop; a chat with no CLI asks nothing', async () => {
  const w = world(); const tp = session(w, 1, [link(1, 'cse_a', { noHistoryBackfill: true })]); const before = readFileSync(tp, 'utf8');
  const p = procs([proc(10, 1)]);
  const r = await run(w, cli(1), { listProcs: p.listProcs, stopPids: p.stopPids, stopCli: true, listTree: async () => null });
  assert.equal(r.reason, 'busy-background'); assert.equal(r.busy, 'unknown-processes'); assert.deepEqual(p.st.stopped, []); assert.equal(readFileSync(tp, 'utf8'), before);
  const seen = [];
  const busyGuard = { check: async (chat, c) => { seen.push({ chat, c }); p.st.order.push('check'); return { busy: false, reason: null }; } };
  const ok = await run(w, cli(1), { listProcs: p.listProcs, stopPids: p.stopPids, stopCli: true, busyGuard });
  assert.equal(ok.status, 'cleared');
  assert.deepEqual(p.st.order, ['check', 'stop'], 'asked, then stopped');
  assert.equal(seen.length, 1); assert.equal(seen[0].c.fresh, true); assert.equal(seen[0].c.ownTurnEnd, false);
  assert.deepEqual(seen[0].chat, { cliSessionId: cli(1), transcript: tp });
  // no CLI running: nothing to stop, nothing to ask
  session(w, 2, [link(2, 'cse_b', { noHistoryBackfill: true })]);
  seen.length = 0;
  assert.equal((await run(w, cli(2), { listProcs: p.listProcs, stopPids: p.stopPids, busyGuard })).status, 'cleared');
  assert.equal(seen.length, 0);
});

test('L9 the guard also covers the transcript: an open tool call (a question waits) refuses the stop', async () => {
  const w = world();
  const tp = session(w, 1, [link(1, 'cse_a', { noHistoryBackfill: true }), JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'q1', name: 'AskUserQuestion', input: {} }] } })]);
  const p = procs([proc(10, 1)]);
  const r = await run(w, cli(1), { listProcs: p.listProcs, stopPids: p.stopPids, stopCli: true });
  assert.equal(r.reason, 'busy-background'); assert.equal(r.busy, 'open-tool-use'); assert.deepEqual(p.st.stopped, []);
  assert.ok(readFileSync(tp, 'utf8').includes('cse_a'));
});

test('L10 the Stop hook\'s helper (ownTurnEnd) does not count the chat\'s own hook processes; the waiter\'s serve does; the refusal keeps the request', async () => {
  const w = world(); session(w, 1, [link(1, 'cse_a', { noHistoryBackfill: true })]);
  const hook = [11, 10, 'cmd.exe', 'cmd /c node C:\\u\\.claude\\plugins\\cache\\a\\session-sync\\bin\\x.mjs rc-turn-end --from-hook', NOW - 3000];   // started three seconds before the check: shown to be a hook of this turn end
  const mk = (extra = {}) => { const p = procs([proc(10, 1)]); return { p, o: { cliSessionId: cli(1), projects: w.projects, rcLog: null, listProcs: p.listProcs, stopPids: p.stopPids, listTree: async () => tree(hook), sleep: async () => {}, ...extra } }; };
  writeTurnEndRequest(w.ctx, { cliSessionId: cli(1), session: `local_${uuid('c', 1)}`, now: NOW });
  const a = mk();
  const rw = await serveTurnEndRequest(w.ctx, cli(1), { ...a.o, quietMs: 0 });   // the waiter: the hook process counts
  assert.equal(rw.result.reason, 'busy-background'); assert.equal(rw.kept, true); assert.ok(existsSync(turnEndFile(w.ctx, cli(1))), 'the request stays for the next try');
  assert.deepEqual(a.p.st.stopped, []);
  const b = mk();
  const rh = await runTurnEnd(w.ctx, b.o);   // the chat's own turn end: its own hook is not background work
  assert.equal(rh.result.status, 'cleared', JSON.stringify(rh.result)); assert.deepEqual(b.p.st.stopped, [10]);
  assert.equal(existsSync(turnEndFile(w.ctx, cli(1))), false);
});

test('L11 an injected process list is the whole tree: no PowerShell listing is started (a non-Windows platform would make the real one unknown, so busy)', async () => {
  const w = world(); w.ctx.platform = 'linux'; session(w, 1, [link(1, 'cse_a', { noHistoryBackfill: true })]);
  const p = procs([proc(10, 1)]);
  const r = await run(w, cli(1), { listProcs: p.listProcs, stopPids: p.stopPids, stopCli: true, platform: 'linux' });
  assert.equal(r.status, 'cleared', JSON.stringify(r)); assert.deepEqual(p.st.stopped, [10]);
});

test('L12 a repair dates the links it rewrites in the ledger (rc-links.json links[<id>] = who minted it, first seen), so the live pass can tell them later', async () => {
  const w = world(); mkdirSync(w.acc, { recursive: true });
  const OLD = '00000000-0000-4000-8000-0000000000a2'; const DAY = 86400_000; const iso = (ms) => new Date(ms).toISOString();
  writeFileSync(switchHistoryFile(w.ctx), JSON.stringify([{ at: iso(NOW - 30 * DAY), acct: OLD }, { at: iso(NOW - 2 * DAY), acct: ME }]));
  session(w, 1, [JSON.stringify({ type: 'user', timestamp: iso(NOW - 10 * DAY), message: 'a' }), link(1, 'cse_dated'), JSON.stringify({ type: 'assistant', timestamp: iso(NOW - 9 * DAY), message: 'b' })]);
  assert.equal(readLedger(w.ctx).links.cse_dated, undefined, 'not dated before the repair');
  const p = procs([]);
  const r = await run(w, cli(1), { listProcs: p.listProcs, stopPids: p.stopPids });
  assert.equal(r.status, 'cleared', JSON.stringify(r));
  const e = readLedger(w.ctx).links.cse_dated;
  assert.ok(e, 'the link is in the ledger after the repair');
  assert.equal(e.acct, OLD); assert.equal(e.firstSeen, iso(NOW - 10 * DAY));
});

test('L6b a repair that stopped a process puts the chat on the owed list (why repair), by itself; one that stopped nothing, or a chat with RC turned off, does not', async () => {
  const { readOwed } = await import('../lib/accounts/rcowed.mjs');
  const w = world();
  session(w, 1, [link(1, 'cse_a', { noHistoryBackfill: true })], { remoteControlUserEnabled: true });
  session(w, 2, [link(2, 'cse_b', { noHistoryBackfill: true })], { remoteControlUserEnabled: true });
  session(w, 3, [link(3, 'cse_c', { noHistoryBackfill: true })], { remoteControlUserEnabled: false });
  const p = procs([proc(4242, 1), proc(4343, 3)]);
  const file = join(w.acc, 'rc-owed.json');
  assert.equal(existsSync(file), false);
  const a = await run(w, cli(1), { listProcs: p.listProcs, stopPids: p.stopPids, stopCli: true });
  assert.equal(a.status, 'cleared');
  const s = readOwed(file);
  assert.ok(s, 'the owed file was made');
  assert.deepEqual(Object.keys(s.owed), [`local_${uuid('c', 1)}`]);
  assert.equal(s.owed[`local_${uuid('c', 1)}`].why, 'repair');
  assert.equal(s.owed[`local_${uuid('c', 1)}`].gaveUp, false);
  // a repair that stopped nothing (no CLI was running): not owed
  assert.equal((await run(w, cli(2), { listProcs: p.listProcs, stopPids: p.stopPids })).status, 'cleared');
  assert.deepEqual(Object.keys(readOwed(file).owed), [`local_${uuid('c', 1)}`]);
  // RC turned off by hand: the repair works, the chat is not owed
  assert.equal((await run(w, cli(3), { listProcs: p.listProcs, stopPids: p.stopPids, stopCli: true })).status, 'cleared');
  assert.deepEqual(Object.keys(readOwed(file).owed), [`local_${uuid('c', 1)}`]);
  // no entry text names a link id or a title
  assert.ok(!/cse_|Session \d/.test(readFileSync(file, 'utf8')));
});

test('L6c noteOwedAfterRepair: an entry that gave up gets a new chance; a busy accounts lock is tried three times and then left (the repair itself is not failed)', async () => {
  const { readOwed, writeOwed, addOwed } = await import('../lib/accounts/rcowed.mjs');
  const { acquireLock } = await import('../lib/lock.mjs');
  const w = world();
  session(w, 1, [link(1, 'cse_a', { noHistoryBackfill: true })], { remoteControlUserEnabled: true });
  const file = join(w.acc, 'rc-owed.json');
  const id = `local_${uuid('c', 1)}`;
  const st = addOwed(null, id, { now: 1, start: 5, acct: ME, why: 'first' });
  st.owed[id].gaveUp = true; st.owed[id].tries = 3;
  writeOwed(file, st);
  assert.equal(await noteOwedAfterRepair(w.ctx, cli(1)), 'added');
  assert.deepEqual([readOwed(file).owed[id].gaveUp, readOwed(file).owed[id].tries], [false, 0]);
  const held = acquireLock(join(w.acc, 'accounts.lock'), { ttlMs: 600000 });
  let sleeps = 0;
  try { assert.equal(await noteOwedAfterRepair(w.ctx, cli(1), { sleep: async () => { sleeps++; } }), 'locked'); } finally { held.release(); }
  assert.equal(sleeps, 2, 'three tries, a wait between them');
  assert.equal(await noteOwedAfterRepair(w.ctx, 'no-such-chat'), 'skipped');
});

/* ---------------------------------------------------------------- 0.13.0 review fix P1: a turn that starts while the busy guard waits */

/** A guard whose check does `during()` (a turn starting in the gap while the fresh listing runs), then answers "not busy". */
const guardDuring = (p, during) => ({ check: async () => { p.st.order.push('check'); await during(); return { busy: false, reason: null }; } });
const appendRows = (tp, ...rows) => appendFileSync(tp, rows.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n') + '\n');

test('P1 a turn that starts while the guard waits is not cut: the record running, or a conversation row appended, refuses with the mid-turn text and nothing is stopped or written', async () => {
  const MIDTURN = 'That session became active meanwhile. Nothing was changed.';
  const conv = {
    'a user prompt': { type: 'user', message: { role: 'user', content: 'again' } },
    'an assistant row': { type: 'assistant', message: { role: 'assistant', content: 'on it' } },
    'a queued prompt': { type: 'queue-operation', operation: 'enqueue', timestamp: '2026-11-18T15:00:00.000Z', content: 'next' },
    'a row that is cut off (no end yet)': '{"type":"user","message":{"role":"us',
  };
  for (const [what, row] of Object.entries(conv)) {
    const w = world(); const tp = session(w, 1, [link(1, 'cse_a', { noHistoryBackfill: true })]);
    const p = procs([proc(10, 1)]);
    const busyGuard = guardDuring(p, async () => { appendFileSync(tp, typeof row === 'string' ? `${row}` : `${JSON.stringify(row)}\n`); });
    const mid = readFileSync(tp, 'utf8');
    const r = await run(w, cli(1), { listProcs: p.listProcs, stopPids: p.stopPids, stopCli: true, busyGuard });
    assert.equal(r.reason, 'mid-turn', what); assert.equal(r.status, 'refused', what); assert.equal(r.ok, false, what); assert.equal(r.text, MIDTURN, what);
    assert.deepEqual(p.st.stopped, [], what);
    assert.ok(readFileSync(tp, 'utf8').startsWith(mid.trimEnd().slice(0, 40)) && readFileSync(tp, 'utf8').includes('cse_a'), `${what}: the transcript is not rewritten`);
    assert.deepEqual(backups(w), [], what);
  }
  // the record says running by then
  const w = world(); const tp = session(w, 1, [link(1, 'cse_a', { noHistoryBackfill: true })]);
  const p = procs([proc(10, 1)]);
  const busyGuard = guardDuring(p, async () => { putRecord(w.folder.path, 1, { title: 'Session 1', cliSessionId: cli(1), cwd: 'C:\\synthetic\\project-1', isRunning: true }); });
  const r = await run(w, cli(1), { listProcs: p.listProcs, stopPids: p.stopPids, stopCli: true, busyGuard });
  assert.equal(r.reason, 'mid-turn'); assert.equal(r.text, MIDTURN); assert.deepEqual(p.st.stopped, []); assert.ok(readFileSync(tp, 'utf8').includes('cse_a'));
});

test('P1b rows the CLI or a hook writes at a turn end do not block the stop; the stop is the very next step after the last read', async () => {
  const w = world(); const tp = session(w, 1, [link(1, 'cse_a', { noHistoryBackfill: true })]);
  const p = procs([proc(10, 1)]);
  const busyGuard = guardDuring(p, async () => appendRows(tp,
    { type: 'system', subtype: 'turn_duration', durationMs: 1200 }, { type: 'custom-title', customTitle: 'x', sessionId: cli(1) }, { type: 'agent-name', agentName: 'x', sessionId: cli(1) },
    { type: 'last-prompt', lastPrompt: 'p', sessionId: cli(1) }, { type: 'file-history-snapshot', snapshot: {} }, { type: 'attachment', attachment: { type: 'hook_success' } },
    { type: 'mode', mode: 'normal', sessionId: cli(1) }, { type: 'pr-link', prNumber: 1 }));
  const r = await run(w, cli(1), { listProcs: p.listProcs, stopPids: p.stopPids, stopCli: true, busyGuard });
  assert.equal(r.status, 'cleared', JSON.stringify(r));
  assert.deepEqual(p.st.order, ['check', 'stop']); assert.deepEqual(p.st.stopped, [10]);
  // a file that did not change at all is the usual case
  const w2 = world(); session(w2, 1, [link(1, 'cse_a', { noHistoryBackfill: true })]);
  const p2 = procs([proc(10, 1)]);
  assert.equal((await run(w2, cli(1), { listProcs: p2.listProcs, stopPids: p2.stopPids, stopCli: true, busyGuard: guardDuring(p2, async () => {}) })).status, 'cleared');
});

test('P1c a transcript that shrank, or cannot be read, between the two reads cannot be judged: refused as mid-turn, the request stays', async () => {
  const w = world(); const tp = session(w, 1, [link(1, 'cse_a', { noHistoryBackfill: true })]);
  const p = procs([proc(10, 1)]);
  const r = await run(w, cli(1), { listProcs: p.listProcs, stopPids: p.stopPids, stopCli: true, busyGuard: guardDuring(p, async () => { writeFileSync(tp, '{"type":"user"}\n'); }) });
  assert.equal(r.reason, 'mid-turn'); assert.deepEqual(p.st.stopped, []);
  const w2 = world(); const tp2 = session(w2, 1, [link(1, 'cse_a', { noHistoryBackfill: true })]);
  const p2 = procs([proc(10, 1)]);
  const r2 = await run(w2, cli(1), { listProcs: p2.listProcs, stopPids: p2.stopPids, stopCli: true, busyGuard: guardDuring(p2, async () => { rmSync(tp2); }) });
  assert.equal(r2.reason, 'mid-turn'); assert.deepEqual(p2.st.stopped, []);
});

/* ---------------------------------------------------------------- 0.13.0 review R5: a busy chat does not use up the waiter's tries */

test('R5 busy-background and a turn that began in the gap are not waiter tries: the request stays due until it expires, no sooner than the busy gap apart; another refusal still counts', async () => {
  const { dueTurnEndRequests, serveTurnEndRequest: serve, TURN_END_BUSY_GAP_MS, TURN_END_WAITER_MAX_TRIES, TURN_END_MAX_AGE_MS } = await import('../lib/accounts/rcrepair.mjs');
  const w = world(); session(w, 1, [link(1, 'cse_a', { noHistoryBackfill: true })]);
  const p = procs([proc(10, 1)]);
  const o = (extra = {}) => ({ cliSessionId: cli(1), projects: w.projects, rcLog: null, listProcs: p.listProcs, stopPids: p.stopPids, listTree: async () => tree([11, 10, 'bash.exe', 'bash -c "npm run dev"']), sleep: async () => {}, quietMs: 0, ...extra });
  writeTurnEndRequest(w.ctx, { cliSessionId: cli(1), session: `local_${uuid('c', 1)}`, now: NOW });
  const tries = () => JSON.parse(readFileSync(turnEndFile(w.ctx, cli(1)), 'utf8')).waiterTries ?? 0;
  let t = NOW;
  for (let i = 0; i < TURN_END_WAITER_MAX_TRIES + 3; i++) {
    t += TURN_END_BUSY_GAP_MS;
    w.ctx.setNow(t);
    assert.deepEqual(dueTurnEndRequests(w.ctx), [cli(1)], `due again on round ${i}`);
    const r = await serve(w.ctx, cli(1), o());
    assert.equal(r.result.reason, 'busy-background'); assert.equal(r.kept, true);
    assert.equal(tries(), 0, 'not a try');
    // right after a busy look it is not due: the waiter does not list processes for it on every poll
    w.ctx.setNow(t + 60_000);
    assert.deepEqual(dueTurnEndRequests(w.ctx), [], 'spaced');
  }
  // a turn that began in the gap is not a try either
  t += TURN_END_BUSY_GAP_MS; w.ctx.setNow(t);
  const appendUser = { check: async () => { appendFileSync(join(w.projects, keyOf(1), `${cli(1)}.jsonl`), `${JSON.stringify({ type: 'user', message: 'again' })}\n`); return { busy: false, reason: null }; } };
  const m = await serve(w.ctx, cli(1), o({ busyGuard: appendUser }));
  assert.equal(m.result.reason, 'mid-turn'); assert.equal(tries(), 0);
  // another kept refusal (the process list cannot be read) is a try
  t += TURN_END_BUSY_GAP_MS; w.ctx.setNow(t);
  const u = await serve(w.ctx, cli(1), o({ listProcs: async () => null }));
  assert.equal(u.result.reason, 'unknown-processes'); assert.equal(tries(), 1);
  // the request expires as before
  w.ctx.setNow(NOW + TURN_END_MAX_AGE_MS + 1);
  assert.deepEqual(dueTurnEndRequests(w.ctx), []); assert.equal(existsSync(turnEndFile(w.ctx, cli(1))), false);
});
