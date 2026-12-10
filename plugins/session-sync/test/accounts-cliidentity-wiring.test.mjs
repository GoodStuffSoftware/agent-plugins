/**
 * 0.9.4 stage 2b: the CLI identity wiring. The waiter order (capture, align, then the switch sweep), the SessionStart hook step that survives errors,
 * `accounts cli-identity status|capture|align` (each with --json), `config cliIdentity.align false`, the `CLI identity:` status line and the
 * `cli-identity-missing` ready warning. Fixtures and the sandbox only: every config file is a temp file or the sandbox home's own `.claude.json`
 * (CLI children run with HOME pointed at the sandbox); the real ~/.claude.json and every real profile folder are never named.
 */

import './sandbox-env.mjs';   // must stay the first import: a run without --import must still never touch ~/.claude/session-sync (guard: sandbox.test.mjs)
import { test, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, mkdtempSync, unlinkSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { makeRoot, addFolder, putRecord, uuid, makeClock } from './fixtures/store.mjs';
import { cworld, cleanupWorlds, A, B } from './fixtures/cliworld.mjs';
import { emptyState, saveState, resetMutations, accPath } from '../lib/accounts/state.mjs';
import { pairKey } from '../lib/accounts/folders.mjs';
import { switchHistoryFile } from '../lib/accounts/rclinks.mjs';
import { captureDefault, readStored, identityFile } from '../lib/accounts/cliidentity.mjs';
import { identityStep, identityReport, formatCliIdentity, hasStoredBlock, readAlignState, stateFile } from '../lib/accounts/cliidentity-step.mjs';
import { formatStatus } from '../lib/accounts/report.mjs';
import { runReady } from '../lib/accounts/ready.mjs';

const roots = [];
afterEach(() => { for (const d of roots.splice(0)) try { rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } });
after(() => cleanupWorlds());

const block = (id, tag) => ({
  accountUuid: id, emailAddress: `${tag}.person@example.test`, organizationUuid: uuid('d', id.charCodeAt(0)), displayName: `Disp ${tag}`, organizationName: `Org ${tag}`,
  organizationRole: 'admin', hasExtraUsageEnabled: false, billingType: 'stripe_subscription',
});
const BA = block(A, 'alpha'); const BB = block(B, 'beta');
const OTHER = { numStartups: 7, theme: 'dark', big: { nested: [1, 2, { x: 'y' }], flag: true } };
const writeCfg = (file, b) => writeFileSync(file, JSON.stringify({ ...OTHER, oauthAccount: b, lastKey: 'last' }, null, 2));
const readCfg = (file) => JSON.parse(readFileSync(file, 'utf8'));

/** Nothing a person could read as a secret or identity may appear: no full account id, no email local part, name or org name; the domain alone is allowed. */
function assertNoLeak(label, ...texts) {
  const s = texts.map((t) => (typeof t === 'string' ? t : JSON.stringify(t))).join('\n');
  for (const b of [BA, BB]) {
    for (const [k, v] of Object.entries(b)) {
      if (typeof v !== 'string') continue;
      assert.ok(!s.includes(v), `${label}: a ${k} value leaked`);
      if (k === 'emailAddress') assert.ok(!s.includes(v.split('@')[0]), `${label}: the email local part leaked`);
    }
  }
  for (const long of s.match(/[0-9a-f]{9,}/gi) ?? []) assert.fail(`${label}: a hex run longer than 8 characters: ${long.slice(0, 12)}...`);
}

/* ------------------------------------------------------------------ the waiter */

const ME = uuid('a', 1);
const OLD = uuid('b', 1);
const ORG = uuid('f', 1);
const SWITCH = Date.parse('2026-11-16T18:21:47Z');
const NOW = Date.parse('2026-11-18T15:00:00Z');
const DAY = 86400_000;
const iso = (ms) => new Date(ms).toISOString();

function wworld() {
  const r = makeRoot('cliidw');
  roots.push(r.root);
  writeFileSync(join(r.userData, 'config.json'), JSON.stringify({ lastKnownAccountUuid: ME }));
  const projects = join(r.root, 'projects');
  mkdirSync(projects, { recursive: true });
  const folder = addFolder(r.store, ME, ORG);
  const other = addFolder(r.store, OLD, uuid('f', 2));
  putRecord(other.path, 90, { title: 'other account' });
  putRecord(folder.path, 1, { title: 'mine', remoteControlUserEnabled: true, bridgeSessionIds: ['session_1'] });
  r.ctx.platform = 'win32';
  r.ctx.rcLog = null;
  r.ctx.setNow(NOW);
  writeFileSync(switchHistoryFile(r.ctx), JSON.stringify([{ at: iso(SWITCH - 30 * DAY), acct: OLD }, { at: iso(SWITCH), acct: ME }]));
  const cfg = join(r.root, 'dot-claude.json');
  return { ...r, projects, folder, cfg };
}

/** One watcher run, the app running as ME. `signedBefore`: the account the state last saw (OLD: the waiter sees the switch itself). */
async function watch(w, { signedBefore = ME, cliIdentity, cliIdentityAlign, liveRelinkFn, steps = 14, onSleep = () => {} } = {}) {
  const { runWaiter } = await import('../lib/accounts/waiter.mjs');
  const appFile = join(w.root, 'app.json');
  writeFileSync(appFile, JSON.stringify({ running: true, signedIn: ME, startedAtMs: 1 }));
  process.env.SESSION_SYNC_TEST_APP_STATE = appFile;
  const st = emptyState(w.store);
  st.linked = true;
  st.pairs[pairKey(ME, OLD)] = { answer: 'yes' };
  st.signed = { acct: signedBefore, at: SWITCH, prev: signedBefore === ME ? OLD : ME, cooling: {} };
  saveState(w.ctx, st);
  const logs = []; let t = 0; let sleeps = 0;
  try {
    await runWaiter(w.ctx, {
      watchLockfile: false, gapMs: 150, pollMs: 1, probeEveryMs: 1, watch: true, reason: 'watch', notify: () => {},
      clock: () => (t += 100),
      sleep: async () => { onSleep(sleeps, logs); if (++sleeps >= steps) { try { unlinkSync(join(w.acc, 'waiter.claim')); } catch { /* gone */ } } },
      rcRestore: { enabled: true, days: 3, liveRelink: 'idle-only' }, rcOpts: { projects: w.projects, rcLog: null }, liveEveryMs: 86_400_000, sweepRecentMs: 30 * DAY,
      log: (l) => logs.push(l), liveRelinkFn, cliIdentity, cliIdentityAlign, pluginMirror: false,
    });
  } finally { delete process.env.SESSION_SYNC_TEST_APP_STATE; resetMutations(); }
  return logs;
}

/** The config file holds the account the app was on (OLD), ME's block is stored: a switch must capture OLD, align to ME, then sweep. */
function seed(w) {
  writeCfg(w.cfg, BB);                                              // the CLI holds OLD's identity (OLD's block has B's id)
  writeCfg(join(w.root, 'seed-me.json'), BA);
  assert.equal(captureDefault(w.ctx, { configPath: join(w.root, 'seed-me.json'), linked: [ME, OLD] }).status, 'stored');
}
const idxOf = (logs, re) => logs.findIndex((l) => re.test(l));

test('W1 at a switch the waiter captures the old identity, aligns to the new account, and only then runs the switch sweep', async () => {
  const w = wworld();
  seed(w);
  const logs = await watch(w, { signedBefore: OLD, cliIdentity: { configPath: w.cfg, everyMs: 1e9 }, liveRelinkFn: async () => ({ sessions: [], bounced: [] }) });
  const cap = idxOf(logs, /cli-identity: capture stored acct bbbbbbbb/);
  const alg = idxOf(logs, /cli-identity: align aligned/);
  const swp = idxOf(logs, /switch sweep \(first\)/);
  assert.ok(logs.some((l) => /signed-in account changed/.test(l)), `the waiter saw the switch: ${logs.join(' | ')}`);
  assert.ok(alg >= 0, `align ran: ${logs.join(' | ')}`);
  assert.ok(swp >= 0, `the sweep ran: ${logs.join(' | ')}`);
  assert.ok(cap >= 0 && cap < alg, 'capture is logged before align');
  assert.ok(alg < swp, 'align is logged before the switch sweep');
  assert.equal(readCfg(w.cfg).oauthAccount.accountUuid, ME, 'the config now holds the signed-in account');
  assert.equal(readCfg(w.cfg).theme, 'dark', 'every other key kept');
  assert.ok(readStored(w.ctx, OLD), 'the block that was replaced was captured first');
  assert.equal(readAlignState(w.ctx).status, 'aligned');
  assertNoLeak('waiter logs', logs, readAlignState(w.ctx));
});

test('W2 order inside the step: capture runs before align, in the stand-in the waiter is given, and a switch forces align', async () => {
  const w = wworld();
  const calls = [];
  const step = (ctx, o) => { calls.push({ align: o.align, loaded: o.loadedAccount, alignEnabled: o.alignEnabled }); return { capture: { status: 'unchanged', acct: null }, align: o.align ? { status: 'already', acct: ME.slice(0, 8), wrote: false } : null }; };
  const sweepAt = [];
  await watch(w, { signedBefore: OLD, cliIdentity: { step, everyMs: 1e9 }, liveRelinkFn: async () => { sweepAt.push(calls.length); return { sessions: [], bounced: [] }; } });
  assert.ok(calls.length >= 1);
  assert.equal(calls[0].align, true, 'the first look aligns (the account is not the last aligned one)');
  assert.equal(calls[0].loaded, ME);
  assert.ok(sweepAt.length >= 1 && sweepAt[0] >= 1, 'the sweep started after the first identity step');
});

test('W3 cliIdentityAlign false (config) skips align but capture still runs; the step is told alignEnabled false', async () => {
  const w = wworld();
  seed(w);
  const logs = await watch(w, { signedBefore: OLD, cliIdentity: { configPath: w.cfg, everyMs: 1e9 }, cliIdentityAlign: () => false, liveRelinkFn: async () => ({ sessions: [], bounced: [] }) });
  assert.equal(readCfg(w.cfg).oauthAccount.accountUuid, OLD, 'the config was not touched');
  assert.ok(readStored(w.ctx, OLD), 'capture still stored the config block');
  assert.ok(!logs.some((l) => /cli-identity: align aligned/.test(l)));
  assert.equal(readAlignState(w.ctx), null, 'no align result is recorded when align is off');
});

test('W4 a step that throws or a logger that throws never stops the waiter', async () => {
  const w = wworld();
  const logs = await watch(w, { signedBefore: OLD, cliIdentity: { step: () => { throw new Error('boom'); }, everyMs: 1 }, liveRelinkFn: async () => ({ sessions: [], bounced: [] }) });
  assert.ok(logs.some((l) => /cli-identity: step failed/.test(l)));
  assert.ok(logs.some((l) => /switch sweep \(first\)/.test(l)), 'the sweep still ran after the failing step');
  assert.ok(!logs.some((l) => /boom/.test(l)), 'the error text is not logged');
});

test('W5 cliIdentity false switches the step off entirely', async () => {
  const w = wworld();
  seed(w);
  const logs = await watch(w, { signedBefore: OLD, cliIdentity: false, liveRelinkFn: async () => ({ sessions: [], bounced: [] }) });
  assert.ok(!logs.some((l) => /cli-identity/.test(l)));
  assert.equal(readCfg(w.cfg).oauthAccount.accountUuid, OLD);
});

/* ------------------------------------------------------------------ the CLI, through child processes in a sandbox home */

function cw(config = {}) {
  const w = cworld({ config: { accountLink: 'off', ...config } });   // 'off': the hook adds no link question, so its output is the identity step's alone
  mkdirSync(w.acc, { recursive: true });
  w.cfg = join(w.home, '.claude.json');
  writeFileSync(join(w.userData, 'config.json'), JSON.stringify({ lastKnownAccountUuid: A }));
  w.sync = () => (existsSync(join(w.stateDir, 'sync.log')) ? readFileSync(join(w.stateDir, 'sync.log'), 'utf8') : '');
  w.storedFile = (id) => join(w.acc, 'cli-identity', `${id}.json`);
  return w;
}
const json = (r) => { assert.ok(r.stdout.trim(), `no stdout (stderr: ${r.stderr})`); return JSON.parse(r.stdout); };

test('C1 accounts cli-identity status --json: current, loaded, matches, stored and last; prefixes only', () => {
  const w = cw();
  writeCfg(w.cfg, BA);
  let r = w.run(['accounts', 'cli-identity', 'status', '--json']);
  assert.equal(r.status, 0, r.stderr);
  let j = json(r);
  assert.equal(j.command, 'cli-identity'); assert.equal(j.action, 'status'); assert.equal(j.ok, true);
  assert.equal(j.current, A.slice(0, 8)); assert.equal(j.loaded, A.slice(0, 8)); assert.equal(j.matches, true);
  assert.deepEqual(j.stored, []); assert.equal(j.last, null);
  assertNoLeak('status json', r.stdout, r.stderr, w.sync());
  r = w.run(['accounts', 'cli-identity', 'status']);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /^CLI identity: aaaaaaaa \(matches the loaded account\); stored blocks: none; last align: never\.$/m);
  // a config for the other account differs from the loaded one
  writeCfg(w.cfg, BB);
  j = json(w.run(['accounts', 'cli-identity', 'status', '--json']));
  assert.equal(j.current, B.slice(0, 8)); assert.equal(j.matches, false);
  // an unreadable config is a code, not a crash
  writeFileSync(w.cfg, '{not json');
  j = json(w.run(['accounts', 'cli-identity', 'status', '--json']));
  assert.equal(j.current, null); assert.equal(j.configError, 'unparseable');
});

