/**
 * 0.11.0 leg L2: `accounts after-switch --apply`, the digest, the next list, the home after-switch item, the status skip line and the new config keys.
 *
 * Fixtures only: fixture roots and fixture homes (cworld), fixture log folders inside SESSION_SYNC_TEST_SANDBOX (fixtures/applog.mjs refuses any other
 * path), a fake plugin mirror through the `mirror` seam of applyAfterSwitch. Nothing reads the live store, the app's real main.log or the app; every
 * child process is started by cworld with windowsHide: true.
 */

import './sandbox-env.mjs';   // must stay the first import: a run without --import must still never touch ~/.claude/session-sync
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, rmSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { digestLines, nextSteps, applyAfterSwitch, sessionEvidence, reportHasError, OPEN_KINDS, afterSwitchStep, readPostSwitch } from '../lib/accounts/afterswitch.mjs';
import { reconnectStartFilter, reconnectSkippedCount, afterSwitchDoneFile, afterSwitchDoneAt } from '../lib/accounts/restore-due.mjs';
import { collectItems, ITEM_ACTIONS } from '../lib/home/items.mjs';
import { makeRoot, uuid, addFolder, putRecord, putTranscript } from './fixtures/store.mjs';
import { cworld, cleanupWorlds, A as CA, B as CB, OB as COB } from './fixtures/cliworld.mjs';
import { makeLogDir, sandboxRoot, writeLog, ccdLine, failedToConnect, noise } from './fixtures/applog.mjs';
import { enqueue } from '../lib/artifacts.mjs';

const A = uuid('a', 1); const B = uuid('b', 1); const OB = uuid('2', 2);
const NO_RECORD_SID = uuid('9', 9);   // a session id no record holds: the hook skips it (filtered), so the check counts as evaluated
const MIN = 60_000;
const HOUR = 60 * MIN;
const iso = (ms) => new Date(ms).toISOString();
const roots = [];
afterEach(() => { for (const d of roots.splice(0)) try { rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } delete process.env.SESSION_SYNC_TEST_APP_STATE; });
test.after(() => cleanupWorlds());

const C1 = { name: 'Gmail', url: 'https://gmail.example.test/mcp' };
const C2 = { name: 'Drive', url: 'https://drive.example.test/mcp' };
const entry = (conns, over = {}) => ({ org: null, capturedAt: '2026-01-15T00:00:00.000Z', eventAt: '2026-01-15T00:00:00.000Z', sessionId: 'local_x', serverCount: conns.length, settled: true, withheld: false, connectors: conns, ...over });
const DISCORD = 'plugin:discord:discord';

test('sandbox: the fixture log folders of this file are inside the test sandbox', () => {
  assert.ok(process.env.SESSION_SYNC_TEST_SANDBOX, 'run with --import ./test/sandbox-env.mjs');
  assert.ok(makeLogDir('apply').startsWith(sandboxRoot()));
});

/* ------------------------------------------------------------------ report fixtures for the pure functions */

/** A clean report (the shape buildReport returns): parity level, nothing pending, plugins in step, Remote Control clean. */
const cleanRep = (over = {}) => ({
  v: 1, sw: new Date(2026, 11, 16, 9, 5).getTime(), to: 'bbbbbbbb', from: 'aaaaaaaa', builtAt: 1, stage: 'final',
  steps: {
    restore: { known: true, parity: true, possible: true, browser: null, reason: null, missing: [] },
    sets: { accounts: [] }, stale: { marker: false },
    localEntries: { entries: [], held: [], notOk: [], error: null },
    sweep: { recorded: true }, rcIdentity: { recorded: true },
    artifacts: { pending: 0, open: 0 },
    connectorCheck: { marker: true, flagged: [], unconfirmed: [] },
    plugins: { accounts: 2, behind: [], mirror: true, gaps: [] },
    rcNames: { checked: true, randomNamed: 0, queued: 0, staleLeft: 0, attention: false },
    ...over,
  },
});
const withSteps = (over) => { const r = cleanRep(); r.steps = { ...r.steps, ...over }; return r; };

test('digest: a clean switch is three lines (switch, connectors, needs you), nothing for plugins, Remote Control and artifacts', () => {
  const d = digestLines(cleanRep(), { used: { known: true, names: ['Gmail'] }, evidence: { reasons: [], suspects: [], chronic: [] } });
  assert.equal(d.length, 3, JSON.stringify(d));
  assert.equal(d[2], 'Needs you: nothing.');
  assert.match(d[0], /^Switch: aaaaaaaa -> bbbbbbbb, 09:05\.$/);
  assert.equal(d[1], 'Connectors: this session ok; restore parity level.');
  const d3 = digestLines(cleanRep(), {});
  assert.match(d3[1], /this session not known/);
});

test('digest: every optional line appears when its condition holds, in the plan order, at most 6 lines', () => {
  const rep = withSteps({
    restore: { known: true, parity: false, browser: 'sign in at the browser', missing: ['Drive', 'Calendar'] },
    localEntries: { entries: ['x'], held: ['held-one'], notOk: ['grocery-list'], error: null },
    connectorCheck: { marker: true, flagged: ['Task one'], unconfirmed: [] },
    plugins: { accounts: 2, behind: ['session-sync in aaaaaaaa'], mirror: false, gaps: [{ plugin: 'example-bus', text: 'not in the other account' }] },
    rcNames: { checked: true, randomNamed: 2, queued: 1, attention: true },
    artifacts: { pending: 3, open: 3 },
  });
  const d = digestLines(rep, { used: { known: true, names: ['Gmail'] }, evidence: { reasons: ['server-failed'], suspects: ['Gmail'], chronic: [] } });
  assert.equal(d.length, 6, d.join('\n'));
  assert.match(d[1], /^Connectors: this session check: Gmail; restore parity 2 to add\.$/);
  assert.match(d[2], /^Needs you: sign-in for grocery-list, browser step \(sign in at the browser\), task Task one flagged, held-one held\.$/);
  assert.match(d[3], /^Plugins: 1 copy\(ies\) behind \(mirror off\); 1 plugin gap\(s\): example-bus\.$/);
  assert.match(d[4], /^Remote Control: 2 random-named, 1 queued, needs attention\.$/);
  assert.equal(d[5], 'Artifacts: 3 pending.');
});

