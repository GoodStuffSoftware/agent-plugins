/**
 * 0.9.7: conversations the identity pass skipped because their CLI was running are recorded (accounts/rc-identity-pending.json) and fixed by the waiter
 * soon after that CLI exits. Synthetic stores and transcripts in temp folders only; the process list and the app state are injected: nothing starts
 * PowerShell and nothing touches the live store. The CLI cases run the real cli.mjs in a sandbox home (fixtures/cliworld.mjs, SESSION_SYNC_TEST_CLI_PROCS).
 */
import './sandbox-env.mjs';   // must stay the first import (guard: sandbox.test.mjs)
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, unlinkSync, rmSync, readFileSync, existsSync, readdirSync, utimesSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeRoot, addFolder, putRecord, uuid, setMtime } from './fixtures/store.mjs';
import { cworld, cleanupWorlds, A, B, OA, OB } from './fixtures/cliworld.mjs';
import { switchHistoryFile } from '../lib/accounts/rclinks.mjs';
import { identityPass, servePending, rewriteTranscript, identityTarget, MAX_ID_TRIES } from '../lib/accounts/transcript-identity.mjs';
import { readPending, writePending, pendingFile, pendingCount, applyPassToPending } from '../lib/accounts/identity-pending.mjs';
import { emptyState, saveState, resetMutations, accPath } from '../lib/accounts/state.mjs';
import { formatRcNames } from '../lib/accounts/rcrepair.mjs';

const ME = '00000000-0000-4000-8000-0000000000a1';
const OLD = '00000000-0000-4000-8000-0000000000a2';
const OTHER = '00000000-0000-4000-8000-0000000000a3';
const ORG = uuid('f', 1);
const OLD_ORG = uuid('e', 1);
const ORG2 = uuid('c', 1);
const SWITCH = Date.parse('2026-11-16T18:21:47Z');
const NOW = Date.parse('2026-11-18T15:00:00Z');
const DAY = 86400_000;
const iso = (ms) => new Date(ms).toISOString();
const cred = (org, acct) => JSON.stringify({ type: 'attachment', attachment: { type: 'credential_org', organizationUuid: org, accountUuid: acct } });

test.after(() => cleanupWorlds());
const roots = [];
afterEach(() => { for (const d of roots.splice(0)) try { rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } });

function world() {
  const r = makeRoot('rcpend');
  roots.push(r.root);
  writeFileSync(join(r.userData, 'config.json'), JSON.stringify({ lastKnownAccountUuid: ME }));
  const projects = join(r.root, 'projects');
  mkdirSync(projects, { recursive: true });
  putRecord(addFolder(r.store, ME, ORG).path, 1, { title: 'one' });
  putRecord(addFolder(r.store, OTHER, ORG2).path, 2, { title: 'two' });
  r.ctx.platform = 'win32'; r.ctx.rcLog = null; r.ctx.setNow(NOW);
  mkdirSync(r.acc, { recursive: true });
  writeFileSync(switchHistoryFile(r.ctx), JSON.stringify([{ at: iso(SWITCH - 30 * DAY), acct: OLD }, { at: iso(SWITCH), acct: ME }]));
  return { ...r, projects };
}
const cliOf = (n) => uuid('d', n);
function transcript(w, n, ageMs = 3600_000, org = OLD_ORG, acct = OLD) {
  const dir = join(w.projects, `P${n}`); mkdirSync(dir, { recursive: true });
  const tp = join(dir, `${cliOf(n)}.jsonl`);
  writeFileSync(tp, [JSON.stringify({ type: 'user', message: 'hi' }), cred(org, acct), JSON.stringify({ type: 'assistant', message: 'yo' })].join('\n') + '\n');
  setMtime(tp, NOW - ageMs);
  return tp;
}
const names = (tp) => JSON.parse(readFileSync(tp, 'utf8').split('\n')[1]).attachment;
const running = (...ids) => async () => (ids.length ? [{ pid: 9, ids }] : []);
const counting = (...ids) => { const f = async () => { f.calls++; return ids.length ? [{ pid: 9, ids }] : []; }; f.calls = 0; return f; };
const pass = (w, listProcs, extra = {}) => identityPass(w.ctx, { acct: ME, days: 30, apply: true, projects: w.projects, listProcs, ...extra });
const entry = (w, tp, extra = {}) => ({ file: tp, cli: basenameId(tp), acct: ME, org: ORG, at: NOW - 1000, days: 30, tries: 0, retryAt: 0, ...extra });
const basenameId = (tp) => tp.replace(/^.*[\\/]/, '').replace(/\.jsonl$/, '');
const backups = (w) => { try { return readdirSync(join(w.acc, 'rc-restore', 'backup')); } catch { return []; } };

