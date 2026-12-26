/**
 * 0.9.3: a link minted with `noHistoryBackfill` right after the sign-in (claude.ai shows "Chat on <host>" and hides the earlier messages) is
 * detected and reported, never cleared; the status line and the attention flag say so; `accounts ready` warns without a NO-GO; the wake notice
 * gives the tray-quit line only for relinks the quit would clear, and drops the Windows wording after the app's own update relaunch.
 * Synthetic stores and transcripts in temp folders only; `liveCliIds`, `now`, the app log and the CLI folder are injected.
 */
import './sandbox-env.mjs';   // must stay the first import: a run without --import must still never touch ~/.claude/session-sync (guard: sandbox.test.mjs)
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, appendFileSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeRoot, addFolder, putRecord, uuid, setMtime, treeHashes } from './fixtures/store.mjs';
import { lastBridgeEntry, liveRelinkCandidates, liveRelinkPass, suppressedMint, checkRelinkOwed, decideWake, wakeInstruction, stopWasUpdateRelaunch, RELINK_OWED_TEXT, RELINK_OWED_TEXT_UPDATE, relinkOwedFile, RC_DEFAULTS } from '../lib/accounts/rcrestore.mjs';
import { switchHistoryFile, makeForeign, markLinksForgotten } from '../lib/accounts/rclinks.mjs';
import { rcNameStatus, formatRcNames, appCliVersion, suppressedText } from '../lib/accounts/rcrepair.mjs';
import { runReady } from '../lib/accounts/ready.mjs';
import { lockStartedAtMs } from '../lib/accounts/appstate.mjs';

const ME = '9697bf57-0000-4000-8000-0000000000a1';
const OLD = 'f237a702-0000-4000-8000-0000000000a2';
const ORG = uuid('f', 1);
const NOW = Date.now();
const SWITCH = NOW - 6 * 3600_000;
const DAY = 86400_000;
const iso = (ms) => new Date(ms).toISOString();
const AFTER = iso(SWITCH + 3600_000);        // minted after the sign-in
const BEFORE = iso(SWITCH - 3 * DAY);        // minted before it
const CLEAR = (c) => `{"type":"bridge-session","sessionId":"${c}","bridgeSessionId":"","lastSequenceNum":0}`;
const noDashes = (t) => !new RegExp(`${String.fromCharCode(0x2014)}|${String.fromCharCode(0x2013)}`).test(t);

const roots = [];
afterEach(() => { for (const d of roots.splice(0)) try { rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } });

function world() {
  const r = makeRoot('supp');
  roots.push(r.root);
  writeFileSync(join(r.userData, 'config.json'), JSON.stringify({ lastKnownAccountUuid: ME }));
  const projects = join(r.root, 'projects');
  mkdirSync(projects, { recursive: true });
  const folder = addFolder(r.store, ME, ORG);
  r.ctx.platform = 'win32';
  r.ctx.rcLog = null;
  r.ctx.setNow(NOW);
  mkdirSync(r.acc, { recursive: true });
  writeFileSync(switchHistoryFile(r.ctx), JSON.stringify([{ at: iso(SWITCH - 30 * DAY), acct: OLD }, { at: iso(SWITCH), acct: ME }]));
  writeFileSync(join(r.userData, 'lockfile'), '');
  return { ...r, projects, folder, now: NOW };
}

const keyOf = (n) => `C:\\synthetic\\project-${n}`.replace(/[^a-zA-Z0-9]/g, '-');
const cli = (n) => uuid('d', n);
const sid = (n) => `local_${uuid('c', n)}`;

/**
 * A session. `shape`: 'first' (the nhb link is the first link), 'afterClear' (a link, our clear line, then the nhb link: the real case),
 * 'bounce' (a different non-empty link, then the nhb link: a gone-bounce), 'suppressionLine' (as afterClear plus a history-suppression line),
 * 'plain' (a titled link, no nhb). `at` dates the lines.
 */
