/**
 * 0.6.0 home chat, leg A: home/route.mjs. Fixtures only: a synthetic store in a temp dir, never the live store or ~/.claude/session-sync.
 */
import './sandbox-env.mjs';   // must stay the first import: a run without --import must still never touch ~/.claude/session-sync (guard: sandbox.test.mjs)
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { routeFor, homeLive, homeRunning, homeRecord, ALIVE_MS, aliveWindowMs } from '../lib/home/route.mjs';
import { writeHome, writeAlive, readHome, aliveFile } from '../lib/home/state.mjs';
import { makeRoot, addFolder, putRecord, uuid, recordId } from './fixtures/store.mjs';

const roots = [];
afterEach(() => { for (const d of roots.splice(0)) try { rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } });

const HOME_SID = uuid('d', 1);          // cliSessionId of fixture record 1
const OTHER_SID = uuid('d', 2);

/** A root whose accounts dir is <root>/accounts (as in production: ACC = <state>/accounts), one account folder, record 1 = the home's. */
function world(recOver = {}, { withRecord = true } = {}) {
  const r = makeRoot('home-route');
  roots.push(r.root);
  const acc = join(r.root, 'accounts');
  mkdirSync(acc, { recursive: true });
  const ctx = { ...r.ctx, acc };
  const f = addFolder(r.store, uuid('a', 1), uuid('1', 1));
  if (withRecord) putRecord(f.path, 1, { title: 'Session-sync', ...recOver });
  return { ...r, ctx, acc, f };
}
const setHome = (w, over = {}) => writeHome(w.ctx, { cliSessionId: HOME_SID, localId: recordId(1), title: 'Session-sync', ...over });
const deadPid = () => { const c = spawnSync(process.execPath, ['-e', ''], { windowsHide: true }); return c.pid; };

test('mode: legacy when home.routing is false, home for the stored session, other for any other session and when no home is set', () => {
  const w = world();
  assert.equal(routeFor(w.ctx, HOME_SID, { cfg: {} }).mode, 'other', 'no home set');
  setHome(w);
  assert.equal(routeFor(w.ctx, HOME_SID, { cfg: {} }).mode, 'home');
  assert.equal(routeFor(w.ctx, OTHER_SID, { cfg: {} }).mode, 'other');
  assert.equal(routeFor(w.ctx, null, { cfg: {} }).mode, 'other', 'no session id');
  assert.equal(routeFor(w.ctx, HOME_SID, { cfg: { home: { routing: false } } }).mode, 'legacy');
  assert.equal(routeFor(w.ctx, HOME_SID, { cfg: { home: { routing: true } } }).mode, 'home');
  const plain = routeFor(w.ctx, HOME_SID, { cfg: {} });
  assert.equal(plain.live, undefined, 'the cheap path computes neither live nor running');
});

test('a malformed home.json is no home', () => {
  const w = world();
  writeFileSync(join(w.acc, 'home.json'), '{"v":1,"cliSessionId":"not-a-uuid"}');
  assert.equal(readHome(w.ctx), null);
  assert.equal(routeFor(w.ctx, HOME_SID, { cfg: {} }).mode, 'other');
  writeFileSync(join(w.acc, 'home.json'), 'not json');
  assert.equal(readHome(w.ctx), null);
});

test('live: the record is present and open; archived, moved to the cloud, remote-backed and missing are not live', () => {
  let w = world();
  setHome(w);
  assert.equal(routeFor(w.ctx, OTHER_SID, { cfg: {}, detail: true, fresh: true }).live, true);
  for (const over of [{ isArchived: true }, { movedToCloud: true }, { backend: { kind: 'cloud' } }]) {
    w = world(over);
    setHome(w);
    assert.equal(homeLive(w.ctx, readHome(w.ctx), { fresh: true }), false, JSON.stringify(over));
  }
  w = world({}, { withRecord: false });
  setHome(w);
  assert.equal(homeLive(w.ctx, readHome(w.ctx), { fresh: true }), false, 'record gone');
  assert.equal(homeLive(w.ctx, null), false, 'no home');
});

