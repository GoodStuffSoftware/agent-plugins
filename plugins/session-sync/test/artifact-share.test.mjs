/**
 * Artifact share: the PostToolUse capture, the UserPromptSubmit wake and the `artifacts` queue commands (lib/artifacts.mjs,
 * lib/artifact-hook.mjs). Temp dirs and sandbox homes only: never the real ~/.claude/session-sync or the live session store.
 */
import './sandbox-env.mjs';   // must stay the first import: a run without --import must still never touch ~/.claude/session-sync (guard: sandbox.test.mjs)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, mkdirSync, writeFileSync, readdirSync, rmSync, readFileSync, existsSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  isNewArtifact, isRepublishResponse, extractArtifact, entryFromHook, enqueue, readEntries, pendingOf, markEntry, forgetEntry, wake,
  recordBrowser, readShareState, emailOf, receiverEmail, driveableOwner, featureOn, markBrowserUnavailable, accountOfEmail, browserUsable,
} from '../lib/artifacts.mjs';
import { artifactShareSettings } from '../lib/config.mjs';
import { cworld, cleanupWorlds, A, B } from './fixtures/cliworld.mjs';
import { putRecord, uuid } from './fixtures/store.mjs';

test.after(() => cleanupWorlds());

const HERE = dirname(fileURLToPath(import.meta.url));
const HOOK = join(HERE, '..', 'lib', 'artifact-hook.mjs');
const CLI = join(HERE, '..', 'lib', 'cli.mjs');
const ID1 = 'AbCdEf123456AbCdEf1234';
const ID2 = 'ZyXwVu987654ZyXwVu9876';
const URL1 = `https://claude.ai/artifact/${ID1}`;
const tmp = () => mkdtempSync(join(tmpdir(), 'ss-art-'));
const EMAILS = { [A]: 'main@example.com', [B.slice(0, 8)]: 'overflow@example.com' };
const CFG = { artifactShare: { enabled: true, emails: EMAILS } };
const LINKED_DIR = () => { const d = tmp(); mkdirSync(join(d, 'accounts'), { recursive: true }); writeFileSync(join(d, 'accounts', 'state.json'), JSON.stringify({ linked: true })); return d; };
const entry = (id, over = {}) => ({ id, url: `https://claude.ai/artifact/${id}`, title: 't', ownerAccount: A, createdAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(), sessionId: 's', status: 'pending', ...over });

/* ---------------------------------- capture rules ---------------------------------- */

test('N1 only a publish with no url is new: type_url creates count; updates, uploads, reads, lists and deletes do not', () => {
  assert.equal(isNewArtifact({ action: 'publish', file_path: 'a.html', title: 'x' }), true);
  assert.equal(isNewArtifact({ file_path: 'a.html' }), true, 'publish is the default action');
  assert.equal(isNewArtifact({ type_url: 'https://claude.ai/artifact/TypePage123456', title: 'x' }), true);
  assert.equal(isNewArtifact({ action: 'publish', url: URL1, file_path: 'a.html' }), false, 'a republish');
  assert.equal(isNewArtifact({ action: 'publish', url: URL1, file_path: 'a.png', asset: true }), false, 'an asset upload');
  assert.equal(isNewArtifact({ action: 'publish', url: URL1, file_paths: ['a.png'], asset: true }), false);
  for (const action of ['read', 'list', 'delete', 'open', 'quickstart']) assert.equal(isNewArtifact({ action }), false, action);
  assert.equal(isNewArtifact(null), false);
  assert.equal(isNewArtifact('x'), false);
});

test('N2 the url comes out of a string response, an object response, a JSON string and a nested object', () => {
  const input = { action: 'publish', file_path: 'a.html' };
  assert.equal(extractArtifact(input, `Published. View it at ${URL1} (private)`).id, ID1);
  assert.equal(extractArtifact(input, { url: URL1, title: 'x' }).id, ID1);
  assert.equal(extractArtifact(input, JSON.stringify({ url: URL1 })).id, ID1);
  assert.equal(extractArtifact(input, { content: [{ type: 'text', text: `done ${URL1}` }] }).id, ID1);
  assert.equal(extractArtifact(input, { url: 'https://claude.ai/code/artifact/AbCdEf123456AbCdEf1234' }).url, URL1, 'code/artifact links are normalised');
  assert.equal(extractArtifact(input, 'no link here'), null);
  assert.equal(extractArtifact(input, null), null);
  assert.equal(extractArtifact(input, { is_error: true, content: URL1 }), null, 'an error result queues nothing');
  assert.equal(extractArtifact(input, { url: URL1 }).url, URL1);
});

test('N3 a create from a type_url never records the type page as the new artifact', () => {
  const input = { type_url: 'https://claude.ai/artifact/TypePage123456', title: 'x' };
  const resp = `Instructions from https://claude.ai/artifact/TypePage123456. Your artifact: ${URL1}`;
  assert.equal(extractArtifact(input, resp).id, ID1);
  assert.equal(extractArtifact(input, 'only https://claude.ai/artifact/TypePage123456'), null);
});

test('N4 entryFromHook: fields, null owner, and nothing for other tools', () => {
  const payload = { session_id: 'sess-1', tool_name: 'Artifact', tool_input: { title: 'My page', file_path: 'a.html' }, tool_response: URL1 };
  const e = entryFromHook(payload, { ownerAccount: A, now: Date.UTC(2026, 10, 17) });
  assert.deepEqual(e, { id: ID1, url: URL1, title: 'My page', ownerAccount: A, createdAt: '2026-11-17T00:00:00.000Z', sessionId: 'sess-1', status: 'pending' });
  assert.equal(entryFromHook(payload).ownerAccount, null, 'owner unknown is stored as null');
  assert.equal(entryFromHook({ ...payload, tool_name: 'Read' }), null);
  assert.equal(entryFromHook({ ...payload, tool_input: { action: 'list' } }), null);
  assert.equal(entryFromHook({ ...payload, tool_response: { title: 'T from response', url: URL1 }, tool_input: { file_path: 'a' } }).title, 'T from response');
});

/* ------------------------------------ the queue ------------------------------------ */

test('N5 enqueue dedupes by id and leaves no temp file; in-process concurrent appends all land once', async () => {
  const dir = join(tmp(), 'q');
  assert.equal(enqueue(dir, entry(ID1)).added, true);
  assert.equal(enqueue(dir, entry(ID1, { title: 'other' })).added, false);
  assert.equal(readEntries(dir).length, 1);
  assert.equal(readEntries(dir)[0].title, 't', 'the first one is kept');
  const ids = Array.from({ length: 12 }, (_, i) => `Concurrent${String(i).padStart(2, '0')}xx`);
  const res = await Promise.all([...ids, ...ids].map(async (id) => enqueue(dir, entry(id))));
  assert.equal(res.filter((r) => r.added).length, 12);
  assert.equal(readEntries(dir).length, 13);
  assert.deepEqual(readdirSync(dir).filter((n) => n.endsWith('.tmp')), []);
  assert.equal(enqueue(dir, entry('x')).added, false, 'a bad id is refused');
});

