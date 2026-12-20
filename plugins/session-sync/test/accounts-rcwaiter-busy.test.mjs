/**
 * session-sync 0.13.0 stage 1: the waiter's live step queues the repair of a chat that shows the mark (`res.hidden`) or came back with a random name
 * (`res.bounced`) only when the busy guard (rcbusy.mjs) says the chat has no work in the background. One guard per pass: at most one process listing,
 * none when there is nothing to repair. A chat that cannot be told (unknown list, no record, no transcript) counts as busy. Synthetic stores; the live
 * relink and the process listing are injected, so nothing starts PowerShell and nothing is stopped.
 */
import './sandbox-env.mjs';   // must stay the first import (guard: sandbox.test.mjs)
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, existsSync, unlinkSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { makeRoot, addFolder, putRecord, uuid } from './fixtures/store.mjs';
import { turnEndFile, filterBusyRepairs } from '../lib/accounts/rcrepair.mjs';
import { parseTree } from '../lib/accounts/rcbusy.mjs';
import { emptyState, saveState, resetMutations } from '../lib/accounts/state.mjs';

const ME = '00000000-0000-4000-8000-0000000000a1';
const OLD = '00000000-0000-4000-8000-0000000000a2';
const ORG = uuid('f', 1);
const NOW = Date.parse('2026-11-18T15:00:00Z');
const RC_ON = { enabled: true, days: 3, liveRelink: 'idle-only' };
const cli = (n) => uuid('d', n);
const sid = (n) => `local_${uuid('c', n)}`;
const keyOf = (n) => `C:\\synthetic\\project-${n}`.replace(/[^a-zA-Z0-9]/g, '-');

const roots = [];
afterEach(() => { for (const d of roots.splice(0)) try { rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } });

function world() {
  const r = makeRoot('rcwbusy');
  roots.push(r.root);
  writeFileSync(join(r.userData, 'config.json'), JSON.stringify({ lastKnownAccountUuid: ME }));
  const projects = join(r.root, 'projects'); mkdirSync(projects, { recursive: true });
  const folder = addFolder(r.store, ME, ORG);
  r.ctx.platform = 'win32'; r.ctx.rcLog = null; r.ctx.setNow(NOW);
  mkdirSync(r.acc, { recursive: true });
  return { ...r, projects, folder };
}
/** A chat with a record and a transcript (a user row, a link with the mark, an assistant row). `transcript: false` leaves the transcript out. */
function chat(w, n, { transcript = true } = {}) {
  putRecord(w.folder.path, n, { title: `Chat ${n}`, remoteControlUserEnabled: true });
  if (!transcript) return;
  mkdirSync(join(w.projects, keyOf(n)), { recursive: true });
  writeFileSync(join(w.projects, keyOf(n), `${cli(n)}.jsonl`), [
    JSON.stringify({ type: 'user', message: 'hi' }),
    JSON.stringify({ type: 'bridge-session', sessionId: cli(n), bridgeSessionId: 'cse_a', noHistoryBackfill: true, lastSequenceNum: 3 }),
    JSON.stringify({ type: 'assistant', message: 'yo' }),
  ].join('\n') + '\n');
}
const entry = (n) => ({ id: sid(n), cliSessionId: cli(n), title: `Chat ${n}`, link: 'cse_a' });
/** A process listing text: one claude per chat in `ns` (pid 10+n), plus `extra` rows [pid, ppid, name, cmd]. */
const listing = (ns, extra = []) => parseTree([...ns.map((n) => [10 + n, 1, 'claude.exe', `claude.exe --resume ${cli(n)}`]), ...extra]
  .map(([pid, ppid, name, cmd]) => `P\t${pid}\t${ppid}\t${name}\t${cmd}`).join('\n') + '\nok-end\n');
const withBash = (n) => [100 + n, 10 + n, 'bash.exe', 'bash.exe -c sleep 600'];

/**
 * The waiter on `w`, the app running, the live step on every loop. `live(pass)` is the live relink's answer for pass number `pass` (1-based);
 * `tree(call)` is the process listing for call number `call` (1-based). Returns what happened.
 */
