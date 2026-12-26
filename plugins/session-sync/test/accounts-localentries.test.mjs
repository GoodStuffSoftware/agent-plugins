/**
 * localentries.mjs (0.5.22 leg B): plugin-managed user-scope MCP entries (bus, grocery-list) and the deny-by-serverName toggle.
 * A fake `claude` command (a node script over a JSON file) stands in for the real one; settings.json is a fixture file; the live
 * ~/.claude.json and ~/.claude/settings.json are never touched. `claude mcp get` must never be called (the fake logs and fails it).
 */

import './sandbox-env.mjs';   // must stay the first import: a run without --import must still never touch ~/.claude/session-sync (guard: sandbox.test.mjs)
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, rmSync, mkdirSync, readdirSync, existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyLocalEntries, undoLocalEntries, takeLocalEntryNotice, localEntriesStatus, parseMcpList, claudeCommand, readRecord, findClaude, runClaude, syncDenied, rememberClaude } from '../lib/accounts/localentries.mjs';
import { localEntryProblem } from '../lib/config.mjs';
import { makeRoot, uuid } from './fixtures/store.mjs';
import { cworld, cleanupWorlds } from './fixtures/cliworld.mjs';

const A = uuid('a', 1); const B = uuid('b', 1);
const BUS = { name: 'bus', url: 'https://example-bus.example.test/mcp' };
const GR = { name: 'grocery-list', url: 'https://grocery.example.test/mcp' };
const dirs = [];
afterEach(() => { for (const d of dirs.splice(0)) try { rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } delete process.env.FAKE_CLAUDE_STATE; });
test.after(() => cleanupWorlds());

const FAKE = `
import { readFileSync, writeFileSync, appendFileSync, existsSync } from 'node:fs';
const f = process.env.FAKE_CLAUDE_STATE;
const args = process.argv.slice(2);
appendFileSync(f + '.log', args.join(' ') + '\\n');
const st = existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : { servers: {} };
const save = () => writeFileSync(f, JSON.stringify(st));
if (args[0] !== 'mcp') process.exit(64);
if (args[1] === 'list') {
  console.log('Checking MCP server health...');
  for (const [n, s] of Object.entries(st.servers)) console.log(n + ': ' + s.url + ' (HTTP) - ' + (s.auth ? '\\u2713 Connected' : '! Needs authentication'));
  console.log('claude.ai Gmail: https://gmail.example.test/mcp - \\u2713 Connected');
  process.exit(0);
}
if (args[1] === 'add') { const i = args.length; const name = args[i - 2]; const url = args[i - 1]; if (st.servers[name]) { console.error('MCP server ' + name + ' already exists'); process.exit(1); } st.servers[name] = { url, auth: false }; save(); process.exit(0); }
if (args[1] === 'remove') { const name = args[args.length - 1]; delete st.servers[name]; save(); process.exit(0); }
process.exit(9);
`;

/** A fixture world: a fake claude, a settings.json, and a store root with the account sets. */
function world({ servers = {}, settings, sets = { [A]: [], [B]: [] } } = {}) {
  const r = makeRoot('lentries');
  dirs.push(r.root);
  const d = mkdtempSync(join(tmpdir(), 'ss-lentries-'));
  dirs.push(d);
  const script = join(d, 'fake-claude.mjs');
  writeFileSync(script, FAKE);
  const stateFile = join(d, 'fake-state.json');
  writeFileSync(stateFile, JSON.stringify({ servers }));
  process.env.FAKE_CLAUDE_STATE = stateFile;
  const settingsFile = join(d, 'cfg', 'settings.json');
  mkdirSync(join(d, 'cfg'), { recursive: true });
  const original = settings === undefined ? null : JSON.stringify(settings, null, 2) + '\n';
  if (original) writeFileSync(settingsFile, original);
  const putSets = (m) => writeFileSync(join(r.acc, 'connector-sets.json'), JSON.stringify({ v: 1, cursor: null, accounts: Object.fromEntries(Object.entries(m).map(([a, cs]) => [a, { org: null, capturedAt: '2026-01-15T00:00:00.000Z', eventAt: '2026-01-15T00:00:00.000Z', sessionId: 'local_x', serverCount: cs.length, settled: true, withheld: false, connectors: cs }])) }));
  putSets(sets);
  const w = {
    r, ctx: r.ctx, settingsFile, original, script, putSets,
    fake: () => JSON.parse(readFileSync(stateFile, 'utf8')).servers,
    calls: () => (existsSync(`${stateFile}.log`) ? readFileSync(`${stateFile}.log`, 'utf8').trim().split('\n') : []),
    settings: () => JSON.parse(readFileSync(settingsFile, 'utf8')),
    apply: (entries, o = {}) => applyLocalEntries(r.ctx, { cfg: { localEntries: entries }, claude: script, settingsFile, signedIn: B, ...o }),
    undo: (o = {}) => undoLocalEntries(r.ctx, { claude: script, settingsFile, ...o }),
  };
  return w;
}
const accountHas = (...cs) => cs.map((c, i) => ({ name: c.name === 'bus' ? 'Example Bus' : 'Grocery List', url: c.url, uuid: uuid('e', i + 1) }));