function session(w, n, { shape = 'afterClear', at = AFTER, rec = {}, link = `cse_nhb${n}`, later = true } = {}) {
  putRecord(w.folder.path, n, { lastActivityAt: iso(NOW - 3600_000), title: `Session ${n}`, remoteControlUserEnabled: true, bridgeSessionIds: [`session_${n}`], ...rec });
  mkdirSync(join(w.projects, keyOf(n)), { recursive: true });
  const b = (l, extra = {}) => JSON.stringify({ type: 'bridge-session', sessionId: cli(n), bridgeSessionId: l, lastSequenceNum: 7, ownerAccountUuid: shape === 'plain' ? ME : OLD, ownerOrganizationUuid: ORG, ...extra });   // a healthy titled link carries the loaded account's owner (0.13.0)
  const lines = [JSON.stringify({ type: 'user', timestamp: at, message: 'hello' }), JSON.stringify({ type: 'assistant', timestamp: at, message: 'hi' })];
  if (shape === 'afterClear' || shape === 'suppressionLine') lines.push(b('cse_old'), CLEAR(cli(n)));
  if (shape === 'bounce') lines.push(b('cse_prev'));
  if (shape === 'suppressionLine') lines.push(JSON.stringify({ type: 'history-suppression', sessionId: cli(n) }));
  lines.push(shape === 'plain' ? b(link) : b(link, { noHistoryBackfill: true }));
  if (later) lines.push(JSON.stringify({ type: 'assistant', timestamp: iso(Date.parse(at) + 60_000), message: 'later' }));
  const tp = join(w.projects, keyOf(n), `${cli(n)}.jsonl`);
  writeFileSync(tp, lines.join('\n') + '\n');
  setMtime(tp, NOW - 3600_000);
  return tp;
}

const opts = (w, extra = {}) => ({ projects: w.projects, rcLog: null, now: NOW, ...extra });
const liveAll = (...ns) => () => new Set(ns.map(cli));
// 0.13.0: a suppressed mint is first a hiddenNext candidate (the mark); suppressedMint is what is left once the once-per-sign-in guard has refused the other. This marks the guard for those chats.
const guardOn = (w, ...ns) => { const signInAt = liveRelinkCandidates(w.ctx, opts(w)).foreignCheck.signInStart ?? null; for (const n of ns) markLinksForgotten(w.ctx, cli(n), { atMs: NOW, signInAt, why: 'mark' }); };

function shapes() {
  const w = world();
  session(w, 1, { shape: 'afterClear' });                        // suppressed
  session(w, 2, { shape: 'first' });                             // suppressed
  session(w, 3, { shape: 'bounce' });                            // a gone-bounce: the old rule
  session(w, 4, { shape: 'suppressionLine' });                   // the CLI says it suppressed history on purpose
  session(w, 5, { shape: 'afterClear', at: BEFORE });            // minted before the sign-in
  session(w, 6, { shape: 'plain', link: 'cse_titled6' });        // an ordinary titled link
  return w;
}

test('U1 liveRelinkCandidates: a link minted after the sign-in with noHistoryBackfill and no different link before it is reported as suppressed, never a candidate', () => {
  const w = shapes();
  const c = liveRelinkCandidates(w.ctx, opts(w));
  assert.deepEqual(c.suppressed.map((x) => x.id).sort(), [sid(1), sid(2)].sort());
  assert.ok(c.suppressed.every((x) => x.owner === OLD && Number.isFinite(x.at) && x.at >= SWITCH));
  // 0.13.0: the mark hides the next link's history: a hiddenNext candidate (once per sign-in); 0.9.10's suppressedMint is what the guard leaves
  assert.deepEqual(c.candidates.filter((x) => [sid(1), sid(2)].includes(x.id)).map((x) => [x.why, x.hw]), [['hiddenNext', 'mark'], ['hiddenNext', 'mark']]);
  guardOn(w, 1, 2);
  assert.deepEqual(liveRelinkCandidates(w.ctx, opts(w)).candidates.filter((x) => [sid(1), sid(2)].includes(x.id)), [], 'once the guard refused: not a candidate (the same guard stops suppressedMint)');
  assert.ok(c.guarded >= 0);
});

