/**
 * The trim of bookkeeping rows in very long chats (0.13.0, lib/accounts/rctrim.mjs). Synthetic stores and transcripts only, in temp folders;
 * the process list, the disk and `now` are injected, so nothing here starts PowerShell and nothing touches a real chat.
 */
import './sandbox-env.mjs';   // must stay the first import: a run without --import must still never touch ~/.claude/session-sync (guard: sandbox.test.mjs)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, appendFileSync, statSync, utimesSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { makeRoot, addFolder, putRecord, uuid, setMtime } from './fixtures/store.mjs';
import { trimOne, trimStep, trimCandidates, cleanTrimTemps, trimStateFile, loadTrimState, classifyRow, trimDue, TRIM_OVER_LIMIT, trimHold, trimAtQuit } from '../lib/accounts/rctrim.mjs';
import { stopIdleCli } from '../lib/accounts/rcrepair.mjs';
import { parseClaudeAlive } from '../lib/accounts/proc.mjs';
import { writeHome, homeFile } from '../lib/home/state.mjs';

const ME = '00000000-0000-4000-8000-0000000000a1';
const ORG = uuid('f', 1);
const NOW = Date.parse('2026-12-20T12:00:00Z');
const OLD = NOW - 3600_000;
const keyOf = (n) => `C:\\synthetic\\project-${n}`.replace(/[^a-zA-Z0-9]/g, '-');
const cliOf = (n) => uuid('d', n);

function world() {
  const r = makeRoot('trim');
  writeFileSync(join(r.userData, 'config.json'), JSON.stringify({ lastKnownAccountUuid: ME }));
  const projects = join(r.root, 'projects');
  mkdirSync(projects, { recursive: true });
  const folder = addFolder(r.store, ME, ORG);
  r.ctx.platform = 'win32';
  r.ctx.setNow(NOW);
  return { ...r, projects, folder };
}
function chat(w, n, text, { rec = {}, mtime = OLD } = {}) {
  putRecord(w.folder.path, n, { lastActivityAt: new Date(NOW - 3600_000).toISOString(), remoteControlUserEnabled: true, ...rec });
  mkdirSync(join(w.projects, keyOf(n)), { recursive: true });
  const file = join(w.projects, keyOf(n), `${cliOf(n)}.jsonl`);
  writeFileSync(file, text);
  setMtime(file, mtime);
  return file;
}
const one = (w, n, file, o = {}) => ({ id: `local_${uuid('c', n)}`, cli: cliOf(n), file, running: false, ...o });
const seams = (o = {}) => ({ liveCliIds: () => new Set(), statfs: () => ({ bavail: 1e9, bsize: 4096 }), ...o });
const strays = (file) => readdirSync(join(file, '..')).filter((x) => x.endsWith('.tmp'));
const U = (i) => `{"type":"user","uuid":"u${i}","message":"m${i}"}`;
const B = (i, extra = '') => `{"type":"bridge-session","sessionId":"s","bridgeSessionId":"b${i}","lastSequenceNum":${i}${extra}}`;

/** A fixture with every rule; `drop` rows are the ones that must go. */
function fixture() {
  const rows = []; // [text, drop]
  const add = (t, d = false) => rows.push([t, d]);
  add(U(1));
  for (let i = 0; i < 3; i++) add('{"type":"mode","mode":"m' + i + '"}', true);   // the last mode row of the file is the closing one
  for (let i = 0; i < 3; i++) add('{"type":"custom-title","customTitle":"t' + i + '"}', i < 2);
  add('{"type":"agent-name","agentName":"a1"}', true); add('{"type":"agent-name","agentName":"a2"}');
  add('{"type":"last-prompt","lastPrompt":"p1"}', true); add('{"type":"last-prompt","lastPrompt":"p2"}');
  add('{"type":"frame-link","n":1}', true); add('{"type":"frame-link","n":2}');                         // no frameUrl: the last one stays
  add('{"type":"frame-link","frameUrl":"u","n":3}'); add('{"type":"frame-link","frameUrl":"u","n":4}');  // with a frameUrl: never dropped
  add('{"type":"pr-link","prUrl":"x","n":1}', true); add('{"type":"pr-link","prUrl":"x","n":2}'); add('{"type":"pr-link","prUrl":"y","n":1}');
  add('{"type":"atis-latch","atis":"v","n":1}', true); add('{"type":"atis-latch","atis":"v","n":2}'); add('{"type":"atis-latch","atis":"w","n":1}');
  for (let i = 0; i < 130; i++) { add(B(i), i < 30); if (i % 40 === 0) add(U(100 + i)); }              // 130 links: the last 100 stay
  add(B(999, ',"uuid":"keepme"'));                                                                       // a link row with a uuid
  add('{"type":"mode","mode":"broken'); add('{"type":"bridge-session", nope');                          // rows that do not parse
  for (let i = 0; i < 250; i++) { add('{"type":"queue-operation","operation":"enqueue"}', i < 150); add('{"type":"queue-operation","operation":"dequeue"}', i < 150); } // queue empty after every pair; the cut is the last empty point with >= 200 after it: 500 rows, so the first 150 pairs go
  add('{"type":"queue-operation","operation":"enqueue","uuid":"q"}');
  // R6: data-flow-records rows (no uuid) are never bookkeeping: all of them stay, in place, byte for byte, between rows that go and rows that stay
  for (let i = 0; i < 5; i++) { add(`{"type":"data-flow-records","records":[${i}],"n":${i}}`); if (i % 2 === 0) add('{"type":"mode","mode":"between"}', true); }
  add(U(2)); add('{"type":"mode","mode":"last"}');
  return rows;
}
const render = (rows, eol = '\n', last = true, keep = false) => rows.filter(([, d]) => keep || !d).map(([t]) => t).join(eol) + (last ? eol : '');

test('every drop rule; uuid rows and rows that do not parse are kept; the rest is byte for byte', async () => {
  const w = world(); const rows = fixture();
  // the queue rule: only a cut with >= 200 later queue rows: recompute from the fixture the expected drop count (first 50 pairs = 100 rows)
  const file = chat(w, 1, render(rows, '\n', true, true));
  const r = await trimOne(w.ctx, one(w, 1, file), seams());
  assert.equal(r.status, 'trimmed', JSON.stringify(r));
  assert.equal(readFileSync(file, 'utf8'), render(rows));
  assert.equal(readFileSync(file, 'utf8').split('\n').filter((l) => l.startsWith('{"type":"data-flow-records"')).length, 5, 'R6: every data-flow-records row survived');
  assert.equal(r.dropped['data-flow-records'], undefined);
  assert.equal(r.rowsBefore, rows.length);
  assert.equal(r.rowsAfter, rows.filter(([, d]) => !d).length);
  assert.deepEqual(Object.keys(r.dropped).sort(), ['agent-name', 'atis-latch', 'bridge-session', 'custom-title', 'frame-link', 'last-prompt', 'mode', 'pr-link', 'queue-operation']);
  assert.deepEqual(strays(file), []);
});

