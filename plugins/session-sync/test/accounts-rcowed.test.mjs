/**
 * 0.13.0 the owed list (accounts/rcowed.mjs). Pure fixtures: no real machine state, no transcripts.
 */
import './sandbox-env.mjs';   // must stay the first import (guard: sandbox.test.mjs)
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  readOwed, writeOwed, rollOwed, recordSnapshot, dropOwed, pickBatch, giveBack, noteWaiterChance, addOwed, owedCounts, hasDue, batchSize, GB, MB, GAP_MS,
} from '../lib/accounts/rcowed.mjs';
import { eligible } from '../lib/accounts/rcrestore.mjs';

const tmps = [];
afterEach(() => { for (const d of tmps.splice(0)) try { rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } });
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'rcowed-')); tmps.push(d); return d; };

const NOW = 1_800_000_000_000;
const MIN = 60000;
const ACCT = 'a1b2c3d4-0000-0000-0000-000000000000';
const OTHER = 'ffffeeee-1111';
const sid = (n) => `local_${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;
const cid = (n) => `cli_${n}`;
// a record in this account that was on Remote Control
const mk = (n, extra = {}, top = {}) => ({
  id: sid(n), cli: cid(n), activity: NOW - n * MIN, here: true,
  rec: { sessionId: sid(n), cliSessionId: cid(n), bridgeSessionIds: ['x'], ...extra }, ...top,
});
const links = (ids) => (c) => (ids.includes(c) ? 'link-id-secret' : '');
const base = (o = {}) => ({ eligible, start: 1000, acct: ACCT, now: NOW, recs: [], live: new Set(), lastLink: links([]), claimExists: false, ...o });

/* ---- file ---- */

test('file: missing, corrupt, wrong shape = missing; write round-trips', () => {
  const d = tmp(), f = join(d, 'rc-owed.json');
  assert.equal(readOwed(f), null);
  writeFileSync(f, '{not json');
  assert.equal(readOwed(f), null);
  writeFileSync(f, JSON.stringify({ v: 1, run: {}, owed: [] }));
  assert.equal(readOwed(f), null);
  writeFileSync(f, JSON.stringify({ v: 2 }));
  assert.equal(readOwed(f), null);
  const s = rollOwed(null, base({ claimExists: true })).state;
  writeOwed(f, s);
  assert.deepEqual(readOwed(f), s);
  assert.ok(!readFileSync(f, 'utf8').includes(ACCT.slice(8)), 'only the 8-character prefix is stored');
});

/* ---- roll ---- */

test('A7 the eligible rule is the one passed in (no copy in this module): a rule that refuses everything leaves nothing owed, one that accepts all takes a bare record', () => {
  const recs = [mk(1), { id: sid(2), cli: cid(2), activity: NOW - MIN, here: true, rec: { sessionId: sid(2), cliSessionId: cid(2) } }];
  assert.deepEqual(Object.keys(rollOwed(null, base({ recs, eligible: () => false })).state.owed), []);
  assert.deepEqual(Object.keys(rollOwed(null, base({ recs, eligible: () => true })).state.owed).sort(), [sid(1), sid(2)]);
  assert.throws(() => rollOwed(null, base({ recs, eligible: undefined })), /eligible/);
});


test('first run: file missing, claim absent = "first" fill (eligible, recent, no live CLI); claim present = empty and silent', () => {
  const recs = [mk(1), mk(2), mk(3, { isArchived: true }), { ...mk(4), activity: NOW - 5 * 86400000 }, mk(5)];
  const r = rollOwed(null, base({ recs, live: new Set([cid(5)]) }));
  assert.deepEqual(Object.keys(r.state.owed).sort(), [sid(1), sid(2)]);
  assert.equal(r.state.owed[sid(1)].why, 'first');
  assert.equal(r.silentClaim, false);
  const q = rollOwed(null, base({ recs, claimExists: true }));
  assert.deepEqual(q.state.owed, {});
  assert.equal(q.silentClaim, true);
  assert.equal(rollOwed(null, base({ recs, live: null })).state, null, 'unknown process list: no first fill');
});

test('roll after a restart and after a switch; idempotent; entries kept; why', () => {
  let s = rollOwed(null, base({ claimExists: true })).state;
  s = recordSnapshot(s, base({ recs: [mk(1), mk(2)], live: new Set([cid(1), cid(2)]), lastLink: links([cid(1), cid(2)]) })).state;
  const r1 = rollOwed(s, base({ start: 2000, now: NOW + MIN }));
  assert.equal(r1.rolled, true);
  assert.deepEqual(Object.keys(r1.state.owed).sort(), [sid(1), sid(2)]);
  assert.equal(r1.state.owed[sid(1)].why, 'restart');
  assert.deepEqual(r1.state.run, { start: 2000, acct: ACCT.slice(0, 8), since: NOW + MIN });
  const again = rollOwed(r1.state, base({ start: 2000, now: NOW + 2 * MIN }));
  assert.equal(again.rolled, false);
  assert.deepEqual(again.state, r1.state);
  // switch: same start, new account
  let t = recordSnapshot(r1.state, base({ start: 2000, now: NOW + 3 * MIN, recs: [mk(1), mk(3)], live: new Set([cid(3)]), lastLink: links([cid(3)]) })).state;
  const r2 = rollOwed(t, base({ start: 2000, acct: OTHER + 'zzzz', now: NOW + 4 * MIN }));
  assert.equal(r2.state.owed[sid(3)].why, 'switch');
  assert.ok(r2.state.owed[sid(1)], 'older entries stay');
  assert.equal(r2.state.run.acct, OTHER.slice(0, 8));
});

test('roll: a new event resets gaveUp and tries', () => {
  let s = rollOwed(null, base({ claimExists: true })).state;
  s.owed[sid(1)] = { since: NOW, lastSent: NOW, tries: 3, why: 'restart', gaveUp: true };
  const r = rollOwed(s, base({ start: 9999 }));
  assert.deepEqual([r.state.owed[sid(1)].gaveUp, r.state.owed[sid(1)].tries], [false, 0]);
});

test('roll: no snapshot in that run = eligible records with activity since run.since', () => {
  const s = rollOwed(null, base({ claimExists: true, now: NOW })).state;
  const recs = [{ ...mk(1), activity: NOW + MIN }, { ...mk(2), activity: NOW - MIN }];
  const r = rollOwed(s, base({ start: 3000, now: NOW + 5 * MIN, recs }));
  assert.deepEqual(Object.keys(r.state.owed), [sid(1)]);
});

test('roll: not signed in does nothing', () => {
  const s = rollOwed(null, base({ claimExists: true })).state;
  const r = rollOwed(s, base({ start: 5, acct: '' }));
  assert.equal(r.changed, false);
  assert.deepEqual(r.state, s);
});

/* ---- snapshot ---- */

test('snapshot: connected = eligible + live CLI + non-empty last link; previous kept', () => {
  const recs = [mk(1), mk(2), mk(3), mk(4, { remoteControlUserEnabled: false })];
  const live = new Set([cid(1), cid(2), cid(4)]);
  let s = rollOwed(null, base({ claimExists: true })).state;
  s = recordSnapshot(s, base({ recs, live, lastLink: links([cid(1), cid(4)]) })).state;
  assert.deepEqual(s.seen.ids, [sid(1)]);
  s = recordSnapshot(s, base({ now: NOW + MIN, recs, live, lastLink: links([cid(1), cid(2)]) })).state;
  assert.deepEqual(s.seen.ids, [sid(1), sid(2)]);
  assert.deepEqual(s.seen.prevIds, [sid(1)]);
  assert.equal(s.seen.prevAt, NOW);
});

test('snapshot: unknown process list writes no snapshot and drops nothing', () => {
  let s = rollOwed(null, base({ claimExists: true })).state;
  s.owed[sid(1)] = { since: NOW, lastSent: null, tries: 0, why: 'restart', gaveUp: false };
  const r = recordSnapshot(s, base({ live: null, recs: [mk(1, { isArchived: true })] }));
  assert.deepEqual(r.state, s);
  assert.deepEqual(r.dropped, []);
});

test('snapshot after a stop does not erase the last good one (rolls first)', () => {
  let s = rollOwed(null, base({ claimExists: true })).state;
  s = recordSnapshot(s, base({ recs: [mk(1), mk(2)], live: new Set([cid(1), cid(2)]), lastLink: links([cid(1), cid(2)]) })).state;
  // the app stops; the next run takes an empty snapshot straight away (nothing live)
  const r = recordSnapshot(s, base({ start: 2000, now: NOW + 3 * MIN, recs: [mk(1), mk(2)], live: new Set(), lastLink: links([]) }));
  assert.deepEqual(Object.keys(r.state.owed).sort(), [sid(1), sid(2)]);
  assert.deepEqual(r.state.seen.ids, []);
  assert.equal(r.rolled, true);
});

test('15-minute union: a stop already under way at the last snapshot', () => {
  const live = (n) => ({ recs: [mk(1), mk(2)], live: new Set([cid(1), cid(2)].slice(0, n)), lastLink: links([cid(1), cid(2)]) });
  let s = rollOwed(null, base({ claimExists: true })).state;
  s = recordSnapshot(s, base({ now: NOW, ...live(2) })).state;                 // both connected
  s = recordSnapshot(s, base({ now: NOW + 10 * MIN, ...live(0) })).state;       // stop under way: nothing live
  assert.deepEqual(s.seen.ids, []);
  const r = rollOwed(s, base({ start: 2000, now: NOW + 11 * MIN }));
  assert.deepEqual(Object.keys(r.state.owed).sort(), [sid(1), sid(2)]);
  // too old a previous snapshot is not added
  let t = rollOwed(null, base({ claimExists: true })).state;
  t = recordSnapshot(t, base({ now: NOW, ...live(2) })).state;
  t = recordSnapshot(t, base({ now: NOW + 20 * MIN, ...live(0) })).state;
  assert.deepEqual(rollOwed(t, base({ start: 2000, now: NOW + 21 * MIN })).state.owed, {});
});

/* ---- drop ---- */

const owedOf = (ids, extra = {}) => {
  const s = rollOwed(null, base({ claimExists: true })).state;
  for (const n of ids) s.owed[sid(n)] = { since: NOW, lastSent: null, tries: 0, why: 'restart', gaveUp: false, ...extra };
  return s;
};

test('entry survives 30 days; nothing ages out', () => {
  const s = owedOf([1]);
  const r = dropOwed(s, base({ now: NOW + 30 * 86400000, recs: [mk(1)], live: new Set() }));
  assert.ok(r.state.owed[sid(1)]);
  assert.equal(pickBatch(r.state, base({ now: NOW + 30 * 86400000, recs: [mk(1)], freeMem: 20 * GB, wakeMax: 4 })).ids[0], sid(1));
});

test('drop: back, archived, scheduled, cloud, off by hand, gone', () => {
  const s = owedOf([1, 2, 3, 4, 5, 6, 7]);
  const recs = [mk(1), mk(2, { isArchived: true }), mk(3, { scheduledTaskId: 't' }), mk(4, { movedToCloud: true }),
    mk(5, { remoteControlUserEnabled: false }), mk(7)];
  const r = dropOwed(s, base({ recs, live: new Set([cid(1)]), lastLink: links([cid(1)]) }));
  assert.deepEqual(Object.fromEntries(r.dropped.map((d) => [d.id, d.why])), {
    [sid(1)]: 'back', [sid(2)]: 'archived', [sid(3)]: 'scheduled', [sid(4)]: 'cloud', [sid(5)]: 'off', [sid(6)]: 'gone',
  });
  assert.deepEqual(Object.keys(r.state.owed), [sid(7)]);
});

test('drop: live CLI without a link is not back; unknown process list drops nothing', () => {
  const s = owedOf([1]);
  assert.ok(dropOwed(s, base({ recs: [mk(1)], live: new Set([cid(1)]), lastLink: links([]) })).state.owed[sid(1)]);
  const u = dropOwed(s, base({ recs: [], live: null }));
  assert.ok(u.state.owed[sid(1)]);
});

test('trim hold: a held chat is not sent for 60 minutes from the first hold, then it is; a released one is sent at once; a repair starts over', () => {
  const recs = [mk(1), mk(2)];
  const hold = (c) => c === cid(1);
  const pick = (s, o = {}) => pickBatch(s, base({ recs, live: new Set(), freeMem: 20 * GB, wakeMax: 4, hold, ...o }));
  const first = pick(owedOf([1, 2]));
  assert.deepEqual(first.ids, [sid(2)]);
  assert.equal(first.state.owed[sid(1)].holdSince, NOW);
  assert.equal(first.state.owed[sid(1)].tries, 0, 'a held chat spends no try');
  assert.ok(!pick(first.state, { now: NOW + 59 * MIN }).ids.includes(sid(1)));
  assert.ok(pick(first.state, { now: NOW + 60 * MIN }).ids.includes(sid(1)));
  assert.ok(pick(first.state, { now: NOW + 11 * MIN, hold: () => false }).ids.includes(sid(1)), 'trimmed: released at once');
  assert.equal(addOwed(first.state, sid(1), { now: NOW }).owed[sid(1)].holdSince, undefined);
});

test('kept, never sent, when the chat exists only under another account', () => {
  const s = owedOf([1]);
  const recs = [mk(1, {}, { here: false })];
  assert.ok(dropOwed(s, base({ recs, live: new Set() })).state.owed[sid(1)]);
  const p = pickBatch(s, base({ recs, live: new Set(), freeMem: 20 * GB, wakeMax: 4 }));
  assert.deepEqual(p.ids, []);
  assert.ok(p.state.owed[sid(1)]);
});

test('back, then off again in the same run: not owed', () => {
  let s = rollOwed(null, base({ claimExists: true })).state;
  const recs = [mk(1)];
  s = recordSnapshot(s, base({ recs, live: new Set([cid(1)]), lastLink: links([cid(1)]) })).state;
  s = recordSnapshot(s, base({ now: NOW + MIN, recs, live: new Set([cid(1)]), lastLink: links([]) })).state;   // went off by hand, still running
  assert.deepEqual(s.owed, {});
  const r = rollOwed(s, base({ start: 2000, now: NOW + 2 * MIN, recs }));
  // seen at the second snapshot was empty; prev (first) is within 15 min, so a stop right now would own it: the design accepts that gap
  assert.ok(r.state);
});

test('back after being owed leaves the list at the next snapshot', () => {
  const s = owedOf([1, 2]);
  const r = recordSnapshot(s, base({ recs: [mk(1), mk(2)], live: new Set([cid(1)]), lastLink: links([cid(1)]) }));
  assert.deepEqual(Object.keys(r.state.owed), [sid(2)]);
  assert.deepEqual(r.dropped, [{ id: sid(1), why: 'back' }]);
});

/* ---- batch ---- */

const many = (n) => Array.from({ length: n }, (_, i) => mk(i + 1));
const pickArgs = (n, o = {}) => base({ recs: many(n), live: new Set(), freeMem: 24 * GB, wakeMax: 4, ...o });

test('batchSize formula (A2): no fixed 10', () => {
  assert.equal(batchSize(5.9 * GB, 60), 0);
  assert.equal(batchSize(6 * GB, 60), 1);
  assert.equal(batchSize(6 * GB + 250 * MB * 3, 60), 3);
  assert.equal(batchSize(24 * GB, 60), 60);
  assert.equal(batchSize(24 * GB, 4), 4);
  assert.equal(batchSize(7 * GB, 60), 4);
});

test('A2: 59 owed, plenty of memory, wakeMax 60 = all in one batch', () => {
  const s = owedOf(Array.from({ length: 59 }, (_, i) => i + 1));
  const r = pickBatch(s, pickArgs(59, { wakeMax: 60 }));
  assert.equal(r.ids.length, 59);
  assert.equal(new Set(r.ids).size, 59);
  assert.equal(r.state.runs, 1);
});

test('A2: wakeMax 4 = 4 at a time, nothing lost', () => {
  let s = owedOf(Array.from({ length: 59 }, (_, i) => i + 1));
  const seen = new Set();
  let now = NOW, batches = 0;
  const back = new Set();
  for (let i = 0; i < 30; i++) {
    const r = pickBatch(s, pickArgs(59, { now, live: back, lastLink: links([...back].map((i) => cid(Number(i.slice(6, 14))))) }));
    s = r.state;
    if (!r.ids.length) break;
    for (const id of r.ids) back.add(cid(Number(id.slice(6, 14))));
    assert.ok(r.ids.length <= 4);
    for (const id of r.ids) { assert.ok(!seen.has(id), 'no chat twice'); seen.add(id); }
    batches++;
    now += GAP_MS + 1;
  }
  assert.equal(seen.size, 59);
  assert.equal(batches, 15);
});

test('batch 10 of 23, then 10, then 3 (when memory allows 10)', () => {
  let s = owedOf(Array.from({ length: 23 }, (_, i) => i + 1));
  const free = 6 * GB + 10 * 250 * MB;
  const sizes = [];
  const back = new Set();
  let now = NOW;
  for (let i = 0; i < 4; i++) {
    const r = pickBatch(s, pickArgs(23, { now, wakeMax: 60, freeMem: free, live: back, lastLink: links([...back]) }));
    s = r.state; if (!r.ids.length) break; sizes.push(r.ids.length); for (const id of r.ids) back.add(cid(Number(id.slice(6, 14)))); now += GAP_MS + 1;
  }
  assert.deepEqual(sizes, [10, 10, 3]);
});

test('10-minute gap: a sent chat is not due again before it, nor a second batch; tries counted', () => {
  let s = owedOf([1]);
  const r1 = pickBatch(s, pickArgs(1));
  assert.deepEqual(r1.ids, [sid(1)]);
  assert.equal(r1.state.owed[sid(1)].tries, 1);
  assert.equal(hasDue(r1.state, NOW + 5 * MIN), false);
  assert.deepEqual(pickBatch(r1.state, pickArgs(1, { now: NOW + 9 * MIN })).ids, []);
  assert.deepEqual(pickBatch(r1.state, pickArgs(1, { now: NOW + 10 * MIN + 1 })).ids, [sid(1)]);
});

test('order: Remote Control flag first, then newest activity; prompting chat and live chats left out', () => {
  const s = owedOf([1, 2, 3, 4, 5]);
  const recs = [
    mk(1, {}, { activity: 500 }), mk(2, { remoteControlUserEnabled: true }, { activity: 100 }),
    mk(3, { remoteControlUserEnabled: true }, { activity: 300 }), mk(4, {}, { activity: 900 }), mk(5, {}, { activity: 950 }),
  ];
  const r = pickBatch(s, base({ recs, live: new Set([cid(4)]), freeMem: 24 * GB, wakeMax: 60, promptId: sid(5) }));
  assert.deepEqual(r.ids, [sid(3), sid(2), sid(1)]);
});

test('under 6 GB free = skip: no ids, no tries, state says so, one log line', () => {
  const s = owedOf([1]);
  const lines = [];
  const r = pickBatch(s, pickArgs(1, { freeMem: 5 * GB, log: (l) => lines.push(l) }));
  assert.deepEqual(r.ids, []);
  assert.equal(r.skipped, 'memory');
  assert.deepEqual(r.state.lastSkip, { at: NOW, why: 'memory', freeMb: 5 * 1024 });
  assert.equal(r.state.nextAt, NOW + GAP_MS);
  assert.equal(r.state.owed[sid(1)].tries, 0);
  assert.equal(r.state.runs, 0);
  assert.equal(lines.length, 1);
  assert.ok(!lines[0].includes(ACCT), 'no full account id in logs');
  assert.deepEqual(owedCounts(r.state).lastSkip, r.state.lastSkip);
});

test('unknown process list: no batch, no change', () => {
  const s = owedOf([1]);
  const r = pickBatch(s, pickArgs(1, { live: null }));
  assert.deepEqual(r.ids, []);
  assert.deepEqual(r.state, s);
});

test('three tries, then gaveUp (logged once); a new event resets', () => {
  let s = owedOf([1]);
  const lines = [];
  let now = NOW;
  for (let i = 0; i < 3; i++) { const r = pickBatch(s, pickArgs(1, { now, log: (l) => lines.push(l) })); assert.deepEqual(r.ids, [sid(1)]); s = r.state; now += GAP_MS + 1; }
  assert.equal(s.owed[sid(1)].tries, 3);
  const r4 = pickBatch(s, pickArgs(1, { now, log: (l) => lines.push(l) }));
  assert.deepEqual(r4.ids, []);
  assert.deepEqual(r4.gaveUp, [sid(1)]);
  assert.equal(r4.state.owed[sid(1)].gaveUp, true);
  assert.equal(lines.length, 1);
  assert.deepEqual(owedCounts(r4.state), { waiting: 0, gaveUp: 1, lastSkip: null });
  assert.equal(hasDue(r4.state, now + 99 * MIN), false);
  const again = pickBatch(r4.state, pickArgs(1, { now: now + 20 * MIN, log: (l) => lines.push(l) }));
  assert.equal(lines.length, 1, 'logged once');
  assert.deepEqual(again.ids, []);
  const rolled = rollOwed(r4.state, base({ start: 7777, now: now + 30 * MIN })).state;
  assert.deepEqual(pickBatch(rolled, pickArgs(1, { now: now + 31 * MIN })).ids, [sid(1)]);
});

test('giveBack: ids not sent after all get the try back; nextAt moves on', () => {
  const s = owedOf([1, 2]);
  const r = pickBatch(s, pickArgs(2));
  const g = giveBack(r.state, [sid(2)], { now: NOW });
  assert.deepEqual([g.owed[sid(2)].tries, g.owed[sid(2)].lastSent], [0, null]);
  assert.equal(g.owed[sid(1)].tries, 1);
  assert.equal(g.nextAt, NOW + GAP_MS);
  assert.ok(pickBatch(g, pickArgs(2, { now: NOW + GAP_MS + 1 })).ids.includes(sid(2)));
  assert.equal(hasDue(g, NOW + 5 * MIN), false, "gap holds");
});

test('addOwed: one chat as owed ("repair"); existing entry gets a new chance; works without a file', () => {
  const a = addOwed(null, sid(1), { now: NOW, start: 1000, acct: ACCT });
  assert.equal(a.owed[sid(1)].why, 'repair');
  assert.equal(a.run.acct, ACCT.slice(0, 8));
  const g = structuredClone(a); g.owed[sid(1)].gaveUp = true; g.owed[sid(1)].tries = 3;
  const b = addOwed(g, sid(1), { now: NOW });
  assert.deepEqual([b.owed[sid(1)].gaveUp, b.owed[sid(1)].tries], [false, 0]);
});

test('counts: waiting, given up, last skip; none for a missing state', () => {
  assert.deepEqual(owedCounts(null), { waiting: 0, gaveUp: 0, lastSkip: null });
  const s = owedOf([1, 2, 3]);
  s.owed[sid(3)].gaveUp = true;
  assert.deepEqual(owedCounts(s), { waiting: 2, gaveUp: 1, lastSkip: null });
});

test('inputs are not changed; state holds no link ids', () => {
  const s = owedOf([1]);
  const copy = structuredClone(s);
  const recs = [mk(1)];
  pickBatch(s, pickArgs(1));
  recordSnapshot(s, base({ recs, live: new Set([cid(1)]), lastLink: links([cid(1)]) }));
  assert.deepEqual(s, copy);
  const snap = recordSnapshot(s, base({ recs, live: new Set([cid(1)]), lastLink: links([cid(1)]) })).state;
  assert.ok(!JSON.stringify(snap).includes('link-id-secret'));
});

test('clock back: a nextAt further away than one gap is not trusted, the list is due again; a normal gap still holds', () => {
  const s = { v: 1, run: { start: 1, acct: 'a1b2c3d4', since: NOW }, seen: { at: null, ids: [], prevAt: null, prevIds: [] }, owed: { [sid(1)]: { since: NOW, lastSent: null, tries: 0, why: 'x', gaveUp: false } }, runs: 1, nextAt: NOW + 5 * MIN, lastSkip: null };
  assert.equal(hasDue(s, NOW), false, 'inside the gap');
  assert.equal(hasDue(s, NOW + 6 * MIN), true, 'after the gap');
  const far = { ...s, nextAt: NOW + 3 * 86400000 };   // written while the clock was ahead; the clock went back
  assert.equal(hasDue(far, NOW), true, 'more than one gap away: due');
  assert.equal(hasDue({ ...s, nextAt: NOW + GAP_MS }, NOW), false, 'exactly one gap: still quiet');
});

/* ---- final round: a chat the hook cannot prepare (over its size cap) ---- */

test('T1 a chat given back for its size does not count until the waiter has had its chance; then it counts, three tries, and it is given up', () => {
  const s0 = owedOf([1]);
  let t = NOW;
  const send = (st) => { const p = pickBatch(st, pickArgs(1, { now: t })); return p; };
  let p = send(s0);
  assert.deepEqual(p.ids, [sid(1)]);
  let st = giveBack(p.state, [sid(1)], { now: t, size: [sid(1)] });
  assert.equal(st.owed[sid(1)].tries, 0, 'the waiter has not looked yet: no counted try');
  assert.ok(st.owed[sid(1)].big, 'remembered as a chat the hook cannot do');
  // the waiter's pass has looked at it and did not clear it
  const noted = noteWaiterChance(st, [sid(1)], { now: t + MIN });
  assert.ok(noted.owed[sid(1)].big.waiterAt);
  st = noted;
  for (let round = 1; round <= 3; round++) {
    t += 11 * MIN;
    p = send(st);
    assert.deepEqual(p.ids, [sid(1)], `round ${round}: still picked`);
    st = giveBack(p.state, [sid(1)], { now: t, size: [sid(1)] });
    assert.equal(st.owed[sid(1)].tries, round, `round ${round}: counted`);
  }
  t += 11 * MIN;
  p = send(st);
  assert.deepEqual(p.ids, [], 'three counted tries: given up');
  assert.deepEqual(p.gaveUp, [sid(1)]);
  assert.equal(p.state.owed[sid(1)].gaveUp, true);
});

test('T1 without a waiter the try counts anyway after the patience time (the chat never stays for good without a counted try)', () => {
  let st = pickBatch(owedOf([1]), pickArgs(1)).state;
  st = giveBack(st, [sid(1)], { now: NOW, size: [sid(1)] });
  assert.equal(st.owed[sid(1)].tries, 0);
  const p = pickBatch(st, pickArgs(1, { now: NOW + 31 * MIN }));
  assert.deepEqual(p.ids, [sid(1)]);
  const again = giveBack(p.state, [sid(1)], { now: NOW + 31 * MIN, size: [sid(1)] });
  assert.equal(again.owed[sid(1)].tries, 1, 'counted: no waiter chance recorded, but the patience time is over');
});

test('T1 a time-budget or unknown give-back (not size) never counts and never marks the chat', () => {
  const p = pickBatch(owedOf([1]), pickArgs(1));
  const g = giveBack(p.state, [sid(1)], { now: NOW });
  assert.equal(g.owed[sid(1)].tries, 0);
  assert.equal(g.owed[sid(1)].big, undefined);
});

test('T1 chats the hook cannot do take no place from chats it can: they come after the others in the batch', () => {
  const s = owedOf([1, 2, 3, 4, 5]);
  for (const i of [1, 2, 3, 4]) s.owed[sid(i)].big = { at: NOW - MIN, waiterAt: null };
  const p = pickBatch(s, pickArgs(5, { wakeMax: 1 }));
  assert.deepEqual(p.ids, [sid(5)], 'chat 5 has the oldest activity, but it is the only one the hook can do: it goes first');
  const q = pickBatch(s, pickArgs(5, { wakeMax: 4 }));
  assert.equal(q.ids[0], sid(5));
  assert.equal(q.ids.length, 4);
});

test('T1 a new run (restart or switch) and addOwed give a big chat a fresh start; the waiter note is idempotent and changes nothing else', () => {
  let s = owedOf([1]);
  s.owed[sid(1)].big = { at: NOW, waiterAt: null };
  const rolled = rollOwed(s, base({ start: 2000, now: NOW + MIN })).state;
  assert.equal(rolled.owed[sid(1)].big, undefined);
  assert.equal(addOwed(s, sid(1), { now: NOW }).owed[sid(1)].big, undefined);
  const a = noteWaiterChance(s, [sid(1), sid(9)], { now: NOW + MIN });
  assert.equal(a.owed[sid(1)].big.waiterAt, NOW + MIN);
  assert.equal(noteWaiterChance(a, [sid(1)], { now: NOW + 2 * MIN }), null, 'noted once: the first chance stays, nothing to write');
  assert.equal(noteWaiterChance(owedOf([1]), [sid(1)], { now: NOW }), null, 'no big chat: nothing to note');
});