test('digest: at most 6 lines and no url or uuid, even when a name carries one; no record is a single line', () => {
  const nasty = `x https://evil.example.test/mcp ${uuid('e', 1)}`;
  const rep = withSteps({
    localEntries: { entries: [], held: [nasty], notOk: [nasty], error: null },
    plugins: { accounts: 1, behind: [], mirror: true, gaps: [{ plugin: nasty, text: nasty }] },
    restore: { known: true, parity: false, browser: nasty, missing: [nasty] },
    rcNames: { checked: false },
    artifacts: { pending: 1, open: 1 },
  });
  const d = digestLines(rep, { used: { known: true, names: [nasty] }, evidence: { reasons: ['unknown'], suspects: [], chronic: [] } });
  assert.ok(d.length <= 6, String(d.length));
  const text = d.join('\n');
  assert.doesNotMatch(text, /https?:\/\//);
  assert.doesNotMatch(text, /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
  assert.deepEqual(digestLines(null), ['No account switch is recorded; nothing to check.']);
});

test('digest: a used plugin server named as a suspect puts the session on the check line even with no connector name', () => {
  const d = digestLines(cleanRep(), { used: { known: true, names: [] }, evidence: { reasons: ['server-failed'], suspects: [DISCORD], chronic: [] } });
  assert.match(d[1], /this session check: plugin:discord:discord;/);
});

test('digest: the mirror result shows (copies mirrored, copies still behind)', () => {
  const rep = withSteps({ plugins: { accounts: 1, behind: ['a in 1', 'b in 1'], mirror: true, gaps: [] } });
  const d = digestLines(rep, { apply: { mirror: { ran: true, ok: true, plugins: ['a in 1', 'b in 1'], after: ['b in 1'] } } });
  assert.ok(d.some((l) => l === 'Plugins: 2 copy(ies) mirrored; 1 copy(ies) behind.'), d.join('\n'));
});

/* ------------------------------------------------------------------ next list */

test('next: connector-check only with evidence and a known session; restore-connectors, share-artifacts, rc-names, plugin-gap in that order', () => {
  const rep = withSteps({
    restore: { known: true, parity: false, missing: ['Drive'] },
    artifacts: { pending: 2, open: 2 },
    rcNames: { checked: true, randomNamed: 1, queued: 0, attention: false },
    plugins: { accounts: 2, behind: [], mirror: true, gaps: [{ plugin: 'example-bus', text: 'only in one account' }, { plugin: 'other', text: 'also missing' }] },
  });
  const used = { known: true, names: ['Gmail'] };
  const ev = { reasons: ['stale-snapshot'], suspects: ['Gmail'], chronic: [DISCORD] };
  const n = nextSteps(rep, { used, evidence: ev, sid: uuid('d', 1) });
  assert.deepEqual(n.map((x) => x.kind), ['connector-check', 'restore-connectors', 'share-artifacts', 'rc-names', 'plugin-gap', 'plugin-gap']);
  assert.ok(n.every((x) => x.why && x.how));
  assert.match(n[0].how, /session_connectors_status/);
  assert.match(n[0].how, /Suspect connectors for this session: Gmail \(stale-snapshot\)\./);
  assert.match(n[0].how, /Leave these alone/);
  assert.deepEqual(OPEN_KINDS, ['connector-check', 'restore-connectors', 'share-artifacts']);
  // no evidence reasons, no session, an unknown session: no connector-check
  assert.deepEqual(nextSteps(rep, { used, evidence: { reasons: [], suspects: [], chronic: [] } }).map((x) => x.kind).filter((k) => k === 'connector-check'), []);
  assert.deepEqual(nextSteps(rep, { used, evidence: null }).map((x) => x.kind).filter((k) => k === 'connector-check'), []);
  assert.deepEqual(nextSteps(rep, { used: { known: false, names: [] }, evidence: ev }).map((x) => x.kind).filter((k) => k === 'connector-check'), []);
  assert.deepEqual(nextSteps(rep, { used: { known: true, names: [] }, evidence: { ...ev, suspects: [] } }).map((x) => x.kind).filter((k) => k === 'connector-check'), [], 'a session that uses nothing is not told');
  // a plugin-only session whose server is the suspect is told
  assert.deepEqual(nextSteps(cleanRep(), { used: { known: true, names: [] }, evidence: { reasons: ['server-failed'], suspects: [DISCORD], chronic: [] } }).map((x) => x.kind), ['connector-check']);
  assert.deepEqual(nextSteps(null, { used, evidence: ev }), []);
  assert.deepEqual(nextSteps(cleanRep(), { used, evidence: { reasons: [], suspects: [], chronic: [] } }), []);
});

test('reportHasError: any step with an error makes the report unfit to mark done; a missing report too', () => {
  assert.equal(reportHasError(cleanRep()), false);
  assert.equal(reportHasError(withSteps({ plugins: { accounts: 0, behind: [], gaps: [], error: 'boom' } })), true);
  assert.equal(reportHasError(null), true);
});

/* ------------------------------------------------------------------ applyAfterSwitch (the mirror seam) */

function plainCtx() {
  const r = makeRoot('apply-mirror');
  roots.push(r.root);
  return r.ctx;
}
const behindRep = () => withSteps({ plugins: { accounts: 2, behind: ['session-sync in aaaaaaaa', 'example-bus in bbbbbbbb'], mirror: true, gaps: [] } });

test('plugins behind with mirror on: the mirror runs once (skipSelf), rows that mirrored are named, the step is re-read afterwards', async () => {
  const ctx = plainCtx();
  const rep = behindRep();
  const calls = [];
  const mirror = (c, o) => { calls.push({ c, o }); return { rows: [{ action: 'mirrored', plugin: 'session-sync', acct: A }, { action: 'skipped-self', plugin: 'example-bus', acct: B }], failed: 0 }; };
  const r = await applyAfterSwitch(ctx, rep, { cfg: { pluginMirror: { enabled: true } }, mirror });
  assert.equal(calls.length, 1, 'once');
  assert.equal(calls[0].c, ctx);
  assert.equal(calls[0].o.skipSelf, true, 'the same call the waiter makes: never the copy it runs from');
  assert.equal(r.mirror.ran, true);
  assert.equal(r.mirror.ok, true);
  assert.deepEqual(r.mirror.plugins, [`session-sync in ${A.slice(0, 8)}`]);
  assert.deepEqual(r.mirror.after, [], 'the fixture root has no rpm copies: the re-read plan has nothing behind');
  assert.deepEqual(rep.steps.plugins.behind, [], 'rep.steps.plugins is replaced by the re-read');
});

test('plugins behind with mirror off (pluginMirror.enabled false): the mirror does not run; the copies stay listed', async () => {
  const ctx = plainCtx();
  const rep = behindRep();
  let ran = 0;
  const r = await applyAfterSwitch(ctx, rep, { cfg: { pluginMirror: { enabled: false } }, mirror: () => { ran++; return { rows: [], failed: 0 }; } });
  assert.equal(ran, 0);
  assert.equal(r.mirror.ran, false);
  assert.deepEqual(r.mirror.after, ['session-sync in aaaaaaaa', 'example-bus in bbbbbbbb']);
  assert.equal(rep.steps.plugins.behind.length, 2);
});

test('nothing behind, or a plugins step that errored: the mirror does not run', async () => {
  const ctx = plainCtx();
  let ran = 0;
  const mirror = () => { ran++; return { rows: [], failed: 0 }; };
  await applyAfterSwitch(ctx, cleanRep(), { cfg: {}, mirror });
  const bad = withSteps({ plugins: { accounts: 0, behind: ['x in 1'], gaps: [], error: 'boom' } });
  const r = await applyAfterSwitch(ctx, bad, { cfg: {}, mirror });
  assert.equal(ran, 0);
  assert.equal(r.mirror.ran, false);
});

test('a mirror that reports failures is not ok; one that throws is caught and reported, never thrown', async () => {
  const ctx = plainCtx();
  const failed = await applyAfterSwitch(ctx, behindRep(), { cfg: {}, mirror: () => ({ rows: [{ action: 'failed', plugin: 'x', acct: A }], failed: 1 }) });
  assert.equal(failed.mirror.ran, true);
  assert.equal(failed.mirror.ok, false);
  const thrown = await applyAfterSwitch(ctx, behindRep(), { cfg: {}, mirror: () => { throw new Error('rename failed'); } });
  assert.equal(thrown.mirror.ok, false);
  assert.match(thrown.mirror.error, /rename failed/);
});

/* ------------------------------------------------------------------ sessionEvidence (explicit logDir) */

/** A root where B is signed in (switched to 30 min ago), a fixture log folder inside the sandbox, and one session of B's that uses Gmail and the discord plugin. */
function evWorld({ log = true } = {}) {
  const r = makeRoot('apply-ev');
  roots.push(r.root);
  const now = r.ctx.now();
  const sw = now - 30 * MIN;
  writeFileSync(join(r.acc, 'connector-sets.json'), JSON.stringify({ v: 1, cursor: null, accounts: {
    [A]: entry([{ ...C1, uuid: uuid('e', 1) }, { ...C2, uuid: uuid('e', 2) }]),
    [B]: entry([{ ...C2, uuid: uuid('f', 2) }, { ...C1, uuid: uuid('f', 1) }], { org: OB }),
  } }));
  writeFileSync(join(r.acc, 'switch-history.json'), JSON.stringify([{ at: iso(sw - 600 * MIN), acct: A }, { at: iso(sw), acct: B }]));
  const folder = addFolder(r.store, B, OB);
  const logDir = makeLogDir('apply-ev');
  assert.ok(logDir.startsWith(sandboxRoot()), 'the fixture log folder is inside the test sandbox');
  r.ctx.appLogDir = logDir;   // appLogDir() reads LOCALAPPDATA, which the sandbox preload does not redirect: always explicit
  const appFile = join(r.root, 'app.json'); writeFileSync(appFile, JSON.stringify({ running: true, signedIn: B }));
  process.env.SESSION_SYNC_TEST_APP_STATE = appFile;   // signedInNow reads the test seam, never the real app state
  if (log) writeLog(logDir, [noise(sw - 2 * HOUR), ccdLine(sw + MIN)]);
  putRecord(folder.path, 1, { createdAt: iso(sw - 120 * MIN), remoteMcpServersConfig: [{ name: C2.name, url: C2.url, uuid: uuid('f', 2) }, { name: C1.name, url: C1.url, uuid: uuid('f', 1) }] });
  const tp = join(r.root, 'used.jsonl');
  writeFileSync(tp, JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: ['mcp__claude_ai_Gmail__search', 'mcp__plugin_discord_discord__reply'].map((name, i) => ({ type: 'tool_use', id: `t${i}`, name, input: {} })) } }) + '\n');
  return { r, ctx: r.ctx, now, sw, logDir, folder, sid: uuid('d', 1), transcript: tp, ev: (o = {}) => sessionEvidence(r.ctx, { sid: uuid('d', 1), cfg: {}, now, logDir, transcript: tp, ...o }) };
}