test('\\r\\n rows and a missing last newline stay byte for byte (also when the last row is kept)', async () => {
  const w = world(); const rows = fixture();
  const text = render(rows, '\r\n', false, true);
  const file = chat(w, 2, text);
  assert.equal((await trimOne(w.ctx, one(w, 2, file), seams())).status, 'trimmed');
  assert.equal(readFileSync(file, 'utf8'), render(rows, '\r\n', false));
  assert.ok(!readFileSync(file, 'utf8').endsWith('\n'));
});

test('a chunk smaller than a row gives the same result (rows spanning reads)', async () => {
  const w = world(); const rows = fixture();
  const file = chat(w, 3, render(rows, '\r\n', true, true));
  assert.equal((await trimOne(w.ctx, one(w, 3, file), seams({ chunk: 7 }))).status, 'trimmed');
  assert.equal(readFileSync(file, 'utf8'), render(rows, '\r\n'));
});

test('nothing to trim: no write, state says so; a row with a uuid or one that does not parse is never a candidate', async () => {
  const w = world();
  const text = [U(1), '{"type":"mode","mode":"a","uuid":"z"}', '{"type":"mode","mode":"b","uuid":"z2"}', '{"type":"mode","mode":"broken', B(1, ',"uuid":"k"')].join('\n') + '\n';
  const file = chat(w, 4, text);
  assert.equal(classifyRow(Buffer.from('{"type":"mode","uuid":"x"}')), null);
  assert.equal(classifyRow(Buffer.from('{"type":"mode","mode":"b')), null);
  const r = await trimOne(w.ctx, one(w, 4, file), seams());
  assert.equal(r.status, 'nothing-to-trim');
  assert.equal(readFileSync(file, 'utf8'), text);
  assert.equal(loadTrimState(w.ctx).files[cliOf(4)].status, 'nothing-to-trim');
  assert.ok(!existsSync(join(w.acc, 'rc-restore')), 'no backup for no write');
});

test('a full backup comes first, size checked; the new mtime is at most 2 s after the original', async () => {
  const w = world(); const rows = fixture(); const orig = render(rows, '\n', true, true);
  const file = chat(w, 5, orig);
  const r = await trimOne(w.ctx, one(w, 5, file), seams());
  assert.equal(r.status, 'trimmed');
  assert.ok(r.backup.endsWith(`${cliOf(5)}.trim.jsonl`));
  assert.equal(readFileSync(r.backup, 'utf8'), orig);
  assert.ok(statSync(file).mtimeMs <= OLD + 2000 + 1 && statSync(file).mtimeMs >= OLD + 1500, String(statSync(file).mtimeMs - OLD));
});

test('a tampered temp file means no swap, the original untouched, the temp file removed', async () => {
  const w = world(); const orig = render(fixture(), '\n', true, true);
  const file = chat(w, 6, orig);
  const r = await trimOne(w.ctx, one(w, 6, file), seams({ afterRead: (f) => { const t = `${f}.trim-${process.pid}.tmp`; appendFileSync(t, '{"type":"user","uuid":"evil"}\n'); } }));
  assert.equal(r.status, 'check-failed');
  assert.equal(readFileSync(file, 'utf8'), orig);
  assert.deepEqual(strays(file), []);
  assert.equal(loadTrimState(w.ctx).files[cliOf(6)].status, 'check-failed');
  assert.equal(trimDue(loadTrimState(w.ctx).files[cliOf(6)], 90000, { rows: 85000 }), false, 'not retried until the rules change');
});

test('a same-size change inside a kept bookkeeping row of the temp file is caught too (no swap)', async () => {
  const w = world(); const orig = render(fixture(), '\n', true, true);
  const file = chat(w, 19, orig);
  const r = await trimOne(w.ctx, one(w, 19, file), seams({ afterRead: (f) => { const t = `${f}.trim-${process.pid}.tmp`; writeFileSync(t, readFileSync(t, 'utf8').replace('"mode":"last"', '"mode":"lost"')); } }));
  assert.equal(r.status, 'check-failed');
  assert.equal(readFileSync(file, 'utf8'), orig); assert.deepEqual(strays(file), []);
});

test('R3 a read or write error (EIO, EEXIST) is no verdict on the copy: status error, no state entry, the original untouched, the temp file removed, due again later', async () => {
  for (const [n, code] of [[20, 'EIO'], [21, 'EEXIST']]) {
    const w = world(); const orig = render(fixture(), '\n', true, true);
    const file = chat(w, n, orig);
    const r = await trimOne(w.ctx, one(w, n, file), seams({ afterRead: () => { throw Object.assign(new Error(`${code}: made up`), { code }); } }));
    assert.equal(r.status, 'error', code);
    assert.equal(loadTrimState(w.ctx).files[cliOf(n)], undefined, `${code}: nothing is remembered, so the chat is tried again`);
    assert.equal(readFileSync(file, 'utf8'), orig);
    assert.deepEqual(strays(file), []);
    const again = await trimOne(w.ctx, one(w, n, file), seams());
    assert.equal(again.status, 'trimmed', 'the next try works');
  }
});

test('no write when: the process runs, the list is unknown, the record runs, the file is recent, disk is low or unknown', async () => {
  const w = world(); const orig = render(fixture(), '\n', true, true);
  const file = chat(w, 7, orig);
  const check = async (why, o, c = {}) => {
    const r = await trimOne(w.ctx, one(w, 7, file, c), seams(o));
    assert.equal(r.status, 'skipped', why); assert.equal(r.reason, why);
    assert.equal(readFileSync(file, 'utf8'), orig, why); assert.deepEqual(strays(file), [], why);
  };
  await check('live', { liveCliIds: () => new Set([cliOf(7).toUpperCase()]) });
  await check('unknown-processes', { liveCliIds: () => null });
  await check('running', {}, { running: true });
  await check('low-disk', { statfs: () => ({ bavail: 1, bsize: 4096 }) });
  await check('disk-unknown', { statfs: () => { throw new Error('no answer'); } });
  setMtime(file, NOW - 10_000);
  await check('recent', {});
  assert.ok(!existsSync(join(w.acc, 'rc-restore')));
});

