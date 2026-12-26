/**
 * 0.5.24: the post-switch connector check (connrestore.mjs reconnectCheck, `artifact-hook.mjs restore`): which sessions are asked, once per switch,
 * the instruction text, the combined text with the restore wake, the config switch and the level-0 cost. Fixture roots only.
 */

import './sandbox-env.mjs';   // must stay the first import: a run without --import must still never touch ~/.claude/session-sync (guard: sandbox.test.mjs)
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, rmSync, existsSync, readdirSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { reconnectCheck, reconnectInstruction, combineInstructions, restoreWake } from '../lib/accounts/connrestore.mjs';
import { reconnectQuiet, reconnectAskedCount } from '../lib/accounts/restore-due.mjs';
import { makeRoot, uuid, addFolder, putRecord } from './fixtures/store.mjs';
import { cworld, cleanupWorlds, A as CA, B as CB, OB as COB } from './fixtures/cliworld.mjs';

const A = uuid('a', 1); const B = uuid('b', 1);
const OB = uuid('2', 2);
const HOOK = fileURLToPath(new URL('../lib/artifact-hook.mjs', import.meta.url));
const MIN = 60_000;
const roots = [];
afterEach(() => { for (const d of roots.splice(0)) try { rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } });
test.after(() => cleanupWorlds());

const C1 = { name: 'Gmail', url: 'https://gmail.example.test/mcp' };
const C2 = { name: 'Drive', url: 'https://drive.example.test/mcp' };
const entry = (conns, over = {}) => ({ org: null, capturedAt: '2026-01-15T00:00:00.000Z', eventAt: '2026-01-15T00:00:00.000Z', sessionId: 'local_x', serverCount: conns.length, settled: true, withheld: false, connectors: conns, ...over });
const iso = (ms) => new Date(ms).toISOString();
/** One transcript assistant line with a tool_use block per tool name (structure only, no message text). */
const assistantLine = (tools) => JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: tools.map((name, i) => ({ type: 'tool_use', id: `t${i}`, name, input: {} })) } }) + '\n';

/** A root where B is the signed-in account (switched to at `sw`), with its connector set, and the sessions n = 1.. as records of B. */
function world({ switchedAgo = 60 * MIN } = {}) {
  const r = makeRoot('reconn');
  roots.push(r.root);
  const now = r.ctx.now();
  const sw = now - switchedAgo;
  writeFileSync(join(r.acc, 'connector-sets.json'), JSON.stringify({ v: 1, cursor: null, accounts: {
    [A]: entry([{ ...C1, uuid: uuid('e', 1) }, { ...C2, uuid: uuid('e', 2) }]),
    [B]: entry([{ ...C2, uuid: uuid('f', 2) }, { ...C1, uuid: uuid('f', 1) }], { org: OB }),
  } }));
  const setHistory = (at) => writeFileSync(join(r.acc, 'switch-history.json'), JSON.stringify([{ at: iso(at - 600 * MIN), acct: A }, { at: iso(at), acct: B }]));
  setHistory(sw);
  const folder = addFolder(r.store, B, OB);
  const w = { r, ctx: r.ctx, now, sw, folder, setHistory };
  /** n: a session of B whose record says it started `startedMs` (absolute). Its CLI session id is the one the check is given. */
  w.session = (n, startedMs, over = {}) => { putRecord(folder.path, n, { createdAt: iso(startedMs), ...over }); return uuid('d', n); };
  // 0.5.30: only connectors the session's own transcript calls are named; the default transcript calls both
  w.transcript = join(r.root, 'used-both.jsonl');
  writeFileSync(w.transcript, assistantLine(['mcp__claude_ai_Gmail__search', 'mcp__claude_ai_Drive__list']));
  w.check = (sid, o = {}) => reconnectCheck({ ctx: r.ctx, cfg: { connectorParity: { reconnectGate: 'always' } }, active: B, sessionKey: sid, now: w.now, transcript: w.transcript, ...o });
  return w;
}

