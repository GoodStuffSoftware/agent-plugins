/**
 * connsets.mjs (0.5.21 leg B2): `accounts connectors --restore-plan` (restorePlan), the stale marker (connector-stale.json, written by the live pass on a
 * switch) and the SessionStart line (takeStaleReport, via `auto-pull --from-hook`). Fixture stores only. Records and sets hold header and token
 * fields in remoteMcpServersConfig: none of it may reach any output or stored file.
 */

import './sandbox-env.mjs';   // must stay the first import: a run without --import must still never touch ~/.claude/session-sync (guard: sandbox.test.mjs)
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, readdirSync, rmSync, statSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  restorePlan, formatRestorePlan, RESTORE_HARD_STOPS, writeStaleMarker, readStaleMarker, staleMarkerFile, takeStaleReport, precomputeStale, STALE_MARKER_TTL_MS, addWaiver,
} from '../lib/accounts/connsets.mjs';
import { link, livePass } from '../lib/accounts/pass.mjs';
import { emptyState, saveState, resetMutations } from '../lib/accounts/state.mjs';
import { answerPairs, pairKey } from '../lib/accounts/folders.mjs';
import { makeRoot, makeClock, addFolder, putRecord, putTranscript, uuid } from './fixtures/store.mjs';
import { createSim } from './fixtures/appsim.mjs';
import { cworld, cleanupWorlds, A as CA, B as CB } from './fixtures/cliworld.mjs';

const A = uuid('a', 1); const B = uuid('b', 1);
const OA = uuid('1', 1); const OB = uuid('2', 2);
const DAY = 86400_000;
const SECRET = 'SECRET-TOKEN-9f8e7d';
const roots = [];
afterEach(() => { for (const d of roots.splice(0)) try { rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } delete process.env.SESSION_SYNC_TEST_APP_STATE; resetMutations(); });
test.after(() => cleanupWorlds());

const C1 = { name: 'Gmail', url: 'https://gmail.example.test/mcp' };
const C2 = { name: 'Drive', url: 'https://drive.example.test/mcp' };
const C3 = { name: 'Notes', url: 'https://notes.example.test/mcp' };
const snap = (c, id) => ({ uuid: id, name: c.name, url: c.url, headers: { Authorization: `Bearer ${SECRET}` }, authorization: SECRET, token: SECRET, instructions: SECRET, tools: ['x'] });
/** A stored set entry; `dirty` connectors also carry fields that must never come out. */
const entry = (conns, over = {}) => ({ org: null, capturedAt: '2026-01-15T00:00:00.000Z', eventAt: '2026-01-15T00:00:00.000Z', sessionId: 'local_x', serverCount: conns.length, settled: true, withheld: false, connectors: conns, ...over });
const sets = (a, b) => ({ v: 1, cursor: null, accounts: { ...(a ? { [A]: a } : {}), ...(b ? { [B]: b } : {}) } });
const CUR = [{ ...C1, uuid: uuid('e', 1) }, { ...C2, uuid: uuid('e', 2) }];
const everyFile = (dir) => {
  const out = [];
  for (const n of readdirSync(dir)) { const p = join(dir, n); if (statSync(p).isDirectory()) out.push(...everyFile(p)); else out.push(p); }
  return out;
};
const paneShare = (email) => ({ browsers: { pane: { email, at: '2026-12-01T00:00:00.000Z' } } });

function world() {
  const r = makeRoot('restore');
  roots.push(r.root);
  const fA = addFolder(r.store, A, OA);
  const fB = addFolder(r.store, B, OB);
  return { r, ctx: r.ctx, now: r.ctx.now(), fA, fB };
}

/* ------------------------------------------------------------------ --restore-plan */