test('sessionEvidence: no session id (or a malformed one) is null, so no connector-check can be listed', async () => {
  const w = evWorld();
  assert.equal(await sessionEvidence(w.ctx, { cfg: {}, logDir: w.logDir }), null);
  assert.equal(await sessionEvidence(w.ctx, { sid: 'not-a-uuid', cfg: {}, logDir: w.logDir }), null);
});

test('sessionEvidence: a clean log and a current snapshot give no reason; a used plugin server that failed after the switch gives server-failed with the name', async () => {
  const w = evWorld();
  const clean = await w.ev();
  assert.deepEqual(clean.reasons, [], JSON.stringify(clean));
  writeLog(w.logDir, [noise(w.sw - 2 * HOUR), ccdLine(w.sw + MIN), failedToConnect(w.sw + 5 * MIN, DISCORD)]);
  const bad = await sessionEvidence(w.ctx, { sid: w.sid, cfg: {}, now: w.now + 11 * MIN, logDir: w.logDir, transcript: w.transcript });
  assert.ok(bad.reasons.includes('server-failed'), JSON.stringify(bad));
  assert.ok(bad.suspects.includes(DISCORD), JSON.stringify(bad));
});

test('sessionEvidence: gate always lists the check with the reason "always" when nothing else is wrong; an unreadable log folder fails open to unknown', async () => {
  const w = evWorld();
  const always = await w.ev({ cfg: { connectorParity: { reconnectGate: 'always' } } });
  assert.deepEqual(always.reasons, ['always']);
  const w2 = evWorld();   // a fresh world: the evidence of the first is cached for 5 minutes
  const off = await w2.ev({ logDir: join(w2.logDir, 'missing') });
  assert.deepEqual(off.reasons, ['unknown'], 'the log cannot show the switch: told, never silence');
});

/* ------------------------------------------------------------------ the CLI, in a fixture home */