test('U2 the old gone-bounce, the history-suppression line, a pre-switch link and a titled link stay as they were (not suppressed)', async () => {
  const w = shapes();
  const c = liveRelinkCandidates(w.ctx, opts(w));
  for (const n of [3, 4, 6]) assert.equal(c.suppressed.some((x) => x.id === sid(n)), false, `session ${n}`);
  assert.equal(c.suppressed.some((x) => x.id === sid(5)), false, 'minted before the sign-in');
  const r = await liveRelinkPass(w.ctx, { ...opts(w), settings: RC_DEFAULTS, dryRun: true, switchSweep: true, liveCliIds: liveAll(1, 2, 3, 4, 5, 6) });
  assert.deepEqual(r.bounced.map((b) => b.cliSessionId), [cli(3)], 'the gone-bounce is still a bounce');
  assert.deepEqual(r.suppressed.map((b) => b.cliSessionId).sort(), [cli(1), cli(2)].sort());
});

test('U3 liveRelinkPass: only idle sessions with a live CLI count; a mid-turn one, one with no CLI, and the session the hook runs in do not; nothing is written', async () => {
  const w = world();
  session(w, 1); session(w, 2, { rec: { isRunning: true } }); session(w, 3); session(w, 4);
  const before = treeHashes(w.root);
  const r = await liveRelinkPass(w.ctx, { ...opts(w), settings: RC_DEFAULTS, dryRun: true, switchSweep: true, hookCliSessionId: cli(4), liveCliIds: liveAll(1, 2, 4) });
  assert.deepEqual(r.suppressed.map((b) => b.cliSessionId), [cli(1)]);
  assert.equal(r.candidates, 3, 'sessions 1, 2 and 3 are candidates; 4 is the hook session');
  assert.deepEqual(treeHashes(w.root), before);
  const real = await liveRelinkPass(w.ctx, { ...opts(w), settings: RC_DEFAULTS, switchSweep: true, liveCliIds: liveAll(1) });
  assert.deepEqual(real.cleared.map((c) => c.cliSessionId).sort(), [cli(3), cli(4)].sort(), '0.9.10: the ones with no CLI are cleared (once); the live one never, the mid-turn one neither');
  const only = (h) => Object.fromEntries(Object.entries(h).filter(([k]) => k.startsWith('projects/')));
  const nowH = only(treeHashes(w.root)); const was = only(before);
  const changed = Object.keys(was).filter((k) => was[k] !== nowH[k]).sort();
  assert.deepEqual(changed.map((k) => k.match(/project-(\d)/)[1]), ['3', '4'], 'only the two cleared transcripts were written');
  const none = await liveRelinkPass(w.ctx, { ...opts(w), settings: RC_DEFAULTS, dryRun: true, switchSweep: true, liveCliIds: () => null });
  assert.deepEqual(none.suppressed, [], 'an unknown process list reports nothing');
});

test('U4 no switch known: nothing is called suppressed', () => {
  const w = world();
  rmSync(switchHistoryFile(w.ctx));
  session(w, 1);
  const c = liveRelinkCandidates(w.ctx, opts(w));
  assert.deepEqual(c.suppressed, []);
  const fc = makeForeign(w.ctx, ME, { projects: w.projects, rcLog: null });
  assert.equal(suppressedMint(join(w.projects, keyOf(1), `${cli(1)}.jsonl`), { bridgeSessionId: 'cse_nhb1', noHistoryBackfill: true }, undefined, fc), null);
});

function cliDir(w, names = ['2.1.339', '2.1.341', '2.1.40', 'junk'], sub = 'claude-code') {
  const d = join(w.root, sub);
  for (const n of names) mkdirSync(join(d, n), { recursive: true });
  return d;
}
const status = (w, extra = {}) => rcNameStatus(w.ctx, { ...opts(w), liveCliIds: liveAll(1, 2, 3, 4, 5, 6), now: NOW, cliDir: cliDir(w), host: 'DESK', sweepExpected: false, ...extra });