test('a file that changed before the swap is not replaced (and a process that appears under the lock stops the write)', async () => {
  const w = world(); const orig = render(fixture(), '\n', true, true);
  const file = chat(w, 8, orig);
  let r = await trimOne(w.ctx, one(w, 8, file), seams({ beforeSwap: (f) => appendFileSync(f, '{"type":"user","uuid":"late"}\n') }));
  assert.equal(r.status, 'busy'); assert.equal(r.reason, 'file-changed');
  assert.equal(readFileSync(file, 'utf8'), orig + '{"type":"user","uuid":"late"}\n');
  assert.deepEqual(strays(file), []);
  const file2 = chat(w, 9, orig); let calls = 0;
  r = await trimOne(w.ctx, one(w, 9, file2), seams({ liveCliIds: () => (++calls >= 2 ? new Set([cliOf(9)]) : new Set()) }));
  assert.equal(r.status, 'skipped'); assert.equal(r.reason, 'live');
  assert.equal(readFileSync(file2, 'utf8'), orig); assert.ok(!existsSync(join(w.acc, 'rc-restore')));
});

test('a swap that stays busy fails with the original untouched (no in-place write)', async () => {
  const w = world(); const orig = render(fixture(), '\n', true, true);
  const file = chat(w, 10, orig);
  const r = await trimOne(w.ctx, one(w, 10, file), seams({ renameFn: () => { throw Object.assign(new Error('x'), { code: 'EBUSY' }); }, sleepFn: () => {}, backoffMs: [1, 1] }));
  assert.equal(r.status, 'busy'); assert.equal(r.reason, 'busy');
  assert.equal(readFileSync(file, 'utf8'), orig); assert.deepEqual(strays(file), []);
});

test('--dry-run: reads and checks, writes nothing (no swap, no backup, no temp file)', async () => {
  const w = world(); const rows = fixture(); const orig = render(rows, '\n', true, true);
  const file = chat(w, 11, orig);
  assert.equal((await trimOne(w.ctx, one(w, 11, file), seams({ dryRun: true, liveCliIds: () => null }))).reason, 'unknown-processes');   // 0.14.1: the live gate applies to a dry run
  const r = await trimOne(w.ctx, one(w, 11, file), seams({ dryRun: true }));
  assert.equal(r.status, 'would-trim'); assert.equal(r.rowsAfter, rows.filter(([, d]) => !d).length);
  assert.equal(readFileSync(file, 'utf8'), orig); assert.deepEqual(strays(file), []);
  assert.ok(!existsSync(join(w.acc, 'rc-restore'))); assert.ok(!existsSync(trimStateFile(w.ctx)));
});

test('90,000 rows are read in small pieces (never the whole file at once) and still check out', async () => {
  const w = world(); const lines = [];
  for (let i = 0; i < 90_000; i++) lines.push(i % 3 === 0 ? `{"type":"mode","mode":"m${i}"}` : U(i));
  const text = lines.join('\n') + '\n'; const file = chat(w, 12, text);
  const reads = [];
  const r = await trimOne(w.ctx, one(w, 12, file), seams({ chunk: 256 * 1024, onRead: (n) => reads.push(n) }));
  assert.equal(r.status, 'trimmed'); assert.equal(r.rowsAfter, 60_001);
  assert.ok(Math.max(...reads) <= 256 * 1024 && reads.length > 10, `reads ${reads.length}`);
  assert.ok(statSync(file).size < text.length);
});

test('trimStep: off by default, nothing while the app is stopped, small chats counted and not due', async () => {
  const w = world(); const rows = fixture(); const big = render(rows, '\n', true, true);
  const f1 = chat(w, 13, big); chat(w, 14, big + big); const f3 = chat(w, 15, U(1) + '\n');
  const base = seams({ projects: w.projects, minBytes: 100, settings: { enabled: true, rows: 50000 }, force: false });
  assert.deepEqual(await trimStep(w.ctx, { ...base, settings: { enabled: false, rows: 85000 } }), { ran: false, reason: 'disabled' });
  assert.deepEqual(await trimStep(w.ctx, { ...base, appRunning: false }), { ran: false, reason: 'app-not-running' });
  assert.equal(readFileSync(f1, 'utf8'), big, 'nothing was written while off');
  // rows below the configured limit: counted and cached, nothing due
  assert.equal((await trimStep(w.ctx, { ...base, settings: { enabled: true, rows: 85000 } })).reason, 'none-due');
  assert.ok(Object.values(loadTrimState(w.ctx).files).every((e) => e.status === 'counted'));
  const reads = []; const r = await trimStep(w.ctx, { ...base, settings: { enabled: true, rows: 50000 }, onRead: (n) => reads.push(n) });
  assert.equal(r.reason, 'none-due', 'a fixture of ~700 rows is below the smallest allowed limit');
  assert.equal(readFileSync(f3, 'utf8'), U(1) + '\n');
});

test('trimStep with enough rows trims one chat, logs one line with an 8-character id, and is throttled afterwards', async () => {
  const w = world(); const lines = [];
  for (let i = 0; i < 60_000; i++) lines.push(i % 3 === 0 ? `{"type":"mode","mode":"m${i}"}` : U(i));
  const text = lines.join('\n') + '\n';
  const f1 = chat(w, 16, text); const f2 = chat(w, 17, text);
  const log = [];
  const o = seams({ projects: w.projects, minBytes: 100, settings: { enabled: true, rows: 50000 }, log: (l) => log.push(l) });
  const r = await trimStep(w.ctx, o);
  assert.equal(r.ran, true); assert.equal(r.result.status, 'trimmed');
  assert.equal(log.length, 1); assert.match(log[0], /^rc-trim: trimmed [0-9a-f]{8}, rows 60000 -> 40001$/); assert.ok(!log[0].includes(cliOf(16)));
  assert.equal([f1, f2].filter((f) => readFileSync(f, 'utf8') === text).length, 1, 'exactly one chat was trimmed');
  assert.deepEqual(await trimStep(w.ctx, o), { ran: false, reason: 'throttled' });
  w.ctx.setNow(NOW + 31 * 60_000);
  const r2 = await trimStep(w.ctx, { ...o, now: NOW + 31 * 60_000 });
  assert.equal(r2.result.status, 'trimmed', 'the other chat, 30 minutes later');
  assert.equal(loadTrimState(w.ctx).files[cliOf(16)].rowsAfter + loadTrimState(w.ctx).files[cliOf(17)].rowsAfter, 80_002);
});

