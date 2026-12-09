/**
 * 0.9.0 projection of a live Remote Control spawn (rcproject.mjs, wired into rectify.mjs and pass.mjs), cases J1-J12 of the plan.
 *
 * A session started from claude.ai under account A carries a live `remoteControlSpawn`; the account link keeps a copy in B's folder, and B's
 * load of that copy is what the app resumes and then stops ("policy"). The waiter's live pass keeps B's copy a PROJECTION (own inode,
 * `detachedAt` from the ledger, A's bridge ids left out) so the copy B loads has no live spawn, and never writes A's own copy while A holds it.
 * The app is simulated (fixtures/appsim.mjs); stores, transcripts and the switch history are synthetic temp trees on a virtual clock. Nothing
 * touches the live store, a process or the network.
 */
import './sandbox-env.mjs';   // must stay the first import: a run without --import must still never touch ~/.claude/session-sync (guard: sandbox.test.mjs)
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { join, relative } from 'node:path';
import { mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, linkSync, statSync, lstatSync, utimesSync } from 'node:fs';
import { makeRoot, makeClock, addFolder, putRecord, recordJson, recordName, uuid, inoOf, nlinkOf, readRecord, setMtime } from './fixtures/store.mjs';
import { createSim } from './fixtures/appsim.mjs';
import { fullPass, livePass, dryRectify } from '../lib/accounts/pass.mjs';
import * as RP from '../lib/accounts/rcproject.mjs';
const { projFile, makeProjector, project, unproject, isProjected, sameRecord } = RP;
// a lib without the counter: a stand-in that has always moved since it was last read, so the F2 test fails on its main assertion (a NaN
// counter is equal to itself under assert.equal and let the old code pass it)
const projectStats = RP.projectStats ?? (() => { let n = 0; return { get reads() { return n++; } }; })();
import { switchHistoryFile, observeLinks, readLedger } from '../lib/accounts/rclinks.mjs';
import { liveSpawn } from '../lib/accounts/rcspawn.mjs';
import { emptyState, saveState, loadState, resetMutations, readJson, detectFormat, serializeJson } from '../lib/accounts/state.mjs';
import { answerPairs, pairKey } from '../lib/accounts/folders.mjs';
import { G_SWITCH_MS } from '../lib/accounts/appstate.mjs';

afterEach(() => { delete process.env.SESSION_SYNC_TEST_APP_STATE; resetMutations(); });

const A = uuid('a', 1); const B = uuid('b', 1); const C = uuid('9', 1);
const OA = uuid('1', 1); const OB = uuid('2', 2); const OC = uuid('3', 3);
const DAY = 86400_000;
const iso = (ms) => new Date(ms).toISOString();
const id = (n) => recordName(n).slice(0, -5);
const SW = G_SWITCH_MS + 1000;
const SPAWN_ID = 'cse_a';
const IDS = ['cse_b_old', 'cse_a', 'session_keep'];   // A's spawn id between an id minted under B (before A signed in) and a plain id

/**
 * Accounts A (signed in since T_A) and B (before), linked, the app stopped; a third account C on request. History: B from 40 days back,
 * A from T_A. A session's transcript names `cse_b_old` before T_A (B's) and `cse_a` after it (A's).
 */
async function world({ third = false } = {}) {
  const r = makeRoot('rcproj');
  const clock = makeClock();
  const sim = createSim({ clock, appFile: join(r.root, 'app.json') });
  const projects = join(r.root, 'projects');
  mkdirSync(projects, { recursive: true });
  mkdirSync(r.acc, { recursive: true });
  r.ctx.now = () => clock.t;
  r.ctx.rcLog = null;
  const fA = addFolder(r.store, A, OA); const fB = addFolder(r.store, B, OB);
  const fC = third ? addFolder(r.store, C, OC) : null;
  const T_A = clock.t - 5 * DAY;
  writeFileSync(switchHistoryFile(r.ctx), JSON.stringify([{ at: iso(clock.t - 40 * DAY), acct: B }, { at: iso(T_A), acct: A }]));
  writeFileSync(join(r.userData, 'config.json'), JSON.stringify({ lastKnownAccountUuid: A }));
  putRecord(fA.path, 90, { title: 'A 90' }, clock.tick());
  putRecord(fB.path, 91, { title: 'B 91' }, clock.tick());
  sim.setApp({ running: false });
  const st = emptyState(r.store);
  answerPairs(st, [pairKey(A, B), ...(third ? [pairKey(A, C), pairKey(B, C)] : [])], 'yes', 'cli', clock.t);
  saveState(r.ctx, st);
  const lk = await fullPass(r.ctx, { reasons: ['link'], projects, rcLog: null });
  assert.equal(lk.ok, true, JSON.stringify(lk).slice(0, 300));
  clock.tick();
  const w = { r, ctx: r.ctx, clock, sim, fA, fB, fC, projects, T_A };
  w.group = [fA, fB, ...(fC ? [fC] : [])].map((f) => ({ key: f.key, acct: f.acct, path: f.path }));
  w.pass = (o = {}) => livePass(r.ctx, { projects, rcLog: null, ...o });
  w.full = (o = {}) => fullPass(r.ctx, { projects, rcLog: null, ...o });
  w.path = (f, n = 1) => join(f.path, recordName(n));
  w.rec = (f, n = 1) => readRecord(w.path(f, n));
  w.ino = (f, n = 1) => inoOf(w.path(f, n));
  w.mtimeNs = (f, n = 1) => statSync(w.path(f, n), { bigint: true }).mtimeNs;
  w.bytes = (f, n = 1) => readFileSync(w.path(f, n));
  w.ledger = () => readJson(projFile(r.ctx), null);
  w.entry = (n = 1) => w.ledger()?.sessions?.[id(n)];
  w.backups = (reason) => {
    const f = join(r.acc, 'rectify-backups', 'index.jsonl');
    const all = existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
    return reason ? all.filter((b) => b.reason === reason) : all;
  };
  w.state = () => loadState(r.ctx);
  return w;
}

/** A transcript for record n: `cse_b_old` named before T_A (B's), `cse_a` after it (A's). */
function transcript(w, n = 1) {
  const dir = join(w.projects, `C--synthetic-project-${n}`);
  mkdirSync(dir, { recursive: true });
  const ts = (ms) => ({ timestamp: iso(ms) });
  const bridge = (bid) => JSON.stringify({ type: 'bridge-session', sessionId: uuid('d', n), bridgeSessionId: bid, lastSequenceNum: 3 });
  const lines = [
    JSON.stringify({ type: 'user', ...ts(w.T_A - 10 * DAY), message: 'hello' }),
    bridge('cse_b_old'),
    JSON.stringify({ type: 'assistant', ...ts(w.T_A - 10 * DAY + 1000), message: 'hi' }),
    JSON.stringify({ type: 'user', ...ts(w.T_A + DAY), message: 'again' }),
    bridge(SPAWN_ID),
    JSON.stringify({ type: 'assistant', ...ts(w.T_A + DAY + 1000), message: 'yes' }),
  ];
  writeFileSync(join(dir, `${uuid('d', n)}.jsonl`), lines.join('\n') + '\n');
}

/** The record as A's app saves it after a phone start: a live spawn and the ids of IDS. */
const liveRec = (w, over = {}) => ({
  createdAt: iso(w.T_A + DAY),
  remoteControlSpawn: { ccrSessionId: SPAWN_ID, startedAt: w.T_A + DAY },
  bridgeSessionIds: [...IDS],
  ...over,
});

