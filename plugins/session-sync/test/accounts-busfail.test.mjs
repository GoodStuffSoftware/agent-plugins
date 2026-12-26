/**
 * busfail.mjs (0.5.21 leg B1): `accounts bus-failures`. Fixture stores and fixture transcripts only. Only tool names (to tell a bus call), is_error,
 * timestamps and numeric HTTP status codes may be taken from a transcript: message text, tool input and result text never reach the output.
 * A fixture record holds header and token fields in remoteMcpServersConfig: none of it may reach any output or stored file.
 */

import './sandbox-env.mjs';   // must stay the first import: a run without --import must still never touch ~/.claude/session-sync (guard: sandbox.test.mjs)
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, readdirSync, rmSync, statSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { busFailures, formatBusFailures } from '../lib/accounts/busfail.mjs';
import { CONNECTOR_PARITY_DEFAULTS } from '../lib/config.mjs';
import { switchHistoryFile } from '../lib/accounts/rclinks.mjs';
import { makeRoot, addFolder, putRecord, uuid, recordJson } from './fixtures/store.mjs';
import { cworld, cleanupWorlds } from './fixtures/cliworld.mjs';

const A = uuid('a', 1);
const OA = uuid('1', 1);
const SECRET = 'SECRET-TOKEN-9f8e7d';
const BODY = 'PRIVATE-MESSAGE-BODY-31337';
const BUS = CONNECTOR_PARITY_DEFAULTS.busUrls[0];   // the built-in default: the CLI test below runs with no config
const BUS_UUID = uuid('e', 1);
const OTHER_UUID = uuid('e', 2);
const SINCE = Date.parse('2026-11-01T00:00:00Z');
const roots = [];
afterEach(() => { for (const d of roots.splice(0)) try { rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } });
test.after(() => cleanupWorlds());

const dirty = (c) => ({ ...c, headers: { Authorization: `Bearer ${SECRET}` }, authorization: SECRET, token: SECRET, instructions: SECRET, tools: ['x'] });
const busEntry = () => dirty({ uuid: BUS_UUID, name: 'Example Bus', url: BUS });
const otherEntry = () => dirty({ uuid: OTHER_UUID, name: 'Other', url: 'https://other.example.test/mcp' });

const use = (ts, id, uuidOfConnector, tool = 'send_message') => JSON.stringify({ type: 'assistant', timestamp: ts, message: { role: 'assistant', content: [{ type: 'tool_use', id, name: `mcp__${uuidOfConnector}__${tool}`, input: { text: BODY, key: SECRET } }] } });
const res = (ts, id, isError, text) => JSON.stringify({ type: 'user', timestamp: ts, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, is_error: isError, content: text }] } });
const AFTER = '2026-11-15T10:00:00.000Z'; const AFTER2 = '2026-11-16T10:00:00.000Z'; const BEFORE = '2026-10-15T10:00:00.000Z';

