/**
 * Remote Control wake (0.5.4): the UserPromptSubmit hook. One session per app restart gets the instruction; scheduled and other
 * unattended sessions never use the claim; nothing happens off Windows or when the setting is off; the command itself prints nothing
 * for every prompt that is not the one. Synthetic stores only.
 */
import './sandbox-env.mjs';   // must stay the first import: a run without --import must still never touch ~/.claude/session-sync (guard: sandbox.test.mjs)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, readdirSync, existsSync, unlinkSync, mkdirSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { makeRoot, addFolder, putRecord, uuid, recordId, setMtime } from './fixtures/store.mjs';
import {
  decideWake, wakeWithRelink, wakeInstruction, WAKE_MESSAGE, WAKE_GROUP, interactiveSession, recordForCliSession, wakeClaimFile, WAKE_BASELINE_MS, RC_DEFAULTS,
  RELINK_OWED_TEXT, relinkOwedFile, restorePassRanBefore, checkRelinkOwed, rcQuitStep,
} from '../lib/accounts/rcrestore.mjs';
import { lockStartedAtMs } from '../lib/accounts/appstate.mjs';
import { readOwed, writeOwed, GB } from '../lib/accounts/rcowed.mjs';
import { acquireLock } from '../lib/lock.mjs';
import { accPath } from '../lib/accounts/state.mjs';
import { writeIdentityDone } from '../lib/accounts/transcript-identity.mjs';
import { freemem } from 'node:os';

const ME = uuid('a', 1);
const ORG = uuid('f', 1);

function world({ lock = true } = {}) {
  const r = makeRoot('wake');
  writeFileSync(join(r.userData, 'config.json'), JSON.stringify({ lastKnownAccountUuid: ME }));
  const folder = addFolder(r.store, ME, ORG);
  r.ctx.platform = 'win32';
  if (lock) writeFileSync(join(r.userData, 'lockfile'), '');
  return { ...r, folder, now: Date.now() };
}
const sid = (n) => uuid('d', n);
// 0.13.0: a chat is owed (named in the instruction) when it is eligible: Remote Control was on for it. The seams keep the tests off the process list and the machine's memory.
const put = (w, n, over = {}) => putRecord(w.folder.path, n, { lastActivityAt: new Date(w.now - 60_000).toISOString(), remoteControlUserEnabled: true, ...over });
const decide = (w, n, extra = {}) => decideWake(w.ctx, { settings: RC_DEFAULTS, sessionId: sid(n), now: w.now, projects: join(w.root, 'projects'), liveCliIds: () => new Set(), freeMem: 16 * GB, rcLog: null, rcIdentity: { enabled: false }, ...extra });
const lid = (n) => recordId(n);   // the local session id the instruction names
const claims = (w) => readdirSync(w.acc).filter((x) => x.startsWith('rc-wake-')).sort();
const MIN = 60_000;
const startOf = (w) => lockStartedAtMs(w.ctx);
/** The saved switch history: [[atMs, acct], ...] oldest first. */
function history(w, list) {
  mkdirSync(w.acc, { recursive: true });
  writeFileSync(join(w.acc, 'switch-history.json'), JSON.stringify(list.map(([at, acct]) => ({ at: new Date(at).toISOString(), acct }))));
}
const OTHER = uuid('b', 2);
const idsOf = (text) => text.split('\n').filter((l) => /^local_[0-9a-f-]{36}$/.test(l));
/** A transcript for session n whose last bridge-session entry is `bridge` (noHistoryBackfill:true is a link that needs a relink). */
function transcript(w, n, bridge = { noHistoryBackfill: true }) {
  const dir = join(w.root, 'projects', 'proj');
  mkdirSync(dir, { recursive: true });
  const f = join(dir, `${sid(n)}.jsonl`);
  // 0.5.10: a noHistoryBackfill link is a gone-bounce only when a different non-empty link came before it
  const before = bridge.noHistoryBackfill ? `${JSON.stringify({ type: 'bridge-session', sessionId: sid(n), bridgeSessionId: 'cse_prev', lastSequenceNum: 3 })}\n` : '';
  writeFileSync(f, `${JSON.stringify({ type: 'user', text: 'hi' })}\n${before}${JSON.stringify({ type: 'bridge-session', sessionId: sid(n), bridgeSessionId: 'cse_old', lastSequenceNum: 3, ...bridge })}\n`);
  return f;
}

test('K1 the first qualifying prompt after a restart gets the instruction naming the other chats; every later one, in any session, does not (exactly one)', async () => {
  const w = world();
  for (let n = 1; n <= 4; n++) put(w, n);
  const first = await decide(w, 1);
  assert.equal(first.act, true);
  assert.equal(first.kind, 'start');
  assert.doesNotMatch(first.text, /list_sessions/);
  assert.ok(first.text.includes(WAKE_MESSAGE));
  assert.deepEqual(idsOf(first.text).sort(), [lid(2), lid(3), lid(4)], 'the exact ids, one per line, never the chat the prompt came from');
  for (const n of [1, 2, 3, 4]) { const d = await decide(w, n); assert.deepEqual([d.act, d.reason], [false, 'claimed']); }
});

test('K2 exactly one of several sessions that prompt at the same moment acts (the lock and the exclusive claim)', async () => {
  const w = world();
  for (let n = 1; n <= 8; n++) put(w, n);
  const results = await Promise.all([1, 2, 3, 4, 5, 6, 7, 8].map(async (n) => decide(w, n)));
  assert.equal(results.filter((r) => r.act).length, 1);
  assert.deepEqual(claims(w), [`rc-wake-${startOf(w)}`]);
});

test('K3 a scheduled task, an archived or a cloud session never uses the claim; the next interactive one does', async () => {
  const w = world();
  put(w, 1, { scheduledTaskId: 'nightly' });
  put(w, 2, { isArchived: true });
  put(w, 3, { movedToCloud: true });
  put(w, 4, {});
  put(w, 5, {});
  for (const n of [1, 2, 3]) { const d = await decide(w, n); assert.deepEqual([d.act, d.reason], [false, 'not-interactive']); }
  assert.equal(claims(w).length, 0, 'no claim was taken');
  assert.equal((await decide(w, 4)).act, true);
});

test('K4 a session the app has no record of (a CLI run outside the app, a subagent) never claims', async () => {
  const w = world();
  put(w, 1, {}); put(w, 2, {});
  const d9 = await decide(w, 9);
  assert.deepEqual([d9.act, d9.reason], [false, 'no-record']);
  assert.equal((await decideWake(w.ctx, { settings: RC_DEFAULTS, sessionId: 'not-a-uuid', now: w.now })).act, false);
  assert.equal((await decide(w, 1)).act, true);
});

