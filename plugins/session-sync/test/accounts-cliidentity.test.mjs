/**
 * 0.9.3 cliidentity.mjs: capture, store and align the `oauthAccount` block of a CLI config file.
 * Fixtures only: every config file here is a temp file with invented ids and names; the real ~/.claude.json is never named, and the module's default path is
 * never used (every call passes `configPath`).
 */

import './sandbox-env.mjs';   // must stay the first import
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, mkdirSync, existsSync, rmSync, mkdtempSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { makeCtx } from '../lib/accounts/state.mjs';
import { captureDefault, captureProfile, align, status, readOauthAccount, readStored, identityFile, identityDir, defaultConfigPath } from '../lib/accounts/cliidentity.mjs';
import { uuid } from './fixtures/store.mjs';

const tmps = [];
after(() => { for (const d of tmps) try { rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } });
const tmp = (label) => { const d = resolve(mkdtempSync(join(tmpdir(), `ss-${label}-`))); tmps.push(d); return d; };

const A = uuid('a', 1);   // santoro-like account
const B = uuid('b', 2);   // second account
const C = uuid('c', 3);   // not linked
const block = (id, tag) => ({
  accountUuid: id, emailAddress: `${tag}.person@example.test`, organizationUuid: uuid('d', id.charCodeAt(0)), displayName: `Disp ${tag}`, organizationName: `Org ${tag}`,
  organizationRole: 'admin', hasExtraUsageEnabled: false, billingType: 'stripe_subscription',
});
const BA = block(A, 'alpha'); const BB = block(B, 'beta'); const BC = block(C, 'gamma');

function world() {
  const root = tmp('cliid');
  const acc = join(root, 'acc');
  mkdirSync(acc, { recursive: true });
  const ctx = makeCtx({ store: join(root, 'store'), acc, now: () => 1_800_000_000_000 });
  const cfg = join(root, 'dot-claude.json');
  return { root, acc, ctx, cfg };
}
const writeCfg = (file, obj, text = null) => writeFileSync(file, text ?? JSON.stringify(obj, null, 2));
const readCfg = (file) => JSON.parse(readFileSync(file, 'utf8'));
const OTHER = { numStartups: 7, theme: 'dark', big: { nested: [1, 2, { x: 'y' }], flag: true }, projects: { '/p/one': { allowedTools: ['Bash'], cost: 1.5 } }, mcpServers: {}, nothing: null };
const cfgWith = (b, extra = OTHER) => ({ ...extra, oauthAccount: b, lastKey: 'last' });
const silentSleep = () => {};

/** A result must carry no block field and no full id: prefixes and codes only. The email DOMAIN is the one thing allowed to appear. */
function assertNoLeak(...results) {
  const s = JSON.stringify(results);
  for (const b of [BA, BB, BC]) {
    for (const [k, v] of Object.entries(b)) {
      if (typeof v !== 'string') continue;
      assert.ok(!s.includes(v), `a ${k} value leaked into ${s}`);
      if (k === 'emailAddress') assert.ok(!s.includes(v.split('@')[0]), 'the email local part leaked');
    }
  }
}

test('capture: each account lands only in its own file, never cross-stored, and is stored under its own accountUuid', () => {
  const w = world();
  writeCfg(w.cfg, cfgWith(BA));
  const r1 = captureDefault(w.ctx, { configPath: w.cfg, linked: [A, B] });
  assert.equal(r1.status, 'stored'); assert.equal(r1.acct, A.slice(0, 8));
  writeCfg(w.cfg, cfgWith(BB));
  const r2 = captureDefault(w.ctx, { configPath: w.cfg, linked: [A.slice(0, 8), B.slice(0, 8)] });   // prefixes link too
  assert.equal(r2.status, 'stored');
  assert.deepEqual(readdirSync(identityDir(w.ctx)).sort(), [`${A}.json`, `${B}.json`]);
  assert.deepEqual(readStored(w.ctx, A).block, BA);
  assert.deepEqual(readStored(w.ctx, B).block, BB);
  assert.equal(readStored(w.ctx, A).source, 'default-config');
  assert.equal(readStored(w.ctx, A).capturedAt, '2027-01-15T08:00:00.000Z');
  // the file's own record names its own account
  assert.equal(readCfg(identityFile(w.ctx, B)).accountUuid, B);
  assertNoLeak(r1, r2);
});

