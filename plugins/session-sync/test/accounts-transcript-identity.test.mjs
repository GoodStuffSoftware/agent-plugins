/** 0.9.5: transcript identity rewrite. Fixtures in temp folders only; never the live store. */
import './sandbox-env.mjs';
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync, readdirSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdirSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { rewriteTranscript, identityTarget, identityPass, MAX_ID_TRIES, cleanIdentityTemps } from '../lib/accounts/transcript-identity.mjs';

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
const opts = (d, extra = {}) => ({ apply: true, live: new Set(), quietMs: 0, backupDir: join(d, 'bk'), ...extra });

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
  assert.deepEqual(readFileSync(join(d, 'bk', `${ID}.identity.jsonl`)), before);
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

test('mtime is kept, and a file written in the last seconds is left like a running one', () => {
  const d = mk();
  const f = file(d, [keep, cred(OLD_ORG, OLD_ACCT)]);
  const old = new Date(Date.now() - 3600_000); utimesSync(f, old, old);
  assert.equal(rewriteTranscript(f, T, opts(d)).status, 'changed');
  assert.equal(Math.round(statSync(f).mtimeMs / 1000), Math.round(old.getTime() / 1000));
  const g = file(d, [keep, cred(OLD_ORG, OLD_ACCT)]);   // just written
  assert.equal(rewriteTranscript(g, T, opts(d, { quietMs: 15000 })).status, 'refused-recent');
});

test('the temp name is unique and the backup name is distinct', () => {
  const d = mk();
  const f = file(d, [keep, cred(OLD_ORG, OLD_ACCT)]);
  const r = rewriteTranscript(f, T, opts(d));
  assert.equal(r.status, 'changed');
  assert.deepEqual(readdirSync(join(d, 'bk')), [`${ID}.identity.jsonl`]);
  assert.ok(!readdirSync(d).some((n) => n.endsWith('.rcident.tmp')));
});

test('several org folders: the one recorded as loaded wins, else the newest record', () => {
  const d = mk();
  const A = T.acct; const O1 = 'aaaaaaaa-0000-4000-8000-000000000001'; const O2 = 'bbbbbbbb-0000-4000-8000-000000000002';
  const store = join(d, 'store');
  for (const o of [O1, O2]) mkdirSync(join(store, A, o), { recursive: true });
  writeFileSync(join(store, A, O1, 'local_1.json'), '{}'); writeFileSync(join(store, A, O1, 'local_2.json'), '{}');
  writeFileSync(join(store, A, O2, 'local_3.json'), '{}');
  const t1 = new Date(Date.now() - 100000); for (const n of ['local_1.json', 'local_2.json']) utimesSync(join(store, A, O1, n), t1, t1);
  const ctx = { store, userData: join(d, 'ud'), acc: join(d, 'acc'), now: () => Date.now() };
  assert.equal(identityTarget(ctx, A).org, O2, 'newest record');
});

test('a file that keeps failing is tried MAX_ID_TRIES times with a gap, then left', async () => {
  const d = mk();
  const A = T.acct;
  mkdirSync(join(d, 'store', A, T.org), { recursive: true });
  writeFileSync(join(d, 'store', A, T.org, 'local_1.json'), '{}');
  const proj = join(d, 'projects', 'P'); mkdirSync(proj, { recursive: true });
  const f = join(proj, `${ID}.jsonl`); writeFileSync(f, [keep, cred(OLD_ORG, OLD_ACCT)].join('\n') + '\n');
  const ctx = { store: join(d, 'store'), userData: join(d, 'ud'), acc: join(d, 'acc'), platform: 'linux', now: () => 0 };
  const fails = new Map(); let now = Date.now(); const calls = [];
  const run = () => identityPass(ctx, { acct: A, apply: true, projects: join(d, 'projects'), now, quietMs: 0, failures: fails, listProcs: async () => [], log: (l) => calls.push(l) });
  // make every attempt fail: the backup folder cannot be created (a file sits where it must go)
  const { accPath } = await import('../lib/accounts/state.mjs');
  mkdirSync(join(d, 'acc'), { recursive: true });
  const bk = accPath(ctx, 'rc-restore', 'backup');
  mkdirSync(join(bk, '..'), { recursive: true }); writeFileSync(bk, 'x');
  const r1 = await run(); assert.equal(r1.deferred, 1); assert.ok(r1.nextRetryAt > now);
  const r2 = await run(); assert.equal(r2.deferred, 1, 'inside the gap: not tried again'); assert.equal(fails.get(f).n, 1);
  for (let i = 1; i < MAX_ID_TRIES; i++) { now += 3600_000; await run(); }
  const r4 = await run(); assert.equal(r4.gaveUp, 1); assert.equal(r4.deferred, 0); assert.equal(fails.get(f).n, MAX_ID_TRIES);
});