test('over the limit after the trim: reported once, not retried', async () => {
  const w = world(); const lines = [];
  for (let i = 0; i < TRIM_OVER_LIMIT + 300; i++) lines.push(U(i));
  lines.push('{"type":"mode","mode":"a"}', '{"type":"mode","mode":"b"}');
  const file = chat(w, 18, lines.join('\n') + '\n'); const log = [];
  const o = seams({ projects: w.projects, minBytes: 100, settings: { enabled: true, rows: 85000 }, log: (l) => log.push(l), force: true });
  const r = await trimStep(w.ctx, o);
  assert.equal(r.result.status, 'over-limit'); assert.equal(r.firstReport, true); assert.equal(log.length, 1);
  assert.equal(loadTrimState(w.ctx).files[cliOf(18)].reported, true);
  assert.equal((await trimStep(w.ctx, o)).reason, 'none-due', 'same file, same verdict: no second look');
  assert.equal(log.length, 1);
  assert.ok(readFileSync(file, 'utf8').includes('"mode":"b"') && !readFileSync(file, 'utf8').includes('"mode":"a"'));
});

test('retry rules: trimmed again only after 5000 more rows; over-limit only when the count falls; check-failed never; new rules forget all', () => {
  const s = { rows: 85000 };
  assert.equal(trimDue({ status: 'trimmed', rowsAfter: 80000 }, 84000, s), false);
  assert.equal(trimDue({ status: 'trimmed', rowsAfter: 80000 }, 85000, s), true);
  assert.equal(trimDue({ status: 'nothing-to-trim', rowsAfter: 86000, rowsBefore: 86000 }, 90000, s), false);
  assert.equal(trimDue({ status: 'over-limit', rowsAfter: 101000 }, 102000, s), false);
  assert.equal(trimDue({ status: 'over-limit', rowsAfter: 101000 }, 100500, s), true);
  assert.equal(trimDue({ status: 'check-failed' }, 90000, s), false);
  assert.equal(trimDue({ status: 'busy' }, 90000, s), true);
  assert.equal(trimDue(undefined, 84999, s), false);
  const w = world(); mkdirSync(w.acc, { recursive: true });
  writeFileSync(trimStateFile(w.ctx), JSON.stringify({ v: 1, rules: 0, files: { x: { status: 'check-failed' } } }));
  assert.deepEqual(loadTrimState(w.ctx).files, {});
});

test('candidates: eligible chats with a big enough transcript, biggest first; archived, off and scheduled chats are not', () => {
  const w = world();
  chat(w, 20, 'x'.repeat(500)); chat(w, 21, 'x'.repeat(900));
  chat(w, 22, 'x'.repeat(900), { rec: { isArchived: true } }); chat(w, 23, 'x'.repeat(900), { rec: { remoteControlUserEnabled: false } });
  chat(w, 24, 'x'.repeat(900), { rec: { scheduledTaskId: 't' } }); chat(w, 25, 'x'.repeat(50));
  assert.deepEqual(trimCandidates(w.ctx, ME, { projects: w.projects, minBytes: 100 }).map((c) => c.cli), [cliOf(21), cliOf(20)]);
});

test('A6 cleanTrimTemps: a dead process\'s temp file is removed, a live one\'s is kept, a file of any other name is never touched', () => {
  const w = world();
  const file = chat(w, 30, 'x'.repeat(500));
  const dir = join(file, '..');
  const base = `${cliOf(30)}.jsonl`;
  const dead = join(dir, `${base}.trim-111.tmp`); const live = join(dir, `${base}.trim-222.tmp`);
  const others = [`${base}.rcident.tmp`, `${base}.trim-abc.tmp`, `${base}.trim-111.bak`, `notes.trim-111.tmp`, `${cliOf(31)}.jsonl.trim-111.tmp`, `${base}.1.trim-111.tmp`];
  for (const f of [dead, live, ...others.map((n) => join(dir, n))]) writeFileSync(f, 'tmp');
  const log = [];
  const n = cleanTrimTemps([file, file], { pidAlive: (pid) => pid === 222, log: (l) => log.push(l) });
  assert.equal(n, 1);
  assert.equal(existsSync(dead), false, 'the dead process\'s file is gone');
  assert.equal(existsSync(live), true, 'a trim under way keeps its file');
  for (const nme of others) assert.equal(existsSync(join(dir, nme)), true, `${nme} is not a trim temp of this chat: untouched`);
  assert.equal(existsSync(file), true, 'the transcript itself is never touched');
  assert.equal(log.length, 1);
  assert.doesNotMatch(log[0], new RegExp(cliOf(30)), 'the line names no full session id');
  assert.equal(cleanTrimTemps(['C:\\no\\such\\dir\\x.jsonl'], { pidAlive: () => false }), 0, 'a missing folder is not an error');
  const mine = join(dir, `${base}.trim-${process.pid}.tmp`); writeFileSync(mine, 'tmp');
  cleanTrimTemps([file], {});
  assert.equal(existsSync(mine), true, 'with the real liveness check, a temp file of this very process is kept');
});

test('A6 trimStep removes the dead process\'s temp file of a candidate chat before it looks at anything', async () => {
  const w = world();
  const file = chat(w, 32, 'x'.repeat(500));
  const dead = `${file}.trim-333.tmp`; const live = `${file}.trim-444.tmp`;
  writeFileSync(dead, 'tmp'); writeFileSync(live, 'tmp');
  const r = await trimStep(w.ctx, seams({ projects: w.projects, minBytes: 100, settings: { enabled: true, rows: 85000 }, force: true, pidAlive: (pid) => pid === 444 }));
  assert.equal(r.ran, false, 'nothing is due in a 500-byte chat');
  assert.equal(existsSync(dead), false);
  assert.equal(existsSync(live), true);
  assert.equal(existsSync(file), true);
});

test('R1 trimStep also removes the old temp file of a dead identity rewrite, but not while the chat is shorter than it', async () => {
  const w = world();
  const file = chat(w, 33, 'x'.repeat(500));
  const old = new Date(Date.now() - 2 * 86400_000);
  const dead = `${file}.555.1.rcident.tmp`; const cut = `${file}.556.1.rcident.tmp`;
  for (const f of [dead, cut]) { writeFileSync(f, f === cut ? 'x'.repeat(900) : 'tmp'); utimesSync(f, old, old); }
  await trimStep(w.ctx, seams({ projects: w.projects, minBytes: 100, settings: { enabled: true, rows: 85000 }, force: true, pidAlive: () => false, now: Date.now() }));
  assert.equal(existsSync(dead), false);
  assert.equal(existsSync(cut), true, 'larger than its chat: the finished copy of a cut-short chat stays');
});

