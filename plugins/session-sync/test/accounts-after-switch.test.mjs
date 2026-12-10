/**
 * 0.5.26: the post-switch report (accounts/afterswitch.mjs, the waiter's early and final write), the once-per-switch nudge claim
 * (restore-due.mjs), the CLI command and skill from a copied plugin root, and the reconnect-check fix (the list is computed before the
 * marker, an unsettled set still compares, a session told "not known" is asked again once). Fixture roots only.
 */

import './sandbox-env.mjs';   // must stay the first import: a run without --import must still never touch ~/.claude/session-sync (guard: sandbox.test.mjs)
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, rmSync, existsSync, mkdtempSync, cpSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterSwitchStep, readPostSwitch, postSwitchFile, buildReport, formatReport, FINAL_AFTER_MS } from '../lib/accounts/afterswitch.mjs';
import { afterSwitchQuiet, claimAfterSwitchNudge, markAfterSwitchDone, noteAfterSwitchSkip, nudgedSessionFinished, afterSwitchToldFile, afterSwitchDoneFile, AFTER_SWITCH_NUDGE_MS, readReconnectMarker } from '../lib/accounts/restore-due.mjs';
import { reconnectCheck, reconnectInstruction } from '../lib/accounts/connrestore.mjs';
import { makeRoot, uuid, addFolder, putRecord, putTranscript } from './fixtures/store.mjs';
import { cworld, cleanupWorlds, A as CA, B as CB, OB as COB } from './fixtures/cliworld.mjs';

const A = uuid('a', 1); const B = uuid('b', 1); const OB = uuid('2', 2);
const MIN = 60_000;
const iso = (ms) => new Date(ms).toISOString();
const roots = [];
afterEach(() => { for (const d of roots.splice(0)) try { rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } });
test.after(() => cleanupWorlds());

const C1 = { name: 'Gmail', url: 'https://gmail.example.test/mcp' };
const C2 = { name: 'Drive', url: 'https://drive.example.test/mcp' };
const entry = (conns, over = {}) => ({ org: null, capturedAt: '2026-01-15T00:00:00.000Z', eventAt: '2026-01-15T00:00:00.000Z', sessionId: 'local_x', serverCount: conns.length, settled: true, withheld: false, connectors: conns, ...over });

/** One transcript assistant line with a tool_use block per tool name (structure only, no message text). */
const putTranscriptFile = (file, tools) => writeFileSync(file, JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: tools.map((name, i) => ({ type: 'tool_use', id: `t${i}`, name, input: {} })) } }) + '\n');

function world({ switchedAgo = 60 * MIN, bSet = 'full' } = {}) {
  const r = makeRoot('afterswitch');
  roots.push(r.root);
  const now = r.ctx.now();
  const sw = now - switchedAgo;
  const accounts = { [A]: entry([{ ...C1, uuid: uuid('e', 1) }, { ...C2, uuid: uuid('e', 2) }]) };
  if (bSet === 'full') accounts[B] = entry([{ ...C2, uuid: uuid('f', 2) }, { ...C1, uuid: uuid('f', 1) }], { org: OB });
  if (bSet === 'unsettled') accounts[B] = entry([{ ...C2, uuid: uuid('f', 2) }], { org: OB, settled: false });
  const writeSets = (a) => writeFileSync(join(r.acc, 'connector-sets.json'), JSON.stringify({ v: 1, cursor: null, accounts: a }));
  writeSets(accounts);
  writeFileSync(join(r.acc, 'switch-history.json'), JSON.stringify([{ at: iso(sw - 600 * MIN), acct: A }, { at: iso(sw), acct: B }]));
  const folder = addFolder(r.store, B, OB);
  const w = { r, ctx: r.ctx, now, sw, folder, writeSets, accounts };
  w.session = (n, startedMs) => { putRecord(folder.path, n, { createdAt: iso(startedMs) }); return uuid('d', n); };
  // 0.5.30: only connectors the session's own transcript calls are named; the default transcript calls both
  w.transcript = join(r.root, 'used-both.jsonl');
  putTranscriptFile(w.transcript, ['mcp__claude_ai_Gmail__search', 'mcp__claude_ai_Drive__list']);
  w.check = (sid, o = {}) => reconnectCheck({ ctx: r.ctx, cfg: {}, active: B, sessionKey: sid, now: w.now, transcript: w.transcript, ...o });
  return w;
}

