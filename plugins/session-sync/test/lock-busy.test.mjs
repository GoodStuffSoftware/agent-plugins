/**
 * The lock files of the account link (connector-sets.lock, a profile's .lock, comment-watch.lock, home-wait.lock) on Windows: the exclusive create answers
 * EPERM, EACCES or EBUSY (not EEXIST) while the owner's delete of its lock file is pending. That means "held", not "this folder cannot hold a lock":
 * going ahead unlocked in that instant lost one of 24 writes in the two-process test on windows-latest. The answers are simulated here (a patched fs),
 * so the tests do not depend on a disk or a race.
 */

import './sandbox-env.mjs';   // must stay the first import: a run without --import must still never touch ~/.claude/session-sync (guard: sandbox.test.mjs)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { existsSync, mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { withSetsLock, readSets } from '../lib/accounts/connsets.mjs';
import { withFileLock } from '../lib/accounts/cliprofiles.mjs';
import { withRegistryLock } from '../lib/home/comments.mjs';
import { acquireWaitLock, releaseWaitLock } from '../lib/home/state.mjs';

const dirs = [];
test.after(() => { for (const d of dirs) try { rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } });
const world = () => { const acc = resolve(mkdtempSync(join(tmpdir(), 'ss-lockbusy-'))); dirs.push(acc); mkdirSync(acc, { recursive: true }); return { acc, now: () => Date.now() }; };

/** Make fs[name] throw `code` for its first `times` calls that `match(path, restOfArgs)` accepts. restore() puts the real one back. */
function failing(name, match, code, times) {
  const orig = fs[name];
  let n = 0;
  fs[name] = function patched(p, ...rest) {
    if (n < times && match(String(p), rest)) { n++; const e = new Error(`${code}: simulated`); e.code = code; throw e; }
    return orig.call(this, p, ...rest);
  };
  syncBuiltinESMExports();
  return { count: () => n, restore: () => { fs[name] = orig; syncBuiltinESMExports(); } };
}
const wxCreate = (suffix) => (p, rest) => p.endsWith(suffix) && rest[1]?.flag === 'wx';

const LOCKS = [
  ['connector-sets.lock', (w, fn, o) => withSetsLock(w, fn, o)],
  ['x.json.lock', (w, fn, o) => withFileLock(join(w.acc, 'x.json.lock'), fn, o)],
  ['comment-watch.lock', (w, fn, o) => withRegistryLock(w, fn, o)],
];

for (const [lockName, run] of LOCKS) {
  for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
    test(`${lockName}: a create that answers ${code} three times is retried; the lock is then held while fn runs, and released after`, () => {
      const w = world();
      const lock = join(w.acc, lockName);
      const f = failing('writeFileSync', wxCreate(lockName), code, 3);
      let during = null;
      try { run(w, () => { during = existsSync(lock); return 1; }, {}); } finally { f.restore(); }
      assert.equal(f.count(), 3, 'the three answers were met');
      assert.equal(during, true, 'fn ran with the lock held, not unlocked');
      assert.equal(existsSync(lock), false, 'released');
    });
  }

  test(`${lockName}: a folder that can never hold a lock (EPERM every time) still runs fn, after the wait limit, with its result`, () => {
    const w = world();
    const f = failing('writeFileSync', wxCreate(lockName), 'EPERM', Infinity);
    const t0 = Date.now();
    let out; try { out = run(w, () => 'ran', { waitMs: 200 }); } finally { f.restore(); }
    assert.equal(out, 'ran');
    assert.ok(Date.now() - t0 >= 150, `waited out the limit first (${Date.now() - t0} ms)`);
    assert.ok(Date.now() - t0 < 1500, 'and no longer');
  });

  test(`${lockName}: any other code (a read-only disk) runs fn at once, unlocked`, () => {
    const w = world();
    const f = failing('writeFileSync', wxCreate(lockName), 'EROFS', Infinity);
    const t0 = Date.now();
    let out; try { out = run(w, () => 'ran', { waitMs: 2000 }); } finally { f.restore(); }
    assert.equal(out, 'ran');
    assert.ok(Date.now() - t0 < 150, `no wait (${Date.now() - t0} ms)`);
  });

  test(`${lockName}: a delete of the lock that answers EBUSY twice is tried again, so the lock is not left behind`, () => {
    const w = world();
    const lock = join(w.acc, lockName);
    const f = failing('unlinkSync', (p) => p.endsWith(lockName), 'EBUSY', 2);
    try { run(w, () => 1, {}); } finally { f.restore(); }
    assert.equal(f.count(), 2);
    assert.equal(existsSync(lock), false, 'released after the retries');
  });
}

test('home-wait.lock: a create that answers EPERM three times is retried and then made; EPERM every time lets the waiter go ahead after a short wait', () => {
  const w = world();
  const lock = join(w.acc, 'home-wait.lock');
  let f = failing('openSync', (p, rest) => p.endsWith('home-wait.lock') && rest[0] === 'wx', 'EPERM', 3);
  let r; try { r = acquireWaitLock(w, 60_000); } finally { f.restore(); }
  assert.deepEqual(r, { ok: true });
  assert.equal(f.count(), 3);
  assert.equal(readFileSync(lock, 'utf8').trim(), String(process.pid), 'the lock was really made, not skipped');
  releaseWaitLock(w);
  f = failing('openSync', (p, rest) => p.endsWith('home-wait.lock') && rest[0] === 'wx', 'EPERM', Infinity);
  const t0 = Date.now();
  try { r = acquireWaitLock(w, 60_000); } finally { f.restore(); }
  assert.deepEqual(r, { ok: true }, 'goes ahead unlocked after the retries');
  assert.ok(Date.now() - t0 < 2000);
  assert.equal(existsSync(lock), false);
});

test('readSets: a read of connector-sets.json that answers EBUSY or EPERM is tried again; it never reads as an empty store (the next write would drop everything)', () => {
  const w = world();
  writeFileSync(join(w.acc, 'connector-sets.json'), JSON.stringify({ v: 1, cursor: null, accounts: { 'a@example.test': { connectors: [{ name: 'n', url: null, uuid: null }] } } }));
  const f = failing('readFileSync', (p) => p.endsWith('connector-sets.json'), 'EBUSY', 2);
  let sets; try { sets = readSets(w); } finally { f.restore(); }
  assert.equal(f.count(), 2);
  assert.deepEqual(Object.keys(sets.accounts), ['a@example.test']);
});