/** The session in A's folder (a new file, as the app writes it), a transcript, the app signed in as A, and the passes that project it. */
async function projected(w, o = {}) {
  putRecord(w.fA.path, 1, liveRec(w, o.over), w.clock.tick());
  transcript(w, 1);
  w.sim.start(A, w.fA, w.r.userData);
  const p1 = await w.pass();
  assert.equal(p1.ok, true, JSON.stringify(p1).slice(0, 300));
  w.clock.tick();
  const p2 = await w.pass();
  assert.equal(p2.ok, true);
  return { p1, p2 };
}

/** rel -> dev:ino:mtimeNs:size of every file under dir (links not followed): "nothing was written" is nothing here changed. */
function tree(dir) {
  const out = {};
  const rec = (abs) => {
    for (const e of readdirSync(abs, { withFileTypes: true })) {
      const p = join(abs, e.name);
      if (e.isDirectory()) rec(p);
      else { const s = statSync(p, { bigint: true }); out[relative(dir, p).split('\\').join('/')] = `${s.dev}:${s.ino}:${s.mtimeNs}:${s.size}`; }
    }
  };
  rec(dir);
  return out;
}

/** What a stable pass must leave alone: the store, the projection ledger, the link ledger, the backups. */
function watched(w) {
  const one = (p) => { try { const s = statSync(p, { bigint: true }); return `${s.ino}:${s.mtimeNs}:${s.size}`; } catch { return null; } };
  return {
    store: tree(w.r.store),
    proj: one(projFile(w.ctx)),
    links: one(join(w.r.acc, 'rc-links.json')),
    backups: existsSync(join(w.r.acc, 'rectify-backups')) ? tree(join(w.r.acc, 'rectify-backups')) : {},
  };
}

const deepFreeze = (o) => { if (o && typeof o === 'object' && !Object.isFrozen(o)) { Object.freeze(o); for (const v of Object.values(o)) deepFreeze(v); } return o; };
const flooredMs = (ns) => ns / 1_000_000n;
const planOf = (w) => makeProjector(w.ctx, { group: w.group, projects: w.projects, rcLog: null, now: () => w.clock.t });

/* ------------------------------------------------------------------ J1 the pure functions */

test('J1a sameRecord: key order is ignored, array order counts, undefined keys are ignored', () => {
  assert.equal(sameRecord({ a: 1, b: { c: [1, 2], d: 'x' } }, { b: { d: 'x', c: [1, 2] }, a: 1 }), true);
  assert.equal(sameRecord([1, 2], [2, 1]), false);
  assert.equal(sameRecord([1, 2], [1, 2, 3]), false);
  assert.equal(sameRecord({ a: 1, b: undefined }, { a: 1 }), true);
  assert.equal(sameRecord({ a: 1 }, { a: 1, b: undefined }), true);
  assert.equal(sameRecord({ a: 1, b: undefined }, { a: 1, c: 3 }), false);
  assert.equal(sameRecord({ a: 1 }, { a: 1, b: 2 }), false);
  assert.equal(sameRecord({ a: null }, { a: {} }), false);
  assert.equal(sameRecord({ a: [] }, { a: {} }), false);
  assert.equal(sameRecord(1, '1'), false);
  assert.equal(sameRecord(null, null), true);
});

test('J1b project and unproject: the input is never mutated, the ids are filtered and come back in order', () => {
  const rec = deepFreeze({ title: 'T', remoteControlSpawn: { ccrSessionId: SPAWN_ID, startedAt: 5 }, bridgeSessionIds: [...IDS] });
  const entry = { spawnId: SPAWN_ID, at: 777, orig: [...IDS], removed: [SPAWN_ID], owner: A, since: 700 };
  const p = project(rec, { removeIds: [SPAWN_ID] }, entry);
  assert.equal(p.remoteControlSpawn.detachedAt, 777);
  assert.equal(p.remoteControlSpawn.ccrSessionId, SPAWN_ID);
  assert.deepEqual(p.bridgeSessionIds, ['cse_b_old', 'session_keep']);
  assert.equal(rec.remoteControlSpawn.detachedAt, undefined);   // a frozen input: a write would have thrown, and nothing changed
  assert.deepEqual(rec.bridgeSessionIds, IDS);
  assert.equal('bridgeSessionIds' in project({ remoteControlSpawn: { ccrSessionId: SPAWN_ID } }, { removeIds: [] }, entry), false);
  assert.equal(isProjected(p, entry), true);
  assert.equal(isProjected(rec, entry), false);
  // the round trip: the spawn live again, the ids in the owner's order
  const back = unproject(p, entry);
  assert.deepEqual(back, rec);
  assert.equal('detachedAt' in back.remoteControlSpawn, false);
  assert.deepEqual(back.bridgeSessionIds, ['cse_b_old', 'cse_a', 'session_keep']);
  // an id added on the projected side lands after the restored ones; one dropped there stays dropped
  assert.deepEqual(unproject({ ...p, bridgeSessionIds: [...p.bridgeSessionIds, 'cse_new'] }, entry).bridgeSessionIds, ['cse_b_old', 'cse_a', 'session_keep', 'cse_new']);
  assert.deepEqual(unproject({ ...p, bridgeSessionIds: ['cse_b_old'] }, entry).bridgeSessionIds, ['cse_b_old', 'cse_a']);
  // a detachedAt that is not the ledger's, or another spawn: not a projection, and unproject hands the same object back
  for (const other of [{ ...entry, at: 778 }, { ...entry, spawnId: 'cse_zzz' }, undefined]) {
    assert.equal(isProjected(p, other), false);
    assert.equal(unproject(p, other), p);
  }
});

test('J1c a projection keeps the record\'s own format; a record that does not round-trip is left alone and reported', async () => {
  const w = await world();
  transcript(w, 1);
  observeLinks(w.ctx, { [SPAWN_ID]: { acct: A, firstSeen: w.T_A + DAY } });   // the link ledger knows A's id: B decides foreign without a first pass
  const rec = recordJson(1, liveRec(w));
  const pretty = JSON.stringify(rec, null, 2);
  const variants = {
    compact: JSON.stringify(rec),
    pretty,
    'pretty+newline': `${pretty}\n`,
    crlf: `${pretty.replace(/\n/g, '\r\n')}\r\n`,
    tab: JSON.stringify(rec, null, '\t'),
    bom: `﻿${pretty}`,
  };
  const target = w.path(w.fA);
  for (const [name, text] of Object.entries(variants)) {
    writeFileSync(target, text);
    const out = planOf(w).plan({ id: id(1), W: { path: target } });
    assert.ok(out, `${name}: planned`);
    const b = out.expected.get(w.fB.key);
    assert.equal(b.cls, 'proj', name);
    assert.equal(b.text, serializeJson(b.obj, detectFormat(text)), `${name}: B's text is in the record's own format`);
    assert.equal(b.obj.remoteControlSpawn.detachedAt, out.entry.at, name);
    assert.equal(out.expected.get(w.fA.key).cls, 'owner', name);
    assert.equal(out.expected.get(w.fA.key).text, text, `${name}: the owner's text is the file's bytes`);
  }
  // a text the format cannot reproduce (a space before a colon): never edited, and said so
  writeFileSync(target, JSON.stringify(rec).replace('"title":', '"title" :'));
  const odd = planOf(w);
  assert.equal(odd.plan({ id: id(1), W: { path: target } }), null);
  assert.deepEqual(odd.report, { projected: [], undated: [], format: [id(1)], held: [] });
  assert.equal(odd.sessions[id(1)], undefined, 'no ledger entry for a record that is not edited');
  // a text that is not JSON: nothing to say about it
  writeFileSync(target, '{"torn":');
  const torn = planOf(w);
  assert.equal(torn.plan({ id: id(1), W: { path: target } }), null);
  assert.deepEqual(torn.report, { projected: [], undated: [], format: [], held: [] });
});

