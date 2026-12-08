/**
 * 0.5.19 - scheduled tasks across an account switch. Fixtures only (synthetic store, never the live one).
 *   gap 1: the loaded folder ends a live pass holding the merged run state, written without losing the app's own changes
 *   gap 2: tasks skipped at the usage limit (`recordedSkips`): one make-up by the app's own catch-up, or reported as lost
 */

import './sandbox-env.mjs';   // must stay the first import: a run without --import must still never touch ~/.claude/session-sync (guard: sandbox.test.mjs)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, statSync, rmSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { mergeTasks, RUNTIME } from '../lib/accounts/tasks.mjs';
import { tasksSkippedAtLimit, tasksDueCatchUp, taskIsDue } from '../lib/accounts/lists.mjs';
import { collectStatus, formatStatus } from '../lib/accounts/report.mjs';
import { emptyState, saveState } from '../lib/accounts/state.mjs';
import { makeRoot, addFolder, putTasks, makeTask, readJsonFile, setMtime, uuid } from './fixtures/store.mjs';

function world() {
  const r = makeRoot('tasksw');
  const fA = addFolder(r.store, uuid('a', 1), uuid('1', 1));
  const fB = addFolder(r.store, uuid('b', 1), uuid('1', 1));
  const group = [fA, fB];
  const state = emptyState(r.store);
  const fileOf = (f) => join(f.path, 'scheduled-tasks.json');
  const tasksOf = (f) => readJsonFile(fileOf(f)).scheduledTasks;
  const full = () => mergeTasks(group, { mode: 'full', ctx: r.ctx, state });
  // the live pass with A as the folder the app has loaded
  const liveA = (o = {}) => mergeTasks(group, { mode: 'live', ctx: r.ctx, state, live: new Set([fA.key]), loaded: new Set([fA.key]), ...o });
  return { r, fA, fB, group, state, fileOf, tasksOf, full, liveA };
}

const iso = (ms) => new Date(ms).toISOString();
const strip = (t) => Object.fromEntries(Object.entries(t).filter(([k]) => !RUNTIME.includes(k)));
const NOW = 1_800_000_500_000;
const hourAgo = new Date(NOW - 3600_000);
const DAILY_AT_HOUR_AGO = `${hourAgo.getMinutes()} ${hourAgo.getHours()} * * *`;   // local time, like the app

test('gap 1: the loaded folder ends a live pass holding the merged run state', () => {
  const w = world();
  putTasks(w.fA.path, [makeTask('t1'), makeTask('t2')], {}, 1_000);
  putTasks(w.fB.path, [makeTask('t1'), makeTask('t2')], {}, 1_000);
  w.full();
  // B (the account just left) ran t1 and t2; A, the loaded folder, still shows the old state
  const later = [iso(NOW - 7200_000), iso(NOW - 3600_000)];
  putTasks(w.fB.path, [makeTask('t1', { lastRunAt: later[0], lastScheduledFor: later[0] }), makeTask('t2', { lastRunAt: later[1] })], {}, 2_000);
  const mtimeBefore = statSync(w.fileOf(w.fA)).mtimeMs;
  const rep = w.liveA();
  assert.ok(rep.written.includes(w.fA.key), 'the loaded folder was written');
  assert.ok(Math.abs(statSync(w.fileOf(w.fA)).mtimeMs - mtimeBefore) < 5, 'the run-state write keeps the file\'s mtime (it must not decide the next conflict check)');
  const a = Object.fromEntries(w.tasksOf(w.fA).map((t) => [t.id, t]));
  assert.equal(a.t1.lastRunAt, later[0]);
  assert.equal(a.t1.lastScheduledFor, later[0]);
  assert.equal(a.t2.lastRunAt, later[1]);
  assert.deepEqual(w.tasksOf(w.fA).map((t) => t.id), ['t1', 't2']);
  assert.deepEqual(rep.owed, [], 'run state was all that differed: nothing is owed to the full pass');
});

