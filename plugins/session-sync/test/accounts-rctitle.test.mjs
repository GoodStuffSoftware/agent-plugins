/**
 * 0.9.10 (plan 4a): rcTitleStatus flags the Remote Control sessions whose last link was minted without history (the phone then shows a
 * message-derived title). The status carries the cause (foreign rows, history-suppression, pending) and whether a fix is queued; the
 * report line, the `ready` warning (never a NO-GO) and the `rc.titleSuspect` json field follow. Synthetic stores in temp folders only.
 */
import './sandbox-env.mjs';   // must stay the first import (guard: sandbox.test.mjs)
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, rmSync, statSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeRoot, addFolder, putRecord, uuid, setMtime } from './fixtures/store.mjs';
import { switchHistoryFile, markSuppressedCleared } from '../lib/accounts/rclinks.mjs';
import { rcTitleStatus, rcNameStatus, formatRcNames, titleSuspectLine, writeTurnEndRequest } from '../lib/accounts/rcrepair.mjs';
import { writePending } from '../lib/accounts/identity-pending.mjs';
import { runReady } from '../lib/accounts/ready.mjs';

const ME = '9697bf57-0000-4000-8000-0000000000a1';
const OLD = 'f237a702-0000-4000-8000-0000000000a2';
const ORG = uuid('f', 1);
const NOW = Date.now();
const SWITCH = NOW - 6 * 3600_000;
const iso = (ms) => new Date(ms).toISOString();
const AFTER = iso(SWITCH + 3600_000);
const noDashes = (t) => !new RegExp(`${String.fromCharCode(0x2014)}|${String.fromCharCode(0x2013)}`).test(t);

const roots = [];
afterEach(() => { for (const d of roots.splice(0)) try { rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } });

function world() {
  const r = makeRoot('rctitle');
  roots.push(r.root);
  writeFileSync(join(r.userData, 'config.json'), JSON.stringify({ lastKnownAccountUuid: ME }));
  const projects = join(r.root, 'projects');
  mkdirSync(projects, { recursive: true });
  const folder = addFolder(r.store, ME, ORG);
  r.ctx.platform = 'win32';
  r.ctx.rcLog = null;
  r.ctx.setNow(NOW);
  mkdirSync(r.acc, { recursive: true });
  writeFileSync(switchHistoryFile(r.ctx), JSON.stringify([{ at: iso(SWITCH - 30 * 86400_000), acct: OLD }, { at: iso(SWITCH), acct: ME }]));
  writeFileSync(join(r.userData, 'lockfile'), '');
  return { ...r, projects, folder, now: NOW };
}

const keyOf = (n) => `C:\\synthetic\\project-${n}`.replace(/[^a-zA-Z0-9]/g, '-');
const cli = (n) => uuid('d', n);
const sid = (n) => `local_${uuid('c', n)}`;
const bridge = (n, l, extra = {}) => JSON.stringify({ type: 'bridge-session', sessionId: cli(n), bridgeSessionId: l, lastSequenceNum: 7, ...extra });
const credRow = (org, acct) => JSON.stringify({ type: 'attachment', attachment: { type: 'credential_org', organizationUuid: org, accountUuid: acct } });

/** A session whose last link is `nhb` (minted without history) or healthy or cleared; `extra` lines go before the last link. */
function session(w, n, { last = 'nhb', extra = [], rec = {} } = {}) {
  putRecord(w.folder.path, n, { lastActivityAt: iso(NOW - 3600_000), title: `Desktop title ${n}`, remoteControlUserEnabled: true, bridgeSessionIds: [`session_${n}`], ...rec });
  mkdirSync(join(w.projects, keyOf(n)), { recursive: true });
  const lines = [JSON.stringify({ type: 'user', timestamp: AFTER, message: 'hello' }), ...extra];
  if (last === 'nhb') lines.push(bridge(n, `cse_nhb${n}`, { noHistoryBackfill: true }));
  else if (last === 'healthy') lines.push(bridge(n, `cse_ok${n}`));
  else if (last === 'cleared') lines.push(bridge(n, `cse_nhb${n}`, { noHistoryBackfill: true }), bridge(n, ''));
  const tp = join(w.projects, keyOf(n), `${cli(n)}.jsonl`);
  writeFileSync(tp, lines.join('\n') + '\n');
  setMtime(tp, NOW - 3600_000);
  return tp;
}
const opts = (w, extra = {}) => ({ projects: w.projects, now: NOW, ...extra });