test('J1d one pass already decides: planning writes nothing, a dry run reports the plan a real pass then carries out, every account undated stays unprojected', async () => {
  const w = await world();
  putRecord(w.fA.path, 1, liveRec(w), w.clock.tick());
  transcript(w, 1);
  w.sim.start(A, w.fA, w.r.userData);
  const snap = () => ({ store: tree(w.r.store), acc: tree(w.r.acc) });
  const before = snap();
  // the unit: A dates the spawn to itself; B has no ledger entry and its history entry is not the last, so B cannot date it, but B holds a foreign copy of A's spawn
  const pj = planOf(w);
  const out = pj.plan({ id: id(1), W: { path: w.path(w.fA) } });
  assert.ok(out, 'planned on the first sight');
  assert.equal(out.expected.get(w.fA.key).cls, 'owner');
  assert.equal(out.expected.get(w.fB.key).cls, 'proj');
  assert.deepEqual(out.expected.get(w.fB.key).obj.bridgeSessionIds, ['cse_b_old', 'session_keep']);
  assert.deepEqual(out.entry.removed, { [B]: [SPAWN_ID] });
  assert.equal(out.entry.owner, A);
  assert.deepEqual(pj.report, { projected: [id(1)], undated: [], format: [], held: [] });
  pj.finish(new Set([id(1)]), { dryRun: true });
  assert.deepEqual(snap(), before, 'planning and a dry finish write nothing');
  // the dry run (the whole pass on a clone of the state): the same plan, and still nothing written
  const dry = dryRectify(w.ctx, { projects: w.projects, rcLog: null });
  assert.deepEqual(snap(), before);
  assert.deepEqual(dry.projection, { projected: [id(1)], undated: [], format: [], held: [] });
  assert.ok(dry.dry.some((d) => d.op === 'add' && d.folder === w.fB.key && d.projected === 'proj'), JSON.stringify(dry.dry));
  // the real pass does what the dry run said
  const real = await w.pass();
  assert.equal(real.ok, true, JSON.stringify(real).slice(0, 300));
  assert.deepEqual(real.rectify.projection, dry.projection);
  assert.notEqual(w.ino(w.fA), w.ino(w.fB));
  // every account undated (older than the switch history, no transcript): the group stays as it is and is reported
  putRecord(w.fA.path, 2, { createdAt: iso(w.clock.t - 60 * DAY), remoteControlSpawn: { ccrSessionId: 'cse_x', startedAt: 1 }, bridgeSessionIds: ['cse_x'] }, w.clock.tick());
  const un = planOf(w);
  assert.equal(un.plan({ id: id(2), W: { path: w.path(w.fA, 2) } }), null);
  assert.deepEqual(un.report, { projected: [], undated: [id(2)], format: [], held: [] });
});

/* ------------------------------------------------------------------ J2 first live pass */

test('J2 first live pass, A loaded: B gets its own copy (the ledger\'s detachedAt, without A\'s ids), A is untouched, no hard link, no backup', async () => {
  const w = await world();
  putRecord(w.fA.path, 1, liveRec(w), w.clock.tick());
  transcript(w, 1);
  w.sim.start(A, w.fA, w.r.userData);
  const aBytes = w.bytes(w.fA); const aIno = w.ino(w.fA); const aM = w.mtimeNs(w.fA);
  const extra = join(w.r.acc, 'extra-link-of-A.json');
  linkSync(w.path(w.fA), extra);   // a second name for A's inode outside the store: a write through any link of it would show here
  const p1 = await w.pass();
  assert.equal(p1.ok, true, JSON.stringify(p1).slice(0, 300));
  assert.deepEqual(p1.rectify.projection, { projected: [id(1)], undated: [], format: [], held: [] });
  assert.equal(p1.rectify.counts.add, 1);
  assert.equal(p1.rectify.counts.split, 0);
  // B: its own inode, one name
  assert.notEqual(w.ino(w.fB), aIno);
  assert.equal(nlinkOf(w.path(w.fB)), 1);
  assert.equal(nlinkOf(w.path(w.fA)), 2);   // A's name and the extra one, nothing else
  const ent = w.entry();
  assert.equal(typeof ent.at, 'number');
  const b = w.rec(w.fB);
  assert.equal(b.remoteControlSpawn.detachedAt, ent.at);
  assert.equal(b.remoteControlSpawn.ccrSessionId, SPAWN_ID);
  assert.deepEqual(b.bridgeSessionIds, ['cse_b_old', 'session_keep']);
  const { remoteControlSpawn: bs, bridgeSessionIds: _bi, ...bRest } = b;
  const { remoteControlSpawn: as, bridgeSessionIds: _ai, ...aRest } = w.rec(w.fA);
  assert.deepEqual(bRest, aRest, 'everything else is A\'s record');
  assert.equal(bs.startedAt, as.startedAt);
  assert.equal(liveSpawn(b), false);
  // A: the same bytes, inode and mtime, live spawn, all three ids; the extra link unchanged
  assert.ok(w.bytes(w.fA).equals(aBytes));
  assert.equal(w.ino(w.fA), aIno);
  assert.equal(w.mtimeNs(w.fA), aM);
  assert.equal(liveSpawn(w.rec(w.fA)), true);
  assert.deepEqual(w.rec(w.fA).bridgeSessionIds, IDS);
  assert.ok(readFileSync(extra).equals(aBytes));
  assert.equal(inoOf(extra), aIno);
  // no backup, the ledger fields, and the link ledger now holds A's id
  assert.deepEqual(w.backups(), []);
  assert.deepEqual(w.ledger(), { version: 1, sessions: { [id(1)]: { spawnId: SPAWN_ID, at: ent.at, orig: IDS, removed: { [B]: [SPAWN_ID] }, owner: A, since: ent.at } } });
  assert.equal(readLedger(w.ctx).links[SPAWN_ID]?.acct, A);
  // a derived copy is never newer than its source (compared to the millisecond)
  assert.ok(flooredMs(w.mtimeNs(w.fB)) <= flooredMs(w.mtimeNs(w.fA)));
  // the second pass has nothing to do
  const bBytes = w.bytes(w.fB); const bIno = w.ino(w.fB);
  w.clock.tick();
  const p2 = await w.pass();
  assert.equal(p2.ok, true);
  assert.equal(p2.rectify.counts.add, 0);
  assert.equal(p2.rectify.counts.split, 0);
  assert.ok(w.bytes(w.fB).equals(bBytes));
  assert.equal(w.ino(w.fB), bIno);
  assert.ok(w.bytes(w.fA).equals(aBytes));
  assert.equal(w.ledger().sessions[id(1)].at, ent.at);
});

/* ------------------------------------------------------------------ J3-J6 after the projection */

