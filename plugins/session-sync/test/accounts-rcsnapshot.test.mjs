/**
 * 0.13.0: the waiter's owed-list snapshot and trim step (liveStep in lib/accounts/waiter.mjs). Synthetic stores in temp folders; the process list,
 * the live relink and the trim step are injected, so nothing here starts PowerShell or touches a real chat.
 */
import './sandbox-env.mjs';   // must stay the first import (guard: sandbox.test.mjs)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, existsSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { makeRoot, addFolder, putRecord, uuid, setMtime } from './fixtures/store.mjs';
import { RC_DEFAULTS } from '../lib/accounts/rcrestore.mjs';
import { acquireLock } from '../lib/lock.mjs';
import { snapshotChanged } from '../lib/accounts/rcowed.mjs';

const ME = '00000000-0000-4000-8000-0000000000a1';
const ORG = uuid('f', 1);
const NOW = Date.parse('2026-11-18T15:00:00Z');
const iso = (ms) => new Date(ms).toISOString();
const keyOf = (n) => `C:\\synthetic\\project-${n}`.replace(/[^a-zA-Z0-9]/g, '-');
const cli = (n) => uuid('d', n);
const sid = (n) => `local_${uuid('c', n)}`;
const RC = { ...RC_DEFAULTS, enabled: true, days: 3, liveRelink: 'idle-only' };

function world() {
  const r = makeRoot('snap');
  writeFileSync(join(r.userData, 'config.json'), JSON.stringify({ lastKnownAccountUuid: ME }));
  writeFileSync(join(r.userData, 'lockfile'), '');          // the app runs: lockStartedAtMs reads this marker's birth time
  const projects = join(r.root, 'projects');
  mkdirSync(projects, { recursive: true });
  const folder = addFolder(r.store, ME, ORG);
  r.ctx.platform = 'win32';
  r.ctx.rcLog = null;
  r.ctx.setNow(NOW);
  return { ...r, projects, folder };
}

/** A chat with a record (RC on) and a transcript whose last link row is `link` ('' = a clear row). */
function chat(w, n, { link = 'cse_a', rec = {} } = {}) {
  putRecord(w.folder.path, n, { lastActivityAt: iso(NOW - 3600_000), title: `Chat ${n}`, remoteControlUserEnabled: true, bridgeSessionIds: [`session_${n}`], ...rec });
  mkdirSync(join(w.projects, keyOf(n)), { recursive: true });
  const tp = join(w.projects, keyOf(n), `${cli(n)}.jsonl`);
  writeFileSync(tp, [
    JSON.stringify({ type: 'user', timestamp: iso(NOW - 7200_000), message: 'hello' }),
    JSON.stringify({ type: 'bridge-session', sessionId: cli(n), bridgeSessionId: link, lastSequenceNum: 7 }),
    JSON.stringify({ type: 'assistant', timestamp: iso(NOW - 3600_000), message: 'hi' }),
  ].join('\n') + '\n');
  setMtime(tp, NOW - 3600_000);
}

const owedOf = (w) => { try { return JSON.parse(readFileSync(join(w.acc, 'rc-owed.json'), 'utf8')); } catch { return null; } };

/** One watcher run (an injected clock), the app running, the relink and the trim step replaced by recorders. */
async function run({ setup, relink, liveCliIds, rcTrim, trimStepFn, steps = 30, extra = {}, after } = {}) {
  const { runWaiter } = await import('../lib/accounts/waiter.mjs');
  const { emptyState, saveState, resetMutations } = await import('../lib/accounts/state.mjs');
  const w = world();
  await setup?.(w);
  const appFile = join(w.root, 'app.json');
  writeFileSync(appFile, JSON.stringify({ running: true, signedIn: ME, startedAtMs: 1 }));
  process.env.SESSION_SYNC_TEST_APP_STATE = appFile;
  saveState(w.ctx, emptyState(w.store));
  const logs = []; let t = 0; let sleeps = 0;
  const calls = { relink: 0, list: 0 };
  try {
    await runWaiter(w.ctx, {
      watchLockfile: false, gapMs: 150, pollMs: 1, probeEveryMs: 1, watch: true, reason: 'watch', notify: () => {},
      clock: () => (t += 100), sleep: async () => { if (++sleeps >= steps) { try { unlinkSync(join(w.acc, 'waiter.claim')); } catch { /* gone */ } } },
      rcRestore: RC, rcTrim, trimStepFn, rcOpts: { projects: w.projects, liveCliIds: liveCliIds ? () => { calls.list++; return liveCliIds(); } : undefined },
      liveEveryMs: 100, log: (l) => logs.push(l), listTree: async () => null,
      liveRelinkFn: async (ctx, o) => { calls.relink++; return relink ? relink(ctx, o, calls.relink) : undefined; }, ...(typeof extra === 'function' ? extra(w) : extra),
    });
    after?.(w);
  } finally { delete process.env.SESSION_SYNC_TEST_APP_STATE; resetMutations(); }
  return { w, logs, calls };
}