test('restorePlan: ordered steps for what the other account has and the target lacks; pane registered as the target email; hard stops listed', () => {
  const w = world();
  const s = sets(entry(CUR), entry([{ ...C2, uuid: uuid('f', 2), headers: { Authorization: SECRET } }], { org: OB }));
  const p = restorePlan(w.ctx, { target: B, active: B, email: 'bee@example.test', shareState: paneShare('Bee@Example.test'), sets: s, now: w.now });
  assert.equal(p.known, true);
  assert.equal(p.parity, false);
  assert.equal(p.target, 'bbbbbbbb');
  assert.deepEqual(p.sources, ['aaaaaaaa']);
  assert.equal(p.email, 'bee@example.test');
  assert.equal(p.org, OB.slice(0, 8));
  assert.equal(p.possible, true);
  assert.equal(p.browser, 'pane');
  assert.deepEqual(p.items.map((i) => i.name), ['Gmail']);
  assert.equal(p.items[0].url, C1.url);
  assert.match(p.steps[0], /browser pane.*bee@example\.test/);
  assert.match(p.steps[1], /Pick org 22222222/);
  assert.match(p.steps[2], /Settings > Connectors/);
  assert.match(p.steps[3], /^Add Gmail: search the directory for "Gmail", press Add.*open the Add dropdown, Add custom connector, enter name "Gmail" and URL https:\/\/gmail\.example\.test\/mcp, Continue, then Add\./);
  assert.match(p.steps.at(-1), /^Back here: run/);
  assert.equal(p.steps.length, 5);
  assert.deepEqual(p.hardStops, RESTORE_HARD_STOPS);
  const text = formatRestorePlan(p).join('\n');
  assert.match(text, /1 connector\(s\) to add to match aaaaaaaa \(bee@example\.test, org 22222222\)/);
  assert.match(text, /^1\. Open claude\.ai/m);
  assert.match(text, /password field/);
  assert.match(text, /CAPTCHA/);
  assert.match(text, /account chooser/);
});

test('restorePlan: a level account has nothing to restore; a waived connector is left out; an unknown target says so', () => {
  const w = world();
  let p = restorePlan(w.ctx, { target: A, active: A, sets: sets(entry(CUR), entry([{ ...C2, uuid: uuid('f', 2) }])), now: w.now });
  assert.equal(p.known, true);
  assert.equal(p.parity, true);
  assert.deepEqual(p.steps, []);
  assert.match(formatRestorePlan(p)[0], /level with bbbbbbbb; nothing to restore/);
  addWaiver(w.ctx, C1.url, { account: B, reason: 'not needed' });
  p = restorePlan(w.ctx, { target: B, active: B, sets: sets(entry(CUR), entry([{ ...C2, uuid: uuid('f', 2) }])), now: w.now });
  assert.equal(p.parity, true, 'the only missing connector is waived');
  p = restorePlan(w.ctx, { target: B, active: B, sets: sets(entry(CUR), null), now: w.now });
  assert.equal(p.known, false);
  assert.match(p.reason, /no captured connector set for account bbbbbbbb/);
  assert.deepEqual(p.steps, []);
  p = restorePlan(w.ctx, { target: null, active: null, sets: sets(entry(CUR), null), now: w.now });
  assert.equal(p.known, false);
  assert.match(formatRestorePlan(p)[0], /nothing planned/);
  p = restorePlan(w.ctx, { target: B, active: B, sets: { v: 1, cursor: null, accounts: { [B]: entry([C2]) } }, now: w.now });
  assert.match(p.reason, /no other account has a captured connector set/);
});