test('J3 A saves again: B follows with the same detachedAt and never a newer mtime; a stable pass then writes nothing at all', async () => {
  const w = await world();
  await projected(w);
  const at = w.entry().at;
  w.sim.save(w.fA, id(1), { title: 'v2' });
  w.clock.tick();
  const p = await w.pass();
  assert.equal(p.ok, true, JSON.stringify(p).slice(0, 300));
  assert.equal(p.rectify.counts.split, 1);
  const b = w.rec(w.fB);
  assert.equal(b.title, 'v2');
  assert.equal(b.remoteControlSpawn.detachedAt, at);
  assert.deepEqual(b.bridgeSessionIds, ['cse_b_old', 'session_keep']);
  assert.equal(w.rec(w.fA).title, 'v2');
  assert.equal(liveSpawn(w.rec(w.fA)), true);
  assert.deepEqual(w.rec(w.fA).bridgeSessionIds, IDS);
  assert.notEqual(w.ino(w.fA), w.ino(w.fB));
  assert.ok(flooredMs(w.mtimeNs(w.fB)) <= flooredMs(w.mtimeNs(w.fA)), 'B is never newer than A');
  assert.equal(w.entry().at, at, 'the ledger keeps one detachedAt per spawn');
  assert.deepEqual(w.backups(), [], 'the copy replaced was our own projection: no backup');
  // a stable pass: no write anywhere (store, ledgers, backups) and nothing counted
  const snap = watched(w);
  w.clock.tick();
  const q = await w.pass();
  assert.equal(q.ok, true);
  assert.equal(q.rectify.counts.split, 0);
  assert.equal(q.rectify.counts.add, 0);
  assert.deepEqual(watched(w), snap);
});

test('J4 B signs in: the copy B loads has no live spawn, and the next pass leaves A\'s live copy and B\'s alone', async () => {
  const w = await world();
  await projected(w);
  const at = w.entry().at;
  const aBytes = w.bytes(w.fA); const aIno = w.ino(w.fA); const bBytes = w.bytes(w.fB); const bIno = w.ino(w.fB);
  w.sim.signIn(B, w.fB, { userData: w.r.userData });
  const loaded = w.sim.memory.get(id(1));
  assert.ok(loaded, 'the app loaded the session from B\'s folder');
  assert.equal(liveSpawn(loaded), false, 'what B loads is not a live spawn: the app has nothing to resume or stop');
  assert.equal(loaded.remoteControlSpawn.detachedAt, at);
  assert.deepEqual(loaded.bridgeSessionIds, ['cse_b_old', 'session_keep']);
  w.clock.tick();
  const p = await w.pass();
  assert.equal(p.ok, true, JSON.stringify(p).slice(0, 300));
  assert.equal(p.rectify.counts.split, 0);
  assert.equal(p.rectify.counts.add, 0);
  assert.equal(liveSpawn(w.rec(w.fA)), true);
  assert.equal(w.rec(w.fA).remoteControlSpawn.detachedAt, undefined);
  assert.ok(w.bytes(w.fA).equals(aBytes) && w.ino(w.fA) === aIno, 'A\'s copy untouched');
  assert.ok(w.bytes(w.fB).equals(bBytes) && w.ino(w.fB) === bIno, 'B\'s projection untouched');
  assert.equal(w.entry().at, at);
  assert.deepEqual(w.backups(), []);
});

test('J5 B resumes the session: A\'s copy follows with the spawn live again, only once A stops cooling, never through a link', async () => {
  const w = await world();
  await projected(w);
  const at = w.entry().at;
  const aBytes = w.bytes(w.fA); const aIno = w.ino(w.fA);
  const extra = join(w.r.acc, 'extra-link-of-A.json');
  linkSync(w.path(w.fA), extra);   // a second name for A's old inode: a write through the link would change it
  w.sim.signIn(B, w.fB, { userData: w.r.userData });
  w.clock.tick();
  assert.equal((await w.pass()).ok, true);   // the pass that sees the switch: A cools from here
  w.sim.saveFromMemory(id(1), { title: 'B resumed' });
  w.clock.tick();
  const p1 = await w.pass();
  assert.equal(p1.ok, true, JSON.stringify(p1).slice(0, 300));
  assert.ok(p1.rectify.owed.some((o) => o.id === id(1) && o.why === 'split-loser-pinned' && o.folder === w.fA.key), JSON.stringify(p1.rectify.owed));
  assert.ok(w.bytes(w.fA).equals(aBytes) && w.ino(w.fA) === aIno, 'A is untouched while it cools');
  assert.equal(w.rec(w.fB).title, 'B resumed');
  assert.equal(w.rec(w.fB).remoteControlSpawn.detachedAt, at, 'B keeps its projection');
  const bBytes = w.bytes(w.fB); const bIno = w.ino(w.fB);
  w.clock.tick(SW);   // the cooling ends
  const p2 = await w.pass();
  assert.equal(p2.ok, true, JSON.stringify(p2).slice(0, 300));
  const a = w.rec(w.fA);
  assert.equal(liveSpawn(a), true, 'the owner\'s copy has its live spawn again');
  assert.equal(a.remoteControlSpawn.detachedAt, undefined);
  assert.deepEqual(a.bridgeSessionIds, IDS, 'and its ids in the original order');
  assert.equal(a.title, 'B resumed');
  assert.notEqual(w.ino(w.fA), aIno);
  assert.ok(flooredMs(w.mtimeNs(w.fA)) <= flooredMs(w.mtimeNs(w.fB)), 'A is never newer than B');
  assert.ok(w.bytes(w.fB).equals(bBytes) && w.ino(w.fB) === bIno, 'B is untouched');
  assert.ok(readFileSync(extra).equals(aBytes), 'the old inode was replaced by a new file, not written through');
  assert.equal(inoOf(extra), aIno);
  assert.equal(w.entry().at, at);
});

test('J6 the app detaches A\'s copy itself (a detachedAt that is not the ledger\'s): the projection ends, B shares A\'s inode again, the ledger entry goes', async () => {
  const w = await world();
  await projected(w);
  w.sim.save(w.fA, id(1), { remoteControlSpawn: { ccrSessionId: SPAWN_ID, startedAt: w.T_A + DAY, detachedAt: 5 } });
  w.clock.tick();
  const p = await w.pass();
  assert.equal(p.ok, true, JSON.stringify(p).slice(0, 300));
  assert.equal(w.ino(w.fB), w.ino(w.fA));
  assert.equal(nlinkOf(w.path(w.fA)), 2);
  assert.equal(w.rec(w.fB).remoteControlSpawn.detachedAt, 5);
  assert.equal(w.entry(), undefined);
  assert.deepEqual(p.rectify.projection, { projected: [], undated: [], format: [], held: [] });
  assert.deepEqual(w.backups(), [], 'the replaced copy was our own projection: no backup');
});

/* ------------------------------------------------------------------ J7-J12 the edges */

