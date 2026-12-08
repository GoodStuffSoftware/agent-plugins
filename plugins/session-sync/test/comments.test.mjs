/**
 * 0.7.0 comment relay: lib/home/comments.mjs (registry, diff, backoff, prune, lock), comments-cmd.mjs (the `comments` command and the hook body),
 * the `comments-due` home item, and the real hook entry (home-hook.mjs comments) as a child process.
 * Fixtures only: a synthetic root or a cworld sandbox home, never the live store or ~/.claude/session-sync.
 */
import './sandbox-env.mjs';   // must stay the first import: a run without --import must still never touch ~/.claude/session-sync (guard: sandbox.test.mjs)
import { test, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  readRegistry, writeRegistry, commentWatchFile, withRegistryLock, addWatch, removeWatch, dueEntries, dueAtOf, windowOf, parseThreads, diffThreads, applySweep,
  pruneRegistry, settingsOf, artifactIdOf, urlOf, STALE_MS, GONE_GRACE_MS,
} from '../lib/home/comments.mjs';
import { commentsCommand, commentsHookText } from '../lib/home/comments-cmd.mjs';
import { collectItems, fingerprint } from '../lib/home/items.mjs';
import { readAck, writeAck } from '../lib/home/state.mjs';
import { makeRoot, addFolder, putRecord, uuid } from './fixtures/store.mjs';
import { cworld, cleanupWorlds, A, HOME_HOOK } from './fixtures/cliworld.mjs';
import { sleepSync } from '../lib/accounts/state.mjs';

after(cleanupWorlds);
const roots = [];
afterEach(() => { for (const d of roots.splice(0)) try { rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } });

const MIN = 60_000;
const ART = 'JkViLsWhDDhVg5HVK2q3Dt';
const ART2 = 'Zz9Yy8Xx7Ww6Vv5Uu4Tt3S';
const URL1 = `https://claude.ai/artifact/${ART}`;
const URL2 = `https://claude.ai/artifact/${ART2}`;
const SID1 = uuid('d', 1);   // cliSessionId of fixture record 1
const SID2 = uuid('d', 2);
const SID9 = uuid('d', 9);   // no record
const REFUSED = 'ArtifactComments watch failed: the control plane minted no live-channel credential for this artifact';

/** A synthetic root with accounts dir and one account folder with records 1 (live) and 2 (archived). */
function world() {
  const r = makeRoot('comments');
  roots.push(r.root);
  const acc = join(r.root, 'accounts');
  mkdirSync(acc, { recursive: true });
  const ctx = { ...r.ctx, acc };
  const f = addFolder(r.store, A, uuid('1', 1));
  putRecord(f.path, 1);
  putRecord(f.path, 2, { isArchived: true });
  return { ...r, ctx, acc, now: ctx.now() };
}

const CFG = {};
async function cmd(w, sub, args, cfg = CFG) {
  const lines = [];
  const code = await commentsCommand(sub, [...args, '--json'], { ctx: w.ctx, cfg, out: (s) => lines.push(s) });
  return { code, json: lines.length ? JSON.parse(lines[lines.length - 1]) : null };
}
const hookInput = (over = {}) => ({ tool_name: 'ArtifactComments', session_id: SID1, tool_input: { action: 'watch', url: URL1 }, tool_response: REFUSED, ...over });

/* ---------------------------------------------------------------- registry */

test('artifactIdOf: a claude.ai artifact url or a bare id; anything else is null', () => {
  assert.equal(artifactIdOf(URL1), ART);
  assert.equal(artifactIdOf(`${URL1}?x=1#c`), ART);
  assert.equal(artifactIdOf('https://claude.ai/code/artifact/' + ART), ART);
  assert.equal(artifactIdOf(ART), ART);
  assert.equal(artifactIdOf('https://example.test/artifact/' + ART), null);
  assert.equal(artifactIdOf('not an id'), null);
  assert.equal(artifactIdOf(''), null);
  assert.equal(artifactIdOf(undefined), null);
});

