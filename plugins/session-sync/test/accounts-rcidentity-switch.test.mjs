/**
 * 0.9.5: the waiter's switch-time identity pass (rcIdentityLook, accounts/rc-identity-done.json) and the config. Synthetic stores and transcripts in
 * temp folders only; the process list and the app state are injected: nothing starts PowerShell and nothing touches the live store.
 */
import './sandbox-env.mjs';   // must stay the first import (guard: sandbox.test.mjs)
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, unlinkSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { turnEndFile } from '../lib/accounts/rcrepair.mjs';
import { join } from 'node:path';
import { makeRoot, addFolder, putRecord, uuid, setMtime } from './fixtures/store.mjs';
import { switchHistoryFile } from '../lib/accounts/rclinks.mjs';
import { readIdentityDone, identityDoneFile } from '../lib/accounts/transcript-identity.mjs';
import { emptyState, saveState, resetMutations } from '../lib/accounts/state.mjs';
import { rcIdentitySettings, loadConfig } from '../lib/config.mjs';

const ME = '00000000-0000-4000-8000-0000000000a1';
const OLD = '00000000-0000-4000-8000-0000000000a2';
const ORG = uuid('f', 1);
const OLD_ORG = uuid('e', 1);
const SWITCH = Date.parse('2026-11-16T18:21:47Z');
const NOW = Date.parse('2026-11-18T15:00:00Z');
const DAY = 86400_000;
const iso = (ms) => new Date(ms).toISOString();
const cred = (org, acct) => JSON.stringify({ type: 'attachment', attachment: { type: 'credential_org', organizationUuid: org, accountUuid: acct } });

const roots = [];
afterEach(() => { for (const d of roots.splice(0)) try { rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } });

function world() {
  const r = makeRoot('rcid');
  roots.push(r.root);
  writeFileSync(join(r.userData, 'config.json'), JSON.stringify({ lastKnownAccountUuid: ME }));
  const projects = join(r.root, 'projects');
  mkdirSync(projects, { recursive: true });
  const folder = addFolder(r.store, ME, ORG);
  putRecord(folder.path, 1, { title: 'one' });
  r.ctx.platform = 'win32'; r.ctx.rcLog = null; r.ctx.setNow(NOW);
  mkdirSync(r.acc, { recursive: true });
  writeFileSync(switchHistoryFile(r.ctx), JSON.stringify([{ at: iso(SWITCH - 30 * DAY), acct: OLD }, { at: iso(SWITCH), acct: ME }]));
  return { ...r, projects, folder };
}
const cliOf = (n) => uuid('d', n);
function transcript(w, n, ageMs = 3600_000) {
  const dir = join(w.projects, `P${n}`); mkdirSync(dir, { recursive: true });
  const tp = join(dir, `${cliOf(n)}.jsonl`);
  writeFileSync(tp, [JSON.stringify({ type: 'user', message: 'hi' }), cred(OLD_ORG, OLD), JSON.stringify({ type: 'assistant', message: 'yo' })].join('\n') + '\n');
  setMtime(tp, NOW - ageMs);
  return tp;
}
const names = (tp) => JSON.parse(readFileSync(tp, 'utf8').split('\n')[1]).attachment;

async function watch(w, { rcIdentity, listProcs, steps = 12, idOpts = {} } = {}) {
  const { runWaiter } = await import('../lib/accounts/waiter.mjs');
  const appFile = join(w.root, 'app.json');
  writeFileSync(appFile, JSON.stringify({ running: true, signedIn: ME, startedAtMs: 1 }));
  process.env.SESSION_SYNC_TEST_APP_STATE = appFile;
  const st = emptyState(w.store);
  st.signed = { acct: ME, at: SWITCH, prev: OLD, cooling: {} };
  saveState(w.ctx, st);
  const logs = []; let t = 0; let sleeps = 0;
  try {
    await runWaiter(w.ctx, {
      watchLockfile: false, gapMs: 150, pollMs: 1, probeEveryMs: 1, watch: true, reason: 'watch', notify: () => {},
      clock: () => (t += 100),
      sleep: async () => { if (++sleeps >= steps) { try { unlinkSync(join(w.acc, 'waiter.claim')); } catch { /* gone */ } } },
      rcRestore: { enabled: false, days: 3, liveRelink: 'idle-only' }, rcOpts: { projects: w.projects, rcLog: null },
      sweepRecentMs: 30 * DAY, rcIdentity, rcIdentityOpts: { quietMs: 0, listProcs, projects: w.projects, ...idOpts }, log: (l) => logs.push(l),
    });
  } finally { delete process.env.SESSION_SYNC_TEST_APP_STATE; resetMutations(); }
  return logs;
}
const running = (...ids) => async () => ids.length ? [{ pid: 9, ids }] : [];