test('parseMcpList reads name, url and sign-in state; account connectors (names with a space) are skipped', async () => {
  const m = parseMcpList('Checking...\nbus: https://x.test/mcp (HTTP) - \u2713 Connected\ngrocery-list: https://g.test/mcp (HTTP) - ! Needs authentication\nclaude.ai Gmail: https://m.test/mcp - \u2713 Connected\nlocal: node x.js - \u2713 Connected\n');
  assert.deepEqual([...m.keys()], ['bus', 'grocery-list', 'local']);
  assert.equal(m.get('bus').status, 'connected');
  assert.equal(m.get('grocery-list').status, 'needs-auth');
  assert.equal(m.get('local').url, null);
});

test('claudeCommand: an empty SESSION_SYNC_CLAUDE means no command; a .mjs path runs with node', async () => {
  assert.equal(claudeCommand({}, { SESSION_SYNC_CLAUDE: '' }), null);
  assert.ok(claudeCommand({}, {}));
  const c = claudeCommand({ claude: 'C:/x/fake.mjs' });
  assert.equal(c.cmd, process.execPath);
  assert.deepEqual(c.pre, ['C:/x/fake.mjs']);
});

test('validation: names and URLs the entries may not have', async () => {
  assert.equal(localEntryProblem('bus', 'https://example-bus.example.test/mcp'), null);
  assert.match(localEntryProblem('Bus', 'https://a.test/mcp'), /lowercase/);
  assert.match(localEntryProblem('agent-bus', 'https://a.test/mcp'), /reserved/);
  assert.match(localEntryProblem('plugin-x', 'https://a.test/mcp'), /reserved/);
  assert.match(localEntryProblem('bus', 'http://a.test/mcp'), /https/);
  assert.match(localEntryProblem('bus', 'https://u:p@a.test/mcp'), /no user info/);
  assert.match(localEntryProblem('bus', 'https://a.test/mcp?token=1'), /no user info, query/);
  assert.match(localEntryProblem('bus', 'not a url'), /not valid/);
});

test('apply adds a missing entry at user scope (http transport), records it as added, and never calls `mcp get`', async () => {
  const w = world();
  const r = await w.apply([BUS, GR]);
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(r.entries.map((e) => [e.name, e.action, e.state]), [['bus', 'added', 'loaded'], ['grocery-list', 'added', 'loaded']]);
  assert.deepEqual(Object.keys(w.fake()), ['bus', 'grocery-list']);
  assert.ok(w.calls().includes('mcp add --transport http --scope user bus https://example-bus.example.test/mcp'));
  assert.ok(!w.calls().some((c) => /^mcp get/.test(c)));
  const rec = readRecord(w.ctx);
  assert.equal(rec.entries.bus.origin, 'added');
  assert.equal(rec.entries.bus.auth, 'needs-auth');
  assert.equal(existsSync(w.settingsFile), false, 'nothing to hold off: settings.json is not created');
});

test('apply adopts an existing entry with the same name and URL: no add, recorded as adopted, its sign-in state kept', async () => {
  const w = world({ servers: { bus: { url: BUS.url, auth: true } } });
  const r = await w.apply([BUS]);
  assert.equal(r.entries[0].action, 'adopted');
  assert.equal(r.entries[0].auth, 'connected');
  assert.ok(!w.calls().some((c) => c.startsWith('mcp add')));
  assert.equal(readRecord(w.ctx).entries.bus.origin, 'adopted');
  assert.equal((await w.apply([BUS], { force: true })).entries[0].action, 'ok', 'a second apply changes nothing');
});

