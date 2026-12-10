/** 0.9.5: `accounts rc-identity` (dry run by default, --apply, --json, --days, --to). The real cli.mjs against a sandbox home; fixtures only. */
import './sandbox-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { cworld, cleanupWorlds, A, B, OA, OB } from './fixtures/cliworld.mjs';
import { putRecord } from './fixtures/store.mjs';

test.after(() => cleanupWorlds());

const CLI1 = '11111111-2222-4333-8444-555555555555';
const CLI2 = '99999999-2222-4333-8444-555555555555';
const cred = (org, acct) => JSON.stringify({ type: 'attachment', attachment: { type: 'credential_org', organizationUuid: org, accountUuid: acct } });

function setup() {
  const w = cworld();
  w.setApp({ running: true, signedIn: A, startedAtMs: 1 });
  putRecord(w.fA.path, 77, { title: 'Known title', cliSessionId: CLI1 });
  const mk = (cli, ageDays) => {
    const dir = join(w.home, '.claude', 'projects', 'P1'); mkdirSync(dir, { recursive: true });
    const tp = join(dir, `${cli}.jsonl`);
    writeFileSync(tp, ['{"type":"user"}', cred(OB, B), '{"type":"assistant"}'].join('\n') + '\n');
    const t = new Date(Date.now() - ageDays * 86400_000 - 60_000); utimesSync(tp, t, t);
    return tp;
  };
  return { w, recent: mk(CLI1, 1), old: mk(CLI2, 20) };
}
const row = (tp) => JSON.parse(readFileSync(tp, 'utf8').split('\n')[1]).attachment;

test('rc-identity: dry run by default lists 8-char ids and the title, writes nothing', () => {
  const { w, recent, old } = setup();
  const before = readFileSync(recent, 'utf8');
  const r = w.run(['accounts', 'rc-identity']);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /Dry run/);
  assert.match(r.stdout, /11111111/);
  assert.match(r.stdout, /Known title/);
  assert.ok(!r.stdout.includes(CLI1), 'no full uuid in the output');
  assert.match(r.stdout, /--apply/);
  assert.equal(readFileSync(recent, 'utf8'), before);
  assert.equal(row(old).organizationUuid, OB);
});

test('rc-identity --apply rewrites to the signed-in account; --days narrows the window', () => {
  const { w, recent, old } = setup();
  const r = w.run(['accounts', 'rc-identity', '--apply', '--days', '5']);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(row(recent).organizationUuid, OA); assert.equal(row(recent).accountUuid, A);
  assert.equal(row(old).organizationUuid, OB, 'older than --days: untouched');
});

test('rc-identity --json and --to a prefix', () => {
  const { w, recent } = setup();
  const r = w.run(['accounts', 'rc-identity', '--to', B.slice(0, 8), '--json']);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const j = JSON.parse(r.stdout);
  assert.equal(j.ok, true); assert.equal(j.apply, false); assert.equal(j.target.acct, B.slice(0, 8));
  assert.equal(j.files.length, 0, 'already names account B');
  const r2 = w.run(['accounts', 'rc-identity', '--to', 'zzzzzzzz']);
  assert.equal(r2.status, 3);
  assert.equal(row(recent).organizationUuid, OB);
});

test('0.9.6 rc-identity counts history-suppression rows per file (text and --json), --apply deletes them', () => {
  const { w, recent } = setup();
  const hs = (c) => JSON.stringify({ type: 'history-suppression', sessionId: CLI1, cause: c, ts: 1 });
  writeFileSync(recent, ['{"type":"user"}', cred(OA, A), hs('restored_owner_mismatch'), hs('migration'), '{"type":"assistant"}'].join('\n') + '\n');
  const t = new Date(Date.now() - 86400_000); utimesSync(recent, t, t);
  const j = JSON.parse(w.run(['accounts', 'rc-identity', '--json']).stdout);
  const f1 = j.files.find((f) => f.cli === CLI1.slice(0, 8)); assert.equal(f1.historySuppression, 2); assert.equal(f1.rows, 0); assert.equal(j.historySuppression, 0, 'a dry run has changed nothing');
  const txt = w.run(['accounts', 'rc-identity']).stdout;
  assert.match(txt, /2 history-suppression row\(s\)/);
  assert.equal(readFileSync(recent, 'utf8').split('\n').length, 6, 'dry run wrote nothing');
  const a = w.run(['accounts', 'rc-identity', '--apply', '--json']);
  assert.equal(a.status, 0, a.stderr + a.stdout);
  const ja = JSON.parse(a.stdout);
  assert.equal(ja.historySuppression, 2); assert.equal(ja.files.find((f) => f.cli === CLI1.slice(0, 8)).writePath, 'rename');
  assert.equal(readFileSync(recent, 'utf8'), ['{"type":"user"}', cred(OA, A), '{"type":"assistant"}'].join('\n') + '\n');
});
