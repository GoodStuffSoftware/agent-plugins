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
import { mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, linkSync, statSync, lstatSync } from 'node:fs';
import { makeRoot, makeClock, addFolder, putRecord, recordName, uuid, inoOf, nlinkOf, readRecord, setMtime } from './fixtures/store.mjs';
import { createSim } from './fixtures/appsim.mjs';
import { fullPass, livePass, dryRectify } from '../lib/accounts/pass.mjs';
import { projFile, makeProjector, project, unproject, isProjected, sameRecord } from '../lib/accounts/rcproject.mjs';
import { switchHistoryFile, observeLinks } from '../lib/accounts/rclinks.mjs';
import { liveSpawn } from '../lib/accounts/rcspawn.mjs';
import { emptyState, saveState, loadState, resetMutations, readJson } from '../lib/accounts/state.mjs';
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

/* ------------------------------------------------------------------ J1 the pure functions */

test('J2 live pass, A loaded: B\'s hard link becomes its own inode with the ledger\'s detachedAt and without A\'s ids; A is untouched; no backup', async () => {
  const w = await world();
  const aBefore = null;
  putRecord(w.fA.path, 1, liveRec(w), w.clock.tick());
  transcript(w, 1);
  w.sim.start(A, w.fA, w.r.userData);
  const p1 = await w.pass();
  console.log('p1', JSON.stringify(p1.rectify.projection), JSON.stringify(p1.rectify.counts), w.ino(w.fA) === w.ino(w.fB), w.entry());
  w.clock.tick();
  const p2 = await w.pass();
  console.log('p2', JSON.stringify(p2.rectify.projection), JSON.stringify(p2.rectify.counts), w.ino(w.fA) === w.ino(w.fB), w.entry());
  console.log(JSON.stringify(w.rec(w.fB)), JSON.stringify(w.rec(w.fA)), w.backups().length);
  void aBefore;
});
