/**
 * 0.9.1: the connector check judges a task's suspects against the account's settled connector set (captured after the switch) and its waivers;
 * with no such set a suspect is "unconfirmed", and stored flags are re-judged on every take and peek. Fixtures only: synthetic stores, run records,
 * transcripts, sets and waivers in temp folders; the live store, the live transcripts and the live state folder are never read.
 */
import './sandbox-env.mjs';   // must stay the first import: a run without --import must still never touch ~/.claude/session-sync (guard: sandbox.test.mjs)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { makeRoot, addFolder, putRecord, putTasks, makeTask, uuid, setMtime } from './fixtures/store.mjs';
import { connectorCheck, takeConnectorReport, peekConnectorReport, reconcileFlags, noticeText, judgeFindings, settledSetAfter, writeConnectorMarker, readConnectorMarker, flagsFile, noticeFile } from '../lib/accounts/connectors.mjs';

const ME = uuid('a', 1);
const ORG = uuid('f', 1);
const OTHER = uuid('b', 2);
const GMAIL = '97d72450-0000-4000-8000-000000000001';
const GROCERY = '5a5a5a5a-0000-4000-8000-000000000003';
const WB = '7b7b7b7b-0000-4000-8000-000000000004';
const SWITCH = Date.parse('2026-12-09T04:25:00Z');
const HOUR = 3600_000;
const MIN = 60_000;
const iso = (ms) => new Date(ms).toISOString();
const keyOf = (cwd) => cwd.replace(/[^a-zA-Z0-9]/g, '-');
const tool = (u, t) => `mcp__${u}__${t}`;
const GM = ['search_threads', 'get_thread'].map((t) => tool(GMAIL, t));
const GR = ['grocery_search', 'grocery_price_check'].map((t) => tool(GROCERY, t));
const WBT = ['read_file_content', 'search_files'].map((t) => tool(WB, t));
const BASE = ['Bash', 'Read'];
const NAMES = [[GROCERY, 'Grocery List'], [GMAIL, 'Gmail'], [WB, 'workspace-bridge']];
const UNRELATED = { name: 'Unrelated Docs', url: 'https://docs.example.test/mcp', uuid: '99999999-0000-4000-8000-000000000009' };
const GROCERY_SET = { name: 'Grocery List', url: 'https://grocery.example.test/mcp', uuid: '5a5a5a5a-1111-4000-8000-000000000003' };   // the other account's uuid for the same connector
const WB_SET = { name: 'workspace-bridge', url: 'https://bridge.example.test/mcp', uuid: '7b7b7b7b-1111-4000-8000-000000000004' };

/** A world. `settled` (default): both accounts already have a settled set (one unrelated connector) captured after the switch. */
function world({ settled = true } = {}) {
  const r = makeRoot('conn-settled');
  const projects = join(r.root, 'projects');
  mkdirSync(projects, { recursive: true });
  const folder = addFolder(r.store, ME, ORG);
  r.ctx.setNow(SWITCH + HOUR);
  const w = { ...r, projects, folder, n: 0, tasks: [] };
  if (settled) { settle(w, ME, [UNRELATED]); settle(w, OTHER, [UNRELATED]); }
  return w;
}

/** Write (or replace) the stored connector set of `acct`. */
function settle(w, acct, connectors, { at = SWITCH + 12 * MIN, settled = true, withheld = false } = {}) {
  const file = join(w.acc, 'connector-sets.json');
  const cur = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { v: 1, cursor: null, accounts: {} };
  cur.accounts[acct] = { org: ORG, capturedAt: iso(at), eventAt: iso(at), sessionId: 'local_x', serverCount: connectors.length, settled, withheld, intervalStart: iso(SWITCH), connectors };
  writeFileSync(file, JSON.stringify(cur));
}

/** Write the stored waivers: [{account, name}] (a name waiver covers that connector by name). */
function waive(w, list) {
  writeFileSync(join(w.acc, 'connector-waivers.json'), JSON.stringify({ v: 1, waivers: list.map((x) => ({ account: x.account ?? '*', key: `name:${x.name.toLowerCase()}`, name: x.name, since: iso(SWITCH), reason: 'covered by another connector' })) }));
}