test('registry: add, add again, second session, remove one, remove the last drops the entry; the file round-trips', () => {
  const w = world();
  const reg = readRegistry(w.ctx);
  assert.deepEqual(reg.artifacts, {}, 'no file: empty');
  const a = addWatch(reg, { id: ART, title: 'My  artifact', ownerAccount: 'Owner@Example.Test', cliId: SID1, localId: null, now: w.now });
  assert.equal(a.added, true);
  assert.equal(a.entry.url, URL1);
  assert.equal(a.entry.title, 'My artifact');
  assert.equal(a.entry.ownerAccount, 'owner@example.test');
  const again = addWatch(reg, { id: ART, title: 'Other title', cliId: SID1, localId: 'local_x', now: w.now + 5 });
  assert.equal(again.added, false);
  assert.equal(again.entry.title, 'My artifact', 'a known title is kept');
  assert.equal(again.entry.sessions.length, 1);
  assert.equal(again.entry.sessions[0].localId, 'local_x', 'the local id is filled in later');
  addWatch(reg, { id: ART, cliId: SID2, now: w.now + 6 });
  assert.equal(reg.artifacts[ART].sessions.length, 2);
  writeRegistry(w.ctx, reg);
  assert.ok(existsSync(commentWatchFile(w.ctx)));
  const back = readRegistry(w.ctx);
  assert.deepEqual(back.artifacts[ART].sessions.map((s) => s.cliId), [SID1, SID2]);
  assert.equal(removeWatch(back, ART, SID1), true);
  assert.equal(back.artifacts[ART].sessions.length, 1, 'one session left: the entry stays');
  assert.equal(removeWatch(back, ART, SID1), false, 'already gone');
  assert.equal(removeWatch(back, 'NoSuchArtifact1', SID2), false);
  assert.equal(removeWatch(back, ART, SID2), true);
  assert.equal(back.artifacts[ART], undefined, 'no session left: the entry goes');
});

test('registry: a corrupt or foreign file reads as empty; a bad entry is skipped', () => {
  const w = world();
  writeFileSync(commentWatchFile(w.ctx), '{not json');
  assert.deepEqual(readRegistry(w.ctx).artifacts, {});
  writeFileSync(commentWatchFile(w.ctx), JSON.stringify({ v: 2, artifacts: { [ART]: {} } }));
  assert.deepEqual(readRegistry(w.ctx).artifacts, {});
  writeFileSync(commentWatchFile(w.ctx), JSON.stringify({ v: 1, artifacts: { [ART]: { sessions: [{ cliId: SID1 }, { nope: 1 }], intervalMin: -4 }, 'bad id!': { sessions: [] } } }));
  const r = readRegistry(w.ctx);
  assert.deepEqual(Object.keys(r.artifacts), [ART]);
  assert.equal(r.artifacts[ART].sessions.length, 1);
  assert.equal(r.artifacts[ART].intervalMin, 10, 'a bad interval falls back');
});

/* ---------------------------------------------------------------- the CLI */

test('comments watch / unwatch / list: registers with the local id from the store, lists, unregisters; usage errors exit 2', async () => {
  const w = world();
  const quiet = console.error; console.error = () => {};
  try {
    const w1 = await cmd(w, 'watch', [URL1, '--session', SID1]);
    assert.equal(w1.code, 0);
    assert.equal(w1.json.added, true);
    assert.equal(w1.json.entry.sessions[0].localId, `local_${uuid('c', 1)}`, 'the same lookup `home set` uses');
    const w2 = await cmd(w, 'watch', [URL1, '--session', SID9, '--local', 'local_given']);
    assert.equal(w2.json.entry.sessions.find((s) => s.cliId === SID9).localId, 'local_given');
    const l = await cmd(w, 'list', []);
    assert.equal(l.json.entries.length, 1);
    assert.equal(l.json.entries[0].due, true, 'never swept: due');
    assert.equal(l.json.entries[0].sessions.length, 2, 'SID9 was added a moment ago: the gone-grace keeps it');
    const u = await cmd(w, 'unwatch', [URL1, '--session', SID9]);
    assert.equal(u.json.removed, true);
    assert.equal((await cmd(w, 'unwatch', [URL1, '--session', SID9])).json.removed, false);
    assert.equal((await cmd(w, 'watch', ['not a url!', '--session', SID1])).code, 2);
    assert.equal((await cmd(w, 'watch', [URL1, '--session', 'nope'])).code, 2);
    assert.equal((await cmd(w, 'bogus', [])).code, 2);
  } finally { console.error = quiet; }
});

test('comments watch with comments.relay false still registers by hand but says nothing is relayed', async () => {
  const w = world();
  const r = await cmd(w, 'watch', [URL1, '--session', SID1], { comments: { relay: false } });
  assert.equal(r.json.relay, false);
  assert.equal(Object.keys(readRegistry(w.ctx).artifacts).length, 1);
});

/* ---------------------------------------------------------------- the hook body */

