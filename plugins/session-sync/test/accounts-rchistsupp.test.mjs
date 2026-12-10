/** 0.9.6: history-suppression rows are deleted with the identity rewrite; the final rename retries and falls back to an in-place write. Fixtures only. */
import './sandbox-env.mjs';
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync, statSync, utimesSync, readdirSync, renameSync as renameSyncReal } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { rewriteTranscript, inspectBuffer, replaceFile } from '../lib/accounts/transcript-identity.mjs';

const T = { acct: '9697bf57-0000-4000-8000-000000000001', org: '337397ec-0000-4000-8000-000000000002' };
const ID = '241e5da8-0000-4000-8000-000000000005';
const dirs = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const mk = () => { const d = mkdtempSync(join(tmpdir(), 'hs-')); dirs.push(d); return d; };
const hs = (cause, extra = {}) => JSON.stringify({ type: 'history-suppression', sessionId: ID, cause, ts: 1, ...extra });
const keep1 = '{"type":"user","message":{"content":"café  spaced \\"history-suppression\\""}}';
const keep2 = '{"type":"assistant","message":{"content":"ok"}}';
const cred = (org) => JSON.stringify({ type: 'attachment', attachment: { type: 'credential_org', organizationUuid: org, accountUuid: T.acct } });
function file(d, lines, eol = '\n') { const f = join(d, `${ID}.jsonl`); writeFileSync(f, lines.join(eol) + eol); return f; }
const opts = (d, extra = {}) => ({ apply: true, live: new Set(), quietMs: 0, backupDir: join(d, 'bk'), ...extra });
const old = (f) => { const t = new Date(Date.now() - 3600_000); utimesSync(f, t, t); };

test('H1 history-suppression rows are removed, every other byte identical, one backup', () => {
  const d = mk();
  const f = file(d, [keep1, hs('restored_owner_mismatch', { vetoedAgainstAccountUuid: 'x' }), keep2, hs('migration'), hs('migration')]);
  old(f); const before = readFileSync(f); const mt = statSync(f).mtimeMs;
  const r = rewriteTranscript(f, T, opts(d));
  assert.equal(r.status, 'changed'); assert.equal(r.hs, 3); assert.equal(r.rows, 0); assert.equal(r.writePath, 'rename');
  assert.equal(readFileSync(f, 'utf8'), keep1 + '\n' + keep2 + '\n');   // a string that merely mentions the word stays
  assert.deepEqual(readFileSync(join(d, 'bk', `${ID}.identity.jsonl`)), before);
  assert.equal(statSync(f).mtimeMs, mt);
  assert.deepEqual(readdirSync(d).filter((n) => n.endsWith('.tmp')), []);
});

test('H2 mixed with identity rows and CRLF; a file of only suppression rows plus normal rows', () => {
  const d = mk();
  const f = file(d, [keep1, hs('migration'), cred('aaaaaaaa-0000-4000-8000-000000000009'), keep2], '\r\n');
  old(f);
  const r = rewriteTranscript(f, T, opts(d));
  assert.equal(r.rows, 1); assert.equal(r.hs, 1);
  const lines = readFileSync(f, 'utf8').split('\r\n');
  assert.equal(lines[0], keep1); assert.equal(JSON.parse(lines[1]).attachment.organizationUuid, T.org); assert.equal(lines[2], keep2); assert.equal(lines.length, 4);
  const g = file(mk(), [hs('migration'), hs('migration'), keep1]); old(g);
  const r2 = rewriteTranscript(g, T, { apply: true, live: new Set(), quietMs: 0, backupDir: join(dirs[dirs.length - 1], 'bk') });
  assert.equal(r2.hs, 2); assert.equal(readFileSync(g, 'utf8'), keep1 + '\n');
});

test('H3 a suppression row at the end without a newline is removed', () => {
  const d = mk();
  const f = join(d, `${ID}.jsonl`); writeFileSync(f, keep1 + '\n' + hs('migration')); old(f);
  assert.equal(rewriteTranscript(f, T, opts(d)).hs, 1);
  assert.equal(readFileSync(f, 'utf8'), keep1 + '\n');
});

test('H4 dry run counts and changes nothing; inspectBuffer ignores an unparsable line', () => {
  const d = mk();
  const f = file(d, [keep1, hs('migration'), '{"type":"history-suppression" broken']); const before = readFileSync(f);
  const r = rewriteTranscript(f, T, { apply: false });
  assert.equal(r.status, 'would-change'); assert.equal(r.hs, 1); assert.equal(r.unparsable, 1);
  assert.deepEqual(readFileSync(f), before);
  assert.ok(!existsSync(join(d, 'bk')));
  assert.equal(inspectBuffer(Buffer.from(keep1 + '\n'), T).hs, 0);
});