test('U5 rcNameStatus and formatRcNames: the suppressed count, the owner (8 chars), the newest CLI folder and the host in one line; attention is set; read only', async () => {
  const w = shapes();
  const before = treeHashes(w.root);
  const rc = await status(w);
  assert.equal(rc.suppressedCount, 2);
  assert.equal(rc.suppressedOwner, OLD.slice(0, 8));
  assert.equal(rc.cliVersion, '2.1.341');
  assert.equal(rc.host, 'DESK');
  assert.equal(rc.attention, true);
  assert.equal(rc.sweepAttention, false, 'a suppressed mint is not a missing sweep');
  assert.match(rc.attentionWhy, /Chat on DESK/);
  const text = formatRcNames(rc).join('\n');
  assert.match(text, /2 session\(s\) connected as "Chat on DESK" with history hidden; link owner f237a702, loaded account 9697bf57; app CLI 2.1.341\./);
  assert.equal(/needs attention/.test(text), false, 'no rc-sweep advice for it');
  assert.ok(noDashes(text));
  assert.deepEqual(treeHashes(w.root), before);
});

test('U6 no suppressed session: no extra line, no attention from it; a missing CLI folder reads as unknown', async () => {
  const w = world();
  session(w, 1, { shape: 'plain', link: 'cse_t1' });
  const rc = await status(w);
  assert.equal(rc.suppressedCount, 0);
  assert.equal(rc.cliVersion, null);
  assert.equal(formatRcNames(rc).some((l) => /Chat on/.test(l)), false);
  assert.equal(appCliVersion({ userData: join(w.root, 'nowhere') }), null);
  assert.equal(appCliVersion({}, {}), null);
  assert.equal(appCliVersion({ userData: w.root }, { dir: cliDir(w, ['2.1.9', '2.1.10'], 'cc2') }), '2.1.10', 'numeric, not text, order');
  const same = suppressedText({ suppressedCount: 1, suppressedOwner: ME.slice(0, 8), acct: ME.slice(0, 8), host: 'H', cliVersion: null });
  assert.match(same, /link owner 9697bf57; app CLI unknown/);
});

test('U7 accounts ready: the suppressed sessions are a warning (rc-names-suppressed), never a NO-GO reason; a missing sweep still is', async () => {
  const w = shapes();
  const other = addFolder(w.store, OLD, uuid('f', 2));
  putRecord(other.path, 90, { title: 'other account' });
  const home = join(w.root, 'home');
  mkdirSync(home, { recursive: true });
  const deps = { app: () => ({ running: true, signedIn: ME, startedAtMs: 0 }), sleep: async () => {}, waitMs: 0 };
  const rcOpts = { projects: w.projects, rcLog: null, liveCliIds: liveAll(1, 2), cliDir: cliDir(w), host: 'DESK', sweepExpected: false };
  w.ctx.setNow(NOW);
  const r = await runReady(w.ctx, { to: OLD, home, self: { path: join(w.root, 'self'), version: '0.9.3' }, rc: rcOpts, deps });
  assert.equal(r.rc.suppressedCount, 2);
  assert.equal(r.reasons.some((x) => x.code === 'rc-names-suppressed'), false, 'not a blocking reason');
  assert.ok((r.warnings ?? []).some((x) => x.code === 'rc-names-suppressed' && /Chat on DESK/.test(x.text ?? x.message ?? '')), 'a warning');
  const stub = { ...deps, rcNames: async () => ({ checked: true, attention: true, sweepAttention: true, sweepWhy: 'no switch sweep has run for the current sign-in', attentionWhy: 'x', suppressedCount: 0, sweep: {} }) };
  const r2 = await runReady(w.ctx, { to: OLD, home, self: { path: join(w.root, 'self'), version: '0.9.3' }, deps: stub });
  assert.ok(r2.reasons.some((x) => x.code === 'rc-sweep-missing'));
});

/* ------------------------------------------------------------------ the wake notice */

const put = (w, n, over = {}) => putRecord(w.folder.path, n, { lastActivityAt: iso(w.now - 60_000), ...over });
const decide = (w, n, extra = {}) => decideWake(w.ctx, { settings: RC_DEFAULTS, sessionId: cli(n), now: w.now, projects: w.projects, liveCliIds: () => new Set(), freeMem: 16 * 1024 ** 3, rcLog: null, ...extra });   // 0.13.0: async; the seams keep it off the process list and the machine's memory
const tpOf = (w, n) => join(w.projects, keyOf(n), `${cli(n)}.jsonl`);

