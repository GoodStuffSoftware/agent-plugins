/**
 * 0.9.0 - an inode number alone never makes a copy ours. A file system may give a parked session's new file the inode number of a copy a pass
 * of ours recorded; `nameIsHeld` (appstate.mjs) counts a copy as ours only when the mtime and size recorded with the inode match too, and
 * falls toward "held" (not touched) on any mismatch. Four layers: the rule on plain objects, the own-links file, the writers that change a
 * recorded inode in place (the 0.5.9 spawn edit, the rc restore marker), and the passes. Synthetic stores in temp folders only.
 */
import './sandbox-env.mjs';   // must stay the first import: a run without --import must still never touch ~/.claude/session-sync (guard: sandbox.test.mjs)
import { test, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, statSync, readFileSync, existsSync, utimesSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { makeRoot, makeClock, addFolder, putRecord, recordId, recordName, uuid, inoOf, readRecord } from './fixtures/store.mjs';
import { cleanupWorlds } from './fixtures/cliworld.mjs';
import { createSim } from './fixtures/appsim.mjs';
import { nameIsHeld, identityHolds, G_SWITCH_MS } from '../lib/accounts/appstate.mjs';
import {
  emptyState, saveState, loadState, loadOwnLinks, saveOwnLinks, ownLinks, identityOf, resetMutations, refreshRecordedIdentity, takeIdentity,
} from '../lib/accounts/state.mjs';
import { answerPairs, pairKey } from '../lib/accounts/folders.mjs';
import { fullPass, livePass } from '../lib/accounts/pass.mjs';
import { spawnFixCore } from '../lib/accounts/rcspawn.mjs';
import { defaultProjects } from '../lib/accounts/rcrestore.mjs';
import { heldConversations } from '../lib/accounts/report.mjs';
import { rcQuitStep } from '../lib/accounts/rcrestore.mjs';
import { switchHistoryFile } from '../lib/accounts/rclinks.mjs';

after(cleanupWorlds);
afterEach(() => { delete process.env.SESSION_SYNC_TEST_APP_STATE; resetMutations(); });

/* ------------------------------------------------------------------ the rule on plain objects (nameIsHeld is pure) */

const PARKED = uuid('b', 1);                      // the account whose folder was unloaded: its parked session still writes there
const FOLDER = `${PARKED}/${uuid('2', 2)}`;
const ID = recordId(1);
const INO = '2049:77';                            // the inode a pass recorded
const MS = 1_800_000_900_000;                     // a write well after the unload
const NS = BigInt(MS) * 1_000_000n;
const IDENT = { m: String(NS), s: 812 };          // the mtime (ns) and size recorded with it
const stateOf = (rec) => ({ signed: { unloadedAt: { [PARKED]: 1 } }, held: {}, records: { [ID]: rec } });
/** One name in the unloaded folder as the engine's inventory reads it: alone, written after the unload. */
const entry = (over = {}) => ({ id: ID, folder: FOLDER, inoKey: INO, nlink: 1, mtimeMs: MS, mtimeNs: NS, size: IDENT.s, ...over });
/** An own-links.json entry: the link of ours that put this inode in this folder, with what it was then. */
const ownEntry = (over = {}) => ({ ino: INO, f: FOLDER, w: null, at: 1, ...IDENT, ...over });

test('I1 a reused inode (the recorded dev:ino) with another mtime or size is a parked session\'s copy: held', () => {
  const st = stateOf({ ino: INO, inoIdent: IDENT });
  assert.equal(nameIsHeld(st, entry({ mtimeNs: NS + 5_000_000_000n, mtimeMs: MS + 5000 })), true, 'a later mtime');
  assert.equal(nameIsHeld(st, entry({ mtimeNs: NS + 1n })), true, 'one nanosecond later');
  assert.equal(nameIsHeld(st, entry({ mtimeNs: NS - 1n })), true, 'one nanosecond earlier');
  assert.equal(nameIsHeld(st, entry({ size: IDENT.s + 1 })), true, 'a different size');
  assert.equal(nameIsHeld(st, entry({ size: 0 })), true, 'emptied');
  assert.equal(nameIsHeld(st, entry({ mtimeNs: undefined })), true, 'a name that cannot say its mtime is not taken for ours');
  assert.equal(nameIsHeld(st, entry({ size: undefined })), true, 'nor one that cannot say its size');
});

test('I2 the same inode with the recorded mtime and size is our copy, not held; another inode of the record never was', () => {
  const st = stateOf({ ino: INO, inoIdent: IDENT });
  assert.equal(nameIsHeld(st, entry()), false);
  assert.equal(nameIsHeld(st, entry({ mtimeNs: BigInt(IDENT.m) })), false, 'the ns from a bigint stat');
  assert.equal(nameIsHeld(st, entry({ mtimeNs: IDENT.m })), false, 'or as the decimal string state.json holds');
  assert.equal(nameIsHeld(st, entry({ inoKey: '2049:78' })), true, 'a copy with another inode is a parked session\'s, whatever its identity');
});

test('I3 a record with nothing recorded beside the inode (state an older version wrote) keeps the inode-only test', () => {
  for (const rec of [{ ino: INO }, { ino: INO, inoIdent: null }, { ino: INO, inoIdent: {} }]) {
    const st = stateOf(rec);
    const why = JSON.stringify(rec);
    assert.equal(nameIsHeld(st, entry()), false, why);
    assert.equal(nameIsHeld(st, entry({ mtimeNs: NS + 1n, size: 1 })), false, `${why}: any identity, the inode decides`);
    assert.equal(nameIsHeld(st, entry({ mtimeNs: undefined, size: undefined })), false, `${why}: an inventory name without them too`);
    assert.equal(nameIsHeld(st, entry({ inoKey: '2049:78' })), true, `${why}: another inode is still a parked session's`);
  }
  // present but malformed: not taken for ours (the safe side: held), unlike nothing recorded at all
  for (const bad of ['x', 5, true, ['m']]) assert.equal(nameIsHeld(stateOf({ ino: INO, inoIdent: bad }), entry()), true, `malformed inoIdent ${JSON.stringify(bad)}`);
  // identity recorded in part compares what it has
  const half = stateOf({ ino: INO, inoIdent: { m: IDENT.m } });
  assert.equal(nameIsHeld(half, entry({ size: 1 })), false, 'only the mtime was recorded: it matches');
  assert.equal(nameIsHeld(half, entry({ mtimeNs: NS + 1n })), true, 'and only the mtime differs');
});

test('I4 identityHolds: nothing recorded matches anything; whatever is recorded must match, and a missing value or a malformed record is a mismatch', () => {
  assert.equal(identityHolds(null, {}), true);
  assert.equal(identityHolds(undefined, { mtimeNs: 1n, size: 1 }), true);
  assert.equal(identityHolds({}, {}), true);
  assert.equal(identityHolds(IDENT, { mtimeNs: NS, size: IDENT.s }), true);
  assert.equal(identityHolds(IDENT, { mtimeNs: IDENT.m, size: String(IDENT.s) }), true, 'string forms compare equal');
  assert.equal(identityHolds(IDENT, { mtimeNs: NS }), false, 'no size given');
  assert.equal(identityHolds(IDENT, { size: IDENT.s }), false, 'no mtime given');
  assert.equal(identityHolds(IDENT, { mtimeNs: NS + 1n, size: IDENT.s }), false);
  assert.equal(identityHolds(IDENT, { mtimeNs: NS, size: IDENT.s + 1 }), false);
  for (const bad of ['x', '', 5, 0, true, false, ['m']]) assert.equal(identityHolds(bad, { mtimeNs: NS, size: IDENT.s }), false, `a malformed record (${JSON.stringify(bad)}) is not a match`);
});

/* ------------------------------------------------------------------ own-links.json entries (the links a pass made) */

test('I5 own-links entries with identity: a reused inode with other identity is not counted as our link', () => {
  const st = stateOf({ ino: '2049:1', inoIdent: IDENT });   // the record names another inode: only our link entry can make the copy ours
  assert.equal(nameIsHeld(st, entry(), 0, [ownEntry()]), false, 'inode, mtime and size match: our link');
  assert.equal(nameIsHeld(st, entry({ mtimeNs: NS + 1n }), 0, [ownEntry()]), true, 'same inode, another mtime');
  assert.equal(nameIsHeld(st, entry({ size: 1 }), 0, [ownEntry()]), true, 'same inode, another size');
  assert.equal(nameIsHeld(st, entry(), 0, [ownEntry({ ino: '2049:99' })]), true, 'a link of ours to another inode');
  assert.equal(nameIsHeld(st, entry(), 0, [ownEntry({ m: '1' }), ownEntry()]), false, 'any matching entry is enough');
  assert.equal(nameIsHeld(st, entry(), 0, [ownEntry({ m: '1' }), ownEntry({ s: 1 })]), true, 'none matches');
  // an entry an older version wrote has no mtime or size: the inode alone decides, as it did
  assert.equal(nameIsHeld(st, entry({ mtimeNs: NS + 1n, size: 1 }), 0, [{ ino: INO, f: FOLDER, w: null, at: 1 }]), false);
  // a bare inode key (no identity at all) is not ours: no caller hands one in, and the inode alone never makes a copy ours
  assert.equal(nameIsHeld(st, entry({ mtimeNs: NS + 1n }), 0, new Set([INO])), true);
});

test('I6 own-links.json keeps the identity of each link through a save and a load; ownLinks narrows it to one folder', () => {
  const r = makeRoot('inoreuse-own');
  r.ctx.setNow(1_800_000_000_000);
  saveOwnLinks(r.ctx, { links: { [ID]: [ownEntry({ at: r.ctx.now() }), ownEntry({ at: r.ctx.now(), f: 'other/org', ino: '2049:5', m: '9', s: 3 })] } });
  const own = loadOwnLinks(r.ctx);
  assert.deepEqual(identityOf({ mtimeNs: NS, size: IDENT.s }), IDENT, 'identityOf: the ns as a decimal string, the size as a number');
  const here = ownLinks(own, ID, FOLDER);
  assert.equal(here.length, 1);
  assert.deepEqual({ m: here[0].m, s: here[0].s }, IDENT);
  assert.equal(ownLinks(own, ID).length, 2, 'without a folder: every link of the id');
  // the same lists the engine hands to nameIsHeld
  const st = stateOf({ ino: '2049:1', inoIdent: IDENT });
  assert.equal(nameIsHeld(st, entry(), 0, ownLinks(own, ID, FOLDER)), false);
  assert.equal(nameIsHeld(st, entry({ size: 1 }), 0, ownLinks(own, ID, FOLDER)), true);
});

/* ------------------------------------------------------------------ the writers that change a recorded inode in place */

const ME = '00000000-0000-4000-8000-0000000000a1';
const OLD = '00000000-0000-4000-8000-0000000000a2';
const ORG = uuid('f', 1); const ORG2 = uuid('f', 2);
const SWITCH = Date.parse('2026-11-16T18:21:47Z');
const NOW = Date.parse('2026-11-18T15:00:00Z');
const DAY = 86400_000;
const iso = (ms) => new Date(ms).toISOString();
const keyOf = (n) => `C:\\synthetic\\project-${n}`.replace(/[^a-zA-Z0-9]/g, '-');

/** Signed in as ME (switched from OLD at SWITCH); a folder for each account, a transcripts dir, no lock marker (the app is stopped). */
function world() {
  const r = makeRoot('inoreuse-w');
  writeFileSync(join(r.userData, 'config.json'), JSON.stringify({ lastKnownAccountUuid: ME }));
  const projects = join(r.root, 'projects');
  mkdirSync(projects, { recursive: true });
  r.ctx.platform = 'win32';
  r.ctx.rcLog = null;
  r.ctx.setNow(NOW);
  mkdirSync(r.acc, { recursive: true });
  writeFileSync(switchHistoryFile(r.ctx), JSON.stringify([{ at: iso(SWITCH - 30 * DAY), acct: OLD }, { at: iso(SWITCH), acct: ME }]));
  return { ...r, projects, fMe: addFolder(r.store, ME, ORG), fOld: addFolder(r.store, OLD, ORG2) };
}

/** The transcript of session n: `cse_old` first named before the switch, `cse_new` after it (what dates a foreign bridge id). */
function transcript(w, n) {
  const dir = join(w.projects, keyOf(n));
  mkdirSync(dir, { recursive: true });
  const ts = (ms) => ({ timestamp: iso(ms) });
  const bridge = (id) => JSON.stringify({ type: 'bridge-session', sessionId: uuid('d', n), bridgeSessionId: id, lastSequenceNum: 3 });
  const lines = [
    JSON.stringify({ type: 'user', ...ts(SWITCH - 5 * DAY), message: 'hello' }), bridge('cse_old'),
    JSON.stringify({ type: 'assistant', ...ts(SWITCH - 5 * DAY + 1000), message: 'hi' }),
    JSON.stringify({ type: 'user', ...ts(SWITCH + 3600_000), message: 'again' }), bridge('cse_new'),
    JSON.stringify({ type: 'assistant', ...ts(SWITCH + 3600_000 + 1000), message: 'yes' }),
  ];
  writeFileSync(join(dir, `${uuid('d', n)}.jsonl`), lines.join('\n') + '\n');
}

const bigStat = (file) => statSync(file, { bigint: true });
const keyOfFile = (file) => { const s = bigStat(file); return `${s.dev}:${s.ino}`; };
/** The name as the engine's inventory would read it now. */
const seen = (file, folder, over = {}) => {
  const s = bigStat(file);
  return { id: ID, folder: folder.key, inoKey: `${s.dev}:${s.ino}`, nlink: Number(s.nlink), mtimeMs: Number(s.mtimeNs / 1000000n), mtimeNs: s.mtimeNs, size: Number(s.size), ...over };
};
/** What a pass left for this copy: the record's inode and identity in state.json, and our link to it in own-links.json. */
function seed(w, file, folder) {
  const key = keyOfFile(file);
  const ident = identityOf(bigStat(file));
  const state = emptyState(w.store);
  state.records[ID] = { home: folder.key, folders: [folder.key], ino: key, inoIdent: ident, mtimeMs: 1, keys: {}, win: { f: folder.key, ino: key, ...ident } };
  saveState(w.ctx, state);
  saveOwnLinks(w.ctx, { links: { [ID]: [{ ino: key, f: folder.key, w: null, at: NOW, ...ident }] } });
  return { key, ident };
}
/** After an unload that was seen: a lone name written later is a parked session's unless it is ours. */
const unloaded = (state, acct) => { state.signed = { unloadedAt: { [acct]: 1 } }; return state; };

const opts = (w, o = {}) => ({ projects: w.projects, rcLog: null, now: NOW, stopped: () => true, log: () => {}, ...o });

test('I7 the 0.5.9 in-place spawn edit: our own copy still matches what the pass recorded, and the copy it replaced does not', () => {
  const w = world();
  const p = putRecord(w.fMe.path, 1, { createdAt: iso(SWITCH - 6 * DAY), bridgeSessionIds: ['cse_old', 'cse_new', 'session_keep'] });
  transcript(w, 1);
  const { key, ident: before } = seed(w, p, w.fMe);
  const r = spawnFixCore(w.ctx, opts(w, { apply: true }));
  assert.equal(r.fixed.length, 1, JSON.stringify(r));
  assert.deepEqual(readRecord(p).bridgeSessionIds, ['cse_new', 'session_keep']);
  assert.equal(keyOfFile(p), key, 'in place: the same inode');
  const after = identityOf(bigStat(p));
  assert.notDeepEqual(after, before, 'the edit changed the mtime and the size');
  const state = unloaded(loadState(w.ctx), ME);
  assert.deepEqual(state.records[ID].inoIdent, after, 'the record\'s identity follows the edit');
  assert.deepEqual({ m: state.records[ID].win.m, s: state.records[ID].win.s }, after, 'and the last winner\'s');
  assert.equal(nameIsHeld(state, seen(p, w.fMe)), false, 'our own copy is not a parked session\'s');
  // the link entry follows too: it alone makes the copy ours when the record names another inode
  const own = loadOwnLinks(w.ctx);
  assert.deepEqual({ m: own.links[ID][0].m, s: own.links[ID][0].s }, after, 'own-links.json follows the edit');
  const other = unloaded(emptyState(w.store), ME);
  other.records[ID] = { ino: '1:1', inoIdent: before };
  assert.equal(nameIsHeld(other, seen(p, w.fMe), 0, ownLinks(own, ID, w.fMe.key)), false, 'our link after the edit is still ours');
  // what the pass recorded before the edit no longer describes the file: read as it was, the copy would be a parked session's
  const stale = unloaded(emptyState(w.store), ME);
  stale.records[ID] = { ino: key, inoIdent: before };
  assert.equal(nameIsHeld(stale, seen(p, w.fMe)), true);
});

test('I8 the rc restore marker (writeRecordInPlace): our own copy still matches what the pass recorded', async () => {
  const w = world();
  const p = putRecord(w.fMe.path, 2, { lastActivityAt: iso(NOW - 3600_000), remoteControlUserEnabled: true, remoteControlAutoEligible: false });
  const id2 = recordId(2);
  const key = keyOfFile(p);
  const before = identityOf(bigStat(p));
  const state0 = emptyState(w.store);
  state0.records[id2] = { home: w.fMe.key, folders: [w.fMe.key], ino: key, inoIdent: before, mtimeMs: 1, keys: {}, win: { f: w.fMe.key, ino: key, ...before } };
  saveState(w.ctx, state0);
  saveOwnLinks(w.ctx, { links: { [id2]: [{ ino: key, f: w.fMe.key, w: null, at: NOW, ...before }] } });
  const q = await rcQuitStep(w.ctx, opts(w));
  assert.equal(q.ran, true, JSON.stringify(q).slice(0, 300));
  assert.ok(readRecord(p).remoteControlLiveAtUpdateQuit, 'the marker is on the record');
  assert.equal(keyOfFile(p), key, 'in place: the same inode');
  const after = identityOf(bigStat(p));
  assert.notDeepEqual(after, before, 'the write changed the mtime and the size');
  const state = unloaded(loadState(w.ctx), ME);
  assert.deepEqual(state.records[id2].inoIdent, after, 'the record\'s identity follows the write');
  assert.equal(nameIsHeld(state, seen(p, w.fMe, { id: id2 })), false, 'our own copy is not a parked session\'s');
  const own = loadOwnLinks(w.ctx);
  assert.deepEqual({ m: own.links[id2][0].m, s: own.links[id2][0].s }, after, 'own-links.json follows the write');
  const other = unloaded(emptyState(w.store), ME);
  other.records[id2] = { ino: '1:1', inoIdent: before };
  assert.equal(nameIsHeld(other, seen(p, w.fMe, { id: id2 }), 0, ownLinks(own, id2, w.fMe.key)), false, 'our link after the write is still ours');
  const stale = unloaded(emptyState(w.store), ME);
  stale.records[id2] = { ino: key, inoIdent: before };
  assert.equal(nameIsHeld(stale, seen(p, w.fMe, { id: id2 })), true, 'read as it was before the write, it would be a parked session\'s');
});

/* ------------------------------------------------------------------ the passes */

const A = uuid('a', 1); const B = uuid('b', 1);
const OA = uuid('1', 1); const OB = uuid('2', 2);
const id = (n) => recordName(n).slice(0, -5);
const SW = G_SWITCH_MS + 1000;

/** A linked pair: A holds records 1-3, B holds 4-5 (all mirrored after the link). The app is stopped. */
async function pairWorld() {
  const r = makeRoot('inoreuse-p');
  const clock = makeClock();
  const sim = createSim({ clock, appFile: join(r.root, 'app.json') });
  const fA = addFolder(r.store, A, OA); const fB = addFolder(r.store, B, OB);
  for (let i = 1; i <= 3; i++) putRecord(fA.path, i, { title: `A ${i}` }, clock.tick());
  for (let i = 4; i <= 5; i++) putRecord(fB.path, i, { title: `B ${i}` }, clock.tick());
  sim.setApp({ running: false });
  const st = emptyState(r.store); answerPairs(st, [pairKey(A, B)], 'yes', 'cli', clock.t); saveState(r.ctx, st);
  r.ctx.now = () => clock.t;
  const lk = await fullPass(r.ctx, { reasons: ['link'] });
  assert.equal(lk.ok, true);
  return { r, ctx: r.ctx, clock, sim, fA, fB, ino: (f, n) => inoOf(join(f.path, recordName(n))), state: () => loadState(r.ctx), pass: (o = {}) => livePass(r.ctx, o) };
}

/** W7's course up to the parked write: the app on A, a switch to B with session 2 still running in A, A free, then the parked session saves. */
async function parkedWrite(w) {
  w.sim.start(A, w.fA, w.r.userData);
  await w.pass();
  w.sim.signIn(B, w.fB, { userData: w.r.userData, multi: true, running: [id(2)] });
  await w.pass();                                         // the switch is seen: A cools
  w.clock.tick(SW);
  w.sim.tickParked({ title: 'parked session in the old account' });
}

test('I9 a pass: a parked session\'s file that reuses the inode number of the copy a pass recorded stays held, never re-linked', async () => {
  const w = await pairWorld();
  await parkedWrite(w);
  const parked = join(w.fA.path, recordName(2));
  assert.equal(statSync(parked).nlink, 1);
  // the file system gave the parked session's new file the inode number of the copy the last pass recorded (mtime and size still those of that copy)
  const st = w.state();
  assert.ok(st.records[id(2)].inoIdent, 'the pass recorded an identity with the inode');
  assert.notEqual(st.records[id(2)].ino, w.ino(w.fA, 2));
  st.records[id(2)].ino = w.ino(w.fA, 2);
  saveState(w.ctx, st);
  const lp = await w.pass();
  assert.equal(lp.ok, true);
  assert.equal(statSync(parked).nlink, 1, 'the parked copy is not re-linked');
  assert.equal(readRecord(parked).title, 'parked session in the old account', 'and not replaced');
  assert.equal(w.state().held[id(2)]?.[w.fA.key], w.ino(w.fA, 2), 'it is recorded as held');
  assert.equal(readRecord(join(w.fB.path, recordName(2))).title, 'A 2', 'B (loaded) keeps what it loaded');
});

test('I10 a pass: the same inode with the identity a pass recorded for it is our copy, not held', async () => {
  const w = await pairWorld();
  await parkedWrite(w);
  const parked = join(w.fA.path, recordName(2));
  const st = w.state();
  st.records[id(2)].ino = w.ino(w.fA, 2);
  st.records[id(2)].inoIdent = identityOf(bigStat(parked));   // what a pass records for a copy it made
  saveState(w.ctx, st);
  const lp = await w.pass();
  assert.equal(lp.ok, true);
  assert.equal(w.state().held[id(2)]?.[w.fA.key], undefined, 'a copy matching its record is ours');
});

test('I11 a full pass: the spawn fix edit lands in the pass own state, so the state it saves keeps the new identity', async () => {
  const w = world();
  const st0 = emptyState(w.store); answerPairs(st0, [pairKey(ME, OLD)], 'yes', 'cli', NOW); saveState(w.ctx, st0);
  const p = putRecord(w.fMe.path, 1, { createdAt: iso(SWITCH - 6 * DAY), bridgeSessionIds: ['cse_old', 'cse_new', 'session_keep'] });
  transcript({ projects: defaultProjects() }, 1);   // the full pass reads the default projects dir (the sandboxed home here)
  const before = identityOf(bigStat(p));
  const sim = createSim({ clock: makeClock(NOW), appFile: join(w.root, 'app.json') });
  sim.setApp({ running: false, signedIn: ME, startedAtMs: 0 });
  let r;
  try { r = await fullPass(w.ctx, { reasons: ['link'] }); } finally { sim.cleanup(); }
  assert.equal(r.ok, true, JSON.stringify(r).slice(0, 400));
  assert.equal(r.spawn?.fixed?.length, 1, JSON.stringify(r.spawn));
  assert.deepEqual(readRecord(p).bridgeSessionIds, ['cse_new', 'session_keep']);
  const after = identityOf(bigStat(p));
  assert.notDeepEqual(after, before, 'the edit changed the mtime and the size');
  const rec = loadState(w.ctx).records[ID];
  assert.equal(rec.ino, keyOfFile(p), 'the record names the edited inode');
  assert.deepEqual(rec.inoIdent, after, 'and the identity saved with it is the one the file has now, not the one before the edit');
});

const backupsOf = (w) => {
  const f = join(w.r.acc, 'rectify-backups', 'index.jsonl');
  return existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
};

/**
 * The app on A saves session 1 (a new inode); B still holds the inode the last pass linked. With `tamper`, B's copy keeps that inode number but is
 * written in place afterwards (another mtime and size: a reused number would look like this). `keep` leaves only one way for B's copy to read as an
 * ancestor of A's save ('win': the last winner's inode, 'link': our own-links entry), so each identity check is the only thing deciding.
 */
async function ancestorWorld(keep, tamper, more = {}) {   // more.newer: the tampered copy also holds newer work; more.record: the identity it has now is recorded for the snapshot
  const w = await pairWorld();
  w.sim.start(A, w.fA, w.r.userData);
  await w.pass();
  w.sim.save(w.fA, id(1), { title: 'A1 saved by the app' });
  w.clock.tick(2500);
  const bFile = join(w.fB.path, recordName(1));
  const inoB = w.ino(w.fB, 1);
  const st = w.state();
  if (keep !== 'snap') delete st.loadedSnapshot[w.fA.key];                              // the snapshot would also name it: not what is under test
  else assert.equal(st.loadedSnapshot[w.fA.key][id(1).toLowerCase()], inoB, 'the snapshot names the inode B holds');
  if (keep !== 'link') saveOwnLinks(w.ctx, { links: {} });
  if (keep !== 'win') delete st.records[id(1)].win;
  if (keep === 'win') assert.equal(st.records[id(1)].win.ino, inoB, 'the last winner inode is the one B holds');
  saveState(w.ctx, st);
  if (tamper) {
    const rec = readRecord(bFile);
    const later = more.newer ? { lastActivityAt: new Date(Date.parse(rec.lastActivityAt) + 60_000).toISOString(), completedTurns: (rec.completedTurns ?? 0) + 3 } : {};
    writeFileSync(bFile, JSON.stringify({ ...rec, ...later, padding: 'x'.repeat(40) }));   // in place: the same inode, a new size
    const at = new Date(w.clock.t - 5000);
    utimesSync(bFile, at, at);
    if (more.record) { const s2 = w.state(); s2.loadedSnapshotIdent[w.fA.key][id(1).toLowerCase()] = identityOf(bigStat(bFile)); saveState(w.ctx, s2); }
  }
  assert.equal(w.ino(w.fB, 1), inoB, 'B keeps the inode number');
  return w;
}

for (const keep of ['win', 'link', 'snap']) {
  const what = { win: 'last winner', link: 'own link', snap: 'loaded snapshot' }[keep];
  test(`I12 a pass: a loser with the inode of the ${what} but another mtime and size is no ancestor: it is backed up`, async () => {
    const w = await ancestorWorld(keep, true);
    const lp = await w.pass();
    assert.equal(lp.ok, true);
    assert.equal(readRecord(join(w.fB.path, recordName(1))).title, 'A1 saved by the app', 'the newer save still wins');
    assert.equal(backupsOf(w).filter((b) => b.name === recordName(1) && b.folder === w.fB.key).length, 1, 'the replaced copy is backed up');
  });
  test(`I12 control: the same loser with the identity recorded for the ${what} is an ancestor: no backup`, async () => {
    const w = await ancestorWorld(keep, false);
    const lp = await w.pass();
    assert.equal(lp.ok, true);
    assert.equal(readRecord(join(w.fB.path, recordName(1))).title, 'A1 saved by the app');
    assert.equal(backupsOf(w).length, 0, 'an ancestor of the app save needs no backup');
  });
}

test('I13 accounts status and ready: our own copy (the inode, mtime and size a pass recorded) is not listed as held; a reused inode number is', () => {
  const w = world();
  const p = putRecord(w.fOld.path, 1, { title: 'ours' });
  seed(w, p, w.fOld);
  const group = [{ key: w.fMe.key, acct: ME, path: w.fMe.path }, { key: w.fOld.key, acct: OLD, path: w.fOld.path }];
  const app = { running: true, signedIn: ME, startedAtMs: 0 };
  const state = unloaded(loadState(w.ctx), OLD);
  assert.deepEqual(heldConversations(group, state, app, loadOwnLinks(w.ctx)), [], 'our own copy is not mid-turn');
  assert.deepEqual(heldConversations(group, state, app), [], 'nor by the record alone');
  // the file system gives a parked session's new file the recorded inode number: another mtime and size, so it is held
  const at = new Date(Date.now() + 5000);
  writeFileSync(p, JSON.stringify({ ...readRecord(p), title: 'parked session', padding: 'x'.repeat(50) }));
  utimesSync(p, at, at);
  assert.equal(heldConversations(group, state, app, loadOwnLinks(w.ctx)).length, 1, 'a reused inode number is a parked session copy');
});

const conflictsOf = (lp) => (lp.rectify?.conflicts ?? []).length;

test('I14a the displaced filter (noteConflict): a loser that keeps the snapshot inode number with another mtime and size and holds newer work is a conflict', async () => {
  const w = await ancestorWorld('snap', true, { newer: true });
  const lp = await w.pass();
  assert.equal(lp.ok, true);
  assert.equal(conflictsOf(lp), 1, 'one conflict is recorded');
  assert.equal(Object.keys(w.state().conflicts ?? {}).length, 1);
});
test('I14a control: the same loser with the identity recorded for the snapshot is the copy the app loaded: no conflict', async () => {
  const w = await ancestorWorld('snap', true, { newer: true, record: true });
  const lp = await w.pass();
  assert.equal(lp.ok, true);
  assert.equal(conflictsOf(lp), 0);
  assert.equal(Object.keys(w.state().conflicts ?? {}).length, 0);
});

/** A and B hold one inode of session 1 (the snapshot's). B then gets a newer copy (a new inode); the app then writes A's copy in place (same inode number, new mtime and size). */
async function reusedWinnerWorld(record) {
  const w = await pairWorld();
  w.sim.start(A, w.fA, w.r.userData);
  await w.pass();
  const sid = id(1).toLowerCase();
  const aFile = join(w.fA.path, recordName(1));
  const bFile = join(w.fB.path, recordName(1));
  const inoA = w.ino(w.fA, 1);
  const st = w.state();
  assert.equal(st.loadedSnapshot[w.fA.key][sid], inoA, 'the snapshot names the inode A holds');
  assert.ok(st.loadedBase?.[w.fA.key]?.[sid], 'the base was taken from the snapshot copy');
  const rec = readRecord(aFile);
  const bNew = `${bFile}.new`;
  writeFileSync(bNew, JSON.stringify({ ...rec, title: 'B newer', lastActivityAt: new Date(Date.parse(rec.lastActivityAt) + 60_000).toISOString(), completedTurns: (rec.completedTurns ?? 0) + 3 }));
  renameSync(bNew, bFile);   // a new inode in B: B no longer shares A's
  const bAt = new Date(w.clock.t + 1000); utimesSync(bFile, bAt, bAt);
  writeFileSync(aFile, JSON.stringify({ ...rec, padding: 'x'.repeat(40) }));   // in place: the snapshot inode number, a new size
  const aAt = new Date(w.clock.t + 3000); utimesSync(aFile, aAt, aAt);
  assert.equal(w.ino(w.fA, 1), inoA, 'A keeps the inode number');
  if (record) { st.loadedSnapshotIdent[w.fA.key][sid] = identityOf(bigStat(aFile)); saveState(w.ctx, st); }
  w.clock.tick(5000);
  return { w, sid };
}
test('I14b the mine check (noteConflict): a winner in the loaded folder that keeps the snapshot inode number with another mtime and size is the app\'s continuation: one conflict', async () => {
  const { w } = await reusedWinnerWorld(false);
  const lp = await w.pass();
  assert.equal(lp.ok, true);
  assert.equal(conflictsOf(lp), 1, 'one conflict is recorded');
});
test('I14b control: the same winner with the identity recorded for the snapshot is still the snapshot copy: no conflict', async () => {
  const { w } = await reusedWinnerWorld(true);
  const lp = await w.pass();
  assert.equal(lp.ok, true);
  assert.equal(conflictsOf(lp), 0);
});

test('I14c loadedBase: a copy that keeps the snapshot inode number with another mtime and size is not the copy the app loaded, so no base is read from it', async () => {
  const w = await pairWorld();
  w.sim.start(A, w.fA, w.r.userData);
  const sid = id(1).toLowerCase();
  const aFile = join(w.fA.path, recordName(1));
  await w.pass();                                                  // the snapshot is taken (and the base with it)
  const s1 = w.state();
  delete s1.loadedBase; saveState(w.ctx, s1);                      // retake the base on the next pass
  const rec = readRecord(aFile);
  writeFileSync(aFile, JSON.stringify({ ...rec, padding: 'x'.repeat(40) }));
  const at = new Date(w.clock.t + 2000); utimesSync(aFile, at, at);
  w.clock.tick(5000);
  await w.pass();
  assert.equal(w.state().loadedBase?.[w.fA.key]?.[sid], undefined, 'no base from a reused number');
});
test('I14c control: the copy with the identity the snapshot recorded gives the base', async () => {
  const w = await pairWorld();
  w.sim.start(A, w.fA, w.r.userData);
  const sid = id(1).toLowerCase();
  await w.pass();
  const s1 = w.state();
  assert.ok(s1.loadedBase?.[w.fA.key]?.[sid], 'the first pass took the base');
  delete s1.loadedBase; saveState(w.ctx, s1);
  w.clock.tick(5000);
  await w.pass();
  assert.ok(w.state().loadedBase?.[w.fA.key]?.[sid], 'and so does a retake');
});

/** A file in a temp store, written once, plus a state that records it as the loaded folder's snapshot copy. */
function snapFile() {
  const r = makeRoot('inoreuse-r');
  const f = join(r.root, 'x.json');
  writeFileSync(f, JSON.stringify({ a: 1 }));
  const t0 = takeIdentity(f);
  const state = { records: {}, loadedSnapshot: { F1: { sid: t0.key } }, loadedSnapshotIdent: { F1: { sid: { ...t0.ident } } } };
  return { r, f, t0, state };
}
const rewrite = (f) => { writeFileSync(f, JSON.stringify({ a: 1, padding: 'y'.repeat(30) })); const at = new Date(Date.now() + 7000); utimesSync(f, at, at); };

test('I15 a file our own write changed in place still reads as the snapshot copy: the snapshot identity follows it', () => {
  const { r, f, t0, state } = snapFile();
  rewrite(f);
  const now = takeIdentity(f);
  assert.notDeepEqual(now.ident, t0.ident, 'the write changed the identity');
  assert.equal(refreshRecordedIdentity(r.ctx, f, { state }), 1);
  assert.deepEqual(state.loadedSnapshotIdent.F1.sid, now.ident);
});
test('I15 control: a snapshot entry of another inode is left alone', () => {
  const { r, f, state } = snapFile();
  const before = { ...state.loadedSnapshotIdent.F1.sid };
  state.loadedSnapshot.F1.sid = '1:999999';
  rewrite(f);
  assert.equal(refreshRecordedIdentity(r.ctx, f, { state }), 0);
  assert.deepEqual(state.loadedSnapshotIdent.F1.sid, before);
});

test('I16 the batched refresh uses the identity taken right after each write, not the one the file has when the batch is saved', () => {
  const { r, f, state } = snapFile();
  rewrite(f);
  const taken = takeIdentity(f);                                  // right after our write
  const at = new Date(Date.now() + 9000); utimesSync(f, at, at);  // the app saves the name later in the loop
  assert.notDeepEqual(takeIdentity(f).ident, taken.ident);
  refreshRecordedIdentity(r.ctx, [taken], { state });
  assert.deepEqual(state.loadedSnapshotIdent.F1.sid, taken.ident, 'the identity recorded is ours, so the newer app file reads as not ours');
});