test('a same-name entry with another URL is a conflict: left alone, never added over, never denied', async () => {
  const w = world({ servers: { bus: { url: 'https://elsewhere.example.test/mcp', auth: true } }, sets: { [A]: [], [B]: accountHas(BUS) } });
  const r = await w.apply([BUS]);
  assert.equal(r.entries[0].state, 'conflict');
  assert.match(r.entries[0].note, /different URL/);
  assert.ok(!w.calls().some((c) => c.startsWith('mcp add') || c.startsWith('mcp remove')));
  assert.equal(existsSync(w.settingsFile), false);
  assert.equal(w.fake().bus.url, 'https://elsewhere.example.test/mcp');
});

test('deny on when the signed-in account has the connector, off when it lacks it; only deniedMcpServers is touched, with a .bak and no temp files left', async () => {
  const orig = { permissions: { allow: ['mcp__bus__*'] }, model: 'opus', deniedMcpServers: [{ serverName: 'someone-elses' }], env: { A: '1' } };
  const w = world({ settings: orig, sets: { [A]: [], [B]: accountHas(BUS) } });
  const on = await w.apply([BUS, GR]);
  assert.equal(on.entries.find((e) => e.name === 'bus').state, 'held');
  assert.equal(on.entries.find((e) => e.name === 'grocery-list').state, 'loaded');
  const s1 = w.settings();
  assert.deepEqual(s1.deniedMcpServers, [{ serverName: 'someone-elses' }, { serverName: 'bus' }]);
  assert.deepEqual({ ...s1, deniedMcpServers: undefined }, { ...orig, deniedMcpServers: undefined }, 'every other key is untouched (permissions included)');
  assert.equal(readFileSync(`${w.settingsFile}.bak`, 'utf8'), w.original);
  assert.deepEqual(readdirSync(join(w.settingsFile, '..')).sort(), ['settings.json', 'settings.json.bak']);
  assert.equal(readRecord(w.ctx).entries.bus.held, true);
  assert.ok(!w.calls().some((c) => c.startsWith('mcp remove')), 'holding an entry off never removes it (a remove deletes its stored sign-in)');
  // the account switches to one that lacks the connector: the hold is released, the foreign rule stays
  w.putSets({ [A]: accountHas(BUS), [B]: [] });
  const off = await w.apply([BUS, GR], { signedIn: B });
  assert.equal(off.entries.find((e) => e.name === 'bus').state, 'loaded');
  assert.deepEqual(w.settings().deniedMcpServers, [{ serverName: 'someone-elses' }]);
  assert.equal(readRecord(w.ctx).entries.bus.held, false);
  assert.deepEqual(w.settings().permissions, orig.permissions);
});

test('an unknown account or set keeps the entry loading: no deny is written', async () => {
  const w = world({ sets: { [A]: accountHas(BUS) } });   // no captured set for B
  assert.equal((await w.apply([BUS], { signedIn: B })).entries[0].state, 'loaded');
  assert.equal((await w.apply([BUS], { signedIn: null })).entries[0].state, 'loaded');
  assert.equal((await w.apply([BUS], { signedIn: 'cccccccc-0000-4000-8000-000000000003' })).entries[0].state, 'loaded');
  assert.equal(existsSync(w.settingsFile), false);
});