/** A fixture home with two accounts, B signed in, a switch `switchedAgo` ago and B's connector set equal to A's (parity level) unless `parity` is false. */
function cw({ parity = true, switchedAgo = 20 * MIN, config = {} } = {}) {
  const w = cworld({ config: { accountLink: 'off', ...config }, accounts: 2, records: 1 });
  w.setApp({ running: true, signedIn: CB });
  mkdirSync(w.acc, { recursive: true });
  w.sw = Date.now() - switchedAgo;
  writeFileSync(join(w.acc, 'switch-history.json'), JSON.stringify([{ at: iso(w.sw - 600 * MIN), acct: CA }, { at: iso(w.sw), acct: CB }]));
  const aSet = parity ? [{ ...C1, uuid: uuid('e', 1) }] : [{ ...C1, uuid: uuid('e', 1) }, { ...C2, uuid: uuid('e', 2) }];
  writeFileSync(join(w.acc, 'connector-sets.json'), JSON.stringify({ v: 1, cursor: null, accounts: { [CA]: entry(aSet), [CB]: entry([{ ...C1, uuid: uuid('f', 1) }], { org: COB }) } }));
  // the session id of the agent running these tests must never reach the child: no --session means no session
  const run = w.run.bind(w);
  w.run = (args, env = {}, o) => run(args, { CLAUDE_CODE_SESSION_ID: '', CLAUDE_SESSION_ID: '', ...env }, o);
  // 0.11.0 fix A: a run with no session id is never auto-marked done (its own check was not evaluated), so the helpers pass an id the store does not know
  // (the hook skips such a session: source 'filtered'); the tests of the no-id case call w.run directly
  const withSid = (a) => (a.includes('--session') ? a : [...a, '--session', NO_RECORD_SID]);
  w.apply = (...a) => w.run(['accounts', 'after-switch', '--apply', ...withSid(a)]);
  w.json = (...a) => { const r = w.apply('--json', ...a); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout); };
  w.done = () => existsSync(afterSwitchDoneFile(w.acc, w.sw));
  return w;
}

test('clean switch: --apply prints the digest, the next list is empty, the switch is marked done', () => {
  const w = cw();
  const r = w.apply();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^Switch: /m);
  assert.match(r.stdout, /Connectors: this session not known; restore parity level\./);
  assert.doesNotMatch(r.stdout, /^\d+\. \[/m, 'no next entry');
  assert.match(r.stdout, /marked done/);
  assert.ok(w.done(), 'the done marker is written');
  const j = w.json();
  assert.equal(j.done, true);
  assert.equal(j.command, 'after-switch');
  assert.deepEqual(j.next, []);
  assert.equal(j.markedDone, false, 'already done by the first run');
  assert.ok(j.doneAt > 0);
  assert.equal(j.apply.mirror.ran, false);
  assert.deepEqual(j.evidence, { reasons: [], suspects: [], chronic: [] });
  assert.ok(Array.isArray(j.digest) && j.digest.length >= 2 && j.digest.length <= 6);
});

test('clean switch: the JSON of a first --apply run says markedDone true and the digest equals the text lines', () => {
  const w = cw();
  const j = w.json();
  assert.equal(j.markedDone, true);
  assert.equal(j.done, true);
  assert.deepEqual(j.next, []);
  assert.equal(j.report.sw, w.sw);
  assert.equal(afterSwitchDoneAt(w.acc, w.sw) > 0, true);
  const t = cw();
  const lines = t.apply().stdout.split('\n');
  const hhmm = (a) => a.map((l) => l.replace(/, \d{1,2}:\d{2}\.$/, ', HH:MM.'));
  assert.deepEqual(hhmm(lines.slice(0, j.digest.length)), hhmm(j.digest), 'text and JSON come from the one digest');
});

test('parity false: next has restore-connectors, the switch is not marked done, the text says how to finish', () => {
  const w = cw({ parity: false });
  const j = w.json();
  assert.deepEqual(j.next.map((n) => n.kind), ['restore-connectors']);
  assert.match(j.next[0].why, /Drive/);
  assert.equal(j.markedDone, false);
  assert.equal(j.done, false);
  assert.ok(j.sessionSteps.length >= 2, 'the 0.10.2 sessionSteps stay in the --apply JSON');
  assert.equal(w.done(), false);
  const r = w.apply();
  assert.match(r.stdout, /Connectors: this session not known; restore parity 1 to add\./);
  assert.match(r.stdout, /^1\. \[restore-connectors\]/m);
  assert.match(r.stdout, /run accounts after-switch --done when these are handled/);
  assert.doesNotMatch(r.stdout, /marked done/);
});

test('pending artifacts: next has share-artifacts, the switch is not marked done', () => {
  const w = cw();
  const id = 'AbCdEf123456AbCdEf1234';
  enqueue(join(w.stateDir, 'artifact-queue'), { id, url: `https://claude.ai/artifact/${id}`, title: 'Art one', ownerAccount: CA, createdAt: iso(Date.now() - 10 * MIN), sessionId: 's', status: 'pending' });
  const j = w.json();
  assert.deepEqual(j.next.map((n) => n.kind), ['share-artifacts']);
  assert.equal(j.report.steps.artifacts.pending, 1);
  assert.ok(j.digest.includes('Artifacts: 1 pending.'), j.digest.join('\n'));
  assert.equal(j.markedDone, false);
  assert.equal(w.done(), false);
});

test('a step with an error: not marked done even when next is empty', () => {
  const w = cw();
  writeFileSync(join(w.acc, 'local-entries.json'), JSON.stringify({ v: 1, entries: {}, last: { at: new Date().toISOString(), error: 'boom', entries: [] } }));
  const j = w.json();
  assert.ok(j.report.steps.localEntries.error, 'the step carries the error');
  assert.deepEqual(j.next, []);
  assert.equal(j.markedDone, false);
  assert.equal(w.done(), false);
  assert.match(w.apply().stdout, /run accounts after-switch --done when these are handled/);
});