test('hook body: a refused watch registers the session and answers with one context line', async () => {
  const w = world();
  const text = await commentsHookText(w.ctx, hookInput(), { cfg: CFG });
  assert.match(text, /^session-sync relays new comments on this artifact to this session/);
  assert.ok(!/\n/.test(text), 'one line');
  const reg = readRegistry(w.ctx);
  assert.equal(reg.artifacts[ART].sessions[0].cliId, SID1);
  assert.equal(reg.artifacts[ART].sessions[0].localId, `local_${uuid('c', 1)}`);
  assert.equal(await commentsHookText(w.ctx, hookInput(), { cfg: CFG }) !== '', true, 'again: still answers');
  assert.equal(readRegistry(w.ctx).artifacts[ART].sessions.length, 1, 'and still one session');
  for (const resp of ['no_subscription_token', 'the artifact belongs to another organization', { error: 'No live-channel credential' }]) {
    const x = await commentsHookText(w.ctx, hookInput({ session_id: SID2, tool_response: resp }), { cfg: CFG });
    assert.notEqual(x, '', `matches ${JSON.stringify(resp)}`);
  }
});

test('hook body: a refused watch reported as a tool error (PostToolUseFailure: `error`, no tool_response) registers too', async () => {
  const w = world();
  const input = { hook_event_name: 'PostToolUseFailure', tool_name: 'ArtifactComments', session_id: SID1, tool_input: { action: 'watch', url: URL1 }, error: 'ArtifactComments watch failed: the control plane minted no live-channel credential for this artifact' };
  assert.match(await commentsHookText(w.ctx, input, { cfg: CFG }), /^session-sync relays new comments/);
  assert.equal(readRegistry(w.ctx).artifacts[ART].sessions[0].cliId, SID1);
  const other = { ...input, error: 'network timeout' };
  const w2 = world();
  assert.equal(await commentsHookText(w2.ctx, other, { cfg: CFG }), '', 'an unrelated error registers nothing');
  assert.deepEqual(readRegistry(w2.ctx).artifacts, {});
});

test('hook body: no match registers nothing (successful watch, other action, other tool, bad ids, relay off)', async () => {
  const w = world();
  const none = async (input, cfg = CFG) => { assert.equal(await commentsHookText(w.ctx, input, { cfg }), ''); assert.deepEqual(readRegistry(w.ctx).artifacts, {}); };
  await none(hookInput({ tool_response: 'Watching https://claude.ai/artifact/' + ART + '; new comments will arrive in this session.' }));
  await none(hookInput({ tool_input: { action: 'read', url: URL1 } }));
  await none(hookInput({ tool_input: { action: 'watch', url: 'https://example.test/x' } }));
  await none(hookInput({ tool_name: 'Artifact' }));
  await none(hookInput({ session_id: 'not-a-uuid' }));
  await none(hookInput({ tool_response: undefined }));
  await none(null);
  await none(hookInput(), { comments: { relay: false } });
});

test('hook body: watch with on:false removes that session; the entry goes with the last one', async () => {
  const w = world();
  await commentsHookText(w.ctx, hookInput(), { cfg: CFG });
  await commentsHookText(w.ctx, hookInput({ session_id: SID2 }), { cfg: CFG });
  assert.equal(readRegistry(w.ctx).artifacts[ART].sessions.length, 2);
  const off = (sid, on = false) => commentsHookText(w.ctx, hookInput({ session_id: sid, tool_input: { action: 'watch', url: URL1, on }, tool_response: 'Stopped watching.' }), { cfg: CFG });
  assert.equal(await off(SID1), '', 'no context line');
  assert.deepEqual(readRegistry(w.ctx).artifacts[ART].sessions.map((s) => s.cliId), [SID2]);
  assert.equal(await off(SID2, 'false'), '');
  assert.equal(readRegistry(w.ctx).artifacts[ART], undefined);
  assert.equal(await off(SID2), '', 'an unregistered session: nothing');
});

test('hook body: relay off still lets a session unregister', async () => {
  const w = world();
  await commentsHookText(w.ctx, hookInput(), { cfg: CFG });
  await commentsHookText(w.ctx, hookInput({ tool_input: { action: 'watch', url: URL1, on: false } }), { cfg: { comments: { relay: false } } });
  assert.equal(readRegistry(w.ctx).artifacts[ART], undefined);
});

/* ---------------------------------------------------------------- the real hook entry */

function hookWorld(config = {}) {
  const w = cworld({ accounts: 1, config: { accountLink: 'off', ...config } });
  w.setApp({ running: false, signedIn: A });
  return w;
}
const NO_ENV = { CLAUDE_CODE_SESSION_ID: '', CLAUDE_SESSION_ID: '', CLAUDE_PLUGIN_OPTION_ACCOUNTLINK: 'off' };
const runHook = (w, input) => w.run(['comments'], NO_ENV, { input: typeof input === 'string' ? input : JSON.stringify(input), entry: HOME_HOOK });
const regOf = (w) => readRegistry({ acc: w.acc });