test('W1 a quit-fixable relink (a gone-bounce minted before the sign-in) is owed: the tray line, with the Windows wording', async () => {
  const w = world();
  put(w, 1, { cliSessionId: cli(1) });
  session(w, 1, { shape: 'bounce', at: BEFORE, rec: { cliSessionId: cli(1) } });
  const d = await decide(w, 1, { appLog: join(w.root, 'no-such.log') });
  assert.equal(d.relinkOwed, 1);
  assert.ok(d.text.includes(RELINK_OWED_TEXT));
  assert.match(d.text, /not a Windows restart/);
});

test('W2 a suppressed mint is never owed (clearing it does not help): no tray line, no owed record', async () => {
  const w = world();
  put(w, 1, { cliSessionId: cli(1) }); put(w, 2, { cliSessionId: cli(2) });
  session(w, 1, { shape: 'afterClear', at: AFTER, rec: { cliSessionId: cli(1) } });
  session(w, 2, { shape: 'afterClear', at: BEFORE, rec: { cliSessionId: cli(2) } });   // dated before the sign-in: foreign/stale by the dating, same shape
  const d = await decide(w, 1, { appLog: join(w.root, 'no-such.log') });
  assert.equal(d.act, true);
  assert.equal(d.relinkOwed, undefined);
  assert.equal(d.text.includes(RELINK_OWED_TEXT), false);
  assert.equal(/tray icon/.test(d.text), false);
  assert.equal(existsSync(relinkOwedFile(w.ctx)), false);
  assert.equal(checkRelinkOwed(w.ctx, { startedAt: lockStartedAtMs(w.ctx), acct: ME, now: w.now, projects: w.projects }), null);
});

test('W3 a mix: only the quit-fixable relinks are counted (a gone-bounce minted after the sign-in is one)', () => {
  const w = world();
  put(w, 1, { cliSessionId: cli(1) }); put(w, 2, { cliSessionId: cli(2) });
  session(w, 1, { shape: 'bounce', at: AFTER, rec: { cliSessionId: cli(1) } });
  session(w, 2, { shape: 'afterClear', at: AFTER, rec: { cliSessionId: cli(2) } });
  const o = checkRelinkOwed(w.ctx, { startedAt: lockStartedAtMs(w.ctx), acct: ME, now: w.now, projects: w.projects });
  assert.equal(o?.count, 1);
});