test('capture: same block again is unchanged, a changed block for the same account updates only that account, an unlinked account is not stored', () => {
  const w = world();
  writeCfg(w.cfg, cfgWith(BA));
  captureDefault(w.ctx, { configPath: w.cfg, linked: [A, B] });
  writeCfg(w.cfg, cfgWith(BB)); captureDefault(w.ctx, { configPath: w.cfg, linked: [A, B] });
  const bBefore = readFileSync(identityFile(w.ctx, B), 'utf8');
  writeCfg(w.cfg, cfgWith(BA));
  assert.equal(captureDefault(w.ctx, { configPath: w.cfg, linked: [A, B] }).status, 'unchanged');
  writeCfg(w.cfg, cfgWith({ ...BA, displayName: 'Renamed' }));
  assert.equal(captureDefault(w.ctx, { configPath: w.cfg, linked: [A, B] }).status, 'updated');
  assert.equal(readStored(w.ctx, A).block.displayName, 'Renamed');
  assert.equal(readFileSync(identityFile(w.ctx, B), 'utf8'), bBefore, 'the other account file is untouched');
  writeCfg(w.cfg, cfgWith(BC));
  const r = captureDefault(w.ctx, { configPath: w.cfg, linked: [A, B] });
  assert.equal(r.status, 'not-linked'); assert.equal(r.acct, C.slice(0, 8));
  assert.ok(!existsSync(identityFile(w.ctx, C)));
  assertNoLeak(r);
});

test('capture: no block, a block without a usable accountUuid, a missing or broken config store nothing and say a code', () => {
  const w = world();
  writeCfg(w.cfg, OTHER);
  assert.equal(captureDefault(w.ctx, { configPath: w.cfg, linked: [A] }).status, 'no-block');
  writeCfg(w.cfg, { oauthAccount: { accountUuid: 'nope', emailAddress: 'x@example.test' } });
  assert.equal(captureDefault(w.ctx, { configPath: w.cfg, linked: [A] }).status, 'no-block');
  assert.equal(captureDefault(w.ctx, { configPath: join(w.root, 'absent.json'), linked: [A] }).status, 'no-config');
  writeCfg(w.cfg, null, '{ "oauthAccount": { "displayName": "SECRET-BITS" ');
  const r = captureDefault(w.ctx, { configPath: w.cfg, linked: [A] });
  assert.equal(r.status, 'no-config'); assert.equal(r.reason, 'unparseable');
  assert.ok(!JSON.stringify(r).includes('SECRET-BITS'), 'a parse error must not quote the file');
  assert.ok(!existsSync(identityDir(w.ctx)) || readdirSync(identityDir(w.ctx)).length === 0);
});

test('readOauthAccount: returns only the one key; a BOM is tolerated; a stored file is mode-restricted where the OS has modes', () => {
  const w = world();
  writeCfg(w.cfg, null, '﻿' + JSON.stringify(cfgWith(BA)));
  const r = readOauthAccount(w.cfg);
  assert.deepEqual(Object.keys(r), ['block']);
  assert.deepEqual(r.block, BA);
  captureDefault(w.ctx, { configPath: w.cfg, linked: [A] });
  if (process.platform !== 'win32') assert.equal(statSync(identityFile(w.ctx, A)).mode & 0o777, 0o600);
  assert.ok(!readdirSync(identityDir(w.ctx)).some((n) => n.endsWith('.bak')), 'no .bak next to a stored block');
});

test('captureProfile: only a registered profile, only its own account, only on a hand call', () => {
  const w = world();
  const pdir = tmp('prof-a'); const other = tmp('prof-b'); const unreg = tmp('prof-c');
  writeFileSync(join(w.acc, 'cli-profiles.json'), JSON.stringify({ v: 1, profiles: [
    { dir: pdir, email: null, org8: null, acct: B.slice(0, 8), checkedAt: 1 },
    { dir: other, email: null, org8: null, acct: A.slice(0, 8), checkedAt: 1 },
  ] }));
  // right account in the right profile
  writeCfg(join(pdir, '.claude.json'), cfgWith(BB));
  const ok = captureProfile(w.ctx, pdir);
  assert.equal(ok.status, 'stored'); assert.equal(ok.acct, B.slice(0, 8));
  assert.equal(readStored(w.ctx, B).source, `profile:${pdir}`);
  // a wrong-account profile: the profile is registered for A but holds B's block
  writeCfg(join(other, '.claude.json'), cfgWith(BB));
  const bad = captureProfile(w.ctx, other);
  assert.equal(bad.status, 'mismatch'); assert.equal(bad.found, B.slice(0, 8));
  assert.ok(!existsSync(identityFile(w.ctx, A)), 'nothing stored for the profile account');
  assert.equal(readStored(w.ctx, B).source, `profile:${pdir}`, 'the other profile did not overwrite B');
  // unregistered folder: refused, its file is not even needed
  writeCfg(join(unreg, '.claude.json'), cfgWith(BC));
  assert.equal(captureProfile(w.ctx, unreg).status, 'not-registered');
  assert.ok(!existsSync(identityFile(w.ctx, C)));
  // registered, no file
  const empty = tmp('prof-d');
  writeFileSync(join(w.acc, 'cli-profiles.json'), JSON.stringify({ v: 1, profiles: [{ dir: empty, acct: C.slice(0, 8), checkedAt: 1 }] }));
  assert.equal(captureProfile(w.ctx, empty).status, 'no-config');
  assertNoLeak(ok, bad);
});