test('restorePlan: no email, or a pane signed in as another account, is not possible by browser and says why; unsettled sets warn', () => {
  const w = world();
  const s = sets(entry(CUR), entry([{ ...C2, uuid: uuid('f', 2) }], { settled: false }));
  let p = restorePlan(w.ctx, { target: B, active: B, email: null, shareState: paneShare('bee@example.test'), sets: s, now: w.now });
  assert.equal(p.possible, false);
  assert.equal(p.browser, null);
  assert.match(p.reason, /no email configured for account bbbbbbbb/);
  assert.match(p.steps[0], /the bbbbbbbb account's email/);
  assert.ok(p.warnings.some((x) => /may be short/.test(x)));
  p = restorePlan(w.ctx, { target: B, active: B, email: 'bee@example.test', shareState: paneShare('ay@example.test'), sets: sets(entry(CUR), entry([{ ...C2, uuid: uuid('f', 2) }], { org: OB })), now: w.now });
  assert.equal(p.browser, null);
  assert.match(p.reason, /signed in as another account, not bee@example\.test/);
  assert.match(p.steps[0], /check the account menu shows bee@example\.test/);
  p = restorePlan(w.ctx, { target: B, active: B, email: 'bee@example.test', shareState: { browsers: {} }, sets: sets(entry(CUR), entry([C2], { org: OB })), now: w.now });
  assert.match(p.reason, /no browser pane is registered/);
});

test('restorePlan: only name, display url, email and org reach the output (header and token fields of a stored entry do not)', () => {
  const w = world();
  const dirty = (c, id) => ({ ...c, uuid: id, headers: { Authorization: `Bearer ${SECRET}` }, token: SECRET, authorization: SECRET });
  const s = sets(entry([dirty(C1, uuid('e', 1)), dirty(C2, uuid('e', 2))]), entry([dirty(C2, uuid('f', 2))], { org: OB }));
  const p = restorePlan(w.ctx, { target: B, active: B, email: 'bee@example.test', shareState: paneShare('bee@example.test'), sets: s, now: w.now });
  const all = JSON.stringify(p) + formatRestorePlan(p).join('\n');
  assert.ok(!all.includes(SECRET));
  assert.ok(!/Authorization|Bearer|headers|token|uuid/i.test(all.replace(/\bConnect(ors?)?\b/g, '')), 'no secret field name in the output');
  assert.ok(!all.includes(uuid('e', 1)), 'no connector uuid is printed');
});

test('cli: accounts connectors --restore-plan --json and text; --to names the target; a bad --to exits 2; nothing is stored', () => {
  const w = cworld({ config: { accountLink: 'off', artifactShare: { emails: { aaaaaaaa: 'ay@example.test', bbbbbbbb: 'bee@example.test' } } } });
  const now = Date.now();
  w.setApp({ running: true, signedIn: CB });
  mkdirSync(join(w.stateDir, 'artifact-queue'), { recursive: true });
  writeFileSync(join(w.stateDir, 'artifact-queue', 'state.json'), JSON.stringify(paneShare('bee@example.test')));
  putRecord(w.fA.path, 21, { title: 'rec a', remoteMcpServersConfig: [snap(C1, uuid('e', 1)), snap(C2, uuid('e', 2))] });
  mkdirSync(w.acc, { recursive: true });
  const at = new Date(now - 3600_000).toISOString();
  writeFileSync(join(w.acc, 'connector-sets.json'), JSON.stringify({ v: 1, cursor: null, accounts: { [CA]: entry(CUR, { eventAt: at, capturedAt: at }), [CB]: entry([{ ...C2, uuid: uuid('f', 2) }], { eventAt: at, capturedAt: at, org: uuid('2', 2) }) } }));
  const before = everyFile(w.acc).map((f) => [f, readFileSync(f, 'utf8')]);
  const j = w.run(['accounts', 'connectors', '--restore-plan', '--json']);
  assert.equal(j.status, 0, j.stderr);
  const out = JSON.parse(j.stdout);
  assert.equal(out.command, 'connectors-restore-plan');
  assert.equal(out.known, true, j.stdout);
  assert.equal(out.target, 'bbbbbbbb');
  assert.equal(out.email, 'bee@example.test');
  assert.equal(out.browser, 'pane');
  assert.deepEqual(out.items.map((i) => i.name), ['Gmail']);
  assert.ok(Array.isArray(out.steps) && out.steps.length === 5);
  assert.ok(Array.isArray(out.hardStops) && out.hardStops.length >= 6);
  const t = w.run(['accounts', 'connectors', '--restore-plan']);
  assert.equal(t.status, 0, t.stderr);
  assert.match(t.stdout, /1 connector\(s\) to add to match aaaaaaaa/);
  const toA = JSON.parse(w.run(['accounts', 'connectors', '--restore-plan', '--to', 'aaaa', '--json']).stdout);
  assert.equal(toA.target, 'aaaaaaaa');
  assert.equal(toA.email, 'ay@example.test');
  assert.deepEqual(toA.items, [], 'A has everything B has: nothing to restore');
  assert.equal(toA.parity, true);
  assert.equal(w.run(['accounts', 'connectors', '--restore-plan', '--to', 'zzzz']).status, 2);
  for (const s of [j.stdout, t.stdout, t.stderr]) assert.ok(!s.includes(SECRET));
  for (const [f, was] of before) assert.equal(readFileSync(f, 'utf8'), was, `${f} unchanged`);
  for (const f of everyFile(w.acc)) assert.ok(!readFileSync(f, 'utf8').includes(SECRET), `${f} holds no secret`);
});

/* ------------------------------------------------------------------ the stale marker */

test('stale marker: write and read round trip, own file; a damaged or foreign file reads as none; the writer never throws', () => {
  const w = world();
  assert.equal(readStaleMarker(w.ctx), null);
  assert.equal(writeStaleMarker(w.ctx, { at: w.now, to: B.toUpperCase() }), true);
  const m = readStaleMarker(w.ctx);
  assert.equal(m.v, 1);
  assert.equal(m.to, B);
  assert.equal(m.switchAt, new Date(w.now).toISOString());
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(staleMarkerFile(w.ctx), 'utf8'))).sort(), ['createdAt', 'switchAt', 'to', 'v']);
  writeFileSync(staleMarkerFile(w.ctx), '{not json');
  assert.equal(readStaleMarker(w.ctx), null);
  writeFileSync(staleMarkerFile(w.ctx), JSON.stringify({ switchAt: 'nope', to: B }));
  assert.equal(readStaleMarker(w.ctx), null);
  assert.equal(writeStaleMarker({ ...w.ctx, acc: join(w.r.root, 'no', 'such\0dir') }, { at: w.now, to: B }), false);
});