test('W1 a stopped conversation is rewritten, a running one is listed and left, the record is written once', async () => {
  const w = world(); const a = transcript(w, 1); const b = transcript(w, 2);
  const before = readFileSync(b, 'utf8');
  await watch(w, { rcIdentity: { enabled: true, days: 30 }, listProcs: running(cliOf(2)) });
  assert.equal(names(a).organizationUuid, ORG); assert.equal(names(a).accountUuid, ME);
  assert.equal(readFileSync(b, 'utf8'), before, 'the running CLI is not touched');
  const d = readIdentityDone(w.ctx);
  assert.equal(d.acct, ME); assert.equal(d.changedFiles, 1); assert.equal(d.changed, 1); assert.equal(d.failed, 0);
  assert.deepEqual(d.running, [{ cli: cliOf(2).slice(0, 8), rows: 1 }]);
  const firstDone = d.doneAt;
  // the record decides: a second watcher does not run the pass again (same doneAt) ...
  await watch(w, { rcIdentity: { enabled: true, days: 30 }, listProcs: running() });
  assert.equal(readIdentityDone(w.ctx).doneAt, firstDone);
  // ... but 0.9.7: the conversation the pass left (its CLI was running) is on the pending list, so the stopped one is fixed by the waiter's first look
  assert.notEqual(readFileSync(b, 'utf8'), before);
  assert.equal(names(b).organizationUuid, ORG); assert.equal(names(b).accountUuid, ME);
});

test('W2 disabled (or no setting): nothing is rewritten and no record is written', async () => {
  for (const cfg of [{ enabled: false, days: 30 }, undefined, false]) {
    const w = world(); const a = transcript(w, 1); const before = readFileSync(a, 'utf8');
    await watch(w, { rcIdentity: cfg, listProcs: running() });
    assert.equal(readFileSync(a, 'utf8'), before);
    assert.equal(existsSync(identityDoneFile(w.ctx)), false);
  }
});

test('W3 an unreadable process list writes nothing and leaves no done record', async () => {
  const w = world(); const a = transcript(w, 1); const before = readFileSync(a, 'utf8');
  const logs = await watch(w, { rcIdentity: { enabled: true, days: 30 }, listProcs: async () => null });
  assert.equal(readFileSync(a, 'utf8'), before);
  assert.equal(readIdentityDone(w.ctx), null);
  assert.ok(logs.some((l) => /identity pass incomplete/.test(l)));
});

test('W4 a transcript older than the window is left alone', async () => {
  const w = world(); const old = transcript(w, 1, 40 * DAY); const fresh = transcript(w, 2);
  const before = readFileSync(old, 'utf8');
  await watch(w, { rcIdentity: { enabled: true, days: 30 }, listProcs: running() });
  assert.equal(readFileSync(old, 'utf8'), before);
  assert.equal(names(fresh).accountUuid, ME);
});

test('W5 rcIdentitySettings: defaults, bounds, off switch', () => {
  assert.deepEqual(rcIdentitySettings({}), { enabled: true, days: 30 });
  assert.deepEqual(rcIdentitySettings({ rcIdentity: { enabled: false, days: 7 } }), { enabled: false, days: 7 });
  assert.equal(rcIdentitySettings({ rcIdentity: { days: 0 } }).days, 30);
  assert.equal(rcIdentitySettings({ rcIdentity: { days: 400 } }).days, 30);
  assert.equal(rcIdentitySettings({ rcIdentity: { days: 12.9 } }).days, 12);
  assert.equal(typeof loadConfig, 'function');
});

test('W6 the Remote Control status line shows rewritten conversations and running CLIs left', async () => {
  const { formatRcNames } = await import('../lib/accounts/rcrepair.mjs');
  const base = { checked: true, switchAt: 'x', sweep: { ran: true, firstDoneAt: 'a', secondDoneAt: 'b' }, randomNamedCount: 0, randomNamed: [], queuedCount: 0, staleLeft: 0, spawnPending: 0, suppressedCount: 0 };
  assert.ok(!formatRcNames(base).join('\n').includes('conversation identity'));
  const txt = formatRcNames({ ...base, identity: { ran: true, rewritten: 4, running: 2 } }).join('\n');
  assert.match(txt, /4 conversation\(s\) rewritten, 2 running CLI\(s\) left/);
});

const hsRow = (cause, extra = {}) => JSON.stringify({ type: 'history-suppression', sessionId: 'x', cause, ts: 1, ...extra });