test('a session that started before the switch is asked once; a second prompt is not asked again', async () => {
  const w = world();
  const sid = w.session(1, w.sw - 120 * MIN);
  const d = await w.check(sid);
  assert.equal(d.act, true, d.reason);
  assert.equal((await w.check(sid)).act, false);
  assert.equal((await w.check(sid)).reason, 'already-asked');
  assert.equal(reconnectQuiet(w.r.acc, sid, w.now), true, 'the hook level 0 sees the marker');
  assert.equal(reconnectAskedCount(w.r.acc, w.sw), 1);
});

test('a session that started 5 minutes after the switch is asked once; one that started an hour after is not', async () => {
  const w = world({ switchedAgo: 120 * MIN });
  const near = w.session(1, w.sw + 5 * MIN);
  assert.equal((await w.check(near)).act, true);
  assert.equal((await w.check(near)).act, false);
  const late = w.session(2, w.sw + 60 * MIN);
  const d = await w.check(late);
  assert.equal(d.act, false);
  assert.equal(d.reason, 'started-later');
  assert.equal(reconnectQuiet(w.r.acc, late, w.now), true, 'a not-due session is decided for good: level 0 exits');
  assert.equal(reconnectAskedCount(w.r.acc, w.sw), 1);
});

test('a newer switch re-arms the session', async () => {
  const w = world();
  const sid = w.session(1, w.sw - 120 * MIN);
  assert.equal((await w.check(sid)).act, true);
  assert.equal((await w.check(sid)).act, false);
  w.setHistory(w.now - 5 * MIN);
  assert.equal(reconnectQuiet(w.r.acc, sid, w.now), false, 'a new switch time has no marker yet');
  assert.equal((await w.check(sid)).act, true);
});

test('no switch recorded, a single history entry, or a history that does not end at the active account: never fires', async () => {
  const w = world();
  const sid = w.session(1, w.sw - 120 * MIN);
  rmSync(join(w.r.acc, 'switch-history.json'));
  assert.equal((await w.check(sid)).reason, 'no-switch');
  assert.equal(reconnectQuiet(w.r.acc, sid, w.now), true);
  writeFileSync(join(w.r.acc, 'switch-history.json'), JSON.stringify([{ at: iso(w.sw), acct: B }]));
  assert.equal((await w.check(sid)).reason, 'no-switch');
  writeFileSync(join(w.r.acc, 'switch-history.json'), JSON.stringify([{ at: iso(w.sw - 60 * MIN), acct: B }, { at: iso(w.sw), acct: A }]));
  assert.equal((await w.check(sid)).reason, 'switch-unrecorded');
  assert.equal(reconnectQuiet(w.r.acc, sid, w.now), true, 'a retry marker holds level 0 quiet for 5 minutes');
  assert.equal(reconnectAskedCount(w.r.acc, w.sw), 0);
  // once the switch is recorded and the retry time has passed, the session is asked (a skip marker never blocks the asked write)
  w.setHistory(w.sw);
  const later = w.now + 6 * MIN;
  assert.equal((await w.check(sid, { now: later })).act, true);
  assert.equal(reconnectAskedCount(w.r.acc, w.sw), 1);
});

test('a skip marker (record not found yet) never blocks a later asked write; after the window the skip is final', async () => {
  const w = world({ switchedAgo: 8 * MIN });
  const sid = uuid('d', 31);
  assert.equal((await w.check(sid)).reason, 'not-interactive');
  w.session(31, w.sw - 30 * MIN);
  const later = w.now + 6 * MIN;
  assert.equal(reconnectQuiet(w.r.acc, sid, later), false, 'retry time passed');
  assert.equal((await w.check(sid, { now: later })).act, true);
  assert.equal((await w.check(sid, { now: later })).reason, 'already-asked');
  const w2 = world({ switchedAgo: 120 * MIN });
  const gone = uuid('d', 32);
  assert.equal((await w2.check(gone)).reason, 'not-interactive');
  assert.equal(reconnectQuiet(w2.r.acc, gone, w2.now + 10 * 86400000), true, 'past the window the skip is for good');
});