test('P6 trimStep passes over a due chat that is live, running or just written; one process listing per step and only when something is due; the throttle starts only for a real attempt; an unreadable list trims nothing', async () => {
  const w = world(); const lines = [];
  for (let i = 0; i < 60_000; i++) lines.push(i % 3 === 0 ? `{"type":"mode","mode":"m${i}"}` : U(i));
  const text = lines.join('\n') + '\n';
  const fBig = chat(w, 30, text + U(1) + '\n'.repeat(1) + 'x'.repeat(10));   // the biggest file
  const fLive = chat(w, 31, text + U(2));
  const fRun = chat(w, 32, text + U(3), { rec: { isRunning: true } });
  const fNew = chat(w, 33, text + U(4), { mtime: NOW + 3600_000 });   // written "just now" for the whole test
  const fOk = chat(w, 34, text);
  const before = [fBig, fLive, fRun, fNew, fOk].map((f) => readFileSync(f, 'utf8'));
  let calls = 0; let list = [cliOf(30), cliOf(31)];
  const o = seams({ projects: w.projects, minBytes: 100, settings: { enabled: true, rows: 50000 }, liveCliIds: () => { calls++; return list === null ? null : new Set(list); } });
  // 1 the list cannot be read: nothing is trimmed, nothing is throttled
  list = null;
  assert.deepEqual(await trimStep(w.ctx, o), { ran: false, reason: 'unknown-processes' });
  assert.equal(calls, 1);
  assert.equal(loadTrimState(w.ctx).lastStepAt, undefined, 'no attempt, no throttle');
  assert.deepEqual([fBig, fLive, fRun, fNew, fOk].map((f) => readFileSync(f, 'utf8')), before);
  // 2 the biggest is live, two more are running or just written: the one that may be trimmed is
  list = [cliOf(30), cliOf(31)]; calls = 0;
  const r = await trimStep(w.ctx, o);
  assert.equal(r.ran, true); assert.equal(r.result.status, 'trimmed'); assert.equal(r.result.cli, cliOf(34));
  assert.equal(calls, 1 + 2, 'one listing to pick, then the trim\'s own two (before and inside the lock)');
  assert.deepEqual([fBig, fLive, fRun, fNew].map((f) => readFileSync(f, 'utf8')), before.slice(0, 4));
  assert.equal(loadTrimState(w.ctx).lastStepAt, NOW, 'a real attempt starts the throttle');
  // 3 nothing is left that may be trimmed: no attempt, so no throttle, and the next step looks again
  w.ctx.setNow(NOW + 31 * 60_000); calls = 0;
  const o3 = { ...o, now: NOW + 31 * 60_000 };
  const r3 = await trimStep(w.ctx, o3);
  assert.deepEqual([r3.ran, r3.reason], [false, 'none-due']);
  assert.equal(calls, 1);
  assert.equal(loadTrimState(w.ctx).lastStepAt, NOW, 'the throttle is still the old one: nothing was attempted');
  // 4 nothing due at all: the process list is not read
  calls = 0;
  const r4 = await trimStep(w.ctx, { ...o3, settings: { enabled: true, rows: 99000 } });
  assert.equal(r4.reason, 'none-due'); assert.equal(calls, 0);
  // 5 the chat that was live is free later: it is the biggest and goes first
  list = []; w.ctx.setNow(NOW + 62 * 60_000);
  const r5 = await trimStep(w.ctx, { ...o, now: NOW + 62 * 60_000 });
  assert.equal(r5.result.cli, cliOf(30));
});

test('B a step whose chosen chat turns live before the trim (the picking listing said no, the trim\'s own said yes) was no attempt: the throttle goes back to what it was', async () => {
  const w = world();
  const lines = [];
  for (let i = 0; i < 60_000; i++) lines.push(i % 3 === 0 ? `{"type":"mode","mode":"m${i}"}` : U(i));
  const text = lines.join('\n') + '\n';
  const fA = chat(w, 40, text); const fB = chat(w, 41, text + U(1));
  const base = { projects: w.projects, minBytes: 100, settings: { enabled: true, rows: 50000 } };
  // 1 no step ran before: the refused attempt leaves no lastStepAt at all
  let calls = 0;
  const flip = (cli) => () => { calls++; return calls === 1 ? new Set() : new Set([cli]); };
  const r1 = await trimStep(w.ctx, seams({ ...base, liveCliIds: flip(cliOf(41)) }));
  assert.equal(r1.ran, true); assert.deepEqual([r1.result.status, r1.result.reason], ['skipped', 'live']);
  assert.equal(r1.result.cli, cliOf(41));
  assert.equal(loadTrimState(w.ctx).lastStepAt, undefined, 'a refused pick starts no throttle');
  // 2 a real attempt happened earlier: the refused one keeps its time, not its own
  const r2 = await trimStep(w.ctx, seams({ ...base, force: true, liveCliIds: () => new Set([cliOf(41)]) }));
  assert.equal(r2.result.status, 'trimmed'); assert.equal(r2.result.cli, cliOf(40));
  assert.equal(loadTrimState(w.ctx).lastStepAt, NOW);
  const later = NOW + 31 * 60_000; w.ctx.setNow(later); calls = 0;
  const r3 = await trimStep(w.ctx, seams({ ...base, now: later, liveCliIds: flip(cliOf(41)) }));
  assert.deepEqual([r3.result.status, r3.result.reason, r3.result.cli], ['skipped', 'live', cliOf(41)]);
  assert.equal(loadTrimState(w.ctx).lastStepAt, NOW, 'the throttle is still the time of the real attempt');
  assert.equal(readFileSync(fB, 'utf8'), text + U(1), 'the live chat is untouched');
  assert.ok(readFileSync(fA, 'utf8').length < text.length, 'sanity: the first chat was trimmed');
});

/* ---- final round, T2: an error that never goes away must not hold up the other chats ---- */

const MINUTE = 60_000;
const rowsText = (n, pad = '') => Array.from({ length: n }, (_, i) => (i % 3 === 0 ? `{"type":"mode","mode":"m${i}${pad}"}` : U(i))).join('\n') + '\n';