test('W7 0.9.6 the switch-time pass also deletes history-suppression rows (stopped conversation only)', async () => {
  const w = world(); const a = transcript(w, 1); const b = transcript(w, 2);
  const withHs = (tp) => writeFileSync(tp, [JSON.stringify({ type: 'user', message: 'hi' }), hsRow('restored_owner_mismatch', { vetoedAgainstAccountUuid: OLD }), hsRow('migration'), JSON.stringify({ type: 'assistant', message: 'yo' })].join('\n') + '\n');
  withHs(a); withHs(b); setMtime(a, NOW - 3600_000); setMtime(b, NOW - 3600_000);
  const beforeB = readFileSync(b, 'utf8');
  await watch(w, { rcIdentity: { enabled: true, days: 30 }, listProcs: running(cliOf(2)) });
  assert.equal(readFileSync(a, 'utf8'), [JSON.stringify({ type: 'user', message: 'hi' }), JSON.stringify({ type: 'assistant', message: 'yo' })].join('\n') + '\n');
  assert.equal(readFileSync(b, 'utf8'), beforeB, 'the running CLI is not touched');
  const d = readIdentityDone(w.ctx);
  assert.equal(d.changedFiles, 1); assert.equal(d.hsRows, 2);
});

test('W8 0.9.6 the switch-time pass forwards the write seams: a refused rename falls back to an in-place write', async () => {
  const w = world(); const a = transcript(w, 1);
  writeFileSync(a, [JSON.stringify({ type: 'user', message: 'hi' }), hsRow('migration'), cred(OLD_ORG, OLD)].join('\n') + '\n'); setMtime(a, NOW - 3600_000);
  await watch(w, { rcIdentity: { enabled: true, days: 30 }, listProcs: running(), idOpts: { writeSeams: { renameFn: () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); }, sleepFn: () => {} } } });
  const lines = readFileSync(a, 'utf8').split('\n');
  assert.equal(lines.length, 3); assert.ok(!readFileSync(a, 'utf8').includes('history-suppression'));
  assert.equal(JSON.parse(lines[1]).attachment.organizationUuid, ORG);
  assert.equal(readIdentityDone(w.ctx).changedFiles, 1);
});

test('W9 (0.9.10) a live CLI whose session has Remote Control on also gets a turn-end request (forced); one with it off, or no record, or a stopped one, does not', async () => {
  const w = world();
  putRecord(w.folder.path, 2, { title: 'two', remoteControlUserEnabled: true });
  putRecord(w.folder.path, 3, { title: 'three', remoteControlUserEnabled: false });
  transcript(w, 2); transcript(w, 3); transcript(w, 4); const t5 = transcript(w, 5);
  putRecord(w.folder.path, 5, { title: 'five', remoteControlUserEnabled: true });
  await watch(w, { rcIdentity: { enabled: true, days: 30 }, listProcs: running(cliOf(2), cliOf(3), cliOf(4)) });
  assert.ok(existsSync(turnEndFile(w.ctx, cliOf(2))), 'live, RC on: queued');
  const req = JSON.parse(readFileSync(turnEndFile(w.ctx, cliOf(2)), 'utf8'));
  assert.equal(req.cliSessionId, cliOf(2));
  assert.equal(req.session, 'local_' + uuid('c', 2));
  assert.equal(req.force, true);
  assert.equal(existsSync(turnEndFile(w.ctx, cliOf(3))), false, 'RC off: not queued');
  assert.equal(existsSync(turnEndFile(w.ctx, cliOf(4))), false, 'no record: not queued');
  assert.equal(existsSync(turnEndFile(w.ctx, cliOf(5))), false, 'no live CLI (rewritten instead): not queued');
  assert.equal(names(t5).organizationUuid, ORG);
});

test('W10 (review M2) a second identity pass leaves an existing turn-end request untouched (not reset, not made forced)', async () => {
  const w = world();
  putRecord(w.folder.path, 2, { title: 'two', remoteControlUserEnabled: true });
  transcript(w, 2);
  const f = turnEndFile(w.ctx, cliOf(2));
  mkdirSync(join(f, '..'), { recursive: true });
  const mine = { v: 1, cliSessionId: cliOf(2), session: 'local_' + uuid('c', 2), force: false, at: NOW - 5000, launches: 2, launchedAt: NOW - 4000, waiterTries: 3 };
  writeFileSync(f, JSON.stringify(mine));
  await watch(w, { rcIdentity: { enabled: true, days: 30 }, listProcs: running(cliOf(2)) });
  assert.deepEqual(JSON.parse(readFileSync(f, 'utf8')), mine);
});
