/**
 * 0.11.0 comment cadence (lib/home/comments.mjs): a watch that never had a thread backs off past comments.maxPollMin up to comments.quietMaxPollMin,
 * due entries are swept together with the ones due within comments.batchAheadMin, and PR #86 stays (a good read renews touchedAt, `--failed` does not).
 * Fixtures only: a synthetic root, never the live store or ~/.claude/session-sync.
 */
import './sandbox-env.mjs';   // must stay the first import: a run without --import must still never touch ~/.claude/session-sync (guard: sandbox.test.mjs)
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { readRegistry, writeRegistry, addWatch, dueEntries, dueAtOf, applySweep, settingsOf, isStale, STALE_MS } from '../lib/home/comments.mjs';
import { commentsCommand } from '../lib/home/comments-cmd.mjs';
import { makeRoot, addFolder, putRecord, uuid } from './fixtures/store.mjs';

const roots = [];
afterEach(() => { for (const d of roots.splice(0)) try { rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } });

const MIN = 60_000;
const ART = 'JkViLsWhDDhVg5HVK2q3Dt';
const ART2 = 'Zz9Yy8Xx7Ww6Vv5Uu4Tt3S';
const URL1 = `https://claude.ai/artifact/${ART}`;
const SID1 = uuid('d', 1);

function world() {
  const r = makeRoot('cadence');
  roots.push(r.root);
  const acc = join(r.root, 'accounts');
  mkdirSync(acc, { recursive: true });
  const ctx = { ...r.ctx, acc };
  putRecord(addFolder(r.store, uuid('a', 1), uuid('1', 1)).path, 1);
  return { ...r, ctx, acc, now: ctx.now() };
}
async function cmd(w, sub, args, cfg = {}) {
  const lines = [];
  const code = await commentsCommand(sub, [...args, '--json'], { ctx: w.ctx, cfg, out: (s) => lines.push(s) });
  return { code, json: lines.length ? JSON.parse(lines[lines.length - 1]) : null };
}
/** An entry that was swept at `now` and sits at `intervalMin`. */
const entry = (over = {}) => ({ artifactId: ART, sessions: [{ cliId: SID1 }], seen: {}, baselined: true, fail: null, lastSweepAt: 0, intervalMin: 10, addedAt: 0, touchedAt: 0, ...over });

test('settingsOf: quietMaxPollMin 240 and batchAheadMin 15 by default, never below maxPollMin / inside their ranges', () => {
  assert.equal(settingsOf({}).quietMaxPollMin, 240);
  assert.equal(settingsOf({}).batchAheadMin, 15);
  assert.equal(settingsOf({ comments: { maxPollMin: 300 } }).quietMaxPollMin, 300, 'never below maxPollMin');
  assert.equal(settingsOf({ comments: { quietMaxPollMin: 60 } }).quietMaxPollMin, 60, '60 restores the 0.10.2 cadence');
  assert.equal(settingsOf({ comments: { quietMaxPollMin: 5000 } }).quietMaxPollMin, 240, 'out of range: the default');
  assert.equal(settingsOf({ comments: { batchAheadMin: 0 } }).batchAheadMin, 0, '0 turns batching off');
  assert.equal(settingsOf({ comments: { batchAheadMin: -1 } }).batchAheadMin, 15);
  assert.equal(settingsOf({ comments: { batchAheadMin: 241 } }).batchAheadMin, 15);
});

test('never-threaded entry doubles past maxPollMin up to quietMaxPollMin', () => {
  const e = entry();
  const seq = [];
  let t = 0;
  for (let i = 0; i < 8; i++) { t += e.intervalMin * MIN; applySweep(e, {}, t, {}); seq.push(e.intervalMin); }
  assert.deepEqual(seq, [20, 40, 80, 160, 240, 240, 240, 240], 'past the 60 min cap, stopping at 240');
  const tight = entry();
  for (let i = 0; i < 8; i++) applySweep(tight, {}, (i + 1) * MIN, { comments: { quietMaxPollMin: 60 } });
  assert.equal(tight.intervalMin, 60, 'quietMaxPollMin 60 gives the 0.10.2 ceiling back');
});

test('first thread resets the interval to pollMin', () => {
  const e = entry({ intervalMin: 240 });
  const changed = applySweep(e, { t1: { n: 1, resolved: false } }, 5 * MIN, {});
  assert.equal(changed.length, 1);
  assert.equal(e.intervalMin, 10);
  assert.deepEqual(Object.keys(e.seen), ['t1']);
});

test('entry with threads still caps at maxPollMin', () => {
  const e = entry();
  const threads = { t1: { n: 1, resolved: false } };
  applySweep(e, threads, MIN, {});          // the new thread: pollMin
  const seq = [];
  for (let i = 0; i < 6; i++) { applySweep(e, threads, (i + 2) * MIN, {}); seq.push(e.intervalMin); }
  assert.deepEqual(seq, [20, 40, 60, 60, 60, 60]);
  const resolvedOnly = entry({ baselined: false });
  for (let i = 0; i < 8; i++) applySweep(resolvedOnly, { done: { n: 2, resolved: true } }, (i + 1) * MIN, {});
  assert.equal(resolvedOnly.intervalMin, 60, 'a resolved baseline thread is still a thread: the normal cap');
});