function localTs(ms) {
  const d = new Date(ms); const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

test('W4 after the app\'s own update relaunch the notice drops the Windows wording; an unrelated or distant log line does not', async () => {
  const w = world();
  put(w, 1, { cliSessionId: cli(1) });
  session(w, 1, { shape: 'bounce', at: BEFORE, rec: { cliSessionId: cli(1) } });
  const run = lockStartedAtMs(w.ctx);
  const log = join(w.root, 'main.log');
  writeFileSync(log, `${localTs(run - 60_000)} [info] stealth-relaunch: Version changed since the last launch (2.1.339 -> 2.1.341)\n`);
  assert.equal(stopWasUpdateRelaunch(log, run), true);
  const d = await decide(w, 1, { appLog: log });
  assert.equal(d.relinkOwed, 1);
  assert.ok(d.text.includes(RELINK_OWED_TEXT_UPDATE));
  assert.match(d.text, /after the app update/);
  assert.equal(/Windows restart/.test(d.text), false);
  assert.match(d.text, /tray icon/);
  assert.ok(noDashes(RELINK_OWED_TEXT_UPDATE));
  assert.equal(RELINK_OWED_TEXT_UPDATE.split(/[.!?]\s/).length, 1);
  writeFileSync(log, `${localTs(run - 3 * 3600_000)} [info] stealth-relaunch: Version changed since the last launch\n${localTs(run)} [info] something else\n`);
  assert.equal(stopWasUpdateRelaunch(log, run), false, 'a relaunch hours earlier is another stop');
  assert.equal(stopWasUpdateRelaunch(join(w.root, 'missing.log'), run), false);
  assert.match(wakeInstruction({ relinkOwed: true, updateRelaunch: true }), /after the app update/);
  assert.match(wakeInstruction({ relinkOwed: true }), /not a Windows restart/);
  assert.equal(/tray icon/.test(wakeInstruction({ updateRelaunch: true })), false, 'no line when nothing is owed');
});

test('W4b the update relaunch line is read in both forms: "stealth-relaunch:" and app 20 "[stealth-relaunch]"', () => {
  const w = world();
  const run = Date.parse('2026-11-17T09:00:00');
  const log = join(w.root, 'main.log');
  for (const tag of ['stealth-relaunch:', '[stealth-relaunch]']) {
    writeFileSync(log, `${localTs(run - 60_000)} [info] ${tag} Version changed since the last launch (2.1.339 -> 2.1.341)\n`);
    assert.equal(stopWasUpdateRelaunch(log, run), true, tag);
  }
  writeFileSync(log, `${localTs(run - 60_000)} [info] [stealth-relaunch] Version unchanged\n`);
  assert.equal(stopWasUpdateRelaunch(log, run), false);
});

test('U8 the idle real shape: messages before the sign-in, old link, clear line, nhb link, nothing after it; only the file time is after the sign-in', () => {
  const w = world();
  session(w, 1, { shape: 'afterClear', at: BEFORE, later: false });   // mtime NOW - 1h, after the sign-in
  session(w, 2, { shape: 'afterClear', at: BEFORE, later: true });    // a pre-sign-in line follows the link: judged as before
  setMtime(join(w.projects, keyOf(2), `${cli(2)}.jsonl`), SWITCH - DAY);
  const c = liveRelinkCandidates(w.ctx, opts(w));
  assert.deepEqual(c.suppressed.map((x) => x.id), [sid(1)]);
  assert.ok(c.suppressed[0].at >= SWITCH);
});

test('U9 an untouched-since-before-the-sign-in link is not suppressed; a post-sign-in idle one is reported by the live pass', async () => {
  const w = world();
  session(w, 1, { shape: 'afterClear', at: BEFORE, later: false });
  setMtime(join(w.projects, keyOf(1), `${cli(1)}.jsonl`), SWITCH - DAY);
  assert.equal(liveRelinkCandidates(w.ctx, opts(w)).suppressed.length, 0);
  session(w, 2, { shape: 'afterClear', at: AFTER, later: false });
  const r = await liveRelinkPass(w.ctx, { ...opts(w), settings: RC_DEFAULTS, dryRun: true, switchSweep: true, liveCliIds: liveAll(1, 2) });
  assert.deepEqual(r.suppressed.map((b) => b.cliSessionId), [cli(2)]);
});

/* ------------------------------------------------------------------ 0.9.10: a suppressed mint is cleared once, when the transcript names no other sign-in */

const credRow = (org, acct) => JSON.stringify({ type: 'attachment', attachment: { type: 'credential_org', organizationUuid: org, accountUuid: acct } });
const noTitle = (t) => t.replace(/\{"type":"(?:custom-title|agent-name)"[^\n]*?\}\r?\n/g, '');

test('U10 a suppressed mint is a hiddenNext candidate (0.13.0): the link rows become clear rows in place and foreign identity rows are fixed in the same write, with the title rows; a live CLI is never touched', async () => {
  const w = world();
  const withRows = session(w, 1);
  appendFileSync(withRows, credRow(uuid('e', 9), OLD) + '\n');
  setMtime(withRows, NOW - 3600_000);
  const clean = session(w, 2);
  const live = session(w, 3);
  const c = liveRelinkCandidates(w.ctx, opts(w));
  assert.deepEqual(c.candidates.map((x) => [x.id, x.why]).sort(), [[sid(1), 'hiddenNext'], [sid(2), 'hiddenNext'], [sid(3), 'hiddenNext']], 'the foreign identity rows no longer keep a chat out: the rewrite fixes them too');
  assert.equal(c.suppressed.length, 3, 'all three are still reported as suppressed');
  const before2 = readFileSync(clean, 'utf8');
  const r = await liveRelinkPass(w.ctx, { ...opts(w), settings: RC_DEFAULTS, switchSweep: true, liveCliIds: liveAll(3) });
  assert.deepEqual(r.cleared.map((x) => x.cliSessionId).sort(), [cli(1), cli(2)].sort());
  const after1 = readFileSync(withRows, 'utf8');
  assert.equal(after1.includes(OLD), false, 'neither the foreign identity row nor the old owner stamp is left');
  assert.equal(lastBridgeEntry(withRows).bridgeSessionId, '');
  const after2 = readFileSync(clean, 'utf8');
  assert.equal(noTitle(after2), before2.replace(/\{"type":"bridge-session"[^\n]*\}\n/g, (m) => (m.includes('"bridgeSessionId":"cse_') ? `${CLEAR(cli(2))}\n` : m)), 'in place, nothing appended');
  assert.match(after2, /"type":"custom-title","customTitle":"Session 2"/);
  assert.equal(r.skippedLive, 1);
  assert.equal(lastBridgeEntry(live).bridgeSessionId, 'cse_nhb3', 'the live one keeps its link');
  assert.deepEqual(r.hidden.map((x) => x.cliSessionId), [cli(3)], 'idle, CLI live, holds the mark: handed to the waiter (res.hidden)');
});

test('U11 the guard: a session whose suppressed link was cleared is not cleared again in the same sign-in (a non-sweep pass sets it); the next suppressed mint is reported only', async () => {
  const w = world();
  const tp = session(w, 1);
  setMtime(tp, NOW - 3600_000);
  const first = await liveRelinkPass(w.ctx, { ...opts(w), settings: RC_DEFAULTS, liveCliIds: liveAll() });
  assert.equal(first.cleared.length, 1);
  const led = JSON.parse(readFileSync(join(w.acc, 'rc-links.json'), 'utf8'));
  assert.equal(led.linksForgotten[cli(1)].why, 'mark');
  // the next resume mints a suppressed link again (a different link id)
  appendFileSync(tp, JSON.stringify({ type: 'bridge-session', sessionId: cli(1), bridgeSessionId: 'cse_nhb1b', lastSequenceNum: 1, noHistoryBackfill: true }) + '\n');
  setMtime(tp, NOW - 3600_000);
  const sizeBefore = readFileSync(tp, 'utf8').length;
  const c = liveRelinkCandidates(w.ctx, opts(w));
  assert.equal(c.candidates.length, 0, 'not a candidate again');
  assert.equal(c.suppressed.length, 1, 'still reported');
  const second = await liveRelinkPass(w.ctx, { ...opts(w), settings: RC_DEFAULTS, liveCliIds: liveAll() });
  assert.equal(second.cleared.length, 0);
  assert.equal(readFileSync(tp, 'utf8').length, sizeBefore, 'nothing written');
  // the switch-time pass is the one exception: it ignores the guard (and sets none)
  const sweep = await liveRelinkPass(w.ctx, { ...opts(w), settings: RC_DEFAULTS, switchSweep: true, liveCliIds: liveAll() });
  assert.equal(sweep.cleared.length, 1);
});

test('U12 a transcript with a history-suppression row is no suppressed mint (not reported) but is fixed by the hiddenNext rewrite: the suppression row goes, the link rows become clear rows', async () => {
  const w = world();
  const tp = session(w, 1, { shape: 'suppressionLine' });
  assert.equal(liveRelinkCandidates(w.ctx, opts(w)).suppressed.length, 0);
  const r = await liveRelinkPass(w.ctx, { ...opts(w), settings: RC_DEFAULTS, switchSweep: true, liveCliIds: liveAll() });
  assert.equal(r.cleared.length, 1);
  const after = readFileSync(tp, 'utf8');
  assert.equal(after.includes('history-suppression'), false);
  assert.equal(lastBridgeEntry(tp).bridgeSessionId, '');
});