test('C2 capture --json stores a linked account, then reports unchanged; an unlinked or empty config is refused with a code and exit 1', () => {
  const w = cw();
  writeCfg(w.cfg, BA);
  let r = w.run(['accounts', 'cli-identity', 'capture', '--json']);
  assert.equal(r.status, 0, r.stderr);
  let j = json(r);
  assert.deepEqual([j.ok, j.action, j.profile, j.status, j.acct], [true, 'capture', false, 'stored', A.slice(0, 8)]);
  assert.ok(existsSync(w.storedFile(A)));
  assertNoLeak('capture json', r.stdout, r.stderr, w.sync());
  j = json(w.run(['accounts', 'cli-identity', 'capture', '--json']));
  assert.equal(j.status, 'unchanged'); assert.equal(j.ok, true);
  // not a linked account
  writeCfg(w.cfg, block(uuid('c', 3), 'gamma'));
  r = w.run(['accounts', 'cli-identity', 'capture', '--json']);
  assert.equal(r.status, 1);
  j = json(r);
  assert.deepEqual([j.ok, j.status, j.acct], [false, 'not-linked', uuid('c', 3).slice(0, 8)]);
  assert.ok(!existsSync(w.storedFile(uuid('c', 3))));
  // no block
  writeFileSync(w.cfg, JSON.stringify(OTHER));
  r = w.run(['accounts', 'cli-identity', 'capture', '--json']);
  assert.equal(r.status, 1); assert.equal(json(r).status, 'no-block');
  // plain text line
  writeCfg(w.cfg, BA);
  assert.match(w.run(['accounts', 'cli-identity', 'capture']).stdout, /^CLI identity: unchanged for account aaaaaaaa\.$/m);
});