test('J7 legacy hard link that B has loaded: the live pass leaves it alone, the full pass (app stopped) splits it, A keeps its live copy', async () => {
  const w = await world();
  // B signed in again a day ago: the history is B, A, B and the spawn (started in A's window) is A's
  writeFileSync(switchHistoryFile(w.ctx), JSON.stringify([
    { at: iso(w.clock.t - 40 * DAY), acct: B }, { at: iso(w.T_A), acct: A }, { at: iso(w.clock.t - DAY), acct: B },
  ]));
  putRecord(w.fA.path, 1, liveRec(w), w.clock.tick());
  transcript(w, 1);
  linkSync(w.path(w.fA), w.path(w.fB));   // 0.8.x and older: one inode under both names
  const aBytes = w.bytes(w.fA); const ino = w.ino(w.fA);
  assert.equal(nlinkOf(w.path(w.fA)), 2);
  w.sim.start(B, w.fB, w.r.userData);   // B's app loads the shared copy
  assert.equal(liveSpawn(w.sim.memory.get(id(1))), true, 'the legacy copy B loads is still a live spawn');
  w.clock.tick();
  const p = await w.pass();
  assert.equal(p.ok, true, JSON.stringify(p).slice(0, 300));
  assert.equal(p.rectify.counts.split, 0);
  assert.equal(w.ino(w.fB), ino, 'B\'s loaded copy is never replaced under the running app');
  assert.equal(nlinkOf(w.path(w.fB)), 2);
  assert.ok(w.bytes(w.fA).equals(aBytes) && w.bytes(w.fB).equals(aBytes));
  assert.ok(p.rectify.owed.some((o) => o.id === id(1) && o.why === 'split-loser-loaded' && o.folder === w.fB.key), JSON.stringify(p.rectify.owed));
  assert.equal(w.state().fullPassOwed, true, 'the split is owed to the next full pass');
  const at = w.entry()?.at;   // the decision is ledgered, so the copy the full pass writes carries the same detachedAt
  assert.equal(typeof at, 'number');
  assert.equal(w.rec(w.fB).remoteControlSpawn.detachedAt, undefined, 'no copy carries it yet');
  // the app stops: the full pass gives B its own copy; A's live copy keeps its bytes, inode and spawn
  w.sim.stopApp();
  w.clock.tick();
  const f = await w.full();
  assert.equal(f.ok, true, JSON.stringify(f).slice(0, 300));
  assert.notEqual(w.ino(w.fB), w.ino(w.fA));
  assert.equal(nlinkOf(w.path(w.fA)), 1);
  assert.equal(nlinkOf(w.path(w.fB)), 1);
  assert.equal(w.rec(w.fB).remoteControlSpawn.detachedAt, at);
  assert.equal(w.entry().at, at);
  assert.equal(liveSpawn(w.rec(w.fB)), false);
  assert.deepEqual(w.rec(w.fB).bridgeSessionIds, ['cse_b_old', 'session_keep']);
  assert.ok(w.bytes(w.fA).equals(aBytes), 'A\'s copy is byte for byte what it was');
  assert.equal(w.ino(w.fA), ino);
  assert.equal(liveSpawn(w.rec(w.fA)), true, 'A keeps its live spawn');
  assert.equal(f.spawn.found, 0, 'the older detach-in-place repair has nothing left to do');
  assert.equal(w.state().fullPassOwed, false);
});

test('J8 a spawn that cannot be dated to an account is not projected: the two copies stay one inode and no ledger is written', async () => {
  const w = await world();
  const old = iso(w.clock.t - 60 * DAY);   // before the history starts: no account owned that time
  putRecord(w.fA.path, 1, { createdAt: old, remoteControlSpawn: { ccrSessionId: 'cse_x', startedAt: w.clock.t - 60 * DAY }, bridgeSessionIds: ['cse_x'] }, w.clock.tick());
  w.sim.start(A, w.fA, w.r.userData);
  const aBytes = w.bytes(w.fA);
  const p1 = await w.pass();
  assert.equal(p1.ok, true, JSON.stringify(p1).slice(0, 300));
  assert.deepEqual(p1.rectify.projection, { projected: [], undated: [id(1)], format: [], held: [] });
  assert.equal(w.ino(w.fB), w.ino(w.fA));
  assert.equal(nlinkOf(w.path(w.fA)), 2);
  assert.ok(w.bytes(w.fB).equals(aBytes) && w.bytes(w.fA).equals(aBytes));
  assert.equal(existsSync(projFile(w.ctx)), false, 'no ledger file');
  assert.deepEqual(w.backups(), []);
  w.clock.tick();
  const p2 = await w.pass();
  assert.equal(p2.ok, true);
  assert.deepEqual(p2.rectify.projection.undated, [id(1)], 'still reported, still left alone');
  assert.equal(w.ino(w.fB), w.ino(w.fA));
  assert.equal(existsSync(projFile(w.ctx)), false);
});

test('J9 rcRestore.spawnFix off: no projection and no ledger, in the live pass, the dry run and the full pass; auto projects the same store', async () => {
  const w = await world();
  putRecord(w.fA.path, 1, liveRec(w), w.clock.tick());
  transcript(w, 1);
  w.sim.start(A, w.fA, w.r.userData);
  const aBytes = w.bytes(w.fA); const ino = w.ino(w.fA);
  // the contrast: the same store under the default (auto) plans a projection
  const auto = dryRectify(w.ctx, { projects: w.projects, rcLog: null });
  assert.deepEqual(auto.projection, { projected: [id(1)], undated: [], format: [], held: [] });
  const off = dryRectify(w.ctx, { projects: w.projects, rcLog: null, spawnFix: 'off' });
  assert.equal(off.projection, undefined);
  assert.equal(off.dry.some((d) => d.projected), false, JSON.stringify(off.dry));
  // the live pass: the plain hard link of the group, as before 0.9.0
  const p1 = await w.pass({ spawnFix: 'off' });
  assert.equal(p1.ok, true, JSON.stringify(p1).slice(0, 300));
  assert.equal(p1.rectify.projection, undefined);
  assert.equal(p1.rectify.counts.add, 1);
  assert.equal(w.ino(w.fB), ino);
  assert.equal(nlinkOf(w.path(w.fA)), 2);
  assert.ok(w.bytes(w.fB).equals(aBytes) && w.bytes(w.fA).equals(aBytes));
  assert.equal(existsSync(projFile(w.ctx)), false, 'no ledger file');
  w.clock.tick();
  const p2 = await w.pass({ spawnFix: 'off' });
  assert.equal(p2.ok, true);
  assert.equal(p2.rectify.projection, undefined);
  assert.equal(w.ino(w.fB), ino);
  assert.equal(existsSync(projFile(w.ctx)), false);
  // the full pass with the app stopped and B signed in last: the in-place repair of 0.8.x is off too, so the link and the live spawn stay as they are
  w.sim.stopApp();
  w.sim.writeConfig(w.r.userData, B);
  w.clock.tick();
  const f = await w.full({ spawnFix: 'off' });
  assert.equal(f.ok, true, JSON.stringify(f).slice(0, 300));
  assert.equal(f.rectify.projection, undefined);
  assert.equal(f.spawn.mode, 'off');
  assert.equal(f.spawn.ran, false);
  assert.equal(w.ino(w.fB), ino);
  assert.equal(nlinkOf(w.path(w.fA)), 2);
  assert.ok(w.bytes(w.fA).equals(aBytes), 'nothing was written');
  assert.equal(liveSpawn(w.rec(w.fB)), true);
  assert.equal(existsSync(projFile(w.ctx)), false);
  assert.deepEqual(w.backups(), []);
});