test('connector-check only with evidence for --session: no --session, a clean log and a session that uses a failing plugin server', () => {
  const w = cw();
  // the session: record in B with a current snapshot, a transcript that calls Gmail and the discord plugin
  const sid = uuid('d', 2);
  putRecord(w.fB.path, 2, { createdAt: iso(w.sw - 120 * MIN), remoteMcpServersConfig: [{ name: C1.name, url: C1.url, uuid: uuid('f', 1) }] });
  putTranscript(join(w.home, '.claude', 'projects'), 2, [`mcp__${uuid('f', 1)}__search`, 'mcp__plugin_discord_discord__reply']);
  const logDir = makeLogDir('apply-cli');
  assert.ok(logDir.startsWith(sandboxRoot()));
  writeLog(logDir, [noise(w.sw - 2 * HOUR), ccdLine(w.sw + MIN)]);
  const env = { SESSION_SYNC_APP_LOG_DIR: logDir };
  const run = (...a) => { const r = w.run(['accounts', 'after-switch', '--apply', '--json', ...a], env); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout); };
  assert.deepEqual(run().next.map((n) => n.kind), [], 'no --session: no evidence, no check');
  assert.equal(run().evidence.reasons.length, 0);
  const clean = run('--session', sid);
  assert.equal(clean.usedConnectors.known, true);
  assert.deepEqual(clean.evidence.reasons, [], JSON.stringify(clean.evidence));
  assert.deepEqual(clean.next, [], 'a clean log: the session is not told');
  assert.equal(clean.done, true, 'nothing open for this session');
  // a used plugin server fails after the switch: the check is listed, the switch stays open
  const w2 = cw();
  putRecord(w2.fB.path, 2, { createdAt: iso(w2.sw - 120 * MIN), remoteMcpServersConfig: [{ name: C1.name, url: C1.url, uuid: uuid('f', 1) }] });
  putTranscript(join(w2.home, '.claude', 'projects'), 2, [`mcp__${uuid('f', 1)}__search`, 'mcp__plugin_discord_discord__reply']);
  const logDir2 = makeLogDir('apply-cli2');
  writeLog(logDir2, [noise(w2.sw - 2 * HOUR), ccdLine(w2.sw + MIN), failedToConnect(w2.sw + 5 * MIN, DISCORD)]);
  const r2 = w2.run(['accounts', 'after-switch', '--apply', '--json', '--session', sid], { SESSION_SYNC_APP_LOG_DIR: logDir2 });
  assert.equal(r2.status, 0, r2.stderr);
  const bad = JSON.parse(r2.stdout);
  assert.ok(bad.evidence.reasons.includes('server-failed'), JSON.stringify(bad.evidence));
  assert.deepEqual(bad.next.map((n) => n.kind), ['connector-check']);
  assert.match(bad.next[0].how, /session_connectors_status/);
  assert.match(bad.next[0].how, /plugin:discord:discord/);
  assert.equal(bad.markedDone, false);
  assert.equal(w2.done(), false);
  assert.match(bad.digest[1], /this session check: /);
});

test('--apply with the log folder off (the preload default) and a session: the reason is unknown and the check is listed (fail open)', () => {
  const w = cw();
  const sid = uuid('d', 3);
  putRecord(w.fB.path, 3, { createdAt: iso(w.sw - 120 * MIN), remoteMcpServersConfig: [{ name: C1.name, url: C1.url, uuid: uuid('f', 1) }] });   // a record the hook would ask
  putTranscript(join(w.home, '.claude', 'projects'), 3, [`mcp__${uuid('f', 1)}__search`]);
  const j = w.json('--session', sid);
  assert.deepEqual(j.evidence.reasons, ['unknown']);
  assert.deepEqual(j.next.map((n) => n.kind), ['connector-check']);
  assert.equal(j.markedDone, false);
});

test('without --apply: the 0.10.2 text and every 0.10.2 JSON field stay (plus the digest); the switch is not marked done by the run', () => {
  const w = cw();
  const r = w.run(['accounts', 'after-switch', '--json']);
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  for (const k of ['ok', 'command', 'report', 'reportFile', 'done', 'doneAt', 'sessionSteps', 'usedConnectors']) assert.ok(k in j, k);
  assert.ok(Array.isArray(j.digest) && j.digest.length <= 6);
  assert.ok(j.sessionSteps.length >= 2);
  assert.equal('next' in j, false);
  assert.equal(w.done(), false);
  const t = w.run(['accounts', 'after-switch']);
  assert.match(t.stdout, /^1\. /m);
  assert.match(t.stdout, /after-switch --done/);
});

test('status: the last switch line counts sessions asked and sessions skipped for no evidence', () => {
  const w = cw();
  const r = w.run(['accounts', 'status', '--json']);
  assert.equal(r.status, 0, r.stderr);
  const st = JSON.parse(r.stdout);
  assert.equal(st.connectorCheck.sessionsSkipped, 0);
  assert.match(w.run(['accounts', 'status']).stdout, /^connector check: 0 asked, 0 skipped \(no evidence\)$/m);
  // two skip markers for this switch, one for another reason, one for another switch
  const mk = (n, over) => writeFileSync(join(w.acc, `reconnect-${String(n).padStart(16, '0')}.json`), JSON.stringify({ d: 'skip', sw: w.sw, reason: 'no-evidence', ...over }));
  mk(1, {}); mk(2, {}); mk(3, { reason: 'unsettled' }); mk(4, { sw: w.sw - 1 });
  assert.equal(reconnectSkippedCount(w.acc, w.sw, 'no-evidence'), 2);
  assert.equal(reconnectSkippedCount(w.acc, w.sw, 'unsettled'), 1);
  assert.match(w.run(['accounts', 'status']).stdout, /^connector check: 0 asked, 2 skipped \(no evidence\)$/m);
});

test('ready --no-fix reaches runReady as noFix: a behind-target copy is reported with autoRectify reason no-fix and no rectify child runs', () => {
  const w = cworld({ config: { accountLink: 'off' }, accounts: 2, records: 0 });
  w.setApp({ running: true, signedIn: CA });
  w.putState((s) => { s.linked = true; s.pairs[[CA, CB].sort().join('|')] = { answer: 'yes' }; s.signed = { acct: CA, at: 1, prev: CB, cooling: {}, unloadedAt: { [CB]: 1000 } }; });
  putRecord(w.fA.path, 1, { lastActivityAt: '2026-10-01T12:00:00.000Z', completedTurns: 3 }, Date.now());
  putRecord(w.fB.path, 1, { lastActivityAt: '2026-10-01T10:00:00.000Z', completedTurns: 1 }, 500);
  const r = w.run(['accounts', 'ready', '--no-fix', '--json', '--to', CB]);
  const j = JSON.parse(r.stdout);
  assert.equal(j.verdict, 'NO-GO', r.stdout.slice(0, 600));
  assert.ok(j.reasons.some((x) => x.code === 'behind-target'), JSON.stringify(j.reasons));
  assert.equal(j.autoRectify.reason, 'no-fix');
  assert.equal(j.autoRectify.ran, false);
});