test('C3 capture --profile <dir>: a registered profile stores its own account only; unregistered, mismatched and a missing folder argument are refused', () => {
  const w = cw();
  const pdir = mkdtempSync(join(tmpdir(), 'ss-cliidw-prof-')); roots.push(pdir);
  const other = mkdtempSync(join(tmpdir(), 'ss-cliidw-prof2-')); roots.push(other);
  writeFileSync(join(w.acc, 'cli-profiles.json'), JSON.stringify({ v: 1, profiles: [
    { dir: pdir, email: null, org8: null, acct: B.slice(0, 8), checkedAt: 1 },
    { dir: other, email: null, org8: null, acct: A.slice(0, 8), checkedAt: 1 },
  ] }));
  writeCfg(join(pdir, '.claude.json'), BB);
  let r = w.run(['accounts', 'cli-identity', 'capture', '--profile', pdir, '--json']);
  assert.equal(r.status, 0, r.stderr);
  let j = json(r);
  assert.deepEqual([j.ok, j.action, j.profile, j.status, j.acct], [true, 'capture', true, 'stored', B.slice(0, 8)]);
  assert.ok(existsSync(w.storedFile(B)));
  assertNoLeak('profile capture', r.stdout, r.stderr, w.sync());
  assert.ok(!r.stdout.includes(pdir), 'the profile folder is not repeated in the output');
  // wrong account in the registered folder
  writeCfg(join(other, '.claude.json'), BB);
  r = w.run(['accounts', 'cli-identity', 'capture', '--profile', other, '--json']);
  assert.equal(r.status, 1); j = json(r);
  assert.deepEqual([j.ok, j.status, j.acct, j.found], [false, 'mismatch', A.slice(0, 8), B.slice(0, 8)]);
  assert.ok(!existsSync(w.storedFile(A)));
  // unregistered
  const unreg = mkdtempSync(join(tmpdir(), 'ss-cliidw-prof3-')); roots.push(unreg);
  writeCfg(join(unreg, '.claude.json'), BA);
  r = w.run(['accounts', 'cli-identity', 'capture', '--profile', unreg, '--json']);
  assert.equal(r.status, 1); assert.equal(json(r).status, 'not-registered');
  // no folder argument, or a flag in its place
  assert.equal(w.run(['accounts', 'cli-identity', 'capture', '--profile']).status, 2);
  assert.equal(w.run(['accounts', 'cli-identity', 'capture', '--profile', '--json']).status, 2);
  assert.equal(w.run(['accounts', 'cli-identity']).status, 2);
});

