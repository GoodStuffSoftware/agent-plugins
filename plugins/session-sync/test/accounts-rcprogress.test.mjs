/**
 * 0.13.0: the one information line in `accounts status` / `accounts ready` (and the `rcProgress` --json field): chats waiting to be reconnected,
 * given up, when the next try is due, the last trim result. Counts and times only; never changes GO / NO-GO; reading never throws.
 * Fixtures only: temp folders, the real cli.mjs against a sandbox home.
 */

import './sandbox-env.mjs';   // must stay the first import: a run without --import must still never touch ~/.claude/session-sync (guard: sandbox.test.mjs)
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { makeRoot, uuid } from './fixtures/store.mjs';
import { rcProgress, rcProgressLine } from '../lib/accounts/rcprogress.mjs';
import { newState } from '../lib/accounts/rcowed.mjs';
import { pairKey } from '../lib/accounts/folders.mjs';
import { cworld, cleanupWorlds, A, B } from './fixtures/cliworld.mjs';

afterEach(() => cleanupWorlds());

const NOW = Date.parse('2026-12-20T12:00:00Z');
const MIN = 60_000;
const owedState = ({ waiting = 0, gaveUp = 0, nextAt = 0 } = {}) => {
  const s = newState({ start: NOW - 3_600_000, acct: A, now: NOW - 3_600_000 });
  for (let i = 0; i < waiting; i++) s.owed[`local_${uuid('c', i + 1)}`] = { since: NOW - 1000, tries: 0, gaveUp: false, lastSent: null };
  for (let i = 0; i < gaveUp; i++) s.owed[`local_${uuid('c', i + 50)}`] = { since: NOW - 1000, tries: 3, gaveUp: true, lastSent: NOW - 2000 };
  s.nextAt = nextAt;
  return s;
};
const put = (acc, name, obj) => { mkdirSync(acc, { recursive: true }); writeFileSync(join(acc, name), typeof obj === 'string' ? obj : JSON.stringify(obj)); };
const trimFile = (files) => ({ v: 1, rules: 1, files });

/* ------------------------------------------------------------------ the module */

test('P1 counts: waiting and given up are counted apart, the next try is the stored time, "due now" when it is past', () => {
  const r = makeRoot('prog');
  try {
    put(r.acc, 'rc-owed.json', owedState({ waiting: 3, gaveUp: 2, nextAt: NOW + 8 * MIN }));
    const p = rcProgress(r.ctx, { now: NOW });
    assert.deepEqual({ w: p.waiting, g: p.gaveUp, next: p.nextAt, trim: p.trim }, { w: 3, g: 2, next: new Date(NOW + 8 * MIN).toISOString(), trim: { enabled: false, last: null } });
    assert.equal(rcProgressLine(p, NOW), 'Remote Control reconnects: 3 chat(s) waiting to be reconnected; 2 given up; next try in 8 min.');
    put(r.acc, 'rc-owed.json', owedState({ waiting: 1, nextAt: NOW - 5 * MIN }));
    const due = rcProgress(r.ctx, { now: NOW });
    assert.equal(due.nextAt, new Date(NOW).toISOString());
    assert.match(rcProgressLine(due, NOW), /1 chat\(s\) waiting to be reconnected; next try due now\./);
    put(r.acc, 'rc-owed.json', owedState({ gaveUp: 2, nextAt: NOW + 8 * MIN }));
    const gave = rcProgress(r.ctx, { now: NOW });
    assert.equal(gave.nextAt, null, 'nothing waits: no next try');
    assert.equal(rcProgressLine(gave, NOW), 'Remote Control reconnects: 0 chat(s) waiting to be reconnected; 2 given up.');
  } finally { rmSync(r.root, { recursive: true, force: true }); }
});

