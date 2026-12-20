/** 0.9.5: rc-repair --stop-cli also rewrites the transcript's credential_org rows to the loaded account. Fixtures only. */
import './sandbox-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { makeRoot, addFolder, putRecord, uuid } from './fixtures/store.mjs';
import { rcRepair } from '../lib/accounts/rcrepair.mjs';

const ME = '00000000-0000-4000-8000-0000000000a1';
const ORG = uuid('f', 1);
const OLD_ORG = uuid('e', 1);
const OLD_ACCT = uuid('e', 2);
const NOW = Date.parse('2026-11-18T15:00:00Z');
const cli = uuid('d', 1);
const cred = (org, acct) => JSON.stringify({ type: 'attachment', attachment: { type: 'credential_org', organizationUuid: org, accountUuid: acct } });

function world() {
  const r = makeRoot('rcident');
  writeFileSync(join(r.userData, 'config.json'), JSON.stringify({ lastKnownAccountUuid: ME }));
  const projects = join(r.root, 'projects');
  const folder = addFolder(r.store, ME, ORG);
  r.ctx.platform = 'win32'; r.ctx.setNow(NOW);
  putRecord(folder.path, 1, { title: 'S1', cliSessionId: cli, cwd: 'C:\\synthetic\\project-1' });
  const dir = join(projects, 'C--synthetic-project-1'); mkdirSync(dir, { recursive: true });
  const tp = join(dir, `${cli}.jsonl`);
  const lines = [JSON.stringify({ type: 'user', message: 'hi' }), cred(OLD_ORG, OLD_ACCT), JSON.stringify({ type: 'bridge-session', sessionId: cli, bridgeSessionId: 'cse_x', noHistoryBackfill: true })];
  writeFileSync(tp, lines.join('\n') + '\n');
  return { ...r, projects, tp };
}
const live = () => { const st = { list: [{ pid: 77, ids: [cli], resume: [cli] }] }; return { listProcs: async () => st.list.map((p) => ({ ...p })), stopPids: (p) => { st.list = st.list.filter((x) => !p.includes(x.pid)); return p; } }; };

test('rc-repair --stop-cli rewrites identity rows once, backs up the original, then clears the link row in place (0.13.0: nothing is appended)', async () => {
  const w = world(); const before = readFileSync(w.tp, 'utf8');
  const r = await rcRepair(w.ctx, { id: cli, projects: w.projects, stopCli: true, ...live() });
  assert.equal(r.status, 'cleared'); assert.equal(r.identityRows, 1);
  const now = readFileSync(w.tp, 'utf8').split('\n');
  assert.equal(JSON.parse(now[1]).attachment.organizationUuid, ORG);
  assert.equal(JSON.parse(now[1]).attachment.accountUuid, ME);
  assert.equal(JSON.parse(now[2]).bridgeSessionId, '', '0.13.0: the link row itself became the clear row');
  const root = join(w.acc, 'rc-restore', 'backup');
  const dirs = readdirSync(root); assert.equal(dirs.length, 1);   // one backup only: the rewrite took none
  assert.equal(readFileSync(join(root, dirs[0], `${cli}.jsonl`), 'utf8'), before);
  assert.ok(!existsSync(`${w.tp}.rcident.tmp`));
});

test('rc-repair --dry-run reports the rows it would change and writes nothing', async () => {
  const w = world(); const before = readFileSync(w.tp, 'utf8');
  const r = await rcRepair(w.ctx, { id: cli, projects: w.projects, stopCli: true, dryRun: true, ...live() });
  assert.equal(r.status, 'dry-run'); assert.equal(r.identityRows, 1);
  assert.match(r.text, /1 identity row/);
  assert.equal(readFileSync(w.tp, 'utf8'), before);
});

const hsRow = (cause) => JSON.stringify({ type: 'history-suppression', sessionId: cli, cause, ts: 1 });

test('0.9.6 rc-repair --stop-cli deletes history-suppression rows (dry run counts them, writes nothing)', async () => {
  const w = world();
  const lines = [JSON.stringify({ type: 'user', message: 'hi' }), hsRow('restored_owner_mismatch'), hsRow('migration'), JSON.stringify({ type: 'bridge-session', sessionId: cli, bridgeSessionId: 'cse_x', noHistoryBackfill: true })];
  writeFileSync(w.tp, lines.join('\n') + '\n');
  const before = readFileSync(w.tp, 'utf8');
  const d = await rcRepair(w.ctx, { id: cli, projects: w.projects, stopCli: true, dryRun: true, ...live() });
  assert.equal(d.status, 'dry-run'); assert.equal(d.historySuppressionRows, 2); assert.equal(d.identityRows, 0);
  assert.match(d.text, /2 history-suppression row/);
  assert.equal(readFileSync(w.tp, 'utf8'), before);
  const r = await rcRepair(w.ctx, { id: cli, projects: w.projects, stopCli: true, ...live() });
  assert.equal(r.status, 'cleared'); assert.equal(r.historySuppressionRows, 2); assert.equal(r.writePath, 'rename');
  const now = readFileSync(w.tp, 'utf8').split('\n');
  assert.equal(now[0], lines[0]); assert.equal(JSON.parse(now[1]).bridgeSessionId, '', '0.13.0: the link row is a clear row, in place');
  assert.ok(!now.some((l) => l.includes('history-suppression')));
  assert.ok(now[2].startsWith('{"type":"custom-title"'), 'the title rows follow');
  const root = join(w.acc, 'rc-restore', 'backup'); const dirs = readdirSync(root);
  assert.equal(readFileSync(join(root, dirs[0], `${cli}.jsonl`), 'utf8'), before);
});

const busyRename = () => { throw Object.assign(new Error('busy'), { code: 'EPERM' }); };

test('0.9.6 rc-repair forwards the write seams: a refused rename falls back to an in-place write and says so', async () => {
  const w = world();
  writeFileSync(w.tp, [JSON.stringify({ type: 'user', message: 'hi' }), hsRow('migration'), JSON.stringify({ type: 'bridge-session', sessionId: cli, bridgeSessionId: 'cse_x', noHistoryBackfill: true })].join('\n') + '\n');
  const r = await rcRepair(w.ctx, { id: cli, projects: w.projects, stopCli: true, writeSeams: { renameFn: busyRename, sleepFn: () => {} }, ...live() });
  assert.equal(r.status, 'cleared'); assert.equal(r.writePath, 'in-place'); assert.equal(r.historySuppressionRows, 1);
  assert.match(r.text, /written in place/);
  assert.ok(!readFileSync(w.tp, 'utf8').includes('history-suppression'));
});

test('0.9.6 rc-repair names a damaged transcript when the in-place write fails', async () => {
  const w = world();
  writeFileSync(w.tp, [JSON.stringify({ type: 'user', message: 'hi' }), hsRow('migration'), JSON.stringify({ type: 'bridge-session', sessionId: cli, bridgeSessionId: 'cse_x', noHistoryBackfill: true })].join('\n') + '\n');
  const writeFn = () => { throw Object.assign(new Error('disk'), { code: 'ENOSPC' }); };
  const r = await rcRepair(w.ctx, { id: cli, projects: w.projects, stopCli: true, writeSeams: { renameFn: busyRename, sleepFn: () => {}, writeFn }, ...live() });
  assert.equal(r.ok, false);
  assert.match(r.text, /TRUNCATED/);
  const tmp = readdirSync(join(w.projects, 'C--synthetic-project-1')).filter((n) => n.endsWith('.tmp'));
  assert.equal(tmp.length, 1);   // the finished copy is kept
});