test('P1 a pass that skips a running conversation records it; a dry run records nothing', async () => {
  const w = world(); const a = transcript(w, 1); const b = transcript(w, 2);
  const dry = await identityPass(w.ctx, { acct: ME, days: 30, apply: false, projects: w.projects, listProcs: running(cliOf(2)) });
  assert.equal(dry.pendingAdded, 0); assert.equal(existsSync(pendingFile(w.ctx)), false);
  const r = await pass(w, running(cliOf(2)));
  assert.equal(r.changedFiles, 1); assert.equal(r.running.length, 1);
  assert.equal(names(a).accountUuid, ME);
  assert.equal(r.pendingAdded, 1); assert.equal(r.pending, 1);
  const list = readPending(w.ctx);
  assert.equal(list.length, 1);
  assert.deepEqual({ ...list[0] }, { file: b, cli: cliOf(2), acct: ME, org: ORG, at: NOW, days: 30, tries: 0, retryAt: 0 });
  // the list is its own file: nothing about it in the state or the switch history
  assert.equal(existsSync(accPath(w.ctx, 'state.json')), false);
  assert.ok(!readFileSync(switchHistoryFile(w.ctx), 'utf8').includes(cliOf(2)));
  // a second pass sees the same file: listed once, not "added" again
  w.ctx.setNow(NOW + 5000);
  const r2 = await pass(w, running(cliOf(2)));
  assert.equal(r2.pendingAdded, 0); assert.equal(r2.pending, 1);
  assert.equal(readPending(w.ctx)[0].at, NOW + 5000, 'refreshed');
});

test('P1b a file written moments ago (refused-recent) is recorded too, and listProcs=null (unknown) records nothing', async () => {
  const w = world(); const a = transcript(w, 1, 1000);
  const r = await pass(w, running());
  assert.equal(r.running.length, 1); assert.equal(r.pendingAdded, 1);
  assert.equal(readPending(w.ctx)[0].file, a);
  const w2 = world(); transcript(w2, 1);
  const u = await pass(w2, async () => null);
  assert.equal(u.pendingAdded, 0); assert.equal(existsSync(pendingFile(w2.ctx)), false);
});

test('P2 a later pass that fixes the file, or finds nothing to change, drops the entry', async () => {
  const w = world(); const b = transcript(w, 2); const c = transcript(w, 3);
  await pass(w, running(cliOf(2), cliOf(3)));
  assert.equal(readPending(w.ctx).length, 2);
  // 2 closes: the next pass rewrites it. 3 is fixed by hand (a repair): the next pass finds nothing to change.
  writeFileSync(c, readFileSync(c, 'utf8').replace(OLD_ORG, ORG).replace(OLD, ME)); setMtime(c, NOW - 3600_000);
  const r = await pass(w, running());
  assert.equal(r.changedFiles, 1); assert.equal(names(b).organizationUuid, ORG);
  assert.equal(readPending(w.ctx).length, 0); assert.equal(existsSync(pendingFile(w.ctx)), false, 'an empty list removes the file');
});

test('P3 servePending: the CLI closed and the file is quiet: rewritten with a backup, logged, entry dropped', async () => {
  const w = world(); const b = transcript(w, 2);
  writePending(w.ctx, [entry(w, b)]);
  const logs = [];
  const r = await servePending(w.ctx, { acct: ME, listProcs: running(), log: (l) => logs.push(l) });
  assert.equal(r.fixed, 1); assert.equal(r.ok, true);
  assert.equal(names(b).organizationUuid, ORG); assert.equal(names(b).accountUuid, ME);
  assert.equal(backups(w).length, 1);
  assert.ok(existsSync(join(w.acc, 'rc-restore', 'backup', backups(w)[0], `${cliOf(2)}.identity.jsonl`)));
  assert.equal(readPending(w.ctx).length, 0);
  assert.ok(logs.some((l) => l.includes(cliOf(2).slice(0, 8)) && /fixed after its CLI closed/.test(l)));
  assert.ok(!logs.some((l) => l.includes(cliOf(2))), 'ids are 8-char prefixes in the log');
  assert.ok(logs.some((l) => /now name/.test(l)), 'the rewrite logs its own line');
});

test('P3b history-suppression rows go too, same as the pass', async () => {
  const w = world(); const b = transcript(w, 2);
  writeFileSync(b, [JSON.stringify({ type: 'user', message: 'hi' }), JSON.stringify({ type: 'history-suppression', sessionId: 'x', cause: 'migration', ts: 1 }), JSON.stringify({ type: 'assistant', message: 'yo' })].join('\n') + '\n'); setMtime(b, NOW - 3600_000);
  writePending(w.ctx, [entry(w, b)]);
  const r = await servePending(w.ctx, { acct: ME, listProcs: running() });
  assert.equal(r.fixed, 1); assert.ok(!readFileSync(b, 'utf8').includes('history-suppression'));
});

