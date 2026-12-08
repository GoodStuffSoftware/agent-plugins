/**
 * 0.5.20: the switch sweep is level-triggered (the record rc-sweep-done.json decides, not the edge of one process's own pass), runs a second
 * pass, covers links older than rcRestore.days, and the report (`accounts ready`, `accounts status`) says where the Remote Control names stand.
 * Synthetic stores and transcripts in temp folders only; `liveCliIds`, `now` and the app state are injected: nothing starts PowerShell and
 * nothing touches the live store.
 */
import './sandbox-env.mjs';   // must stay the first import: a run without --import must still never touch ~/.claude/session-sync (guard: sandbox.test.mjs)
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, existsSync, appendFileSync, unlinkSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeRoot, addFolder, putRecord, uuid, setMtime, treeHashes } from './fixtures/store.mjs';
import { lastBridgeEntry } from '../lib/accounts/rcrestore.mjs';
import { switchHistoryFile, readSweepDone, writeSweepDone, sweepRanFor, sweepDoneFile, logSeedReads, SWEEP_SECOND_MS, SWEEP_ATTENTION_MS } from '../lib/accounts/rclinks.mjs';
import { rcNameStatus, formatRcNames, writeTurnEndRequest, turnEndFile, dueTurnEndRequests, TURN_END_WAITER_MAX_TRIES } from '../lib/accounts/rcrepair.mjs';
import { runReady, formatReady } from '../lib/accounts/ready.mjs';
import { emptyState, saveState, resetMutations } from '../lib/accounts/state.mjs';
import { formatStatus } from '../lib/accounts/report.mjs';

const ME = '00000000-0000-4000-8000-0000000000a1';
const OLD = '00000000-0000-4000-8000-0000000000a2';
const ORG = uuid('f', 1);
const SWITCH = Date.parse('2026-11-16T18:21:47Z');
const NOW = Date.parse('2026-11-18T15:00:00Z');
const DAY = 86400_000;
const iso = (ms) => new Date(ms).toISOString();
const RC_ON = { enabled: true, days: 3, liveRelink: 'idle-only' };

const roots = [];
afterEach(() => { for (const d of roots.splice(0)) try { rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } });

function world() {
  const r = makeRoot('rcsw');
  roots.push(r.root);
  writeFileSync(join(r.userData, 'config.json'), JSON.stringify({ lastKnownAccountUuid: ME }));
  const projects = join(r.root, 'projects');
  mkdirSync(projects, { recursive: true });
  const folder = addFolder(r.store, ME, ORG);
  const other = addFolder(r.store, OLD, uuid('f', 2));
  putRecord(other.path, 90, { title: 'other account' });
  r.ctx.platform = 'win32';
  r.ctx.rcLog = null;
  r.ctx.setNow(NOW);
  mkdirSync(r.acc, { recursive: true });
  writeFileSync(switchHistoryFile(r.ctx), JSON.stringify([{ at: iso(SWITCH - 30 * DAY), acct: OLD }, { at: iso(SWITCH), acct: ME }]));
  return { ...r, projects, folder };
}

const keyOf = (n) => `C:\\synthetic\\project-${n}`.replace(/[^a-zA-Z0-9]/g, '-');
const cli = (n) => uuid('d', n);
const sid = (n) => `local_${uuid('c', n)}`;
const tpOf = (w, n) => join(w.projects, keyOf(n), `${cli(n)}.jsonl`);
const CLEAR = (c) => `{"type":"bridge-session","sessionId":"${c}","bridgeSessionId":"","lastSequenceNum":0}`;

/** A session with a transcript whose last link is `link` (noHistoryBackfill when nhb), first linked at `at`; activity `ageMs` ago. */
function session(w, n, { link = 'cse_a', nhb = false, at = '2026-11-17T06:10:00.000Z', ageMs = 3600_000 } = {}) {
  putRecord(w.folder.path, n, { lastActivityAt: iso(NOW - ageMs), title: `Session ${n}`, remoteControlUserEnabled: true, bridgeSessionIds: [`session_${n}`] });
  mkdirSync(join(w.projects, keyOf(n)), { recursive: true });
  const bridge = JSON.stringify({ type: 'bridge-session', sessionId: cli(n), bridgeSessionId: link, lastSequenceNum: 7, ownerAccountUuid: OLD, ownerOrganizationUuid: ORG, ...(nhb ? { noHistoryBackfill: true } : {}) });
  const lines = [
    JSON.stringify({ type: 'user', timestamp: at, message: 'hello' }),
    JSON.stringify({ type: 'assistant', timestamp: at, message: 'hi' }),
    ...(nhb ? [JSON.stringify({ type: 'bridge-session', sessionId: cli(n), bridgeSessionId: 'cse_prev', lastSequenceNum: 3 })] : []),
    bridge,
    JSON.stringify({ type: 'assistant', timestamp: iso(Date.parse(at) + 60_000), message: 'later' }),
  ];
  const tp = tpOf(w, n);
  writeFileSync(tp, lines.join('\n') + '\n');
  setMtime(tp, NOW - ageMs);
  return tp;
}