test('config off: reconnectAfterSwitch false and parity disabled never fire and write no marker', async () => {
  const w = world();
  const sid = w.session(1, w.sw - 120 * MIN);
  assert.equal((await w.check(sid, { cfg: { connectorParity: { reconnectAfterSwitch: false } } })).reason, 'disabled');
  assert.equal((await w.check(sid, { cfg: { connectorParity: { enabled: false } } })).reason, 'disabled');
  assert.deepEqual(readdirSync(w.r.acc).filter((n) => n.startsWith('reconnect-')), []);
  assert.equal((await w.check(sid)).act, true, 'default on');
});

test('a session the app does not list as interactive (scheduled, archived, unknown id) is not asked', async () => {
  const w = world();
  const sched = w.session(1, w.sw - 120 * MIN, { scheduledTaskId: 'task-1' });
  assert.equal((await w.check(sched)).reason, 'not-interactive');
  const arch = w.session(2, w.sw - 120 * MIN, { isArchived: true });
  assert.equal((await w.check(arch)).reason, 'not-interactive');
  assert.equal((await w.check(uuid('d', 77))).reason, 'not-interactive');
  assert.equal(reconnectAskedCount(w.r.acc, w.sw), 0);
});

test('the instruction: tools line, reconnect rule, never set_session_connector_enabled, the expected names, one line to the user', async () => {
  const w = world();
  const d = await w.check(w.session(1, w.sw - 120 * MIN));
  assert.match(d.text, /select:mcp__ccd_connectors__session_connectors_status,mcp__ccd_connectors__reconnect_session_connector/);
  assert.match(d.text, /status "failed" and kind "connector" or "plugin", call reconnect_session_connector/);
  assert.match(d.text, /Never call set_session_connector_enabled/);
  assert.match(d.text, /needs_auth rows except to name them/);
  assert.match(d.text, /should have: Drive, Gmail|should have: Gmail, Drive/);
  assert.match(d.text, /at most one line, and only for needs_auth rows/);
  assert.match(d.text, /type \/mcp to sign in/);
  assert.match(d.text, /do not mention those rows to the user/);
  assert.match(d.text, /Ignore failed rows of any other kind/);
  assert.match(d.text, /otherwise say nothing about the check/);
  assert.ok(!d.text.includes('example.test/mcp') && !d.text.includes(uuid('f', 1)), 'names only');
  assert.match(reconnectInstruction({ expected: [] }), /expected connector list is not known/);
});

test('0.5.30: the session snapshot of old ids counts: a call under an old uuid the sets never held names the connector; without the snapshot it is silent', async () => {
  const w = world();
  const old = uuid('9', 1);
  writeFileSync(w.transcript, assistantLine([`mcp__${old}__search`]));
  const noSnap = w.session(1, w.sw - 120 * MIN);
  assert.equal((await w.check(noSnap)).reason, 'none-used');
  const w2 = world();
  writeFileSync(w2.transcript, assistantLine([`mcp__${old}__search`]));
  const sid = w2.session(1, w2.sw - 120 * MIN, { remoteMcpServersConfig: [{ name: 'Gmail', url: C1.url, uuid: old }] });
  const d = await w2.check(sid);
  assert.equal(d.act, true, d.reason);
  assert.match(d.text, /should have: Gmail\./);
});