const link = (n, o) => JSON.stringify({ type: 'bridge-session', sessionId: cliOf(n), lastSequenceNum: 4, ...o });
const withLink = (tp, n, o) => { appendFileSync(tp, link(n, o) + '\n'); setMtime(tp, NOW - 3600_000); };
const rowsOf = (tp) => readFileSync(tp, 'utf8').trimEnd().split('\n').map((l) => JSON.parse(l));

test('P3c 0.9.10: after a rewrite, a noHistoryBackfill last link is cleared (backup first) and the title rows are added; logged with 8-char ids', async () => {
  const w = world(); const b = transcript(w, 1);
  withLink(b, 1, { bridgeSessionId: 'cse_01suppressedlink', noHistoryBackfill: true });
  writePending(w.ctx, [entry(w, b)]);
  const logs = [];
  const r = await servePending(w.ctx, { acct: ME, listProcs: running(), log: (l) => logs.push(l) });
  assert.equal(r.fixed, 1); assert.equal(r.cleared, 1);
  assert.equal(names(b).accountUuid, ME);
  const rows = rowsOf(b); const n = rows.length;
  assert.deepEqual([rows[n - 3].type, rows[n - 3].bridgeSessionId], ['bridge-session', '']);
  assert.deepEqual([rows[n - 2].type, rows[n - 2].customTitle], ['custom-title', 'one']);
  assert.deepEqual([rows[n - 1].type, rows[n - 1].agentName], ['agent-name', 'one']);
  const dir = join(w.acc, 'rc-restore', 'backup', backups(w)[0]);
  assert.ok(existsSync(join(dir, `${cliOf(1)}.jsonl`)), 'a backup of the link clear');
  assert.ok(readFileSync(join(dir, `${cliOf(1)}.jsonl`), 'utf8').includes('cse_01suppressedlink'));
  assert.ok(logs.includes(`rc-identity pending: ${cliOf(1).slice(0, 8)}: cleared suppressed link cse_01su`));
});

test('P3d 0.9.10: an unchanged transcript (identity rows already right) still has its noHistoryBackfill link cleared; the entry is dropped', async () => {
  const w = world(); const b = transcript(w, 1, 3600_000, ORG, ME);
  withLink(b, 1, { bridgeSessionId: 'cse_01suppressedlink', noHistoryBackfill: true });
  writePending(w.ctx, [entry(w, b)]);
  const logs = [];
  const r = await servePending(w.ctx, { acct: ME, listProcs: running(), log: (l) => logs.push(l) });
  assert.equal(r.dropped, 1); assert.equal(r.cleared, 1);
  assert.equal(readPending(w.ctx).length, 0);
  const rows = rowsOf(b);
  assert.equal(rows.at(-3).bridgeSessionId, ''); assert.equal(rows.at(-2).customTitle, 'one');
  assert.ok(logs.some((l) => /cleared suppressed link/.test(l)));
});

test('P3e 0.9.10: a history-allowed last link, a cleared link and a missing record title are left or handled quietly', async () => {
  const w = world(); const b = transcript(w, 1);
  withLink(b, 1, { bridgeSessionId: 'cse_01good', ownerAccountUuid: ME, ownerOrganizationUuid: ORG });   // 0.13.0: a healthy link carries the target's owner (no owner = hidden history)
  writePending(w.ctx, [entry(w, b)]);
  const r = await servePending(w.ctx, { acct: ME, listProcs: running() });
  assert.equal(r.fixed, 1); assert.equal(r.cleared ?? 0, 0);
  const rows = rowsOf(b);
  assert.equal(rows.at(-1).bridgeSessionId, 'cse_01good', 'the healthy link stays the last row');
  assert.ok(!readFileSync(b, 'utf8').includes('custom-title'));
});

test('P3f 0.9.10: a link whose record has no title is cleared without title rows', async () => {
  const w = world(); const b = transcript(w, 3);
  putRecord(addFolder(w.store, ME, uuid('f', 9)).path, 3, { title: '' });
  withLink(b, 3, { bridgeSessionId: 'cse_01suppressedlink', noHistoryBackfill: true });
  writePending(w.ctx, [entry(w, b)]);
  const r = await servePending(w.ctx, { acct: ME, listProcs: running() });
  assert.equal(r.cleared, 1);
  const rows = rowsOf(b);
  assert.equal(rows.at(-1).bridgeSessionId, '');
  assert.ok(!readFileSync(b, 'utf8').includes('custom-title'));
});

