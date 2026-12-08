/**
 * connsets.mjs (0.5.21 leg B1): staleSessions (`accounts connector-stale`), viewsFromSets (`accounts status` source tag) and their CLI commands.
 * Fixture stores only. A fixture record holds header and token fields in remoteMcpServersConfig: none of it may reach any output or stored file.
 */

import './sandbox-env.mjs';   // must stay the first import: a run without --import must still never touch ~/.claude/session-sync (guard: sandbox.test.mjs)
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, readdirSync, rmSync, statSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { staleSessions, formatStale, viewsFromSets, addWaiver } from '../lib/accounts/connsets.mjs';
import { accountLists } from '../lib/accounts/lists.mjs';
import { collectStatus, formatStatus } from '../lib/accounts/report.mjs';
import { listFolders, accountsOf } from '../lib/accounts/folders.mjs';
import { emptyState } from '../lib/accounts/state.mjs';
import { makeRoot, addFolder, putRecord, putTranscript, uuid, recordId } from './fixtures/store.mjs';
import { cworld, cleanupWorlds, A as CA, B as CB } from './fixtures/cliworld.mjs';

const A = uuid('a', 1); const B = uuid('b', 1);
const OA = uuid('1', 1); const OB = uuid('2', 2);
const DAY = 86400_000;
const SECRET = 'SECRET-TOKEN-9f8e7d';
const roots = [];
afterEach(() => { for (const d of roots.splice(0)) try { rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } });
test.after(() => cleanupWorlds());

const C1 = { name: 'Gmail', url: 'https://gmail.example.test/mcp' };
const C2 = { name: 'Drive', url: 'https://drive.example.test/mcp' };
/** A snapshot entry as a record holds it, with the fields that must never be kept. */
const snap = (c, id, dirty = true) => ({ uuid: id, name: c.name, url: c.url, ...(dirty ? { headers: { Authorization: `Bearer ${SECRET}` }, authorization: SECRET, token: SECRET, instructions: SECRET, tools: ['x'] } : {}) });
const setEntry = (conns, over = {}) => ({ org: null, capturedAt: '2026-01-15T00:00:00.000Z', eventAt: '2026-01-15T00:00:00.000Z', sessionId: recordId(1), serverCount: conns.length, settled: true, withheld: false, connectors: conns, ...over });
const sets = (a, b) => ({ v: 1, cursor: null, accounts: { ...(a ? { [A]: a } : {}), ...(b ? { [B]: b } : {}) } });
const CUR = [{ ...C1, uuid: uuid('e', 1) }, { ...C2, uuid: uuid('e', 2) }];   // account A's current connector set

function world() {
  const r = makeRoot('stale');
  roots.push(r.root);
  const now = r.ctx.now();
  const fA = addFolder(r.store, A, OA);
  const fB = addFolder(r.store, B, OB);
  const recent = new Date(now - DAY).toISOString();
  const old = new Date(now - 30 * DAY).toISOString();
  const cur = [snap(C1, uuid('e', 1)), snap(C2, uuid('e', 2))];
  putRecord(fA.path, 1, { title: 'current', lastActivityAt: recent, remoteMcpServersConfig: cur });
  putRecord(fA.path, 2, { title: 'old id', lastActivityAt: recent, remoteMcpServersConfig: [snap(C1, uuid('9', 1)), snap(C2, uuid('e', 2))] });
  putRecord(fA.path, 3, { title: 'lacking one', lastActivityAt: recent, remoteMcpServersConfig: [snap(C1, uuid('e', 1))] });
  putRecord(fA.path, 4, { title: 'archived', lastActivityAt: recent, isArchived: true, remoteMcpServersConfig: [snap(C1, uuid('9', 1))] });
  putRecord(fA.path, 5, { title: 'task run', lastActivityAt: recent, scheduledTaskId: 'task-1', remoteMcpServersConfig: [snap(C1, uuid('9', 1))] });
  putRecord(fA.path, 6, { title: 'idle', lastActivityAt: old, remoteMcpServersConfig: [snap(C1, uuid('9', 1))] });
  putRecord(fA.path, 7, { title: 'idle but remote', lastActivityAt: old, bridgeSessionIds: ['bridge-1'], remoteMcpServersConfig: [snap(C1, uuid('9', 1))] });
  putRecord(fB.path, 8, { title: 'other account', lastActivityAt: recent, remoteMcpServersConfig: [snap(C1, uuid('9', 1))] });
  return { r, ctx: r.ctx, now, fA, fB, set: sets(setEntry(CUR), setEntry([{ ...C1, uuid: uuid('f', 1) }])) };
}

const everyFile = (dir) => {
  const out = [];
  for (const n of readdirSync(dir)) { const p = join(dir, n); if (statSync(p).isDirectory()) out.push(...everyFile(p)); else out.push(p); }
  return out;
};