test('K5 a record of another account is not a match', async () => {
  const w = world();
  const other = addFolder(w.store, uuid('b', 2), ORG);
  putRecord(other.path, 5, { lastActivityAt: new Date(w.now).toISOString() });
  assert.equal((await decide(w, 5)).reason, 'no-record');
});

test('K6 the claim is keyed to the app run (the creation time of the lock marker): the run that claimed is done, another run is a new restart', async () => {
  // (Windows keeps the creation time of a file that is deleted and created again within about 15 seconds, so a relaunch that fast
  // reads as the same run: no second wake. That is the same latch the stop watch of 0.5.3 uses.)
  const w = world();
  put(w, 1, {}); put(w, 2, {});
  const run = lockStartedAtMs(w.ctx);
  assert.ok(run > 0);
  writeFileSync(wakeClaimFile(w.ctx, run - 60_000), '');          // an earlier run's claim
  assert.equal((await decide(w, 1)).act, true, 'the earlier run does not block this one');
  assert.equal((await decide(w, 1)).act, false, 'this run has claimed');
  assert.equal(existsSync(wakeClaimFile(w.ctx, run)), true);
});

test('K7 no app running, no latch, wrong platform and the settings that turn it off: no claim, no text', async () => {
  const closed = world({ lock: false });
  put(closed, 1, {});
  assert.equal((await decide(closed, 1)).reason, 'app-not-running');
  const w = world();
  put(w, 1, {}); put(w, 2, {});
  assert.equal((await decide(w, 1, { platform: 'darwin' })).reason, 'platform');
  assert.equal((await decide(w, 1, { platform: 'linux' })).reason, 'platform');
  assert.equal((await decide(w, 1, { settings: { enabled: false, days: 3, wake: true } })).reason, 'disabled');
  assert.equal((await decide(w, 1, { settings: { enabled: true, days: 3, wake: false } })).reason, 'disabled');
  assert.equal(claims(w).length, 0);
  assert.equal((await decide(w, 1)).act, true);
});

test('K8 the very first claim on a machine, from an app run that is old, is a baseline: no instruction, and the claim is taken', async () => {
  const w = world();
  put(w, 1, {}); put(w, 2, {});
  const old = await decide(w, 1, { now: w.now + WAKE_BASELINE_MS + 60_000 });
  assert.deepEqual([old.act, old.reason], [false, 'baseline']);
  assert.equal((await decide(w, 1)).reason, 'claimed');
  // a later restart on the same machine is not a baseline
  const w2 = world();
  put(w2, 1, {}); put(w2, 2, {});
  writeFileSync(wakeClaimFile(w2.ctx, 12345), '');
  assert.equal((await decide(w2, 1, { now: w2.now + WAKE_BASELINE_MS + 60_000 })).act, true);
});

test('K9 old claim markers are pruned, the last few kept', async () => {
  const w = world();
  put(w, 1, {}); put(w, 2, {});
  mkdirSync(w.acc, { recursive: true });
  for (let i = 1; i <= 8; i++) writeFileSync(wakeClaimFile(w.ctx, i), '');
  writeFileSync(join(w.acc, 'rc-wake-3-s99'), 'a1b2c3d4'); writeFileSync(join(w.acc, 'rc-wake-3-n2'), '');   // 0.13.0: the -s and -n claims of an earlier run go with it
  assert.equal((await decide(w, 1)).act, true);
  assert.ok(readdirSync(w.acc).filter((x) => /^rc-wake-\d+$/.test(x)).length <= 5);
  assert.equal(existsSync(wakeClaimFile(w.ctx, lockStartedAtMs(w.ctx))), true, 'the claim just taken is kept');
  assert.equal(readdirSync(w.acc).some((x) => /^rc-wake-3-[sn]/.test(x)), false);
});

/* ------------------------------------------------------------------ a relink left owed by a quit with Windows */

const noDashes = (t) => !new RegExp(`${String.fromCharCode(0x2014)}|${String.fromCharCode(0x2013)}`).test(t);

test('O1 a session that still needs a relink and no restore pass ran for the last stop: the claiming prompt is told, once, and the owed state is recorded', async () => {
  const w = world();
  put(w, 1, {}); put(w, 2, {}); put(w, 3, {});
  transcript(w, 1);                                   // random-name link: rcPlan would relink it
  transcript(w, 2, { bridgeSessionId: '' });          // already cleared: not counted
  const first = await decide(w, 1);
  assert.equal(first.act, true);
  assert.equal(first.relinkOwed, 1);
  assert.ok(first.text.includes(RELINK_OWED_TEXT), 'the instruction carries the sentence');
  assert.match(first.text, /quit Claude once from the tray icon \(not a Windows restart\)/);
  assert.ok(first.text.includes(WAKE_MESSAGE), 'the wake itself is unchanged');
  assert.ok(noDashes(first.text));
  const rec = JSON.parse(readFileSync(relinkOwedFile(w.ctx), 'utf8'));
  assert.deepEqual([rec.count, rec.acct, rec.notified, rec.startedAt], [1, ME, true, lockStartedAtMs(w.ctx)]);
  // every later prompt of this app run: nothing, and the check does not run again (the claim is the fast path)
  for (const n of [1, 2]) { const d = await decide(w, n); assert.deepEqual([d.act, d.reason, d.text], [false, 'claimed', undefined]); }
});

test('O1b with no chat owed the relink sentence still goes out alone (one line, no sends)', async () => {
  const w = world();
  put(w, 1, {});
  transcript(w, 1);
  const d = await decide(w, 1);
  assert.equal(d.act, true);
  assert.deepEqual(d.ids, []);
  assert.ok(d.text.includes(RELINK_OWED_TEXT));
  assert.equal(d.text.includes(WAKE_MESSAGE), false, 'nothing to send');
});

test('O2 nothing owed (no relink needed): the instruction is the plain wake, no sentence, no record', async () => {
  const w = world();
  put(w, 1, {}); put(w, 2, {});
  transcript(w, 1, { noHistoryBackfill: false, ownerAccountUuid: ME, ownerOrganizationUuid: ORG });   // a titled link of this account (0.13.0: owner and org both the loaded account's, or the next link would start hidden)
  const d = await decide(w, 1);
  assert.equal(d.act, true);
  assert.equal(d.relinkOwed, undefined);
  assert.equal(d.text.includes(RELINK_OWED_TEXT), false);
  assert.equal(d.text, wakeInstruction({ ids: [lid(2)], kind: 'start' }));
  assert.equal(existsSync(relinkOwedFile(w.ctx)), false);
});

