/**
 * connsets.mjs (0.5.21 connector parity): the app-log line parser, the local-time rule, the capture rules (settle, count match, copied records,
 * attribution across a switch, rotation, bounds), what is stored and printed (name, url and uuid only), the waivers, and the two CLI commands.
 * Fixture stores and fixture log directories only: the live store and the app's real log are never read.
 */

import './sandbox-env.mjs';   // must stay the first import: a run without --import must still never touch ~/.claude/session-sync (guard: sandbox.test.mjs)
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, appendFileSync, renameSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  parseReplaceLine, localLogTime, captureFromLog, readSets, readWaivers, addWaiver, removeWaiver, diffSets, connectorsReport, formatConnectors,
  resolveWaiverAccount, setsFile, waiversFile, SETTLE_MS, ensureSets, BACKFILL_RETRY_MS,
} from '../lib/accounts/connsets.mjs';
import { switchHistoryFile } from '../lib/accounts/rclinks.mjs';
import { makeRoot, addFolder, putRecord, recordId, uuid, setMtime } from './fixtures/store.mjs';
import { cworld, cleanupWorlds, A as CA, B as CB } from './fixtures/cliworld.mjs';

const A = uuid('a', 1); const B = uuid('b', 1);
const OA = uuid('1', 1); const OB = uuid('2', 2);
const ZONE = 'America/New_York';
const t = (wall) => localLogTime(wall, ZONE);
const roots = [];
afterEach(() => { for (const d of roots.splice(0)) try { rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } });
test.after(() => cleanupWorlds());

const SECRET = 'SECRET-TOKEN-9f8e7d';
/** k connectors; names, urls and uuids invented. `dirty` adds the fields a real entry can carry that must never be kept. */
const conns = (k, dirty = false) => Array.from({ length: k }, (_, i) => ({
  uuid: uuid('e', i + 1), name: `Conn ${i + 1}`, url: `https://c${i + 1}.example.test/mcp`,
  ...(dirty ? { headers: { Authorization: `Bearer ${SECRET}` }, authorization: SECRET, token: SECRET, tools: ['x'], instructions: SECRET } : {}),
}));
const evLine = (wall, n, count) => `${wall}.123 [info] [CCD] LocalSessions.replaceRemoteMcpServers: sessionId=${recordId(n)}, serverCount=${count}\n`;
const header = (tag) => `2026-01-01 00:00:00.000 [info] ${tag} ${'x'.repeat(260)}\n`;

/** A fixture world: store with accounts A and B, a log dir, a switch history (A from 09:00, B from 12:00 local, ZONE) and the helpers. */
function world(history = [['2026-01-15 09:00:00', A], ['2026-01-15 12:00:00', B]]) {
  const r = makeRoot('connsets');
  roots.push(r.root);
  const logDir = join(r.root, 'logs');
  mkdirSync(logDir, { recursive: true });
  const ctx = { ...r.ctx, rcLog: null, appLogDir: logDir };
  const fA = addFolder(r.store, A, OA);
  const fB = addFolder(r.store, B, OB);
  if (history) writeFileSync(switchHistoryFile(ctx), JSON.stringify(history.map(([w, a]) => ({ at: new Date(t(w)).toISOString(), acct: a }))));
  const log = (text, f = 'main.log') => appendFileSync(join(logDir, f), text);
  return { r, ctx, logDir, fA, fB, log, cap: (o = {}) => captureFromLog(ctx, { signedIn: B, zone: ZONE, ...o }), sets: () => readSets(ctx) };
}

/* ------------------------------------------------------------------ parsing and local time */

test('parseReplaceLine: the refresh line parses, anything else is null', () => {
  const p = parseReplaceLine(`2026-01-15 10:00:00.123 [info] [CCD] LocalSessions.replaceRemoteMcpServers: sessionId=${recordId(1).toUpperCase().replace('LOCAL_', 'local_')}, serverCount=9`);
  assert.deepEqual(p.wall, { y: 2026, mo: 1, d: 15, h: 10, mi: 0, s: 0 });
  assert.equal(p.sessionId, recordId(1));   // lower-cased
  assert.equal(p.serverCount, 9);
  assert.ok(parseReplaceLine(`2026-01-15 10:00:00 [info] [CCD] LocalSessions.replaceRemoteMcpServers: sessionId=${recordId(2)}, serverCount=0`), 'no milliseconds');
  for (const bad of ['', 'garbage', `2026-01-15 10:00:00 [info] [CCD] LocalSessions.replaceRemoteMcpServers: sessionId=${recordId(1)}`, `2026-01-15 10:00:00 [info] LocalSessions.replaceRemoteMcpServers: sessionId=${recordId(1)}, serverCount=2`, `2026-01-15 10:00:00 [info] [CCD] LocalSessions.replaceRemoteMcpServers: sessionId=nope, serverCount=2`]) {
    assert.equal(parseReplaceLine(bad), null, bad);
  }
});