function task(w, id, prompt = 'do the thing') {
  const filePath = join(w.root, `${id}.md`);
  writeFileSync(filePath, prompt);
  w.tasks.push(makeTask(id, { filePath }));
  putTasks(w.folder.path, w.tasks);
}

function run(w, taskId, { at, avail = [], called = [], names = [] }) {
  w.n += 1;
  const cwd = `C:\\synthetic\\run-${w.n}`;
  const cliSessionId = uuid('d', w.n);
  const p = putRecord(w.folder.path, w.n, { scheduledTaskId: taskId, cwd, cliSessionId, createdAt: at, lastActivityAt: at, ...(names.length ? { remoteMcpServersConfig: names.map(([u, name]) => ({ uuid: u, name })) } : {}) });
  setMtime(p, at);
  const dir = join(w.projects, keyOf(cwd));
  mkdirSync(dir, { recursive: true });
  const lines = [
    JSON.stringify({ type: 'user', message: 'hello' }),
    JSON.stringify({ type: 'attachment', attachment: { type: 'deferred_tools_delta', addedNames: avail } }),
    ...called.map((name) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name, input: {} }] } })),
  ];
  writeFileSync(join(dir, `${cliSessionId}.jsonl`), lines.join('\n') + '\n');
}

const check = (w, o = {}) => connectorCheck(w.ctx, { projects: w.projects, ...o });
const flagsOf = (w) => JSON.parse(readFileSync(flagsFile(w.ctx), 'utf8'));

/** The live case: the task used Grocery List, Gmail and workspace-bridge; the first run after the switch saw none of them (its list had not settled). */
function liveCase(w, id = 'grocery-list-daily-check') {
  writeConnectorMarker(w.ctx, { at: SWITCH, from: OTHER, to: ME });
  task(w, id);
  run(w, id, { at: SWITCH - 5 * HOUR, avail: [...BASE, ...GR, ...GM, ...WBT], called: [GR[1], GM[0], WBT[0]], names: NAMES });
  run(w, id, { at: SWITCH + MIN, avail: BASE, names: NAMES });
}

test('S1 the live case: a settled set after the switch lists Grocery List and workspace-bridge, Gmail is waived: nothing is flagged', () => {
  const w = world();
  settle(w, ME, [GROCERY_SET, WB_SET]);
  waive(w, [{ account: ME, name: 'Gmail' }]);
  liveCase(w);
  const toasts = [];
  const r = check(w, { toast: (t, b) => toasts.push(b) });
  assert.equal(r.tasks[0].status, 'ok');
  assert.deepEqual(r.flagged, []);
  assert.deepEqual(r.unconfirmed, []);
  assert.deepEqual(toasts, []);
  assert.equal(existsSync(flagsFile(w.ctx)), false);
  assert.equal(existsSync(noticeFile(w.ctx)), false);
  assert.equal(takeConnectorReport(w.ctx), null);
});

test('S2 a connector missing from the settled set is still flagged (confirmed); a waiver for another account does not cover it', () => {
  const w = world();
  settle(w, ME, [WB_SET]);
  waive(w, [{ account: OTHER, name: 'Gmail' }]);
  liveCase(w);
  const toasts = [];
  const r = check(w, { toast: (t, b) => toasts.push(b) });
  assert.deepEqual(r.flagged, ['grocery-list-daily-check']);
  assert.deepEqual(r.tasks[0].findings.map((f) => f.name).sort(), ['Gmail', 'Grocery List']);
  assert.equal(toasts.length, 1);
  assert.match(takeConnectorReport(w.ctx), /will fail silently/);
});