test('home-hook comments: a refused watch registers and prints one PostToolUse additionalContext line; nothing else prints', () => {
  const w = hookWorld();
  const r = runHook(w, hookInput());
  assert.equal(r.status, 0, r.stderr);
  const o = JSON.parse(r.stdout.trim());
  assert.equal(o.hookSpecificOutput.hookEventName, 'PostToolUse');
  assert.match(o.hookSpecificOutput.additionalContext, /session-sync relays new comments/);
  assert.equal(r.stdout.trim().split('\n').length, 1);
  const e = regOf(w).artifacts[ART];
  assert.equal(e.sessions[0].cliId, SID1);
  assert.equal(e.sessions[0].localId, `local_${uuid('c', 1)}`);
});

test('home-hook comments: a successful watch, a read, another tool, a bad payload: exit 0, no output, nothing registered; on:false unregisters', () => {
  const w = hookWorld();
  for (const input of [
    hookInput({ tool_response: 'Watching. New comments will arrive here.' }),
    hookInput({ tool_input: { action: 'read', url: URL1 } }),
    hookInput({ tool_name: 'Bash' }),
    'not json', '',
  ]) {
    const r = runHook(w, input);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, '');
  }
  assert.deepEqual(regOf(w).artifacts, {});
  assert.notEqual(runHook(w, hookInput()).stdout, '');
  const off = runHook(w, hookInput({ tool_input: { action: 'watch', url: URL1, on: false }, tool_response: 'Stopped.' }));
  assert.equal(off.status, 0, off.stderr);
  assert.equal(off.stdout, '');
  assert.deepEqual(regOf(w).artifacts, {});
});

test('home-hook comments: comments.relay false registers nothing and prints nothing', () => {
  const w = hookWorld({ comments: { relay: false } });
  const r = runHook(w, hookInput());
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
  assert.deepEqual(regOf(w).artifacts, {});
});

test('hooks.json: ArtifactComments PostToolUse runs home-hook.mjs comments, and the file is valid JSON', () => {
  const hooks = JSON.parse(readFileSync(fileURLToPath(new URL('../hooks/hooks.json', import.meta.url)), 'utf8'));
  const m = hooks.hooks.PostToolUse.find((x) => x.matcher === 'ArtifactComments');
  assert.ok(m, 'matcher present');
  assert.equal(m.hooks[0].args.length, 2);
  assert.match(m.hooks[0].args[0], /^\$\{CLAUDE_PLUGIN_ROOT\}\/lib\/home-hook\.mjs$/);
  assert.equal(m.hooks[0].args[1], 'comments');
  const f = hooks.hooks.PostToolUseFailure.find((x) => x.matcher === 'ArtifactComments');
  assert.ok(f, 'the failure event is registered too');
  assert.deepEqual(f.hooks[0].args, m.hooks[0].args);
});

/* ---------------------------------------------------------------- seen: diff */

test('parseThreads: id:n[:r] list; empty is no threads; bad entries are refused', () => {
  assert.deepEqual(parseThreads('').threads, {});
  assert.deepEqual(parseThreads('a1:2, b2:1:r').threads, { a1: { n: 2, resolved: false }, b2: { n: 1, resolved: true } });
  assert.equal(parseThreads('a1').ok, false);
  assert.equal(parseThreads('a1:x').ok, false);
  assert.equal(parseThreads('a 1:2').ok, false);
  assert.equal(parseThreads('a1:-1').ok, false);
  assert.equal(parseThreads('t:1: injected').ok, false);
});

test('diffThreads: new thread, more comments, reopened; unchanged, fewer comments and resolving are not changes', () => {
  const seen = { a: { n: 1, resolved: false }, b: { n: 2, resolved: true }, c: { n: 3, resolved: false }, d: { n: 1, resolved: false } };
  const got = diffThreads(seen, { a: { n: 1, resolved: false }, b: { n: 2, resolved: false }, c: { n: 4, resolved: false }, d: { n: 1, resolved: true }, e: { n: 1, resolved: false } });
  assert.deepEqual(got.map((x) => [x.threadId, x.reason]), [['b', 'reopened'], ['c', 'more'], ['e', 'new']]);
  assert.deepEqual(diffThreads(seen, { c: { n: 2, resolved: false } }), []);
});