test('P3g 0.9.10: a live CLI is never touched: the link is not cleared and the entry stays listed', async () => {
  const w = world(); const b = transcript(w, 1);
  withLink(b, 1, { bridgeSessionId: 'cse_01suppressedlink', noHistoryBackfill: true });
  const before = readFileSync(b, 'utf8');
  writePending(w.ctx, [entry(w, b)]);
  const r = await servePending(w.ctx, { acct: ME, listProcs: running(cliOf(1)) });
  assert.equal(r.still, 1); assert.equal(r.cleared ?? 0, 0);
  assert.equal(readFileSync(b, 'utf8'), before);
  assert.equal(readPending(w.ctx).length, 1);
});

test('P3h (review L2) servePending lists the processes again just before each write: a CLI that came back in between is not written to', async () => {
  const w = world(); const b = transcript(w, 1); const c = transcript(w, 2);
  withLink(b, 1, { bridgeSessionId: 'cse_01suppressedlink', noHistoryBackfill: true });
  withLink(c, 2, { bridgeSessionId: 'cse_02suppressedlink', noHistoryBackfill: true });
  const beforeB = readFileSync(b, 'utf8');
  writePending(w.ctx, [entry(w, b), entry(w, c)]);
  let calls = 0;
  const listProcs = async () => { calls++; return calls >= 2 ? [{ pid: 9, ids: [cliOf(1)] }] : []; };   // the first listing is empty; the CLI of file 1 is back at the second
  const r = await servePending(w.ctx, { acct: ME, listProcs });
  assert.equal(readFileSync(b, 'utf8'), beforeB, 'no rewrite, no clear line');
  assert.equal(r.still, 1); assert.equal(r.fixed, 1);
  assert.equal(readPending(w.ctx).length, 1, 'the entry of the returned CLI stays listed');
  assert.ok(calls >= 3, 'one list before the loop, one before each write');
});

test('P3i (review L2) an unreadable list just before a write leaves the file and its entry alone', async () => {
  const w = world(); const b = transcript(w, 1);
  const before = readFileSync(b, 'utf8');
  writePending(w.ctx, [entry(w, b)]);
  let calls = 0;
  const r = await servePending(w.ctx, { acct: ME, listProcs: async () => (++calls === 1 ? [] : null) });
  assert.equal(readFileSync(b, 'utf8'), before);
  assert.equal(readPending(w.ctx).length, 1);
  assert.equal(r.unknown, true);
});

test('P4 a still-live CLI is never touched and stays listed; a recent write is skipped before any process list is read', async () => {
  const w = world(); const b = transcript(w, 2); const c = transcript(w, 3, 2000);
  writePending(w.ctx, [entry(w, b), entry(w, c)]);
  const before = readFileSync(b, 'utf8'); const beforeC = readFileSync(c, 'utf8');
  const lp = counting(cliOf(2));
  const r = await servePending(w.ctx, { acct: ME, listProcs: lp });
  assert.equal(readFileSync(b, 'utf8'), before); assert.equal(readFileSync(c, 'utf8'), beforeC);
  assert.equal(r.fixed, 0); assert.equal(r.still, 2); assert.equal(readPending(w.ctx).length, 2);
  assert.equal(backups(w).length, 0, 'no backup for a file that was not written');
  // only the recent one is listed: the process list is not even read
  writePending(w.ctx, [entry(w, c)]);
  const lp2 = counting();
  const r2 = await servePending(w.ctx, { acct: ME, listProcs: lp2 });
  assert.equal(lp2.calls, 0); assert.equal(r2.still, 1); assert.equal(readFileSync(c, 'utf8'), beforeC);
  // the quiet window passes: now it is fixed
  w.ctx.setNow(NOW + 60_000);
  const r3 = await servePending(w.ctx, { acct: ME, listProcs: lp2 });
  assert.equal(lp2.calls, 2, 'one list for the batch, one just before the write'); assert.equal(r3.fixed, 1); assert.equal(names(c).accountUuid, ME);
});

test('P4b an unreadable process list writes nothing and keeps every entry', async () => {
  const w = world(); const b = transcript(w, 2);
  writePending(w.ctx, [entry(w, b)]);
  const before = readFileSync(b, 'utf8');
  const r = await servePending(w.ctx, { acct: ME, listProcs: async () => null });
  assert.equal(r.unknown, true); assert.equal(readFileSync(b, 'utf8'), before); assert.equal(readPending(w.ctx).length, 1);
});

test('P4c a writer that returns between the read and the rename aborts the rewrite: the entry stays', async () => {
  const w = world(); const b = transcript(w, 2);
  writePending(w.ctx, [entry(w, b)]);
  const r = await servePending(w.ctx, { acct: ME, listProcs: running(), writeSeams: { beforeRename: () => { const t = new Date(); utimesSync(b, t, t); } } });
  assert.equal(r.fixed, 0); assert.equal(r.still, 1); assert.equal(readPending(w.ctx).length, 1);
  assert.equal(names(b).accountUuid, OLD);
  assert.equal(readdirSync(join(w.projects, 'P2')).filter((n) => n.endsWith('.tmp')).length, 0, 'no temp file left');
});