test('a deny rule that was not written by session-sync is left alone and reported; a settings file that is not valid JSON is never rewritten', async () => {
  const w = world({ settings: { deniedMcpServers: [{ serverName: 'bus' }] }, sets: { [B]: accountHas(BUS) } });
  const r = await w.apply([BUS]);
  assert.match(r.notes.join(' '), /not session-sync's/);
  assert.equal(readRecord(w.ctx).denied.length, 0);
  w.putSets({ [B]: [] });
  await w.apply([BUS], { force: true });
  assert.deepEqual(w.settings().deniedMcpServers, [{ serverName: 'bus' }], 'a foreign rule is never released');
  const bad = world({ sets: { [B]: accountHas(BUS) } });
  writeFileSync(bad.settingsFile, '{ not json');
  const r2 = await bad.apply([BUS]);
  assert.equal(r2.ok, false);
  assert.match(r2.error, /not valid JSON/);
  assert.equal(readFileSync(bad.settingsFile, 'utf8'), '{ not json');
  assert.equal(r2.entries[0].state, 'loaded', 'a hold that could not be written is reported as loaded');
});

test('off undoes only what the plugin recorded: its deny marks, the entries it added; adopted entries and foreign rules stay', async () => {
  const w = world({ servers: { bus: { url: BUS.url, auth: true } }, settings: { deniedMcpServers: [{ serverName: 'mine' }], model: 'opus' }, sets: { [B]: accountHas(BUS, GR) } });
  await w.apply([BUS, GR]);   // bus adopted and held, grocery-list added and held
  assert.deepEqual(w.settings().deniedMcpServers, [{ serverName: 'mine' }, { serverName: 'bus' }, { serverName: 'grocery-list' }]);
  const u = await w.undo();
  assert.deepEqual(u.removedEntries, ['grocery-list']);
  assert.deepEqual(u.keptAdopted, ['bus']);
  assert.deepEqual(u.releasedDenies.sort(), ['bus', 'grocery-list']);
  assert.deepEqual(w.settings().deniedMcpServers, [{ serverName: 'mine' }]);
  assert.equal(w.settings().model, 'opus');
  assert.deepEqual(Object.keys(w.fake()), ['bus'], 'the adopted entry is still there');
  assert.deepEqual(readRecord(w.ctx).entries, {});
  assert.deepEqual(w.calls().filter((c) => c.startsWith('mcp remove')), ['mcp remove --scope user grocery-list']);
  // nothing recorded: a second off does nothing
  assert.deepEqual((await w.undo()).removedEntries, []);
  assert.equal(w.calls().filter((c) => c.startsWith('mcp remove')).length, 1);
});

test('the one-time notice: once per entry per machine, says added or now manages, names the permissions rule and never the settings file', async () => {
  const w = world({ servers: { bus: { url: BUS.url, auth: true } } });
  await w.apply([BUS, GR]);
  const t = takeLocalEntryNotice(w.ctx);
  assert.match(t, /now manages the local connector "bus"/);
  assert.match(t, /added the local connector "grocery-list"/);
  assert.match(t, /mcp__grocery-list__\*/);
  assert.match(t, /never edits permissions/);
  assert.equal(takeLocalEntryNotice(w.ctx), null);
  assert.equal(takeLocalEntryNotice(makeRoot('lnotice').ctx), null, 'no record: nothing to say');
});

test('status is a dry run: it reports WARN lines (needs sign-in, conflict, missing) and writes nothing', async () => {
  const w = world({ servers: { bus: { url: BUS.url, auth: false }, 'grocery-list': { url: 'https://other.example.test/mcp', auth: true } } });
  const st = await localEntriesStatus(w.ctx, { cfg: { localEntries: [BUS, GR] }, claude: w.script, settingsFile: w.settingsFile, signedIn: B, live: true });
  assert.match(st.lines.join('\n'), /local connector bus: loaded, needs sign-in/);
  assert.deepEqual(st.warnings.map((x) => x.code).sort(), ['local-entry-conflict', 'local-entry-needs-signin']);
  assert.ok(!w.calls().some((c) => c.startsWith('mcp add') || c.startsWith('mcp remove')));
  assert.deepEqual(readRecord(w.ctx).entries, {});
  assert.equal(await localEntriesStatus(w.ctx, { cfg: { localEntries: [] } }), null);
});

test('with no claude command (the sandbox default) apply changes nothing and reports why', async () => {
  const w = world({ sets: { [B]: accountHas(BUS) } });
  const r = await applyLocalEntries(w.ctx, { cfg: { localEntries: [BUS] }, claude: '', settingsFile: w.settingsFile, signedIn: B });
  assert.equal(r.ok, false);
  assert.match(r.error, /no claude command/);
  assert.equal(existsSync(w.settingsFile), false);
});

test('CLI: add, list, validation, remove; the configuration is the only thing add and list touch', async () => {
  const w = cworld({ config: { accountLink: 'off' } });
  const world2 = world();
  const env = { SESSION_SYNC_CLAUDE: world2.script, FAKE_CLAUDE_STATE: process.env.FAKE_CLAUDE_STATE, CLAUDE_CONFIG_DIR: join(world2.settingsFile, '..') };
  const run = (...a) => w.run(['accounts', 'local-entry', ...a, '--json'], env);
  const cfgNow = () => JSON.parse(readFileSync(join(w.stateDir, 'config.json'), 'utf8')).connectorParity?.localEntries ?? [];
  const ok = run('add', BUS.name, BUS.url);
  assert.equal(ok.status, 0, ok.stderr + ok.stdout);
  assert.deepEqual(cfgNow(), [BUS]);
  assert.equal(run('add', BUS.name, BUS.url).status, 0, 'adding the same entry again is fine');
  assert.equal(run('add', BUS.name, GR.url).status, 2, 'same name, another URL');
  assert.equal(run('add', 'agent-bus', BUS.url).status, 2);
  assert.equal(run('add', 'Bad Name', BUS.url).status, 2);
  assert.equal(run('add', 'x', 'http://a.test/mcp').status, 2);
  assert.equal(run('add', 'x').status, 2);
  assert.equal(run('add', GR.name, GR.url).status, 0);
  const list = run('list');
  assert.equal(list.status, 0);
  assert.deepEqual(JSON.parse(list.stdout).entries.map((e) => e.name), ['bus', 'grocery-list']);
  assert.equal(world2.calls().length, 0, 'add and list never run claude');
  const rm = run('remove', GR.name);
  assert.equal(rm.status, 0, rm.stderr + rm.stdout);
  assert.deepEqual(cfgNow(), [BUS]);
  assert.equal(run('bogus').status, 2);
  const off = run('off');
  assert.equal(off.status, 0, off.stderr + off.stdout);
  assert.deepEqual(cfgNow(), []);
});

/* ---- 0.5.22 fix round ---- */

const winOnly = { skip: process.platform !== 'win32' ? 'a Windows .cmd shim' : false };

test('findClaude prefers claude.exe over claude.cmd; a .cmd shim in a temp dir is found, run through cmd.exe /d /s /c, hidden, and an unsafe argument is refused', winOnly, async () => {
  const w = world({ servers: { bus: { url: BUS.url, auth: true } } });
  const d = mkdtempSync(join(tmpdir(), 'ss-shim-')); dirs.push(d);
  const shim = join(d, 'claude.cmd');
  writeFileSync(shim, `@echo off\r\n"${process.execPath}" "${w.script}" %*\r\n`);
  const env = { PATH: d, ComSpec: process.env.ComSpec };
  assert.equal(findClaude(env, 'win32', d), shim);
  writeFileSync(join(d, 'claude.exe'), '');
  assert.equal(findClaude(env, 'win32', d), join(d, 'claude.exe'), 'the native exe wins over the npm shim');
  rmSync(join(d, 'claude.exe'));
  const c = claudeCommand({ claude: shim }, {}, 'win32');
  assert.equal(c.shim, shim);
  const r = await runClaude(['mcp', 'list'], { claude: shim });
  assert.equal(r.ok, true, r.error ?? r.stderr);
  assert.match(r.stdout, /bus: https:\/\/example-bus/);
  const bad = await runClaude(['mcp', 'add', 'x', 'https://a.test/x"calc'], { claude: shim });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /not safe for cmd\.exe/);
  assert.doesNotMatch(bad.error, /a\.test/, 'the error never prints the url');
  // the recorded path is what the waiter (no PATH) uses: a record with claudePath finds the shim when PATH holds nothing
  const rec = rememberClaude(w.ctx, { env });
  assert.equal(rec, shim);
  assert.equal(readRecord(w.ctx).claudePath, shim);
  assert.ok(claudeCommand({ claudePath: shim }, { PATH: '' }, 'win32').shim, 'the recorded path is run through cmd.exe too');
});