test('align: changes only oauthAccount, every other key keeps its value, the format is kept, no .bak, no stray temp', () => {
  const w = world();
  writeCfg(w.cfg, cfgWith(BA));                       // the CLI holds A
  captureDefault(w.ctx, { configPath: w.cfg, linked: [A, B] });
  writeCfg(w.cfg, cfgWith(BB));                       // (stand-in) B stored too
  captureDefault(w.ctx, { configPath: w.cfg, linked: [A, B] });
  writeCfg(w.cfg, cfgWith(BA));                       // the app is now on B while the config still says A
  const before = readCfg(w.cfg);
  const r = align(w.ctx, { loadedAccount: B, configPath: w.cfg });
  assert.equal(r.status, 'aligned'); assert.equal(r.wrote, true); assert.equal(r.acct, B.slice(0, 8));
  const after = readCfg(w.cfg);
  assert.deepEqual(after.oauthAccount, BB);
  for (const k of Object.keys(before)) if (k !== 'oauthAccount') assert.deepEqual(after[k], before[k], `key ${k} changed`);
  assert.deepEqual(Object.keys(after), Object.keys(before), 'key order kept');
  assert.equal(readFileSync(w.cfg, 'utf8'), JSON.stringify({ ...before, oauthAccount: BB }, null, 2), 'indent kept');
  const dir = readdirSync(join(w.cfg, '..')).filter((n) => n.startsWith('dot-claude'));
  assert.deepEqual(dir, ['dot-claude.json'], 'no .bak, no stray temp next to the config');
  assert.ok(!readdirSync(join(w.cfg, '..')).some((n) => n.startsWith('.session-sync-link-')));
  // a second run is a no-op
  assert.equal(align(w.ctx, { loadedAccount: B, configPath: w.cfg }).status, 'already');
  assertNoLeak(r);
});

test('align: an oauthAccount key that is absent is added, a CRLF tab-indented file keeps its style, a dry run writes nothing', () => {
  const w = world();
  writeCfg(w.cfg, cfgWith(BB)); captureDefault(w.ctx, { configPath: w.cfg, linked: [B] });
  const crlf = JSON.stringify({ keep: 1, other: { a: [1] } }, null, '\t').replace(/\n/g, '\r\n') + '\r\n';
  writeCfg(w.cfg, null, crlf);
  const dry = align(w.ctx, { loadedAccount: B, configPath: w.cfg, dryRun: true });
  assert.equal(dry.status, 'would-align'); assert.equal(dry.wrote, false);
  assert.equal(readFileSync(w.cfg, 'utf8'), crlf, 'a dry run leaves the file byte for byte');
  assert.equal(align(w.ctx, { loadedAccount: B, configPath: w.cfg }).status, 'aligned');
  const out = readFileSync(w.cfg, 'utf8');
  assert.ok(out.includes('\r\n\t') && out.endsWith('\r\n'));
  assert.deepEqual(readCfg(w.cfg), { keep: 1, other: { a: [1] }, oauthAccount: BB });
});

test('align: the same account with a different organization is written; the same block is not', () => {
  const w = world();
  writeCfg(w.cfg, cfgWith(BA)); captureDefault(w.ctx, { configPath: w.cfg, linked: [A] });
  writeCfg(w.cfg, cfgWith({ ...BA, organizationUuid: uuid('e', 9) }));
  assert.equal(align(w.ctx, { loadedAccount: A, configPath: w.cfg }).status, 'aligned');
  assert.deepEqual(readCfg(w.cfg).oauthAccount, BA);
});