test('H5 refused while a CLI holds the transcript, nothing changes', () => {
  const d = mk(); const f = file(d, [keep1, hs('migration')]); old(f); const before = readFileSync(f);
  assert.equal(rewriteTranscript(f, T, opts(d, { live: new Set([ID]) })).status, 'refused-live');
  assert.deepEqual(readFileSync(f), before);
});

test('H6 a rename that fails with EPERM is retried, then succeeds', () => {
  const d = mk(); const f = file(d, [keep1, hs('migration'), keep2]); old(f);
  let n = 0; const sleeps = [];
  const renameFn = (a, b) => { if (++n <= 2) throw Object.assign(new Error('busy'), { code: 'EPERM' }); return renameSyncReal(a, b); };
  const r = rewriteTranscript(f, T, opts(d, { renameFn, sleepFn: (ms) => sleeps.push(ms) }));
  assert.equal(r.status, 'changed'); assert.equal(r.writePath, 'rename'); assert.equal(n, 3); assert.equal(sleeps.length, 2);
  assert.equal(readFileSync(f, 'utf8'), keep1 + '\n' + keep2 + '\n');
});

test('H7 a rename that keeps failing falls back to an in-place write and removes the temp file', () => {
  const d = mk(); const f = file(d, [keep1, hs('migration'), keep2]); old(f); const mt = statSync(f).mtimeMs;
  const before = readFileSync(f); let n = 0;
  const renameFn = () => { n++; throw Object.assign(new Error('busy'), { code: 'EBUSY' }); };
  const r = rewriteTranscript(f, T, opts(d, { renameFn, sleepFn: () => {} }));
  assert.equal(r.status, 'changed'); assert.equal(r.writePath, 'in-place'); assert.equal(n, 5);
  assert.equal(readFileSync(f, 'utf8'), keep1 + '\n' + keep2 + '\n');
  assert.deepEqual(readFileSync(join(d, 'bk', `${ID}.identity.jsonl`)), before);
  assert.deepEqual(readdirSync(d).filter((x) => x.endsWith('.tmp')), []);
  assert.equal(statSync(f).mtimeMs, mt);
});

test('H8 the fallback does not write when the target changed meanwhile', () => {
  const d = mk(); const f = file(d, [keep1, hs('migration')]); old(f);
  const renameFn = () => { writeFileSync(f, keep1 + '\nnew line from a CLI\n'); throw Object.assign(new Error('busy'), { code: 'EPERM' }); };
  const r = rewriteTranscript(f, T, opts(d, { renameFn, sleepFn: () => {} }));
  assert.equal(r.status, 'aborted'); assert.equal(r.reason, 'file-changed');
  assert.equal(readFileSync(f, 'utf8'), keep1 + '\nnew line from a CLI\n');
  assert.deepEqual(readdirSync(d).filter((x) => x.endsWith('.tmp')), []);
});

test('H9 a non-busy rename error is not retried', () => {
  const d = mk(); const tmp = join(d, 'a.tmp'); const tgt = join(d, 'b'); writeFileSync(tmp, 'x'); writeFileSync(tgt, 'y');
  let n = 0;
  assert.throws(() => replaceFile(tmp, tgt, statSync(tgt), { renameFn: () => { n++; throw Object.assign(new Error('x'), { code: 'ENOSPC' }); }, sleepFn: () => {} }), { code: 'ENOSPC' });
  assert.equal(n, 1);
});

test('H10 a CRLF file whose last line is a suppression row with no newline keeps the previous terminator', () => {
  const d = mk(); const f = join(d, `${ID}.jsonl`); writeFileSync(f, keep1 + '\r\n' + keep2 + '\r\n' + hs('migration')); old(f);
  const r = rewriteTranscript(f, T, opts(d));
  assert.equal(r.status, 'changed'); assert.equal(r.hs, 1);
  assert.equal(readFileSync(f, 'utf8'), keep1 + '\r\n' + keep2 + '\r\n');
});

test('H11 an in-place write that fails keeps the finished copy and reports the damage', () => {
  const d = mk(); const f = file(d, [keep1, hs('migration'), keep2]); old(f);
  const renameFn = () => { throw Object.assign(new Error('busy'), { code: 'EPERM' }); };
  const writeFn = () => { throw Object.assign(new Error('disk'), { code: 'ENOSPC' }); };
  const r = rewriteTranscript(f, T, opts(d, { renameFn, sleepFn: () => {}, writeFn }));
  assert.equal(r.status, 'error'); assert.equal(r.reason, 'in-place-failed'); assert.equal(r.damaged, true);
  assert.equal(readFileSync(r.tmp, 'utf8'), keep1 + '\n' + keep2 + '\n');   // the finished copy survives
  assert.ok(existsSync(join(d, 'bk', `${ID}.identity.jsonl`)));
});