test('livePass: a switch writes the stale marker for the account switched to; a pass with no switch does not; state.json keeps its shape', async () => {
  const r = makeRoot('pass-marker');
  roots.push(r.root);
  const clock = makeClock();
  const sim = createSim({ clock, appFile: join(r.root, 'app.json') });
  const fA = addFolder(r.store, A, OA);
  const fB = addFolder(r.store, B, OB);
  for (let i = 1; i <= 2; i++) putRecord(fA.path, i, { title: `A ${i}` }, clock.tick());
  for (let i = 3; i <= 4; i++) putRecord(fB.path, i, { title: `B ${i}` }, clock.tick());
  writeFileSync(join(r.userData, 'config.json'), JSON.stringify({ lastKnownAccountUuid: A }));
  sim.setApp({ running: false });
  const state = emptyState(r.store);
  answerPairs(state, [pairKey(A, B)], 'yes', 'cli', clock.t);
  saveState(r.ctx, state);
  assert.equal((await link(r.ctx, {})).ok, true);
  const started = clock.tick();
  sim.setApp({ running: true, signedIn: A, startedAtMs: started });
  assert.equal((await livePass(r.ctx, {})).ok, true);
  assert.equal(existsSync(staleMarkerFile(r.ctx)), false, 'the first sign-in seen is not a switch');
  assert.equal((await livePass(r.ctx, {})).ok, true);
  assert.equal(existsSync(staleMarkerFile(r.ctx)), false, 'a pass with no switch writes nothing');
  sim.setApp({ running: true, signedIn: B, startedAtMs: started });
  assert.equal((await livePass(r.ctx, {})).ok, true);
  const m = readStaleMarker(r.ctx);
  assert.ok(m, 'the switch left a marker');
  assert.equal(m.to, B);
  assert.ok(existsSync(join(r.acc, 'connector-check.json')), 'the 0.5.14 marker is still written beside it');
  const st = JSON.parse(readFileSync(join(r.acc, 'state.json'), 'utf8'));
  assert.ok(!('staleMarker' in st) && !JSON.stringify(st).includes('connector-stale'), 'state.json carries nothing of the marker');
});

/* ------------------------------------------------------------------ the SessionStart line */