test('good read renews touchedAt, --failed does not (PR #86)', async () => {
  const w = world();
  const reg = readRegistry(w.ctx);
  addWatch(reg, { id: ART, cliId: SID1, now: w.now - 6 * 24 * 3600 * 1000 });
  writeRegistry(w.ctx, reg);
  const before = readRegistry(w.ctx).artifacts[ART].touchedAt;
  assert.ok(!isStale(readRegistry(w.ctx).artifacts[ART], w.now));
  const failed = await cmd(w, 'seen', [URL1, '--failed']);
  assert.equal(failed.code, 0);
  assert.equal(readRegistry(w.ctx).artifacts[ART].touchedAt, before, '--failed leaves touchedAt alone');
  const good = await cmd(w, 'seen', [URL1, '--threads', '']);
  assert.equal(good.code, 0);
  assert.equal(readRegistry(w.ctx).artifacts[ART].touchedAt, w.now, 'a good read with no thread renews it');
  // pure form: applySweep itself
  const e = entry({ touchedAt: 1 });
  applySweep(e, {}, 99, {}, { failed: true });
  assert.equal(e.touchedAt, 1);
  applySweep(e, {}, 99, {});
  assert.equal(e.touchedAt, 99);
  assert.ok(isStale(entry({ touchedAt: 0 }), STALE_MS + 1));
});

test('batch-ahead: an entry due within 15 min is swept with a due one; none due -> empty', () => {
  const w = world();
  const reg = readRegistry(w.ctx);
  addWatch(reg, { id: ART, cliId: SID1, now: w.now - MIN });
  addWatch(reg, { id: ART2, cliId: SID1, now: w.now - MIN });
  reg.artifacts[ART].lastSweepAt = w.now - 5 * MIN; reg.artifacts[ART].intervalMin = 10;       // due at now + 5 min
  reg.artifacts[ART2].lastSweepAt = w.now - 5 * MIN; reg.artifacts[ART2].intervalMin = 60;     // due at now + 55 min
  assert.deepEqual(dueEntries(reg, w.now, {}), [], 'none due: nothing rides along');
  assert.deepEqual(dueEntries(reg, w.now + 6 * MIN, {}).map((e) => e.artifactId), [ART], 'ART due, ART2 more than 15 min away');
  reg.artifacts[ART2].intervalMin = 20;                                                          // due at now + 15 min
  assert.deepEqual(dueEntries(reg, w.now + 6 * MIN, {}).map((e) => e.artifactId).sort(), [ART, ART2].sort(), 'ART2 is within 15 min of the sweep: swept together');
  assert.deepEqual(dueEntries(reg, w.now + 6 * MIN, { comments: { batchAheadMin: 0 } }).map((e) => e.artifactId), [ART], 'batchAheadMin 0: only the due one');
  assert.deepEqual(dueEntries(reg, w.now + 6 * MIN, { comments: { relay: false } }), []);
  assert.equal(dueAtOf(reg.artifacts[ART2]), w.now + 15 * MIN);
});

test('batch-ahead never brings in a stale entry', () => {
  const w = world();
  const reg = readRegistry(w.ctx);
  addWatch(reg, { id: ART, cliId: SID1, now: w.now });
  addWatch(reg, { id: ART2, cliId: SID1, now: w.now });
  reg.artifacts[ART2].touchedAt = w.now - STALE_MS - 1; reg.artifacts[ART2].lastSweepAt = w.now - 8 * MIN; reg.artifacts[ART2].intervalMin = 10;
  assert.deepEqual(dueEntries(reg, w.now, {}).map((e) => e.artifactId), [ART]);
});

test('comments seen <url> --threads "" and --failed keep their forms', async () => {
  const w = world();
  const reg = readRegistry(w.ctx);
  addWatch(reg, { id: ART, cliId: SID1, now: w.now });
  writeRegistry(w.ctx, reg);
  const empty = await cmd(w, 'seen', [URL1, '--threads', '']);
  assert.equal(empty.code, 0);
  assert.equal(empty.json.failed, false);
  assert.deepEqual(empty.json.changed, []);
  assert.equal(empty.json.intervalMin, 20, 'one empty read doubles the 10 min interval');
  for (let i = 0; i < 6; i++) await cmd(w, 'seen', [URL1, '--threads', '']);
  assert.equal((await cmd(w, 'seen', [URL1, '--threads', ''])).json.intervalMin, 240, 'a quiet watch ends at the 4 h ceiling');
  const failed = await cmd(w, 'seen', [URL1, '--failed']);
  assert.equal(failed.code, 0);
  assert.equal(failed.json.failed, true);
  assert.equal(failed.json.failures, 1);
  assert.equal(failed.json.intervalMin, 480, '--failed doubles on top of the current interval');
  const list = await cmd(w, 'list', []);
  assert.equal(list.code, 0);
  assert.equal(list.json.entries[0].artifactId, ART);
});