test('runClaude never blocks and gives up at its timeout (async spawn)', async () => {
  const d = mkdtempSync(join(tmpdir(), 'ss-hang-')); dirs.push(d);
  const script = join(d, 'hang.mjs');
  writeFileSync(script, 'setTimeout(() => {}, 60000);');
  let ticks = 0; const t = setInterval(() => { ticks++; }, 20);
  const r = await runClaude(['mcp', 'list'], { claude: script, timeoutMs: 400 });
  clearInterval(t);
  assert.equal(r.ok, false);
  assert.match(r.error, /timed out/);
  assert.ok(ticks >= 5, `the event loop kept running while the child hung (${ticks} ticks)`);
});

test('the 30 minute gate holds for a conflict, an add failure and a missing command: two applies a minute apart make ONE `mcp list`', async () => {
  const w = world({ servers: { bus: { url: 'https://other.example.test/mcp', auth: true } } });
  const T = Date.parse('2026-12-01T10:00:00Z');
  await w.apply([BUS], { now: T });
  await w.apply([BUS], { now: T + 60_000 });
  assert.equal(w.calls().filter((c) => c === 'mcp list').length, 1, 'conflict: the second tick did not list');
  assert.equal(readRecord(w.ctx).last.entries[0].state, 'conflict', 'the conflict is carried on the record without a new list');
  await w.apply([BUS], { now: T + 31 * 60_000 });
  assert.equal(w.calls().filter((c) => c === 'mcp list').length, 2, 'after 30 minutes it tries again');
  // a command that cannot start (ENOENT): same gate, and no "missing" for an unknown list
  const w2 = world();
  const gone = join(tmpdir(), 'ss-no-such-claude', 'claude.exe');
  const a = await applyLocalEntries(w2.ctx, { cfg: { localEntries: [BUS] }, claude: gone, settingsFile: w2.settingsFile, signedIn: B, now: T });
  assert.equal(a.entries[0].state, 'unknown');
  assert.match(a.error, /mcp list failed/);
  let n = 0;
  const run = async () => { n++; return { ok: false, error: 'spawn failed', stdout: '', stderr: '' }; };
  await applyLocalEntries(w2.ctx, { cfg: { localEntries: [BUS] }, run, settingsFile: w2.settingsFile, signedIn: B, now: T + 120_000 });
  assert.equal(n, 0, 'the failed attempt two minutes ago is still inside the gate');
  assert.match(readRecord(w2.ctx).last.error, /mcp list failed/, 'the failure stays on record until the next list');
});