test('C4 align --dry-run --json changes nothing; align --json writes only oauthAccount, captures the old block first and records the result', () => {
  const w = cw();
  writeCfg(w.cfg, BB);                                          // the CLI holds B, the app is on A
  // A's block must be stored first: capture it from a scratch config
  const scratch = join(w.home, 'scratch.json'); writeCfg(scratch, BA);
  assert.equal(captureDefault({ acc: w.acc, now: Date.now }, { configPath: scratch, linked: [A, B] }).status, 'stored');
  const before = readFileSync(w.cfg, 'utf8');
  let r = w.run(['accounts', 'cli-identity', 'align', '--dry-run', '--json']);
  assert.equal(r.status, 0, r.stderr);
  let j = json(r);
  assert.deepEqual([j.ok, j.action, j.dryRun, j.status, j.acct, j.wrote], [true, 'align', true, 'would-align', A.slice(0, 8), false]);
  assert.equal(readFileSync(w.cfg, 'utf8'), before, 'a dry run writes nothing to the config');
  assert.deepEqual(j.capture, { status: 'stored', acct: B.slice(0, 8) }, 'capture is not part of the dry run: it keeps the block it is about to replace');
  assert.equal(existsSync(join(w.acc, 'cli-identity-state.json')), false, 'a dry run records nothing');
  assertNoLeak('dry run', r.stdout, r.stderr, w.sync());
  r = w.run(['accounts', 'cli-identity', 'align', '--json']);
  assert.equal(r.status, 0, r.stderr);
  j = json(r);
  assert.deepEqual([j.ok, j.dryRun, j.status, j.acct, j.wrote], [true, false, 'aligned', A.slice(0, 8), true]);
  assert.deepEqual(j.capture, { status: 'unchanged', acct: B.slice(0, 8) }, 'the block about to be replaced was already captured');
  const after = readCfg(w.cfg);
  assert.equal(after.oauthAccount.accountUuid, A);
  assert.deepEqual({ ...after, oauthAccount: undefined }, { ...OTHER, oauthAccount: undefined, lastKey: 'last' }, 'every other key kept');
  assert.ok(existsSync(w.storedFile(B)));
  assertNoLeak('align', r.stdout, r.stderr, w.sync(), readFileSync(join(w.acc, 'cli-identity-state.json'), 'utf8'));
  // a second run finds it done
  j = json(w.run(['accounts', 'cli-identity', 'align', '--json']));
  assert.deepEqual([j.ok, j.status, j.wrote], [true, 'already', false]);
  assert.match(w.run(['accounts', 'cli-identity', 'align']).stdout, /^CLI identity: already matches aaaaaaaa\.$/m);
  // the last result survives the second look
  assert.equal(readJson(w).status, 'aligned');
});
const readJson = (w) => JSON.parse(readFileSync(join(w.acc, 'cli-identity-state.json'), 'utf8'));