function stalePlace({ used = true, scan = true, settled = true, eventAfter = true, switchAgo = 3600_000, acctSet = CUR, otherSet = [...CUR, { ...C3, uuid: uuid('e', 3) }] } = {}) {
  const w = world();
  const sw = w.now - switchAgo;
  const recent = new Date(w.now - DAY).toISOString();
  putRecord(w.fA.path, 1, { title: 'current', lastActivityAt: recent, remoteMcpServersConfig: [snap(C1, uuid('e', 1)), snap(C2, uuid('e', 2))] });
  putRecord(w.fA.path, 2, { title: 'Old [one] (ids)', lastActivityAt: recent, remoteMcpServersConfig: [snap(C1, uuid('9', 1)), snap(C2, uuid('e', 2))] });
  const projects = join(w.r.root, 'projects');
  if (used) putTranscript(projects, 2, ['mcp__claude_ai_Gmail__search']);   // 0.5.30: the session on the old Gmail id calls Gmail
  const ev = new Date(eventAfter ? sw + 5 * 60_000 : sw - 5 * 60_000).toISOString();
  const s = { v: 1, cursor: null, accounts: { [A]: entry(acctSet, { eventAt: ev, settled }), [B]: entry(otherSet) } };
  writeFileSync(join(w.r.acc, 'connector-sets.json'), JSON.stringify(s));
  writeStaleMarker(w.ctx, { at: sw, to: A });
  if (scan) precomputeStale(w.ctx, { now: w.now, projects });   // the waiter's pass does this; the hook only reads what it stored
  return { ...w, sw, s, projects };
}