test('staleSessions: an old uuid or a missing connector is flagged; archived, scheduled-task, idle and other-account sessions are not', () => {
  const w = world();
  const r = staleSessions(w.ctx, { active: A, now: w.now, sets: w.set });
  assert.equal(r.known, true);
  assert.equal(r.active, 'aaaaaaaa');
  assert.deepEqual(r.sessions.map((s) => s.title).sort(), ['idle but remote', 'lacking one', 'old id']);
  const byTitle = Object.fromEntries(r.sessions.map((s) => [s.title, s]));
  assert.deepEqual([byTitle['old id'].staleIds, byTitle['old id'].lacking], [1, 0]);
  assert.deepEqual([byTitle['lacking one'].staleIds, byTitle['lacking one'].lacking], [0, 1]);
  assert.ok(byTitle['old id'].id.startsWith('local_'));
  assert.ok(formatStale(r).join('\n').includes('3 session(s)'));
});

test('staleSessions: a record whose ids are the account set is not flagged; the days window and Remote Control decide the idle ones', () => {
  const w = world();
  const r30 = staleSessions(w.ctx, { active: A, now: w.now, sets: w.set, days: 60 });
  assert.ok(r30.sessions.some((s) => s.title === 'idle'), 'a 60 day window reaches the 30 day old session');
  assert.ok(!r30.sessions.some((s) => s.title === 'current'));
  const r1 = staleSessions(w.ctx, { active: A, now: w.now, sets: w.set, days: 0.5 });
  assert.deepEqual(r1.sessions.map((s) => s.title), ['idle but remote'], 'only Remote Control keeps a session in view');
});

test('staleSessions: no signed-in account, or no captured set, says so and lists nothing', () => {
  const w = world();
  let r = staleSessions(w.ctx, { active: null, now: w.now, sets: w.set });
  assert.equal(r.known, false);
  assert.deepEqual(r.sessions, []);
  r = staleSessions(w.ctx, { active: B, now: w.now, sets: sets(setEntry(CUR), null) });
  assert.equal(r.known, false);
  assert.match(r.reason, /no captured connector set for account bbbbbbbb/);
  assert.match(formatStale(r)[0], /nothing compared/);
});

test('staleSessions: header and token fields of the records reach no output and no stored file', () => {
  const w = world();
  const r = staleSessions(w.ctx, { active: A, now: w.now, sets: w.set });
  const all = JSON.stringify(r) + formatStale(r).join('\n');
  assert.ok(!all.includes(SECRET) && !/Authorization|Bearer|headers|token/i.test(all), 'no secret field in the output');
  for (const f of everyFile(w.r.acc)) assert.ok(!readFileSync(f, 'utf8').includes(SECRET), `${f} holds no secret`);
});

/* ------------------------------------------------------------------ status: where "Connectors missing" comes from */

function statusWorld() {
  const r = makeRoot('status');
  roots.push(r.root);
  const fA = addFolder(r.store, A, OA);
  const fB = addFolder(r.store, B, OB);
  putRecord(fA.path, 1, { remoteMcpServersConfig: [snap(C1, uuid('e', 1)), snap(C2, uuid('e', 2))] }, 1);
  putRecord(fB.path, 2, { remoteMcpServersConfig: [snap(C2, uuid('f', 2))] }, 2);
  const folders = listFolders(r.store);
  const state = emptyState(r.store);
  const views = () => accountLists(r.ctx, folders, state, { signedIn: B }).views;
  return { r, ctx: r.ctx, folders, state, views, accts: accountsOf(folders) };
}

test('viewsFromSets: with no captured set the view stays the session-record estimate and is tagged so; the text says so', () => {
  const w = statusWorld();
  const out = viewsFromSets(w.ctx, w.views(), w.accts);
  assert.ok(out.length >= 1);
  for (const v of out) assert.equal(v.connectorsSource, 'estimate');
  const st = collectStatus(w.ctx, { probe: false });
  const text = formatStatus({ ...st, lists: { ...st.lists, views: out } }).join('\n');
  assert.match(text, /Connectors missing: 1 - Gmail.*\(estimate from session records\)\./);
});

test('viewsFromSets: with captured sets for both accounts the view is tagged captured, takes the set difference and honours waivers', () => {
  const w = statusWorld();
  writeFileSync(join(w.r.acc, 'connector-sets.json'), JSON.stringify(sets(setEntry([...CUR, { name: 'Notes', url: 'https://notes.example.test/mcp', uuid: uuid('e', 3) }]), setEntry([{ ...C2, uuid: uuid('f', 2) }]))));
  let out = viewsFromSets(w.ctx, w.views(), w.accts);
  const vb = out.find((v) => v.account.startsWith('bbbb'));
  assert.equal(vb.connectorsSource, 'captured');
  assert.deepEqual(vb.connectorsMissing.map((c) => c.name).sort(), ['Gmail', 'Notes']);
  const st = collectStatus(w.ctx, { probe: false });
  const text = formatStatus({ ...st, lists: { ...st.lists, views: out } }).join('\n');
  assert.match(text, /Connectors missing: 2 - /);
  assert.doesNotMatch(text, /estimate from session records/);
  addWaiver(w.ctx, 'https://notes.example.test/mcp', { account: B, reason: 'not needed here' });
  out = viewsFromSets(w.ctx, w.views(), w.accts);
  assert.deepEqual(out.find((v) => v.account.startsWith('bbbb')).connectorsMissing.map((c) => c.name), ['Gmail']);
  assert.ok(!JSON.stringify(out).includes(SECRET));
});