test('localLogTime: the log has local wall time; winter and summer offsets apply, the hour that repeats or does not exist is null', () => {
  assert.equal(t('2026-01-15 10:00:00'), Date.UTC(2026, 0, 15, 15, 0, 0), 'EST is UTC-5');
  assert.equal(t('2026-07-15 10:00:00'), Date.UTC(2026, 6, 15, 14, 0, 0), 'EDT is UTC-4');
  // fall back 2026-11-01: 01:00-02:00 happens twice
  assert.equal(t('2026-11-01 01:30:00'), null);
  assert.equal(t('2026-11-01 00:59:59'), Date.UTC(2026, 10, 1, 4, 59, 59), 'the hour before is EDT');
  assert.equal(t('2026-11-01 02:00:00'), Date.UTC(2026, 10, 1, 7, 0, 0), 'the hour after is EST');
  // spring forward 2026-03-08: 02:00-03:00 does not exist
  assert.equal(t('2026-03-08 02:30:00'), null);
  assert.equal(t('2026-03-08 03:00:00'), Date.UTC(2026, 2, 8, 7, 0, 0));
  assert.equal(t('not a time'), null);
  // this machine's own zone: a plain winter morning is what the Date constructor says
  assert.equal(localLogTime('2026-01-15 10:00:00'), new Date(2026, 0, 15, 10, 0, 0).getTime());
  assert.equal(localLogTime({ y: 2026, mo: 1, d: 15, h: 10, mi: 0, s: 0 }), new Date(2026, 0, 15, 10, 0, 0).getTime());
});

test('capture: an event in the repeated hour is skipped and counted, never guessed', () => {
  const w = world([['2026-11-01 00:00:00', A]]);
  putRecord(w.fA.path, 1, { remoteMcpServersConfig: conns(3) });
  w.log(header('a') + evLine('2026-11-01 01:30:00', 1, 3));
  const res = w.cap({ signedIn: A });
  assert.equal(res.ran, true);
  assert.equal(res.skipped, 1);
  assert.deepEqual(w.sets().accounts, {});
});

/* ------------------------------------------------------------------ capture rules */

test('capture: each event is attributed to the account signed in at that time (switch history)', () => {
  const w = world();
  putRecord(w.fA.path, 1, { remoteMcpServersConfig: conns(3) });
  putRecord(w.fB.path, 2, { remoteMcpServersConfig: conns(2) });
  w.log(header('a') + evLine('2026-01-15 10:30:00', 1, 3) + evLine('2026-01-15 12:30:00', 2, 2));
  const res = w.cap();
  assert.equal(res.ran, true);
  assert.equal(res.mode, 'backfill');
  assert.deepEqual(res.changed.sort(), [A, B]);
  const s = w.sets();
  assert.equal(s.accounts[A].connectors.length, 3);
  assert.equal(s.accounts[B].connectors.length, 2);
  assert.equal(s.accounts[A].org, OA);
  assert.equal(s.accounts[B].org, OB);
  assert.equal(s.accounts[A].settled, true);
  assert.equal(s.accounts[B].settled, true);
  assert.equal(s.accounts[A].eventAt, new Date(t('2026-01-15 10:30:00')).toISOString());
  assert.ok(s.cursor && s.cursor.file === 'main.log' && s.cursor.offset > 0);
});

test('capture: no switch history means no account to attribute to, nothing is stored', () => {
  const w = world(null);
  putRecord(w.fA.path, 1, { remoteMcpServersConfig: conns(3) });
  w.log(header('a') + evLine('2026-01-15 10:30:00', 1, 3));
  const res = w.cap();
  assert.equal(res.ran, true);
  assert.deepEqual(w.sets().accounts, {});
});