test('O3 a restore pass ran for the last stop (rc-restore.json stamped just before the launch): not owed, even if a link is left', async () => {
  const w = world();
  put(w, 1, {}); put(w, 2, {});
  transcript(w, 1);
  mkdirSync(w.acc, { recursive: true });
  const run = lockStartedAtMs(w.ctx);
  writeFileSync(join(w.acc, 'rc-restore.json'), JSON.stringify({ v: 1, at: new Date(run - 5 * 60_000).toISOString(), acct: ME, relinked: 1, status: 'partial' }));
  assert.equal(restorePassRanBefore(w.ctx, run), true);
  const d = await decide(w, 1);
  assert.equal(d.act, true);
  assert.equal(d.text.includes(RELINK_OWED_TEXT), false);
  assert.equal(existsSync(relinkOwedFile(w.ctx)), false);
  // a pass from an earlier stop (older than the life of a marker) does not count
  assert.equal(restorePassRanBefore(w.ctx, run + 3 * 3600_000), false);
  assert.equal(restorePassRanBefore(w.ctx, run + 30_000), true);
  assert.equal(restorePassRanBefore(w.ctx, run - 3 * 3600_000), false, 'a stamp from after the launch of that run is not one for its stop');
});

test('O4 a stale pass stamp (an earlier stop) does not hide an owed relink', async () => {
  const w = world();
  put(w, 1, {});
  transcript(w, 1);
  mkdirSync(w.acc, { recursive: true });
  writeFileSync(join(w.acc, 'rc-restore.json'), JSON.stringify({ v: 1, at: new Date(lockStartedAtMs(w.ctx) - 2 * 86400_000).toISOString(), status: 'ok' }));
  assert.equal((await decide(w, 1)).relinkOwed, 1);
});

test('O5 each app run is one owed state: a later restart with the relink still owed is told again; once settled the record is dropped', async () => {
  const w = world();
  put(w, 1, {}); put(w, 3, {});
  const tp = transcript(w, 1);
  const run = lockStartedAtMs(w.ctx);
  writeFileSync(wakeClaimFile(w.ctx, run - 60_000), '');   // an earlier run's claim: not a baseline
  assert.equal((await decide(w, 1)).relinkOwed, 1);
  assert.equal(existsSync(relinkOwedFile(w.ctx)), true);
  // the quit step settles it (0.13.0: every link row rewritten into a clear row in place, as the real step does) -> the record goes with the next check
  const clearRow = JSON.stringify({ type: 'bridge-session', sessionId: sid(1), bridgeSessionId: '', lastSequenceNum: 0 });
  writeFileSync(tp, readFileSync(tp, 'utf8').split('\n').map((l) => (l.includes('"type":"bridge-session"') ? clearRow : l)).join('\n'));
  unlinkSync(wakeClaimFile(w.ctx, run));
  const again = await decide(w, 1, { now: w.now + 11 * MIN });   // the chat sent to a moment ago is due again after 10 minutes
  assert.equal(again.act, true);
  assert.equal(again.relinkOwed, undefined);
  assert.equal(existsSync(relinkOwedFile(w.ctx)), false, 'nothing owed any more: the record is dropped');
});

test('O6 rcQuitStep drops the record when it settles the relink (and when nothing is to relink)', async () => {
  const w = world({ lock: false });
  put(w, 1, {});
  const tp = transcript(w, 1);
  mkdirSync(w.acc, { recursive: true });
  writeFileSync(relinkOwedFile(w.ctx), JSON.stringify({ v: 1, count: 1, notified: true }));
  const r = await rcQuitStep(w.ctx, { acct: ME, now: w.now, projects: join(w.root, 'projects'), stopped: () => true });
  assert.equal(r.ran, true);
  assert.equal(r.res.relinked, 1);
  assert.equal(existsSync(relinkOwedFile(w.ctx)), false, 'relinked: the record is gone');
  assert.match(readFileSync(tp, 'utf8').replace(/\{"type":"(?:custom-title|agent-name)"[^\n]*?\}\r?\n/g, ''), /"bridgeSessionId":"","lastSequenceNum":0\}\n$/);
  // a refused step (the app is running) keeps it
  writeFileSync(tp, `${JSON.stringify({ type: 'bridge-session', sessionId: sid(1), bridgeSessionId: 'cse_prev', lastSequenceNum: 3 })}\n${JSON.stringify({ type: 'bridge-session', sessionId: sid(1), bridgeSessionId: 'cse_x', noHistoryBackfill: true })}\n`);
  writeFileSync(relinkOwedFile(w.ctx), JSON.stringify({ v: 1, count: 1, notified: true }));
  const r2 = await rcQuitStep(w.ctx, { acct: ME, now: w.now, projects: join(w.root, 'projects'), stopped: () => false });
  assert.equal(r2.res.status, 'refused_app_running');
  assert.equal(existsSync(relinkOwedFile(w.ctx)), true, 'refused: still owed');
});

test('O7 the owed check never throws or fails the wake: an unreadable store and a missing transcripts folder give the plain wake', async () => {
  const w = world();
  put(w, 1, {}); put(w, 2, {});
  const d = await decide(w, 1, { projects: join(w.root, 'no-such-folder') });
  assert.equal(d.act, true);
  assert.equal(d.relinkOwed, undefined);
  assert.equal(checkRelinkOwed(w.ctx, { startedAt: undefined, acct: undefined }), null);
  assert.equal(checkRelinkOwed({}, {}), null);
});

test('O8 the baseline (a plugin installed into a long-running app) is not an owed state: no sentence, no record', async () => {
  const w = world();
  put(w, 1, {});
  transcript(w, 1);
  const d = await decide(w, 1, { now: w.now + WAKE_BASELINE_MS + 60_000 });
  assert.equal(d.reason, 'baseline');
  assert.equal(existsSync(relinkOwedFile(w.ctx)), false);
});

test('O9 the sentence is one plain sentence naming the tray icon and not a Windows restart, with no em dash', () => {
  assert.match(RELINK_OWED_TEXT, /tray icon/);
  assert.match(RELINK_OWED_TEXT, /not a Windows restart/);
  assert.equal(RELINK_OWED_TEXT.split(/[.!?]\s/).length, 1);
  assert.ok(noDashes(RELINK_OWED_TEXT));
  assert.match(wakeInstruction({ ids: [lid(2)], relinkOwed: true }), /beyond those three lines/);
  assert.match(wakeInstruction({ ids: [lid(2)], relinkOwed: false }), /beyond those two lines/);
  assert.match(wakeInstruction({ relinkOwed: true }), /beyond that line/);
  assert.equal(wakeInstruction({}), '');
});