test('C5 align with no stored block says so and writes nothing (exit 1); an unknown app account is a code', () => {
  const w = cw();
  writeCfg(w.cfg, BB);
  const before = readFileSync(w.cfg, 'utf8');
  let r = w.run(['accounts', 'cli-identity', 'align', '--json']);
  assert.equal(r.status, 1);
  let j = json(r);
  assert.deepEqual([j.ok, j.status, j.wrote], [false, 'no-block', false]);
  assert.match(w.run(['accounts', 'cli-identity', 'align']).stdout, /no stored block for aaaaaaaa; run accounts cli-identity capture while signed in to it/);
  assert.equal(readFileSync(w.cfg, 'utf8'), before);
  unlinkSync(join(w.userData, 'config.json'));
  r = w.run(['accounts', 'cli-identity', 'align', '--json']);
  assert.equal(r.status, 1);
  assert.equal(json(r).status, 'no-loaded-account');
});

test('C6 config cliIdentity.align false: align is skipped everywhere (by hand, the hook) and capture still runs; true turns it back on', () => {
  const w = cw();
  writeCfg(w.cfg, BB);
  const scratch = join(w.home, 'scratch.json'); writeCfg(scratch, BA);
  captureDefault({ acc: w.acc, now: Date.now }, { configPath: scratch, linked: [A, B] });
  let r = w.run(['config', 'cliIdentity.align', 'false']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(json(r)['cliIdentity.align'], false);
  assert.equal(JSON.parse(readFileSync(join(w.stateDir, 'config.json'), 'utf8')).cliIdentity.align, false);
  const before = readFileSync(w.cfg, 'utf8');
  r = w.run(['accounts', 'cli-identity', 'align', '--json']);
  assert.equal(r.status, 1);
  let j = json(r);
  assert.deepEqual([j.ok, j.status, j.wrote], [false, 'disabled', false]);
  assert.equal(j.capture.status, 'stored', 'capture still ran');
  assert.equal(j.capture.acct, B.slice(0, 8));
  assert.match(w.run(['accounts', 'cli-identity', 'align']).stdout, /skipped: config cliIdentity.align is false/);
  r = w.run(['auto-pull', '--from-hook']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readFileSync(w.cfg, 'utf8'), before, 'the hook did not align either');
  // true again: the hook aligns
  assert.equal(w.run(['config', 'cliIdentity.align', 'true']).status, 0);
  r = w.run(['auto-pull', '--from-hook']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readCfg(w.cfg).oauthAccount.accountUuid, A, 'the hook aligned once the setting was on');
  // a bad value is a usage error and leaves the setting
  assert.equal(w.run(['config', 'cliIdentity.align', 'maybe']).status, 2);
  assert.equal(w.run(['config', 'cliIdentity.align']).status, 2);
  assert.equal(JSON.parse(readFileSync(join(w.stateDir, 'config.json'), 'utf8')).cliIdentity.align, true);
  assertNoLeak('hook and config', w.sync(), r.stdout, r.stderr);
});

test('C7 the SessionStart hook step survives errors: a corrupt, oversized-looking or missing config and a broken state folder still exit 0 with no output', () => {
  const w = cw();
  for (const text of ['{not json', '', '[]', 'null', '\u0000\u0000']) {
    writeFileSync(w.cfg, text);
    const r = w.run(['auto-pull', '--from-hook']);
    assert.equal(r.status, 0, `exit with config ${JSON.stringify(text)}: ${r.stderr}`);
    assert.equal(r.stdout.trim(), '', 'the hook adds nothing');
    assert.equal(readFileSync(w.cfg, 'utf8'), text, 'a config that cannot be read is left alone');
  }
  unlinkSync(w.cfg);
  assert.equal(w.run(['auto-pull', '--from-hook']).status, 0);
  assert.ok(!existsSync(w.cfg), 'no config file is created from nothing');
  // a directory where the identity store should be
  writeCfg(w.cfg, BA);
  mkdirSync(join(w.acc, 'cli-identity'), { recursive: true });
  writeFileSync(w.storedFile(A), '{bad');
  const r = w.run(['auto-pull', '--from-hook']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), '');
  assertNoLeak('hook errors', w.sync(), r.stderr);
});