/** Write the transcript of record n under <projects>/<cwd key>/<cliSessionId>.jsonl. */
function transcript(projects, n, lines) {
  const rec = recordJson(n);
  const dir = join(projects, rec.cwd.replace(/[^a-zA-Z0-9]/g, '-'));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${rec.cliSessionId}.jsonl`), lines.join('\n') + '\n');
}
const everyFile = (dir) => {
  const out = [];
  for (const n of readdirSync(dir)) { const p = join(dir, n); if (statSync(p).isDirectory()) out.push(...everyFile(p)); else out.push(p); }
  return out;
};

function world() {
  const r = makeRoot('busfail');
  roots.push(r.root);
  const fA = addFolder(r.store, A, OA);
  const projects = join(r.root, 'projects');
  mkdirSync(projects, { recursive: true });
  putRecord(fA.path, 1, { title: 'failing', remoteMcpServersConfig: [busEntry(), otherEntry()] });
  putRecord(fA.path, 2, { title: 'healthy', remoteMcpServersConfig: [busEntry()] });
  putRecord(fA.path, 3, { title: 'no calls', remoteMcpServersConfig: [busEntry()] });
  transcript(projects, 1, [
    use(AFTER, 't1', BUS_UUID), res(AFTER, 't1', true, `HTTP 404 ${BODY} not found`),
    use(AFTER2, 't2', BUS_UUID), res(AFTER2, 't2', true, [{ type: 'text', text: `request failed, status: 503 ${BODY}` }]),
    use(AFTER, 't3', BUS_UUID), res(AFTER, 't3', false, `HTTP 404 ${BODY} but not an error`),
    use(BEFORE, 't4', BUS_UUID), res(BEFORE, 't4', true, `HTTP 401 ${BODY}`),
    use(AFTER, 't5', OTHER_UUID), res(AFTER, 't5', true, `HTTP 500 ${BODY}`),
    res(AFTER, 'never-called', true, `HTTP 502 ${BODY}`),
    'not json at all ' + BODY,
  ]);
  transcript(projects, 2, [use(AFTER, 'h1', BUS_UUID), res(AFTER, 'h1', false, 'ok')]);
  return { r, ctx: r.ctx, projects, fA };
}

test('busFailures: a failed bus call after the date is listed with its status number; the ignored cases add nothing', () => {
  const w = world();
  const r = busFailures(w.ctx, { since: SINCE, busUrls: [BUS], projects: w.projects });
  assert.equal(r.reason, null);
  assert.equal(r.busUuids, 1);
  assert.equal(r.sessions.length, 1, JSON.stringify(r.sessions));
  const s = r.sessions[0];
  assert.equal(s.title, 'failing');
  assert.equal(s.failed, 2, 'is_error false, a call before the date, another connector and an unknown call id are not counted');
  assert.deepEqual(s.codes, [404, 503]);
  assert.equal(s.first, AFTER);
  assert.equal(s.last, AFTER2);
  assert.match(formatBusFailures(r).join('\n'), /1 session\(s\) with failed bus calls since 2026-11-01T00:00:00.000Z/);
});

test('busFailures: only tool names, is_error, timestamps and status numbers are used: no message text, tool input or secret reaches the output or a stored file', () => {
  const w = world();
  const r = busFailures(w.ctx, { since: SINCE, busUrls: [BUS], projects: w.projects });
  const all = JSON.stringify(r) + formatBusFailures(r).join('\n');
  assert.ok(!all.includes(BODY) && !all.includes(SECRET), 'no body or secret text');
  assert.ok(!/Bearer|Authorization|headers|token|send_message|not found|request failed/i.test(all), 'no tool name or result wording');
  assert.deepEqual(Object.keys(r.sessions[0]).sort(), ['codes', 'failed', 'first', 'id', 'last', 'title']);
  const written = everyFile(w.r.acc);
  for (const f of written) assert.ok(!readFileSync(f, 'utf8').includes(SECRET), `${f} holds no secret`);
});

test('busFailures: a result with no status number is counted without a code; the 4xx/5xx range only', () => {
  const w = world();
  transcript(w.projects, 3, [use(AFTER, 'x1', BUS_UUID), res(AFTER, 'x1', true, `something broke ${BODY}`), use(AFTER, 'x2', BUS_UUID), res(AFTER, 'x2', true, 'HTTP 200 odd'), use(AFTER, 'x3', BUS_UUID), res(AFTER, 'x3', true, 'status=429')]);
  const r = busFailures(w.ctx, { since: SINCE, busUrls: [BUS], projects: w.projects });
  const s = r.sessions.find((x) => x.title === 'no calls');
  assert.equal(s.failed, 3);
  assert.deepEqual(s.codes, [429]);
});

test('busFailures: a transcript last written before the date is not read; --since later than every failure lists nothing', () => {
  const w = world();
  let r = busFailures(w.ctx, { since: Date.parse('2026-11-20T00:00:00Z'), busUrls: [BUS], projects: w.projects });
  assert.deepEqual(r.sessions, []);
  assert.equal(r.reason, null);
  r = busFailures(w.ctx, { since: Date.now() + 86400_000, busUrls: [BUS], projects: w.projects });
  assert.deepEqual(r.sessions, [], 'a transcript older than the date is skipped whole');
});

test('busFailures: the default date is the last recorded switch; with none, or no known bus connector, it says so', () => {
  const w = world();
  let r = busFailures(w.ctx, { busUrls: [BUS], projects: w.projects });
  assert.equal(r.sessions.length, 0);
  assert.match(r.reason, /no account switch is recorded; give --since/);
  assert.match(formatBusFailures(r)[0], /^bus-failures: no account switch/);
  writeFileSync(switchHistoryFile(w.ctx), JSON.stringify([{ at: '2026-10-01T00:00:00.000Z', acct: A }, { at: '2026-11-10T00:00:00.000Z', acct: uuid('b', 1) }]));
  r = busFailures(w.ctx, { busUrls: [BUS], projects: w.projects });
  assert.equal(r.since, '2026-11-10T00:00:00.000Z');
  assert.equal(r.sessions.length, 1);
  r = busFailures(w.ctx, { since: SINCE, busUrls: ['https://unrelated.example.test/mcp'], projects: w.projects });
  assert.equal(r.busUuids, 0);
  assert.match(r.reason, /no connector with a bus URL is known/);
});

test('busFailures: the bus uuid comes from a captured set as well as from record snapshots, and a trailing slash in the URL still matches', () => {
  const w = world();
  for (const n of [1, 2, 3]) rmSync(join(w.fA.path, `local_${uuid('c', n)}.json`));
  putRecord(w.fA.path, 1, { title: 'failing', remoteMcpServersConfig: [] });
  assert.equal(busFailures(w.ctx, { since: SINCE, busUrls: [BUS], projects: w.projects }).busUuids, 0);
  writeFileSync(join(w.r.acc, 'connector-sets.json'), JSON.stringify({ v: 1, cursor: null, accounts: { [A]: { org: null, capturedAt: AFTER, eventAt: AFTER, sessionId: null, serverCount: 1, settled: true, withheld: false, connectors: [{ name: 'Example Bus', url: `${BUS}/`, uuid: BUS_UUID }] } } }));
  const r = busFailures(w.ctx, { since: SINCE, busUrls: [BUS], projects: w.projects });
  assert.equal(r.busUuids, 1);
  assert.deepEqual(r.sessions.map((s) => s.title), ['failing']);
});

/* ------------------------------------------------------------------ CLI smoke */

test('cli: accounts bus-failures --json and text list the failing session; --since needs a date; no secret reaches stdout, stderr or a stored file', () => {
  const w = cworld();
  const projects = join(w.home, '.claude', 'projects');
  mkdirSync(projects, { recursive: true });
  putRecord(w.fA.path, 21, { title: 'cli failing', remoteMcpServersConfig: [busEntry()] });
  transcript(projects, 21, [use(AFTER, 'c1', BUS_UUID), res(AFTER, 'c1', true, `HTTP 404 ${BODY}`)]);
  const j = w.run(['accounts', 'bus-failures', '--since', '2026-11-01T00:00:00Z', '--json']);
  assert.equal(j.status, 0, j.stderr);
  const out = JSON.parse(j.stdout);
  assert.equal(out.command, 'bus-failures');
  assert.equal(out.sessions.length, 1, j.stdout);
  assert.deepEqual(out.sessions[0].codes, [404]);
  const t = w.run(['accounts', 'bus-failures', '--since', '2026-11-01T00:00:00Z']);
  assert.equal(t.status, 0, t.stderr);
  assert.match(t.stdout, /1 session\(s\) with failed bus calls/);
  assert.match(t.stdout, /cli failing/);
  for (const s of [j.stdout, j.stderr, t.stdout, t.stderr]) assert.ok(!s.includes(BODY) && !s.includes(SECRET));
  assert.equal(w.run(['accounts', 'bus-failures', '--since', 'not-a-date']).status, 2);
  const none = w.run(['accounts', 'bus-failures', '--json']);
  assert.equal(none.status, 0);
  assert.match(JSON.parse(none.stdout).reason, /no account switch is recorded/);
  for (const f of everyFile(w.stateDir)) assert.ok(!readFileSync(f, 'utf8').includes(SECRET), `${f} holds no secret`);
});