test('K10 interactiveSession and recordForCliSession', () => {
  assert.equal(interactiveSession({}), true);
  assert.equal(interactiveSession({ scheduledTaskId: 'x' }), false);
  assert.equal(interactiveSession({ isArchived: true }), false);
  assert.equal(interactiveSession({ backend: { kind: 'ssh' } }), false);
  assert.equal(interactiveSession(null), false);
  const w = world();
  put(w, 1, {});
  assert.equal(recordForCliSession(w.ctx, ME, sid(1)).rec.cliSessionId, sid(1));
  assert.equal(recordForCliSession(w.ctx, ME, sid(2)), null);
  assert.equal(recordForCliSession(w.ctx, uuid('b', 9), sid(1)), null);
});

test('K11 the instruction (0.13.0): exact ids one per line, groups of 12, no listing, no choosing, no second try, no waiting; the wake message unchanged; no em dashes', () => {
  const ids = Array.from({ length: 30 }, (_, i) => lid(i + 1));
  const t = wakeInstruction({ ids, kind: 'start' });
  assert.match(t, /Reconnecting Remote Control for your recent sessions/);
  assert.match(t, /Remote Control: reconnect sent to N sessions\./);
  assert.doesNotMatch(t, /list_sessions/);
  assert.match(t, /Do not list sessions and do not choose/);
  assert.match(t, /exactly these 30 session ids/);
  assert.equal(WAKE_GROUP, 12);
  assert.match(t, /at most 12 calls in one assistant message, send the next group in the next assistant message right after it, and do not wait for any reply/);
  assert.match(t, /Do not send a second time to any id/);
  assert.match(t, /refused, blocked or finds no session needs no action/);
  assert.deepEqual(idsOf(t), ids, 'every id on its own line, in order');
  assert.ok(t.includes(`"${WAKE_MESSAGE}"`));
  assert.match(wakeInstruction({ ids, kind: 'switch' }), /the Claude account was switched/);
  assert.match(wakeInstruction({ ids, kind: 'next' }), /still waiting for Remote Control/);
  assert.match(wakeInstruction({ ids, kind: 'start' }), /was restarted/);
  assert.equal(WAKE_MESSAGE, 'Remote Control reconnect after the Claude app restart: reply ok. If the restart interrupted your work (a turn, background agents or tasks), continue it now; otherwise do nothing more.');
  assert.ok(noDashes(t + WAKE_MESSAGE));
});

/* ------------------------------------------------------------------ 0.13.0: once per sign-in change, the owed batch, the order of the checks */

/** The app run has its plain claim and the owed list (the first prompt of the run, chats 1..n eligible). */
async function started(w, n = 5, o = {}) {
  for (let i = 1; i <= n; i++) put(w, i);
  const d = await decide(w, 1, o);
  assert.equal(d.kind, 'start');
  return d;
}

test('S1 a switch gives one instruction per sign-in change: the first prompt after it gets it, every later one does not', async () => {
  const w = world();
  await started(w);
  const at = Date.now() + 5 * MIN;                                  // after the plain claim of this run
  history(w, [[startOf(w) - 3600_000, OTHER], [at, ME]]);
  const now = w.now + 11 * MIN;                                      // the chats sent to a moment ago are due again
  const a = await decide(w, 2, { now });
  assert.deepEqual([a.act, a.kind], [true, 'switch']);
  assert.match(a.text, /the Claude account was switched/);
  assert.ok(a.ids.length >= 3 && !a.ids.includes(lid(2)));
  assert.equal(readFileSync(join(w.acc, `rc-wake-${startOf(w)}-s${at}`), 'utf8'), ME.slice(0, 8), 'the claim carries the account prefix');
  for (const n of [1, 2, 3, 4]) { const d = await decide(w, n, { now }); assert.deepEqual([d.act, d.reason], [false, 'claimed']); }
  assert.equal(claims(w).length, 2);
});

test('S2 the 5-minute tolerance applies to the same account only', async () => {
  const w = world();
  await started(w);
  const at = Date.now() + 5 * MIN;
  history(w, [[startOf(w) - 3600_000, OTHER], [at, ME]]);
  const s = join(w.acc, `rc-wake-${startOf(w)}-s${at - 3 * MIN}`);
  writeFileSync(s, ME.slice(0, 8));                                  // the same account, 3 minutes before: the same sign-in change
  const same = await decide(w, 2);
  assert.deepEqual([same.act, same.reason], [false, 'claimed']);
  assert.equal(claims(w).length, 2, 'no second claim');
  writeFileSync(s, 'bbbbbbbb');                                      // another account at that time: this is a new one
  const other = await decide(w, 2);
  assert.deepEqual([other.kind, other.claimed], ['switch', true]);
  assert.equal(existsSync(join(w.acc, `rc-wake-${startOf(w)}-s${at}`)), true);
  assert.equal(claims(w).length, 3);
});

test('S2b the same account more than 5 minutes after an earlier claim is a new sign-in change: it gets its own claim', async () => {
  const w = world();
  await started(w);
  const at = Date.now() + 10 * MIN;
  history(w, [[startOf(w) - 3600_000, OTHER], [at, ME]]);
  writeFileSync(join(w.acc, `rc-wake-${startOf(w)}-s${at - 6 * MIN}`), ME.slice(0, 8));   // the same account, 6 minutes before
  const d = await decide(w, 2, { now: w.now + 11 * MIN });
  assert.deepEqual([d.kind, d.claimed], ['switch', true]);
  assert.equal(existsSync(join(w.acc, `rc-wake-${startOf(w)}-s${at}`)), true);
});

test('S3 A, B, A gives two switch claims (one per sign-in change, even 3 minutes apart)', async () => {
  const w = world();
  await started(w);
  const fB = addFolder(w.store, OTHER, ORG);
  putRecord(fB.path, 11, { lastActivityAt: new Date(w.now - 60_000).toISOString(), remoteControlUserEnabled: true });
  const t1 = Date.now() + 5 * MIN; const t2 = t1 + 3 * MIN;
  writeFileSync(join(w.userData, 'config.json'), JSON.stringify({ lastKnownAccountUuid: OTHER }));
  history(w, [[startOf(w) - 3600_000, ME], [t1, OTHER]]);
  const b = await decide(w, 11, { now: w.now + MIN });
  assert.deepEqual([b.kind, b.claimed], ['switch', true]);
  writeFileSync(join(w.userData, 'config.json'), JSON.stringify({ lastKnownAccountUuid: ME }));
  history(w, [[startOf(w) - 3600_000, ME], [t1, OTHER], [t2, ME]]);
  const a = await decide(w, 1, { now: w.now + 2 * MIN });
  assert.deepEqual([a.kind, a.claimed], ['switch', true]);
  assert.deepEqual(claims(w).filter((n) => /-s\d+$/.test(n)).map((n) => readFileSync(join(w.acc, n), 'utf8')), [OTHER.slice(0, 8), ME.slice(0, 8)]);
});