test('T1 rcTitleStatus flags an eligible session whose last link is noHistoryBackfill; healthy, cleared, Remote Control off and archived ones are not flagged', () => {
  const w = world();
  session(w, 1);
  session(w, 2, { last: 'healthy' });
  session(w, 3, { last: 'cleared' });
  session(w, 4, { rec: { remoteControlUserEnabled: false, bridgeSessionIds: [] } });
  session(w, 5, { rec: { isArchived: true } });
  const t = rcTitleStatus(w.ctx, opts(w));
  assert.equal(t.checked, true);
  assert.deepEqual(t.suspects.map((s) => s.title), ['Desktop title 1']);
  assert.equal(t.suspects[0].title, 'Desktop title 1');
  assert.deepEqual(t.suspects[0].causes, []);
  assert.equal(t.suspects[0].queued, false);
});

test('T2 causes: foreign identity rows, a history-suppression row, a pending entry; a turn-end request counts as queued', () => {
  const w = world();
  session(w, 1, { extra: [credRow(uuid('e', 9), OLD)] });
  session(w, 2, { extra: [JSON.stringify({ type: 'history-suppression', sessionId: cli(2) })] });
  const tp3 = session(w, 3);
  session(w, 4);
  writePending(w.ctx, [{ file: tp3, cli: cli(3), acct: ME, org: ORG, at: NOW, days: 30, tries: 0, retryAt: 0 }]);
  writeTurnEndRequest(w.ctx, { cliSessionId: cli(4), session: sid(4), force: true, now: NOW });
  const by = Object.fromEntries(rcTitleStatus(w.ctx, opts(w)).suspects.map((s) => [s.title, s]));
  assert.deepEqual(by['Desktop title 1'].causes, ['foreignRows']);
  assert.deepEqual(by['Desktop title 2'].causes, ['historySuppression']);
  assert.deepEqual(by['Desktop title 3'].causes, ['pending']);
  assert.equal(by['Desktop title 3'].queued, true);
  assert.equal(by['Desktop title 4'].queued, true);
  assert.equal(by['Desktop title 1'].queued, false);
});

test('T3 rcTitleStatus is read only: no transcript, record or state file changes', () => {
  const w = world();
  const tp = session(w, 1, { extra: [credRow(uuid('e', 9), OLD)] });
  const before = readFileSync(tp, 'utf8'); const m = statSync(tp).mtimeMs;
  rcTitleStatus(w.ctx, opts(w));
  assert.equal(readFileSync(tp, 'utf8'), before);
  assert.equal(statSync(tp).mtimeMs, m);
});

test('T4 rcNameStatus carries titleSuspect and titleSuspectCount; formatRcNames prints the line with the desktop title, the cause and the queued state', async () => {
  const w = world();
  session(w, 1, { extra: [credRow(uuid('e', 9), OLD)] });
  const tp2 = session(w, 2);
  writePending(w.ctx, [{ file: tp2, cli: cli(2), acct: ME, org: ORG, at: NOW, days: 30, tries: 0, retryAt: 0 }]);
  const rc = await rcNameStatus(w.ctx, { ...opts(w), liveCliIds: () => new Set(), rcLog: null, sweepExpected: false });
  assert.equal(rc.titleSuspectCount, 2);
  assert.equal(rc.titleSuspect.length, 2);
  assert.equal(rc.attention, false, 'a title suspect alone is no attention flag');
  const lines = formatRcNames(rc).filter((l) => /title not from the session/.test(l));
  assert.equal(lines.length, 2);
  assert.ok(lines.some((l) => l.includes('Remote Control title not from the session: "Desktop title 2" (link minted without history; fix queued; cause: pending).')));
  assert.ok(lines.some((l) => l.includes('"Desktop title 1" (link minted without history; fix on the next repair pass; cause: foreignRows).')));
  assert.ok(lines.every(noDashes));
});

test('T5 formatRcNames caps the lines at 5 and counts the rest; no suspects, no line', () => {
  const t = (i) => ({ id: `s${i}`, title: `T${i}`, causes: [], queued: true });
  const base = { checked: true, switchAt: null, sweep: { ran: false }, randomNamed: [], randomNamedCount: 0, queuedCount: 0, staleLeft: 0, spawnPending: 0, suppressedCount: 0, identity: {}, identityPending: 0 };
  const many = formatRcNames({ ...base, titleSuspect: [1, 2, 3, 4, 5, 6, 7].map(t), titleSuspectCount: 7 });
  assert.equal(many.filter((l) => /title not from the session: /.test(l) && !/more session/.test(l)).length, 5);
  assert.ok(many.some((l) => /and 2 more session\(s\)/.test(l)));
  assert.equal(formatRcNames({ ...base, titleSuspect: [], titleSuspectCount: 0 }).some((l) => /title not from/.test(l)), false);
  assert.equal(titleSuspectLine({ id: 'abc', title: '', causes: [], queued: true }), 'Remote Control title not from the session: "abc" (link minted without history; fix queued).');
});