test('S3 no settled set after the switch: unconfirmed, not "will fail silently"; no toast; the notice and the context line say so', () => {
  const cases = [
    () => world({ settled: false }),                                                                                       // no set at all
    () => { const w = world({ settled: false }); settle(w, ME, [GROCERY_SET, WB_SET], { settled: false }); return w; },    // captured, not settled yet
    () => { const w = world({ settled: false }); settle(w, ME, [GROCERY_SET, WB_SET], { withheld: true }); return w; },    // a connector was withheld
    () => { const w = world({ settled: false }); settle(w, ME, [GROCERY_SET, WB_SET], { at: SWITCH - HOUR }); return w; },  // from before the switch
  ];
  for (const setUp of cases) {
    const w = setUp();
    liveCase(w);
    const toasts = [];
    const r = check(w, { toast: (t, b) => toasts.push(b) });
    assert.equal(r.tasks[0].status, 'unconfirmed');
    assert.deepEqual(r.flagged, []);
    assert.deepEqual(r.unconfirmed, ['grocery-list-daily-check']);
    assert.deepEqual(toasts, []);
    assert.equal(r.retired, 'complete', 'the one task is decided; the stored flags are re-judged from here on, no rescan');
    assert.equal(readConnectorMarker(w.ctx), null);
    assert.equal(flagsOf(w).tasks['grocery-list-daily-check'].unconfirmed, true);
    const notice = readFileSync(noticeFile(w.ctx), 'utf8');
    assert.match(notice, /nconfirmed/);
    assert.equal(/fail silently/.test(notice), false);
    assert.equal(/\u2014/.test(notice), false);
    const line = takeConnectorReport(w.ctx);
    assert.match(line, /unconfirmed/);
    assert.equal(/will fail silently/.test(line), false);
    assert.equal(takeConnectorReport(w.ctx), null, 'told once in this state');
  }
});

test('S4 a waiver alone drops that connector before any set settles; the rest stays unconfirmed', () => {
  const w = world({ settled: false });
  waive(w, [{ account: ME, name: 'Gmail' }]);
  liveCase(w);
  const r = check(w);
  assert.deepEqual(r.tasks[0].findings.map((f) => f.name).sort(), ['Grocery List', 'workspace-bridge']);
  assert.equal(r.tasks[0].status, 'unconfirmed');
});

test('S5 a stored unconfirmed flag clears at the next take once the set settles and lists the connectors; the files go with it', () => {
  const w = world({ settled: false });
  liveCase(w);
  check(w);
  assert.equal(existsSync(flagsFile(w.ctx)), true);
  settle(w, ME, [GROCERY_SET, WB_SET]);   // settles later and lists everything but Gmail, which is waived: re-judged on read, no new scan
  waive(w, [{ account: ME, name: 'Gmail' }]);
  assert.equal(takeConnectorReport(w.ctx), null);
  assert.equal(existsSync(flagsFile(w.ctx)), false);
  assert.equal(existsSync(noticeFile(w.ctx)), false);
});

test('S6 a stored unconfirmed flag turns confirmed (and is told again) when the settled set still lacks the connector; a waiver then clears it', () => {
  const w = world({ settled: false });
  liveCase(w);
  check(w);
  assert.match(takeConnectorReport(w.ctx), /unconfirmed/);
  settle(w, ME, [WB_SET]);   // settled: Grocery List and Gmail are really not there
  const line = takeConnectorReport(w.ctx);
  assert.match(line, /will fail silently/);
  assert.match(line, /Grocery List/);
  assert.equal(flagsOf(w).tasks['grocery-list-daily-check'].unconfirmed, false);
  waive(w, [{ account: ME, name: 'Gmail' }, { account: ME, name: 'Grocery List' }]);
  assert.equal(takeConnectorReport(w.ctx), null);
  assert.equal(existsSync(flagsFile(w.ctx)), false);
});

test('S7 the peek re-judges in memory and writes nothing; the take rewrites the files', () => {
  const w = world({ settled: false });
  liveCase(w);
  check(w);
  assert.equal(peekConnectorReport(w.ctx)[0].unconfirmed, true);
  settle(w, ME, [GROCERY_SET, WB_SET]);
  waive(w, [{ account: ME, name: 'Gmail' }]);
  const before = readFileSync(flagsFile(w.ctx), 'utf8');
  assert.deepEqual(peekConnectorReport(w.ctx), []);
  assert.equal(readFileSync(flagsFile(w.ctx), 'utf8'), before, 'the peek wrote nothing');
  assert.equal(reconcileFlags(w.ctx, { persist: true }).tasks['grocery-list-daily-check'], undefined);
  assert.equal(existsSync(flagsFile(w.ctx)), false);
});