test('P5 the target changed: the entry is judged against the loaded account (rewritten to it, or dropped when nothing would change)', async () => {
  const w = world(); const b = transcript(w, 2); const c = transcript(w, 3, 3600_000, ORG2, OTHER);
  writePending(w.ctx, [entry(w, b), entry(w, c)]);   // both were recorded for ME/ORG; the loaded account is now OTHER
  const logs = [];
  const r = await servePending(w.ctx, { acct: OTHER, listProcs: running(), log: (l) => logs.push(l) });
  assert.equal(r.retargeted, 2); assert.equal(r.fixed, 1); assert.equal(r.dropped, 1);
  assert.equal(names(b).accountUuid, OTHER); assert.equal(names(b).organizationUuid, ORG2);
  assert.ok(logs.some((l) => /target changed to/.test(l)));
  assert.ok(logs.some((l) => /nothing to change, dropped/.test(l)));
  assert.equal(readPending(w.ctx).length, 0);
  assert.equal(backups(w).length, 1, 'the dropped one needed no backup; the rewritten one has one');
  // a still-live entry is retargeted in the list and left alone
  const d = transcript(w, 4);
  writePending(w.ctx, [entry(w, d)]);
  const before = readFileSync(d, 'utf8');
  await servePending(w.ctx, { acct: OTHER, listProcs: running(cliOf(4)) });
  assert.equal(readFileSync(d, 'utf8'), before);
  const e = readPending(w.ctx)[0]; assert.equal(e.acct, OTHER); assert.equal(e.org, ORG2);
});

test('P5b no loaded account (or one with no store folder): nothing is judged and nothing is dropped', async () => {
  const w = world(); const b = transcript(w, 2);
  writePending(w.ctx, [entry(w, b)]);
  const lp = counting();
  const r = await servePending(w.ctx, { acct: '00000000-0000-4000-8000-0000000000ff', listProcs: lp });
  assert.equal(r.reason, 'no-target'); assert.equal(lp.calls, 0); assert.equal(readPending(w.ctx).length, 1);
  assert.equal(identityTarget(w.ctx, null), null);
});

test('P6 an entry expires after its pass day window; a gone transcript is dropped', async () => {
  const w = world(); const b = transcript(w, 2); const c = transcript(w, 3);
  writePending(w.ctx, [entry(w, b, { at: NOW - 31 * DAY }), entry(w, c, { at: NOW - 29 * DAY }), entry(w, join(w.projects, 'P9', `${cliOf(9)}.jsonl`))]);
  const before = readFileSync(b, 'utf8');
  const logs = [];
  const r = await servePending(w.ctx, { acct: ME, listProcs: running(cliOf(3)), log: (l) => logs.push(l) });
  assert.equal(r.expired, 1); assert.equal(readFileSync(b, 'utf8'), before, 'an expired entry is dropped without touching its file');
  assert.equal(r.dropped, 1); assert.ok(logs.some((l) => /expired after 30 day/.test(l)));
  assert.deepEqual(readPending(w.ctx).map((e) => e.file), [c]);
  assert.equal(pendingCount(w.ctx, NOW), 1);
  assert.equal(pendingCount(w.ctx, NOW + 2 * DAY), 0, 'the status count skips expired entries');
  // a pass also expires entries
  const upd = applyPassToPending([entry(w, b, { at: NOW - 31 * DAY })], { skipped: [], settled: [], now: NOW, days: 30 });
  assert.equal(upd.expired, 1); assert.equal(upd.entries.length, 0);
});

test('P7 a failing rewrite is tried again after a gap and given up after MAX_ID_TRIES; the original is never lost', async () => {
  const w = world(); const b = transcript(w, 2);
  writePending(w.ctx, [entry(w, b)]);
  const before = readFileSync(b, 'utf8');
  const seams = { writeSeams: { renameFn: () => { throw Object.assign(new Error('no'), { code: 'EACCES' }); } } };
  const logs = [];
  let t = NOW;
  for (let i = 1; i < MAX_ID_TRIES; i++) {
    const r = await servePending(w.ctx, { acct: ME, now: t, listProcs: running(), log: (l) => logs.push(l), ...seams });
    assert.equal(r.failed, 1);
    const e = readPending(w.ctx)[0]; assert.equal(e.tries, i); assert.ok(e.retryAt > t);
    const again = await servePending(w.ctx, { acct: ME, now: t + 1000, listProcs: running(), ...seams });   // inside the gap: not retried
    assert.equal(again.failed, 0); assert.equal(again.still, 1);
    t = e.retryAt + 1;
  }
  const last = await servePending(w.ctx, { acct: ME, now: t, listProcs: running(), log: (l) => logs.push(l), ...seams });
  assert.equal(last.failed, 1); assert.equal(readPending(w.ctx).length, 0);
  assert.ok(logs.some((l) => /gave up after 3 tries/.test(l)));
  assert.equal(readFileSync(b, 'utf8'), before);
});