test('P2 nothing to say: no owed list, an empty one, or a broken one, with trim off, gives null and no line', () => {
  const r = makeRoot('prog');
  try {
    assert.equal(rcProgress(r.ctx, { now: NOW }), null, 'missing file');
    put(r.acc, 'rc-owed.json', owedState());
    assert.equal(rcProgress(r.ctx, { now: NOW }), null, 'empty list');
    for (const bad of ['{ not json', '[]', '{"v":2}', '{"v":1,"owed":{"x":{}}}', 'null']) {
      put(r.acc, 'rc-owed.json', bad);
      assert.equal(rcProgress(r.ctx, { now: NOW }), null, `broken file ${bad}`);
    }
    assert.equal(rcProgressLine(null, NOW), null);
    // a trim result of an earlier run does not bring the line back while trim is off and nothing is owed
    put(r.acc, 'rc-trim.json', trimFile({ [uuid('d', 1)]: { status: 'trimmed', at: NOW - 60 * MIN } }));
    assert.equal(rcProgress(r.ctx, { now: NOW }), null);
  } finally { rmSync(r.root, { recursive: true, force: true }); }
});

test('P3 trim on: the line shows it, with the newest real result (a count-only entry is no result); a broken trim file is "nothing trimmed yet"', () => {
  const r = makeRoot('prog');
  try {
    const on = rcProgress(r.ctx, { now: NOW, trimEnabled: true });
    assert.deepEqual(on, { waiting: 0, gaveUp: 0, nextAt: null, trim: { enabled: true, last: null } }, 'owed list missing, trim on: still a report');
    assert.equal(rcProgressLine(on, NOW), 'Remote Control reconnects: trim on, nothing trimmed yet.');
    put(r.acc, 'rc-trim.json', trimFile({
      [uuid('d', 1)]: { status: 'trimmed', at: NOW - 3 * 60 * MIN },
      [uuid('d', 2)]: { status: 'over-limit', at: NOW - 20 * MIN },
      [uuid('d', 3)]: { status: 'counted', at: NOW - 1 * MIN },      // only counted rows: not a trim result
      [uuid('d', 4)]: { status: 'trimmed' },                         // no time: skipped
    }));
    const p = rcProgress(r.ctx, { now: NOW, trimEnabled: true });
    assert.deepEqual(p.trim.last, { status: 'over-limit', at: new Date(NOW - 20 * MIN).toISOString() });
    assert.equal(rcProgressLine(p, NOW), 'Remote Control reconnects: trim on, last result over-limit 20 min ago.');
    put(r.acc, 'rc-owed.json', owedState({ waiting: 1, nextAt: NOW + 90 * MIN }));
    assert.match(rcProgressLine(rcProgress(r.ctx, { now: NOW, trimEnabled: true }), NOW), /next try in 2 h; trim on, last result over-limit 20 min ago\.$/);
    put(r.acc, 'rc-trim.json', '{ broken');
    assert.deepEqual(rcProgress(r.ctx, { now: NOW, trimEnabled: true }).trim, { enabled: true, last: null });
    put(r.acc, 'rc-trim.json', trimFile({ x: null, y: 5, z: { status: 7, at: 'no' } }));
    assert.equal(rcProgress(r.ctx, { now: NOW, trimEnabled: true }).trim.last, null, 'odd entries are skipped, not thrown on');
  } finally { rmSync(r.root, { recursive: true, force: true }); }
});

test('P4 reading never throws: a context without a folder, an unreadable path, a directory in place of the file', () => {
  const r = makeRoot('prog');
  try {
    assert.doesNotThrow(() => rcProgress({}, {}));
    assert.equal(rcProgress({}, {}), null);
    assert.doesNotThrow(() => rcProgress({ acc: join(r.root, 'no', 'such'), now: () => NOW }, { trimEnabled: true }));
    mkdirSync(join(r.acc, 'rc-owed.json'));
    mkdirSync(join(r.acc, 'rc-trim.json'));
    assert.deepEqual(rcProgress(r.ctx, { now: NOW, trimEnabled: true }), { waiting: 0, gaveUp: 0, nextAt: null, trim: { enabled: true, last: null } });
  } finally { rmSync(r.root, { recursive: true, force: true }); }
});

/* ------------------------------------------------------------------ the CLI (real cli.mjs, sandbox home) */

const winOnly = { skip: process.platform !== 'win32' };