test('capture: the first refreshes after a switch ramp up 4, 8, 9: the settled one (10 minutes in) wins; with none settled the fullest does', () => {
  const w = world();
  putRecord(w.fB.path, 1, { remoteMcpServersConfig: conns(4) });
  putRecord(w.fB.path, 2, { remoteMcpServersConfig: conns(8) });
  putRecord(w.fB.path, 3, { remoteMcpServersConfig: conns(9) });
  assert.equal(SETTLE_MS, 10 * 60 * 1000);
  w.log(header('a') + evLine('2026-01-15 12:02:00', 1, 4) + evLine('2026-01-15 12:05:00', 2, 8));
  w.cap();
  let e = w.sets().accounts[B];
  assert.equal(e.connectors.length, 8, 'none settled yet: the fullest');
  assert.equal(e.settled, false);
  w.log(evLine('2026-01-15 12:20:00', 3, 9));
  const res = w.cap();
  assert.equal(res.mode, 'incremental');
  e = w.sets().accounts[B];
  assert.equal(e.connectors.length, 9);
  assert.equal(e.settled, true);
  assert.equal(e.serverCount, 9);
});

test('capture: a later sign-in interval replaces the stored set even when it is smaller (a connector was removed)', () => {
  const w = world([['2026-01-15 09:00:00', A], ['2026-01-15 12:00:00', B], ['2026-01-15 15:00:00', A]]);
  putRecord(w.fA.path, 1, { remoteMcpServersConfig: conns(9) });
  putRecord(w.fA.path, 2, { remoteMcpServersConfig: conns(7) });
  w.log(header('a') + evLine('2026-01-15 10:30:00', 1, 9));
  w.cap({ signedIn: A });
  assert.equal(w.sets().accounts[A].connectors.length, 9);
  w.log(evLine('2026-01-15 16:00:00', 2, 7));
  w.cap({ signedIn: A });
  assert.equal(w.sets().accounts[A].connectors.length, 7);
  assert.equal(w.sets().accounts[A].sessionId, recordId(2));
});

test('capture: a record whose list does not match serverCount is rejected; a shorter one is accepted only with withheldConnectorHosts', () => {
  const w = world();
  putRecord(w.fB.path, 1, { remoteMcpServersConfig: conns(3) });
  w.log(header('a') + evLine('2026-01-15 12:30:00', 1, 5));
  w.cap();
  assert.deepEqual(w.sets().accounts, {}, 'count mismatch');
  putRecord(w.fB.path, 1, { remoteMcpServersConfig: conns(3), withheldConnectorHosts: ['blocked.example.test'] });
  w.cap({ backfill: true });
  const e = w.sets().accounts[B];
  assert.equal(e.connectors.length, 3);
  assert.equal(e.withheld, true);
  assert.equal(e.serverCount, 5);
  putRecord(w.fB.path, 2, { remoteMcpServersConfig: conns(6) });
  w.log(evLine('2026-01-15 12:40:00', 2, 5));
  w.cap();
  assert.equal(w.sets().accounts[B].connectors.length, 3, 'a longer list than serverCount is no match, the old set stays');
});

test('capture: only the last event of a session can be matched to its record (a later event supersedes an earlier one)', () => {
  const w = world();
  putRecord(w.fB.path, 1, { remoteMcpServersConfig: conns(4) });
  w.log(header('a') + evLine('2026-01-15 12:20:00', 1, 4) + evLine('2026-01-15 12:30:00', 1, 9));
  w.cap();
  assert.deepEqual(w.sets().accounts, {}, 'the record holds 4 but the last event says 9: no match');
  putRecord(w.fB.path, 1, { remoteMcpServersConfig: conns(9) });
  w.cap({ backfill: true });
  assert.equal(w.sets().accounts[B].connectors.length, 9);
  assert.equal(w.sets().accounts[B].eventAt, new Date(t('2026-01-15 12:30:00')).toISOString());
});