const three = (w) => { chat(w, 1, { link: 'cse_a' }); chat(w, 2, { link: '' }); chat(w, 3, { link: 'cse_c' }); };

test('N1 the snapshot records the chats that are eligible, live and have a link, from the pass\'s own process list (no second listing)', async () => {
  const { w, calls } = await run({ setup: three, relink: async () => ({ acct: ME, live: new Set([cli(1), cli(2)]) }) });
  assert.ok(calls.relink >= 2, `passes ${calls.relink}`);
  assert.equal(calls.list, 0, 'the pass listed the processes: no second listing');
  const s = owedOf(w);
  assert.ok(s, 'rc-owed.json was written');
  assert.deepEqual(s.seen.ids, [sid(1)], 'chat 1 (live, linked) only: chat 2 has a clear row, chat 3 has no CLI');
  assert.deepEqual(Object.keys(s.owed), [sid(3)], 'the first fill: an eligible chat with no CLI, active inside the days window');
  assert.equal(s.run.acct, ME.slice(0, 8));
  assert.ok(!JSON.stringify(s).includes('cse_'), 'no link id in the file');
});

test('N2 a pass that read no process list: the step lists once per pass, itself', async () => {
  const { w, calls } = await run({ setup: three, liveCliIds: () => new Set([cli(1)]) });
  assert.equal(calls.list, calls.relink, 'one listing per pass');
  assert.deepEqual(owedOf(w).seen.ids, [sid(1)]);
});

test('N3 an unknown process list writes no snapshot, and the last good one stays byte for byte', async () => {
  const keep = JSON.stringify({ v: 1, run: { start: 5, acct: ME.slice(0, 8), since: 6 }, seen: { at: 7, ids: [sid(9)], prevAt: null, prevIds: [] }, owed: {}, runs: 0, nextAt: 0, lastSkip: null });
  const { w } = await run({ setup: (x) => { three(x); writeFileSync(join(x.acc, 'rc-owed.json'), keep); }, liveCliIds: () => null });
  assert.equal(readFileSync(join(w.acc, 'rc-owed.json'), 'utf8'), keep);
  const ok = await run({ setup: (x) => { three(x); writeFileSync(join(x.acc, 'rc-owed.json'), keep); }, liveCliIds: () => new Set([cli(1)]) });
  assert.notEqual(readFileSync(join(ok.w.acc, 'rc-owed.json'), 'utf8'), keep, 'control: a readable list does rewrite it');
});

test('N4 a busy accounts lock means no snapshot', async () => {
  let held = null;
  try {
    const { w, logs } = await run({ setup: (x) => { three(x); held = acquireLock(join(x.acc, 'accounts.lock'), { ttlMs: 600000 }); assert.ok(held.acquired); }, liveCliIds: () => new Set([cli(1)]) });
    assert.equal(owedOf(w), null);
    assert.ok(logs.some((l) => /snapshot skipped, another pass holds the accounts lock/.test(l)));
  } finally { held?.release?.(); }
});