/** One watcher run on `w`, the app running; `tick(i)` runs at every sleep (to move the clock); the live relink is `liveRelinkFn` or the real one. */
async function watch(w, { rc = RC_ON, liveEveryMs = 86_400_000, liveRelinkFn, steps = 14, extra = {}, rcOpts = {}, tick = () => {}, keepState = false } = {}) {
  const { runWaiter } = await import('../lib/accounts/waiter.mjs');
  const appFile = join(w.root, 'app.json');
  writeFileSync(appFile, JSON.stringify({ running: true, signedIn: ME, startedAtMs: 1 }));
  process.env.SESSION_SYNC_TEST_APP_STATE = appFile;
  if (!keepState) {
    const st = emptyState(w.store);
    st.signed = { acct: ME, at: SWITCH, prev: OLD, cooling: {} };   // another process (a deferred push, a pull) already noted the switch: this waiter never sees `changed`
    saveState(w.ctx, st);
  }
  const logs = []; let t = 0; let sleeps = 0;
  try {
    await runWaiter(w.ctx, {
      watchLockfile: false, gapMs: 150, pollMs: 1, probeEveryMs: 1, watch: true, reason: 'watch', notify: () => {},
      clock: () => (t += 100),
      sleep: async () => { tick(sleeps); if (++sleeps >= steps) { try { unlinkSync(join(w.acc, 'waiter.claim')); } catch { /* gone */ } } },
      rcRestore: rc, rcOpts: { projects: w.projects, rcLog: null, ...rcOpts }, liveEveryMs, log: (l) => logs.push(l), liveRelinkFn, ...extra,
    });
  } finally { delete process.env.SESSION_SYNC_TEST_APP_STATE; resetMutations(); }
  return logs;
}

const recorder = () => { const calls = []; const fn = async (ctx, o) => { calls.push({ all: o.all, switchSweep: o.switchSweep }); return { sessions: [], bounced: [] }; }; return { calls, fn }; };
const sweeps = (calls) => calls.filter((c) => c.all === true && c.switchSweep === true).length;
const WIDE = { sweepRecentMs: 30 * DAY };   // the fixture switch is 2 days old

/* ------------------------------------------------------------------ the sweep record */

test('R1 the sweep record is its own file: round trip, unreadable or shapeless files read as none, sweepRanFor needs the same sign-in and a finished first pass', () => {
  const w = world();
  assert.equal(readSweepDone(w.ctx), null);
  assert.ok(writeSweepDone(w.ctx, { acct: ME.toUpperCase(), at: SWITCH, startedAt: 5, firstDoneAt: null, secondDoneAt: null }));
  assert.equal(sweepDoneFile(w.ctx), join(w.acc, 'rc-sweep-done.json'));
  const d = readSweepDone(w.ctx);
  assert.equal(d.acct, ME);
  assert.equal(sweepRanFor(d, ME, SWITCH), false, 'started is not finished');
  writeSweepDone(w.ctx, { ...d, firstDoneAt: 9 });
  const d2 = readSweepDone(w.ctx);
  assert.equal(sweepRanFor(d2, ME, SWITCH), true);
  assert.equal(sweepRanFor(d2, ME, SWITCH + 1), false, 'a later switch is a new sign-in');
  assert.equal(sweepRanFor(d2, OLD, SWITCH), false);
  writeFileSync(sweepDoneFile(w.ctx), '{not json');
  assert.equal(readSweepDone(w.ctx), null);
});

/* ------------------------------------------------------------------ the waiter */