test('0.5.30: the first ask with no list known drops needs_auth rows the session did not use', async () => {
  const w = world();
  writeFileSync(join(w.r.acc, 'connector-sets.json'), JSON.stringify({ v: 1, cursor: null, accounts: { [A]: entry([{ ...C1, uuid: uuid('e', 1) }]), [B]: entry([], { org: OB }) } }));
  const d = await w.check(w.session(1, w.sw - 120 * MIN));
  assert.equal(d.act, true, d.reason);
  assert.match(d.text, /not known yet/);
  assert.match(d.text, /with no list, name a needs_auth row only when this session itself has used that connector/);
  assert.match(d.text, /never name a connector this session does not use/);
  const listed = reconnectInstruction({ expected: ['Gmail'] });
  assert.match(listed, /name a needs_auth row only when it is in that list/);
  assert.doesNotMatch(listed, /with no list/);
});

test('0.5.25: local entries from the local-entry state are re-dialed by ToolSearch by name; other user rows are ignored; no state, no rule', async () => {
  const w = world();
  writeFileSync(join(w.r.acc, 'local-entries.json'), JSON.stringify({ v: 1, entries: { bus: { url: 'https://bus.example.test/mcp' }, 'grocery-list': { url: 'https://g.example.test/mcp' } } }));
  const d = await w.check(w.session(1, w.sw - 120 * MIN));
  assert.match(d.text, /kind "user" named bus, grocery-list, run one ToolSearch whose query contains that name/);
  assert.match(d.text, /Other failed user rows are not yours/);
  assert.match(d.text, /needs_auth rows except to name them/);
  assert.ok(!d.text.includes('example.test/mcp'), 'names only');
  const w2 = world();
  assert.doesNotMatch((await w2.check(w2.session(1, w2.sw - 120 * MIN))).text, /kind "user"/);
  assert.match(reconnectInstruction({ expected: [], local: ['x1'] }), /kind "user" named x1,/);
});

test('0.5.25: step 3 counts an expected connector as present when a row has its name OR the session has mcp__<name>__* tools (visualize)', async () => {
  const w = world();
  const d = await w.check(w.session(1, w.sw - 120 * MIN));
  assert.match(d.text, /One counts as present when a row has its name or this session already has tools named mcp__<name>__\*/);
  const t = reconnectInstruction({ expected: ['visualize', 'Gmail'] });
  assert.match(t, /should have: visualize, Gmail\. One counts as present when a row has its name or this session already has tools named mcp__<name>__\*/);
  assert.match(t, /A missing one means/);
});

test('combined: when the restore wake is due too, the hook sends one instruction, check first', async () => {
  const w = world();
  const sid = w.session(1, w.sw - 120 * MIN);
  const rc = await w.check(sid);
  // account B lacks nothing here; build the restore side from a gap: A has Gmail, B only Drive
  writeFileSync(join(w.r.acc, 'connector-sets.json'), JSON.stringify({ v: 1, cursor: null, accounts: {
    [A]: entry([{ ...C1, uuid: uuid('e', 1) }, { ...C2, uuid: uuid('e', 2) }]), [B]: entry([{ ...C2, uuid: uuid('f', 2) }], { org: OB }) } }));
  const cfg = { artifactShare: { emails: { aaaaaaaa: 'ay@example.test', bbbbbbbb: 'bee@example.test' } } };
  const shareState = { browsers: { pane: { email: 'bee@example.test', at: '2026-12-01T00:00:00.000Z' } } };
  const rs = await restoreWake({ ctx: w.ctx, cfg, active: B, shareState, sessionCheck: async () => true, now: w.now });
  assert.equal(rs.act, true, rs.reason);
  const text = combineInstructions(rc.text, rs.text);
  assert.ok(text.indexOf('session_connectors_status') < text.indexOf('restore-connectors skill'), 'check before restore');
  assert.equal(text.split('session-sync: the app just switched').length, 2);
  assert.match(text, /only then, this second item/);
});