test('S8 a "different-id" finding (the prompt hardcodes the old id) is not cleared by the connector being in the set', () => {
  const w = world();
  settle(w, ME, [GROCERY_SET]);
  writeConnectorMarker(w.ctx, { at: SWITCH, from: OTHER, to: ME });
  task(w, 'grocery-list-price-check', `call mcp__${GROCERY}__grocery_price_check`);
  run(w, 'grocery-list-price-check', { at: SWITCH - 3 * HOUR, avail: [...BASE, ...GR], called: [GR[1]], names: NAMES });
  run(w, 'grocery-list-price-check', { at: SWITCH + MIN, avail: [...BASE, ...GR.map((n) => n.replace(GROCERY, GROCERY_SET.uuid))], names: NAMES });
  const r = check(w, { dryRun: true });
  assert.equal(r.tasks[0].status, 'flagged');
  assert.equal(r.tasks[0].findings[0].kind, 'different-id');
});

test('S9 no account to judge against (the marker and the caller name none): unconfirmed, never confirmed', () => {
  const w = world();
  task(w, 'grocery-list-price-check');
  run(w, 'grocery-list-price-check', { at: SWITCH - 3 * HOUR, avail: [...BASE, ...GR], called: [GR[1]], names: NAMES });
  run(w, 'grocery-list-price-check', { at: SWITCH + MIN, avail: BASE, names: NAMES });
  const r = connectorCheck(w.ctx, { projects: w.projects, since: iso(SWITCH), dryRun: true });
  assert.equal(r.tasks[0].status, 'unconfirmed');
});

test('S10 judgeFindings and settledSetAfter: the matching is by uuid, URL or name; a set from before the switch, unsettled or withheld is not used', () => {
  const sets = { accounts: { [ME]: { settled: true, withheld: false, eventAt: iso(SWITCH + MIN), connectors: [{ name: 'Mail Bridge', url: 'https://mail.example.test/mcp', uuid: GMAIL }] } } };
  const env = { sets, waivers: [] };
  const o = { acct: ME, from: OTHER, switchMs: SWITCH, env };
  assert.equal(judgeFindings([{ kind: 'missing', name: 'Gmail', uuid: GMAIL }], o).state, 'clear', 'by uuid');
  assert.equal(judgeFindings([{ kind: 'missing', name: 'Mail Bridge', uuid: GROCERY }], o).state, 'clear', 'by name');
  assert.equal(judgeFindings([{ kind: 'missing', name: 'Grocery List', uuid: GROCERY }], o).state, 'confirmed');
  assert.equal(judgeFindings([{ kind: 'moved', name: 'Grocery List', uuid: GROCERY }], o).state, 'clear', 'a "moved" finding is no alert');
  assert.equal(settledSetAfter(sets, ME, SWITCH + HOUR), null, 'captured before the switch');
  assert.equal(settledSetAfter({ accounts: { [ME]: { ...sets.accounts[ME], settled: false } } }, ME, SWITCH), null);
  assert.equal(settledSetAfter({ accounts: { [ME]: { ...sets.accounts[ME], withheld: true } } }, ME, SWITCH), null);
  assert.ok(settledSetAfter(sets, ME, SWITCH));
  // the set of the account switched from supplies the URL a URL-keyed waiver is matched by
  const withFrom = { accounts: { ...sets.accounts, [OTHER]: { settled: true, withheld: false, eventAt: iso(SWITCH - HOUR), connectors: [{ name: 'Grocery List', url: 'https://grocery.example.test/mcp', uuid: GROCERY }] } } };
  const waiverByUrl = [{ account: ME, key: 'https://grocery.example.test/mcp', name: null, since: null, reason: '' }];
  assert.equal(judgeFindings([{ kind: 'missing', name: 'Grocery List', uuid: GROCERY }], { ...o, env: { sets: withFrom, waivers: waiverByUrl } }).state, 'clear');
});