test('the waiter step writes an early report at the switch, a final one after the settle time, then nothing; state files are untouched', async () => {
  const w = world({ switchedAgo: 2 * MIN });
  const hist = readFileSync(join(w.r.acc, 'switch-history.json'), 'utf8');
  assert.equal(await afterSwitchStep(w.ctx, { now: w.now, queueDir: join(w.r.root, 'q') }), 'early');
  const early = readPostSwitch(w.ctx);
  assert.equal(early.v, 1); assert.equal(early.sw, w.sw); assert.equal(early.stage, 'early');
  assert.equal(early.to, B.slice(0, 8)); assert.equal(early.from, A.slice(0, 8));
  assert.deepEqual(Object.keys(early.steps).sort(), ['artifacts', 'connectorCheck', 'localEntries', 'plugins', 'rcIdentity', 'restore', 'sets', 'stale', 'sweep']);
  assert.ok(early.steps.restore && 'known' in early.steps.restore);
  assert.equal(early.steps.sets.accounts.length, 2);
  assert.ok(early.steps.sets.accounts.every((a) => Array.isArray(a.names)), 'the connector names are in the report (the skill compares them)');
  assert.equal('email' in early.steps.restore, false, 'no address is kept');
  assert.equal(await afterSwitchStep(w.ctx, { now: w.now + MIN }), null, 'nothing owed before the settle time');
  assert.equal(await afterSwitchStep(w.ctx, { now: w.sw + FINAL_AFTER_MS + 1 }), 'final');
  assert.equal(readPostSwitch(w.ctx).stage, 'final');
  assert.equal(await afterSwitchStep(w.ctx, { now: w.sw + FINAL_AFTER_MS + 5 * MIN }), null, 'final is written once');
  assert.equal(readFileSync(join(w.r.acc, 'switch-history.json'), 'utf8'), hist, 'switch-history.json is only read');
  assert.equal(JSON.stringify(Object.keys(readPostSwitch(w.ctx))), JSON.stringify(['v', 'sw', 'to', 'from', 'builtAt', 'stage', 'steps']));
});

test('0.5.27: a local entry held for an account connector is "held (account connector in use)", never listed as needing sign-in; an un-held one that needs sign-in is', async () => {
  const w = world({ switchedAgo: 2 * MIN });
  const row = (name, state, auth) => ({ name, url: `https://${name}.example.test/mcp`, action: 'present', state, auth, note: null });
  writeFileSync(join(w.r.acc, 'local-entries.json'), JSON.stringify({
    v: 1,
    entries: { gmail: { url: 'https://gmail.example.test/mcp', origin: 'added', auth: 'needs-auth', held: true }, drive: { url: 'https://drive.example.test/mcp', origin: 'added', auth: 'needs-auth', held: false } },
    denied: ['gmail'],
    last: { at: w.now, listedAt: w.now, error: null, entries: [row('gmail', 'held', 'needs-auth'), row('drive', 'loaded', 'needs-auth')] },
  }));
  const rep = await buildReport(w.ctx, { now: w.now });
  assert.deepEqual(rep.steps.localEntries.held, ['gmail']);
  assert.deepEqual(rep.steps.localEntries.notOk, ['drive'], 'only the un-held entry needs sign-in');
  const line = formatReport(rep).find((l) => l.startsWith('local connector entries'));
  assert.match(line, /held \(account connector in use\): gmail/);
  assert.match(line, /needs sign-in or not ok: drive/);
  assert.doesNotMatch(line, /not ok: [^;]*gmail/);
});