test('capture: a copied record (it exists only in the other account\'s folder) gives no set (its list may be the other account\'s connectors)', () => {
  const w = world();
  putRecord(w.fA.path, 1, { remoteMcpServersConfig: conns(4) });   // the copy lives in A's folder; B was signed in
  w.log(header('a') + evLine('2026-01-15 12:30:00', 1, 4));
  w.cap();
  assert.equal(w.sets().accounts[B], undefined, 'a set is never taken from another account\'s folder copy (0.5.21 fix round F4)');
  assert.equal(w.sets().accounts[A], undefined);
});

test('capture: copies that disagree count only when written at or after the event; none after means no set', () => {
  const w = world();
  const ev = t('2026-01-15 12:30:00');
  const pa = putRecord(w.fA.path, 1, { remoteMcpServersConfig: conns(2) });
  const pb = putRecord(w.fB.path, 1, { remoteMcpServersConfig: conns(3) });
  setMtime(pa, ev - 3600_000); setMtime(pb, ev - 1800_000);
  w.log(header('a') + evLine('2026-01-15 12:30:00', 1, 3));
  w.cap();
  assert.deepEqual(w.sets().accounts, {}, 'both copies are older than the event and differ: unknown');
  setMtime(pb, ev + 60_000);
  w.cap({ backfill: true });
  assert.equal(w.sets().accounts[B].connectors.length, 3, 'the copy written after the event is the one');
});

test('capture: rotation reads the unread tail of the old file (now main1.log) and then the new main.log', () => {
  const w = world();
  putRecord(w.fB.path, 1, { remoteMcpServersConfig: conns(3) });
  putRecord(w.fB.path, 2, { remoteMcpServersConfig: conns(5) });
  putRecord(w.fB.path, 3, { remoteMcpServersConfig: conns(6) });
  w.log(header('first') + evLine('2026-01-15 12:30:00', 1, 3));
  assert.equal(w.cap().mode, 'backfill');
  w.log(evLine('2026-01-15 13:00:00', 2, 5));   // written, not yet read
  renameSync(join(w.logDir, 'main.log'), join(w.logDir, 'main1.log'));
  w.log(header('second') + evLine('2026-01-15 13:30:00', 3, 6));
  const res = w.cap();
  assert.equal(res.mode, 'rotated');
  assert.equal(res.events, 2);
  assert.equal(w.sets().accounts[B].connectors.length, 6, 'the newest settled event wins');
  assert.equal(w.sets().cursor.file, 'main.log');
});

test('capture: one incremental pass reads at most maxBytes of the log; the rest is read by the next pass', () => {
  const w = world();
  putRecord(w.fB.path, 1, { remoteMcpServersConfig: conns(3) });
  w.log(header('a'));
  assert.equal(w.cap().mode, 'backfill');
  w.log(`${'2026-01-15 12:29:00.000 [info] filler '.padEnd(200, 'y')}\n`.repeat(40) + evLine('2026-01-15 12:30:00', 1, 3));
  const small = w.cap({ maxBytes: 1000 });
  assert.equal(small.mode, 'incremental');
  assert.equal(small.events, 0);
  assert.deepEqual(w.sets().accounts, {});
  const full = w.cap();
  assert.equal(full.events, 1);
  assert.equal(w.sets().accounts[B].connectors.length, 3);
});

test('capture: refresh lines nothing can parse are reported as a format change, not guessed; no log is no run', () => {
  const w = world();
  w.log(header('a') + '2026-01-15 12:30:00.000 [info] [CCD] LocalSessions.replaceRemoteMcpServers: a new format\n');
  const res = w.cap();
  assert.equal(res.formatChanged, true);
  assert.deepEqual(w.sets().accounts, {});
  const none = captureFromLog({ ...w.ctx, appLogDir: join(w.r.root, 'nowhere') }, { signedIn: B, zone: ZONE });
  assert.equal(none.ran, false);
  assert.equal(captureFromLog({ ...w.ctx, appLogDir: null }, {}).reason, 'no-log-dir');
});

/* ------------------------------------------------------------------ what is stored and printed */