test('P5 accounts status: the line and the --json field carry counts and times only, no ids; nothing owed and trim off means no line and a null field', () => {
  const w = cworld();
  const quiet = w.run(['accounts', 'status', '--json']);
  assert.equal(quiet.status, 0, quiet.stderr);
  assert.equal(JSON.parse(quiet.stdout).rcProgress, null);
  assert.doesNotMatch(w.run(['accounts', 'status']).stdout, /Remote Control reconnects/);

  put(w.acc, 'rc-owed.json', owedState({ waiting: 2, gaveUp: 1, nextAt: Date.now() + 30 * MIN }));
  const j = JSON.parse(w.run(['accounts', 'status', '--json']).stdout);
  assert.equal(j.rcProgress.waiting, 2);
  assert.equal(j.rcProgress.gaveUp, 1);
  assert.ok(Date.parse(j.rcProgress.nextAt) > Date.now());
  assert.deepEqual(Object.keys(j.rcProgress).sort(), ['gaveUp', 'nextAt', 'trim', 'waiting']);
  const human = w.run(['accounts', 'status']);
  assert.equal(human.status, 0);
  assert.match(human.stdout, /Remote Control reconnects: 2 chat\(s\) waiting to be reconnected; 1 given up; next try in (29|30) min\./);
  const all = human.stdout + JSON.stringify(j);
  assert.doesNotMatch(all, new RegExp(uuid('c', 1)), 'no chat id');
  assert.doesNotMatch(all, new RegExp(`${A}|${B}`), 'no full account id');
});

test('P6 accounts status: broken files never fail the command', () => {
  const w = cworld();
  put(w.acc, 'rc-owed.json', '{ broken');
  put(w.acc, 'rc-trim.json', '\u0000\u0000');
  const r = w.run(['accounts', 'status', '--json']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).rcProgress, null);
  assert.equal(w.run(['accounts', 'status']).status, 0);
});

test('P7 trim on shows in the line and the field (Windows: the waiter trims only there)', winOnly, () => {
  const w = cworld({ config: { rcTrim: { enabled: true } } });
  put(w.acc, 'rc-trim.json', trimFile({ [uuid('d', 1)]: { status: 'trimmed', at: Date.now() - 2 * 60 * MIN } }));
  const j = JSON.parse(w.run(['accounts', 'status', '--json']).stdout);
  assert.equal(j.rcProgress.trim.enabled, true);
  assert.equal(j.rcProgress.trim.last.status, 'trimmed');
  assert.match(w.run(['accounts', 'status']).stdout, /Remote Control reconnects: trim on, last result trimmed 2 h ago\./);
});

test('P8 accounts ready: the line and the field are added, and the verdict and exit code are the same with and without them', () => {
  const w = cworld();
  w.putState((s) => { s.linked = true; s.pairs[pairKey(A, B)] = { answer: 'yes' }; });
  w.setApp({ running: true, signedIn: A });
  const before = w.run(['accounts', 'ready', '--no-hold', '--no-fix', '--json']);
  const b = JSON.parse(before.stdout);
  assert.equal(b.rcProgress, null);
  assert.doesNotMatch(w.run(['accounts', 'ready', '--no-hold', '--no-fix']).stdout, /Remote Control reconnects/);

  put(w.acc, 'rc-owed.json', owedState({ waiting: 4, gaveUp: 1, nextAt: Date.now() + 15 * MIN }));
  const after = w.run(['accounts', 'ready', '--no-hold', '--no-fix', '--json']);
  const a = JSON.parse(after.stdout);
  assert.equal(after.status, before.status, 'the exit code does not change');
  assert.equal(a.verdict, b.verdict, 'GO stays GO, NO-GO stays NO-GO');
  assert.deepEqual(a.reasons, b.reasons);
  assert.deepEqual({ w: a.rcProgress.waiting, g: a.rcProgress.gaveUp }, { w: 4, g: 1 });
  const text = w.run(['accounts', 'ready', '--no-hold', '--no-fix']).stdout;
  assert.match(text, /Remote Control reconnects: 4 chat\(s\) waiting to be reconnected; 1 given up; next try in (14|15) min\./);

  put(w.acc, 'rc-owed.json', '{ broken');
  const broke = w.run(['accounts', 'ready', '--no-hold', '--no-fix', '--json']);
  assert.equal(broke.status, before.status);
  assert.equal(JSON.parse(broke.stdout).verdict, b.verdict);
});