/* ------------------------------------------------------------------ the waiter */

async function watch(w, { switchPass = false, running: appRunning = true, rcIdentity = { enabled: true, days: 30 }, listProcs, steps = 14, pendingEveryMs = 0, extra = {} } = {}) {
  const { runWaiter } = await import('../lib/accounts/waiter.mjs');
  const appFile = join(w.root, 'app.json');
  writeFileSync(appFile, JSON.stringify(appRunning ? { running: true, signedIn: ME, startedAtMs: 1 } : { running: false }));
  process.env.SESSION_SYNC_TEST_APP_STATE = appFile;
  if (!switchPass) { try { unlinkSync(switchHistoryFile(w.ctx)); } catch { /* none */ } }   // no recent switch: only the pending look runs
  const st = emptyState(w.store);
  st.signed = { acct: ME, at: SWITCH, prev: OLD, cooling: {} };
  saveState(w.ctx, st);
  const logs = []; let t = 0; let sleeps = 0;
  try {
    await runWaiter(w.ctx, {
      watchLockfile: false, gapMs: 150, pollMs: 1, probeEveryMs: 1, watch: true, reason: 'watch', notify: () => {},
      clock: () => (t += 100),
      sleep: async () => { await new Promise((r) => setImmediate(r)); if (++sleeps >= steps) { try { unlinkSync(join(w.acc, 'waiter.claim')); } catch { /* gone */ } } },
      rcRestore: appRunning ? { enabled: false, days: 3, liveRelink: 'idle-only' } : { enabled: true, days: 3 }, rcOpts: { projects: w.projects, rcLog: null },
      sweepRecentMs: 30 * DAY, rcIdentity, rcIdentityOpts: { quietMs: 0, listProcs, projects: w.projects }, pendingEveryMs, log: (l) => logs.push(l), ...extra,
    });
  } finally { delete process.env.SESSION_SYNC_TEST_APP_STATE; resetMutations(); }
  return logs;
}

test('P8 waiter, app running: the first poll fixes a closed conversation, leaves a live one listed, and logs each outcome', async () => {
  const w = world(); const a = transcript(w, 1); const b = transcript(w, 2);
  writePending(w.ctx, [entry(w, a), entry(w, b)]);
  const beforeB = readFileSync(b, 'utf8');
  const logs = await watch(w, { listProcs: running(cliOf(2)) });
  assert.equal(names(a).accountUuid, ME);
  assert.equal(readFileSync(b, 'utf8'), beforeB);
  assert.deepEqual(readPending(w.ctx).map((e) => e.file), [b]);
  assert.ok(logs.some((l) => /waiter: rc-identity pending: .*fixed after its CLI closed/.test(l)));
  assert.ok(logs.some((l) => /waiter: identity pending: 1 fixed, 0 dropped, 1 still waiting/.test(l)));
  // the CLI of b closes; a new waiter's first poll fixes it
  await watch(w, { listProcs: running() });
  assert.equal(names(b).accountUuid, ME); assert.equal(readPending(w.ctx).length, 0);
});

test('P9 waiter, app quit: the waiter outlives the app and fixes the list while the app is down', async () => {
  const w = world(); const b = transcript(w, 2);
  writePending(w.ctx, [entry(w, b)]);
  const logs = await watch(w, { running: false, listProcs: running() });
  assert.equal(names(b).accountUuid, ME); assert.equal(readPending(w.ctx).length, 0);
  assert.ok(logs.some((l) => /fixed after its CLI closed/.test(l)));
});

test('P10 cadence: the process list is read on the waiter poll, at most once per pendingEveryMs; first look is immediate', async () => {
  const w = world(); const b = transcript(w, 2);
  writePending(w.ctx, [entry(w, b)]);
  const slow = counting(cliOf(2));
  await watch(w, { listProcs: slow, pendingEveryMs: 1e12 });
  assert.equal(slow.calls, 1);
  const fast = counting(cliOf(2));
  await watch(w, { listProcs: fast, pendingEveryMs: 0 });
  assert.ok(fast.calls >= 2, `read on the poll (${fast.calls})`);
  assert.equal(readPending(w.ctx).length, 1);
});