test('C8 the hook captures the signed-in account and aligns the config to it, silently', () => {
  const w = cw();
  writeCfg(w.cfg, BA);
  let r = w.run(['auto-pull', '--from-hook']);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(existsSync(w.storedFile(A)), 'the hook captured A');
  assert.equal(r.stdout.trim(), '');
  writeCfg(w.cfg, BB);                                              // the CLI drifted to B while the app is on A
  r = w.run(['auto-pull', '--from-hook']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readCfg(w.cfg).oauthAccount.accountUuid, A, 'aligned to the app account');
  assert.ok(existsSync(w.storedFile(B)), 'B was captured before it was replaced');
  assert.equal(r.stdout.trim(), '');
  assertNoLeak('hook', w.sync(), r.stderr);
});

test('C9 the CLI identity: status line appears in accounts status (text and --json) and carries codes and prefixes only', () => {
  const w = cw();
  writeCfg(w.cfg, BB);
  let r = w.run(['accounts', 'status']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^CLI identity: bbbbbbbb \(differs from the loaded account aaaaaaaa\); stored blocks: none; last align: never\.$/m);
  r = w.run(['accounts', 'status', '--json']);
  assert.equal(r.status, 0, r.stderr);
  const j = json(r);
  assert.deepEqual([j.cliIdentity.current, j.cliIdentity.loaded, j.cliIdentity.matches], [B.slice(0, 8), A.slice(0, 8), false]);
  assertNoLeak('status identity', j.cliIdentity, r.stdout.split('\n').filter((l) => l.startsWith('CLI identity:')), r.stderr);   // the rest of `accounts status` names the accounts in full by design
});

/* ------------------------------------------------------------------ in-process: the report line and the ready warning */

test('S1 formatCliIdentity and formatStatus: matches, differs, unknown, unreadable, none; last align shown; no line without a report', () => {
  const base = { current: 'aaaaaaaa', loaded: 'aaaaaaaa', matches: true, stored: ['aaaaaaaa', 'bbbbbbbb'], last: null, configError: null };
  assert.equal(formatCliIdentity(base), 'CLI identity: aaaaaaaa (matches the loaded account); stored blocks: aaaaaaaa, bbbbbbbb; last align: never.');
  assert.match(formatCliIdentity({ ...base, current: 'cccccccc', matches: false }), /cccccccc \(differs from the loaded account aaaaaaaa\)/);
  assert.match(formatCliIdentity({ ...base, matches: null, loaded: null }), /\(loaded account unknown\)/);
  assert.match(formatCliIdentity({ ...base, current: null, matches: null, configError: 'unparseable' }), /unreadable \(unparseable\)/);
  assert.match(formatCliIdentity({ ...base, current: null, matches: null }), /CLI identity: none;/);
  assert.match(formatCliIdentity({ ...base, last: { at: '2026-12-01T00:00:00.000Z', status: 'aligned', acct: 'aaaaaaaa', wrote: true } }), /last align: aligned for aaaaaaaa at 2026-12-01T00:00:00.000Z\./);
  assert.equal(formatCliIdentity(null), null);
  const st = { accounts: [{ id: 'aaaaaaaa', signedIn: true }], folders: [], rcSpawn: null, cliIdentity: base };
  assert.ok(formatStatus(st).some((l) => l.startsWith('CLI identity: aaaaaaaa')));
  assert.ok(!formatStatus({ ...st, cliIdentity: undefined }).some((l) => l.startsWith('CLI identity:')));
});