test('S4 a plain claim newer than the switch covers it: no switch claim, no second instruction', async () => {
  const w = world();
  // a switch is recorded seconds after the app start and the first prompt comes after that. The test runs in milliseconds, so the claim's file time is set to
  // where the real timeline puts it. (Left as made, the claim lies inside one tick of the file clock from the lock: ubuntu stamps files from a coarse clock that
  // lags Date.now() by a few ms, so with the switch at start + 1 ms the claim looked older than the switch and a second instruction was given.)
  history(w, [[startOf(w) - 3600_000, OTHER], [startOf(w) + 1000, ME]]);   // the switch is recorded before the first prompt of this run
  const first = await started(w);
  assert.equal(first.act, true);
  assert.equal(claims(w).length, 1, 'only the plain claim');
  setMtime(join(w.acc, claims(w)[0]), startOf(w) + 30_000);   // the first prompt came 30 s after the start, after the switch was recorded
  const d = await decide(w, 2);
  assert.deepEqual([d.act, d.reason], [false, 'claimed']);
  assert.equal(claims(w).length, 1);
});

test('S5 the identity gate: no claim until the identity pass of a recent switch has run, or 10 minutes after the switch', async () => {
  const w = world();
  for (let i = 1; i <= 4; i++) put(w, i);
  const at = startOf(w) + 1;
  history(w, [[startOf(w) - 3600_000, OTHER], [at, ME]]);
  const gate = { rcIdentity: { enabled: true } };
  let asked = 0;
  const seam = () => { asked++; return new Set(); };
  const early = await decide(w, 1, { ...gate, now: at + 2 * MIN, liveCliIds: seam });
  assert.deepEqual([early.act, early.reason], [false, 'identity-pending']);
  assert.deepEqual([claims(w).length, asked], [0, 0], 'no claim, no process listing');
  assert.equal((await decide(w, 1, { rcIdentity: { enabled: false }, now: at + 2 * MIN, liveCliIds: () => null })).reason, 'unknown-processes', 'with the pass switched off the gate is not applied');
  writeIdentityDone(w.ctx, { acct: ME, at, doneAt: at + 60_000 });
  assert.equal((await decide(w, 1, { ...gate, now: at + 2 * MIN })).act, true, 'the pass has run');
  // and the other way: the pass never finishes, 10 minutes after the switch the reconnect goes ahead
  const w2 = world();
  for (let i = 1; i <= 4; i++) put(w2, i);
  const at2 = startOf(w2) + 1;
  history(w2, [[startOf(w2) - 3600_000, OTHER], [at2, ME]]);
  assert.equal((await decide(w2, 1, { ...gate, now: at2 + 9 * MIN })).reason, 'identity-pending');
  assert.equal((await decide(w2, 1, { ...gate, now: at2 + 11 * MIN })).act, true);
});

test('S6 no claim when the lock is busy, memory is low, the process list is unknown or the switch is not recorded yet; the next prompt tries again', async () => {
  const w = world();
  for (let i = 1; i <= 4; i++) put(w, i);
  const lk = acquireLock(accPath(w.ctx, 'accounts.lock'), { ttlMs: 60_000 });
  assert.equal(lk.acquired, true);
  let asked = 0;
  const seam = () => { asked++; return new Set(); };
  assert.equal((await decide(w, 1, { liveCliIds: seam })).reason, 'locked');
  lk.release();
  assert.equal((await decide(w, 1, { freeMem: 2 * GB, liveCliIds: seam })).reason, 'low-memory');
  assert.equal(asked, 0, 'memory is looked at before the process list');
  assert.equal((await decide(w, 1, { liveCliIds: () => null })).reason, 'unknown-processes');
  history(w, [[startOf(w) - 3600_000, ME], [startOf(w) + 1, OTHER]]);   // the history ends with another account: the sign-in is not recorded yet
  assert.equal((await decide(w, 1, { liveCliIds: seam })).reason, 'switch-unrecorded');
  assert.equal(asked, 0);
  assert.equal(claims(w).length, 0, 'not one claim was taken');
  history(w, [[startOf(w) - 3600_000, OTHER], [startOf(w) + 1, ME]]);
  assert.equal((await decide(w, 1)).act, true, 'the next prompt goes ahead');
});

test('S6b a switch that stays unrecorded (a dead waiter) holds back the start claim for 10 minutes of the app run only; with a start claim it holds as before; a later record still gets its switch claim', async () => {
  const w = world();
  for (let i = 1; i <= 4; i++) put(w, i);
  const st = startOf(w);
  history(w, [[st - 3600_000, ME], [st + 1, OTHER]]);   // ends with another account and nothing records the sign-in
  const early = await decide(w, 1, { now: st + 9 * MIN });
  assert.deepEqual([early.act, early.reason], [false, 'switch-unrecorded'], 'under 10 minutes: no claim');
  assert.equal(claims(w).length, 0);
  const late = await decide(w, 1, { now: st + 11 * MIN });
  assert.deepEqual([late.act, late.reason, late.kind], [true, 'claimed-now', 'start'], 'after 10 minutes the start goes ahead');
  assert.deepEqual(claims(w), [`rc-wake-${st}`], 'a plain start claim, no switch claim: no switch time');
  assert.equal(idsOf(late.text).length, 3);
  // with the start claim taken the old rule is back: nothing goes until the sign-in is recorded
  const again = await decide(w, 2, { now: st + 12 * MIN });
  assert.deepEqual([again.act, again.reason], [false, 'switch-unrecorded']);
  assert.deepEqual(claims(w), [`rc-wake-${st}`]);
  // the waiter records the sign-in later: the switch claim comes as designed
  history(w, [[st - 3600_000, OTHER], [st + 12 * MIN, ME]]);
  const sw = await decide(w, 2, { now: st + 13 * MIN });
  assert.deepEqual([sw.act, sw.kind], [true, 'switch']);
  assert.equal(claims(w).some((n) => n === `rc-wake-${st}-s${st + 12 * MIN}`), true);
});