test('R2 another process recorded the switch first (state and history already show it): the waiter still sweeps, once, and writes the record', async () => {
  const w = world();
  const rec = recorder();
  const logs = await watch(w, { liveRelinkFn: rec.fn, extra: WIDE });
  assert.equal(sweeps(rec.calls), 1);
  assert.ok(logs.some((l) => /switch sweep \(first\)/.test(l)));
  assert.equal(logs.some((l) => /signed-in account changed/.test(l)), false, 'the waiter never saw the edge itself');
  const d = readSweepDone(w.ctx);
  assert.equal(d.acct, ME);
  assert.equal(d.at, SWITCH);
  assert.ok(d.firstDoneAt !== null && d.secondDoneAt === null);
});

test('R3 a restarted waiter does not sweep a switch that was already swept', async () => {
  const w = world();
  const first = recorder();
  await watch(w, { liveRelinkFn: first.fn, extra: WIDE });
  assert.equal(sweeps(first.calls), 1);
  const again = recorder();
  await watch(w, { liveRelinkFn: again.fn, extra: WIDE, keepState: true });
  assert.equal(sweeps(again.calls), 0, 'the record on disk says this sign-in was swept');
});

test('R4 a sweep that never finished (the waiter was replaced mid-sweep) is run again by the next waiter', async () => {
  const w = world();
  writeSweepDone(w.ctx, { acct: ME, at: SWITCH, startedAt: NOW - 1000, firstDoneAt: null, secondDoneAt: null });
  const rec = recorder();
  await watch(w, { liveRelinkFn: rec.fn, extra: WIDE });
  assert.equal(sweeps(rec.calls), 1);
  assert.ok(readSweepDone(w.ctx).firstDoneAt !== null);
});

test('R5 the second pass runs SWEEP_SECOND_MS after the first, once, and a new switch is swept again', async () => {
  const w = world();
  const rec = recorder();
  await watch(w, { liveRelinkFn: rec.fn, extra: WIDE, steps: 30, tick: (i) => { if (i === 8) w.ctx.setNow(NOW + SWEEP_SECOND_MS + 1000); } });
  assert.equal(sweeps(rec.calls), 2, 'first pass and second pass, no third');
  const d = readSweepDone(w.ctx);
  assert.ok(d.firstDoneAt !== null && d.secondDoneAt !== null && d.secondDoneAt >= d.firstDoneAt + SWEEP_SECOND_MS);
  // a later switch (another account and back): its own first pass
  const hist = JSON.parse(readFileSync(switchHistoryFile(w.ctx), 'utf8'));
  const later = NOW + 10 * 60_000;
  hist.push({ at: iso(later - 5 * 60_000), acct: OLD }, { at: iso(later - 60_000), acct: ME });
  writeFileSync(switchHistoryFile(w.ctx), JSON.stringify(hist));
  w.ctx.setNow(later);
  const rec2 = recorder();
  await watch(w, { liveRelinkFn: rec2.fn, extra: WIDE, keepState: true, steps: 12 });
  assert.equal(sweeps(rec2.calls), 1);
  assert.equal(readSweepDone(w.ctx).at, later - 60_000);
});

test('R6 a switch older than the sweep window is left to the quit-time relink; the periodic pass is no switch sweep', async () => {
  const w = world();
  const rec = recorder();
  await watch(w, { liveRelinkFn: rec.fn, liveEveryMs: 1000 });   // default window 24 h; the fixture switch is 2 days old
  assert.equal(sweeps(rec.calls), 0);
  assert.ok(rec.calls.length > 0 && rec.calls.every((c) => c.all === false), 'the periodic pass ran');
  assert.equal(existsSyncRecord(w), false);
});
const existsSyncRecord = (w) => existsSync(sweepDoneFile(w.ctx));

