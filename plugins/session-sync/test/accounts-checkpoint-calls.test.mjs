/**
 * 0.11.0 `accounts ready --checkpoint`: `send.calls` (one ready-made send_message argument set per planned session, in the order of `send.to`),
 * the one-message instruction line, and the pin on `checkpointMessage()` (agent-companion 0.31.97 parses its first line, so the text never changes).
 * Fixture stores, homes and transcripts only.
 */

import './sandbox-env.mjs';   // must stay the first import: a run without --import must still never touch ~/.claude/session-sync (guard: sandbox.test.mjs)
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkpointFacts, formatCheckpoint, checkpointMessage, CHECKPOINT_LINE } from '../lib/accounts/checkpoint.mjs';
import { makeRoot, addFolder, putRecord, uuid, recordId } from './fixtures/store.mjs';

const A = uuid('a', 1);
const OA = uuid('1', 1);
const tmps = [];
afterEach(() => { for (const d of tmps.splice(0)) try { rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } });

const iso = (ms) => new Date(ms).toISOString();
const asst = (ms) => JSON.stringify({
  parentUuid: null, isSidechain: false,
  message: { model: 'claude-x', role: 'assistant', content: [{ type: 'text', text: 'ok' }], stop_reason: null, usage: { input_tokens: 3, cache_creation_input_tokens: 1000, cache_read_input_tokens: 100000, output_tokens: 7 } },
  requestId: 'r', type: 'assistant', uuid: 'u', timestamp: iso(ms),
});

/** One account, a home, and `n` idle sessions whose last turn ended `10 + i` minutes ago (so the order newest first is 1, 2, 3, ...). */
function build(n) {
  const r = makeRoot('ckpt-calls');
  tmps.push(r.root);
  const home = mkdtempSync(join(tmpdir(), 'ss-ckpt-calls-home-'));
  tmps.push(home);
  const f = addFolder(r.store, A, OA);
  const now = r.ctx.now();
  for (let i = 1; i <= n; i++) {
    putRecord(f.path, i, { title: `Session ${i}`, lastActivityAt: iso(now - 5 * 60000) });
    const dir = join(home, '.claude', 'projects', `C--synthetic-project-${i}`.replace(/[^a-zA-Z0-9]/g, '-'));
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${uuid('d', i)}.jsonl`);
    writeFileSync(file, `${asst(now - (10 + i) * 60000)}\n`);
    const m = (now - 12 * 60000) / 1000;
    utimesSync(file, m, m);
  }
  return { ctx: r.ctx, home, now };
}

test('send.calls matches send.to order and holds the exact message', () => {
  const w = build(3);
  const s = checkpointFacts(w.ctx, A, { home: w.home, now: w.now, send: true }).send;
  assert.equal(s.to.length, 3);
  assert.equal(s.calls.length, s.to.length);
  assert.deepEqual(s.calls.map((c) => c.session_id), s.to.map((t) => t.session));
  assert.deepEqual(s.calls.map((c) => c.session_id), [1, 2, 3].map(recordId), 'newest turn first, full local_ ids');
  for (const c of s.calls) {
    assert.deepEqual(Object.keys(c), ['session_id', 'message']);
    assert.equal(c.message, checkpointMessage());
    assert.equal(c.message, s.message);
  }
  const none = checkpointFacts(w.ctx, A, { home: w.home, now: w.now, send: true, self: [uuid('d', 1), uuid('d', 2), uuid('d', 3)] }).send;
  assert.deepEqual(none.calls, [], 'no planned session, no call');
  assert.equal(checkpointFacts(w.ctx, A, { home: w.home, now: w.now }).send, null, 'without --checkpoint there is no send block');
});

test('text says one message with N parallel calls', () => {
  const w = build(3);
  const lines = formatCheckpoint(checkpointFacts(w.ctx, A, { home: w.home, now: w.now, send: true }));
  const head = lines.find((l) => l.startsWith('checkpoint: '));
  assert.equal(head, 'checkpoint: 3 send_message calls, all in ONE message (parallel), arguments below; do not wait for replies; a refused send is only reported');
  for (let i = 1; i <= 3; i++) assert.ok(lines.includes(`  call ${i}: session_id ${recordId(i)}`), lines.join('\n'));
  const text = lines.join('\n');
  assert.equal(text.split(CHECKPOINT_LINE).length - 1, 1, 'the message text is printed once, not once per call');
  for (const l of checkpointMessage().split('\n')) assert.ok(lines.includes(`  | ${l}`), l);
  const one = formatCheckpoint(checkpointFacts(w.ctx, A, { home: w.home, now: w.now, send: true, self: [uuid('d', 1), uuid('d', 2)] }));
  assert.ok(one.some((l) => l.startsWith('checkpoint: 1 send_message calls, all in ONE message (parallel)')));
  const zero = formatCheckpoint(checkpointFacts(w.ctx, A, { home: w.home, now: w.now, send: true, self: [uuid('d', 1), uuid('d', 2), uuid('d', 3)] }));
  assert.ok(zero.some((l) => /^checkpoint: no send_message calls needed/.test(l)), zero.join('\n'));
  assert.ok(!zero.some((l) => l.startsWith('  | ')), 'no message when nothing is sent');
});

test('message text unchanged (CHECKPOINT line first)', () => {
  const m = checkpointMessage();
  assert.equal(m.split('\n')[0], CHECKPOINT_LINE);
  assert.equal(CHECKPOINT_LINE, 'CHECKPOINT: account switch (session-sync)');
  // byte for byte: agent-companion 0.31.97 acts on the first line, and the rest is what the session reads
  assert.equal(m, 'CHECKPOINT: account switch (session-sync)\nThe Claude app account is about to be switched. Save your decisions, open tasks and key facts to files and write the checkpoint marker as your checkpoint instructions say, then reply with one short line. Do not resume or start other work.');
  assert.equal(Buffer.byteLength(m, 'utf8'), m.length, 'plain ASCII');
});