test('S6c an unrecorded switch that is let go after 10 minutes has no switch time: not even the baseline takes a switch claim for it', async () => {
  const w = world();
  for (let i = 1; i <= 3; i++) put(w, i);
  const st = startOf(w);
  history(w, [[st - 3600_000, ME], [st + 1, OTHER]]);
  const d = await decide(w, 1, { now: st + 7 * 3600_000 });   // the first claim on this machine, from an old app run: the baseline
  assert.deepEqual([d.act, d.reason, d.kind], [false, 'baseline', 'start']);
  assert.deepEqual(claims(w), [`rc-wake-${st}`]);
});

test('S7 this version installed into a running app: the owed list is created empty and a recorded switch is claimed, silently, no instruction ever', async () => {
  const w = world();
  for (let i = 1; i <= 4; i++) put(w, i);
  writeFileSync(wakeClaimFile(w.ctx, startOf(w)), '');               // this app run was claimed by the version before
  const at = Date.now() + 5 * MIN;
  history(w, [[startOf(w) - 3600_000, OTHER], [at, ME]]);
  let asked = 0;
  const d = await decide(w, 1, { liveCliIds: () => { asked++; return new Set(); } });
  assert.deepEqual([d.act, d.reason, asked], [false, 'initialised', 0]);
  assert.deepEqual(readOwed(join(w.acc, 'rc-owed.json')).owed, {}, 'nothing is owed because of the upgrade');
  assert.equal(existsSync(join(w.acc, `rc-wake-${startOf(w)}-s${at}`)), true, 'the recorded switch is claimed');
  for (const n of [1, 2, 3]) { const x = await decide(w, n, { now: w.now + 30 * MIN }); assert.deepEqual([x.act, x.reason], [false, 'claimed']); }
});

test('S8 two prompts at the same moment: one switch instruction; and a claim taken meanwhile by another process is never overwritten', async () => {
  const w = world();
  await started(w, 6);
  const at = Date.now() + 5 * MIN;
  history(w, [[startOf(w) - 3600_000, OTHER], [at, ME]]);
  const rs = await Promise.all([1, 2, 3, 4, 5, 6].map((n) => decide(w, n, { now: w.now + 11 * MIN })));
  assert.equal(rs.filter((r) => r.act).length, 1);
  assert.equal(claims(w).filter((n) => /-s\d+$/.test(n)).length, 1);
  // another process creates the plain claim between this one's look and its own claim
  const w2 = world();
  for (let i = 1; i <= 3; i++) put(w2, i);
  const file = wakeClaimFile(w2.ctx, startOf(w2));
  const d = await decide(w2, 1, { liveCliIds: async () => { writeFileSync(file, 'theirs'); return new Set(); } });
  assert.deepEqual([d.act, d.reason], [false, 'claimed']);
  assert.equal(readFileSync(file, 'utf8'), 'theirs');
});

test('S9 the batch: exact ids in the order RC-on first then newest, at most wakeMax, never the chat the prompt came from, a follow-up batch later', async () => {
  const w = world();
  const act = (n, min) => ({ lastActivityAt: new Date(w.now - min * MIN).toISOString() });
  put(w, 1, act(1, 1));
  put(w, 2, { ...act(2, 1), remoteControlUserEnabled: undefined, bridgeSessionIds: ['x'] });
  put(w, 3, { ...act(3, 2), remoteControlUserEnabled: undefined, bridgeSessionIds: ['x'] });
  put(w, 4, act(4, 4)); put(w, 5, act(5, 5)); put(w, 6, act(6, 6));
  put(w, 7, { ...act(7, 7), remoteControlUserEnabled: false });
  const s = { ...RC_DEFAULTS, wakeMax: 4 };
  const a = await decide(w, 1, { settings: s });
  assert.deepEqual(idsOf(a.text), [lid(4), lid(5), lid(6), lid(2)], 'RC-on chats first, then the newest of the rest; turned off by hand never');
  assert.deepEqual((await decide(w, 2, { settings: s, now: w.now + 5 * MIN })).reason, 'claimed', 'the next batch waits 10 minutes');
  const b = await decide(w, 2, { settings: s, now: w.now + 11 * MIN });
  assert.deepEqual([b.act, b.kind], [true, 'next']);
  // plan 3.5: a chat that is still not back 10 minutes after its try is due again (up to 3 tries), RC-on first, so the same RC-on chats lead the next batch
  assert.deepEqual(idsOf(b.text), [lid(1), lid(4), lid(5), lid(6)], 'RC-on chats still not back go again, 10 minutes after their try');
  assert.match(b.text, /still waiting for Remote Control/);
  assert.equal(claims(w).some((n) => /-n\d+$/.test(n)), true);
  const c = await decide(w, 2, { settings: s, now: w.now + 22 * MIN });
  assert.deepEqual(idsOf(c.text), [lid(1), lid(4), lid(5), lid(6)], 'the third try');
  const owed = readOwed(join(w.acc, 'rc-owed.json')).owed;
  assert.deepEqual([owed[lid(4)].tries, owed[lid(2)].tries, owed[lid(3)].tries], [3, 1, 0]);
  const d = await decide(w, 2, { settings: s, now: w.now + 33 * MIN });
  assert.deepEqual(idsOf(d.text), [lid(1), lid(3)], 'chats 4 to 6 are given up on after their third try; chat 1 (second try) and the one never tried come; the prompting chat never');
  assert.equal(readOwed(join(w.acc, 'rc-owed.json')).owed[lid(4)].gaveUp, true);
});

test('S9b 29 chats in one batch: wakeMax up to 60, the text names all of them and asks for groups of 12', async () => {
  const w = world();
  for (let i = 1; i <= 30; i++) put(w, i);
  const d = await decide(w, 1, { settings: { ...RC_DEFAULTS, wakeMax: 60 }, freeMem: 32 * GB });
  assert.equal(idsOf(d.text).length, 29);
  assert.equal(new Set(idsOf(d.text)).size, 29);
  assert.match(d.text, /exactly these 29 session ids/);
  assert.match(d.text, /at most 12 calls in one assistant message/);
  assert.doesNotMatch(d.text, /list_sessions/);
});

test('S10 the "nothing to do" path stays cheap: with a plain claim, no switch and nothing due there is no process list, no memory read, no record or transcript read and no lock', async () => {
  const w = world();
  await started(w, 4);
  const lk = acquireLock(accPath(w.ctx, 'accounts.lock'), { ttlMs: 60_000 });   // a path that took the lock would come back 'locked'
  let live = 0; let mem = 0;
  try {
    for (const n of [1, 2, 9]) {   // 9 has no record: reading records would say 'no-record'
      const d = await decide(w, n, { liveCliIds: () => { live++; return new Set(); }, freeMem: () => { mem++; return 16 * GB; } });
      assert.deepEqual([d.act, d.reason], [false, 'claimed']);
    }
  } finally { lk.release(); }
  assert.deepEqual([live, mem], [0, 0]);
});