test('T2 a chat whose trim keeps failing is passed over for 1 h, then 4 h, then 24 h, and the next chat is trimmed meanwhile; a changed size or a success forgets it', async () => {
  const w = world();
  const fA = chat(w, 30, rowsText(60_000, 'x'.repeat(40)));   // the biggest
  const fB = chat(w, 31, rowsText(60_000));
  const textB = readFileSync(fB, 'utf8');
  const log = [];
  let failA = true;
  const o = (now) => seams({ projects: w.projects, minBytes: 100, settings: { enabled: true, rows: 50000 }, now, log: (l) => log.push(l), afterRead: (f) => { if (failA && f === fA) throw Object.assign(new Error('EPERM: made up'), { code: 'EIO' }); } });
  const step = async (min) => { w.ctx.setNow(NOW + min * MINUTE); return trimStep(w.ctx, { ...o(NOW + min * MINUTE) }); };
  const failOf = () => loadTrimState(w.ctx).files[cliOf(30)]?.fail;

  const r0 = await step(0);
  assert.equal(r0.result.status, 'error', 'the biggest chat is tried first and fails');
  assert.deepEqual([failOf().n, failOf().at], [1, NOW]);
  const r1 = await step(31);
  assert.equal(r1.result.status, 'trimmed', '31 minutes later the failing chat is passed over and the next one is trimmed');
  assert.notEqual(readFileSync(fB, 'utf8'), textB);
  assert.equal(readFileSync(fA, 'utf8').length > 0 && existsSync(fA), true);
  const r2 = await step(62 + 5);   // 67 min after the first error: an hour has passed
  assert.equal(r2.result?.status, 'error', 'after an hour it is tried again');
  assert.equal(failOf().n, 2);
  const r3 = await step(67 + 31);
  assert.equal(r3.reason, 'none-due', '4 h interval after the second error: passed over, and nothing else is due');
  const r4 = await step(67 + 4 * 60 + 1);
  assert.equal(r4.result?.status, 'error', 'after 4 h it is tried again');
  assert.equal(failOf().n, 3);
  const r5 = await step(67 + 4 * 60 + 1 + 23 * 60);
  assert.equal(r5.reason, 'none-due', 'a third error: 24 h');
  // the file changes size: forgotten, tried at the next step
  writeFileSync(fA, `${readFileSync(fA, 'utf8')}${U(1)}\n`); setMtime(fA, OLD);
  const r6 = await step(67 + 4 * 60 + 1 + 23 * 60 + 31);
  assert.equal(r6.result?.status, 'error', 'a changed file is looked at again at once');
  assert.equal(failOf().n, 1, 'the count starts again');
  // a success forgets it
  failA = false;
  const r7 = await step(67 + 4 * 60 + 1 + 23 * 60 + 31 + 61);
  assert.equal(r7.result?.status, 'trimmed');
  assert.equal(loadTrimState(w.ctx).files[cliOf(30)].fail, undefined);
});

test('0.14.1 every candidate is judged in one step (also throttled), and a dry run applies the live gate and names why', async () => {
  const w = world();
  const text = rowsText(60_000);
  for (let i = 50; i < 57; i++) chat(w, i, text);
  const live = new Set(Array.from({ length: 6 }, (_, i) => cliOf(50 + i)));
  const o = seams({ projects: w.projects, minBytes: 100, settings: { enabled: true, rows: 50000 }, liveCliIds: () => live });
  const dry = await trimStep(w.ctx, { ...o, dryRun: true, force: true });
  assert.equal(dry.result.cli, cliOf(56));
  assert.equal(dry.passedOver.length, 6);
  assert.ok(dry.passedOver.every((p) => p.reason === 'live' && p.rows === 60_000));
  assert.deepEqual(loadTrimState(w.ctx).files, {}, 'a dry run keeps no state');
  const file = join(w.projects, keyOf(50), `${cliOf(50)}.jsonl`);
  assert.equal((await trimOne(w.ctx, one(w, 50, file), { ...o, dryRun: true })).reason, 'live');
  w.ctx.setNow(NOW);
  const r = await trimStep(w.ctx, o);
  assert.equal(r.result.cli, cliOf(56));
  assert.equal(Object.keys(loadTrimState(w.ctx).files).length, 7, 'all seven counted in one step');
  chat(w, 57, text);
  assert.equal((await trimStep(w.ctx, o)).reason, 'throttled');
  assert.equal(loadTrimState(w.ctx).files[cliOf(57)].rowsBefore, 60_000, 'judged while throttled');
});

test('trimHold: a chat still to be trimmed is held; a trimmed, failed or unknown one is not; off with the trim or with holdReconnect', () => {
  const w = world();
  const on = { enabled: true, rows: 85000, holdReconnect: true };
  mkdirSync(join(trimStateFile(w.ctx), '..'), { recursive: true });
  writeFileSync(trimStateFile(w.ctx), JSON.stringify({ v: 1, rules: 1, files: {
    [cliOf(1)]: { status: 'counted', rowsBefore: 90000, rowsAfter: null },
    [cliOf(2)]: { status: 'trimmed', rowsBefore: 90000, rowsAfter: 40000 },
    [cliOf(3)]: { status: 'counted', rowsBefore: 90000, rowsAfter: null, fail: { at: NOW, n: 1, size: 1 } },
    [cliOf(4)]: { status: 'counted', rowsBefore: 100, rowsAfter: null },
    [cliOf(5)]: { status: 'trimmed', rowsBefore: 90000, rowsAfter: 40000, seen: { size: 1, mtimeMs: 1, rows: 90000 } },
  } }));
  const hold = trimHold(w.ctx, on);
  assert.deepEqual([1, 2, 3, 4, 5, 6].map((n) => hold(cliOf(n).toUpperCase())), [true, false, false, false, true, false]);
  assert.equal(trimHold(w.ctx, { ...on, enabled: false }), undefined);
  assert.equal(trimHold(w.ctx, { ...on, holdReconnect: false }), undefined);
});

