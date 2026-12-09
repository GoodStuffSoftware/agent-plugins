/**
 * 0.5.25 webadd.mjs: the `claude mcp add --web` route guarded by account: cliAccount (only email, orgId, authMethod), webRoute (available only when the
 * CLI's org is the target's), pickItem, addWeb (all stdio piped, link first, then the child's own end) and the CLI: `connectors --restore-plan --json`
 * `web` object and `connector-add-web`. A fake `claude` stands in; the real CLI is never run.
 */

import './sandbox-env.mjs';   // must stay the first import: a run without --import must still never touch ~/.claude/session-sync (guard: sandbox.test.mjs)
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, mkdirSync, existsSync, rmSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { cliAccount, webRoute, pickItem, addWeb, firstLink, usableUrl, webLine } from '../lib/accounts/webadd.mjs';
import { uuid } from './fixtures/store.mjs';
import { cworld, cleanupWorlds, A as CA, B as CB, OB } from './fixtures/cliworld.mjs';

const FAKE = fileURLToPath(new URL('./fixtures/fake-claude-web.mjs', import.meta.url));
const OTHER_ORG = '2ffc5480-0000-4000-8000-000000000001';
const dirs = [];
test.after(() => { cleanupWorlds(); for (const d of dirs) try { rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } });
afterEach(() => { for (const k of ['FAKE_WEB_LOG', 'FAKE_WEB_ORG', 'FAKE_WEB_EMAIL', 'FAKE_WEB_MODE']) delete process.env[k]; });

function logFile() { const d = mkdtempSync(join(tmpdir(), 'ss-web-')); dirs.push(d); return join(d, 'calls.jsonl'); }
const calls = (f) => (existsSync(f) ? readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);

test('cliAccount keeps only email, orgId and authMethod; a failing or non-JSON CLI is an error, not a guess', async () => {
  process.env.FAKE_WEB_ORG = OTHER_ORG;
  const a = await cliAccount({ claude: FAKE });
  assert.deepEqual(a, { ok: true, email: 'bee@example.test', orgId: OTHER_ORG, authMethod: 'claude.ai' });
  assert.ok(!JSON.stringify(a).includes('LEAK'));
  assert.equal((await cliAccount({ claude: join(tmpdir(), 'no-such-claude.mjs') })).ok, false);
  assert.equal((await cliAccount({ claude: '' })).ok, false, 'an empty command (the test sandbox) is no command');
});