test('hook: a due session gets one additionalContext once; the second prompt prints nothing; config off prints nothing; slash prompt prints nothing', () => {
  const w = cworld({ config: { accountLink: 'off', connectorParity: { reconnectGate: 'always' } }, accounts: 2, records: 1 });
  const now = Date.now();
  const sw = now - 30 * MIN;
  const home = w.home;
  const env = { ...process.env, USERPROFILE: home, HOME: home, APPDATA: join(home, 'AppData', 'Roaming'), XDG_CONFIG_HOME: join(home, '.config'), SESSION_SYNC_TEST_APP_STATE: w.appFile };
  w.setApp({ running: true, signedIn: CB });
  mkdirSync(w.acc, { recursive: true });
  writeFileSync(join(w.acc, 'switch-history.json'), JSON.stringify([{ at: iso(sw - 600 * MIN), acct: CA }, { at: iso(sw), acct: CB }]));
  writeFileSync(join(w.acc, 'connector-sets.json'), JSON.stringify({ v: 1, cursor: null, accounts: { [CA]: entry([{ ...C1, uuid: uuid('e', 1) }]), [CB]: entry([{ ...C1, uuid: uuid('f', 1) }], { org: COB }) } }));
  putRecord(w.fB.path, 9, { createdAt: iso(sw - 3600_000) });
  const sid = uuid('d', 9);
  const tp = join(home, 'used-gmail.jsonl');
  writeFileSync(tp, assistantLine(['mcp__claude_ai_Gmail__search']));
  const run = (payload) => spawnSync(process.execPath, [HOOK, 'restore'], { input: JSON.stringify({ transcript_path: tp, ...payload }), encoding: 'utf8', timeout: 30000, windowsHide: true, env });
  let r = run({ session_id: sid, prompt: '/clear' });
  assert.equal(r.status, 0, r.stderr); assert.equal(r.stdout, '');
  r = run({ session_id: sid, prompt: 'hello' });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
  // 0.5.26: the first interactive session after the switch gets the once-per-switch skill nudge (the skill does the connector check itself), not the per-session text
  assert.match(out.hookSpecificOutput.additionalContext, /after-switch/);
  assert.doesNotMatch(out.hookSpecificOutput.additionalContext, /session_connectors_status/);
  // the nudge spent only its own claim: a session that does not run the skill still gets its connector check on the next prompt (once)
  r = run({ session_id: sid, prompt: 'again' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, /session_connectors_status/);
  r = run({ session_id: sid, prompt: 'and again' });
  assert.equal(r.status, 0, r.stderr); assert.equal(r.stdout, '');
  assert.equal(readdirSync(w.acc).filter((n) => /^reconnect-[0-9a-f]{16}.json$/.test(n)).length, 1, 'one marker for the one session');
  // another session keeps only its per-session check
  const sid3 = uuid('d', 7);
  putRecord(w.fB.path, 7, { createdAt: iso(sw - 3600_000) });
  r = run({ session_id: sid3, prompt: 'hello' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, /session_connectors_status/);
  assert.doesNotMatch(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, /after-switch/);
  // config off
  writeFileSync(join(w.stateDir, 'config.json'), JSON.stringify({ notifications: false, connectorParity: { reconnectAfterSwitch: false } }));
  const sid2 = uuid('d', 8);
  putRecord(w.fB.path, 8, { createdAt: iso(sw - 3600_000) });
  r = run({ session_id: sid2, prompt: 'hello' });
  assert.equal(r.status, 0, r.stderr); assert.equal(r.stdout, '');
});

test('0.6.0: the silent reconnect text tells the session to quote each home report value (names like "Google Drive")', () => {
  const t = reconnectInstruction({ silent: true, expected: ['Google Drive', 'Gmail'], sid: '11111111-1111-4111-8111-111111111111', cli: '/x/cli.mjs' });
  assert.match(t, /home report --session 11111111-1111-4111-8111-111111111111 --needs-auth <names>/);
  assert.match(t, /Quote the value of each flag/);
  assert.match(t, /--needs-auth "Google Drive,Gmail"/);
});