test('R7 a failing sweep is not hot-looped: it is retried after a wait, not at every look', async () => {
  const w = world();
  let n = 0;
  const logs = await watch(w, { liveRelinkFn: async () => { n++; throw new Error('boom'); }, extra: WIDE, steps: 30 });
  // liveStep swallows the error and returns null (a pass that did nothing counts as a finished sweep here): one sweep, no loop
  assert.ok(n <= 2, `liveRelinkFn called ${n} times`);
  assert.ok(logs.filter((l) => /switch sweep \(/.test(l)).length <= 2);
});

test('R8 the switch sweep clears a link older than rcRestore.days (the periodic pass never reaches it) and keeps a live session untouched', async () => {
  const w = world();
  const old = session(w, 1, { link: 'cse_old1', at: '2026-11-01T12:00:00.000Z', ageMs: 12 * DAY });   // foreign link, session idle for 12 days (days = 3)
  const near = session(w, 2, { link: 'cse_old2', at: '2026-11-10T12:00:00.000Z', ageMs: 1 * DAY });
  const liveTp = session(w, 3, { link: 'cse_old3', at: '2026-11-10T12:00:00.000Z', ageMs: 1 * DAY });
  const liveBefore = readFileSync(liveTp, 'utf8');
  const rcOpts = { liveCliIds: () => new Set([cli(3)]) };
  // the periodic pass only (no sweep window): the recent session is cleared, the 12-day-old one is not
  await watch(w, { liveEveryMs: 1000, extra: { sweepRecentMs: 0 }, rcOpts, steps: 14 });
  assert.equal(lastBridgeEntry(near).bridgeSessionId, '');
  assert.equal(lastBridgeEntry(old).bridgeSessionId, 'cse_old1');
  // the switch sweep
  await watch(w, { extra: WIDE, rcOpts, steps: 14 });
  assert.equal(lastBridgeEntry(old).bridgeSessionId, '', 'older than rcRestore.days: cleared by the switch sweep');
  assert.equal(readFileSync(liveTp, 'utf8'), liveBefore, 'a session with a live CLI is never written');
});

test('R14 steady state: a lagging switch history re-reads the app log only when the log changed, never on a poll with no change', async () => {
  const w = world();
  // the history lags: it ends with OLD, the app is signed in as ME, and the app's own log says when that began (the log's local clock)
  writeFileSync(switchHistoryFile(w.ctx), JSON.stringify([{ at: iso(SWITCH - 30 * DAY), acct: OLD }]));
  const pad = (n) => String(n).padStart(2, '0');
  const d = new Date(SWITCH);
  const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  const rcLog = join(w.root, 'remote-control.log');
  const line = `${stamp} [info] start identity=${uuid('9', 1)}:${ME}\n`;
  writeFileSync(rcLog, line);
  const before = logSeedReads();
  const rec = recorder();
  await watch(w, { liveRelinkFn: rec.fn, extra: WIDE, rcOpts: { rcLog }, steps: 20 });
  assert.equal(sweeps(rec.calls), 1, 'the switch seen only through the log is still swept');
  assert.equal(logSeedReads() - before, 1, 'twenty polls, one read of the log');
  // the log grows (the app wrote a line): the next look reads it again, once
  appendFileSync(rcLog, `${stamp} [info] other line\n`);
  const mid = logSeedReads();
  await watch(w, { liveRelinkFn: recorder().fn, extra: WIDE, rcOpts: { rcLog }, steps: 10, keepState: true });
  assert.equal(logSeedReads() - mid, 1);
});

/* ------------------------------------------------------------------ kept turn-end requests (0.5.20) */

/** A stale-link session with its CLI conversation id set, idle or mid-turn. */
function repairable(w, n, { running = false } = {}) {
  const tp = session(w, n, { link: `cse_dead${n}`, nhb: true, at: '2026-11-17T06:10:00.000Z' });   // a gone-bounce link: noHistoryBackfill
  putRecord(w.folder.path, n, { title: `Session ${n}`, cliSessionId: cli(n), cwd: `C:\\synthetic\\project-${n}`, isRunning: running, lastActivityAt: iso(NOW - 3600_000), remoteControlUserEnabled: true, bridgeSessionIds: [`session_${n}`] });
  return tp;
}
const fakeProcs = (list) => { const st = { list, stopped: [] }; return { st, listProcs: async () => st.list.map((p) => ({ ...p })), stopPids: (pids) => { st.stopped.push(...pids); st.list = st.list.filter((p) => !pids.includes(p.pid)); return pids; } }; };

test('R15 the waiter serves a kept request of an idle session itself (no next turn needed) and leaves a mid-turn session to its own Stop hook', async () => {
  const w = world();
  const idle = repairable(w, 1);
  const busy = repairable(w, 2, { running: true });
  writeTurnEndRequest(w.ctx, { cliSessionId: cli(1), session: sid(1), now: NOW - 1000 });
  writeTurnEndRequest(w.ctx, { cliSessionId: cli(2), session: sid(2), now: NOW - 500 });
  const p = fakeProcs([{ pid: 111, ids: [cli(1)], resume: [cli(1)] }, { pid: 222, ids: [cli(2)], resume: [cli(2)] }]);
  const busyBefore = readFileSync(busy, 'utf8');
  const logs = await watch(w, { liveRelinkFn: recorder().fn, extra: { ...WIDE, turnEndOpts: { listProcs: p.listProcs, stopPids: p.stopPids, sleep: async () => {} } }, steps: 20 });
  await new Promise((r) => setTimeout(r, 200));   // the serve runs in the background (a waiter that stops does not wait for it)
  assert.equal(lastBridgeEntry(idle).bridgeSessionId, '', `the idle session was cleared without waiting for a turn\n${logs.join('\n')}`);
  assert.equal(existsSync(turnEndFile(w.ctx, cli(1))), false, 'its request is gone');
  assert.deepEqual(p.st.stopped, [111], 'only the idle session\'s CLI was stopped');
  assert.equal(readFileSync(busy, 'utf8'), busyBefore, 'the mid-turn session is untouched');
  assert.equal(existsSync(turnEndFile(w.ctx, cli(2))), true, 'and its request waits for its own turn end');
  assert.equal(JSON.parse(readFileSync(turnEndFile(w.ctx, cli(2)), 'utf8')).waiterTries ?? 0, 0, 'a mid-turn look is not a try');
  assert.equal(logs.filter((l) => /kept turn-end request for/.test(l)).length >= 2, true);
});

test('R17 the waiter does not serve a request whose transcript was written a moment ago (a turn may have just started): not a try, no stop, no write', async () => {
  const w = world();
  const tp = repairable(w, 1);
  setMtime(tp, NOW - 10_000);   // the record says idle, the transcript says otherwise
  writeTurnEndRequest(w.ctx, { cliSessionId: cli(1), session: sid(1), now: NOW - 1000 });
  const p = fakeProcs([{ pid: 111, ids: [cli(1)], resume: [cli(1)] }]);
  const before = readFileSync(tp, 'utf8');
  const logs = await watch(w, { liveRelinkFn: recorder().fn, extra: { ...WIDE, turnEndOpts: { listProcs: p.listProcs, stopPids: p.stopPids, sleep: async () => {} } }, steps: 6 });
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(readFileSync(tp, 'utf8'), before, `nothing written\n${logs.join('\n')}`);
  assert.deepEqual(p.st.stopped, [], 'no CLI was stopped');
  const req = JSON.parse(readFileSync(turnEndFile(w.ctx, cli(1)), 'utf8'));
  assert.equal(req.waiterTries ?? 0, 0, 'a quiet-window refusal is not a try');
  setMtime(tp, NOW - 3600_000);   // quiet now: the same request is served by the next look
  const { serveTurnEndRequest } = await import('../lib/accounts/rcrepair.mjs');
  const r = await serveTurnEndRequest(w.ctx, cli(1), { projects: w.projects, rcLog: null, platform: 'win32', listProcs: p.listProcs, stopPids: p.stopPids, sleep: async () => {} });
  assert.equal(r.result.status, 'cleared');
  assert.equal(lastBridgeEntry(tp).bridgeSessionId, '');
});

test('R18 a switch sweep that could not take the lock (or read the process list) is not recorded as finished: the report does not say it ran, and it is retried after a wait', async () => {
  const w = world();
  let n = 0;
  const logs = await watch(w, { liveRelinkFn: async () => { n++; return { ran: false, reason: 'locked', sessions: [], bounced: [] }; },
    extra: { ...WIDE, sweepRetryMs: 1, sweepWindowMs: 5, sweepSleep: async () => {} }, steps: 30 });
  const d = readSweepDone(w.ctx);
  assert.equal(d?.firstDoneAt ?? null, null, 'no finished first pass on record');
  assert.equal(sweepRanFor(d, ME, SWITCH), false);
  assert.ok(n >= 1);
  assert.equal(logs.filter((l) => /switch sweep \(first\) for/.test(l)).length, 1, 'one sweep within the wait (no hot loop)');
  assert.ok(logs.some((l) => /could not read or lock/.test(l)));
});

test('R16 dueTurnEndRequests: an in-flight helper, an exhausted request and an expired request are not due; the expired one is dropped', () => {
  const w = world();
  writeTurnEndRequest(w.ctx, { cliSessionId: cli(1), session: null, now: NOW - 1000 });
  writeTurnEndRequest(w.ctx, { cliSessionId: cli(2), session: null, now: NOW - 1000 });
  writeTurnEndRequest(w.ctx, { cliSessionId: cli(3), session: null, now: NOW - 1000 });
  writeTurnEndRequest(w.ctx, { cliSessionId: cli(4), session: null, now: NOW - 7 * 3600_000 });
  const edit = (n, patch) => { const f = turnEndFile(w.ctx, cli(n)); writeFileSync(f, JSON.stringify({ ...JSON.parse(readFileSync(f, 'utf8')), ...patch })); };
  edit(2, { launchedAt: NOW - 10_000 });
  edit(3, { waiterTries: TURN_END_WAITER_MAX_TRIES });
  assert.deepEqual(dueTurnEndRequests(w.ctx), [cli(1)]);
  assert.equal(existsSync(turnEndFile(w.ctx, cli(4))), false, 'the expired one is dropped');
  assert.deepEqual(dueTurnEndRequests(world().ctx), [], 'no folder, nothing due');
});

/* ------------------------------------------------------------------ the report */

/** A world with: a random-named live session (queued), one not queued, two stale links (one older than the window), a healthy session. */
function reportWorld() {
  const w = world();
  const a = session(w, 1, { link: 'cse_nhb1', nhb: true });
  appendFileSync(a, CLEAR(cli(1)) + '\n');
  setMtime(a, NOW - 3600_000);
  const b = session(w, 2, { link: 'cse_nhb2', nhb: true });
  appendFileSync(b, CLEAR(cli(2)) + '\n');
  setMtime(b, NOW - 3600_000);
  session(w, 3, { link: 'cse_f3', at: '2026-11-10T12:00:00.000Z', ageMs: 2 * DAY });
  session(w, 4, { link: 'cse_f4', at: '2026-11-01T12:00:00.000Z', ageMs: 20 * DAY });
  writeTurnEndRequest(w.ctx, { cliSessionId: cli(1), session: sid(1), now: NOW });
  return { ...w, opts: { projects: w.projects, rcLog: null, liveCliIds: () => new Set([cli(1), cli(2)]) } };
}

test('R9 rcNameStatus counts the random-named sessions (and whether their repair is queued), the stale links left and the sweep state, from fixtures, and writes nothing', async () => {
  const w = reportWorld();
  const before = treeHashes(w.root);
  const rc = await rcNameStatus(w.ctx, { ...w.opts, now: SWITCH + 10 * 60_000 });
  assert.equal(rc.checked, true);
  assert.equal(rc.randomNamedCount, 2);
  assert.equal(rc.queuedCount, 1);
  assert.deepEqual(rc.randomNamed.map((b) => [b.cliSessionId, b.queued]), [[cli(1).slice(0, 8), true], [cli(2).slice(0, 8), false]]);
  assert.equal(rc.staleLeft, 2, 'the two foreign links, whatever their age');
  assert.equal(rc.spawnPending, 0);
  assert.equal(rc.sweep.ran, false);
  assert.equal(rc.attention, true, 'the switch was 10 minutes ago and no sweep has run');
  assert.deepEqual(treeHashes(w.root), before, 'read only: no transcript, record, ledger or queue file changed');
  const text = formatRcNames(rc).join('\n');
  assert.match(text, /2 session\(s\) with a random name now \(repair queued for 1/);
  assert.match(text, /2 stale link\(s\) left/);
  assert.match(text, /needs attention/);
});

test('R10 attention: not before 5 minutes, not once the sweep finished, not when the sweep is not expected or Claude is stopped, not for a switch older than the window', async () => {
  const w = reportWorld();
  const ask = (o) => rcNameStatus(w.ctx, { ...w.opts, ...o });
  assert.equal((await ask({ now: SWITCH + SWEEP_ATTENTION_MS - 1000 })).attention, false);
  assert.equal((await ask({ now: SWITCH + SWEEP_ATTENTION_MS })).attention, true);
  assert.equal((await ask({ now: SWITCH + 10 * 60_000, appRunning: false })).attention, false);
  assert.equal((await ask({ now: SWITCH + 10 * 60_000, sweepExpected: false })).attention, false);
  assert.equal((await ask({ now: SWITCH + 2 * DAY })).attention, false);
  writeSweepDone(w.ctx, { acct: ME, at: SWITCH, startedAt: SWITCH + 5000, firstDoneAt: null, secondDoneAt: null });
  const started = await ask({ now: SWITCH + 10 * 60_000 });
  assert.equal(started.attention, true);
  assert.match(started.attentionWhy, /started but has not finished/);
  writeSweepDone(w.ctx, { acct: ME, at: SWITCH, startedAt: SWITCH + 5000, firstDoneAt: SWITCH + 60_000, secondDoneAt: null });
  const done = await ask({ now: SWITCH + 10 * 60_000 });
  assert.equal(done.attention, false);
  assert.equal(done.sweep.ran, true);
  assert.match(formatRcNames(done).join('\n'), /switch sweep ran .*second pass pending/);
  writeSweepDone(w.ctx, { acct: ME, at: SWITCH - 1, startedAt: 1, firstDoneAt: 2, secondDoneAt: 3 });   // the record of an earlier sign-in does not count
  assert.equal((await ask({ now: SWITCH + 10 * 60_000 })).attention, true);
});

test('R11 an unreadable process list is reported as unknown, not as no stale links', async () => {
  const w = reportWorld();
  const rc = await rcNameStatus(w.ctx, { ...w.opts, liveCliIds: () => null, now: SWITCH + 10 * 60_000 });
  assert.equal(rc.liveUnknown, true);
  assert.ok(rc.staleLeft >= 2);
  assert.match(formatRcNames(rc).join('\n'), /process list unknown/);
});

test('R12 accounts ready --json (runReady) carries the Remote Control counts and the attention flag, and the attention is a NO-GO reason; the text lines show it', async () => {
  const w = reportWorld();
  w.ctx.setNow(SWITCH + 10 * 60_000);
  const home = join(w.root, 'home');
  mkdirSync(home, { recursive: true });
  const deps = { app: () => ({ running: true, signedIn: ME, startedAtMs: 0 }), sleep: async () => {}, waitMs: 0 };
  const r = await runReady(w.ctx, { to: OLD, home, self: { path: join(w.root, 'self'), version: '0.5.20' }, rc: w.opts, deps });
  const j = JSON.parse(JSON.stringify(r));
  assert.equal(j.rc.randomNamedCount, 2);
  assert.equal(j.rc.queuedCount, 1);
  assert.equal(j.rc.staleLeft, 2);
  assert.equal(j.rc.attention, true);
  assert.ok(j.reasons.some((x) => x.code === 'rc-sweep-missing'));
  assert.equal(j.verdict, 'NO-GO');
  assert.ok(formatReady(r).some((l) => /^Remote Control names: 2 session\(s\) with a random name now/.test(l)));
  // once the sweep ran the flag clears (the verdict has other reasons here: no waiter)
  writeSweepDone(w.ctx, { acct: ME, at: SWITCH, startedAt: SWITCH + 5000, firstDoneAt: SWITCH + 60_000, secondDoneAt: null });
  const r2 = await runReady(w.ctx, { to: OLD, home, self: { path: join(w.root, 'self'), version: '0.5.20' }, rc: w.opts, deps });
  assert.equal(r2.rc.attention, false);
  assert.equal(r2.reasons.some((x) => x.code === 'rc-sweep-missing'), false);
  // a failing report never fails ready
  const r3 = await runReady(w.ctx, { to: OLD, home, self: { path: join(w.root, 'self'), version: '0.5.20' }, deps: { ...deps, rcNames: async () => { throw new Error('boom'); } } });
  assert.equal(r3.rc.checked, false);
});

test('R13 accounts status prints the Remote Control names line when the status carries it, and stays silent otherwise', async () => {
  const w = reportWorld();
  const rc = await rcNameStatus(w.ctx, { ...w.opts, now: SWITCH + 10 * 60_000 });
  const base = { accounts: [{ id: 'a', signedIn: true }, { id: 'b' }], folders: [], pairs: [], pending: 0, linked: false, group: [], health: null, app: { running: true, signedIn: 'a' }, owed: false,
    waiter: { alive: false, reasons: [] }, rcSpawn: null, conflicts: [], held: [], lists: { views: [] }, unknownKeys: [], remote: null, goLive: null, lastPass: null, rollbackActive: false };
  assert.ok(formatStatus({ ...base, rcNames: rc }).some((l) => /^Remote Control names: 2 session\(s\) with a random name now/.test(l)));
  assert.equal(formatStatus(base).some((l) => /Remote Control names/.test(l)), false);
});