test('trimAtQuit: every due chat in one go, also one whose record still says running; a live CLI blocks its chat; stops when the app is back; off by default', async () => {
  const mk = () => { const w = world(); const f = [chat(w, 1, render(fixture(), '\n', true, true), { rec: { isRunning: true } }), chat(w, 2, render(fixture(), '\n', true, true)), chat(w, 3, render(fixture(), '\n', true, true))]; return { w, f }; };
  const on = { enabled: true, rows: 600, trimAtQuit: true };
  const o = (w, over = {}) => ({ ...seams({ liveCliIds: () => new Set([cliOf(3)]) }), claudeAlive: async () => false, settings: on, appRunning: () => false, projects: w.projects, minBytes: 1, ...over });
  const a = mk(); let beats = 0;
  const r = await trimAtQuit(a.w.ctx, o(a.w, { between: () => beats++ }));
  assert.deepEqual(r.results.map((x) => [x.cli, x.status]).sort(), [[cliOf(1), 'trimmed'], [cliOf(2), 'trimmed']].sort());
  assert.equal(beats, 2);
  assert.equal(readFileSync(a.f[2], 'utf8'), render(fixture(), '\n', true, true), 'the live chat is untouched');
  const b = mk(); let calls = 0;
  const back = await trimAtQuit(b.w.ctx, o(b.w, { appRunning: () => ++calls > 1 }));
  assert.equal(back.reason, 'app-back'); assert.equal(back.results.length, 1);
  const c = mk();
  assert.equal((await trimAtQuit(c.w.ctx, o(c.w, { settings: { ...on, trimAtQuit: false } }))).reason, 'disabled');
  assert.ok(!existsSync(trimStateFile(c.w.ctx)));
});

test('idle stop-and-trim: only with rcTrim.idleStop, only a chat idle 30 minutes; the CLI is stopped, then the chat is trimmed', async () => {
  const on = { enabled: true, rows: 600, idleStop: true };
  const go = async ({ settings = on, mtime = OLD, running = false, resume = true } = {}) => {
    const w = world(); const orig = render(fixture(), '\n', true, true);
    const f = chat(w, 1, orig, { mtime, rec: { isRunning: running } });
    otherHome(w);
    let live = true; const stops = []; const logs = [];
    const stopIdle = (c) => stopIdleCli(w.ctx, { id: c.id, cli: c.cli, transcript: c.file,
      listProcs: async () => (live ? [{ pid: 4242, ids: [cliOf(1)], resume: resume ? [cliOf(1)] : [] }] : []),
      stopPids: (p) => { stops.push(...p); live = false; return p; } });
    const r = await trimStep(w.ctx, { ...seams({ liveCliIds: () => new Set(live ? [cliOf(1)] : []) }), settings, stopIdle, appRunning: true, projects: w.projects, minBytes: 1, log: (l) => logs.push(l) });
    return { r, stops, logs, same: readFileSync(f, 'utf8') === orig };
  };
  const a = await go();
  assert.deepEqual(a.stops, [4242]);
  assert.equal(a.r.result?.status, 'trimmed', JSON.stringify([a.r.reason, a.r.result, a.logs]));
  for (const o of [{ settings: { ...on, idleStop: false } }, { mtime: NOW - 29 * 60_000 }, { running: true }, { resume: false }]) {
    const b = await go(o);
    assert.deepEqual([b.stops, b.same], [[], true], JSON.stringify(o));
  }
});

/** A home chat that is none of the test chats: the idle stop stops nothing while the home is unknown. */
const otherHome = (w) => writeHome(w.ctx, { cliSessionId: uuid('e', 9), localId: `local_${uuid('c', 9)}`, setAt: NOW });

/** One idle live chat per number in `ns`, a real stopIdleCli over fake processes. `stop(pid, live)` may leave the process alive or make the listing unreadable. */
function idleWorld(ns, { stop, over = {} } = {}) {
  const w = world(); const orig = render(fixture(), '\n', true, true);
  const files = ns.map((n) => chat(w, n, orig));
  otherHome(w);
  const live = new Set(ns.map(cliOf)); const stops = []; const logs = []; const st = { unreadable: false };
  const listProcs = async () => (st.unreadable ? null : ns.filter((n) => live.has(cliOf(n))).map((n) => ({ pid: n, ids: [cliOf(n)], resume: [cliOf(n)] })));
  const stopPids = (pids) => { for (const p of pids) { stops.push(p); if (stop) stop(p, st, live); else live.delete(cliOf(p)); } return pids; };
  const stopIdle = (c) => stopIdleCli(w.ctx, { id: c.id, cli: c.cli, transcript: c.file, listProcs, stopPids });
  const o = { ...seams({ liveCliIds: () => new Set(live) }), settings: { enabled: true, rows: 600, idleStop: true }, stopIdle, appRunning: true, projects: w.projects, minBytes: 1, log: (l) => logs.push(l), ...over };
  return { w, files, orig, stops, logs, o, stopIdle, live };
}

test('idle stop never stops the session-sync home chat, by CLI id or record id, with no `home wait` running', async () => {
  for (const home of [{ cliSessionId: cliOf(1), localId: null }, { cliSessionId: uuid('e', 9), localId: `local_${uuid('c', 1)}` }]) {
    const a = idleWorld([1]);
    writeHome(a.w.ctx, { ...home, setAt: NOW });
    const r = await trimStep(a.w.ctx, a.o);
    assert.deepEqual([a.stops, r.result], [[], undefined], JSON.stringify(home));
    assert.equal(readFileSync(a.files[0], 'utf8'), a.orig);
    const direct = await a.stopIdle({ id: `local_${uuid('c', 1)}`, cli: cliOf(1), file: a.files[0] });
    assert.deepEqual([direct.ok, direct.reason, a.stops], [false, 'home-chat', []], JSON.stringify(home));
  }
  const b = idleWorld([1]);
  writeHome(b.w.ctx, { cliSessionId: uuid('e', 9), localId: `local_${uuid('c', 9)}`, setAt: NOW });
  await trimStep(b.w.ctx, b.o);
  assert.deepEqual(b.stops, [1], 'another chat is still stopped');
  const c = idleWorld([1]);
  mkdirSync(c.w.ctx.acc, { recursive: true });
  writeFileSync(homeFile(c.w.ctx), '{ not json');
  await trimStep(c.w.ctx, c.o);
  assert.deepEqual(c.stops, [], 'a home file that cannot be read: nothing is stopped');
});