/* ------------------------------------------------------------------ config setters */

test('config connectorParity.reconnectGate: evidence or always (any case), anything else is refused; saved without touching the other keys; shown by `config`', () => {
  const w = cworld();
  assert.equal(w.run(['config', 'connectorParity.reconnectGate', 'sometimes']).status, 2);
  assert.equal(w.run(['config', 'connectorParity.reconnectGate', '']).status, 2);
  const ok = w.run(['config', 'connectorParity.reconnectGate', 'Always']);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout)['connectorParity.reconnectGate'], 'always');
  assert.equal(JSON.parse(readFileSync(join(w.stateDir, 'config.json'), 'utf8')).connectorParity.reconnectGate, 'always');
  assert.equal(JSON.parse(w.run(['config']).stdout).connectorParity.reconnectGate, 'always');
  assert.equal(JSON.parse(w.run(['config', 'connectorParity.reconnectGate', 'evidence']).stdout)['connectorParity.reconnectGate'], 'evidence');
  assert.equal(JSON.parse(w.run(['config']).stdout).connectorParity.reconnectGate, 'evidence');
});

test('config comments.quietMaxPollMin (1 to 1440) and comments.batchAheadMin (0 to 240): validated, saved, shown; the other comments keys are untouched', () => {
  const w = cworld();
  const shown = () => JSON.parse(w.run(['config']).stdout).comments;
  assert.equal(shown().quietMaxPollMin, 240);
  assert.equal(shown().batchAheadMin, 15);
  for (const bad of ['0', '1441', '2.5', 'x', '']) assert.equal(w.run(['config', 'comments.quietMaxPollMin', bad]).status, 2, `quiet ${bad}`);
  for (const bad of ['-1', '241', '2.5', 'x', '', ' ']) assert.equal(w.run(['config', 'comments.batchAheadMin', bad]).status, 2, `batch ${bad}`);
  const q = w.run(['config', 'comments.quietMaxPollMin', '600']);
  assert.equal(q.status, 0, q.stderr);
  assert.equal(JSON.parse(q.stdout)['comments.quietMaxPollMin'], 600);
  const b = w.run(['config', 'comments.batchAheadMin', '0']);
  assert.equal(b.status, 0, b.stderr);
  assert.equal(JSON.parse(b.stdout)['comments.batchAheadMin'], 0);
  assert.equal(w.run(['config', 'comments.pollMin', '12']).status, 0);
  const c = shown();
  assert.equal(c.quietMaxPollMin, 600);
  assert.equal(c.batchAheadMin, 0, '0 turns batching off');
  assert.equal(c.pollMin, 12);
  assert.equal(c.maxPollMin, 60);
  const saved = JSON.parse(readFileSync(join(w.stateDir, 'config.json'), 'utf8')).comments;
  assert.deepEqual([saved.quietMaxPollMin, saved.batchAheadMin, saved.pollMin], [600, 0, 12]);
  assert.equal(w.run(['config', 'comments.batchAheadMin', '240']).status, 0);
  assert.equal(w.run(['config', 'comments.quietMaxPollMin', '1']).status, 0);
});

test('the unknown-setting message lists the three new keys', () => {
  const w = cworld();
  const r = w.run(['config', 'nonsense', '1']);
  assert.equal(r.status, 2);
  for (const k of ['connectorParity.reconnectGate', 'comments.quietMaxPollMin', 'comments.batchAheadMin']) assert.ok(r.stderr.includes(k), k);
});

/* ------------------------------------------------------------------ the home item */

test('the home after-switch item: summary is the digest of the waiter\'s report joined, the command is the --apply line, and ITEM_ACTIONS names every kind', async () => {
  const r = makeRoot('apply-item');
  roots.push(r.root);
  writeFileSync(join(r.root, 'app.json'), JSON.stringify({ running: true, signedIn: B }));
  process.env.SESSION_SYNC_TEST_APP_STATE = join(r.root, 'app.json');
  const acc = join(r.root, 'accounts'); mkdirSync(acc, { recursive: true });
  const ctx = { ...r.ctx, acc };
  const now = ctx.now();
  const sw = now - 30 * MIN;
  writeFileSync(join(acc, 'switch-history.json'), JSON.stringify([{ at: iso(sw - 600 * MIN), acct: A }, { at: iso(sw), acct: B }]));
  writeFileSync(join(acc, 'connector-sets.json'), JSON.stringify({ v: 1, cursor: null, accounts: { [A]: entry([{ ...C1, uuid: uuid('e', 1) }, { ...C2, uuid: uuid('e', 2) }]), [B]: entry([{ ...C1, uuid: uuid('f', 1) }], { org: OB }) } }));
  addFolder(r.store, A, uuid('1', 1)); addFolder(r.store, B, OB);
  const cfg = { accountLink: 'off', connectorParity: { enabled: true, localEntries: [] } };
  const itemOf = () => collectItems(ctx, { now, cfg, active: B }).find((i) => i.kind === 'after-switch');
  // before the waiter wrote a report: the plain line
  assert.equal(itemOf().summary, 'the post-switch check has not been run');
  assert.equal(await afterSwitchStep(ctx, { now, queueDir: join(r.root, 'q') }), 'final');   // the switch is past the settle time
  const rep = readPostSwitch(ctx);
  const item = itemOf();
  assert.equal(item.summary, digestLines(rep).join(' '), 'one source: the digest');
  assert.match(item.summary, /restore parity 1 to add/);
  assert.equal('command' in item, false, 'the command lives only in ITEM_ACTIONS: `home run` fills in the cli path and the home session id');
  assert.equal(item.key, `after-switch:${sw}`);
  // every kind of item has an action entry (the home skill's table is checked against these keys)
  const kinds = ['after-switch', 'artifacts', 'comments-due', 'connector-link', 'go-live', 'link-ask', 'local-entry', 'restart', 'restore-connectors', 'session-report', 'task-connectors'];
  assert.deepEqual(Object.keys(ITEM_ACTIONS).sort(), kinds);
  assert.ok(Object.isFrozen(ITEM_ACTIONS));
  assert.match(ITEM_ACTIONS['after-switch'].command, /^accounts after-switch --apply --session <sid>$/);
  assert.equal(ITEM_ACTIONS['session-report'].command, null, 'the report is the reporting session\'s own command: `home run` has none to print for the home');
  for (const [k, v] of Object.entries(ITEM_ACTIONS)) assert.ok(v.how && typeof v.app === 'boolean' && typeof v.user === 'boolean', k);
});