test('only name, url and uuid are kept: a record with headers, tokens and a token in the url never shows them in the stored file or any output', () => {
  const w = world();
  const dirty = conns(3, true);
  dirty[0].url = `https://user:pw@c1.example.test/mcp?api_key=${SECRET}`;
  dirty[1].url = `https://c2.example.test/mcp/${'Ab1'.repeat(10)}`;
  putRecord(w.fB.path, 1, { remoteMcpServersConfig: dirty, authToken: SECRET, headers: { Authorization: SECRET } });
  w.log(header('a') + evLine('2026-01-15 12:30:00', 1, 3));
  w.cap();
  const stored = readFileSync(setsFile(w.ctx), 'utf8');
  const e = JSON.parse(stored).accounts[B];
  for (const c of e.connectors) assert.deepEqual(Object.keys(c).sort(), ['name', 'url', 'uuid']);
  for (const bad of [SECRET, 'Bearer', 'authorization', 'Authorization', 'headers', 'token', 'api_key', 'user:pw', 'instructions', 'tools']) assert.ok(!stored.includes(bad), `stored file holds ${bad}`);
  assert.equal(e.connectors[0].url, 'https://c1.example.test/<redacted>', 'a query or userinfo hides the whole path');
  assert.ok(e.connectors[1].url.includes('<redacted>'));
  const report = connectorsReport(w.ctx, { signedIn: B, zone: ZONE, logDir: w.logDir });
  const out = JSON.stringify(report) + formatConnectors(report).join('\n');
  for (const bad of [SECRET, 'Bearer', 'authorization', 'headers', 'api_key', 'user:pw']) assert.ok(!out.includes(bad), `output holds ${bad}`);
  assert.ok(!out.includes(uuid('e', 1)), 'no uuid is printed');
  addWaiver(w.ctx, 'Conn 1', { account: B, reason: 'because' });
  assert.ok(!readFileSync(waiversFile(w.ctx), 'utf8').includes(SECRET));
});

/* ------------------------------------------------------------------ diff and waivers */

test('diffSets: compared by normalized URL (uuids differ per account), waivers apply to the target only', () => {
  const src = { connectors: [{ name: 'Drive', url: 'https://d.example.test/mcp/', uuid: uuid('1', 1) }, { name: 'Mail', url: 'https://m.example.test/mcp', uuid: uuid('1', 2) }, { name: 'Notes', url: null, uuid: null }] };
  const tgt = { connectors: [{ name: 'Drive again', url: 'https://D.example.test/mcp', uuid: uuid('2', 9) }, { name: 'Extra', url: 'https://x.example.test/mcp', uuid: null }] };
  const d = diffSets(src, tgt, [], B);
  assert.deepEqual(d.missing.map((c) => c.name), ['Mail', 'Notes']);
  assert.deepEqual(d.extra.map((c) => c.name), ['Extra']);
  const w = diffSets(src, tgt, [{ account: B, key: 'https://m.example.test/mcp', name: 'Mail', since: 's', reason: 'r' }, { account: A, key: 'name:notes', name: 'Notes', since: 's', reason: '' }], B);
  assert.deepEqual(w.missing.map((c) => c.name), ['Notes'], 'the waiver for the other account does not apply');
  assert.deepEqual(w.waived.map((c) => c.name), ['Mail']);
});

test('waivers: add, update, list, remove, and an account-scoped waiver leaves the others alone', () => {
  const w = world();
  assert.deepEqual(readWaivers(w.ctx), []);
  const r1 = addWaiver(w.ctx, 'Gmail', { reason: 'not needed' });
  assert.equal(r1.added, true);
  assert.equal(r1.waiver.account, '*');
  assert.equal(r1.waiver.key, 'name:gmail');
  const r2 = addWaiver(w.ctx, 'Gmail', { reason: 'still not needed' });
  assert.equal(r2.added, false);
  assert.equal(r2.waiver.since, r1.waiver.since, 'an update keeps the first date');
  addWaiver(w.ctx, 'https://Mail.example.test/mcp/', { account: B });
  addWaiver(w.ctx, 'https://Mail.example.test/mcp', { account: A });
  const list = readWaivers(w.ctx);
  assert.equal(list.length, 3);
  assert.equal(list.find((x) => x.key === 'name:gmail').reason, 'still not needed');
  assert.ok(list.some((x) => x.key === 'https://mail.example.test/mcp' && x.account === B));
  assert.deepEqual(removeWaiver(w.ctx, 'https://mail.example.test/mcp', { account: B }), { removed: 1 });
  assert.equal(readWaivers(w.ctx).length, 2);
  assert.deepEqual(removeWaiver(w.ctx, 'https://mail.example.test/mcp'), { removed: 1 }, 'no account: every account');
  assert.deepEqual(removeWaiver(w.ctx, 'nothing here'), { removed: 0 });
  assert.deepEqual(removeWaiver(w.ctx, 'Gmail'), { removed: 1 });
  assert.deepEqual(readWaivers(w.ctx), []);
  assert.throws(() => addWaiver(w.ctx, '   '), /name or URL/);
});