test('seen: new thread, more comments, reopened, unchanged; the targets are the registered sessions', async () => {
  const w = world();
  await cmd(w, 'watch', [URL1, '--session', SID1]);
  await cmd(w, 'watch', [URL1, '--session', SID2]);
  const first = await cmd(w, 'seen', [URL1, '--threads', 't1:1,t2:2']);
  assert.deepEqual(first.json.changed.map((c) => [c.threadId, c.reason]), [['t1', 'new'], ['t2', 'new']]);
  assert.deepEqual(first.json.targets.map((t) => t.cliId), [SID1, SID2]);
  assert.equal(first.json.targets[0].localId, `local_${uuid('c', 1)}`);
  w.ctx.setNow(w.now + 11 * MIN);
  const same = await cmd(w, 'seen', [URL1, '--threads', 't1:1,t2:2']);
  assert.deepEqual(same.json.changed, []);
  assert.deepEqual(same.json.targets, [], 'no change: nobody to tell');
  const more = await cmd(w, 'seen', [URL1, '--threads', 't1:1,t2:3']);
  assert.deepEqual(more.json.changed.map((c) => [c.threadId, c.reason, c.n]), [['t2', 'more', 3]]);
  const resolved = await cmd(w, 'seen', [URL1, '--threads', 't1:1,t2:3:r']);
  assert.deepEqual(resolved.json.changed, [], 'resolving is not new activity');
  const reopened = await cmd(w, 'seen', [URL1, '--threads', 't1:1,t2:3']);
  assert.deepEqual(reopened.json.changed.map((c) => [c.threadId, c.reason]), [['t2', 'reopened']]);
  const empty = await cmd(w, 'seen', [URL1, '--threads', '']);
  assert.equal(empty.code, 0);
  assert.deepEqual(empty.json.changed, []);
  assert.deepEqual(readRegistry(w.ctx).artifacts[ART].seen, {}, 'an empty --threads means no threads');
});

test('seen: first sweep reports open threads once and takes resolved ones as the baseline', async () => {
  const w = world();
  await cmd(w, 'watch', [URL1, '--session', SID1]);
  const first = await cmd(w, 'seen', [URL1, '--threads', 'open1:2,done1:3:r,open2:1']);
  assert.deepEqual(first.json.changed.map((c) => c.threadId), ['open1', 'open2'], 'the open threads that already exist report as new once');
  assert.ok(first.json.changed.every((c) => c.reason === 'new'));
  const seen = readRegistry(w.ctx).artifacts[ART].seen;
  assert.deepEqual(seen.done1, { n: 3, resolved: true }, 'the resolved thread is stored');
  w.ctx.setNow(w.now + 11 * MIN);
  const next = await cmd(w, 'seen', [URL1, '--threads', 'open1:2,done1:3:r,open2:1']);
  assert.deepEqual(next.json.changed, [], 'and never reported');
  w.ctx.setNow(w.now + 22 * MIN);
  const later = await cmd(w, 'seen', [URL1, '--threads', 'open1:2,done1:4,open2:1']);
  assert.deepEqual(later.json.changed.map((c) => [c.threadId, c.reason]), [['done1', 'more']], 'a baseline thread that gets a comment is activity');
  w.ctx.setNow(w.now + 33 * MIN);
  const born = await cmd(w, 'seen', [URL1, '--threads', 'open1:2,done1:4,open2:1,quick:2:r']);
  assert.deepEqual(born.json.changed.map((c) => c.threadId), ['quick'], 'after the first sweep a new resolved thread does report');
});

test('seen: a failed read before the first good one does not spend the first-sweep baseline', async () => {
  const w = world();
  await cmd(w, 'watch', [URL1, '--session', SID1]);
  await cmd(w, 'seen', [URL1, '--failed']);
  w.ctx.setNow(w.now + 25 * MIN);
  const first = await cmd(w, 'seen', [URL1, '--threads', 'open1:2,done1:3:r']);
  assert.deepEqual(first.json.changed.map((c) => c.threadId), ['open1'], 'still the first good sweep: the resolved thread is baseline');
});

test('parseThreads and diffThreads: __proto__ is refused; ids named like Object.prototype members still report as new', () => {
  assert.equal(parseThreads('__proto__:1').ok, false);
  const p = parseThreads('constructor:1,toString:2');
  assert.equal(p.ok, true);
  assert.deepEqual(diffThreads({}, p.threads).map((c) => c.threadId), ['constructor', 'toString']);
});

test('seen --failed: backs off and records the sweep, leaves seen alone, reports nothing; not registered and missing --threads fail', async () => {
  const w = world();
  await cmd(w, 'watch', [URL1, '--session', SID1]);
  await cmd(w, 'seen', [URL1, '--threads', 't1:1']);
  const before = readRegistry(w.ctx).artifacts[ART];
  w.ctx.setNow(w.now + 11 * MIN);
  const f = await cmd(w, 'seen', [URL1, '--failed']);
  assert.equal(f.code, 0);
  assert.equal(f.json.failed, true);
  assert.deepEqual(f.json.changed, []);
  const after = readRegistry(w.ctx).artifacts[ART];
  assert.deepEqual(after.seen, before.seen, 'seen untouched');
  assert.equal(after.lastSweepAt, w.now + 11 * MIN);
  assert.equal(after.intervalMin, before.intervalMin * 2, 'backed off');
  const quiet = console.error; console.error = () => {};
  try {
    assert.equal((await cmd(w, 'seen', [URL1])).code, 2, '--threads is required without --failed');
    assert.equal((await cmd(w, 'seen', [URL1, '--threads', 'bad'])).code, 2);
    const unreg = await cmd(w, 'seen', [URL2, '--threads', '']);
    assert.equal(unreg.code, 1);
    assert.equal(unreg.json.error, 'not-registered');
  } finally { console.error = quiet; }
});