test('every preCompactOrganizations array in a row becomes exactly [target]: old only, old+target, target+old, nested', () => {
  const d = mk();
  const mkRow = (arr) => JSON.stringify({ type: 'system', subtype: 'compact_boundary', compactMetadata: { preCompactOrganizations: arr, deep: { x: { preCompactOrganizations: [OLD_ORG, T.org] } } } });
  const f = file(d, [keep, mkRow([OLD_ORG]), mkRow([OLD_ORG, T.org]), mkRow([T.org, OLD_ORG]), mkRow([T.org])]);
  const r = rewriteTranscript(f, T, opts(d));
  assert.equal(r.status, 'changed'); assert.equal(r.rows, 4);
  for (const ln of readFileSync(f, 'utf8').split('\n').slice(1, 5)) {
    const o = JSON.parse(ln).compactMetadata;
    assert.deepEqual(o.preCompactOrganizations, [T.org]); assert.deepEqual(o.deep.x.preCompactOrganizations, [T.org]);
  }
});

test('R1 cleanIdentityTemps: the temp file of a dead rewrite is removed when it is old and the chat is whole; never otherwise', () => {
  const d = mk();
  const NOW = Date.now();
  const f = file(d, [keep, cred(T.org, T.acct), keep]);
  const size = statSync(f).size;
  const old = new Date(NOW - 2 * 86400_000);
  const mkTmp = (name, bytes = size, when = old) => { const p = join(d, name); writeFileSync(p, 'x'.repeat(bytes)); utimesSync(p, when, when); return p; };
  const dead = mkTmp(`${ID}.jsonl.111.1.rcident.tmp`);
  const live = mkTmp(`${ID}.jsonl.222.1.rcident.tmp`);
  const young = mkTmp(`${ID}.jsonl.333.1.rcident.tmp`, size, new Date(NOW - 3600_000));
  const others = ['notes.jsonl.111.1.rcident.tmp', `${ID}.jsonl.111.1.trim-111.tmp`, `${ID}.jsonl.abc.1.rcident.tmp`, `${ID}.jsonl.rcident.tmp`].map((n) => mkTmp(n));
  const log = [];
  assert.equal(cleanIdentityTemps([f, f], { now: NOW, pidAlive: (pid) => pid === 222, log: (l) => log.push(l) }), 1);
  assert.equal(existsSync(dead), false);
  for (const p of [live, young, f, ...others]) assert.equal(existsSync(p), true, p);
  assert.equal(log.length, 1);
  assert.doesNotMatch(log[0], new RegExp(ID));
  // the chat is missing, empty or shorter than the temp file: the temp file is the finished copy and stays
  for (const [label, chat] of [['empty', ''], ['shorter', 'x'.repeat(size - 5)], ['missing', null]]) {
    const dd = mk();
    const cf = join(dd, `${ID}.jsonl`);
    if (chat !== null) writeFileSync(cf, chat);
    const t = join(dd, `${ID}.jsonl.111.1.rcident.tmp`); writeFileSync(t, 'x'.repeat(size)); utimesSync(t, old, old);
    assert.equal(cleanIdentityTemps([cf], { now: NOW, pidAlive: () => false }), 0, label);
    assert.equal(existsSync(t), true, `${label}: the temp file stays`);
  }
  assert.equal(cleanIdentityTemps(['C:\\no\\such\\dir\\x.jsonl'], { pidAlive: () => false }), 0, 'a missing folder is not an error');
});

test('R1 a rewrite cleans an old leftover temp file of a dead process for its own chat (real process list check)', () => {
  const d = mk();
  const f = file(d, [keep, cred(OLD_ORG, OLD_ACCT)]);
  const dead = spawnSync(process.execPath, ['-e', '0'], { windowsHide: true });
  const left = join(d, `${ID}.jsonl.${dead.pid}.7.rcident.tmp`);
  writeFileSync(left, 'x'.repeat(10));
  const old = new Date(Date.now() - 2 * 86400_000); utimesSync(left, old, old);
  const mine = join(d, `${ID}.jsonl.${process.pid}.7.rcident.tmp`); writeFileSync(mine, 'x'); utimesSync(mine, old, old);
  assert.equal(rewriteTranscript(f, T, opts(d)).status, 'changed');
  assert.equal(existsSync(left), false, 'the dead process\'s old temp file is gone');
  assert.equal(existsSync(mine), true, 'a live process\'s file is never removed');
});