test('S2 identityStep with a fixture: capture always, align only when asked and enabled, disabled and unknown account are codes, logs carry prefixes only', () => {
  const w = wworld();
  writeCfg(w.cfg, BA);
  const logs = [];
  let r = identityStep(w.ctx, { configPath: w.cfg, align: false, log: (l) => logs.push(l) });
  assert.deepEqual([r.capture.status, r.align], ['stored', null]);
  writeCfg(w.cfg, BB);
  r = identityStep(w.ctx, { configPath: w.cfg, align: true, alignEnabled: false, loadedAccount: ME, log: (l) => logs.push(l) });
  assert.equal(r.capture.acct, OLD.slice(0, 8)); assert.equal(r.align.status, 'disabled');
  assert.equal(readCfg(w.cfg).oauthAccount.accountUuid, OLD, 'not written');
  r = identityStep(w.ctx, { configPath: w.cfg, align: true, loadedAccount: null, log: (l) => logs.push(l) });
  assert.equal(r.align.status, 'no-loaded-account');
  r = identityStep(w.ctx, { configPath: w.cfg, align: true, loadedAccount: ME, log: (l) => logs.push(l) });
  assert.equal(r.align.status, 'aligned');
  assert.equal(readCfg(w.cfg).oauthAccount.accountUuid, ME);
  assert.equal(readAlignState(w.ctx).status, 'aligned');
  assert.ok(existsSync(stateFile(w.ctx)));
  assert.ok(logs.every((l) => l.startsWith('cli-identity: ')));
  assertNoLeak('step', r, logs, readAlignState(w.ctx), identityReport(w.ctx, { configPath: w.cfg, loadedAccount: ME }));
  assert.equal(hasStoredBlock(w.ctx, ME), true);
  assert.equal(hasStoredBlock(w.ctx, uuid('c', 9)), false);
  assert.equal(hasStoredBlock(w.ctx, 'zz'), false);
  // a logger that throws never breaks the step
  assert.doesNotThrow(() => identityStep(w.ctx, { configPath: w.cfg, align: true, loadedAccount: ME, log: () => { throw new Error('log failed'); } }));
});

function rworld() {
  const r = makeRoot('cliidr');
  roots.push(r.root);
  const home = mkdtempSync(join(tmpdir(), 'ss-cliidr-home-')); roots.push(home);
  const clock = makeClock();
  const fA = addFolder(r.store, A, uuid('1', 1));
  const fB = addFolder(r.store, B, uuid('2', 2));
  const state = emptyState(r.store);
  state.linked = true;
  state.pairs[pairKey(A, B)] = { answer: 'yes' };
  state.signed = { acct: A, at: 1, prev: B, cooling: {}, unloadedAt: { [B]: 1000 } };
  saveState(r.ctx, state);
  const cache = join(home, '.claude', 'plugins', 'cache', 'goodstuff', 'session-sync', '0.5.17');
  mkdirSync(join(cache, '.claude-plugin'), { recursive: true });
  writeFileSync(join(cache, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'session-sync', version: '0.5.17' }));
  writeFileSync(accPath(r.ctx, 'waiter.json'), JSON.stringify({ pid: process.pid, heartbeatAt: new Date(r.ctx.now()).toISOString(), armedAt: new Date(r.ctx.now()).toISOString(), reasons: ['watch'] }));
  writeFileSync(accPath(r.ctx, 'waiter.claim'), JSON.stringify({ pid: process.pid, at: r.ctx.now(), version: '0.5.17' }));
  const deps = {
    app: () => ({ running: true, signedIn: A, startedAtMs: 0 }), replaceOld: () => ({ replaced: true }), launch: () => ({ ok: true, pid: 1 }), child: () => ({ ok: true, status: 0 }),
    listProcs: async () => null, sleep: async () => {}, waitMs: 0, config: () => ({ enabled: true }), share: () => ({ browsers: {} }), emails: () => ({}),
    host: () => 'TESTHOST',
  };
  return { r, ctx: r.ctx, run: (o = {}) => runReady(r.ctx, { home, self: { path: cache, version: '0.5.17' }, ...o, deps: { ...deps, ...(o.deps ?? {}) } }), fA, fB, clock };
}