/* ---------------------------------------------------------------- due, backoff, reset */

test('due: never swept is due at once; else one interval after the last sweep; stale and sessionless entries are not due; relay false gives none', () => {
  const w = world();
  const reg = readRegistry(w.ctx);
  addWatch(reg, { id: ART, cliId: SID1, now: w.now - 5 * MIN });
  const e = reg.artifacts[ART];
  assert.deepEqual(dueEntries(reg, w.now, CFG).map((x) => x.artifactId), [ART]);
  e.lastSweepAt = w.now - 4 * MIN;
  assert.equal(dueAtOf(e), w.now + 6 * MIN);
  assert.deepEqual(dueEntries(reg, w.now, CFG), []);
  assert.equal(dueEntries(reg, w.now + 6 * MIN, CFG).length, 1);
  assert.deepEqual(dueEntries(reg, w.now + 6 * MIN, { comments: { relay: false } }), []);
  assert.deepEqual(dueEntries(reg, w.now + STALE_MS + 1, CFG), [], 'untouched for 7 days');
  e.sessions = [];
  assert.deepEqual(dueEntries(reg, w.now + 6 * MIN, CFG), []);
});

test('backoff and reset: quiet sweeps double the interval up to maxPollMin; a change or a config pollMin resets it', () => {
  const e = { seen: {}, lastSweepAt: 1, intervalMin: 10, touchedAt: 0 };
  const cfg = { comments: { pollMin: 10, maxPollMin: 60 } };
  const t = (n) => ({ a: { n, resolved: false } });
  applySweep(e, t(1), 100, cfg);   // first: a is new -> change
  assert.equal(e.intervalMin, 10);
  const seq = [];
  for (let i = 0; i < 5; i++) { applySweep(e, t(1), 200 + i, cfg); seq.push(e.intervalMin); }
  assert.deepEqual(seq, [20, 40, 60, 60, 60], 'doubles to the ceiling');
  const ch = applySweep(e, t(2), 300, cfg);
  assert.equal(ch.length, 1);
  assert.equal(e.intervalMin, 10, 'a change resets to pollMin');
  assert.equal(e.touchedAt, 300, 'and counts as activity');
  applySweep(e, t(2), 400, { comments: { pollMin: 5, maxPollMin: 30 } });
  assert.equal(e.intervalMin, 20, 'the interval floors at the configured pollMin before doubling');
  applySweep(e, t(2), 500, { comments: { pollMin: 5, maxPollMin: 30 } }, { failed: true });
  assert.equal(e.intervalMin, 30);
  assert.equal(e.touchedAt, 300, 'a quiet sweep is not activity');
});

test('settingsOf: defaults, a bad value falls back, maxPollMin never below pollMin', () => {
  assert.deepEqual(settingsOf({}), { relay: true, pollMin: 10, maxPollMin: 60 });
  assert.deepEqual(settingsOf({ comments: { relay: false, pollMin: 0, maxPollMin: 'x' } }), { relay: false, pollMin: 10, maxPollMin: 60 });
  assert.deepEqual(settingsOf({ comments: { pollMin: 90, maxPollMin: 30 } }), { relay: true, pollMin: 90, maxPollMin: 90 });
});

/* ---------------------------------------------------------------- the home item */

test('item: comments-due appears while an entry is due; its key carries the window, so it changes per window and an ack silences only that window', () => {
  const w = world();
  const reg = readRegistry(w.ctx);
  addWatch(reg, { id: ART, cliId: SID1, now: w.now - MIN });
  addWatch(reg, { id: ART2, cliId: SID1, now: w.now - MIN });
  writeRegistry(w.ctx, reg);
  const at = (now, cfg = CFG) => collectItems(w.ctx, { now, cfg, active: A }).filter((i) => i.kind === 'comments-due');
  const [i0] = at(w.now);
  assert.equal(i0.key, `comments-due:${windowOf(w.now, 10)}`);
  assert.equal(i0.summary, '2 artifacts due for a comment sweep');
  assert.equal(i0.needsUser, false);
  assert.equal(at(w.now + 3 * MIN).length, 1);
  // sweep one: the summary counts what is left
  const r2 = readRegistry(w.ctx);
  r2.artifacts[ART].lastSweepAt = w.now; r2.artifacts[ART].intervalMin = 10;
  writeRegistry(w.ctx, r2);
  assert.equal(at(w.now)[0].summary, '1 artifact due for a comment sweep');
  // ack covers this window only
  writeAck(w.ctx, [i0.key], w.now);
  const acked = new Set(readAck(w.ctx).keys);
  assert.equal(at(w.now).every((i) => acked.has(i.key)), true, 'same window: silenced');
  const later = at(w.now + 10 * MIN);
  assert.equal(later.length, 1, 'still due next window (unswept)');
  assert.notEqual(later[0].key, i0.key, 'the key moved with the window');
  assert.equal(acked.has(later[0].key), false, 'so the ack does not cover it: the waiter wakes the home again');
  assert.notEqual(fingerprint(at(w.now)), fingerprint(later));
});