test('J10 the owner saves between the plan and the write: B is not rewritten from stale content, nothing is backed up, the next pass follows', async () => {
  const w = await world();
  await projected(w);
  const at = w.entry().at;
  w.sim.save(w.fA, id(1), { title: 'v2' });
  w.clock.tick();
  const bBytes = w.bytes(w.fB); const bIno = w.ino(w.fB); const oldTitle = w.rec(w.fB).title;
  assert.notEqual(oldTitle, 'v2');
  let fired = 0;
  const p = await w.pass({
    testHook: (what) => { if (what === 'before-act' && !fired++) w.sim.save(w.fA, id(1), { title: 'v3' }); },   // the app saves right before the pass acts
  });
  assert.ok(fired >= 1, 'the hook ran');
  assert.equal(p.ok, true, JSON.stringify(p).slice(0, 300));
  assert.equal(p.rectify.counts.split, 0);
  assert.ok(p.rectify.owed.some((o) => o.id === id(1) && o.why === 'relink-changed' && o.folder === w.fB.key), JSON.stringify(p.rectify.owed));
  assert.ok(w.bytes(w.fB).equals(bBytes) && w.ino(w.fB) === bIno, 'B was not rewritten');
  assert.equal(w.rec(w.fB).title, oldTitle, 'and not from the v2 the pass had read');
  assert.equal(w.rec(w.fA).title, 'v3');
  assert.equal(liveSpawn(w.rec(w.fA)), true);
  assert.deepEqual(w.backups(), [], 'nothing of A was backed up or replaced');
  // the next pass follows the newest save
  w.clock.tick();
  const q = await w.pass();
  assert.equal(q.ok, true, JSON.stringify(q).slice(0, 300));
  assert.equal(q.rectify.counts.split, 1);
  assert.equal(w.rec(w.fB).title, 'v3');
  assert.equal(w.rec(w.fB).remoteControlSpawn.detachedAt, at);
  assert.deepEqual(w.rec(w.fB).bridgeSessionIds, ['cse_b_old', 'session_keep']);
  assert.notEqual(w.ino(w.fB), w.ino(w.fA));
  assert.ok(flooredMs(w.mtimeNs(w.fB)) <= flooredMs(w.mtimeNs(w.fA)));
  assert.equal(w.entry().at, at);
  assert.deepEqual(w.backups(), []);
});

test('J11 a session of A keeps saving after the switch (cooling, then held): A\'s file is never replaced, whatever B saves, and the pass owes it', async () => {
  const w = await world();
  await projected(w);
  w.sim.signIn(B, w.fB, { userData: w.r.userData, multi: true, running: [id(1)] });   // B's app, A's session still running and saving to A's folder
  w.clock.tick();
  assert.equal((await w.pass()).ok, true);   // the pass that sees the switch: A cools from here
  const pinnedA = (p) => p.rectify.owed.some((o) => o.id === id(1) && o.why === 'split-loser-pinned' && o.folder === w.fA.key);
  // cooling: the parked session saves (drift), B saves a newer copy: A's copy has to follow B's but A still cools
  w.sim.tickParked({ title: 'drift' });
  w.sim.saveFromMemory(id(1), { title: 'B first' });
  w.clock.tick();
  const c = w.bytes(w.fA); const cIno = w.ino(w.fA);
  const pc = await w.pass();
  assert.equal(pc.ok, true, JSON.stringify(pc).slice(0, 300));
  assert.ok(pinnedA(pc), JSON.stringify(pc.rectify.owed));
  assert.ok(w.bytes(w.fA).equals(c) && w.ino(w.fA) === cIno, 'A is untouched while it cools');
  // held: the cooling is over, the parked session saves again (a file that is not ours, alone, written after the unload): the pass sees it
  w.clock.tick(SW);
  w.sim.tickParked({ title: 'parked' });
  w.clock.tick();
  const ph = await w.pass();
  assert.equal(ph.ok, true, JSON.stringify(ph).slice(0, 300));
  const aBytes = w.bytes(w.fA); const aIno = w.ino(w.fA); const aM = w.mtimeNs(w.fA);
  assert.notEqual(aIno, cIno, 'the parked session replaced the file with a save of its own');
  const extra = join(w.r.acc, 'extra-link-of-A.json');
  linkSync(w.path(w.fA), extra);   // a link of the parked session's inode: the hold does not depend on the link count
  const same = () => w.bytes(w.fA).equals(aBytes) && w.ino(w.fA) === aIno && w.mtimeNs(w.fA) === aM && readFileSync(extra).equals(aBytes);
  assert.ok(ph.rectify.owed.some((o) => o.id === id(1) && o.folder === w.fB.key), 'B (loaded) follows A\'s newer save later: ' + JSON.stringify(ph.rectify.owed));
  assert.equal(ph.rectify.counts.split, 0);
  // B saves a newer copy now: A's copy would have to follow, but it is a parked session's file
  w.sim.saveFromMemory(id(1), { title: 'B newer' });
  w.clock.tick();
  const pf = await w.pass();
  assert.equal(pf.ok, true, JSON.stringify(pf).slice(0, 300));
  assert.ok(pinnedA(pf), JSON.stringify(pf.rectify.owed));
  assert.equal(pf.rectify.counts.split, 0);
  assert.ok(same(), 'A\'s file is not replaced under its running session');
  w.clock.tick();
  assert.equal((await w.pass()).ok, true);   // and again, with nothing new
  assert.ok(same());
  assert.equal(w.rec(w.fA).title, 'parked');
  assert.equal(liveSpawn(w.rec(w.fA)), true);
  assert.equal(w.rec(w.fB).title, 'B newer');
  assert.deepEqual(w.backups(), []);
});

test('J12 A deletes the session: B\'s projection goes with it, the tombstone reaches B, the ledger entry goes and nothing comes back', async () => {
  const w = await world();
  await projected(w);
  const uuidOf = id(1).slice('local_'.length);
  w.sim.del(w.fA, id(1));
  w.clock.tick();
  const p = await w.pass();
  assert.equal(p.ok, true, JSON.stringify(p).slice(0, 300));
  assert.equal(existsSync(w.path(w.fA)), false);
  assert.equal(existsSync(w.path(w.fB)), false, 'B\'s projection is deleted');
  assert.equal(existsSync(join(w.fB.path, `deleted_${uuidOf}`)), true, 'the tombstone reaches B');
  // the ledger is pruned against the inventory the pass read before it deleted, so the entry goes with the next pass
  for (let i = 0; i < 2; i++) {   // a later live pass and the full pass do not bring it back
    w.clock.tick();
    const q = i ? await w.full() : await w.pass();
    assert.equal(q.ok, true, JSON.stringify(q).slice(0, 300));
    assert.equal(existsSync(w.path(w.fA)), false);
    assert.equal(existsSync(w.path(w.fB)), false);
    assert.equal(w.entry(), undefined);
    if (!i) w.sim.stopApp();
  }
});

/* ------------------------------------------------------------------ J14-J16 the fix round after the review */