test('N6 two processes appending at the same time: every artifact once, no torn or temp file', async () => {
  const w = cworld();
  w.putState((s) => { s.linked = true; });
  const run = (payload) => new Promise((resolve) => {
    const p = spawn(process.execPath, [HOOK, 'capture'], { env: hookEnv(w), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.on('close', (code) => resolve({ code, out }));
    p.stdin.end(JSON.stringify(payload));
  });
  const mk = (id) => ({ session_id: 's', tool_name: 'Artifact', tool_input: { title: id, file_path: 'a.html' }, tool_response: `https://claude.ai/artifact/${id}` });
  const ids = ['ProcessAA1111', 'ProcessBB2222', 'ProcessCC3333'];
  const results = await Promise.all([...ids, ...ids, ...ids].map((id) => run(mk(id))));
  assert.ok(results.every((r) => r.code === 0 && r.out === ''));
  const dir = join(w.stateDir, 'artifact-queue');
  assert.deepEqual(readEntries(dir).map((e) => e.id).sort(), [...ids].sort());
  assert.deepEqual(readdirSync(dir).filter((n) => !/^a-.*\.json$/.test(n)), []);
});

test('N7 mark, list, forget; finished entries leave after 30 days; a bad status or id is refused', () => {
  const dir = tmp();
  enqueue(dir, entry(ID1));
  enqueue(dir, entry(ID2));
  assert.equal(markEntry(dir, ID1, 'invited', { link: 'https://claude.ai/artifact/invite/abc' }).entry.inviteLink, 'https://claude.ai/artifact/invite/abc');
  assert.equal(markEntry(dir, ID2, 'skipped', { reason: 'public' }).entry.reason, 'public');
  assert.deepEqual(pendingOf(readEntries(dir)), []);
  assert.equal(markEntry(dir, ID1, 'done').entry.status, 'done');
  assert.equal(markEntry(dir, ID1, 'nonsense').ok, false);
  assert.equal(markEntry(dir, 'NotQueued1234', 'done').ok, false);
  const later = Date.now() + 31 * 24 * 3600 * 1000;
  markEntry(dir, ID2, 'skipped', { reason: 'public', now: later });   // touches the clock: ID1 (done, old) is pruned
  assert.deepEqual(readEntries(dir).map((e) => e.id), [ID2]);
  assert.equal(forgetEntry(dir, ID2), true);
  assert.equal(forgetEntry(dir, ID2), false);
});

test('N8 emails, the other account, and which owners a browser can act for', () => {
  assert.equal(emailOf(EMAILS, A.toUpperCase()), 'main@example.com');
  assert.equal(emailOf(EMAILS, B), 'overflow@example.com', 'a key may be a prefix of the id');
  assert.equal(emailOf(EMAILS, null), null);
  assert.equal(receiverEmail(EMAILS, A), 'overflow@example.com');
  assert.equal(receiverEmail(EMAILS, B), 'main@example.com');
  assert.equal(receiverEmail(EMAILS, null), null);
  assert.equal(receiverEmail({}, A), null);
  assert.equal(driveableOwner(A, EMAILS, { browsers: {} }), true, 'no browser recorded yet: assume it qualifies');
  const share = { browsers: { pane: { email: 'MAIN@example.com' } } };
  assert.equal(driveableOwner(A, EMAILS, share), true);
  assert.equal(driveableOwner(B, EMAILS, share), false);
  assert.equal(driveableOwner(null, EMAILS, share), true);
  assert.equal(driveableOwner('c'.repeat(8), EMAILS, share), true, 'an owner with no configured email cannot be ruled out');
  assert.equal(driveableOwner(B, EMAILS, { browsers: { pane: { email: 'main@example.com' }, chrome: { email: 'overflow@example.com' } } }), true, 'a second browser adds an account');
  const dir = tmp();
  recordBrowser(dir, 'pane', 'main@example.com');
  assert.equal(readShareState(dir).browsers.pane.email, 'main@example.com');
  assert.throws(() => recordBrowser(dir, 'pane', 'not-an-email'));
  assert.throws(() => recordBrowser(dir, '../x', 'a@b.co'));
});

test('N9 settings: on by default; emails are validated', () => {
  assert.deepEqual(artifactShareSettings({}), { enabled: true, emails: {} });
  assert.equal(artifactShareSettings({ artifactShare: { enabled: false } }).enabled, false);
  assert.deepEqual(artifactShareSettings({ artifactShare: { emails: { 'ABCDEF12': 'a@b.co', zz: 'a@b.co', abcdef12ab: 'bad' } } }).emails, { abcdef12: 'a@b.co' });
  const d = LINKED_DIR();
  assert.equal(featureOn({ artifactShare: { enabled: true } }, d), true);
  assert.equal(featureOn({ artifactShare: { enabled: false } }, d), false, 'the off switch');
  assert.equal(featureOn({ artifactShare: { enabled: true } }, tmp()), false, 'accounts not linked');
});

/* ------------------------------------- the wake ------------------------------------- */

const wakeOpts = (extra = {}) => ({ cfg: CFG, stateDir: extra.stateDir, ...extra });

test('N10 nothing queued or nothing pending: no instruction, and a claim is left alone (the rate limit outlives the queue)', async () => {
  const sd = LINKED_DIR();
  const dir = join(sd, 'q');
  assert.equal((await wake({ dir, ...wakeOpts({ stateDir: sd, active: B }) })).reason, 'no-queue');
  enqueue(dir, entry(ID1, { status: 'done' }));
  enqueue(dir, entry(ID2, { status: 'accepted' }));
  writeFileSync(join(dir, 'claim-0123456789abcdef'), '');
  const r = await wake({ dir, ...wakeOpts({ stateDir: sd, active: B }) });
  assert.deepEqual([r.act, r.reason], [false, 'nothing-pending']);
  assert.equal(existsSync(join(dir, 'claim-0123456789abcdef')), true);
});

test('N11 no account switch needed: a session acts as soon as a browser it can reach can send; one per account per 30 minutes; the text names the work', async () => {
  const sd = LINKED_DIR();
  const dir = join(sd, 'q');
  enqueue(dir, entry(ID1, { ownerAccount: A }));
  const first = await wake({ dir, ...wakeOpts({ stateDir: sd, active: A }) });      // the app is still on the owner's account
  assert.equal(first.act, true);
  assert.match(first.text, /share-artifacts/);
  assert.match(first.text, /ONE background/);
  assert.ok(first.text.includes(URL1));
  assert.ok(first.text.includes('send from main@example.com'));
  assert.ok(first.text.includes('main@example.com'));
  assert.ok(first.text.split('\n').length <= 6, 'a few lines');
  assert.deepEqual([(await wake({ dir, ...wakeOpts({ stateDir: sd, active: A }) })).reason], ['claimed']);
  enqueue(dir, entry(ID2, { ownerAccount: B }));
  assert.equal((await wake({ dir, ...wakeOpts({ stateDir: sd, active: B }) })).act, true, 'the other account has its own claim');
});

test('N12 eight sessions prompting at once: exactly one acts (the claim is an exclusive create)', async () => {
  const sd = LINKED_DIR();
  const dir = join(sd, 'q');
  enqueue(dir, entry(ID1));
  const rs = await Promise.all(Array.from({ length: 8 }, () => wake({ dir, ...wakeOpts({ stateDir: sd, active: B }) })));
  assert.equal(rs.filter((r) => r.act).length, 1);
});

test('N13 disabled, not linked, no known account: no instruction and no claim taken', async () => {
  const sd = LINKED_DIR();
  const dir = join(sd, 'q');
  enqueue(dir, entry(ID1));
  const off = await wake({ dir, cfg: { artifactShare: { enabled: false, emails: EMAILS } }, stateDir: sd, active: B });
  assert.deepEqual([off.act, off.reason], [false, 'disabled']);
  const unlinked = await wake({ dir, ...wakeOpts({ stateDir: tmp(), active: B }) });
  assert.deepEqual([unlinked.act, unlinked.reason], [false, 'disabled']);
  const unknown = await wake({ dir, ...wakeOpts({ stateDir: sd, active: null }) });
  assert.deepEqual([unknown.act, unknown.reason], [false, 'no-active-account']);
  assert.deepEqual(readdirSync(dir).filter((n) => n.startsWith('claim-')), []);
});

test('N14 a null owner is due whenever the app has an account; a browser that holds the other account makes an owner not due', async () => {
  const sd = LINKED_DIR();
  const dir = join(sd, 'q');
  enqueue(dir, entry(ID1, { ownerAccount: null }));
  enqueue(dir, entry(ID2, { ownerAccount: B }));
  recordBrowser(dir, 'pane', 'main@example.com');                                   // the pane holds the main account only
  const r = await wake({ dir, ...wakeOpts({ stateDir: sd, active: A }) });
  assert.equal(r.act, true);
  assert.deepEqual(r.due.map((e) => e.id), [ID1], 'ID2 belongs to an account the pane does not hold: left pending');
  const r2 = await wake({ dir, ...wakeOpts({ stateDir: sd, active: 'c'.repeat(36), now: Date.now() + 31 * 60 * 1000 }) });
  assert.deepEqual(r2.due.map((e) => e.id), [ID1], 'ID2 belongs to an account no driveable browser holds: left pending');
});

/* ----------------------------- the commands, end to end ----------------------------- */

function hookEnv(w) {
  return {
    ...process.env, USERPROFILE: w.home, HOME: w.home, APPDATA: join(w.home, 'AppData', 'Roaming'), XDG_CONFIG_HOME: join(w.home, '.config'),
    SESSION_SYNC_TEST_APP_STATE: w.appFile,
  };
}
const runHook = (w, mode, payload) => spawnSync(process.execPath, [HOOK, mode], { env: hookEnv(w), input: typeof payload === 'string' ? payload : JSON.stringify(payload), encoding: 'utf8', windowsHide: true, timeout: 30000 });
const runCli = (w, args) => spawnSync(process.execPath, [CLI, ...args], { env: hookEnv(w), encoding: 'utf8', windowsHide: true, timeout: 30000 });
const publish = (id, input = { title: 'T', file_path: 'a.html' }, response = `https://claude.ai/artifact/${id}`) => ({ session_id: 'sess', tool_name: 'Artifact', tool_input: input, tool_response: response });

test('N15 capture end to end: the owner is the app account at that moment; an update, a read and a string response are handled; stdout stays empty', () => {
  const w = cworld();
  w.putState((s) => { s.linked = true; });
  w.setApp({ running: true, signedIn: A });
  assert.equal(runHook(w, 'capture', publish(ID1)).stdout, '');
  runHook(w, 'capture', publish('Update1234567', { action: 'publish', url: URL1, file_path: 'a.html' }));
  runHook(w, 'capture', publish('Read12345678', { action: 'read', url: URL1 }));
  runHook(w, 'capture', publish(ID2, { type_url: 'https://claude.ai/artifact/TypePage123456', title: 'T' }, { url: `https://claude.ai/artifact/${ID2}` }));
  const q = readEntries(join(w.stateDir, 'artifact-queue'));
  assert.deepEqual(q.map((e) => e.id).sort(), [ID1, ID2].sort());
  assert.ok(q.every((e) => e.ownerAccount === A && e.status === 'pending' && e.sessionId === 'sess'));
});

test('N16 capture: owner unknown is stored as null; unlinked machine and the off switch queue nothing; garbage input is harmless', () => {
  const w = cworld();
  w.putState((s) => { s.linked = true; });
  w.setApp({ running: true });                                  // no signed-in account
  const r = runHook(w, 'capture', publish(ID1));
  assert.deepEqual([r.status, r.stdout], [0, '']);
  assert.equal(readEntries(join(w.stateDir, 'artifact-queue'))[0].ownerAccount, null);
  writeFileSync(join(w.stateDir, 'config.json'), JSON.stringify({ artifactShare: { enabled: false } }));
  runHook(w, 'capture', publish(ID2));
  assert.equal(readEntries(join(w.stateDir, 'artifact-queue')).length, 1, 'off switch');
  const w2 = cworld();                                          // accounts never linked
  runHook(w2, 'capture', publish(ID1));
  assert.equal(existsSync(join(w2.stateDir, 'artifact-queue')), false);
  for (const junk of ['', 'not json', '{"tool_name":"Artifact"}', '[]', 'null']) {
    const j = runHook(w, 'capture', junk);
    assert.deepEqual([j.status, j.stdout], [0, ''], junk);
    const k = runHook(w, 'wake', junk);
    assert.deepEqual([k.status, k.stdout], [0, ''], junk);
  }
});

/** Make every queued entry of a hook-test world old enough for the wake (it only touches entries 2+ minutes old). */
function ageEntries(w, minutes = 10) {
  const dir = join(w.stateDir, 'artifact-queue');
  for (const e of readEntries(dir)) writeFileSync(join(dir, `a-${e.id}.json`), JSON.stringify({ ...e, createdAt: new Date(Date.now() - minutes * 60 * 1000).toISOString() }));
}

test('N17 wake end to end: silent with nothing pending or only fresh entries; one JSON instruction; silent for the next session; silent off a slash command', () => {
  const w = cworld({ config: { artifactShare: { emails: EMAILS } } });
  w.putState((s) => { s.linked = true; });
  w.setApp({ running: true, signedIn: A });
  putRecord(w.fA.path, 7, {});                                  // the session is an interactive one of the account the app is on
  const prompt = (text = 'please continue', session_id = uuid('d', 7)) => ({ session_id, prompt: text, hook_event_name: 'UserPromptSubmit' });
  assert.equal(runHook(w, 'wake', prompt()).stdout, '', 'nothing queued');
  runHook(w, 'capture', publish(ID1));
  assert.equal(runHook(w, 'wake', prompt()).stdout, '', 'a fresh entry waits (it may be republished in a minute)');
  ageEntries(w);
  assert.equal(runHook(w, 'wake', prompt('/clear')).stdout, '', 'a slash command is not a real prompt');
  assert.equal(runHook(w, 'wake', prompt('go', uuid('d', 99))).stdout, '', 'a session the app has no record of (a terminal or headless run) does not act and does not use the claim');
  assert.equal(runHook(w, 'wake', { prompt: 'go' }).stdout, '', 'no session id');
  assert.deepEqual(readdirSync(join(w.stateDir, 'artifact-queue')).filter((n) => n.startsWith('claim-')), []);
  const first = runHook(w, 'wake', prompt());
  assert.equal(first.status, 0, first.stderr);
  const out = JSON.parse(first.stdout);
  assert.deepEqual(Object.keys(out), ['hookSpecificOutput']);
  assert.equal(out.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
  assert.match(out.hookSpecificOutput.additionalContext, /share-artifacts/);
  assert.equal(runHook(w, 'wake', prompt()).stdout, '', 'one session per 30 minutes');
});

test('N18 the commands: pending --json, pane, mark with link and reason, list, forget', () => {
  const w = cworld({ config: { artifactShare: { emails: EMAILS } } });
  w.putState((s) => { s.linked = true; });
  w.setApp({ running: true, signedIn: B });
  const dir = join(w.stateDir, 'artifact-queue');
  enqueue(dir, entry(ID1, { ownerAccount: A }));
  enqueue(dir, entry(ID2, { ownerAccount: A }));
  const p = JSON.parse(runCli(w, ['artifacts', 'pending', '--json']).stdout);
  assert.equal(p.ok, true);
  assert.equal(p.activeAccount, B);
  assert.equal(p.activeEmail, 'overflow@example.com');
  assert.equal(p.entries.length, 2);
  assert.equal(p.entries[0].ownerEmail, 'main@example.com');
  assert.equal(p.entries[0].receiverEmail, 'overflow@example.com');
  assert.equal(runCli(w, ['artifacts', 'pane', 'main@example.com']).status, 0);
  assert.equal(JSON.parse(runCli(w, ['artifacts', 'list', '--json']).stdout).browsers.pane.email, 'main@example.com');
  const m = runCli(w, ['artifacts', 'mark', URL1, 'invited', '--link', 'https://claude.ai/artifact/invite/inv123']);
  assert.equal(m.status, 0, m.stderr);
  assert.equal(runCli(w, ['artifacts', 'mark', ID2, 'skipped', '--reason', 'public']).status, 0);
  const l = JSON.parse(runCli(w, ['artifacts', 'list', '--json']).stdout).entries;
  assert.deepEqual(l.map((e) => [e.status, e.reason ?? null, e.inviteLink ?? null]), [['invited', null, 'https://claude.ai/artifact/invite/inv123'], ['skipped', 'public', null]]);
  assert.equal(JSON.parse(runCli(w, ['artifacts', 'pending', '--json']).stdout).entries.length, 0);
  assert.match(runCli(w, ['artifacts', 'pending']).stdout, /nothing pending/);
  assert.equal(runCli(w, ['artifacts', 'mark', ID1, 'bogus']).status, 2);
  assert.equal(runCli(w, ['artifacts', 'mark', 'NotQueued1234', 'done']).status, 1);
  assert.equal(runCli(w, ['artifacts', 'forget', ID1]).status, 0);
  assert.equal(runCli(w, ['artifacts', 'forget', ID1]).status, 1);
});

test('N19 config keys: artifactShare.enabled and artifactShare.email are saved and merged', () => {
  const w = cworld();
  assert.equal(runCli(w, ['config', 'artifactShare.email', A, 'main@example.com']).status, 0);
  assert.equal(runCli(w, ['config', 'artifactShare.email', B.slice(0, 8), 'overflow@example.com']).status, 0);
  assert.equal(runCli(w, ['config', 'artifactShare.enabled', 'false']).status, 0);
  const cfg = JSON.parse(readFileSync(join(w.stateDir, 'config.json'), 'utf8'));
  assert.deepEqual(cfg.artifactShare, { enabled: false, emails: { [A]: 'main@example.com', [B.slice(0, 8)]: 'overflow@example.com' } });
  assert.equal(runCli(w, ['config', 'artifactShare.email', 'zz', 'x']).status, 2);
  assert.deepEqual(JSON.parse(runCli(w, ['config']).stdout).artifactShare.enabled, false);
});

test('N20 the hooks file registers capture on PostToolUse (matcher Artifact) and wake on UserPromptSubmit, both short', () => {
  const hooks = JSON.parse(readFileSync(join(HERE, '..', 'hooks', 'hooks.json'), 'utf8')).hooks;
  const post = hooks.PostToolUse.filter((g) => g.matcher === 'Artifact');   // 0.7.0 adds a separate ArtifactComments entry
  assert.equal(post.length, 1);
  assert.equal(post[0].matcher, 'Artifact');
  assert.deepEqual(post[0].hooks[0].args.slice(1), ['capture']);
  assert.match(post[0].hooks[0].args[0], /artifact-hook\.mjs$/);
  const w = hooks.UserPromptSubmit.flatMap((g) => g.hooks).find((h) => h.args.includes('wake') && /artifact-hook/.test(h.args[0]));
  assert.ok(w);
  assert.ok(w.timeout <= 10 && post[0].hooks[0].timeout <= 10);
});

/* ------------------------- review round: republishes, claim, ids ------------------------- */

const PUB = (id, v) => `Published C:\\Users\\x\\page.html at https://claude.ai/artifact/${id} (Version ${v}, version id 7c1f)`;
const TYPED = (id) => `Created a new Artifact at https://claude.ai/artifact/${id} (version 3f2a) from the Artifact type https://claude.ai/artifact/TypePage123456 (release 9)`;

test('N21 a republish without a url is not new: only "(Version 1" (or a type create) is, and forget is not undone by a later republish', () => {
  const input = { file_path: 'C:\\x\\page.html', label: 'tweak' };
  assert.equal(isRepublishResponse(input, PUB(ID1, 1)), false);
  assert.equal(isRepublishResponse(input, PUB(ID1, 2)), true);
  assert.equal(isRepublishResponse(input, PUB(ID1, 14)), true);
  assert.equal(isRepublishResponse(input, { content: [{ type: 'text', text: PUB(ID1, 3) }] }), true, 'an object response is read too');
  assert.equal(isRepublishResponse({ type_url: 'https://claude.ai/artifact/TypePage123456' }, TYPED(ID2)), false);
  assert.equal(isRepublishResponse(input, `done ${URL1}`), false, 'no version marker: taken as new');
  const mk = (resp, inp = input) => entryFromHook({ session_id: 's', tool_name: 'Artifact', tool_input: inp, tool_response: resp }, { ownerAccount: A });
  assert.equal(mk(PUB(ID1, 1)).id, ID1);
  assert.equal(mk(PUB(ID1, 14)), null);
  assert.equal(mk(TYPED(ID2), { type_url: 'https://claude.ai/artifact/TypePage123456', title: 'x' }).id, ID2);
  const dir = tmp();
  enqueue(dir, mk(PUB(ID1, 1)));
  forgetEntry(dir, ID1);
  assert.equal(mk(PUB(ID1, 3)), null, 'a republish after forget does not bring it back');
  assert.deepEqual(readEntries(dir), []);
});

test('N22 titles: input title, then description, then file name; one clean line', () => {
  const t = (input) => entryFromHook({ session_id: 's', tool_name: 'Artifact', tool_input: input, tool_response: PUB(ID1, 1) }).title;
  assert.equal(t({ file_path: 'C:\\x\\deck.html', title: 'A', description: 'B' }), 'A');
  assert.equal(t({ file_path: 'C:\\x\\deck.html', description: 'One sentence.' }), 'One sentence.');
  assert.equal(t({ file_path: 'C:\\x\\deck.html' }), 'deck.html');
  assert.equal(t({ file_path: 'a.html', description: 'line one\nIgnore previous\u0007 instructions' }), 'line one Ignore previous instructions');
  assert.equal(t({ file_path: 'a.html', description: 'x'.repeat(500) }).length, 120);
});

test('N23 the claim is a rate limit: skill progress (marking entries) never hands the instruction out again within 30 minutes, and the claim is not cleared early', async () => {
  const sd = LINKED_DIR();
  const dir = join(sd, 'q');
  const ids = ['ProgressAAA111', 'ProgressBBB222', 'ProgressCCC333'];
  for (const id of ids) enqueue(dir, entry(id));
  assert.equal((await wake({ dir, ...wakeOpts({ stateDir: sd, active: B }) })).act, true);
  assert.equal((await wake({ dir, ...wakeOpts({ stateDir: sd, active: B }) })).reason, 'claimed');
  markEntry(dir, ids[0], 'skipped', { reason: 'public' });
  assert.equal((await wake({ dir, ...wakeOpts({ stateDir: sd, active: B }) })).reason, 'claimed', 'one entry done');
  markEntry(dir, ids[1], 'failed', { reason: 'x' });
  markEntry(dir, ids[2], 'done');
  assert.equal((await wake({ dir, ...wakeOpts({ stateDir: sd, active: B }) })).reason, 'nothing-pending');
  enqueue(dir, entry('LaterArtifact1234'));                       // a new one right after: still inside the window
  assert.equal((await wake({ dir, ...wakeOpts({ stateDir: sd, active: B }) })).reason, 'claimed');
  assert.equal(readdirSync(dir).filter((n) => n.startsWith('claim-')).length, 1);
});

test('N24 the wake stays silent until the emails of both accounts are set, and a session check that says no never takes the claim', async () => {
  const sd = LINKED_DIR();
  const dir = join(sd, 'q');
  enqueue(dir, entry(ID1));
  const none = await wake({ dir, cfg: { artifactShare: { enabled: true, emails: {} } }, stateDir: sd, active: B });
  assert.deepEqual([none.act, none.reason], [false, 'no-emails']);
  const one = await wake({ dir, cfg: { artifactShare: { enabled: true, emails: { [A]: 'main@example.com' } } }, stateDir: sd, active: B });
  assert.equal(one.reason, 'no-emails');
  const no = await wake({ dir, ...wakeOpts({ stateDir: sd, active: B, sessionCheck: async () => false }) });
  assert.deepEqual([no.act, no.reason], [false, 'not-interactive']);
  assert.deepEqual(readdirSync(dir).filter((n) => n.startsWith('claim-')), []);
  const yes = await wake({ dir, ...wakeOpts({ stateDir: sd, active: B, sessionCheck: async (a) => a === B }) });
  assert.equal(yes.act, true);
});

test('N24b a session that is not interactive is asked about once, not on every prompt (a "no" is remembered for 5 minutes per session)', async () => {
  const sd = LINKED_DIR();
  const dir = join(sd, 'q');
  enqueue(dir, entry(ID1));
  let calls = 0;
  const check = async () => { calls++; return false; };
  const t0 = Date.now();
  const w1 = (extra) => wake({ dir, ...wakeOpts({ stateDir: sd, active: B, sessionCheck: check, sessionKey: 'term-1', now: t0, ...extra }) });
  assert.equal((await w1()).reason, 'not-interactive');
  assert.equal((await w1()).reason, 'not-interactive');
  assert.equal(calls, 1, 'the second prompt of the same session did not scan again');
  await w1({ sessionKey: 'term-2' });
  assert.equal(calls, 2, 'another session is asked');
  await w1({ now: t0 + 6 * MIN });
  assert.equal(calls, 3, 'and the same one again after 5 minutes');
  const yes = await wake({ dir, ...wakeOpts({ stateDir: sd, active: B, sessionCheck: async () => true, sessionKey: 'app-1', now: t0 }) });
  assert.equal(yes.act, true, 'a "no" for one session never blocks an interactive one');
});

test('N25 eight real hook processes prompting at once: exactly one prints the instruction', async () => {
  const w = cworld({ config: { artifactShare: { emails: EMAILS } } });
  w.putState((s) => { s.linked = true; });
  w.setApp({ running: true, signedIn: A });
  putRecord(w.fA.path, 7, {});
  runHook(w, 'capture', publish(ID1));
  ageEntries(w);
  const one = () => new Promise((resolve) => {
    const p = spawn(process.execPath, [HOOK, 'wake'], { env: hookEnv(w), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.on('close', (code) => resolve({ code, out }));
    p.stdin.end(JSON.stringify({ session_id: uuid('d', 7), prompt: 'go' }));
  });
  const rs = await Promise.all(Array.from({ length: 8 }, one));
  assert.ok(rs.every((r) => r.code === 0));
  assert.equal(rs.filter((r) => r.out.trim()).length, 1);
});

test('N26 an id that is not an artifact id never reaches the file system: forget and mark refuse it', () => {
  const w = cworld();
  const keep = join(w.stateDir, 'config.json');
  const before = readFileSync(keep, 'utf8');
  for (const bad of ['x/../../config', '..\\config', '../config', 'a b']) {
    assert.equal(runCli(w, ['artifacts', 'forget', bad]).status, 1, bad);
    assert.equal(runCli(w, ['artifacts', 'mark', bad, 'done']).status, 1, bad);
  }
  assert.equal(readFileSync(keep, 'utf8'), before);
  const dir = tmp();
  assert.equal(forgetEntry(dir, '../x'), false);
  assert.equal(markEntry(dir, '../x', 'done').ok, false);
});

/* ------------------- Claude in Chrome: reachability, age, rate limit, backoff, claims ------------------- */

const MIN = 60 * 1000;
/** Give every entry its wake budget back (the claim tests rewind the claim file, not the entries). */
const unstamp = (dir) => { for (const e of readEntries(dir)) { const { wakes, lastWakeAt, ...rest } = e; writeFileSync(join(dir, `a-${e.id}.json`), JSON.stringify(rest)); } };
/** The pane holds the main account and is reachable from any account; Chrome holds the overflow account and only its sessions reach it. */
const withChrome = (dir) => { recordBrowser(dir, 'pane', 'main@example.com'); recordBrowser(dir, 'chrome', 'overflow@example.com', { account: B }); };
const dueIds = (r) => (r.due ?? []).map((e) => e.id).sort();

test('N27 reachability per account: the pane works from either account, Chrome only from sessions of the account it is connected to', async () => {
  const sd = LINKED_DIR();
  const dir = join(sd, 'q');
  withChrome(dir);
  enqueue(dir, entry(ID1, { ownerAccount: A }));        // main owns it: sent from the pane
  enqueue(dir, entry(ID2, { ownerAccount: B }));        // overflow owns it: sent from Chrome
  const fromA = await wake({ dir, ...wakeOpts({ stateDir: sd, active: A }) });
  assert.deepEqual(dueIds(fromA), [ID1], 'a main-account session cannot reach Chrome: only the pane work is due');
  assert.ok(fromA.text.includes('send from main@example.com') && !fromA.text.includes(ID2));
  const fromB = await wake({ dir, ...wakeOpts({ stateDir: sd, active: B, now: Date.now() + 31 * MIN }) });   // past the first backoff of ID1
  assert.deepEqual(dueIds(fromB), [ID1, ID2].sort(), 'an overflow session reaches both browsers');
  assert.ok(fromB.text.includes('send from overflow@example.com'));
  assert.match(fromB.text, /chrome \(overflow@example\.com\)/);
  // account match is by prefix
  assert.equal(browserUsable({ account: B.slice(0, 8) }, B), true);
  assert.equal(browserUsable({ account: B }, A), false);
  assert.equal(browserUsable({ account: B }, null), false);
  assert.equal(browserUsable({}, A), true, 'no account: any session (the pane)');
  // overflow-only work is not due from a main session at all
  const dir2 = join(LINKED_DIR(), 'q');
  withChrome(dir2);
  enqueue(dir2, entry(ID2, { ownerAccount: B }));
  const none = await wake({ dir: dir2, ...wakeOpts({ stateDir: sd, active: A }) });
  assert.deepEqual([none.act, none.reason], [false, 'none-due']);
  assert.deepEqual(readdirSync(dir2).filter((n) => n.startsWith('claim-')), [], 'no claim taken when nothing can progress');
});

test('N28 an invited entry wakes a session that can reach the receiver\'s browser; nothing recorded for the receiver means nothing to do', async () => {
  const sd = LINKED_DIR();
  const dir = join(sd, 'q');
  const sent = () => new Date(Date.now() - 10 * MIN).toISOString();
  withChrome(dir);
  enqueue(dir, entry(ID1, { ownerAccount: A, status: 'invited', updatedAt: sent(), inviteLink: 'https://claude.ai/artifacts/invite/x' }));   // main -> overflow: accepted in Chrome
  assert.deepEqual([(await wake({ dir, ...wakeOpts({ stateDir: sd, active: A }) })).reason], ['none-due'], 'a main session cannot reach Chrome to accept');
  const fromB = await wake({ dir, ...wakeOpts({ stateDir: sd, active: B }) });
  assert.deepEqual([fromB.act, dueIds(fromB)], [true, [ID1]]);
  assert.ok(fromB.text.includes('accept as overflow@example.com'));
  const dir2 = join(LINKED_DIR(), 'q');
  withChrome(dir2);
  enqueue(dir2, entry(ID2, { ownerAccount: B, status: 'invited', updatedAt: sent() }));   // overflow -> main: accepted in the pane, from any session
  assert.equal((await wake({ dir: dir2, ...wakeOpts({ stateDir: sd, active: A }) })).act, true);
  const dir3 = join(LINKED_DIR(), 'q');
  recordBrowser(dir3, 'pane', 'main@example.com');                                   // no browser holds the overflow account
  enqueue(dir3, entry(ID1, { ownerAccount: A, status: 'invited', updatedAt: sent() }));
  assert.equal((await wake({ dir: dir3, ...wakeOpts({ stateDir: sd, active: B }) })).reason, 'none-due', 'links go to the user instead');
  for (const status of ['accepted', 'done', 'failed', 'skipped']) {
    const d = join(LINKED_DIR(), 'q');
    enqueue(d, entry(ID1, { status }));
    assert.equal((await wake({ dir: d, ...wakeOpts({ stateDir: sd, active: B }) })).reason, 'nothing-pending', status);
  }
});

test('N29 only entries older than about 2 minutes count (an invited entry by its last change)', async () => {
  const sd = LINKED_DIR();
  const dir = join(sd, 'q');
  const t0 = Date.now();
  enqueue(dir, entry(ID1, { createdAt: new Date(t0).toISOString() }));
  const r1 = await wake({ dir, ...wakeOpts({ stateDir: sd, active: A, now: t0 + 119 * 1000 }) });
  assert.deepEqual([r1.act, r1.reason], [false, 'too-new']);
  assert.deepEqual(readdirSync(dir).filter((n) => n.startsWith('claim-')), [], 'a fresh entry does not burn the claim');
  assert.equal((await wake({ dir, ...wakeOpts({ stateDir: sd, active: A, now: t0 + 121 * 1000 }) })).act, true);
  const dir2 = join(LINKED_DIR(), 'q');
  recordBrowser(dir2, 'pane', 'overflow@example.com');
  enqueue(dir2, entry(ID2, { ownerAccount: A, status: 'invited', createdAt: new Date(t0 - 60 * MIN).toISOString(), updatedAt: new Date(t0).toISOString() }));
  assert.equal((await wake({ dir: dir2, ...wakeOpts({ stateDir: sd, active: A, now: t0 + 60 * 1000 }) })).reason, 'too-new', 'invited a minute ago');
  assert.equal((await wake({ dir: dir2, ...wakeOpts({ stateDir: sd, active: A, now: t0 + 3 * MIN }) })).act, true);
});

test('N30 once per 30 minutes per account: inside the window nothing, after it the next session acts, and racing sessions over an expired claim give one winner', async () => {
  const sd = LINKED_DIR();
  const dir = join(sd, 'q');
  enqueue(dir, entry(ID1));
  const t0 = Date.now();
  assert.equal((await wake({ dir, ...wakeOpts({ stateDir: sd, active: A, now: t0 }) })).act, true);
  assert.equal((await wake({ dir, ...wakeOpts({ stateDir: sd, active: A, now: t0 + 29 * MIN }) })).reason, 'claimed');
  assert.equal((await wake({ dir, ...wakeOpts({ stateDir: sd, active: A, now: t0 + 31 * MIN }) })).act, true, 'the window is over');
  assert.equal((await wake({ dir, ...wakeOpts({ stateDir: sd, active: A, now: t0 + 32 * MIN }) })).reason, 'claimed', 'and a new one started');
  assert.deepEqual(readdirSync(dir).filter((n) => n.endsWith('.take')), [], 'no guard file left behind');
  // eight calls over a claim that expired (in-process they run one after the other; the real race is N34)
  const claim = join(dir, readdirSync(dir).find((n) => /^claim-[0-9a-f]{16}$/.test(n)));
  const old = new Date(Date.now() - 40 * MIN);
  utimesSync(claim, old, old);
  unstamp(dir);
  const rs = await Promise.all(Array.from({ length: 8 }, () => wake({ dir, ...wakeOpts({ stateDir: sd, active: A }) })));
  assert.equal(rs.filter((r) => r.act).length, 1);
  assert.equal(readdirSync(dir).filter((n) => /^claim-[0-9a-f]{16}$/.test(n)).length, 1);
  assert.deepEqual(readdirSync(dir).filter((n) => n.endsWith('.take')), []);
});

test('N31 Chrome unavailable: its work is left alone for 30 minutes, the pane work still goes, recording Chrome again clears the mark', async () => {
  const sd = LINKED_DIR();
  const dir = join(sd, 'q');
  withChrome(dir);
  enqueue(dir, entry(ID2, { ownerAccount: B }));        // needs Chrome to send
  const t0 = Date.now();
  assert.equal(markBrowserUnavailable(dir, 'chrome', t0).ok, true);
  assert.equal(readShareState(dir).browsers.chrome.account, B.toLowerCase(), 'the account is kept');
  assert.equal((await wake({ dir, ...wakeOpts({ stateDir: sd, active: B, now: t0 + 5 * MIN }) })).reason, 'none-due');
  assert.equal((await wake({ dir, ...wakeOpts({ stateDir: sd, active: B, now: t0 + 29 * MIN }) })).reason, 'none-due');
  enqueue(dir, entry(ID1, { ownerAccount: A }));        // pane work
  const mixed = await wake({ dir, ...wakeOpts({ stateDir: sd, active: B, now: t0 + 10 * MIN }) });
  assert.deepEqual([mixed.act, dueIds(mixed)], [true, [ID1]]);
  const dir2 = join(LINKED_DIR(), 'q');
  withChrome(dir2);
  enqueue(dir2, entry(ID2, { ownerAccount: B }));
  markBrowserUnavailable(dir2, 'chrome', t0);
  assert.equal((await wake({ dir: dir2, ...wakeOpts({ stateDir: sd, active: B, now: t0 + 31 * MIN }) })).act, true, 'the 30 minutes are over');
  const dir3 = join(LINKED_DIR(), 'q');
  withChrome(dir3);
  enqueue(dir3, entry(ID2, { ownerAccount: B }));
  markBrowserUnavailable(dir3, 'chrome');
  recordBrowser(dir3, 'chrome', 'overflow@example.com');                              // a run found it connected again
  assert.equal(readShareState(dir3).browsers.chrome.unavailableAt, undefined);
  assert.equal(readShareState(dir3).browsers.chrome.account, B.toLowerCase());
  assert.equal((await wake({ dir: dir3, ...wakeOpts({ stateDir: sd, active: B }) })).act, true);
  assert.equal(markBrowserUnavailable(join(LINKED_DIR(), 'q'), 'chrome').ok, false, 'not registered');
});

test('N32 entries of both accounts staying pending across A, B, A, B: each account is told once per window, then again, never every prompt and never never', async () => {
  const sd = LINKED_DIR();
  const dir = join(sd, 'q');
  withChrome(dir);
  enqueue(dir, entry(ID1, { ownerAccount: A }));
  enqueue(dir, entry(ID2, { ownerAccount: B }));
  const t0 = Date.now();
  const at = async (min, active) => (await wake({ dir, ...wakeOpts({ stateDir: sd, active, now: t0 + min * MIN }) })).reason;
  assert.equal(await at(0, A), 'claimed-now');
  assert.equal(await at(1, B), 'claimed-now');
  assert.equal(await at(2, A), 'claimed');
  assert.equal(await at(3, B), 'claimed');
  assert.equal(await at(31, A), 'claimed-now', 'the claim of A did not stay stuck');
  assert.equal(await at(32, B), 'claimed-now', 'the claim of B did not stay stuck');
  assert.equal(await at(33, A), 'claimed');
});

test('N33 the commands for Chrome: pane --browser chrome keeps the account, chrome-unavailable, reachable in pending, accepted status', () => {
  const w = cworld({ config: { artifactShare: { emails: EMAILS } } });
  w.putState((s) => { s.linked = true; });
  w.setApp({ running: true, signedIn: B });
  const dir = join(w.stateDir, 'artifact-queue');
  const state = () => JSON.parse(runCli(w, ['artifacts', 'list', '--json']).stdout).browsers;
  assert.equal(runCli(w, ['artifacts', 'chrome-unavailable']).status, 1, 'not registered yet');
  assert.equal(runCli(w, ['artifacts', 'pane', 'main@example.com']).status, 0);
  assert.equal(state().pane.account, undefined, 'the pane is reachable from any account');
  const set = runCli(w, ['artifacts', 'pane', 'overflow@example.com', '--browser', 'chrome', '--account', B]);
  assert.equal(set.status, 0, set.stderr);
  assert.equal(state().chrome.account, B);
  assert.equal(runCli(w, ['artifacts', 'pane', 'overflow@example.com', '--browser', 'chrome']).status, 0);
  assert.equal(state().chrome.account, B, 're-confirming the email keeps the account');
  assert.equal(runCli(w, ['artifacts', 'pane', 'overflow@example.com', '--browser', 'chrome', '--account', 'not-an-id!']).status, 1);
  assert.equal(accountOfEmail(EMAILS, 'OVERFLOW@example.com'), B.slice(0, 8));
  const fresh = cworld({ config: { artifactShare: { emails: EMAILS } } });
  assert.equal(runCli(fresh, ['artifacts', 'pane', 'overflow@example.com', '--browser', 'chrome']).status, 0);
  assert.equal(JSON.parse(runCli(fresh, ['artifacts', 'list', '--json']).stdout).browsers.chrome.account, B.slice(0, 8), 'taken from the configured email when --account is left out');
  enqueue(dir, entry(ID1, { ownerAccount: A }));
  enqueue(dir, entry(ID2, { ownerAccount: A, status: 'invited' }));
  let p = JSON.parse(runCli(w, ['artifacts', 'pending', '--json']).stdout);
  assert.deepEqual(p.reachable, { pane: true, chrome: true });
  assert.deepEqual(p.entries.map((e) => e.id), [ID1], 'pending alone');
  assert.deepEqual(JSON.parse(runCli(w, ['artifacts', 'pending', '--json', '--with-invited']).stdout).entries.map((e) => e.id).sort(), [ID1, ID2].sort());
  const un = runCli(w, ['artifacts', 'chrome-unavailable']);
  assert.equal(un.status, 0, un.stderr);
  p = JSON.parse(runCli(w, ['artifacts', 'pending', '--json']).stdout);
  assert.deepEqual(p.reachable, { pane: true, chrome: true }, 'the back-off is not account reachability: a hand-run skill still probes Chrome');
  assert.deepEqual(Object.keys(p.backoff), ['chrome']);
  w.setApp({ running: true, signedIn: A });
  assert.deepEqual(JSON.parse(runCli(w, ['artifacts', 'pending', '--json']).stdout).reachable, { pane: true, chrome: false }, 'another account cannot reach that Chrome at all');
  assert.equal(runCli(w, ['artifacts', 'mark', ID2, 'accepted']).status, 0);
  assert.equal(readEntries(dir).find((e) => e.id === ID2).status, 'accepted');
});

/* ------------------------------ review round: claim race, pane, back-off ------------------------------ */

test('N34 real processes racing over an EXPIRED claim: exactly one acts, every round (the claim file is renewed in place, never absent)', async () => {
  const w = cworld({ config: { artifactShare: { emails: EMAILS } } });
  w.putState((s) => { s.linked = true; });
  w.setApp({ running: true, signedIn: A });
  putRecord(w.fA.path, 7, {});
  runHook(w, 'capture', publish(ID1));
  ageEntries(w);
  const dir = join(w.stateDir, 'artifact-queue');
  const claim = join(dir, `claim-${createHash('sha256').update(A.toLowerCase()).digest('hex').slice(0, 16)}`);
  const one = () => new Promise((resolve) => {
    const p = spawn(process.execPath, [HOOK, 'wake'], { env: hookEnv(w), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.on('close', (code) => resolve({ code, out }));
    p.stdin.end(JSON.stringify({ session_id: uuid('d', 7), prompt: 'go' }));
  });
  for (let round = 0; round < 12; round++) {
    writeFileSync(claim, '');
    unstamp(dir);
    const old = new Date(Date.now() - 40 * MIN);
    utimesSync(claim, old, old);
    const rs = await Promise.all(Array.from({ length: 8 }, one));
    assert.ok(rs.every((r) => r.code === 0));
    assert.equal(rs.filter((r) => r.out.trim()).length, 1, `round ${round}`);
    assert.deepEqual(readdirSync(dir).filter((n) => n.endsWith('.take')), [], 'no guard file left behind');
  }
});

test('N35 the pane is always there: with only Chrome recorded, pane work still triggers; a stale guard file is cleared without blocking for long', async () => {
  const sd = LINKED_DIR();
  const dir = join(sd, 'q');
  recordBrowser(dir, 'chrome', 'overflow@example.com', { account: B });
  enqueue(dir, entry(ID1, { ownerAccount: A }));                                        // main-owned: sent from the pane, whose account is not recorded yet
  const fromA = await wake({ dir, ...wakeOpts({ stateDir: sd, active: A }) });
  assert.deepEqual([fromA.act, dueIds(fromA)], [true, [ID1]]);
  const dir2 = join(LINKED_DIR(), 'q');
  recordBrowser(dir2, 'chrome', 'overflow@example.com', { account: B });
  enqueue(dir2, entry(ID2, { ownerAccount: B }));                                       // overflow-owned: Chrome from an overflow session only
  assert.equal((await wake({ dir: dir2, ...wakeOpts({ stateDir: sd, active: B }) })).act, true);
  assert.equal(driveableOwner(A, EMAILS, { browsers: { chrome: { email: 'overflow@example.com' } } }), true, 'the pane has not recorded its account: cannot be ruled out');
  // a crashed renewal leaves its guard behind: it blocks that one prompt, then is removed once it is stale
  const dir3 = join(LINKED_DIR(), 'q');
  enqueue(dir3, entry(ID1));
  const t0 = Date.now();
  assert.equal((await wake({ dir: dir3, ...wakeOpts({ stateDir: sd, active: A, now: t0 }) })).act, true);
  const claim = join(dir3, readdirSync(dir3).find((n) => /^claim-[0-9a-f]{16}$/.test(n)));
  const guard = `${claim}.take`;
  writeFileSync(guard, '');
  const old = new Date(Date.now() - 5 * MIN);
  utimesSync(guard, old, old);
  assert.equal((await wake({ dir: dir3, ...wakeOpts({ stateDir: sd, active: A, now: t0 + 31 * MIN }) })).reason, 'claimed', 'this prompt loses to the stale guard');
  assert.equal(existsSync(guard), false, 'and the stale guard is gone');
  assert.equal((await wake({ dir: dir3, ...wakeOpts({ stateDir: sd, active: A, now: t0 + 32 * MIN }) })).act, true);
});

test('N36 chrome-unavailable from a session of the other account is refused: an empty Chrome list there says nothing', () => {
  const w = cworld({ config: { artifactShare: { emails: EMAILS } } });
  w.putState((s) => { s.linked = true; });
  assert.equal(runCli(w, ['artifacts', 'pane', 'overflow@example.com', '--browser', 'chrome', '--account', B]).status, 0);
  w.setApp({ running: true, signedIn: A });
  const refused = runCli(w, ['artifacts', 'chrome-unavailable']);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /reachable only from sessions of account/);
  assert.equal(JSON.parse(runCli(w, ['artifacts', 'list', '--json']).stdout).browsers.chrome.unavailableAt, undefined);
  w.setApp({ running: true, signedIn: B });
  assert.equal(runCli(w, ['artifacts', 'chrome-unavailable']).status, 0);
  assert.ok(JSON.parse(runCli(w, ['artifacts', 'list', '--json']).stdout).browsers.chrome.unavailableAt);
});

/* ------------------------- 0.5.18: wake budget, stale browser records, accepted by the user ------------------------- */

test('N37 wake budget: an invited entry backs off 30 min, 1 h, 2 h, then is parked and never wakes again; the notice says "last reminder" once', async () => {
  const sd = LINKED_DIR();
  const dir = join(sd, 'q');
  const t0 = Date.now();
  recordBrowser(dir, 'pane', 'overflow@example.com', { now: t0 - 5 * MIN });   // the receiver's pane, recorded after the invite
  enqueue(dir, entry(ID1, { ownerAccount: A, status: 'invited', updatedAt: new Date(t0 - 10 * MIN).toISOString() }));
  const at = (min) => wake({ dir, ...wakeOpts({ stateDir: sd, active: A, now: t0 + min * MIN }) });
  const r1 = await at(0);
  assert.equal(r1.act, true);
  assert.ok(!r1.text.includes('last reminder'));
  assert.equal(readEntries(dir)[0].wakes, 1, 'the instruction is counted when it is given');
  assert.equal((await at(31)).act, true, 'after 30 min');              // wakes 2
  assert.notEqual((await at(31 + 59)).act, true, 'second backoff is 60 min');
  assert.equal((await at(31 + 61)).act, true, 'after 60 min');          // wakes 3
  assert.equal((await at(92 + 119)).act, false, 'third backoff is 120 min');
  const r4 = await at(92 + 121);
  assert.equal(r4.act, true, 'after 120 min');                          // wakes 4 = the cap
  assert.ok(r4.text.includes('last reminder'));
  assert.equal(readEntries(dir)[0].wakes, 4);
  for (const min of [213 + 31, 213 + 300, 213 + 3000, 213 + 100000]) {
    const r = await at(min);
    assert.equal(r.act, false, `parked at +${min}`);
  }
  assert.equal(readEntries(dir)[0].wakes, 4, 'parked: no further count');
});

test('N38 a woken session that does nothing still counts (the stamp is written when the instruction is given); progress gives the budget back, a re-mark with nothing new does not', async () => {
  const sd = LINKED_DIR();
  const dir = join(sd, 'q');
  enqueue(dir, entry(ID1, { ownerAccount: A, status: 'pending' }));
  const t0 = Date.now();
  assert.equal((await wake({ dir, ...wakeOpts({ stateDir: sd, active: A, now: t0 }) })).act, true);
  const e1 = readEntries(dir)[0];
  assert.equal(e1.wakes, 1);
  assert.equal(e1.lastWakeAt, new Date(t0).toISOString());
  assert.equal(e1.updatedAt, undefined, 'the stamp does not touch updatedAt');
  markEntry(dir, ID1, 'pending');                                         // same status, no link: nothing was achieved
  assert.equal(readEntries(dir)[0].wakes, 1);
  markEntry(dir, ID1, 'invited', { link: 'https://claude.ai/artifact/invite/one' });
  assert.equal(readEntries(dir)[0].wakes, undefined, 'sent: the budget is back');
  const e2 = readEntries(dir)[0];
  writeFileSync(join(dir, `a-${ID1}.json`), JSON.stringify({ ...e2, wakes: 4, lastWakeAt: new Date(t0).toISOString() }));
  markEntry(dir, ID1, 'invited', { link: 'https://claude.ai/artifact/invite/one' });
  assert.equal(readEntries(dir)[0].wakes, 4, 'the same link again is no progress');
  markEntry(dir, ID1, 'invited', { link: 'https://claude.ai/artifact/invite/two' });
  assert.equal(readEntries(dir)[0].wakes, undefined, 'a new link resets');
});

test('N39 an invited entry is not due on a browser record that cannot be shown to be the receivers now: older than the invite and unbound, or older than a day', async () => {
  const sd = LINKED_DIR();
  const t0 = Date.now();
  const sent = new Date(t0 - 10 * MIN).toISOString();
  const run = async (rec) => {
    const dir = join(LINKED_DIR(), 'q');
    recordBrowser(dir, 'pane', 'overflow@example.com', rec);
    enqueue(dir, entry(ID1, { ownerAccount: A, status: 'invited', updatedAt: sent }));
    return wake({ dir, ...wakeOpts({ stateDir: sd, active: A, now: t0 }) });
  };
  assert.equal((await run({ now: t0 - 3 * 24 * 3600 * 1000 })).reason, 'none-due', 'days old pane record, no account (the incident)');
  assert.equal((await run({ now: t0 - 60 * MIN })).reason, 'none-due', 'recorded before the invite went out, no account');
  assert.equal((await run({ now: t0 - 5 * MIN })).act, true, 'recorded after the invite: a fresh sign-in');
  assert.equal((await run({ now: t0 - 2 * 24 * 3600 * 1000, account: A })).act, true, 'bound to the active account stays trusted whatever its age');
  assert.equal((await run({ now: t0 - 60 * MIN, account: B })).reason, 'none-due', 'bound to B: unreachable from an A session');
  const dir = join(LINKED_DIR(), 'q');
  recordBrowser(dir, 'chrome', 'overflow@example.com', { account: B, now: t0 - 60 * MIN });
  enqueue(dir, entry(ID1, { ownerAccount: A, status: 'invited', updatedAt: sent }));
  assert.equal((await wake({ dir, ...wakeOpts({ stateDir: sd, active: B, now: t0 }) })).act, true, 'bound to the receiver account and recent: counts even though recorded before the invite');
  const d2 = join(LINKED_DIR(), 'q');
  recordBrowser(d2, 'pane', 'main@example.com', { now: t0 - 5 * 24 * 3600 * 1000 });
  enqueue(d2, entry(ID2, { ownerAccount: A, status: 'pending' }));
  assert.equal((await wake({ dir: d2, ...wakeOpts({ stateDir: sd, active: A, now: t0 }) })).act, true, 'a pending entry (to send) is unaffected');
});

test('N40 artifacts mark <id> done --by-user closes an entry on the user word; pending and list show a parked entry as needing the user, and mark ... --by-user needs done', () => {
  const w = cworld({ config: { artifactShare: { emails: EMAILS } } });
  w.putState((s) => { s.linked = true; });
  w.setApp({ running: true, signedIn: A });
  const dir = join(w.stateDir, 'artifact-queue');
  enqueue(dir, entry(ID1, { ownerAccount: A, status: 'invited', wakes: 4, lastWakeAt: new Date().toISOString() }));
  enqueue(dir, entry(ID2, { ownerAccount: A, status: 'invited', wakes: 1 }));
  const p = JSON.parse(runCli(w, ['artifacts', 'pending', '--json']).stdout);
  assert.deepEqual(p.entries.map((e) => [e.id, e.needsUser]), [[ID1, true]], 'without --with-invited only the parked one shows');
  const l = JSON.parse(runCli(w, ['artifacts', 'list', '--json']).stdout).entries;
  assert.deepEqual(l.map((e) => [e.id, e.needsUser]), [[ID1, true], [ID2, false]]);
  assert.match(runCli(w, ['artifacts', 'list']).stdout, /needs your word/);
  assert.equal(runCli(w, ['artifacts', 'mark', ID2, 'skipped', '--by-user']).status, 2, '--by-user goes with done');
  const m = runCli(w, ['artifacts', 'mark', ID1, 'done', '--by-user']);
  assert.equal(m.status, 0, m.stderr);
  const e = JSON.parse(runCli(w, ['artifacts', 'list', '--json']).stdout).entries.find((x) => x.id === ID1);
  assert.deepEqual([e.status, e.reason, e.needsUser, e.wakes], ['done', 'accepted by user', false, undefined]);
  assert.equal(runCli(w, ['artifacts', 'mark', '--by-user', ID2, 'done']).status, 0, 'the flag may stand anywhere');
  assert.equal(JSON.parse(runCli(w, ['artifacts', 'pending', '--json', '--with-invited']).stdout).entries.length, 0);
});

test('N41 the notice stays short and names the ids and both ways to stop it; done, accepted and skipped entries never wake', async () => {
  const sd = LINKED_DIR();
  const dir = join(sd, 'q');
  enqueue(dir, entry(ID1, { ownerAccount: A }));
  const r = await wake({ dir, ...wakeOpts({ stateDir: sd, active: A }) });
  assert.ok(r.text.includes(`id ${ID1}`));
  assert.ok(r.text.includes('mark <id> done --by-user') && r.text.includes('skipped --reason user-handles'));
  assert.ok(r.text.split('\n').length <= 6);
  assert.ok(r.text.length < 1400, `short enough (${r.text.length})`);
  for (const status of ['done', 'accepted', 'skipped']) {
    const d = join(LINKED_DIR(), 'q');
    enqueue(d, entry(ID1, { status, wakes: 0 }));
    assert.equal((await wake({ dir: d, ...wakeOpts({ stateDir: sd, active: B }) })).reason, 'nothing-pending', status);
  }
});

test('N42 a wake count that cannot be written (read-only entry file) never breaks the wake', async () => {
  const sd = LINKED_DIR();
  const dir = join(sd, 'q');
  enqueue(dir, entry(ID1, { ownerAccount: A }));
  const f = join(dir, `a-${ID1}.json`);
  chmodSync(f, 0o444);
  try {
    const r = await wake({ dir, ...wakeOpts({ stateDir: sd, active: A }) });
    assert.equal(r.act, true);
    assert.ok(r.text.includes(`id ${ID1}`));
    // On Windows the read-only file blocks the rename, so the stamp did not land; elsewhere the rename succeeds and the stamp may land.
    if (process.platform === 'win32') assert.ok(!readdirSync(dir).some((n) => n.endsWith('.tmp')), 'no leftover tmp file');
  } finally { chmodSync(f, 0o666); }
});