test('live: a record found by its CLI session id when the stored local id is stale or unset (a copy in another account keeps the cliSessionId)', () => {
  const w = world();
  setHome(w, { localId: null });
  const found = homeRecord(w.ctx, readHome(w.ctx));
  assert.equal(found.rec.cliSessionId, HOME_SID);
  assert.equal(homeLive(w.ctx, readHome(w.ctx), { fresh: true }), true);
  setHome(w, { localId: recordId(77) });                   // a local id that is not in the store
  assert.equal(homeLive(w.ctx, readHome(w.ctx), { fresh: true }), true, 'falls back to the CLI session id');
});

test('live: a CLI-only machine (no desktop store) counts a set home as live', () => {
  const w = world();
  setHome(w);
  const ctx = { ...w.ctx, store: null, userData: null };
  assert.equal(homeLive(ctx, readHome(ctx), { fresh: true }), true);
});

test('running: a fresh heartbeat of a live process for this home; stale, dead pid, another session and none are not running', () => {
  const w = world();
  setHome(w);
  const home = readHome(w.ctx);
  const now = w.ctx.now();
  assert.equal(homeRunning(w.ctx, home, now), false, 'no heartbeat');
  writeAlive(w.ctx, HOME_SID, now);                        // this process: alive
  assert.equal(homeRunning(w.ctx, home, now), true);
  assert.equal(homeRunning(w.ctx, home, now + ALIVE_MS - 1000), true, 'inside 3 minutes');
  assert.equal(homeRunning(w.ctx, home, now + ALIVE_MS + 1000), false, 'stale');
  writeAlive(w.ctx, OTHER_SID, now);
  assert.equal(homeRunning(w.ctx, home, now), false, 'a heartbeat for another session');
  writeFileSync(aliveFile(w.ctx), JSON.stringify({ cliSessionId: HOME_SID, pid: deadPid(), at: now }));
  assert.equal(homeRunning(w.ctx, home, now), false, 'dead pid');
  writeFileSync(aliveFile(w.ctx), JSON.stringify({ cliSessionId: HOME_SID, pid: process.pid, at: now + 10 * ALIVE_MS }));
  assert.equal(homeRunning(w.ctx, home, now), false, 'a heartbeat from the future is not trusted');
  writeFileSync(aliveFile(w.ctx), 'garbage');
  assert.equal(homeRunning(w.ctx, home, now), false);
});

test('running: the fresh window is 3 polls of the heartbeat (never under 3 minutes), so a long poll interval is not stale between beats', () => {
  const w = world();
  setHome(w);
  const home = readHome(w.ctx);
  const now = w.ctx.now();
  writeAlive(w.ctx, HOME_SID, now - 5 * 60 * 1000, 120);    // beat 5 minutes ago, polls every 2 minutes: window 6 minutes
  assert.equal(homeRunning(w.ctx, home, now), true);
  writeAlive(w.ctx, HOME_SID, now - 5 * 60 * 1000, 60);     // polls every minute: window 3 minutes
  assert.equal(homeRunning(w.ctx, home, now), false);
  writeAlive(w.ctx, HOME_SID, now - 5 * 60 * 1000);         // no poll interval recorded: the 3 minute floor
  assert.equal(homeRunning(w.ctx, home, now), false);
  assert.equal(aliveWindowMs(600), 30 * 60 * 1000);
  assert.equal(aliveWindowMs(10), ALIVE_MS);
});

test('detail: routeFor returns live and running together', () => {
  const w = world();
  setHome(w);
  writeAlive(w.ctx, HOME_SID, w.ctx.now());
  const r = routeFor(w.ctx, OTHER_SID, { cfg: {}, detail: true, fresh: true });
  assert.deepEqual([r.mode, r.live, r.running], ['other', true, true]);
  assert.equal(r.home.cliSessionId, HOME_SID);
});