test('item: none when comments.relay is false, when nothing is registered, when no entry is due yet, and an entry swept now is not due', () => {
  const w = world();
  const at = (now, cfg = CFG) => collectItems(w.ctx, { now, cfg, active: A }).filter((i) => i.kind === 'comments-due');
  assert.deepEqual(at(w.now), [], 'empty registry');
  const reg = readRegistry(w.ctx);
  addWatch(reg, { id: ART, cliId: SID1, now: w.now - MIN });
  writeRegistry(w.ctx, reg);
  assert.equal(at(w.now).length, 1);
  assert.deepEqual(at(w.now, { comments: { relay: false } }), [], 'relay off: no item');
  const swept = readRegistry(w.ctx);
  swept.artifacts[ART].lastSweepAt = w.now;
  writeRegistry(w.ctx, swept);
  assert.deepEqual(at(w.now + 9 * MIN), [], 'not due until one interval after the sweep');
  assert.equal(at(w.now + 10 * MIN).length, 1);
});

/* ---------------------------------------------------------------- prune */

test('pruneRegistry: archived sessions go, gone ones after the grace, unknown stay; an entry with no session or untouched for 7 days goes', () => {
  const w = world();
  const reg = readRegistry(w.ctx);
  const old = w.now - 2 * GONE_GRACE_MS;
  addWatch(reg, { id: ART, cliId: SID1, now: old }); addWatch(reg, { id: ART, cliId: SID2, now: old });
  addWatch(reg, { id: ART2, cliId: SID9, now: old });
  addWatch(reg, { id: 'OldArtifact12345', cliId: SID1, now: w.now - STALE_MS - 1 });
  const dropped = pruneRegistry(reg, w.now, (s) => (s.cliId === SID2 ? 'archived' : s.cliId === SID9 ? 'gone' : 'live')).dropped;
  assert.deepEqual(dropped.sort(), [ART2, 'OldArtifact12345'].sort());
  assert.deepEqual(reg.artifacts[ART].sessions.map((s) => s.cliId), [SID1]);
  // a session registered a moment ago is not "gone" yet
  const fresh = readRegistry(w.ctx);
  addWatch(fresh, { id: ART, cliId: SID9, now: w.now - 60_000 });
  assert.deepEqual(pruneRegistry(fresh, w.now, () => 'gone').dropped, [], 'inside the grace');
  assert.equal(pruneRegistry(fresh, w.now, () => 'unknown').dropped.length, 0, 'unknown drops nothing');
});

test('list prunes against the store: an archived session is dropped and the file is rewritten; a live one stays', async () => {
  const w = world();
  await cmd(w, 'watch', [URL1, '--session', SID1]);
  await cmd(w, 'watch', [URL1, '--session', SID2]);
  await cmd(w, 'watch', [URL2, '--session', SID2]);
  const l = await cmd(w, 'list', []);
  assert.deepEqual(l.json.pruned, [ART2], 'the entry whose only session is archived goes');
  assert.deepEqual(l.json.entries.map((e) => e.artifactId), [ART]);
  assert.deepEqual(l.json.entries[0].sessions.map((s) => s.cliId), [SID1]);
  assert.deepEqual(Object.keys(readRegistry(w.ctx).artifacts), [ART], 'persisted');
});

/* ---------------------------------------------------------------- the lock */

const lockFile = (w) => join(w.acc, 'comment-watch.lock');
const DEAD_PID = 2_147_000_000;

test('lock: runs fn, removes its lock, is re-entrant, and returns fn\'s value', () => {
  const w = world();
  const v = withRegistryLock(w.ctx, () => {
    assert.ok(existsSync(lockFile(w)), 'held while fn runs');
    return withRegistryLock(w.ctx, () => 7);
  });
  assert.equal(v, 7);
  assert.equal(existsSync(lockFile(w)), false);
  assert.throws(() => withRegistryLock(w.ctx, () => { throw new Error('boom'); }), /boom/);
  assert.equal(existsSync(lockFile(w)), false, 'released on a throw too');
});