test('resolveWaiverAccount: a unique prefix resolves, an unknown or ambiguous one throws, * and nothing mean any account', () => {
  const w = world();
  assert.equal(resolveWaiverAccount(w.ctx, B.slice(0, 8)), B);
  assert.equal(resolveWaiverAccount(w.ctx, undefined), '*');
  assert.equal(resolveWaiverAccount(w.ctx, '*'), '*');
  assert.throws(() => resolveWaiverAccount(w.ctx, 'zzzz'), /no such account/);
  addFolder(w.r.store, `${A.slice(0, 8)}-0000-4000-8000-00000000ffff`, OA);
  assert.throws(() => resolveWaiverAccount(w.ctx, A.slice(0, 8)), /matches 2 accounts/);
});

/* ------------------------------------------------------------------ the CLI */

/** A CLI world whose log dir and switch history are fixtures: B was signed in the whole time, the app log holds one refresh for B and one for A. */
function cliWorld() {
  const w = cworld();
  const logDir = join(w.home, 'applogs');
  mkdirSync(logDir, { recursive: true });
  // wall times are this machine's local time, the way the app writes them (mid-January: no DST hour in play)
  const pad = (n) => String(n).padStart(2, '0');
  const wallOf = (h, mi) => `2026-01-15 ${pad(h)}:${pad(mi)}:00`;
  const isoOf = (h) => new Date(2026, 0, 15, h, 0, 0).toISOString();
  mkdirSync(w.acc, { recursive: true });
  writeFileSync(join(w.acc, 'switch-history.json'), JSON.stringify([{ at: isoOf(9), acct: CA }, { at: isoOf(12), acct: CB }]));
  putRecord(w.fA.path, 101, { remoteMcpServersConfig: conns(3, true) });
  putRecord(w.fB.path, 102, { remoteMcpServersConfig: conns(2, true) });
  writeFileSync(join(logDir, 'main.log'), header('cli') + evLine(wallOf(10, 30), 101, 3) + evLine(wallOf(12, 30), 102, 2));
  w.setApp({ running: true, signedIn: CB });
  return { w, env: { SESSION_SYNC_APP_LOG_DIR: logDir } };
}

test('cli: accounts connectors prints each account\'s set and the diff; --json is one object; nothing secret is printed or stored', () => {
  const { w, env } = cliWorld();
  const j = w.run(['accounts', 'connectors', '--json'], env);
  assert.equal(j.status, 0, j.stderr);
  const o = JSON.parse(j.stdout);
  assert.equal(o.command, 'connectors');
  assert.equal(o.loaded, CB.slice(0, 8));
  assert.deepEqual(o.accounts.map((a) => a.count).sort(), [2, 3]);
  const d = o.diffs.find((x) => x.to === CA.slice(0, 8));
  assert.equal(d.extra.length, 1, 'A has Conn 3 that B lacks');
  const text = w.run(['accounts', 'connectors'], env);
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /account .*: 3 connector\(s\)/);
  assert.match(text.stdout, /Conn 3 \(https:\/\/c3\.example\.test\/mcp\)/);
  const back = w.run(['accounts', 'connectors', '--backfill', '--json'], env);
  assert.equal(back.status, 0, back.stderr);
  for (const out of [j.stdout, text.stdout, back.stdout, readFileSync(join(w.acc, 'connector-sets.json'), 'utf8')]) {
    for (const bad of [SECRET, 'Bearer', 'headers', 'authorization']) assert.ok(!out.includes(bad), `holds ${bad}`);
  }
});