test('T6 accounts ready: a title suspect is the warning rc-title-suspect, never a blocking reason; rc.titleSuspect is in the json', async () => {
  const w = world();
  const other = addFolder(w.store, OLD, uuid('f', 2));
  putRecord(other.path, 90, { title: 'other account' });
  session(w, 1);
  const home = join(w.root, 'home');
  mkdirSync(home, { recursive: true });
  const deps = { app: () => ({ running: true, signedIn: ME, startedAtMs: 0 }), sleep: async () => {}, waitMs: 0 };
  const rcOpts = { projects: w.projects, rcLog: null, liveCliIds: () => new Set(), sweepExpected: false };
  const r = await runReady(w.ctx, { to: OLD, home, self: { path: join(w.root, 'self'), version: '0.9.10' }, rc: rcOpts, deps });
  assert.equal(r.rc.titleSuspect.length, 1);
  assert.equal(r.reasons.some((x) => x.code === 'rc-title-suspect'), false, 'not a blocking reason');
  const warn = (r.warnings ?? []).find((x) => x.code === 'rc-title-suspect');
  assert.ok(warn, 'a warning');
  assert.match(warn.text ?? warn.message ?? '', /"Desktop title 1"/);
});

test('T7 (review M1) a suppressed mint whose session already used its one ledger clear is not a suspect: counted apart, never promised a fix', () => {
  const w = world();
  session(w, 1);
  session(w, 2);
  markSuppressedCleared(w.ctx, cli(2), 'cse_earlier', NOW - 86400_000);
  const t = rcTitleStatus(w.ctx, opts(w));
  assert.deepEqual(t.suspects.map((s) => s.title), ['Desktop title 1']);
  assert.deepEqual(t.unfixable.map((u) => [u.title, u.why]), [['Desktop title 2', 'cleared-once']]);
});

test('T8 (review M1) a guarded link (not dated after the sign-in) is not a suspect either', () => {
  const w = world();
  const tp = session(w, 1);
  writeFileSync(tp, [JSON.stringify({ type: 'user', timestamp: iso(SWITCH - 86400_000), message: 'hello' }), bridge(1, 'cse_nhb1', { noHistoryBackfill: true })].join('\n') + '\n');
  setMtime(tp, SWITCH - 3600_000);
  const t = rcTitleStatus(w.ctx, opts(w));
  assert.equal(t.suspects.length, 0);
  assert.deepEqual(t.unfixable.map((u) => u.why), ['guarded']);
});

test('T9 (review M1) a session with a cause (foreign rows) stays a suspect even when its ledger clear was used: the rewrite pass still fixes it', () => {
  const w = world();
  session(w, 1, { extra: [credRow(uuid('e', 9), OLD)] });
  markSuppressedCleared(w.ctx, cli(1), 'cse_earlier', NOW - 86400_000);
  const t = rcTitleStatus(w.ctx, opts(w));
  assert.equal(t.suspects.length, 1);
  assert.equal(t.unfixable.length, 0);
});

test('T10 (review M1) rcNameStatus: an unfixable session adds a count and an honest line, no suspect; "fix on the next repair pass" never appears for it', async () => {
  const w = world();
  session(w, 1);
  markSuppressedCleared(w.ctx, cli(1), 'cse_earlier', NOW - 86400_000);
  const rc = await rcNameStatus(w.ctx, { ...opts(w), liveCliIds: () => new Set(), rcLog: null, sweepExpected: false });
  assert.equal(rc.titleSuspectCount, 0);
  assert.equal(rc.titleUnfixableCount, 1);
  const lines = formatRcNames(rc);
  assert.ok(lines.some((l) => /no automatic repair pass will clear/.test(l)));
  assert.equal(lines.some((l) => /fix on the next repair pass/.test(l)), false);
  assert.ok(lines.every(noDashes));
});

test('T11 (review M1) a session already counted under "Chat on <host>" (suppressed) is not warned a second time as a title suspect', async () => {
  const w = world();
  session(w, 1);
  const rc = await rcNameStatus(w.ctx, { ...opts(w), liveCliIds: () => new Set([cli(1)]), rcLog: null, sweepExpected: false });
  assert.equal(rc.suppressedCount, 1, 'counted as suppressed');
  assert.equal(rc.titleSuspectCount, 0, 'not repeated as a title suspect');
});