test('S11 a connector the settled set lists only by URL (new name, new uuid) clears the suspect through the set of the account switched from', () => {
  const sets = { accounts: {
    [ME]: { settled: true, withheld: false, eventAt: iso(SWITCH + MIN), connectors: [{ name: 'Grocery (renamed)', url: 'https://grocery.example.test/mcp', uuid: null }] },
    [OTHER]: { settled: true, withheld: false, eventAt: iso(SWITCH - HOUR), connectors: [{ name: 'Grocery List', url: 'https://grocery.example.test/mcp', uuid: GROCERY }] },
  } };
  const o = { acct: ME, from: OTHER, switchMs: SWITCH, env: { sets, waivers: [] } };
  assert.equal(judgeFindings([{ kind: 'missing', name: 'Grocery List', uuid: GROCERY }], o).state, 'clear');
});

test('S12 the notice names its groups: all unconfirmed, all confirmed, and a mix', () => {
  const f = (name, uuid) => [{ kind: 'missing', name, uuid }];
  const base = { v: 1, switchAt: iso(SWITCH), from: OTHER, to: ME };
  const unsure = noticeText({ ...base, tasks: { t1: { displayName: 'T1', findings: f('Grocery List', GROCERY), unconfirmed: true } } });
  assert.match(unsure, /^# Connectors possibly missing \(unconfirmed\)/);
  assert.match(unsure, /^## Unconfirmed$/m);
  assert.doesNotMatch(unsure, /^## Confirmed$/m);
  assert.doesNotMatch(unsure, /clears itself/);
  const sure = noticeText({ ...base, tasks: { t1: { displayName: 'T1', findings: f('Grocery List', GROCERY) } } });
  assert.match(sure, /^# Connectors missing after the account switch/);
  assert.match(sure, /^## Confirmed$/m);
  assert.doesNotMatch(sure, /^## Unconfirmed$/m);
  const mix = noticeText({ ...base, tasks: { t1: { findings: f('Grocery List', GROCERY) }, t2: { findings: f('Gmail', GMAIL), unconfirmed: true } } });
  assert.match(mix, /^## Confirmed$/m);
  assert.match(mix, /^## Unconfirmed$/m);
});

test('S13 accounts connector-check --json carries an unconfirmed list next to flagged (CLI, fixture home)', () => {
  const FIX = mkdtempSync(join(tmpdir(), 'ss-cc-cli-'));
  const home = join(FIX, 'home');
  const acc = join(home, '.claude', 'session-sync', 'accounts');
  mkdirSync(acc, { recursive: true });
  // the fixture app data lives where the CLI under this temp home looks for it (lib/paths.mjs desktopDataRoots, per platform)
  const appData = process.platform === 'win32' ? join(home, 'AppData', 'Roaming', 'Claude')
    : process.platform === 'darwin' ? join(home, 'Library', 'Application Support', 'Claude')
      : join(home, '.config', 'Claude');
  mkdirSync(join(appData, 'claude-code-sessions', ME, ORG), { recursive: true });
  writeFileSync(join(acc, 'connector-check.json'), JSON.stringify({ v: 1, switchAt: iso(SWITCH), from: OTHER, to: ME, createdAt: iso(SWITCH), checked: {} }));
  const env = { ...process.env, USERPROFILE: home, HOME: home, APPDATA: join(home, 'AppData', 'Roaming'), XDG_CONFIG_HOME: join(home, '.config') };
  const out = spawnSync(process.execPath, [join(import.meta.dirname, '..', 'lib', 'cli.mjs'), 'accounts', 'connector-check', '--dry-run', '--json'], { env, encoding: 'utf8', windowsHide: true });
  const j = JSON.parse(out.stdout);
  assert.deepEqual(j.unconfirmed, [], 'the JSON carries an unconfirmed list');
  assert.deepEqual(j.flagged, []);
});