test('P11 off when rcIdentity is off; nothing happens without a pending file (no process list read)', async () => {
  const w = world(); const b = transcript(w, 2);
  writePending(w.ctx, [entry(w, b)]);
  const before = readFileSync(b, 'utf8');
  const lp = counting();
  await watch(w, { rcIdentity: { enabled: false, days: 30 }, listProcs: lp });
  assert.equal(lp.calls, 0); assert.equal(readFileSync(b, 'utf8'), before);
  const w2 = world(); transcript(w2, 2);
  const lp2 = counting();
  await watch(w2, { listProcs: lp2 });
  assert.equal(lp2.calls, 0);
});

test('P12 the waiter records at the switch and serves it later: switch-time pass skips the live CLI, the next waiter fixes it after it closes', async () => {
  const w = world(); const a = transcript(w, 1); const b = transcript(w, 2);
  await watch(w, { switchPass: true, listProcs: running(cliOf(2)), steps: 14 });
  assert.equal(names(a).accountUuid, ME);
  assert.equal(names(b).accountUuid, OLD);
  assert.equal(readPending(w.ctx).length, 1);
  await watch(w, { listProcs: running() });
  assert.equal(names(b).accountUuid, ME); assert.equal(readPending(w.ctx).length, 0);
});

/* ------------------------------------------------------------------ visibility */

test('P13 the Remote Control line says how many wait for their CLI to close; absent when none', () => {
  const base = { checked: true, switchAt: 'x', sweep: { ran: true, firstDoneAt: 'a', secondDoneAt: 'b' }, randomNamedCount: 0, randomNamed: [], queuedCount: 0, staleLeft: 0, spawnPending: 0, suppressedCount: 0 };
  assert.ok(!formatRcNames({ ...base, identityPending: 0 }).join('\n').includes('wait to be fixed'));
  assert.match(formatRcNames({ ...base, identityPending: 22 })[0], /22 conversation\(s\) wait to be fixed when their CLI closes/);
  assert.match(formatRcNames({ checked: false, identityPending: 3 })[0], /3 conversation\(s\) wait to be fixed/);
});

const CLI1 = '11111111-2222-4333-8444-555555555555';
function cliSetup() {
  const w = cworld();
  w.setApp({ running: true, signedIn: A, startedAtMs: 1 });
  const dir = join(w.home, '.claude', 'projects', 'P1'); mkdirSync(dir, { recursive: true });
  const tp = join(dir, `${CLI1}.jsonl`);
  writeFileSync(tp, ['{"type":"user"}', cred(OB, B), '{"type":"assistant"}'].join('\n') + '\n');
  const t = new Date(Date.now() - 86400_000); utimesSync(tp, t, t);
  return { w, tp };
}

test('P14 rc-identity --apply --json reports how many it added to the pending list; status --json and text show the count', () => {
  const { w, tp } = cliSetup();
  const before = readFileSync(tp, 'utf8');
  const dry = JSON.parse(w.run(['accounts', 'rc-identity', '--json'], { SESSION_SYNC_TEST_CLI_PROCS: JSON.stringify([{ pid: 9, ids: [CLI1] }]) }).stdout);
  assert.equal(dry.pendingAdded, 0); assert.equal(dry.running, 1);
  const r = w.run(['accounts', 'rc-identity', '--apply', '--json'], { SESSION_SYNC_TEST_CLI_PROCS: JSON.stringify([{ pid: 9, ids: [CLI1] }]) });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const j = JSON.parse(r.stdout);
  assert.equal(j.pendingAdded, 1); assert.equal(j.pending, 1); assert.equal(j.running, 1);
  assert.equal(readFileSync(tp, 'utf8'), before, 'the live CLI is untouched');
  const list = JSON.parse(readFileSync(join(w.acc, 'rc-identity-pending.json'), 'utf8'));
  assert.equal(list.entries.length, 1); assert.equal(list.entries[0].cli, CLI1); assert.equal(list.entries[0].acct, A); assert.equal(list.entries[0].org, OA);
  const txt = w.run(['accounts', 'rc-identity', '--apply'], { SESSION_SYNC_TEST_CLI_PROCS: JSON.stringify([{ pid: 9, ids: [CLI1] }]) }).stdout;
  assert.match(txt, /waiting in all/); assert.ok(!txt.includes(CLI1));
  const st = JSON.parse(w.run(['accounts', 'status', '--json']).stdout);
  assert.equal(st.rcNames.identityPending, 1);
  const stTxt = w.run(['accounts', 'status']).stdout;
  assert.match(stTxt, /1 conversation\(s\) wait to be fixed when their CLI closes/);
  // the CLI closes: the next pass (the waiter's job; here the command) fixes the file and the list empties
  const done = JSON.parse(w.run(['accounts', 'rc-identity', '--apply', '--json']).stdout);
  assert.equal(done.rewritten, 1); assert.equal(done.pending, 0);
  assert.equal(existsSync(join(w.acc, 'rc-identity-pending.json')), false);
});