test('S11 chats that could not be prepared (process list unknown, over the size cap) leave the text and go back on the list without a counted try', async () => {
  // unknown: the live pass cannot read the process list after the instruction was cut
  const w = world();
  for (let i = 1; i <= 4; i++) put(w, i);
  transcript(w, 2);                                                  // a stale link: a candidate of the live pass
  let calls = 0;
  const d = await wakeWithRelink(w.ctx, { settings: RC_DEFAULTS, sessionId: sid(1), now: w.now, projects: join(w.root, 'projects'), rcLog: null, rcIdentity: { enabled: false }, freeMem: 16 * GB, liveCliIds: () => (calls++ === 0 ? new Set() : null) });
  assert.equal(d.act, true);
  assert.deepEqual(idsOf(d.text).sort(), [lid(3), lid(4)], 'chat 2 left the text');
  assert.equal(d.givenBack, 1);
  const st = readOwed(join(w.acc, 'rc-owed.json'));
  assert.deepEqual([st.owed[lid(2)].tries, st.owed[lid(2)].lastSent], [0, null], 'no counted try');
  assert.deepEqual([st.owed[lid(3)].tries, st.owed[lid(4)].tries], [1, 1]);
  assert.equal(st.nextAt, w.now + 10 * MIN, 'the next prompt does not retry at once');
  // over the size cap: the link row is far from the end of a big file
  const w2 = world();
  for (let i = 1; i <= 3; i++) put(w2, i);
  const dir = join(w2.root, 'projects', 'proj'); mkdirSync(dir, { recursive: true });
  const row = (b) => JSON.stringify({ type: 'bridge-session', sessionId: sid(2), bridgeSessionId: b, lastSequenceNum: 1, ...(b ? { ownerAccountUuid: OTHER, ownerOrganizationUuid: ORG } : {}) });
  writeFileSync(join(dir, `${sid(2)}.jsonl`), [JSON.stringify({ type: 'user', text: 'hi' }), row('cse_f'), row(''), JSON.stringify({ type: 'user', text: 'x'.repeat(5000) })].join('\n') + '\n');
  const d2 = await wakeWithRelink(w2.ctx, { settings: RC_DEFAULTS, sessionId: sid(1), now: w2.now, projects: join(w2.root, 'projects'), rcLog: null, rcIdentity: { enabled: false }, freeMem: 16 * GB, liveCliIds: () => new Set(), maxBytes: 0 });
  assert.deepEqual(idsOf(d2.text), [lid(3)]);
  assert.equal(readOwed(join(w2.acc, 'rc-owed.json')).owed[lid(2)].tries, 0);
  // everything handed back: no instruction at all
  // (a restore pass ran for the last stop, so the owed-relink sentence is not in play: with it, the sentence alone would still go out, O1b)
  const w3 = world();
  put(w3, 1); put(w3, 2); transcript(w3, 2);
  mkdirSync(w3.acc, { recursive: true });
  writeFileSync(join(w3.acc, 'rc-restore.json'), JSON.stringify({ v: 1, at: new Date(startOf(w3) - 5 * MIN).toISOString(), acct: ME, relinked: 1, status: 'partial' }));
  let n3 = 0;
  const d3 = await wakeWithRelink(w3.ctx, { settings: RC_DEFAULTS, sessionId: sid(1), now: w3.now, projects: join(w3.root, 'projects'), rcLog: null, rcIdentity: { enabled: false }, freeMem: 16 * GB, liveCliIds: () => (n3++ === 0 ? new Set() : null) });
  assert.deepEqual([d3.act, d3.reason], [false, 'nothing-prepared']);
  // the same with a relink still owed: no chat is named, the one sentence to the user stays
  const w4 = world();
  put(w4, 1); put(w4, 2); transcript(w4, 2);
  let n4 = 0;
  const d4 = await wakeWithRelink(w4.ctx, { settings: RC_DEFAULTS, sessionId: sid(1), now: w4.now, projects: join(w4.root, 'projects'), rcLog: null, rcIdentity: { enabled: false }, freeMem: 16 * GB, liveCliIds: () => (n4++ === 0 ? new Set() : null) });
  assert.equal(d4.act, true);
  assert.deepEqual(idsOf(d4.text), []);
  assert.ok(d4.text.includes(RELINK_OWED_TEXT));
});

test('S12 the hook never breaks a prompt: a throw inside decideWake gives act false', async () => {
  const w = world();
  put(w, 1, {});
  const ctx = { ...w.ctx, get store() { throw new Error('boom'); } };
  const logged = [];
  const d = await wakeWithRelink(ctx, { settings: RC_DEFAULTS, sessionId: sid(1), now: w.now, log: (l) => logged.push(l) });
  assert.deepEqual([d.act, d.reason], [false, 'error']);
  assert.ok(logged.some((l) => l.includes('boom')));
});

test('S13 a failed save of the owed list withdraws the claim: no instruction, and the next prompt tries again', async () => {
  const w = world();
  for (let i = 1; i <= 3; i++) put(w, i);
  mkdirSync(join(w.acc, 'rc-owed.json'), { recursive: true });   // the file cannot be written (a folder is in its place)
  const logged = [];
  const d = await decide(w, 1, { log: (l) => logged.push(l) });
  assert.deepEqual([d.act, d.reason], [false, 'save-failed']);
  assert.equal(claims(w).length, 0, 'the claim was taken back');
  assert.ok(logged.some((l) => /save failed, claim withdrawn/.test(l)));
  rmSync(join(w.acc, 'rc-owed.json'), { recursive: true });
  assert.equal((await decide(w, 1)).act, true, 'the next prompt goes ahead');
});

/* ------------------------------------------------------------------ the command */

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = join(HERE, '..', 'lib', 'cli.mjs');
const run = (input, env = {}) => spawnSync(process.execPath, [CLI, 'rc-wake', '--from-hook'], {
  input, encoding: 'utf8', windowsHide: true, timeout: 20_000, env: { ...process.env, ...env },
});

test('K12 the command: off Windows, or with no usable input, it prints nothing and exits 0; it never throws', () => {
  for (const input of ['', 'not json', '{}', JSON.stringify({ session_id: sid(1), prompt: '' }), JSON.stringify({ session_id: sid(1), prompt: '/clear' })]) {
    const r = run(input);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, '');
  }
});