/* ------------------------------------------------------------------ CLI smoke */

test('cli: accounts connector-stale prints the flagged sessions as JSON and text, no secrets; a bad --days exits 2', () => {
  const w = cworld();
  const now = Date.now();
  const recent = new Date(now - DAY).toISOString();
  w.setApp({ running: true, signedIn: CA });
  putRecord(w.fA.path, 11, { title: 'cli stale', lastActivityAt: recent, remoteMcpServersConfig: [snap(C1, uuid('9', 1)), snap(C2, uuid('e', 2))] });
  putRecord(w.fA.path, 12, { title: 'cli fine', lastActivityAt: recent, remoteMcpServersConfig: [snap(C1, uuid('e', 1)), snap(C2, uuid('e', 2))] });
  putTranscript(join(w.home, '.claude', 'projects'), 11, ['mcp__claude_ai_Gmail__search']);   // 0.5.30: the stale session uses Gmail
  mkdirSync(w.acc, { recursive: true });
  writeFileSync(join(w.acc, 'connector-sets.json'), JSON.stringify({ v: 1, cursor: null, accounts: { [CA]: setEntry(CUR, { eventAt: new Date(now - 3600_000).toISOString(), capturedAt: new Date(now - 3600_000).toISOString() }) } }));
  const j = w.run(['accounts', 'connector-stale', '--json']);
  assert.equal(j.status, 0, j.stderr);
  const out = JSON.parse(j.stdout);
  assert.equal(out.command, 'connector-stale');
  assert.equal(out.known, true, JSON.stringify(out));
  assert.deepEqual(out.sessions.map((s) => s.title), ['cli stale']);
  const t = w.run(['accounts', 'connector-stale']);
  assert.equal(t.status, 0, t.stderr);
  assert.match(t.stdout, /1 session\(s\) with an out-of-date connector snapshot/);
  for (const s of [j.stdout, t.stdout, t.stderr]) assert.ok(!s.includes(SECRET));
  assert.equal(w.run(['accounts', 'connector-stale', '--days', '0']).status, 2);
  assert.equal(w.run(['accounts', 'connector-stale', '--days', 'x']).status, 2);
  for (const f of everyFile(w.acc)) assert.ok(!readFileSync(f, 'utf8').includes(SECRET), `${f} holds no secret`);
});

test('cli: connector-stale lists only sessions that use a stale connector (old id and claude_ai_ name forms); --all lists the rest', () => {
  const w = cworld();
  const now = Date.now();
  const recent = new Date(now - DAY).toISOString();
  const projects = join(w.home, '.claude', 'projects');
  w.setApp({ running: true, signedIn: CA });
  const stale = (n, title) => putRecord(w.fA.path, n, { title, lastActivityAt: recent, remoteMcpServersConfig: [snap(C1, uuid('9', 1)), snap(C2, uuid('e', 2))] });
  stale(21, 'used by name'); putTranscript(projects, 21, ['mcp__claude_ai_Gmail__search']);
  stale(22, 'used by old id'); putTranscript(projects, 22, [`mcp__${uuid('9', 1)}__search`]);
  stale(23, 'unused'); putTranscript(projects, 23, ['Bash', 'mcp__claude_ai_Drive__list']);   // Drive is current in this session record: not stale for it
  stale(24, 'no transcript');
  mkdirSync(w.acc, { recursive: true });
  writeFileSync(join(w.acc, 'connector-sets.json'), JSON.stringify({ v: 1, cursor: null, accounts: { [CA]: setEntry(CUR, { eventAt: new Date(now - 3600_000).toISOString(), capturedAt: new Date(now - 3600_000).toISOString() }) } }));
  const d = JSON.parse(w.run(['accounts', 'connector-stale', '--json']).stdout);
  assert.deepEqual(d.sessions.map((s) => s.title).sort(), ['used by name', 'used by old id']);
  assert.equal(d.hidden, 2);
  assert.ok(d.sessions.every((s) => s.used.includes('Gmail')), JSON.stringify(d.sessions));
  const a = JSON.parse(w.run(['accounts', 'connector-stale', '--all', '--json']).stdout);
  assert.equal(a.sessions.length, 4);
  assert.equal(a.hidden, 0);
  const t = w.run(['accounts', 'connector-stale']).stdout;
  assert.match(t, /2 more session\(s\) are out of date but use none/);
});

test('cli: accounts status --json tags each view with its connector source', () => {
  const w = cworld();
  w.setApp({ running: true, signedIn: CB });
  const r = w.run(['accounts', 'status', '--json']);
  assert.equal(r.status, 0, r.stderr);
  const st = JSON.parse(r.stdout);
  const views = st.lists?.views ?? [];
  assert.ok(views.length >= 1, r.stdout.slice(0, 300));
  for (const v of views) assert.ok(['estimate', 'captured'].includes(v.connectorsSource), JSON.stringify(v));
});