test('a newer switch gets a new report; no switch recorded gives no report and no file', async () => {
  const w = world({ switchedAgo: 2 * MIN });
  await afterSwitchStep(w.ctx, { now: w.now });
  writeFileSync(join(w.r.acc, 'switch-history.json'), JSON.stringify([{ at: iso(w.sw - 600 * MIN), acct: A }, { at: iso(w.sw), acct: B }, { at: iso(w.sw + MIN), acct: A }]));
  assert.equal(await afterSwitchStep(w.ctx, { now: w.now + 2 * MIN }), 'early');
  assert.equal(readPostSwitch(w.ctx).sw, w.sw + MIN);
  const w2 = world();
  writeFileSync(join(w2.r.acc, 'switch-history.json'), JSON.stringify([{ at: iso(w2.sw), acct: B }]));
  assert.equal(await buildReport(w2.ctx, { now: w2.now }), null);
  assert.equal(await afterSwitchStep(w2.ctx, { now: w2.now }), null);
  assert.equal(existsSync(postSwitchFile(w2.ctx)), false);
});

test('the nudge claim: exactly one caller wins; a done or told switch, an old switch and no switch are quiet', () => {
  const w = world({ switchedAgo: 30 * MIN });
  const acc = w.r.acc;
  assert.equal(afterSwitchQuiet(acc, w.now), false);
  assert.equal(claimAfterSwitchNudge(acc, w.now), w.sw);
  assert.equal(claimAfterSwitchNudge(acc, w.now), null, 'the second caller loses');
  assert.equal(afterSwitchQuiet(acc, w.now), true);
  assert.equal(existsSync(afterSwitchToldFile(acc, w.sw)), true);
  // done before anyone was told: no claim either
  const w2 = world({ switchedAgo: 30 * MIN });
  assert.equal(markAfterSwitchDone(w2.r.acc, undefined, w2.now), w2.sw);
  assert.equal(existsSync(afterSwitchDoneFile(w2.r.acc, w2.sw)), true);
  assert.equal(afterSwitchQuiet(w2.r.acc, w2.now), true);
  assert.equal(claimAfterSwitchNudge(w2.r.acc, w2.now), null);
  // a switch older than the cut-off is not announced
  const w3 = world({ switchedAgo: AFTER_SWITCH_NUDGE_MS + MIN });
  assert.equal(afterSwitchQuiet(w3.r.acc, w3.now), true);
  assert.equal(claimAfterSwitchNudge(w3.r.acc, w3.now), null);
  // no switch (one history entry)
  writeFileSync(join(w3.r.acc, 'switch-history.json'), JSON.stringify([{ at: iso(w3.now - MIN), acct: B }]));
  assert.equal(afterSwitchQuiet(w3.r.acc, w3.now), true);
  // a newer switch re-arms
  writeFileSync(join(acc, 'switch-history.json'), JSON.stringify([{ at: iso(w.sw), acct: B }, { at: iso(w.now - MIN), acct: A }]));
  assert.equal(afterSwitchQuiet(acc, w.now), false);
});

test('a session that cannot take the nudge leaves a memo; the nudged session is finished once the skill marks the switch done', () => {
  const w = world({ switchedAgo: 30 * MIN });
  const acc = w.r.acc;
  assert.equal(afterSwitchQuiet(acc, w.now, 'sess-1'), false);
  noteAfterSwitchSkip(acc, 'sess-1', w.now);
  assert.equal(afterSwitchQuiet(acc, w.now, 'sess-1'), true, 'its own later prompts are quiet');
  assert.equal(afterSwitchQuiet(acc, w.now, 'sess-2'), false, 'another session is not');
  assert.equal(claimAfterSwitchNudge(acc, w.now, 'sess-2'), w.sw);
  assert.equal(nudgedSessionFinished(acc, 'sess-2', w.now), false, 'not before the skill is done');
  markAfterSwitchDone(acc, undefined, w.now);
  assert.equal(nudgedSessionFinished(acc, 'sess-2', w.now), true);
  assert.equal(nudgedSessionFinished(acc, 'sess-3', w.now), false, 'only the nudged session');
});