test('cli: accounts connector-waive adds, lists, scopes by --account and removes; bad input exits 2', () => {
  const { w, env } = cliWorld();
  const none = w.run(['accounts', 'connector-waive', '--list', '--json'], env);
  assert.equal(none.status, 0, none.stderr);
  assert.deepEqual(JSON.parse(none.stdout).waivers, []);
  const add = w.run(['accounts', 'connector-waive', 'Conn 3', '--account', CA.slice(0, 8), '--reason', 'old project', '--json'], env);
  assert.equal(add.status, 0, add.stderr);
  const a = JSON.parse(add.stdout);
  assert.equal(a.action, 'add');
  assert.equal(a.waiver.account, CA.slice(0, 8));
  assert.equal(a.waiver.reason, 'old project');
  const both = w.run(['accounts', 'connector-waive', 'https://c9.example.test/mcp', '--json'], env);
  assert.equal(JSON.parse(both.stdout).waiver.account, '*');
  const list = JSON.parse(w.run(['accounts', 'connector-waive', '--list', '--json'], env).stdout);
  assert.equal(list.waivers.length, 2);
  const text = w.run(['accounts', 'connector-waive', '--list'], env);
  assert.match(text.stdout, /Conn 3 for /);
  const rm = JSON.parse(w.run(['accounts', 'connector-waive', '--remove', 'Conn 3', '--json'], env).stdout);
  assert.equal(rm.removed, 1);
  const rm2 = w.run(['accounts', 'connector-waive', '--remove', 'Conn 3', '--json'], env);
  assert.equal(rm2.status, 0);
  assert.equal(JSON.parse(rm2.stdout).removed, 0);
  assert.equal(w.run(['accounts', 'connector-waive'], env).status, 2);
  assert.equal(w.run(['accounts', 'connector-waive', 'x', '--account', 'zzzz', '--json'], env).status, 2);
  assert.equal(w.run(['accounts', 'connector-waive', '--remove'], env).status, 2);
});

/* ------------------------------------------------------------------ 0.5.21 fix round: gap attribution (F4) and the backfill throttle (F8) */

test('capture: refresh events in the 3 minutes before a recorded switch are not credited to the old account; one from well before still is', () => {
  const w = world();   // A from 09:00, B from 12:00
  putRecord(w.fA.path, 1, { remoteMcpServersConfig: conns(7) });
  putRecord(w.fA.path, 2, { remoteMcpServersConfig: conns(9) });
  putRecord(w.fA.path, 3, { remoteMcpServersConfig: conns(8) });
  w.log(header('a') + evLine('2026-01-15 10:30:00', 1, 7));
  w.cap({ signedIn: A });
  assert.equal(w.sets().accounts[A].connectors.length, 7);
  w.log(evLine('2026-01-15 11:58:00', 2, 9));   // two minutes before B's sign-in: B's refresh, logged before the waiter noticed the switch
  w.cap({ signedIn: A });
  assert.equal(w.sets().accounts[A].connectors.length, 7, 'the gap event does not overwrite the old account\'s set');
  assert.equal(w.sets().accounts[A].sessionId, recordId(1));
  assert.equal(w.sets().accounts[B], undefined, 'and is not credited to the new account either');
  w.log(evLine('2026-01-15 11:50:00', 3, 8));   // ten minutes before the switch: still the old account's
  w.cap({ signedIn: A });
  assert.equal(w.sets().accounts[A].connectors.length, 8);
  assert.equal(w.sets().accounts[A].sessionId, recordId(3));
});

test('ensureSets: a full re-read of the log for an account that has no set is repeated at most once an hour', () => {
  const w = world();
  putRecord(w.fB.path, 1, { remoteMcpServersConfig: conns(3) });
  w.log(header('a') + evLine('2026-01-15 12:30:00', 1, 3));
  const T = Date.parse('2026-02-01T00:00:00Z');
  const ask = (now) => ensureSets(w.ctx, { signedIn: B, zone: ZONE, need: [A, B], now });
  let r = ask(T);
  assert.equal(r.capture.mode, 'backfill', 'no cursor: the first call reads everything');
  assert.equal(r.sets.accounts[A], undefined, 'account A has no set in the log');
  assert.equal(r.sets.accounts[B].connectors.length, 3);
  r = ask(T + 10 * 60_000);
  assert.equal(r.capture.mode, 'incremental', 'the account is still lacking, but the full read was just done');
  r = ask(T + BACKFILL_RETRY_MS + 1000);
  assert.equal(r.capture.mode, 'backfill', 'an hour later it may be repeated');
  r = ask(T + BACKFILL_RETRY_MS + 2000);
  assert.equal(r.capture.mode, 'incremental');
});