/* ------------------------------------------------------------------ review fixes (L2 fix round) */

test('connectorParity.reconnectAfterSwitch false (or enabled false): sessionEvidence returns no reasons even with a failing server in the log; the digest says not checked', async () => {
  const w = evWorld();
  writeLog(w.logDir, [noise(w.sw - 2 * HOUR), ccdLine(w.sw + MIN), failedToConnect(w.sw + 5 * MIN, DISCORD)]);
  const later = w.now + 11 * MIN;
  for (const cp of [{ reconnectAfterSwitch: false }, { enabled: false }]) {
    const off = await w.ev({ cfg: { connectorParity: cp }, now: later });
    assert.deepEqual(off.reasons, [], JSON.stringify(cp));
    assert.equal(off.source, 'disabled');
    const rep = cleanRep();
    assert.deepEqual(nextSteps(rep, { used: { known: true, names: ['Gmail'] }, evidence: off }), []);
    assert.match(digestLines(rep, { used: { known: true, names: ['Gmail'] }, evidence: off })[1], /this session not checked;/);
  }
  const on = await w.ev({ now: later });   // the control: the same log with the setting on
  assert.ok(on.reasons.includes('server-failed'), JSON.stringify(on));
});

test('--apply with connectorParity.reconnectAfterSwitch false and a failing plugin server in the log: no connector-check, the switch is marked done', () => {
  const w = cw({ config: { connectorParity: { reconnectAfterSwitch: false } } });
  const sid = uuid('d', 2);
  putRecord(w.fB.path, 2, { createdAt: iso(w.sw - 120 * MIN), remoteMcpServersConfig: [{ name: C1.name, url: C1.url, uuid: uuid('f', 1) }] });
  putTranscript(join(w.home, '.claude', 'projects'), 2, [`mcp__${uuid('f', 1)}__search`, 'mcp__plugin_discord_discord__reply']);
  const logDir = makeLogDir('apply-off');
  writeLog(logDir, [noise(w.sw - 2 * HOUR), ccdLine(w.sw + MIN), failedToConnect(w.sw + 5 * MIN, DISCORD)]);
  const r = w.run(['accounts', 'after-switch', '--apply', '--json', '--session', sid], { SESSION_SYNC_APP_LOG_DIR: logDir });
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.deepEqual(j.evidence.reasons, []);
  assert.deepEqual(j.next, []);
  assert.equal(j.markedDone, true);
  assert.ok(w.done());
  assert.match(j.digest[1], /this session not checked;/);
});

test('sessionEvidence uses the hook\'s own pre-filters: a session that started after the window, or has no record for the active account, is not asked', async () => {
  const w = evWorld();
  writeLog(w.logDir, [noise(w.sw - 2 * HOUR), ccdLine(w.sw + MIN), failedToConnect(w.sw + 5 * MIN, DISCORD)]);
  const later = w.now + 11 * MIN;
  const late = uuid('d', 2); const early = uuid('d', 3); const inWindow = uuid('d', 4); const none = uuid('d', 9);
  putRecord(w.folder.path, 2, { createdAt: iso(w.sw + 20 * MIN) });   // 10 minutes past RECONNECT_WINDOW_MS
  putRecord(w.folder.path, 3, { createdAt: iso(w.sw - 600 * MIN) });
  putRecord(w.folder.path, 4, { createdAt: iso(w.sw + 5 * MIN) });
  const ev = (sid) => sessionEvidence(w.ctx, { sid, cfg: {}, now: later, logDir: w.logDir, transcript: w.transcript });
  const l = await ev(late);
  assert.deepEqual([l.reasons, l.source, l.filter], [[], 'filtered', 'started-later']);
  const n = await ev(none);
  assert.deepEqual([n.reasons, n.source, n.filter], [[], 'filtered', 'not-interactive'], 'no record in the active account: the hook calls that not-interactive');
  assert.notEqual((await ev(early)).source, 'filtered', 'started before the switch: asked');
  assert.notEqual((await ev(inWindow)).source, 'filtered', 'started within the window: asked');
  // nothing is listed for a filtered session, whatever the log shows
  assert.deepEqual(nextSteps(cleanRep(), { used: { known: true, names: ['Gmail'] }, evidence: l }), []);
  assert.equal(digestLines(cleanRep(), { used: { known: true, names: ['Gmail'] }, evidence: l })[1], 'Connectors: this session not checked (the hook skips this session); restore parity level.');
});

test('the hook and sessionEvidence share one start filter (reconnectStartFilter)', () => {
  const sw = 1_000_000; const W = 600_000;
  const f = (created, interactive = true, found = true) => reconnectStartFilter(found ? { rec: { createdAt: created } } : null, interactive, sw, W);
  assert.deepEqual(f(sw - 5), { ok: true, started: sw - 5 });
  assert.equal(f(sw + W).ok, true, 'exactly at the window edge is still asked');
  assert.equal(f(sw + W + 1).reason, 'started-later');
  assert.equal(f(iso(sw + 1)).ok, true, 'an iso string is read too');
  assert.equal(f('nonsense').reason, 'start-unknown');
  assert.equal(f(sw, false).reason, 'not-interactive');
  assert.equal(f(sw, true, false).reason, 'not-interactive');
});

test('--apply for a switch only 5 minutes old (report early): not marked done even with nothing open; says why; a later run marks it', () => {
  const w = cw({ switchedAgo: 5 * MIN });
  const j = w.json();
  assert.equal(j.report.stage, 'early');
  assert.deepEqual(j.next, []);
  assert.equal(j.hold, 'early');
  assert.equal(j.markedDone, false);
  assert.equal(j.done, false);
  assert.equal(w.done(), false);
  assert.match(w.apply().stdout, /not marked done: the report is still early/);
  const settled = cw({ switchedAgo: 20 * MIN });
  assert.equal(settled.json().hold, null);
  assert.ok(settled.done());
});

test('--apply when the restore parity is unknown (no other account has a captured set): not marked done, the text says so', () => {
  const w = cw();
  writeFileSync(join(w.acc, 'connector-sets.json'), JSON.stringify({ v: 1, cursor: null, accounts: { [CB]: entry([{ ...C1, uuid: uuid('f', 1) }], { org: COB }) } }));
  const j = w.json();
  assert.equal(j.report.steps.restore.known, false);
  assert.deepEqual(j.next, [], 'unknown parity adds no restore-connectors entry');
  assert.equal(j.hold, 'restore-unknown');
  assert.equal(j.markedDone, false);
  assert.equal(w.done(), false);
  assert.match(j.digest[1], /restore parity unknown\./);
  assert.match(w.apply().stdout, /not marked done: the restore parity is not known yet/);
});