test('align: the race retry. A change between read and rename is retried from a fresh read; a file that never settles is left alone', () => {
  const w = world();
  writeCfg(w.cfg, cfgWith(BB)); captureDefault(w.ctx, { configPath: w.cfg, linked: [B] });
  writeCfg(w.cfg, cfgWith(BA));
  const calls = [];
  // the running CLI bumps a counter once, right before our first rename
  const r = align(w.ctx, {
    loadedAccount: B, configPath: w.cfg, sleep: silentSleep,
    beforeRename: (n) => { calls.push(n); if (n === 0) writeCfg(w.cfg, { ...cfgWith(BA), numStartups: 8, fromCli: 'newer-value-than-our-read' }); },
  });
  assert.equal(r.status, 'aligned');
  assert.deepEqual(calls, [0, 1]);
  const out = readCfg(w.cfg);
  assert.equal(out.fromCli, 'newer-value-than-our-read', 'the CLI write survived: we re-read, we did not overwrite it with stale data');
  assert.equal(out.numStartups, 8);
  assert.deepEqual(out.oauthAccount, BB);

  // never settles: every attempt is raced, bounded, nothing of ours is written
  writeCfg(w.cfg, cfgWith(BA));
  let n = 0;
  const r2 = align(w.ctx, { loadedAccount: B, configPath: w.cfg, sleep: silentSleep, tries: 3, beforeRename: () => { n++; writeCfg(w.cfg, { ...cfgWith(BA), tick: n }); } });
  assert.equal(r2.status, 'raced'); assert.equal(r2.wrote, false); assert.equal(n, 3);
  assert.deepEqual(readCfg(w.cfg).oauthAccount, BA);
  assert.ok(!readdirSync(join(w.cfg, '..')).some((x) => x.startsWith('.session-sync-link-')), 'temp files cleaned up after a raced attempt');
});

test('align: a fresh config lock is waited for and then refused; a stale one is ignored', () => {
  const w = world();
  writeCfg(w.cfg, cfgWith(BB)); captureDefault(w.ctx, { configPath: w.cfg, linked: [B] });
  writeCfg(w.cfg, cfgWith(BA));
  mkdirSync(`${w.cfg}.lock`);   // proper-lockfile style: a folder
  const sleeps = [];
  const r = align(w.ctx, { loadedAccount: B, configPath: w.cfg, sleep: (ms) => sleeps.push(ms), tries: 2, lockWaitMs: 100 });
  assert.equal(r.status, 'locked'); assert.equal(r.wrote, false);
  assert.ok(sleeps.length > 0, 'it waited');
  assert.deepEqual(readCfg(w.cfg).oauthAccount, BA);
  // stale: older than the staleness bound
  const r2 = align(w.ctx, { loadedAccount: B, configPath: w.cfg, sleep: silentSleep, lockStaleMs: -1 });
  assert.equal(r2.status, 'aligned');
  // a lock that goes away while we wait
  writeCfg(w.cfg, cfgWith(BA));
  let polls = 0;
  const r3 = align(w.ctx, { loadedAccount: B, configPath: w.cfg, sleep: () => { if (++polls === 2) rmSync(`${w.cfg}.lock`, { recursive: true, force: true }); } });
  assert.equal(r3.status, 'aligned');
});

test('align: no stored block means no write at all', () => {
  const w = world();
  writeCfg(w.cfg, cfgWith(BA));
  const text = readFileSync(w.cfg, 'utf8');
  const mtime = statSync(w.cfg).mtimeMs;
  const r = align(w.ctx, { loadedAccount: B, configPath: w.cfg });
  assert.equal(r.status, 'no-block'); assert.equal(r.wrote, false);
  assert.equal(readFileSync(w.cfg, 'utf8'), text); assert.equal(statSync(w.cfg).mtimeMs, mtime);
  assert.equal(align(w.ctx, { loadedAccount: 'not-a-uuid!', configPath: w.cfg }).status, 'bad-account');
  assert.equal(align(w.ctx, { loadedAccount: B, configPath: join(w.root, 'absent.json'), dryRun: true }).status, 'no-block');
});