test('K13 the hooks file registers the command on UserPromptSubmit with no matcher and a short timeout', async () => {
  const { readFileSync } = await import('node:fs');
  const hooks = JSON.parse(readFileSync(join(HERE, '..', 'hooks', 'hooks.json'), 'utf8')).hooks;
  const entry = hooks.UserPromptSubmit;
  assert.equal(entry.length, 1);
  assert.equal(entry[0].matcher, undefined);
  const h = entry[0].hooks[0];
  assert.deepEqual(h.args.slice(1), ['rc-wake', '--from-hook']);
  assert.equal(h.timeout, 30, "the claiming prompt may run the live relink (up to three hidden process listings): not the old 10");
  assert.equal(hooks.SessionStart.some((e) => JSON.stringify(e).includes('rc-wake')), false, 'not on SessionStart');
});

// A real run of the command inside the test sandbox (APPDATA, HOME and the state folder are redirected by test/sandbox-env.mjs): Windows
// only, because the wake is Windows only. Skipped when the sandbox is not active, so it can never reach a real store.
test('K14 the command end to end: the first prompt of an interactive session gets the instruction as UserPromptSubmit context, nobody else does', { skip: process.platform !== 'win32' || !process.env.SESSION_SYNC_TEST_SANDBOX || freemem() < 7 * GB }, () => {   // the real hook reads the machine's free memory: under the floor it names no chat
  const userData = join(process.env.APPDATA, 'Claude');
  const store = join(userData, 'claude-code-sessions');
  mkdirSync(store, { recursive: true });
  writeFileSync(join(userData, 'config.json'), JSON.stringify({ lastKnownAccountUuid: ME }));
  writeFileSync(join(userData, 'lockfile'), '');
  const folder = addFolder(store, ME, ORG);
  putRecord(folder.path, 1, { lastActivityAt: new Date().toISOString() });
  putRecord(folder.path, 2, { lastActivityAt: new Date().toISOString(), scheduledTaskId: 'nightly' });
  putRecord(folder.path, 3, { lastActivityAt: new Date().toISOString(), remoteControlUserEnabled: true });   // an owed chat: the instruction names it
  // session 1 is on a random-name link (rcPlan would relink it) and no restore pass ran: the first instruction carries the owed sentence
  const projects = join(process.env.HOME, '.claude', 'projects', 'proj');
  mkdirSync(projects, { recursive: true });
  writeFileSync(join(projects, `${sid(1)}.jsonl`), `${JSON.stringify({ type: 'bridge-session', sessionId: sid(1), bridgeSessionId: 'cse_prev', lastSequenceNum: 3 })}\n${JSON.stringify({ type: 'bridge-session', sessionId: sid(1), bridgeSessionId: 'cse_old', noHistoryBackfill: true, lastSequenceNum: 1 })}\n`);
  const prompt = (n) => JSON.stringify({ session_id: sid(n), prompt: 'please continue', hook_event_name: 'UserPromptSubmit' });
  const sched = run(prompt(2));
  assert.equal(sched.status, 0, sched.stderr);
  assert.equal(sched.stdout, '', 'a scheduled task does not get it and does not use the claim');
  const first = run(prompt(1));
  assert.equal(first.status, 0, first.stderr);
  const out = JSON.parse(first.stdout);
  assert.equal(out.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
  assert.ok(out.hookSpecificOutput.additionalContext.includes(WAKE_MESSAGE));
  assert.ok(out.hookSpecificOutput.additionalContext.includes(recordId(3)), 'the owed chat is named');
  assert.ok(out.hookSpecificOutput.additionalContext.includes(RELINK_OWED_TEXT), 'the owed relink is flagged to the user');
  assert.equal(run(prompt(1)).stdout, '', 'one session per restart, the sentence once');
  // turned off in the config: even a fresh run of the app is not woken
  unlinkSync(join(userData, 'lockfile'));
  const cfgDir = join(process.env.HOME, '.claude', 'session-sync');
  mkdirSync(cfgDir, { recursive: true });
  writeFileSync(join(cfgDir, 'config.json'), JSON.stringify({ rcRestore: { wake: false } }));
  writeFileSync(join(userData, 'lockfile'), '');
  assert.equal(run(prompt(1)).stdout, '');
});

test('P3 a follow-up claim name that exists already (the process died before the save, or the list was made again) is passed over: the next free number is taken, one batch per due time', async () => {
  const w = world();
  for (let i = 1; i <= 6; i++) put(w, i);
  const s = { ...RC_DEFAULTS, wakeMax: 2 };
  const a = await decide(w, 1, { settings: s });
  assert.equal(a.act, true);
  const st0 = readOwed(join(w.acc, 'rc-owed.json'));
  // a dead process left the claim of the batch the next prompt would take (runs + 1 after pickBatch)
  const dead = `rc-wake-${startOf(w)}-n${st0.runs + 1}`;
  writeFileSync(join(w.acc, dead), '');
  const b = await decide(w, 1, { settings: s, now: w.now + 11 * MIN });
  assert.deepEqual([b.act, b.kind], [true, 'next'], 'not stuck on claimed');
  assert.equal(readOwed(join(w.acc, 'rc-owed.json')).runs, st0.runs + 2, 'runs went past the name that was taken');
  assert.equal(existsSync(join(w.acc, `rc-wake-${startOf(w)}-n${st0.runs + 2}`)), true);
  assert.equal((await decide(w, 1, { settings: s, now: w.now + 11 * MIN })).reason, 'claimed', 'one batch per due time');
  // the list made again with runs 0: every name from 1 up may exist, the next free one is still found
  const f = join(w.acc, 'rc-owed.json');
  writeFileSync(join(w.acc, `rc-wake-${startOf(w)}-n1`), '');
  const again = readOwed(f); again.runs = 0; again.nextAt = 0; writeOwed(f, again);
  const c = await decide(w, 1, { settings: s, now: w.now + 30 * MIN });
  assert.equal(c.act, true);
  assert.equal(readOwed(f).runs, 4, 'n1, n2 and n3 exist: n4 is the next free one');
  assert.equal(claims(w).filter((n) => /-n\d+$/.test(n)).length, 4);
});

test('K11 a chat queued for trimming (trimHold) is left out of the instruction', async () => {
  const w = world();
  for (let n = 1; n <= 4; n++) put(w, n);
  const d = await decide(w, 1, { trimHold: (c) => c === sid(3) });
  assert.equal(d.act, true);
  assert.deepEqual(idsOf(d.text).sort(), [lid(2), lid(4)]);
});