test('J14 B resumes and saves an id minted under B that no ledger can date: A follows with its spawn live, never linked to B\'s inode (F1a)', async () => {
  const w = await world();
  await projected(w);
  const at = w.entry().at;
  w.sim.signIn(B, w.fB, { userData: w.r.userData });
  w.clock.tick();
  assert.equal((await w.pass()).ok, true);   // the pass that sees the switch: A cools from here
  w.sim.saveFromMemory(id(1), { title: 'B resumed', bridgeSessionIds: ['cse_b_old', 'session_keep', 'cse_b_new'] });
  w.clock.tick();
  assert.equal((await w.pass()).ok, true);
  w.clock.tick(SW);   // the cooling ends
  const p = await w.pass();
  assert.equal(p.ok, true, JSON.stringify(p).slice(0, 300));
  assert.notEqual(w.ino(w.fA), w.ino(w.fB), 'A is never linked to B\'s inode');
  assert.equal(nlinkOf(w.path(w.fA)), 1);
  const a = w.rec(w.fA);
  assert.equal(liveSpawn(a), true, 'the owner keeps a live spawn');
  assert.equal(a.title, 'B resumed', 'and follows B\'s save');
  assert.deepEqual(a.bridgeSessionIds, [...IDS, 'cse_b_new'], 'the undated id is kept, not removed');
  assert.equal(w.rec(w.fB).remoteControlSpawn.detachedAt, at, 'B keeps its projection');
  assert.deepEqual(w.rec(w.fB).bridgeSessionIds, ['cse_b_old', 'session_keep', 'cse_b_new']);
  assert.deepEqual(p.rectify.projection.undated, [], 'an id nobody can date does not make the decision undated');
  assert.deepEqual(p.rectify.projection.held, []);
});

test('J15 a torn winner on a projected group: nothing is relinked, the group is held and owed, in the live pass and in the full pass (F1b)', async () => {
  const w = await world();
  await projected(w);
  const bBytes = w.bytes(w.fB); const bIno = w.ino(w.fB);
  const torn = '{"title": "torn';
  writeFileSync(w.path(w.fA), torn);   // A's save in progress: the newest copy, and no JSON
  setMtime(w.path(w.fA), w.clock.tick());
  const held = (rep) => {
    assert.deepEqual(rep.rectify.projection.held, [{ id: id(1), why: 'unreadable' }]);
    assert.ok(rep.rectify.owed.some((o) => o.id === id(1) && o.why === 'projection-held'), JSON.stringify(rep.rectify.owed));
    assert.ok(w.bytes(w.fB).equals(bBytes) && w.ino(w.fB) === bIno, 'B\'s projection is not relinked');
    assert.equal(readFileSync(w.path(w.fA), 'utf8'), torn, 'and A\'s file is not touched');
    assert.notEqual(w.ino(w.fA), w.ino(w.fB));
  };
  const live = await w.pass();
  assert.equal(live.ok, true, JSON.stringify(live).slice(0, 300));
  held(live);
  assert.equal(w.state().fullPassOwed, true, 'the group is owed');
  w.sim.stopApp();
  w.clock.tick();
  const full = await w.full();
  assert.equal(full.ok, true, JSON.stringify(full).slice(0, 300));
  held(full);   // owed in the report like any other group a full pass could not settle; it does not fall back to plain linking either
});

test('J16 a record with no live spawn is not read in full on a second pass: the summary cache answers (F2)', async () => {
  const w = await world();
  putRecord(w.fA.path, 1, liveRec(w, { remoteControlSpawn: { ccrSessionId: SPAWN_ID, startedAt: w.T_A, detachedAt: 5 } }), w.clock.tick());
  w.sim.start(A, w.fA, w.r.userData);
  assert.equal((await w.pass()).ok, true);
  const before = projectStats.reads;
  w.clock.tick();
  assert.equal((await w.pass()).ok, true);
  assert.equal(projectStats.reads, before, 'a detached-only record costs a cache hit, not a read');
  // the control: a record whose spawn is live is read
  putRecord(w.fA.path, 2, liveRec(w), w.clock.tick());
  transcript(w, 2);
  assert.equal((await w.pass()).ok, true);
  assert.ok(projectStats.reads > before, 'a live spawn is read in full');
});

test('J17 three accounts: the ledger keeps what each projection left out, and unproject restores only that account\'s ids (N1)', async () => {
  const w = await world({ third: true });
  await projected(w);
  const e = w.entry();
  assert.deepEqual(Object.keys(e.removed).sort(), [B, C].sort(), 'one list per projected account');
  assert.deepEqual(e.removed[B], [SPAWN_ID]);
  assert.equal(e.owner, A);
  // B's own id `cse_b_old` was never taken out of B's projection: a save of B's that drops it must not get it back
  const bSave = { ...w.rec(w.fB), bridgeSessionIds: ['session_keep'] };
  assert.deepEqual(unproject(bSave, e, B).bridgeSessionIds, [SPAWN_ID, 'session_keep']);
  // the first ledger shape (one array, for every account) is still read
  assert.deepEqual(unproject(bSave, { ...e, removed: [SPAWN_ID, 'cse_b_old'] }, B).bridgeSessionIds, ['cse_b_old', SPAWN_ID, 'session_keep']);
  assert.deepEqual(unproject(bSave, { ...e, removed: [SPAWN_ID] }, B).bridgeSessionIds, [SPAWN_ID, 'session_keep']);
});

test('J18 a live spawn without a string id is never projected (a projection that cannot be recognized is never written): plain linking, reported (N2)', async () => {
  const w = await world();
  const noId = { startedAt: w.T_A - 10 * DAY };   // a live spawn with no ccrSessionId
  // n=1: created before A signed in, so every account can date it by creation (A: B's spawn, B: its own). This is the case that used to be
  // projected, with a ledger entry whose spawn id is null that no copy can ever match again. n=2: created after, which B cannot date (undated).
  putRecord(w.fB.path, 1, liveRec(w, { createdAt: iso(w.T_A - 10 * DAY), remoteControlSpawn: noId, bridgeSessionIds: ['cse_b_old', 'session_keep'] }), w.clock.tick());
  putRecord(w.fA.path, 2, liveRec(w, { remoteControlSpawn: { startedAt: w.T_A + DAY } }), w.clock.tick());
  transcript(w, 1); transcript(w, 2);
  const p = await w.full();
  assert.equal(p.ok, true, JSON.stringify(p).slice(0, 300));
  assert.deepEqual([...p.rectify.projection.undated].sort(), [id(1), id(2)].sort());
  assert.deepEqual(p.rectify.projection.projected, []);
  assert.equal(existsSync(projFile(w.ctx)), false, 'no ledger');
  for (const n of [1, 2]) {
    assert.equal(w.ino(w.fB, n), w.ino(w.fA, n), `record ${n} is left to plain linking`);
    assert.equal(w.rec(w.fA, n).remoteControlSpawn.detachedAt, undefined, `record ${n} is not projected`);
  }
});