test('gap 1: a change the app makes to the loaded file during the pass survives', () => {
  const w = world();
  putTasks(w.fA.path, [makeTask('t1')], {}, 1_000);
  putTasks(w.fB.path, [makeTask('t1')], {}, 1_000);
  w.full();
  putTasks(w.fB.path, [makeTask('t1', { lastRunAt: iso(NOW - 3600_000) })], {}, 2_000);
  let saves = 0;
  const rep = w.liveA({
    // the app saves its own file twice while the pass works: once after the pass read it, once between our re-read and the rename
    testHook: (stage, info) => {
      if (stage === 'tasks-planned') {
        putTasks(w.fA.path, [makeTask('t1', { displayName: 'edited by the app' }), makeTask('fresh', { displayName: 'made in the app' })], {}, 3_000);
        saves++;
      } else if (stage === 'tasks-runstate-read' && info.attempt === 0) {
        putTasks(w.fA.path, [makeTask('t1', { displayName: 'edited again' }), makeTask('fresh', { displayName: 'made in the app' })], {}, 4_000);
        saves++;
      }
    },
  });
  assert.equal(saves, 2);
  const a = w.tasksOf(w.fA);
  assert.deepEqual(a.map((t) => t.id), ['t1', 'fresh'], 'the app\'s new task is still there');
  assert.equal(a[0].displayName, 'edited again', 'the app\'s newest edit is kept');
  assert.equal(a[0].lastRunAt, iso(NOW - 3600_000), 'and the run state is merged into it');
  assert.ok(rep.written.includes(w.fA.key));
});

test('gap 1: the app saves in the gap between our temp write and the rename: its file survives, nothing is overwritten', () => {
  const w = world();
  putTasks(w.fA.path, [makeTask('t1')], {}, 1_000);
  putTasks(w.fB.path, [makeTask('t1')], {}, 1_000);
  w.full();
  putTasks(w.fB.path, [makeTask('t1', { lastRunAt: iso(NOW - 3600_000) })], {}, 2_000);
  const stages = [];
  w.liveA({
    testHook: (stage, info) => {
      if (stage.startsWith('tasks-runstate')) stages.push(`${stage}:${info.attempt}`);
      // the temp file is written and synced; the app replaces its file before our last compare
      if (stage === 'tasks-runstate-tmp-written' && info.attempt === 0) {
        putTasks(w.fA.path, [makeTask('t1', { displayName: 'saved in the gap' }), makeTask('fresh', { displayName: 'made in the gap' })], {}, 3_000);
      }
    },
  });
  assert.deepEqual(stages.filter((s) => s.startsWith('tasks-runstate-tmp-written')), ['tasks-runstate-tmp-written:0', 'tasks-runstate-tmp-written:1'], 'the second try ran on the app\'s copy');
  const a = w.tasksOf(w.fA);
  assert.deepEqual(a.map((t) => t.id), ['t1', 'fresh'], 'the app\'s save was not overwritten');
  assert.equal(a[0].displayName, 'saved in the gap');
  assert.equal(a[0].lastRunAt, iso(NOW - 3600_000), 'the run state is raised on the app\'s copy');
});

test('gap 1: a rename that fails (the app holds the file) leaves the write owed; it does not throw', () => {
  const w = world();
  putTasks(w.fA.path, [makeTask('t1')], {}, 1_000);
  putTasks(w.fB.path, [makeTask('t1')], {}, 1_000);
  w.full();
  putTasks(w.fB.path, [makeTask('t1', { lastRunAt: iso(NOW - 3600_000) })], {}, 2_000);
  let rep;
  assert.doesNotThrow(() => {
    rep = w.liveA({
      testHook: (stage) => {
        // a rename onto a directory fails (EPERM on Windows, EISDIR elsewhere), as a rename onto a held file does
        if (stage === 'tasks-runstate-compared') { rmSync(w.fileOf(w.fA)); mkdirSync(w.fileOf(w.fA)); }
      },
    });
  });
  assert.ok(!rep.written.includes(w.fA.key));
  assert.ok(rep.owed.some((o) => o.folder === w.fA.key), 'the write is owed to the full pass');
  assert.equal(rep.pending, true);
  assert.equal(readdirSync(w.fA.path).filter((n) => n.startsWith('.session-sync-link-')).length, 0, 'no temp file is left behind');
});

test('gap 1: when the app already holds the merged run state, its text is not recorded as ours', () => {
  const w = world();
  putTasks(w.fA.path, [makeTask('t1')], {}, 1_000);
  putTasks(w.fB.path, [makeTask('t1')], {}, 1_000);
  w.full();
  const ran = iso(NOW - 3600_000);
  putTasks(w.fB.path, [makeTask('t1', { lastRunAt: ran })], {}, 2_000);
  delete w.state.tasksWritten[w.fA.key];
  const rep = w.liveA({
    testHook: (stage) => { if (stage === 'tasks-planned') putTasks(w.fA.path, [makeTask('t1', { lastRunAt: ran })], {}, 3_000); },
  });
  assert.ok(!rep.written.includes(w.fA.key));
  assert.equal(w.state.tasksWritten[w.fA.key], undefined);
});