test('idle stop stops nothing while home.json is missing, unreadable or invalid, and records why', async () => {
  const cases = {
    'home-missing': (file) => rmSync(file),
    'home-unreadable': (file) => { rmSync(file); mkdirSync(file); },
    'home-invalid': (file) => writeFileSync(file, '{"v":1,"cliSessionId":"nope"}'),
  };
  for (const [why, spoil] of Object.entries(cases)) {
    const a = idleWorld([1]);
    spoil(homeFile(a.w.ctx));
    const direct = await a.stopIdle({ id: `local_${uuid('c', 1)}`, cli: cliOf(1), file: a.files[0] });
    assert.deepEqual([direct.ok, direct.reason, direct.attempted], [false, why, false]);
    const r = await trimStep(a.w.ctx, a.o);
    await trimStep(a.w.ctx, a.o);
    assert.deepEqual([a.stops, r.result], [[], undefined], why);
    assert.equal(readFileSync(a.files[0], 'utf8'), a.orig);
    assert.equal(loadTrimState(a.w.ctx).idleBlocked?.reason, why);
    assert.equal(a.logs.filter((l) => l.includes(why)).length, 1, 'logged once while the reason stays the same');
    if (why === 'home-unreadable') rmSync(homeFile(a.w.ctx), { recursive: true });
    otherHome(a.w);
    await trimStep(a.w.ctx, a.o);
    assert.deepEqual(a.stops, [1], 'with the home chat known again the idle chat is stopped');
    assert.equal(loadTrimState(a.w.ctx).idleBlocked, undefined);
  }
});

test('idle stop: one stop per pass, also when the check after it fails or still shows the CLI; the outcome is recorded and throttles', async () => {
  const cases = {
    'unreadable listing after the stop': (p, st, live) => { live.delete(cliOf(p)); st.unreadable = true; },
    'the CLI is still there': () => {},
  };
  for (const [name, stop] of Object.entries(cases)) {
    const a = idleWorld([1, 2], { stop });
    const r = await trimStep(a.w.ctx, a.o);
    assert.equal(a.stops.length, 1, name);
    assert.equal(r.reason, 'stop-unconfirmed', `${name}: ${JSON.stringify(r)}`);
    assert.deepEqual(a.files.map((f) => readFileSync(f, 'utf8') === a.orig), [true, true], name);
    const s = loadTrimState(a.w.ctx);
    assert.equal(s.lastStepAt, NOW, name);
    assert.deepEqual([s.lastStop.cli, s.lastStop.ok], [cliOf(a.stops[0]), false], name);
    assert.ok(a.logs.some((l) => /stopped .*could not confirm/.test(l)), a.logs.join('|'));
    assert.equal((await trimStep(a.w.ctx, a.o)).reason, 'throttled', name);
    assert.equal(a.stops.length, 1, name);
  }
});

test('idle stop: a trim refused after a successful stop keeps the throttle, so the next pass stops nothing', async () => {
  // the listing the trim itself reads still names the stopped chat: the trim is gated
  const a = idleWorld([1, 2], { over: { liveCliIds: () => new Set([cliOf(1), cliOf(2)]) } });
  const r = await trimStep(a.w.ctx, a.o);
  assert.deepEqual([a.stops.length, r.result?.reason], [1, 'live'], JSON.stringify(r));
  assert.equal(loadTrimState(a.w.ctx).lastStepAt, NOW);
  assert.equal((await trimStep(a.w.ctx, a.o)).reason, 'throttled');
  assert.equal(a.stops.length, 1);
});

test('trimAtQuit: only when no Claude process of any kind is alive, checked at the start and again right before each write; an unreadable list does nothing', async () => {
  const on = { enabled: true, rows: 600, trimAtQuit: true };
  const orig = render(fixture(), '\n', true, true);
  // a terminal `claude --continue` names no chat on its command line: the per-chat list is empty while it runs
  for (const [name, answers, reason] of [['alive at the start', [true], 'claude-alive'], ['unreadable', [null], 'claude-unknown'], ['starts before the write', [false, true], 'claude-alive'],
    ['unreadable before the write', [false, null], 'claude-unknown'], ['the probe throws', ['throw'], 'claude-unknown']]) {
    const w = world(); const files = [1, 2].map((n) => chat(w, n, orig)); let i = 0;
    const claudeAlive = async () => { const a = answers[Math.min(i++, answers.length - 1)]; if (a === 'throw') throw new Error('x'); return a; };
    const r = await trimAtQuit(w.ctx, { ...seams(), claudeAlive, settings: on, appRunning: () => false, projects: w.projects, minBytes: 1 });
    assert.equal(r.reason, reason, `${name}: ${JSON.stringify(r)}`);
    assert.deepEqual(files.map((f) => readFileSync(f, 'utf8') === orig), [true, true], name);
    assert.deepEqual(files.map((f) => strays(f).length), [0, 0], name);
  }
});

test('idle stop: too little disk stops nothing, a refused chat is not asked again for 30 minutes, and a dry run removes no temp file', async () => {
  const a = idleWorld([1], { over: { statfs: () => ({ bavail: 1, bsize: 4096 }) } });
  await trimStep(a.w.ctx, a.o);
  assert.deepEqual(a.stops, []);
  const b = idleWorld([1]); let asked = 0;
  const o = { ...b.o, stopIdle: async () => { asked++; return { ok: false, reason: 'busy-background' }; } };
  await trimStep(b.w.ctx, o); await trimStep(b.w.ctx, o);
  assert.equal(asked, 1);
  b.w.ctx.setNow(NOW + 31 * 60_000);
  await trimStep(b.w.ctx, o);
  assert.equal(asked, 2);
  const tmp = `${b.files[0]}.trim-999999.tmp`; writeFileSync(tmp, 'x');
  await trimStep(b.w.ctx, { ...o, dryRun: true, pidAlive: () => false });
  assert.ok(existsSync(tmp));
});

test('parseClaudeAlive: claude.exe or a node running claude-code is alive; an incomplete or unreadable list is unknown', () => {
  const out = (...l) => [...l, 'ok-end', ''].join('\r\n');
  assert.equal(parseClaudeAlive(out()), false);
  assert.equal(parseClaudeAlive(out('P\tnode.exe\t"C:\\node.exe" C:\\Users\\x\\.claude\\plugins\\cache\\session-sync\\lib\\cli.mjs accounts wait')), false);
  assert.equal(parseClaudeAlive(out('P\tclaude.exe\tclaude --continue')), true);
  assert.equal(parseClaudeAlive(out('P\tclaude.exe\t')), true);
  assert.equal(parseClaudeAlive(out('P\tnode.exe\t"node" "C:\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js" -r')), true);
  assert.equal(parseClaudeAlive(out('P\tnode.exe\t')), null);
  assert.equal(parseClaudeAlive('P\tclaude.exe\tclaude'), null, 'no end mark');
  assert.equal(parseClaudeAlive(out('garbage')), null);
});