test('J19 a copy the pass cannot date before its source is never written: the old copy stays and the group is owed, on the add and the replace path (N5)', async () => {
  const w = await world();
  putRecord(w.fA.path, 1, liveRec(w), w.clock.tick());
  transcript(w, 1);
  w.sim.start(A, w.fA, w.r.userData);
  const newer = (what, tmp) => { if (what === 'stamp') { const t = 4_000_000_000; utimesSync(tmp, t, t); } };   // the file system keeps it newer than its source
  const stray = () => readdirSync(w.fB.path).filter((n) => n.startsWith('.session-sync-link-'));
  // add path: B has no copy yet
  const p1 = await w.pass({ testHook: newer });
  assert.equal(p1.ok, true, JSON.stringify(p1).slice(0, 300));
  assert.ok(p1.rectify.owed.some((o) => o.id === id(1) && o.why === 'projection-stamp'), JSON.stringify(p1.rectify.owed));
  assert.equal(existsSync(w.path(w.fB)), false, 'no copy that is newer than its source');
  assert.deepEqual(stray(), [], 'and no tmp file left behind');
  assert.equal(w.state().fullPassOwed, true);
  // the next pass (the hook off) projects it
  w.clock.tick();
  assert.equal((await w.pass()).ok, true);
  assert.equal(liveSpawn(w.rec(w.fB)), false);
  // replace path: A saves again, B's copy is to follow
  const bBytes = w.bytes(w.fB); const bIno = w.ino(w.fB);
  w.sim.save(w.fA, id(1), { title: 'v2' });
  w.clock.tick();
  const p2 = await w.pass({ testHook: newer });
  assert.equal(p2.ok, true, JSON.stringify(p2).slice(0, 300));
  assert.ok(p2.rectify.owed.some((o) => o.id === id(1) && o.why === 'projection-stamp' && o.folder === w.fB.key), JSON.stringify(p2.rectify.owed));
  assert.ok(w.bytes(w.fB).equals(bBytes) && w.ino(w.fB) === bIno, 'B\'s old copy stays');
  assert.deepEqual(stray(), []);
  w.clock.tick();
  assert.equal((await w.pass()).ok, true);
  assert.equal(w.rec(w.fB).title, 'v2', 'followed once it can be dated');
});

test('J20 the winner is the signed-in account\'s copy and the spawn is the other account\'s: the owner\'s new copy is added first, so it keeps its live spawn on its own inode and is never linked to the projection', async () => {
  const w = await world();
  const BID = 'cse_b_old';   // minted under B (named in the transcript before A signed in)
  const orig = [BID, 'session_keep'];
  // the only copy sits in A's folder (A is the account signed in, the app stopped): B owns the spawn and has no copy yet
  putRecord(w.fA.path, 1, liveRec(w, { createdAt: iso(w.T_A - 10 * DAY), remoteControlSpawn: { ccrSessionId: BID, startedAt: w.T_A - 10 * DAY }, bridgeSessionIds: orig }), w.clock.tick());
  transcript(w, 1);
  const aIno = w.ino(w.fA);
  const full = await w.full();
  assert.equal(full.ok, true, JSON.stringify(full).slice(0, 300));
  assert.deepEqual(full.rectify.projection.projected, [id(1)]);
  assert.equal(w.entry().owner, B);
  // B (the owner): a new file with the live spawn and every id, on its own inode
  const b = w.rec(w.fB);
  assert.equal(liveSpawn(b), true, 'the owner\'s new copy keeps its live spawn');
  assert.equal(b.remoteControlSpawn.detachedAt, undefined);
  assert.deepEqual(b.bridgeSessionIds, orig);
  assert.equal(nlinkOf(w.path(w.fB)), 1, 'the owner\'s copy is its own file');
  assert.notEqual(w.ino(w.fB), w.ino(w.fA), 'never linked to the projection');
  assert.equal(w.ino(w.fB), aIno, 'it is the original file, kept when the other name was replaced');
  // A (signed in): the projection, replaced after the add (a new inode)
  const a = w.rec(w.fA);
  assert.equal(liveSpawn(a), false);
  assert.equal(a.remoteControlSpawn.detachedAt, w.entry().at);
  assert.deepEqual(a.bridgeSessionIds, ['session_keep'], 'the spawn\'s own ids are left out of the projection');
  assert.equal(nlinkOf(w.path(w.fA)), 1);
  assert.notEqual(w.ino(w.fA), aIno, 'replaced by a new file');
  // the original inode now lives under the owner's name: replacing the old name loses no content, so it needs no backup
  assert.deepEqual(w.backups(), [], 'no backup of the winner\'s folder copy');
  // the next pass settles nothing more
  w.clock.tick();
  const again = await w.full();
  assert.equal(again.ok, true);
  assert.equal(again.rectify.counts.add, 0);
  assert.equal(again.rectify.counts.split, 0);
  assert.equal(liveSpawn(w.rec(w.fB)), true);
});

/* ------------------------------------------------------------------ J21 the re-review of the fix round */

test('J21 the owner\'s folder leaves a group whose spawn only its creation dated: the accounts left project it, nothing is held for good, no copy outside the owner carries a live spawn', async () => {
  const w = await world({ third: true });
  // no transcript: nothing dates the spawn id but the record's creation. A (signed in since T_A) owns it; B and C cannot date it, the
  // switch history ends on A, and the owner propagation of the first pass makes them foreign to it.
  putRecord(w.fA.path, 1, liveRec(w), w.clock.tick());
  w.sim.start(A, w.fA, w.r.userData);
  assert.equal((await w.pass()).ok, true);
  w.clock.tick();
  assert.equal((await w.pass()).ok, true);
  const e0 = w.entry();
  assert.equal(e0?.owner, A, 'A owns the spawn, by its creation');
  assert.equal(liveSpawn(w.rec(w.fB)), false);
  assert.equal(liveSpawn(w.rec(w.fC)), false);
  const aBytes = w.bytes(w.fA); const aIno = w.ino(w.fA);
  // the owner's folder leaves the group: A is unlinked from B and C, which stay linked to each other
  const st = w.state();
  answerPairs(st, [pairKey(A, B), pairKey(A, C)], 'no', 'cli', w.clock.t);
  saveState(w.ctx, st);
  w.sim.stopApp();
  // a change reaches B's projection (a sync from another machine): the projection's marker is kept
  w.sim.save(w.fB, id(1), { title: 'B changed' });
  w.clock.tick();
  const p = await w.full();
  assert.equal(p.ok, true, JSON.stringify(p).slice(0, 300));
  assert.deepEqual(p.rectify.projection.held, [], 'a projected group whose owner left is not held');
  assert.equal(p.rectify.owed.some((o) => o.id === id(1) && o.why === 'projection-held'), false, JSON.stringify(p.rectify.owed));
  assert.deepEqual(p.rectify.projection.projected, [id(1)]);
  // C follows B's change, as a projection; neither copy carries the live spawn
  for (const f of [w.fB, w.fC]) {
    const r = w.rec(f);
    assert.equal(liveSpawn(r), false, `the copy in ${f.key} has no live spawn`);
    assert.equal(r.remoteControlSpawn.detachedAt, e0.at);
    assert.equal(r.title, 'B changed');
    assert.equal(nlinkOf(w.path(f)), 1);
  }
  assert.notEqual(w.ino(w.fB), w.ino(w.fC));
  assert.equal(w.entry().owner, A, 'the ledger still names the owner');
  assert.ok(w.bytes(w.fA).equals(aBytes) && w.ino(w.fA) === aIno, 'A\'s copy, outside the group, is not touched');
  // stable now (the first quiet pass only stamps the backup prune)
  w.clock.tick();
  assert.equal((await w.full()).ok, true);
  w.clock.tick();
  const before = watched(w);
  assert.equal((await w.full()).ok, true);
  assert.deepEqual(watched(w), before, 'a stable pass writes nothing');
  // and the projection ends when the app detaches the spawn itself: the ledger entry goes and plain linking takes over
  w.sim.save(w.fB, id(1), { remoteControlSpawn: { ...w.rec(w.fB).remoteControlSpawn, detachedAt: e0.at + 12345 } });
  w.clock.tick();
  const q = await w.full();
  assert.equal(q.ok, true, JSON.stringify(q).slice(0, 300));
  assert.equal(w.entry(), undefined, 'the ledger entry is dropped once the spawn is no longer live');
  assert.equal(w.ino(w.fB), w.ino(w.fC), 'B and C share one inode again');
});