test('gap 1: definitions are byte-identical apart from run-state fields; no task is added, dropped or reordered', () => {
  const w = world();
  const defs = [makeTask('t2', { displayName: 'Two' }), makeTask('t1', { displayName: 'One' })];
  putTasks(w.fA.path, defs, { sundayAliasBoundaryStamped: true }, 1_000);
  putTasks(w.fB.path, defs, {}, 1_000);
  w.full();
  const before = readFileSync(w.fileOf(w.fA), 'utf8');
  // B gains a task, edits a definition and runs t1; none of the definition changes may reach A while it is loaded
  putTasks(w.fB.path, [makeTask('t2', { displayName: 'Two (edited in B)' }), makeTask('t1', { displayName: 'One', lastRunAt: iso(NOW - 5000), lastScheduledFor: iso(NOW - 5000) }), makeTask('t3')], {}, 2_000);
  const rep = w.liveA();
  const after = readFileSync(w.fileOf(w.fA), 'utf8');
  const b = JSON.parse(before); const a = JSON.parse(after);
  assert.deepEqual(a.scheduledTasks.map(strip), b.scheduledTasks.map(strip));
  assert.deepEqual(a.scheduledTasks.map((t) => t.id), ['t2', 't1']);
  assert.deepEqual(Object.keys(a), Object.keys(b));
  assert.equal(a.sundayAliasBoundaryStamped, true);
  assert.equal(a.scheduledTasks[1].lastRunAt, iso(NOW - 5000));
  const lines = (s) => s.split('\n');
  const changed = lines(after).filter((l, i) => l !== lines(before)[i]);
  assert.equal(lines(after).length - lines(before).length, 2, 'two run-state lines were added');
  assert.ok(changed.length >= 2 && lines(after).filter((l) => /lastRunAt|lastScheduledFor/.test(l)).length === 2);
  assert.ok(rep.owed.some((o) => o.folder === w.fA.key), 'the added task and the edit are still owed to the full pass');
});

test('gap 1: a write that changes nothing leaves the loaded file untouched (mtime and bytes)', () => {
  const w = world();
  const t = makeTask('t1', { lastRunAt: iso(NOW - 5000) });
  putTasks(w.fA.path, [t], {}, 1_000);
  putTasks(w.fB.path, [t], {}, 1_000);
  w.full();
  setMtime(w.fileOf(w.fA), 4_000_000);
  const bytes = readFileSync(w.fileOf(w.fA));
  const mtime = statSync(w.fileOf(w.fA)).mtimeMs;
  const rep = w.liveA();
  assert.ok(!rep.written.includes(w.fA.key));
  assert.equal(statSync(w.fileOf(w.fA)).mtimeMs, mtime);
  assert.deepEqual(readFileSync(w.fileOf(w.fA)), bytes);
  assert.deepEqual(rep.owed, []);
});

test('gap 1: a task the loaded file lacks is never added there', () => {
  const w = world();
  putTasks(w.fA.path, [makeTask('t1')], {}, 1_000);
  putTasks(w.fB.path, [makeTask('t1'), makeTask('t2')], {}, 1_000);
  const rep = w.liveA();
  assert.deepEqual(w.tasksOf(w.fA).map((t) => t.id), ['t1']);
  assert.deepEqual(w.tasksOf(w.fB).map((t) => t.id), ['t1', 't2']);
  assert.ok(rep.pending);
});

/* ------------------------------------------------------------------ gap 2 */

const skips = (id, n, at = NOW - 1000) => ({ [id]: Array.from({ length: n }, (_, i) => ({ at: at - i * 60_000, reason: 'global_limit' })) });