test('R4: a fresh, not yet settled set still gets the comparison, saying it is partial', async () => {
  const w = world({ bSet: 'unsettled' });
  const sid = w.session(1, w.sw - 120 * MIN);
  const d = await w.check(sid);
  assert.equal(d.act, true, d.reason);
  assert.match(d.text, /Compare with the connectors this session itself uses that this account should have \(a partial list so far/);
  assert.match(d.text, /Drive/);
  assert.doesNotMatch(d.text, /not known/);
  assert.equal(readReconnectMarker(w.r.acc, sid, w.sw).nolist, undefined);
});

test('R4: no list yet -> told "not known" once, held 5 minutes, asked again once the list exists, then never again', async () => {
  const w = world({ bSet: 'none' });
  const sid = w.session(1, w.sw - 120 * MIN);
  const d = await w.check(sid);
  assert.equal(d.act, true);
  assert.match(d.text, /not known yet/);
  const m = readReconnectMarker(w.r.acc, sid, w.sw);
  assert.equal(m.d, 'asked'); assert.equal(m.nolist, true); assert.equal(m.until, w.now + 5 * MIN);
  assert.equal((await w.check(sid)).reason, 'no-list-yet', 'still no list: not asked, held again');
  // the list appears (settled or not)
  w.writeSets({ ...w.accounts, [B]: entry([{ ...C2, uuid: uuid('f', 2) }, { ...C1, uuid: uuid('f', 1) }], { org: OB, settled: false }) });
  const again = await w.check(sid, { now: w.now + 6 * MIN });
  assert.equal(again.act, true, again.reason);
  assert.equal(again.reason, 'asked-again');
  assert.match(again.text, /follow-up/); assert.match(again.text, /Drive, Gmail|Gmail, Drive/); assert.match(again.text, /partial list/);
  assert.equal(readReconnectMarker(w.r.acc, sid, w.sw).until, null);
  assert.equal(readReconnectMarker(w.r.acc, sid, w.sw).nolist, undefined);
  const third = await w.check(sid, { now: w.now + 7 * MIN });
  assert.equal(third.act, false); assert.equal(third.reason, 'already-asked');
});

test('R4: with no list an hour after the switch the marker goes final (until null) and the session is not asked again', async () => {
  const w = world({ switchedAgo: 90 * MIN, bSet: 'none' });
  const sid = w.session(1, w.sw - 120 * MIN);
  const d = await w.check(sid);
  assert.equal(d.act, true);
  assert.equal(readReconnectMarker(w.r.acc, sid, w.sw).until, null);
});

test('the instruction names a partial list and the "not known yet" text', () => {
  assert.match(reconnectInstruction({ expected: ['Gmail'], partial: true }), /a partial list so far/);
  assert.doesNotMatch(reconnectInstruction({ expected: ['Gmail'] }), /a partial list so far/);
  assert.match(reconnectInstruction({ expected: [] }), /not known yet.*asked once more/);
});

test('CLI from a copy of the plugin in a temp folder (no rpm path): the report, --json, --done; the skill points at CLAUDE_PLUGIN_ROOT', () => {
  const root = mkdtempSync(join(tmpdir(), 'ss-copy-'));
  roots.push(root);
  const here = fileURLToPath(new URL('..', import.meta.url));
  cpSync(join(here, 'lib'), join(root, 'lib'), { recursive: true });
  cpSync(join(here, 'package.json'), join(root, 'package.json'));
  const w = cworld({ config: { accountLink: 'off' }, accounts: 2, records: 1 });
  const home = w.home;
  const env = { ...process.env, USERPROFILE: home, HOME: home, APPDATA: join(home, 'AppData', 'Roaming'), XDG_CONFIG_HOME: join(home, '.config'), SESSION_SYNC_TEST_APP_STATE: w.appFile, CLAUDE_PLUGIN_ROOT: root };
  w.setApp({ running: true, signedIn: CB });
  mkdirSync(w.acc, { recursive: true });
  const sw = Date.now() - 20 * MIN;
  writeFileSync(join(w.acc, 'switch-history.json'), JSON.stringify([{ at: iso(sw - 600 * MIN), acct: CA }, { at: iso(sw), acct: CB }]));
  writeFileSync(join(w.acc, 'connector-sets.json'), JSON.stringify({ v: 1, cursor: null, accounts: { [CA]: entry([{ ...C1, uuid: uuid('e', 1) }]), [CB]: entry([{ ...C1, uuid: uuid('f', 1) }], { org: COB }) } }));
  const run = (...a) => spawnSync(process.execPath, [join(root, 'lib', 'cli.mjs'), 'accounts', 'after-switch', ...a], { encoding: 'utf8', timeout: 60000, windowsHide: true, env });
  let r = run('--json');
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.command, 'after-switch'); assert.equal(j.report.sw, sw); assert.equal(j.report.steps.restore.parity, true); assert.equal(j.done, false);
  assert.ok(j.sessionSteps.length >= 2);
  assert.equal(j.usedConnectors.known, false, 'no --session: the used connectors are not known');
  // 0.5.30: --session names the connectors that session's own tool calls used (a tool id may be another account's uuid for the same connector)
  putTranscript(join(home, '.claude', 'projects'), 1, [`mcp__${uuid('f', 1)}__search`, 'Bash']);
  const js = JSON.parse(run('--json', '--session', uuid('d', 1)).stdout);
  assert.equal(js.usedConnectors.known, true);
  assert.deepEqual(js.usedConnectors.names, ['Gmail']);
  putTranscript(join(home, '.claude', 'projects'), 2, ['Bash']);
  assert.deepEqual(JSON.parse(run('--json', '--session', uuid('d', 2)).stdout).usedConnectors.names, []);
  assert.ok(!existsSync(afterSwitchDoneFile(w.acc, sw)));
  r = run('--done');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /marked done/); assert.match(r.stdout, /switch at /);
  assert.ok(existsSync(afterSwitchDoneFile(w.acc, sw)), 'done mark written');
  assert.doesNotMatch(r.stdout, /^\d+\. /m, '--done on a switch just marked: no session steps printed');
  assert.equal(claimAfterSwitchNudge(w.acc, Date.now()), null, 'no nudge after done');
  r = run();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /already marked done/); assert.doesNotMatch(r.stdout, /^\d+\. /m, 'a done switch prints no session steps');
  r = run('--json');
  const jd = JSON.parse(r.stdout);
  assert.equal(jd.done, true); assert.deepEqual(jd.sessionSteps, []);
  const skill = readFileSync(join(here, 'skills', 'after-switch', 'SKILL.md'), 'utf8');
  assert.match(skill, /\$\{CLAUDE_PLUGIN_ROOT\}\/lib\/cli\.mjs" accounts after-switch/);
  assert.doesNotMatch(skill, /rpm[\\/]/);
  assert.match(skill, /^---\r?\ndescription: .*switched.*\r?\n---/s);
});

test('0.9.5 the report says how many conversations were rewritten and how many running CLIs were left', async () => {
  const w = world({ switchedAgo: 2 * MIN });
  const none = await buildReport(w.ctx, { now: w.now, queueDir: join(w.r.root, 'q') });
  assert.deepEqual(none.steps.rcIdentity, { recorded: false, rewritten: 0, running: 0 });
  assert.match(formatReport(none).join('\n'), /conversation identity.*not recorded for this switch/);
  const { writeIdentityDone } = await import('../lib/accounts/transcript-identity.mjs');
  assert.ok(writeIdentityDone(w.ctx, { acct: B, at: w.sw, doneAt: w.now, changed: 5, changedFiles: 3, failed: 0, running: [{ cli: 'abcdef12', rows: 2 }] }));
  const rep = await buildReport(w.ctx, { now: w.now, queueDir: join(w.r.root, 'q') });
  assert.deepEqual(rep.steps.rcIdentity, { recorded: true, rewritten: 3, running: 1 });
  assert.match(formatReport(rep).join('\n'), /3 conversation\(s\) rewritten, 1 running CLI\(s\) left/);
});