test('webRoute: available only when the CLI org equals the target org; the reason says which account it is', async () => {
  const same = await webRoute({ org: OB.slice(0, 8), email: 'bee@example.test' }, { cli: { ok: true, email: 'bee@example.test', orgId: OB, authMethod: 'claude.ai' } });
  assert.deepEqual([same.available, same.cliEmail, same.cliOrg], [true, 'bee@example.test', OB.slice(0, 8)]);
  const other = await webRoute({ org: OB.slice(0, 8), email: 'bee@example.test' }, { cli: { ok: true, email: 'me@gmail.test', orgId: OTHER_ORG, authMethod: 'claude.ai' } });
  assert.equal(other.available, false);
  assert.equal(other.cliOrg, '2ffc5480');
  assert.equal(other.cliOrg.length, 8);
  assert.match(other.reason, /CLI is signed in as me@gmail\.test \(org 2ffc5480\), not as the target account \(bee@example\.test\), so a --web add would land on that other account/);
  const noOrg = await webRoute({ org: null }, { cli: { ok: true, email: 'x@y.test', orgId: OB } });
  assert.equal(noOrg.available, false);
  const bad = await webRoute({ org: OB.slice(0, 8) }, { cli: { ok: false, error: 'timed out after 15 s' } });
  assert.deepEqual([bad.available, bad.cliEmail, bad.cliOrg], [false, null, null]);
  assert.match(bad.reason, /could not be read/);
  assert.match(webLine(other), /^link adds \(claude mcp add --web\): not available \(/);
});

test('pickItem: only an item of the plan with a usable https url, only when available; helpers', () => {
  const plan = { items: [{ name: 'Gmail', url: 'https://gmail.example.test/mcp' }, { name: 'Hidden', url: null, urlHidden: true }, { name: 'Plain', url: 'http://x.example.test/mcp' }] };
  const ok = { available: true, reason: 'x' };
  assert.deepEqual(pickItem(plan, ok, 'gmail'), { ok: true, name: 'Gmail', url: 'https://gmail.example.test/mcp' });
  assert.match(pickItem(plan, { available: false, reason: 'other account' }, 'Gmail').error, /not available: other account/);
  assert.match(pickItem(plan, ok, 'Drive').error, /not missing from the restore plan/);
  assert.match(pickItem(plan, ok, 'Hidden').error, /no usable https url/);
  assert.match(pickItem(plan, ok, 'Plain').error, /no usable https url/);
  assert.equal(usableUrl('https://u:p@x.example.test/'), null);
  assert.equal(usableUrl('https://x.example.test/a#f'), null);
  assert.equal(firstLink('go to \x1b[1mhttps://claude.ai/a?b=1\x1b[0m. then wait'), 'https://claude.ai/a?b=1');
  assert.equal(firstLink('no link http://x'), null);
});

test('addWeb: stdio piped (no TTY), hidden, the link is reported before the child ends, then connected; never opens anything', async () => {
  const f = logFile(); process.env.FAKE_WEB_LOG = f;
  const seen = []; let endedAtLink = null; let ended = false;
  const p = addWeb({ name: 'Gmail', url: 'https://gmail.example.test/mcp' }, { claude: FAKE, onLink: (l) => { seen.push(l); endedAtLink = ended; } });
  const r = await p; ended = true;
  assert.equal(r.outcome, 'connected');
  assert.equal(seen.length, 1);
  assert.equal(endedAtLink, false, 'the link came out while the child was still running');
  assert.equal(seen[0], 'https://claude.ai/customize/connectors?add=Gmail');
  const c = calls(f);
  assert.deepEqual(c[0].args, ['mcp', 'add', '--web', 'Gmail', 'https://gmail.example.test/mcp']);
  assert.deepEqual([c[0].stdinTTY, c[0].stdoutTTY, c[0].stderrTTY], [false, false, false]);
});

test('addWeb: exit 0 after a link without a connected line is exited-after-link; a hang past the timeout is timed-out (with its link); no link is failed', async () => {
  process.env.FAKE_WEB_MODE = 'exit-link';
  assert.equal((await addWeb({ name: 'G', url: 'https://g.example.test/' }, { claude: FAKE })).outcome, 'exited-after-link');
  process.env.FAKE_WEB_MODE = 'hang';
  const t = await addWeb({ name: 'G', url: 'https://g.example.test/' }, { claude: FAKE, timeoutMs: 1500 });
  assert.equal(t.outcome, 'timed-out');
  assert.ok(t.link);
  process.env.FAKE_WEB_MODE = 'nolink';
  assert.equal((await addWeb({ name: 'G', url: 'https://g.example.test/' }, { claude: FAKE })).outcome, 'failed');
  assert.equal((await addWeb({ name: 'G', url: 'https://g.example.test/' }, { claude: '' })).outcome, 'failed');
});

/* ------------------------------------------------------------------ the CLI */

const C1 = { name: 'Gmail', url: 'https://gmail.example.test/mcp' };
const C2 = { name: 'Drive', url: 'https://drive.example.test/mcp' };
const NOURL = { name: 'Secretive', url: null };
const entry = (conns, over = {}) => ({ org: null, capturedAt: '2026-01-15T00:00:00.000Z', eventAt: '2026-01-15T00:00:00.000Z', sessionId: 'local_x', serverCount: conns.length, settled: true, withheld: false, connectors: conns, ...over });

function cliWorld() {
  const w = cworld({ config: { accountLink: 'off', artifactShare: { emails: { aaaaaaaa: 'ay@example.test', bbbbbbbb: 'bee@example.test' } } } });
  w.setApp({ running: true, signedIn: CB });
  mkdirSync(w.acc, { recursive: true });
  const at = new Date(Date.now() - 3600_000).toISOString();
  writeFileSync(join(w.acc, 'connector-sets.json'), JSON.stringify({ v: 1, cursor: null, accounts: {
    [CA]: entry([{ ...C1, uuid: uuid('e', 1) }, { ...C2, uuid: uuid('e', 2) }], { eventAt: at, capturedAt: at }),
    [CB]: entry([{ ...C2, uuid: uuid('f', 2) }], { eventAt: at, capturedAt: at, org: OB }) } }));
  return w;
}
const env = (f, org, mode) => ({ SESSION_SYNC_CLAUDE: FAKE, FAKE_WEB_LOG: f, FAKE_WEB_ORG: org, ...(mode ? { FAKE_WEB_MODE: mode } : {}) });

test('cli: --restore-plan --json carries web (unavailable when the CLI is on another org) and prints nothing but email, org prefix and reason of the CLI login', () => {
  const w = cliWorld(); const f = logFile();
  const j = w.run(['accounts', 'connectors', '--restore-plan', '--json'], env(f, OTHER_ORG));
  assert.equal(j.status, 0, j.stderr);
  const out = JSON.parse(j.stdout);
  assert.deepEqual(Object.keys(out.web), ['available', 'cliEmail', 'cliOrg', 'reason', 'profile']);
  assert.equal(out.web.profile, null, 'no CLI profile is registered');
  assert.equal(out.web.available, false);
  assert.equal(out.web.cliOrg, '2ffc5480');
  assert.match(out.web.reason, /signed in as bee@example\.test .*would land on that other account/);
  assert.ok(!(j.stdout + j.stderr).includes('LEAK'));
  const same = JSON.parse(w.run(['accounts', 'connectors', '--restore-plan', '--json'], env(f, OB)).stdout);
  assert.equal(same.web.available, true, JSON.stringify(same.web));
  assert.equal(same.web.cliOrg, OB.slice(0, 8));
  assert.ok(w.run(['accounts', 'connectors', '--restore-plan'], env(f, OB)).stdout.includes('link adds (claude mcp add --web): available'));
  assert.ok(calls(f).every((c) => c.args[0] === 'auth' && c.args[1] === 'status'), 'only auth status ran');
  const none = JSON.parse(w.run(['accounts', 'connectors', '--restore-plan', '--json'], { SESSION_SYNC_CLAUDE: '' }).stdout);
  assert.equal(none.web.available, false);
});

test('cli: connector-add-web refuses on another org, for an item not in the plan and for no name; none of those runs mcp add', () => {
  const w = cliWorld(); const f = logFile();
  let r = w.run(['accounts', 'connector-add-web', 'Gmail', '--json'], env(f, OTHER_ORG));
  assert.equal(r.status, 2);
  assert.match(JSON.parse(r.stdout).error, /link adds are not available/);
  r = w.run(['accounts', 'connector-add-web', 'Drive', '--json'], env(f, OB));
  assert.equal(r.status, 2);
  assert.match(JSON.parse(r.stdout).error, /not missing from the restore plan/);
  assert.equal(w.run(['accounts', 'connector-add-web', '--json'], env(f, OB)).status, 2);
  assert.ok(calls(f).every((c) => c.args[0] === 'auth'), 'no mcp command ran');
});

test('cli: connector-add-web on the same org prints the link first, then connected; the child had no TTY', () => {
  const w = cliWorld(); const f = logFile();
  const r = w.run(['accounts', 'connector-add-web', 'Gmail'], env(f, OB));
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const lines = r.stdout.trim().split('\n');
  assert.match(lines[0], /^Open this link in a browser signed in as bee@example\.test: https:\/\/claude\.ai\/customize\/connectors\?add=Gmail$/);
  assert.match(lines[1], /^Gmail: connected\./);
  const add = calls(f).find((c) => c.args[0] === 'mcp');
  assert.deepEqual(add.args, ['mcp', 'add', '--web', 'Gmail', 'https://gmail.example.test/mcp']);
  assert.deepEqual([add.stdinTTY, add.stdoutTTY, add.stderrTTY], [false, false, false]);
  assert.ok(!calls(f).some((c) => ['get', 'login'].includes(c.args[1]) || c.args[0] === 'auth' && c.args[1] !== 'status'));
  assert.ok(!r.stdout.includes('LEAK'));
});

test('webRoute: the same org with another email, or a non claude.ai login, is not available', async () => {
  const mail = await webRoute({ org: OB.slice(0, 8), email: 'bee@example.test' }, { cli: { ok: true, email: 'other@example.test', orgId: OB, authMethod: 'claude.ai' } });
  assert.equal(mail.available, false);
  assert.match(mail.reason, /not as the target account \(bee@example\.test\)/);
  const key = await webRoute({ org: OB.slice(0, 8), email: 'bee@example.test' }, { cli: { ok: true, email: 'bee@example.test', orgId: OB, authMethod: 'api_key' } });
  assert.equal(key.available, false);
  assert.match(key.reason, /not a claude\.ai sign-in/);
});

test('addWeb: "Stopped waiting" with exit 0 is timed-out, not success', async () => {
  const f = logFile(); process.env.FAKE_WEB_LOG = f; process.env.FAKE_WEB_MODE = 'stopped';
  try {
    const r = await addWeb({ name: 'Gmail', url: 'https://gmail.example.test/mcp' }, { claude: FAKE });
    assert.equal(r.outcome, 'timed-out');
  } finally { delete process.env.FAKE_WEB_MODE; }
});

test('cli: accounts status --json carries web', () => {
  const w = cliWorld(); const f = logFile();
  const r = w.run(['accounts', 'status', '--json'], env(f, OB));
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.ok(out.web && typeof out.web.available === 'boolean', JSON.stringify(out.web));
});