test('align: a stored block that is not the loaded account (prefix mismatch) is refused and nothing is written', () => {
  const w = world();
  // a file named for B that holds A's block (tampered or misplaced): readStored refuses it, align reports no block
  mkdirSync(identityDir(w.ctx), { recursive: true });
  writeFileSync(identityFile(w.ctx, B), JSON.stringify({ v: 1, accountUuid: B, capturedAt: 'x', source: 'default-config', oauthAccount: BA }));
  writeCfg(w.cfg, cfgWith(BC));
  const text = readFileSync(w.cfg, 'utf8');
  const r = align(w.ctx, { loadedAccount: B, configPath: w.cfg });
  assert.ok(['no-block', 'mismatch'].includes(r.status)); assert.equal(r.wrote, false);
  assert.equal(readFileSync(w.cfg, 'utf8'), text);
  // loaded account given as a prefix that matches the file name but not the block: same refusal, never a write
  const p = align(w.ctx, { loadedAccount: A.slice(0, 8), configPath: w.cfg });
  assert.equal(p.wrote, false);
  assert.equal(readFileSync(w.cfg, 'utf8'), text);
  // a good stored block aligned by an 8-character prefix of its own account works
  writeCfg(w.cfg, cfgWith(BB)); captureDefault(w.ctx, { configPath: w.cfg, linked: [B] });
  writeCfg(w.cfg, cfgWith(BC));
  assert.equal(align(w.ctx, { loadedAccount: B.slice(0, 8), configPath: w.cfg }).status, 'aligned');
  // a loaded account whose prefix is not the stored one cannot reach another account's file
  const m = align(w.ctx, { loadedAccount: uuid('f', 1), configPath: w.cfg });
  assert.equal(m.status, 'no-block');
  assertNoLeak(r, p, m);
});

test('align: a broken or non-object config is never overwritten', () => {
  const w = world();
  writeCfg(w.cfg, cfgWith(BB)); captureDefault(w.ctx, { configPath: w.cfg, linked: [B] });
  for (const bad of ['{ not json', '[1,2]', '"str"', '']) {
    writeCfg(w.cfg, null, bad);
    const r = align(w.ctx, { loadedAccount: B, configPath: w.cfg });
    assert.equal(r.status, 'no-config');
    assert.equal(readFileSync(w.cfg, 'utf8'), bad);
  }
});

test('status: prefixes only, and the current config account as a prefix', () => {
  const w = world();
  writeCfg(w.cfg, cfgWith(BA)); captureDefault(w.ctx, { configPath: w.cfg, linked: [A, B] });
  writeCfg(w.cfg, cfgWith(BB)); captureDefault(w.ctx, { configPath: w.cfg, linked: [A, B] });
  const s = status(w.ctx, { configPath: w.cfg });
  assert.deepEqual(s.stored.map((x) => x.acct), [A.slice(0, 8), B.slice(0, 8)]);
  assert.equal(s.current, B.slice(0, 8)); assert.equal(s.configError, null);
  assertNoLeak(s);
  const none = status(w.ctx, { configPath: join(w.root, 'absent.json') });
  assert.equal(none.current, null); assert.equal(none.configError, 'missing');
});

test('no output of any operation carries block fields beyond prefixes (the email domain is the only allowed part)', () => {
  const w = world();
  writeCfg(w.cfg, cfgWith(BA));
  const all = [];
  all.push(captureDefault(w.ctx, { configPath: w.cfg, linked: [A] }));
  writeCfg(w.cfg, cfgWith(BB)); all.push(captureDefault(w.ctx, { configPath: w.cfg, linked: [B] }));
  writeCfg(w.cfg, cfgWith(BA));
  all.push(align(w.ctx, { loadedAccount: B, configPath: w.cfg, dryRun: true }));
  all.push(align(w.ctx, { loadedAccount: B, configPath: w.cfg }));
  all.push(align(w.ctx, { loadedAccount: C, configPath: w.cfg }));
  all.push(status(w.ctx, { configPath: w.cfg }));
  all.push(readOauthAccount(join(w.root, 'absent.json')));
  assertNoLeak(...all);
  for (const r of all) for (const v of Object.values(r)) if (typeof v === 'string') assert.ok(v.length <= 32 && !/@/.test(v), 'only codes and prefixes');
});

test('the default config path is in the home folder (not used by any test above)', () => {
  assert.ok(defaultConfigPath().endsWith('.claude.json'));
  assert.ok(defaultConfigPath().startsWith(process.env.SESSION_SYNC_TEST_SANDBOX), 'the sandbox home, never the real one');
});
