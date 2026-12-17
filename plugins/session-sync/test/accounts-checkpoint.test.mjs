/**
 * 0.5.28 pre-switch prep: the sessions-active list in `accounts ready` (title, context size, checkpoint state), the `--checkpoint` send plan
 * and its log, and the rule that transcript text is never carried. Fixture stores, homes and transcripts only.
 */

import './sandbox-env.mjs';   // must stay the first import: a run without --import must still never touch ~/.claude/session-sync (guard: sandbox.test.mjs)
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tailFacts, activeSessions, planSends, checkpointFacts, formatCheckpoint, readMarker, checkpointMessage, CHECKPOINT_LINE, sendsLog } from '../lib/accounts/checkpoint.mjs';
import { makeRoot, addFolder, putRecord, uuid, recordId } from './fixtures/store.mjs';

const A = uuid('a', 1);
const OA = uuid('1', 1);
const tmps = [];
afterEach(() => { for (const d of tmps.splice(0)) try { rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } });

const BODY = 'SECRET-BODY-TEXT-do-not-carry';
const iso = (ms) => new Date(ms).toISOString();
const asst = (ms, { cc = 1000, cr = 100000, inp = 3, tool = false, sidechain = false, model = 'claude-x' } = {}) => JSON.stringify({
  parentUuid: null, isSidechain: sidechain,
  message: { model, role: 'assistant', content: [tool ? { type: 'tool_use', id: 't1', name: 'Bash', input: { command: BODY } } : { type: 'text', text: BODY }], stop_reason: null, usage: { input_tokens: inp, cache_creation_input_tokens: cc, cache_read_input_tokens: cr, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: cc }, output_tokens: 7 } },
  requestId: 'r', type: 'assistant', uuid: 'u', timestamp: iso(ms),
});
const user = (ms) => JSON.stringify({ parentUuid: null, isSidechain: false, message: { role: 'user', content: BODY }, type: 'user', uuid: 'u2', timestamp: iso(ms) });
const compact = (ms) => JSON.stringify({ type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted', timestamp: iso(ms) });
const summary = (ms) => JSON.stringify({ type: 'user', isCompactSummary: true, message: { role: 'user', content: BODY }, timestamp: iso(ms) });

/** A store with one account, a home, and `n` sessions; `lines(i)` gives the transcript lines of session i; `age(i)` the minutes since its file was written. */
function build(specs) {
  const r = makeRoot('ckpt');
  tmps.push(r.root);
  const home = mkdtempSync(join(tmpdir(), 'ss-ckpt-home-'));
  tmps.push(home);
  const f = addFolder(r.store, A, OA);
  const now = r.ctx.now();
  specs.forEach((s, i) => {
    const n = i + 1;
    const over = { title: s.title ?? `Session ${n}`, lastActivityAt: iso(now - 5 * 60000), ...(s.rec ?? {}) };
    putRecord(f.path, n, over);
    const cwd = `C:\\synthetic\\project-${n}`;
    const dir = join(home, '.claude', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${uuid('d', n)}.jsonl`);
    writeFileSync(file, s.lines(now).join('\n') + '\n');
    const m = (now - (s.writtenMinAgo ?? 10) * 60000) / 1000;
    utimesSync(file, m, m);
  });
  const marker = (id, body) => {
    const d = join(home, '.claude', 'agent-companion', 'state', 'checkpoints');
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, `${id}.json`), typeof body === 'string' ? body : JSON.stringify(body));
  };
  return { r, ctx: r.ctx, home, now, marker };
}

test('tailFacts: last assistant time and context size (input + cache read + cache creation), no message text', () => {
  const w = build([{ lines: (now) => [user(now - 20 * 60000), asst(now - 15 * 60000, { cc: 500, cr: 40000, inp: 2 }), asst(now - 10 * 60000, { cc: 1000, cr: 100000, inp: 3 })] }]);
  const file = join(w.home, '.claude', 'projects', 'C--synthetic-project-1', `${uuid('d', 1)}.jsonl`);
  const t = tailFacts(file);
  assert.equal(t.lastAssistantAt, w.now - 10 * 60000);
  assert.equal(t.ctxTokens, 101003);
  assert.equal(t.midTurn, false);
  assert.equal(t.compactAfter, false);
  assert.ok(!JSON.stringify(t).includes(BODY));
});

test('tailFacts: a user line or a tool call last is mid-turn; a compact marker after the last turn means the size is unknown; sidechain and synthetic lines are ignored', () => {
  const w = build([
    { lines: (n) => [asst(n - 12 * 60000), user(n - 11 * 60000)] },
    { lines: (n) => [asst(n - 12 * 60000, { tool: true })] },
    { lines: (n) => [asst(n - 12 * 60000), compact(n - 11 * 60000), summary(n - 11 * 60000)] },
    { lines: (n) => [asst(n - 12 * 60000), asst(n - 2 * 60000, { sidechain: true }), asst(n - 1 * 60000, { model: '<synthetic>' })] },
  ]);
  const f = (i) => tailFacts(join(w.home, '.claude', 'projects', `C--synthetic-project-${i}`, `${uuid('d', i)}.jsonl`));
  assert.equal(f(1).midTurn, true);
  assert.equal(f(2).midTurn, true);
  assert.equal(f(3).midTurn, false);
  assert.equal(f(3).compactAfter, true);
  assert.equal(f(4).lastAssistantAt, w.now - 12 * 60000);
});

test('tailFacts: reads a long transcript from the tail (older than the block size) and an unreadable file is null', () => {
  const w = build([{ lines: (n) => [asst(n - 50 * 60000, { cr: 1 }), ...Array.from({ length: 700 }, (_, i) => JSON.stringify({ type: 'attachment', pad: 'x'.repeat(1000), i })), asst(n - 9 * 60000, { cr: 2000, cc: 0, inp: 0 })] }]);
  const file = join(w.home, '.claude', 'projects', 'C--synthetic-project-1', `${uuid('d', 1)}.jsonl`);
  assert.equal(tailFacts(file).ctxTokens, 2000);
  assert.equal(tailFacts(join(w.home, 'nope.jsonl')), null);
});

test('activeSessions: only sessions of the loaded account that ended a turn in the last 60 min, newest first, with size and checkpoint state', () => {
  const w = build([
    { title: 'Big one', lines: (n) => [asst(n - 30 * 60000, { cr: 150000, cc: 0, inp: 1 })] },
    { title: 'Small one', lines: (n) => [asst(n - 5 * 60000, { cr: 30000, cc: 0, inp: 1 })], writtenMinAgo: 5 },
    { title: 'Too old', lines: (n) => [asst(n - 90 * 60000)], writtenMinAgo: 90 },
    { title: 'Archived', rec: { isArchived: true }, lines: (n) => [asst(n - 5 * 60000)] },
  ]);
  w.marker(uuid('d', 1), { v: 1, at: iso(w.now - 20 * 60000), reason: 'account-switch', files: ['x.md'], summaryChars: 900 });
  const rows = activeSessions(w.ctx, A, { home: w.home, now: w.now });
  assert.deepEqual(rows.map((r) => r.title), ['Small one', 'Big one']);
  const big = rows[1];
  assert.equal(big.contextK, 150);
  assert.equal(big.big, true);
  assert.equal(big.checkpoint.newerThanLastTurn, true);
  assert.equal(rows[0].big, false);
  assert.equal(rows[0].checkpoint, null);
  assert.equal(rows[0].midTurn, false);
});

test('activeSessions: a session is another account\'s when its record sits in that account\'s folder; one listed twice is counted once', () => {
  const w = build([{ title: 'Mine', lines: (n) => [asst(n - 5 * 60000)] }]);
  const other = addFolder(w.r.store, uuid('b', 1), uuid('2', 2));
  putRecord(other.path, 7, { title: 'Theirs' });
  const dup = addFolder(w.r.store, A, uuid('3', 3));
  putRecord(dup.path, 1, { title: 'Mine' });
  const rows = activeSessions(w.ctx, A, { home: w.home, now: w.now });
  assert.deepEqual(rows.map((r) => r.title), ['Mine']);
});

test('checkpoint marker: named by the CLI id or the local_ id; a marker older than the last turn is not "newer"; an unreadable one is reported as such', () => {
  const w = build([
    { title: 'Cli id', lines: (n) => [asst(n - 10 * 60000)] },
    { title: 'Local id', lines: (n) => [asst(n - 10 * 60000)] },
    { title: 'Stale', lines: (n) => [asst(n - 10 * 60000)] },
    { title: 'Broken', lines: (n) => [asst(n - 10 * 60000)] },
  ]);
  w.marker(uuid('d', 1), { v: 1, at: iso(w.now - 5 * 60000) });
  w.marker(recordId(2), { v: 1, at: iso(w.now - 5 * 60000) });
  w.marker(uuid('d', 3), { v: 1, at: iso(w.now - 30 * 60000) });
  w.marker(uuid('d', 4), '{not json');
  const by = Object.fromEntries(activeSessions(w.ctx, A, { home: w.home, now: w.now }).map((r) => [r.title, r.checkpoint]));
  assert.equal(by['Cli id'].newerThanLastTurn, true);
  assert.equal(by['Local id'].newerThanLastTurn, true);
  assert.equal(by.Stale.newerThanLastTurn, false);
  assert.deepEqual(by.Broken, { at: null, newerThanLastTurn: false, reason: null });
  assert.equal(readMarker(w.home, ['../x', 'a'], 0), null);   // an id that is not a safe file name is never opened
});

test('planSends: skips this session, mid-turn sessions and ones already checkpointed since their last turn; at most 8, newest first', () => {
  const row = (i, o = {}) => ({ session: `local_${i}`, cliSessionId: `c${i}`, title: `T${i}`, midTurn: false, self: false, checkpoint: null, ...o });
  const rows = [row(1, { self: true }), row(2, { midTurn: true }), row(3, { checkpoint: { at: 'x', newerThanLastTurn: true } }), row(4, { checkpoint: { at: 'x', newerThanLastTurn: false } }),
    ...Array.from({ length: 9 }, (_, k) => row(10 + k))];
  const p = planSends(rows);
  assert.equal(p.send.length, 8);
  assert.deepEqual(p.send.slice(0, 2).map((s) => s.session), ['local_4', 'local_10']);
  assert.deepEqual(p.skipped.map((s) => s.reason), ['self', 'mid-turn', 'checkpoint-current', 'over-cap', 'over-cap']);
});

test('checkpointFacts: without send nothing is planned or logged; with send the plan, the message and one log line per session; self and mid-turn are skipped', () => {
  const w = build([
    { title: 'Idle', lines: (n) => [asst(n - 10 * 60000)] },
    { title: 'Me', lines: (n) => [asst(n - 10 * 60000)] },
    { title: 'Working', lines: (n) => [asst(n - 12 * 60000), user(n - 11 * 60000)] },
    { title: 'Just wrote', lines: (n) => [asst(n - 1 * 60000)], writtenMinAgo: 0.5 },
  ]);
  const plain = checkpointFacts(w.ctx, A, { home: w.home, now: w.now, self: [uuid('d', 2)] });
  assert.equal(plain.send, null);
  assert.equal(plain.sessions.length, 4);
  assert.equal(existsSync(sendsLog(w.ctx)), false);
  const go = checkpointFacts(w.ctx, A, { home: w.home, now: w.now, self: [uuid('d', 2)], send: true });
  assert.deepEqual(go.send.to.map((t) => t.title), ['Idle']);
  assert.deepEqual(go.send.skipped.map((s) => s.reason).sort(), ['mid-turn', 'mid-turn', 'self']);
  assert.ok(go.send.message.split('\n').slice(0, 3).includes(CHECKPOINT_LINE));
  const log = readFileSync(sendsLog(w.ctx), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(log.length, 1);
  assert.deepEqual(Object.keys(log[0]), ['at', 'session', 'result']);
  assert.equal(log[0].session, recordId(1).replace(/^local_/, '').slice(0, 8), 'the log keeps an 8-character prefix, not the full id');
  assert.ok(!JSON.stringify(go).includes(BODY), 'no transcript text is carried');
});

test('formatCheckpoint: titles, sizes, marker state, the /compact advice over 120k, and the send instruction; an unknown account says so', () => {
  const w = build([
    { title: 'Big one', lines: (n) => [asst(n - 30 * 60000, { cr: 150000, cc: 0, inp: 1 })] },
    { title: 'Small one', lines: (n) => [asst(n - 5 * 60000, { cr: 30000, cc: 0, inp: 1 })], writtenMinAgo: 5 },
  ]);
  w.marker(uuid('d', 2), { v: 1, at: iso(w.now - 20 * 60000) });
  const lines = formatCheckpoint(checkpointFacts(w.ctx, A, { home: w.home, now: w.now, send: true }));
  const text = lines.join('\n');
  assert.match(text, /sessions active in the last 60 min: 2/);
  assert.match(text, /Big one .*~150k tokens, no checkpoint; run \/compact after the checkpoint/);
  assert.match(text, /Small one .*~30k tokens, checkpoint \S+ \(older than the last turn\)$/m);
  assert.doesNotMatch(text, /Small one.*run \/compact/);
  assert.match(text, /checkpoint: 2 send_message calls, all in ONE message \(parallel\)/);   // the small one's marker is older than its last turn, so it is asked again
});

test('checkpointFacts: an unknown loaded account is reported, never thrown', () => {
  const w = build([]);
  const c = checkpointFacts(w.ctx, null, { home: w.home });
  assert.equal(c.checked, false);
  assert.match(formatCheckpoint(c)[0], /not checked/);
  assert.equal(checkpointMessage().split('\n')[0], CHECKPOINT_LINE);
});

test('0.5.29 marker reason: a pre-compact marker newer than the last turn is still sent; a model marker or one without a reason is skipped; JSON and text carry the reason', () => {
  const w = build([
    { title: 'Auto compacted', lines: (n) => [asst(n - 10 * 60000)] },
    { title: 'Offloaded', lines: (n) => [asst(n - 10 * 60000)] },
    { title: 'Old marker', lines: (n) => [asst(n - 10 * 60000)] },
  ]);
  w.marker(uuid('d', 1), { v: 1, at: iso(w.now - 5 * 60000), reason: 'pre-compact' });
  w.marker(uuid('d', 2), { v: 1, at: iso(w.now - 5 * 60000), reason: 'account switch' });
  w.marker(uuid('d', 3), { v: 1, at: iso(w.now - 5 * 60000) });
  assert.equal(readMarker(w.home, [uuid('d', 1)], w.now).reason, 'pre-compact');
  assert.equal(readMarker(w.home, [uuid('d', 3)], w.now).reason, null);
  const cp = checkpointFacts(w.ctx, A, { home: w.home, now: w.now, send: true });
  const by = Object.fromEntries(cp.sessions.map((r) => [r.title, r.checkpoint]));
  assert.equal(by['Auto compacted'].reason, 'pre-compact');
  assert.equal(by['Auto compacted'].newerThanLastTurn, true);
  assert.equal(by.Offloaded.reason, 'account switch');
  assert.equal(by['Old marker'].reason, null);
  assert.deepEqual(cp.send.to.map((t) => t.title), ['Auto compacted']);
  assert.deepEqual(cp.send.skipped.map((s) => s.reason), ['checkpoint-current', 'checkpoint-current']);
  const text = formatCheckpoint(cp).join('\n');
  assert.match(text, /Auto compacted .*checkpoint \S+ \(pre-compact, not an offload\)/);
  assert.match(text, /Offloaded .*checkpoint \S+ \(newer than the last turn\)/);
});