test('ready and status read the waiter\'s last result: no spawn, and a missing or stale result is a WARN (never an error)', async () => {
  const w = world({ servers: { bus: { url: BUS.url, auth: true } } });
  const T = Date.parse('2026-12-01T10:00:00Z');
  const opts = { cfg: { localEntries: [BUS] }, claude: w.script, settingsFile: w.settingsFile, signedIn: B };
  const none = await localEntriesStatus(w.ctx, { ...opts, now: T });
  assert.deepEqual(none.warnings.map((x) => x.code), ['local-entry-unchecked']);
  assert.equal(w.calls().length, 0, 'status did not spawn claude');
  await w.apply([BUS], { now: T });
  const fresh = await localEntriesStatus(w.ctx, { ...opts, now: T + 60_000 });
  assert.deepEqual(fresh.warnings, []);
  assert.equal(fresh.checkedAt, T);
  const calls = w.calls().length;
  const stale = await localEntriesStatus(w.ctx, { ...opts, now: T + 3 * 3600_000 });
  assert.deepEqual(stale.warnings.map((x) => x.code), ['local-entry-stale']);
  assert.equal(w.calls().length, calls, 'still no spawn');
  const live = await localEntriesStatus(w.ctx, { ...opts, now: T + 3 * 3600_000, live: true });
  assert.ok(w.calls().length > calls, '--live runs claude mcp list');
  assert.deepEqual(live.warnings, []);
});

test('settings.json: a change between read and rename is redone once on the new content; a second change gives up; the .bak holds only the original', async () => {
  const w = world({ settings: { model: 'opus' } });
  let fired = 0;
  const other = () => writeFileSync(w.settingsFile, JSON.stringify({ model: 'opus', env: { X: '1' } }, null, 2) + '\n');
  const r1 = syncDenied(w.settingsFile, { hold: ['bus'], ours: [] }, { beforeRename: () => { if (!fired++) other(); } });
  assert.equal(r1.error, null);
  assert.deepEqual(w.settings(), { model: 'opus', env: { X: '1' }, deniedMcpServers: [{ serverName: 'bus' }] }, 'the other writer\'s change survived');
  assert.equal(readFileSync(`${w.settingsFile}.bak`, 'utf8'), w.original, 'the .bak is the pre-plugin original');
  let n = 0;
  const r2 = syncDenied(w.settingsFile, { hold: ['grocery-list'], ours: [] }, { beforeRename: () => { writeFileSync(w.settingsFile, JSON.stringify({ n: ++n, deniedMcpServers: [{ serverName: 'bus' }] })); } });
  assert.match(r2.error, /changed while it was being edited twice/);
  assert.ok(!w.settings().deniedMcpServers.some((e) => e.serverName === 'grocery-list'), 'nothing of ours was written');
  syncDenied(w.settingsFile, { release: ['bus'], ours: ['bus'] }, {});
  assert.equal(readFileSync(`${w.settingsFile}.bak`, 'utf8'), w.original, 'a later write does not replace the .bak');
});

test('names may not start with a hyphen (they would parse as a flag)', () => {
  assert.match(localEntryProblem('--help', 'https://x.example.test/mcp'), /not starting with a hyphen/);
  assert.equal(localEntryProblem('a-b', 'https://x.example.test/mcp'), null);
});