test('N5 a sign-in that changes during the pass means no snapshot', async () => {
  const flip = async (ctx, _o, i) => { writeFileSync(join(ctx.userData, 'config.json'), JSON.stringify({ lastKnownAccountUuid: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}` })); return { live: new Set([cli(1)]) }; };
  const { w } = await run({ setup: three, relink: flip });
  assert.equal(owedOf(w), null);
  const ctl = await run({ setup: three, relink: async () => ({ acct: ME, live: new Set([cli(1)]) }) });
  assert.ok(owedOf(ctl.w), 'control: the same run with a steady sign-in writes it');
});

test('N6 written only when something changed: a steady list is not rewritten every pass', async () => {
  const times = [];
  const { w, calls } = await run({ setup: three, relink: async (ctx) => { ctx.setNow(NOW + 600_000 * (times.length + 1)); times.push(ctx.now()); return { acct: ME, live: new Set([cli(1)]) }; } });
  assert.ok(calls.relink >= 4, `passes ${calls.relink}`);
  const s = owedOf(w);
  assert.equal(s.seen.at, times[1], 'pass 1 wrote it, pass 2 shifted the previous list; later passes changed nothing and wrote nothing');
  assert.notEqual(s.seen.at, times.at(-1));
});

test('N7 snapshotChanged: the clock alone is no change; another id list, a first snapshot or a shifted previous list is', () => {
  const base = { v: 1, run: { start: 1, acct: 'a', since: 1 }, seen: { at: 5, ids: ['x'], prevAt: 4, prevIds: ['x'] }, owed: {}, runs: 0, nextAt: 0, lastSkip: null };
  const later = { ...base, seen: { at: 9, ids: ['x'], prevAt: 5, prevIds: ['x'] } };
  assert.equal(snapshotChanged(base, later), false);
  assert.equal(snapshotChanged(base, { ...later, seen: { ...later.seen, ids: ['x', 'y'] } }), true);
  assert.equal(snapshotChanged({ ...base, seen: { at: 5, ids: ['x'], prevAt: 3, prevIds: ['x', 'z'] } }, later), true);
  assert.equal(snapshotChanged({ ...base, seen: { at: null, ids: [], prevAt: null, prevIds: [] } }, { ...base, seen: { at: 9, ids: [], prevAt: null, prevIds: [] } }), true);
  assert.equal(snapshotChanged(null, base), true);
});

test('N8 the file missing while this run\'s claim exists (an upgrade inside a running app): the waiter leaves it to the prompt\'s own init', async () => {
  const { lockStartedAtMs } = await import('../lib/accounts/appstate.mjs');
  const { w } = await run({ setup: (x) => { three(x); writeFileSync(join(x.acc, `rc-wake-${lockStartedAtMs(x.ctx)}`), ''); }, liveCliIds: () => new Set([cli(1)]) });
  assert.equal(owedOf(w), null);
});

test('N9 the trim step: off by default, and with the chats repaired in the pass left out', async () => {
  const seen = [];
  const fn = async (_ctx, o) => { seen.push({ appRunning: o.appRunning, enabled: o.settings.enabled, skip: [...(o.skipCli ?? [])] }); return { ran: false, reason: 'none-due' }; };
  const off = await run({ setup: three, trimStepFn: fn, relink: async () => ({ acct: ME, live: new Set([cli(1)]) }) });
  assert.equal(seen.length, 0, 'rcTrim not set: not called');
  await run({ setup: three, rcTrim: { enabled: false, rows: 85000 }, trimStepFn: fn, relink: async () => ({ acct: ME, live: new Set([cli(1)]) }) });
  assert.equal(seen.length, 0, 'rcTrim.enabled false: not called');
  assert.ok(off.calls.relink >= 2);
  const rel = async () => ({ acct: ME, live: new Set([cli(1)]), cleared: [{ id: sid(1), cliSessionId: cli(1) }], bounced: [{ id: sid(2), cliSessionId: cli(2) }], hidden: [{ id: sid(3), cliSessionId: cli(3).toUpperCase() }] });
  await run({ setup: three, rcTrim: { enabled: true, rows: 85000 }, trimStepFn: fn, relink: rel });
  assert.ok(seen.length >= 2, `called ${seen.length} times`);
  assert.equal(seen[0].appRunning, true);
  assert.deepEqual(seen[0].skip.sort(), [cli(1), cli(2), cli(3)].sort(), 'the chats this pass cleared, bounced or hid are left out');
});

test('N10 a throw in the snapshot does not skip the trim step; a throw in the trim step does not skip the next snapshot; the waiter goes on', async () => {
  let trims = 0;
  const a = await run({ setup: three, rcTrim: { enabled: true, rows: 85000 }, trimStepFn: async () => { trims++; return { ran: false }; }, liveCliIds: () => { throw new Error('boom list'); } });
  assert.ok(trims >= 2, `trim called ${trims} times although the snapshot threw`);
  assert.ok(a.logs.some((l) => /owed-list snapshot failed: boom list/.test(l)));
  const b = await run({ setup: three, rcTrim: { enabled: true, rows: 85000 }, trimStepFn: async () => { throw new Error('boom trim'); }, relink: async () => ({ acct: ME, live: new Set([cli(1)]) }) });
  assert.ok(b.logs.some((l) => /trim step failed: boom trim/.test(l)));
  assert.ok(b.calls.relink >= 2, 'the loop went on after the throw');
  assert.deepEqual(owedOf(b.w).seen.ids, [sid(1)], 'the snapshot was written before the trim step threw');
});

test('N11 the file stays free of titles and link ids (only 8-character account prefixes and local ids)', async () => {
  const { w } = await run({ setup: three, relink: async () => ({ acct: ME, live: new Set([cli(1)]) }) });
  const text = readFileSync(join(w.acc, 'rc-owed.json'), 'utf8');
  assert.ok(!/Chat \d/.test(text) && !text.includes('cse_'));
  assert.ok(existsSync(join(w.acc, 'rc-owed.json')));
});

/* ---- final round, T1: the ordinary pass also covers the owed chats, whatever their age; the waiter's chance is noted ---- */

const owedFileOf = async (w, owed) => {
  const { lockStartedAtMs } = await import('../lib/accounts/appstate.mjs');
  const start = lockStartedAtMs(w.ctx);
  const s = { v: 1, run: { start, acct: ME.slice(0, 8), since: NOW }, seen: { at: null, ids: [], prevAt: null, prevIds: [] }, owed: {}, runs: 1, nextAt: 0, lastSkip: null };
  for (const [id, e] of Object.entries(owed)) s.owed[id] = { since: NOW, lastSent: null, tries: 0, why: 'restart', gaveUp: false, ...e };
  writeFileSync(join(w.acc, 'rc-owed.json'), JSON.stringify(s));
};

test('T1a the ordinary pass passes the ids in rc-owed.json (not the given-up ones) as alsoIds', async () => {
  const seen = [];
  await run({
    setup: async (w) => { three(w); await owedFileOf(w, { [sid(7)]: {}, [sid(8)]: { gaveUp: true, tries: 3 } }); },
    relink: async (_c, o) => { seen.push(o); return { acct: ME, live: new Set([cli(1)]) }; }, steps: 6,
  }).catch(() => {});
  const first = seen.find((o) => !o.all);
  assert.ok(first, 'an ordinary pass ran');
  assert.deepEqual([...(first.alsoIds ?? [])], [sid(7)]);
});

test('T1b the waiter notes its chance on a big chat once its pass has looked at it (ran, not unknown, not quiet or mid-turn); not before', async () => {
  const mark = (w) => owedOf(w).owed[sid(7)]?.big;
  const big = { at: NOW - 60_000, waiterAt: null };
  const go = (relink) => run({
    setup: async (w) => { three(w); chat(w, 7, { link: "" }); await owedFileOf(w, { [sid(7)]: { big } }); }, relink, steps: 6,
  });
  const ok = await go(async () => ({ ran: true, acct: ME, live: new Set([cli(1)]), sessions: [] }));
  assert.ok(mark(ok.w)?.waiterAt, 'looked at: the chance is noted');
  const quiet = await go(async () => ({ ran: true, acct: ME, live: new Set([cli(1)]), sessions: [{ id: sid(7), outcome: 'quiet' }] }));
  assert.equal(mark(quiet.w)?.waiterAt ?? null, null, 'a chat left alone for being too fresh has not had its chance');
  const unknown = await go(async () => ({ ran: true, acct: ME, live: new Set([cli(1)]), unknown: 1, sessions: [{ id: sid(7), outcome: 'unknown' }] }));
  assert.equal(mark(unknown.w)?.waiterAt ?? null, null);
  const locked = await go(async () => ({ ran: false, reason: 'locked', acct: ME, live: new Set([cli(1)]) }));
  assert.equal(mark(locked.w)?.waiterAt ?? null, null, 'a pass that did not run');
});

test('R3 trim at quit: a pass refused because a process is live or unknown is asked again while the app stays closed, for 10 minutes at most', async () => {
  const go = async ({ refusals, tickMs = null }) => {
    const calls = []; let n = 0; let skew = 0;
    const answers = ['claude-alive', 'claude-unknown', 'unknown-processes'];
    await run({
      setup: three, rcTrim: { enabled: true, rows: 85000, trimAtQuit: true }, trimStepFn: async () => ({ ran: false }), relink: async () => ({ acct: ME, live: new Set() }), liveCliIds: () => new Set(), steps: 60,
      extra: (w) => {
        let t = 0;
        return {
          clock: () => (t += 100) + skew,   // the waiter's loop clock, jumped ahead to reach the retry bound
          trimAtQuitFn: async (_ctx, o) => { calls.push({ at: n, back: o.appRunning() }); return calls.length <= refusals ? { ran: false, reason: answers[(calls.length - 1) % 3], results: [] } : { ran: true, results: [] }; },
          sleep: async () => {
            n++;
            if (tickMs && calls.length) skew += tickMs;
            if (n === 5) writeFileSync(process.env.SESSION_SYNC_TEST_APP_STATE, JSON.stringify({ running: false, signedIn: ME }));
            if (n >= 60) { try { unlinkSync(join(w.acc, 'waiter.claim')); } catch { /* gone */ } }
          },
        };
      },
    });
    return calls;
  };
  const retried = await go({ refusals: 3 });
  assert.equal(retried.length, 4, 'three refusals, then the pass runs and the stop is settled');
  assert.ok(retried.every((c) => !c.back && c.at >= 5), 'never while the app runs');
  const bounded = await go({ refusals: 1000, tickMs: 4 * 60_000 });
  assert.equal(bounded.length, 3, 'asked at 0, 4 and 8 minutes, not after 10');
});

test('N12 trim at quit: once per stop, only with rcTrim.trimAtQuit, and only after the app has quit', async () => {
  const go = async (trimAtQuit) => {
    const calls = []; let n = 0;
    await run({
      setup: three, rcTrim: { enabled: true, rows: 85000, trimAtQuit }, trimStepFn: async () => ({ ran: false }), relink: async () => ({ acct: ME, live: new Set() }), liveCliIds: () => new Set(), steps: 60,
      extra: (w) => ({
        trimAtQuitFn: async (_ctx, o) => { calls.push({ at: n, back: o.appRunning() }); return { ran: true, results: [] }; },
        sleep: async () => {
          n++;
          if (n === 5) writeFileSync(process.env.SESSION_SYNC_TEST_APP_STATE, JSON.stringify({ running: false, signedIn: ME }));
          if (n >= 60) { try { unlinkSync(join(w.acc, 'waiter.claim')); } catch { /* gone */ } }
        },
      }),
    });
    return calls;
  };
  const off = await go(false);
  assert.equal(off.length, 0);
  const on = await go(true);
  assert.equal(on.length, 1, `called ${on.length} times`);
  assert.ok(on[0].at >= 5);
  assert.equal(on[0].back, false);
});

test('N13 the waiter hands the trim step a stopIdle only with rcTrim.idleStop', async () => {
  for (const idleStop of [false, true]) {
    const seen = [];
    await run({ setup: three, rcTrim: { enabled: true, rows: 85000, idleStop }, trimStepFn: async (_c, o) => { seen.push(typeof o.stopIdle); return { ran: false }; }, relink: async () => ({ acct: ME, live: new Set([cli(1)]) }) });
    assert.ok(seen.length, 'called');
    assert.equal(seen[0], idleStop ? 'function' : 'undefined');
  }
});