test('R1 accounts ready --to: no stored block for the target is a WARN (never a NO-GO); a stored block clears it; no --to does not look', async () => {
  const w = rworld();
  const miss = await w.run({ to: B, deps: { identityStored: () => false } });
  const wn = miss.warnings.find((x) => x.code === 'cli-identity-missing');
  assert.ok(wn, JSON.stringify(miss.warnings));
  assert.match(wn.text, /Chat on TESTHOST/);
  assert.match(wn.text, /run accounts cli-identity capture first/);
  assert.ok(!miss.reasons.some((x) => x.code === 'cli-identity-missing'), 'a warning, not a reason');
  assert.ok(!/bbbbbbbb[0-9a-f]/.test(wn.text), 'only the 8-character prefix');
  const ok = await w.run({ to: B, deps: { identityStored: () => true } });
  assert.ok(!ok.warnings.some((x) => x.code === 'cli-identity-missing'));
  const none = await w.run({ deps: { identityStored: () => false } });
  assert.ok(!none.warnings.some((x) => x.code === 'cli-identity-missing'), 'no target: nothing to judge');
  const thrown = await w.run({ to: B, deps: { identityStored: () => { throw new Error('x'); } } });
  assert.ok(!thrown.warnings.some((x) => x.code === 'cli-identity-missing'), 'a failing check is not judged');
  assert.equal(thrown.verdict === 'NO-GO' ? 'NO-GO' : 'GO', miss.verdict === 'NO-GO' ? 'NO-GO' : 'GO', 'the warning does not change the verdict');
});

test('R2 accounts ready --to with the real check: a stored block for the target clears the warning, no store keeps it', async () => {
  const w = rworld();
  const real = { identityStored: undefined };
  delete real.identityStored;
  const run = (o) => w.run({ to: B, ...o, deps: { ...(o?.deps ?? {}) } });
  let r = await run();
  assert.ok(r.warnings.some((x) => x.code === 'cli-identity-missing'), 'nothing stored yet');
  const cfg = join(w.r.root, 'seed.json'); writeCfg(cfg, BB);
  assert.equal(captureDefault(w.ctx, { configPath: cfg, linked: [A, B] }).status, 'stored');
  assert.ok(existsSync(identityFile(w.ctx, B)));
  r = await run();
  assert.ok(!r.warnings.some((x) => x.code === 'cli-identity-missing'), JSON.stringify(r.warnings));
});

test('W6 a failed align is tried again on a later pass after a bounded backoff, never in a busy loop; a settled result stops the retries', async () => {
  const mkStep = (results) => { const calls = []; const step = (ctx, o) => { if (!o.align) return { capture: { status: 'unchanged', acct: null }, align: null }; calls.push(o.loadedAccount); const status = results[Math.min(calls.length - 1, results.length - 1)]; return { capture: { status: 'unchanged', acct: null }, align: { status, acct: ME.slice(0, 8), wrote: false } }; }; return { step, calls }; };
  // transient failures, then success: retried until it settles, then no more align calls
  const a = mkStep(['write-failed', 'no-config', 'aligned']);
  await watch(wworld(), { signedBefore: ME, cliIdentity: { step: a.step, everyMs: 1e9, retryMs: 100 }, liveRelinkFn: async () => ({ sessions: [], bounced: [] }), steps: 40 });
  assert.equal(a.calls.length, 3, 'two failures, a third try that settles, then nothing more');
  // a long backoff: the failing align is not repeated on every loop
  const b = mkStep(['raced']);
  await watch(wworld(), { signedBefore: ME, cliIdentity: { step: b.step, everyMs: 1e9, retryMs: 1e9 }, liveRelinkFn: async () => ({ sessions: [], bounced: [] }), steps: 40 });
  assert.equal(b.calls.length, 1, 'one try, then the backoff holds');
  // a settled result is final
  const c = mkStep(['no-block']);
  await watch(wworld(), { signedBefore: ME, cliIdentity: { step: c.step, everyMs: 1e9, retryMs: 100 }, liveRelinkFn: async () => ({ sessions: [], bounced: [] }), steps: 40 });
  assert.equal(c.calls.length, 1);
});

test('W7 the state file records the failure reason as a code only', () => {
  const w = wworld();
  seed(w);
  const r = identityStep(w.ctx, { align: true, configPath: join(w.root, 'absent.json'), loadedAccount: ME });
  assert.equal(r.align.status, 'no-config');
  const s = readAlignState(w.ctx);
  assert.equal(s.status, 'no-config'); assert.equal(s.reason, 'missing');
  assert.ok(formatCliIdentity({ current: null, loaded: null, matches: null, stored: [], last: s, configError: null }).includes('no-config (missing)'));
});