test('--apply --done: the caller\'s own mark counts (done true, markedDone true, no "run --done" hint), also with an open entry', () => {
  const w = cw({ parity: false });
  const j = w.json('--done');
  assert.deepEqual(j.next.map((n) => n.kind), ['restore-connectors'], 'the entry is still listed');
  assert.equal(j.done, true);
  assert.equal(j.markedDone, true);
  assert.ok(w.done());
  assert.match(w.run(['accounts', 'after-switch', '--apply', '--done']).stdout, /already marked done|marked done/);
  assert.doesNotMatch(w.run(['accounts', 'after-switch', '--apply', '--done']).stdout, /run accounts after-switch --done when these are handled/);
});

test('digest: a failed mirror is shown; a mirror that fixed everything still shows what it mirrored; without evidence a known session reads not checked', () => {
  const rep = withSteps({ plugins: { accounts: 1, behind: ['a in 1'], mirror: true, gaps: [] } });
  const failed = digestLines(rep, { apply: { mirror: { ran: true, ok: false, plugins: [], after: ['a in 1'], error: 'rename failed' } } });
  assert.ok(failed.some((l) => /^Plugins: mirror failed/.test(l) || /mirror failed/.test(l)), failed.join('\n'));
  const fixed = digestLines(cleanRep(), { apply: { mirror: { ran: true, ok: true, plugins: ['a in 1'], after: [] } } });
  assert.ok(fixed.includes('Plugins: 1 copy(ies) mirrored.'), fixed.join('\n'));
  assert.match(digestLines(cleanRep(), { used: { known: true, names: ['Gmail'] } })[1], /this session not checked;/);
  assert.match(digestLines(cleanRep(), { used: { known: true, names: ['Gmail'] }, evidence: { reasons: [], suspects: [], chronic: [] } })[1], /this session ok;/);
});

test('digest: a session the hook skips (filtered) or whose evidence could not be read (unknown) never reads ok', () => {
  const used = { known: true, names: ['Gmail'] };
  assert.match(digestLines(cleanRep(), { used, evidence: { reasons: [], suspects: [], chronic: [], source: 'filtered', filter: 'started-later' } })[1], /this session not checked \(the hook skips this session\);/);
  // unknown with a connector the session uses: the check is listed, named
  assert.match(digestLines(cleanRep(), { used, evidence: { reasons: ['unknown'], suspects: [], chronic: [], source: 'none' } })[1], /this session check: Gmail;/);
  // unknown and no connector to name: not ok either
  const none = { known: true, names: [] };
  const l = digestLines(cleanRep(), { used: none, evidence: { reasons: ['unknown'], suspects: [], chronic: [], source: 'none' } })[1];
  assert.match(l, /this session unknown \(the evidence could not be read\);/);
  assert.doesNotMatch(l, /\bok\b/);
  // a reason with nothing the session uses is still ok (nothing of this session's is at risk)
  assert.match(digestLines(cleanRep(), { used: none, evidence: { reasons: ['partial-set'], suspects: [], chronic: [], source: 'scan' } })[1], /this session ok;/);
});

test('--apply with no session id: the evidence is not evaluated, so the switch is not marked done and the text says why; with an id it is', () => {
  const w = cw();
  const r = w.run(['accounts', 'after-switch', '--apply']);   // w.run adds no session id (cw blanks the environment's)
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /not marked done: no session id was given/);
  assert.doesNotMatch(r.stdout, /^marked done/m);
  assert.equal(w.done(), false, 'no marker written without an evaluated session');
  const j = JSON.parse(w.run(['accounts', 'after-switch', '--apply', '--json']).stdout);
  assert.equal(j.hold, 'no-session');
  assert.equal(j.markedDone, false);
  assert.equal(j.done, false);
  const withId = w.json();
  assert.equal(withId.hold, null);
  assert.equal(withId.markedDone, true);
  assert.equal(w.done(), true);
});

test('--apply while another run holds the mirror lock: the copy is skipped, mirror.busy is set, the digest says so, and nothing is marked failed', async () => {
  const rep = withSteps({ plugins: { accounts: 1, behind: ['a in 1'], mirror: true, gaps: [] } });
  const ap = await applyAfterSwitch({ now: () => Date.now(), acc: join(sandboxRoot(), 'none') }, rep, { cfg: { pluginMirror: { enabled: true } }, mirror: () => ({ rows: [{ plugin: 'a', acct: 'a'.repeat(8), action: 'busy' }], failed: 0, busy: 1 }) });
  assert.equal(ap.mirror.ran, true);
  assert.equal(ap.mirror.busy, true);
  assert.equal(ap.mirror.ok, true);
  const d = digestLines(rep, { apply: ap });
  assert.ok(d.some((l) => /^Plugins: .*mirror busy \(another run is mirroring/.test(l)), d.join('\n'));
  assert.ok(!d.some((l) => /mirror failed/.test(l)));
});

test('connector-check for a session that uses only a plugin server: the suspect is named as a suspect, never as a connector this account should have', () => {
  const n = nextSteps(cleanRep(), { used: { known: true, names: [] }, evidence: { reasons: ['server-failed'], suspects: [DISCORD], chronic: [] }, sid: uuid('d', 1) });
  assert.deepEqual(n.map((x) => x.kind), ['connector-check']);
  assert.match(n[0].why, /plugin:discord:discord/);
  assert.match(n[0].how, /Suspect connectors for this session: plugin:discord:discord/);
  assert.doesNotMatch(n[0].how, /should have: plugin:discord/);
  assert.doesNotMatch(n[0].how, /discord[^\n]*one click on this session/);
});

/* ------------------------------------------------------------------ hygiene */

test('no em dash in the new test file or the L2 modules', () => {
  for (const f of ['./accounts-after-switch-apply.test.mjs', '../lib/accounts/afterswitch.mjs', '../lib/accounts/restore-due.mjs', '../lib/home/items.mjs']) {
    assert.equal(readFileSync(new URL(f, import.meta.url), 'utf8').includes(String.fromCharCode(0x2014)), false, f);
  }
});