async function watch(w, { live, tree, steps = 8, rc = RC_ON } = {}) {
  const { runWaiter } = await import('../lib/accounts/waiter.mjs');
  const appFile = join(w.root, 'app.json');
  writeFileSync(appFile, JSON.stringify({ running: true, signedIn: ME, startedAtMs: 1 }));
  process.env.SESSION_SYNC_TEST_APP_STATE = appFile;
  const st = emptyState(w.store); st.signed = { acct: ME, at: NOW - 86_400_000, prev: OLD, cooling: {} }; saveState(w.ctx, st);
  const out = { logs: [], passes: 0, listings: 0, queuedAtListing: [], stopped: [] };
  let t = 0; let sleeps = 0;
  try {
    await runWaiter(w.ctx, {
      watchLockfile: false, gapMs: 150, pollMs: 1, probeEveryMs: 1, watch: true, reason: 'watch', notify: () => {},
      clock: () => (t += 100),
      sleep: async () => { if (++sleeps >= steps) { try { unlinkSync(join(w.acc, 'waiter.claim')); } catch { /* gone */ } } },
      rcRestore: rc, rcOpts: { projects: w.projects, rcLog: null }, liveEveryMs: 1, log: (l) => out.logs.push(l),
      liveRelinkFn: async () => { out.passes++; return { acct: ME, ran: true, sessions: [], bounced: [], hidden: [], ...live(out.passes) }; },
      listTree: async () => { out.listings++; out.queuedAtListing.push(existsSyncAny(w)); return tree(out.listings); },
      // the waiter serves a kept request through rcRepair: its process list stays unknown here, so nothing is ever stopped or written
      turnEndOpts: { listProcs: async () => null, stopPids: (p) => { out.stopped.push(...p); return p; } },
    });
  } finally { delete process.env.SESSION_SYNC_TEST_APP_STATE; resetMutations(); }
  return out;
}
const existsSyncAny = (w) => [1, 2, 3].filter((n) => existsSync(turnEndFile(w.ctx, cli(n))));
const queued = (w, n) => existsSync(turnEndFile(w.ctx, cli(n)));

test('B1 a hidden idle chat is queued, with one process listing in all', async () => {
  const w = world(); chat(w, 1);
  const r = await watch(w, { live: () => ({ hidden: [entry(1)] }), tree: () => listing([1]) });
  assert.ok(r.passes >= 2, `the live step ran more than once (${r.passes})`);
  assert.equal(queued(w, 1), true, 'the repair is queued for the end of its turn');
  assert.equal(r.listings, 1, 'later passes find the request there and ask nothing');
  assert.deepEqual(r.stopped, []);
});

test('B2 a hidden chat with a shell in the background is not queued, and is tried again on a later pass', async () => {
  const w = world(); chat(w, 1);
  const r = await watch(w, { live: () => ({ hidden: [entry(1)] }), tree: (call) => (call === 1 ? listing([1], [withBash(1)]) : listing([1])) });
  assert.ok(r.listings >= 2, `asked again on a later pass (${r.listings} listings)`);
  assert.deepEqual(r.queuedAtListing[1], [], 'after the busy pass nothing was queued');
  assert.equal(queued(w, 1), true, 'queued once the shell was gone');
  assert.ok(r.logs.some((l) => /rc-busy: .*child-process/.test(l)), 'the skip is logged with its reason');
  assert.deepEqual(r.stopped, []);
});

test('B3 an unknown process list queues nothing and stops nothing, pass after pass', async () => {
  const w = world(); chat(w, 1);
  const r = await watch(w, { live: () => ({ hidden: [entry(1)] }), tree: () => null });
  assert.ok(r.listings >= 2);
  assert.equal(r.listings, r.passes, 'one listing per pass');
  assert.equal(queued(w, 1), false);
  assert.deepEqual(r.stopped, []);
  assert.ok(r.logs.some((l) => /rc-busy: .*unknown-processes/.test(l)));
});

test('B4 the bounced route obeys the same guard', async () => {
  const w = world(); chat(w, 1); chat(w, 2);
  const r = await watch(w, { live: () => ({ bounced: [entry(1), entry(2)] }), tree: () => listing([1, 2], [withBash(2)]) });
  assert.equal(queued(w, 1), true, 'the idle bounced chat is queued');
  assert.equal(queued(w, 2), false, 'the one with a shell is left alone');
  assert.deepEqual(r.stopped, []);
});

test('B5 nothing to repair means no process listing at all', async () => {
  const w = world(); chat(w, 1);
  const r = await watch(w, { live: () => ({}), tree: () => listing([1]) });
  assert.ok(r.passes >= 2);
  assert.equal(r.listings, 0);
});