test('takeStaleReport: one line once per switch with the missing connectors and the sessions on old ids as links; then nothing', () => {
  const w = stalePlace();
  const t = takeStaleReport(w.ctx);
  assert.ok(t, 'a line is due');
  assert.doesNotMatch(t, /has 2 of 3|missing: Notes/, 'no account-level "has N of M" any more');
  assert.match(t, /1 session\(s\) use connectors that still hold old ids: \[Old one ids\]\(#local_[0-9a-f-]{36}\) \(uses Gmail\)/);
  assert.match(t, /Open each once in the app sidebar/);
  assert.ok(!t.includes(SECRET) && !/Authorization|Bearer|headers/.test(t));
  assert.equal(takeStaleReport(w.ctx), null, 'told once for this switch');
  writeStaleMarker(w.ctx, { at: w.sw + 60_000, to: A });
  assert.equal(takeStaleReport(w.ctx), null, 'a newer switch waits for the waiter to scan');
  precomputeStale(w.ctx, { now: w.now, projects: w.projects });
  assert.ok(takeStaleReport(w.ctx), 'a newer switch is a new claim');
  for (const f of everyFile(w.r.acc)) assert.ok(!readFileSync(f, 'utf8').includes(SECRET), `${f} holds no secret`);
});

test('takeStaleReport: stale sessions that use none of the stale connectors give no line (the intersection is empty)', () => {
  const w = stalePlace({ used: false });
  assert.equal(takeStaleReport(w.ctx), null);
});

test('takeStaleReport: waits, without taking its claim, until the set is settled and has an event after the switch', () => {
  let w = stalePlace({ settled: false });
  assert.equal(takeStaleReport(w.ctx), null, 'unsettled');
  writeFileSync(join(w.r.acc, 'connector-sets.json'), JSON.stringify({ ...w.s, accounts: { ...w.s.accounts, [A]: { ...w.s.accounts[A], settled: true } } }));
  assert.equal(takeStaleReport(w.ctx), null, 'settled but the waiter has not scanned: the hook does not');
  assert.equal(precomputeStale(w.ctx, { now: w.now, projects: w.projects }), true);
  assert.ok(takeStaleReport(w.ctx), 'the claim was not used up while it waited');
  w = stalePlace({ eventAfter: false });
  assert.equal(takeStaleReport(w.ctx), null, 'the set is from before the switch');
  w = stalePlace();
  rmSync(join(w.r.acc, 'connector-sets.json'));
  assert.equal(takeStaleReport(w.ctx), null, 'no sets yet');
});

test('takeStaleReport: level account with no stale session says nothing but is not asked about again; an old marker is dropped; a long list is cut', () => {
  let w = stalePlace({ otherSet: CUR, scan: false });
  rmSync(join(w.fA.path, readdirSync(w.fA.path).find((n) => n.endsWith('.json') && readFileSync(join(w.fA.path, n), 'utf8').includes('Old [one]'))));
  precomputeStale(w.ctx, { now: w.now, projects: w.projects });
  assert.equal(takeStaleReport(w.ctx), null);
  assert.ok(existsSync(join(w.r.acc, `connector-stale-told-${w.sw}`)), 'parity is a told switch too');
  w = stalePlace();
  writeStaleMarker(w.ctx, { at: w.now - STALE_MARKER_TTL_MS - 1000, to: A });
  assert.equal(takeStaleReport(w.ctx), null);
  assert.equal(existsSync(staleMarkerFile(w.ctx)), false, 'the expired marker is removed');
  w = stalePlace({ scan: false });
  for (let i = 10; i < 20; i++) { putRecord(w.fA.path, i, { title: `many ${i}`, lastActivityAt: new Date(w.now - DAY).toISOString(), remoteMcpServersConfig: [snap(C1, uuid('9', i))] }); putTranscript(w.projects, i, ['mcp__claude_ai_Gmail__search']); }
  precomputeStale(w.ctx, { now: w.now, projects: w.projects });
  const t = takeStaleReport(w.ctx);
  assert.match(t, /11 session\(s\) use connectors that still hold old ids/);
  assert.match(t, /and 3 more\./);
  assert.equal((t.match(/\]\(#local_/g) ?? []).length, 8);
});

test('takeStaleReport: never throws on a damaged sets file or marker', () => {
  const w = stalePlace();
  writeFileSync(join(w.r.acc, 'connector-sets.json'), '{broken');
  assert.equal(takeStaleReport(w.ctx), null);
  writeFileSync(staleMarkerFile(w.ctx), '\u0000\u0000');
  assert.equal(takeStaleReport(w.ctx), null);
});

test('cli hook: auto-pull --from-hook adds the connector line once per switch; unsettled waits; config off, damaged files and no marker never block the session', () => {
  const w = cworld({ config: { accountLink: 'off' } });
  const now = Date.now();
  const sw = now - 3600_000;
  const recent = new Date(now - DAY).toISOString();
  putRecord(w.fA.path, 31, { title: 'hook stale', lastActivityAt: recent, remoteMcpServersConfig: [snap(C1, uuid('9', 1)), snap(C2, uuid('e', 2))] });
  mkdirSync(w.acc, { recursive: true });
  const put = (settled) => writeFileSync(join(w.acc, 'connector-sets.json'), JSON.stringify({ v: 1, cursor: null, accounts: { [CA]: entry(CUR, { eventAt: new Date(sw + 600_000).toISOString(), settled }), [CB]: entry([...CUR, { ...C3, uuid: uuid('e', 3) }]) } }));
  const ctxText = (r) => (r.stdout ? JSON.parse(r.stdout).hookSpecificOutput.additionalContext : '');
  // no marker: nothing
  put(true);
  let r = w.run(['auto-pull', '--from-hook']);
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(ctxText(r), /use connectors that still hold old ids/);
  // a marker, set not settled: waits
  writeFileSync(join(w.acc, 'connector-stale.json'), JSON.stringify({ v: 1, switchAt: new Date(sw).toISOString(), to: CA, createdAt: new Date(sw).toISOString() }));
  put(false);
  r = w.run(['auto-pull', '--from-hook']);
  assert.doesNotMatch(ctxText(r), /use connectors that still hold old ids/);
  // config off: nothing even when settled
  put(true);
  const cfgFile = join(w.stateDir, 'config.json');
  const cfg = JSON.parse(readFileSync(cfgFile, 'utf8'));
  writeFileSync(cfgFile, JSON.stringify({ ...cfg, connectorParity: { enabled: false } }));
  r = w.run(['auto-pull', '--from-hook']);
  assert.doesNotMatch(ctxText(r), /use connectors that still hold old ids/);
  writeFileSync(cfgFile, JSON.stringify(cfg));
  // settled but the waiter has not stored its scan: the hook says nothing and does not scan
  r = w.run(['auto-pull', '--from-hook']);
  assert.doesNotMatch(ctxText(r), /use connectors that still hold old ids/);
  const staleId = readdirSync(w.fA.path).find((n) => n.endsWith('.json') && readFileSync(join(w.fA.path, n), 'utf8').includes('hook stale')).replace(/.json$/, '');
  writeFileSync(join(w.acc, 'connector-stale.json'), JSON.stringify({ v: 1, switchAt: new Date(sw).toISOString(), to: CA, createdAt: new Date(sw).toISOString(), stale: { at: new Date(sw).toISOString(), days: 7, known: true, count: 1, sessions: [{ id: staleId, title: 'hook stale', used: ['Gmail'] }] } }));
  // settled, scanned and enabled: the line, once
  r = w.run(['auto-pull', '--from-hook']);
  assert.equal(r.status, 0, r.stderr);
  const line = ctxText(r);
  assert.match(line, /use connectors that still hold old ids/);
  assert.doesNotMatch(line, /has 2 of 3|missing: Notes/);
  assert.match(line, /\[hook stale\]\(#local_[0-9a-f-]{36}\) \(uses Gmail\)/);
  assert.ok(!r.stdout.includes(SECRET));
  r = w.run(['auto-pull', '--from-hook']);
  assert.equal(r.status, 0);
  assert.doesNotMatch(ctxText(r), /use connectors that still hold old ids/, 'told once');
  // damaged files: the hook still ends cleanly
  writeFileSync(join(w.acc, 'connector-stale.json'), '{broken');
  writeFileSync(join(w.acc, 'connector-sets.json'), '{broken');
  r = w.run(['auto-pull', '--from-hook']);
  assert.equal(r.status, 0, r.stderr);
  for (const f of everyFile(w.acc)) assert.ok(!readFileSync(f, 'utf8').includes(SECRET), `${f} holds no secret`);
});

/* ------------------------------------------------------------------ 0.5.21 fix round: the hook reads only the marker (F10), claim files are pruned with it (F11) */

test('takeStaleReport: the hook never scans the session store: records added after the waiter\'s scan change nothing, and a large store costs nothing', () => {
  const w = stalePlace();
  const recent = new Date(w.now - DAY).toISOString();
  for (let i = 100; i < 2100; i++) putRecord(w.fA.path, i, { title: `bulk ${i}`, lastActivityAt: recent, remoteMcpServersConfig: [snap(C1, uuid('9', i))] });
  const t0 = performance.now();
  const t = takeStaleReport(w.ctx);
  const ms = performance.now() - t0;
  assert.match(t, /1 session\(s\) use connectors that still hold old ids/, 'only what the waiter stored, not the 2000 new stale records');
  assert.ok(ms < 500, `the hook read took ${Math.round(ms)} ms`);
});

test('takeStaleReport: an expired marker is removed together with the told-claim files older than 30 days; recent claims stay', () => {
  const w = stalePlace();
  const oldClaim = join(w.r.acc, `connector-stale-told-${w.now - 31 * DAY}`);
  const newClaim = join(w.r.acc, `connector-stale-told-${w.now - 5 * DAY}`);
  writeFileSync(oldClaim, '');
  writeFileSync(newClaim, '');
  writeStaleMarker(w.ctx, { at: w.now - STALE_MARKER_TTL_MS - 1000, to: A });
  assert.equal(takeStaleReport(w.ctx), null);
  assert.equal(existsSync(staleMarkerFile(w.ctx)), false, 'the marker is gone');
  assert.equal(existsSync(oldClaim), false, 'the old claim is pruned with it');
  assert.equal(existsSync(newClaim), true, 'a recent claim stays');
});

test('hard stops: payment, upgrade and admin prompts, Disconnect or Remove, a redacted url, a provider consent screen with no named account, and the network log are all covered', () => {
  const all = RESTORE_HARD_STOPS.join('\n');
  for (const re of [/payment, upgrade, plan or billing/, /ask your admin/, /Disconnect, Remove, Delete/, /never type a redacted URL/, /third-party consent screen.*user named/, /network log/, /never guess/]) assert.match(all, re);
  assert.ok(!all.includes('—'), 'no em dash');
});