test('lock: a lock of a dead pid or an old one is taken over; a live fresh one is waited out, then fn runs unlocked and leaves the other lock alone', () => {
  const w = world();
  writeFileSync(lockFile(w), JSON.stringify({ pid: DEAD_PID, at: Date.now() }));
  assert.equal(withRegistryLock(w.ctx, () => 'a', { waitMs: 200 }), 'a');
  assert.equal(existsSync(lockFile(w)), false, 'dead owner: taken over and released');
  writeFileSync(lockFile(w), JSON.stringify({ pid: process.pid, at: Date.now() - 120_000 }));
  assert.equal(withRegistryLock(w.ctx, () => 'b', { waitMs: 200 }), 'b');
  assert.equal(existsSync(lockFile(w)), false, 'older than the ttl: taken over');
  writeFileSync(lockFile(w), '{ half written');
  assert.equal(withRegistryLock(w.ctx, () => 'c', { waitMs: 100, ttlMs: 0 }), 'c', 'an unreadable old lock is taken over by age');
  const other = JSON.stringify({ pid: process.pid, at: Date.now() });
  writeFileSync(lockFile(w), other);
  const t0 = Date.now();
  assert.equal(withRegistryLock(w.ctx, () => 'd', { waitMs: 150 }), 'd', 'after the bounded wait fn still runs');
  assert.ok(Date.now() - t0 >= 100, 'it waited first');
  assert.equal(readFileSync(lockFile(w), 'utf8'), other, 'and the live holder\'s lock is not removed');
});

test('lock: two processes doing read-modify-write on the registry lose nothing', async () => {
  const w = world();
  const mod = new URL('../lib/home/comments.mjs', import.meta.url).href;
  const code = `
    const { readRegistry, writeRegistry, withRegistryLock, addWatch } = await import(${JSON.stringify(mod)});
    const ctx = { acc: process.argv[1] };
    const { sleepSync } = await import(${JSON.stringify(new URL('../lib/accounts/state.mjs', import.meta.url).href)});
    withRegistryLock(ctx, () => {
      const reg = readRegistry(ctx);
      sleepSync(600);   // hold the lock across the whole read-modify-write
      addWatch(reg, { id: 'ChildArtifact1234', cliId: ${JSON.stringify(SID2)}, now: 1 });
      writeRegistry(ctx, reg);
    });
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code, w.acc], { windowsHide: true, stdio: 'ignore' });
  const done = new Promise((res) => child.on('exit', res));
  for (let i = 0; i < 200 && !existsSync(lockFile(w)); i++) sleepSync(25);
  assert.ok(existsSync(lockFile(w)), 'the child holds the lock');
  withRegistryLock(w.ctx, () => {
    const reg = readRegistry(w.ctx);
    addWatch(reg, { id: ART, cliId: SID1, now: 2 });
    writeRegistry(w.ctx, reg);
  });
  assert.equal(await done, 0);
  assert.deepEqual(Object.keys(readRegistry(w.ctx).artifacts).sort(), [ART, 'ChildArtifact1234'].sort(), 'both writes survive');
  assert.equal(existsSync(lockFile(w)), false);
});

/* ---------------------------------------------------------------- config */

test('config comments.relay | pollMin | maxPollMin: saved and shown; a bad value is refused', () => {
  const w = hookWorld();
  const cfgRun = (...a) => w.run(['config', ...a], NO_ENV);
  assert.equal(cfgRun('comments.relay', 'false').status, 0);
  assert.equal(cfgRun('comments.pollMin', '5').status, 0);
  assert.equal(cfgRun('comments.maxPollMin', '120').status, 0);
  const saved = JSON.parse(readFileSync(join(w.stateDir, 'config.json'), 'utf8'));
  assert.deepEqual(saved.comments, { relay: false, pollMin: 5, maxPollMin: 120 });
  assert.notEqual(cfgRun('comments.relay', 'maybe').status, 0);
  assert.notEqual(cfgRun('comments.pollMin', '0').status, 0);
  assert.notEqual(cfgRun('comments.maxPollMin', '5000').status, 0);
  assert.notEqual(cfgRun('comments.pollMin', '3.5').status, 0);
});

test('cli: `comments watch|list|seen` through cli.mjs prints JSON and updates the registry', () => {
  const w = hookWorld();
  const run = (...a) => { const r = w.run(['comments', ...a, '--json'], NO_ENV); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout); };
  assert.equal(run('watch', URL1, '--session', SID1).added, true);
  assert.equal(run('list').entries[0].due, true);
  assert.equal(run('seen', URL1, '--threads', 't1:1').changed[0].reason, 'new');
  assert.equal(run('list').entries[0].due, false);
  assert.equal(urlOf(ART), URL1);
});
