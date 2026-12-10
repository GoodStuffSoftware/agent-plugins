/** 0.9.5: transcript identity rewrite. Fixtures in temp folders only; never the live store. */
import './sandbox-env.mjs';
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync, readdirSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { rewriteTranscript } from '../lib/accounts/transcript-identity.mjs';

const T = { acct: '9697bf57-0000-4000-8000-000000000001', org: '337397ec-0000-4000-8000-000000000002' };
const OLD_ORG = '2ffc5480-0000-4000-8000-000000000003';
const OLD_ACCT = 'f237a702-0000-4000-8000-000000000004';
const ID = '241e5da8-0000-4000-8000-000000000005';
const dirs = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const mk = () => { const d = mkdtempSync(join(tmpdir(), 'ti-')); dirs.push(d); return d; };
const cred = (org, acct) => JSON.stringify({ type: 'attachment', attachment: { type: 'credential_org', organizationUuid: org, ...(acct ? { accountUuid: acct } : {}) } });
const keep = '{"type":"user","message":{"content":"café \\u00e9  spaced"}}';

function file(d, lines, eol = '\n') { const f = join(d, `${ID}.jsonl`); writeFileSync(f, lines.join(eol) + eol); return f; }
const opts = (d, extra = {}) => ({ apply: true, live: new Set(), backupDir: join(d, 'bk'), ...extra });

test('rewrites only the foreign rows; other lines stay byte-identical; backup made', () => {
  const d = mk();
  const f = file(d, [keep, cred(OLD_ORG, OLD_ACCT), keep, cred(OLD_ORG), cred(T.org, T.acct)]);
  const before = readFileSync(f);
  const r = rewriteTranscript(f, T, opts(d));
  assert.equal(r.status, 'changed'); assert.equal(r.rows, 2);
  const lines = readFileSync(f, 'utf8').split('\n');
  assert.equal(lines[0], keep); assert.equal(lines[2], keep); assert.equal(lines[4], cred(T.org, T.acct));
  assert.equal(JSON.parse(lines[1]).attachment.organizationUuid, T.org);
  assert.equal(JSON.parse(lines[3]).attachment.accountUuid, T.acct);
  assert.deepEqual(readFileSync(join(d, 'bk', `${ID}.jsonl`)), before);
  assert.ok(!existsSync(`${f}.rcident.tmp`));
});

test('already correct: no write, no backup', () => {
  const d = mk();
  const f = file(d, [keep, cred(T.org, T.acct)]);
  const before = readFileSync(f);
  const r = rewriteTranscript(f, T, opts(d));
  assert.equal(r.status, 'unchanged');
  assert.deepEqual(readFileSync(f), before);
  assert.ok(!existsSync(join(d, 'bk')));
});

test('CRLF rows keep their \\r', () => {
  const d = mk();
  const f = file(d, [keep, cred(OLD_ORG, OLD_ACCT)], '\r\n');
  assert.equal(rewriteTranscript(f, T, opts(d)).status, 'changed');
  const raw = readFileSync(f, 'utf8');
  assert.ok(raw.includes(`"${T.org}"`) && raw.split('\r\n').length === 3 && !raw.includes(OLD_ORG));
});

test('preCompactOrganizations holds only the target org', () => {
  const d = mk();
  const row = JSON.stringify({ type: 'system', compactMetadata: { preCompactOrganizations: [OLD_ORG, T.org] } });
  const f = file(d, [keep, row]);
  assert.equal(rewriteTranscript(f, T, opts(d)).status, 'changed');
  assert.deepEqual(JSON.parse(readFileSync(f, 'utf8').split('\n')[1]).compactMetadata.preCompactOrganizations, [T.org]);
});

test('dry run writes nothing; live CLI and unknown list refuse', () => {
  const d = mk();
  const f = file(d, [cred(OLD_ORG, OLD_ACCT)]);
  const before = readFileSync(f);
  assert.equal(rewriteTranscript(f, T, { apply: false, live: new Set() }).status, 'would-change');
  assert.equal(rewriteTranscript(f, T, opts(d, { live: new Set([ID]) })).status, 'refused-live');
  assert.equal(rewriteTranscript(f, T, opts(d, { live: null })).status, 'refused-unknown');
  assert.deepEqual(readFileSync(f), before);
  assert.ok(!existsSync(join(d, 'bk')));
});

test('aborts when the file changes during the run', () => {
  const d = mk();
  const f = file(d, [cred(OLD_ORG, OLD_ACCT)]);
  const r = rewriteTranscript(f, T, opts(d, { beforeRename: () => { writeFileSync(f, readFileSync(f) + keep + '\n'); utimesSync(f, new Date(), new Date(Date.now() + 5000)); } }));
  assert.equal(r.status, 'aborted');
  assert.ok(readFileSync(f, 'utf8').includes(OLD_ORG));
  assert.deepEqual(readdirSync(d).filter((n) => n.endsWith('.tmp')), []);
});