test('B6 one listing per pass however many chats, and a chat in both lists is looked at once', async () => {
  const w = world(); chat(w, 1); chat(w, 2); chat(w, 3);
  const r = await watch(w, { live: () => ({ hidden: [entry(1), entry(2)], bounced: [entry(3), entry(1)] }), tree: () => listing([1, 2, 3], [withBash(1), withBash(2), withBash(3)]) });
  assert.ok(r.passes >= 2);
  assert.equal(r.listings, r.passes, 'busy chats are asked about on every pass, with one listing each');
  assert.deepEqual(existsSyncAny(w), []);
});

test('B7 a chat that cannot be resolved (no record, no transcript, a wrong id) counts as busy and costs no listing', async () => {
  const w = world(); chat(w, 1, { transcript: false });   // a record without a transcript
  const r = await watch(w, { live: () => ({ hidden: [entry(1), entry(7), { id: sid(8), cliSessionId: 'not-an-id', title: 'x', link: 'cse_a' }] }), tree: () => listing([1, 7]) });
  assert.equal(r.listings, 0, 'nothing got as far as the process list');
  assert.deepEqual(existsSyncAny(w), []);
  assert.ok(r.logs.some((l) => /rc-busy: .*transcript-unreadable/.test(l)));
  assert.ok(r.logs.some((l) => /rc-busy: .*unresolved/.test(l)));
});

test('B8 filterBusyRepairs: empty list, a record of another CLI id, the signed-in account only', async () => {
  const w = world(); chat(w, 1); chat(w, 2);
  let listings = 0;
  const listTree = async () => { listings++; return listing([1, 2]); };
  const opts = { listTree, acct: ME, projects: w.projects };
  assert.deepEqual(await filterBusyRepairs(w.ctx, [], opts), { ready: [], busy: [] });
  assert.deepEqual(await filterBusyRepairs(w.ctx, null, opts), { ready: [], busy: [] });
  assert.equal(listings, 0);
  // the local id of chat 1 with the CLI id of chat 2: the record does not match the entry, so it is not trusted
  const mixed = await filterBusyRepairs(w.ctx, [{ id: sid(1), cliSessionId: cli(2) }], opts);
  assert.equal(mixed.busy[0]?.reason, 'unresolved');
  const other = await filterBusyRepairs(w.ctx, [entry(1)], { ...opts, acct: OLD });
  assert.equal(other.busy[0]?.reason, 'unresolved', 'a chat of another account is not looked at');
  const ok = await filterBusyRepairs(w.ctx, [entry(1)], opts);
  assert.deepEqual(ok.ready.map((e) => e.cliSessionId), [cli(1)]);
  assert.equal(listings, 1);
});

test('B9 the queue line has its own words for a hidden history and for a random name', async () => {
  const w = world(); chat(w, 1); chat(w, 2);
  const r = await watch(w, { live: () => ({ hidden: [entry(1)], bounced: [entry(2)] }), tree: () => listing([1, 2]) });
  const line = (n) => r.logs.filter((l) => l.startsWith('rc-bounce: ') && (n === 1 ? /hidden/ : /random name/).test(l));   // both ids start with the same 8 characters
  assert.equal(line(1).length, 1, 'one line for the hidden chat');
  assert.match(line(1)[0], /has its history hidden \(link cse_a\); repair queued for the end of its turn$/);
  assert.doesNotMatch(line(1)[0], /random name/, 'a hidden history is not called a random name');
  assert.equal(line(2).length, 1);
  assert.match(line(2)[0], /came back with a random name \(link cse_a\); repair queued/);
  assert.doesNotMatch(line(2)[0], /hidden/);
  assert.equal(queued(w, 1) && queued(w, 2), true);
});

test('B10 queueBouncedRepairs on its own: an untagged entry keeps the random-name words, a tagged one gets the hidden-history words, and both are queued once', async () => {
  const { queueBouncedRepairs } = await import('../lib/accounts/rcrepair.mjs');
  const w = world(); const logs = [];
  assert.deepEqual(queueBouncedRepairs(w.ctx, [entry(1), { ...entry(2), hidden: true }], { log: (l) => logs.push(l) }), [cli(1), cli(2)]);
  assert.match(logs[0], /came back with a random name/);
  assert.match(logs[1], /has its history hidden/);
  assert.deepEqual(queueBouncedRepairs(w.ctx, [{ ...entry(1), hidden: true }], { log: (l) => logs.push(l) }), [], 'a request already there is left alone, and nothing is logged for it');
  assert.equal(logs.length, 2);
});