test('gap 2: a recurring task skipped N times at the limit gets exactly one make-up (the app\'s catch-up), and the merge keeps it', () => {
  const w = world();
  const t = makeTask('daily', { displayName: 'Daily', cronExpression: DAILY_AT_HOUR_AGO, lastRunAt: iso(NOW - 4 * 86400000) });
  putTasks(w.fA.path, [t], { recordedSkips: skips('daily', 4) }, 1_000);
  putTasks(w.fB.path, [t], {}, 1_000);
  w.full();
  w.liveA();
  // the merge must not advance the run state past the skipped slot: every folder still shows it as missed
  for (const f of w.group) assert.equal(taskIsDue(w.tasksOf(f)[0], NOW), true);
  assert.deepEqual(tasksDueCatchUp(w.group, NOW), { count: 1, names: ['Daily'] });
  assert.deepEqual(tasksSkippedAtLimit(w.group, NOW), { catchUp: ['Daily'], lost: [] });
  // the app runs it once on the next load; afterwards nothing is left to make up
  const ran = iso(NOW);
  putTasks(w.fA.path, [{ ...t, lastRunAt: ran, lastScheduledFor: ran }], { recordedSkips: skips('daily', 4) }, 2_000);
  w.liveA();
  assert.deepEqual(tasksSkippedAtLimit(w.group, NOW + 1000), { catchUp: [], lost: [] });
  assert.equal(w.tasksOf(w.fB)[0].lastRunAt, ran);
});

test('gap 2: a one-shot skipped at the limit is kept (never run, never lost)', () => {
  const w = world();
  const shot = makeTask('shot', { displayName: 'December check', cronExpression: undefined, fireAt: NOW - 600_000 });
  putTasks(w.fA.path, [shot], { recordedSkips: skips('shot', 2) }, 1_000);
  putTasks(w.fB.path, [shot], {}, 1_000);
  w.full();
  w.liveA();
  for (const f of w.group) assert.equal(w.tasksOf(f)[0].lastRunAt, undefined, 'the merge never marks it as run');
  assert.deepEqual(tasksSkippedAtLimit(w.group, NOW), { catchUp: ['December check'], lost: [] });
});

test('gap 2: a task that ran after the skip, under either account, is not made up', () => {
  const w = world();
  const ranA = makeTask('a', { displayName: 'Ran in A', cronExpression: DAILY_AT_HOUR_AGO, lastRunAt: iso(NOW - 4 * 86400000) });
  const ranB = makeTask('b', { displayName: 'Ran in B', cronExpression: DAILY_AT_HOUR_AGO, lastRunAt: iso(NOW - 4 * 86400000) });
  putTasks(w.fA.path, [{ ...ranA, lastRunAt: iso(NOW - 100_000), lastScheduledFor: iso(NOW - 100_000) }, ranB], { recordedSkips: { ...skips('a', 1, NOW - 200_000), ...skips('b', 1, NOW - 200_000) } }, 1_000);
  putTasks(w.fB.path, [ranA, { ...ranB, lastRunAt: iso(NOW - 50_000), lastScheduledFor: iso(NOW - 50_000) }], {}, 1_000);
  assert.deepEqual(tasksSkippedAtLimit(w.group, NOW), { catchUp: [], lost: [] });
});

test('gap 2: run state already past the skipped moment with no run is reported as lost, and shown in status', () => {
  const w = world();
  // lastScheduledFor moved on without a run after the skip: the app's scan will not fire the slot
  const t = makeTask('gone', { displayName: 'Gone', cronExpression: DAILY_AT_HOUR_AGO, lastRunAt: iso(NOW - 4 * 86400000), lastScheduledFor: iso(NOW - 60_000) });
  putTasks(w.fA.path, [t], { recordedSkips: skips('gone', 1) }, 1_000);
  putTasks(w.fB.path, [t], {}, 1_000);
  assert.deepEqual(tasksSkippedAtLimit(w.group, NOW), { catchUp: [], lost: ['Gone'] });
  const st0 = emptyState(w.r.store); st0.linked = true; st0.group = w.group.map((f) => f.key);
  saveState(w.r.ctx, st0);
  w.r.ctx.setNow(NOW);
  const st = collectStatus(w.r.ctx, { probe: false });
  assert.deepEqual(st.tasksSkipped, { catchUp: [], lost: ['Gone'] });
  assert.match(formatStatus(st).join('\n'), /Skipped at the usage limit, will not be made up: Gone\./);
  // a disabled task and a skip for a task no folder holds are ignored
  putTasks(w.fA.path, [{ ...t, enabled: false }], { recordedSkips: { ...skips('gone', 1), nobody: [{ at: NOW, reason: 'global_limit' }] } }, 2_000);
  putTasks(w.fB.path, [{ ...t, enabled: false }], {}, 2_000);
  assert.deepEqual(tasksSkippedAtLimit(w.group, NOW), { catchUp: [], lost: [] });
});