test('P15 the ready report carries the count in its Remote Control line and in --json', () => {
  const { w } = cliSetup();
  const r0 = w.run(['accounts', 'rc-identity', '--apply', '--json'], { SESSION_SYNC_TEST_CLI_PROCS: JSON.stringify([{ pid: 9, ids: [CLI1] }]) });
  assert.equal(JSON.parse(r0.stdout).pendingAdded, 1);
  const r = w.run(['accounts', 'ready', '--to', B.slice(0, 8), '--json']);
  const j = JSON.parse(r.stdout);
  assert.equal(j.rc.identityPending, 1);
  const t = w.run(['accounts', 'ready', '--to', B.slice(0, 8)]).stdout;
  assert.match(t, /wait to be fixed when their CLI closes/);
});

test('P16 rewriteTranscript is untouched by the list (same statuses for the same inputs)', () => {
  const w = world(); const b = transcript(w, 2);
  const r = rewriteTranscript(b, { acct: ME, org: ORG }, { apply: true, live: new Set([cliOf(2)]), ctx: w.ctx, now: NOW });
  assert.equal(r.status, 'refused-live'); assert.equal(existsSync(pendingFile(w.ctx)), false, 'only the pass records');
});

test('P17 rc-repair --stop-cli drops its own pending entry (and leaves the others); a dry run and a refusal leave it listed', async () => {
  const { rcRepair } = await import('../lib/accounts/rcrepair.mjs');
  const w = world();
  const cli = cliOf(5);
  putRecord(addFolder(w.store, ME, ORG).path, 5, { title: 'S5', cliSessionId: cli, cwd: 'C:\\synthetic\\p5' });
  const dir = join(w.projects, 'C--synthetic-p5'); mkdirSync(dir, { recursive: true });
  const tp = join(dir, `${cli}.jsonl`);
  writeFileSync(tp, [JSON.stringify({ type: 'user', message: 'hi' }), cred(OLD_ORG, OLD), JSON.stringify({ type: 'bridge-session', sessionId: cli, bridgeSessionId: 'cse_x', noHistoryBackfill: true })].join('\n') + '\n');
  const other = transcript(w, 6);
  writePending(w.ctx, [entry(w, tp), entry(w, other)]);
  const st = { list: [{ pid: 77, ids: [cli], resume: [cli] }] };
  const seams = { listProcs: async () => st.list.map((p) => ({ ...p })), stopPids: (p) => { st.list = st.list.filter((x) => !p.includes(x.pid)); return p; } };
  const dry = await rcRepair(w.ctx, { id: cli, projects: w.projects, stopCli: true, dryRun: true, ...seams });
  assert.equal(dry.status, 'dry-run'); assert.equal(readPending(w.ctx).length, 2);
  const refused = await rcRepair(w.ctx, { id: cli, projects: w.projects, ...seams });   // CLI live, no --stop-cli
  assert.equal(refused.ok, false); assert.equal(readPending(w.ctx).length, 2);
  const r = await rcRepair(w.ctx, { id: cli, projects: w.projects, stopCli: true, ...seams });
  assert.equal(r.status, 'cleared');
  const left = readPending(w.ctx);
  assert.equal(left.length, 1); assert.equal(left[0].file, other);
  assert.equal(pendingCount(w.ctx, NOW), 1, 'the status count follows at once');
});

test('P18 the waiter look is rare by default: at most once every 5 minutes', async () => {
  const { PENDING_EVERY_MS } = await import('../lib/accounts/transcript-identity.mjs');
  assert.equal(PENDING_EVERY_MS, 5 * 60 * 1000);
});

test('P19 the accounts lock is held elsewhere: the look writes nothing, keeps the entry and the waiter goes on; the next look fixes it', async () => {
  const { withAccountsLock } = await import('../lib/accounts/state.mjs');
  const w = world(); const b = transcript(w, 2);
  writePending(w.ctx, [entry(w, b)]);
  const before = readFileSync(b, 'utf8');
  let release; const held = new Promise((r) => { release = r; });
  let entered; const inside = new Promise((r) => { entered = r; });
  const holder = withAccountsLock(w.ctx, async () => { entered(); await held; });
  await inside;
  try {
    const logs = await watch(w, { listProcs: running(), steps: 6 });
    assert.equal(readFileSync(b, 'utf8'), before, 'nothing written while another pass holds the lock');
    assert.equal(readPending(w.ctx).length, 1);
    assert.ok(!logs.some((l) => /identity pending failed/.test(l)));
  } finally { release(); await holder; }
  await watch(w, { listProcs: running(), steps: 6 });
  assert.equal(names(b).accountUuid, ME); assert.equal(readPending(w.ctx).length, 0);
});
