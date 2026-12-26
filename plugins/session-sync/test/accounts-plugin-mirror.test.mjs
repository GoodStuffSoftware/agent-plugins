/**
 * 0.5.27 plugin mirror: the CLI install is mirrored into every lagging app copy, per account. Fixture trees only (a fake app data folder with
 * `rpm/<acct>/<org>/manifest.json`, a fake home with `installed_plugins.json` and a cache); nothing real is read or written.
 */

import './sandbox-env.mjs';   // must stay the first import: a run without --import must still never touch ~/.claude/session-sync (guard: sandbox.test.mjs)
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync, statSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { buildReport, formatReport } from '../lib/accounts/afterswitch.mjs';
import { loadConfig, saveConfig, describeConfig } from '../lib/config.mjs';
import {
  readRpm, readCliInstalls, pickCli, planPlugins, runMirror, restorePlugin, createMirrorWatch, computeGaps, readCliMarketplaces,
  pluginMirrorSettings, pluginsCommand, afterSelfMirror, formatPlugins, formatMirror, mirrorRpmCopy, takeMirrorLock, mirrorLockFile, MIRROR_LOCK_STALE_MS,
} from '../lib/accounts/pluginmirror.mjs';

import { cpSync } from 'node:fs';
import { CONFIG_FILE as CONFIG_PATH } from '../lib/config.mjs';
const readFileSyncSafe = (f) => { try { return readFileSync(f, 'utf8'); } catch { return null; } };

const tmps = [];
const tmp = (l) => { const d = mkdtempSync(join(tmpdir(), `ss-pm-${l}-`)); tmps.push(d); return d; };
afterEach(() => { for (const d of tmps.splice(0)) try { rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } });

const put = (p, text) => { mkdirSync(join(p, '..'), { recursive: true }); writeFileSync(p, text); };
const mkPlugin = (root, name, version, files = {}) => {
  put(join(root, '.claude-plugin', 'plugin.json'), JSON.stringify({ name, version }));
  for (const [k, v] of Object.entries(files)) put(join(root, ...k.split('/')), v);
};

const ACCT_A = '9697bf57'; const ORG_A = '337397ec';
const ACCT_B = 'f237a702'; const ORG_B = '2ffc5480';

/**
 * plugins: { acctKey: [{id, name, mp, kind, version, files}] } (version null: no folder); cli: [{name, mp, scope, version, files}].
 * Returns { ctx, home, userData, rpmDir(acct, id), manifest(acct) }.
 */
function world({ rpm, cli = [], marketplaces = {} }) {
  const userData = tmp('app'); const home = tmp('home'); const acc = tmp('acc');
  const ctx = { userData, acc, home, now: () => Date.parse('2026-12-06T12:00:00Z') };
  const orgOf = { [ACCT_A]: ORG_A, [ACCT_B]: ORG_B };
  const manifests = {};
  for (const [acct, list] of Object.entries(rpm)) {
    const base = join(userData, 'rpm', acct, orgOf[acct]);
    mkdirSync(base, { recursive: true });
    manifests[acct] = { lastUpdated: 1, plugins: list.map((p) => ({ id: p.id, name: p.name, marketplaceName: p.mp, marketplaceKind: p.kind ?? 'account_marketplace', updatedAt: 'x' })) };
    writeFileSync(join(base, 'manifest.json'), JSON.stringify(manifests[acct], null, 2));
    for (const p of list) if (p.version) mkPlugin(join(base, p.id), p.name, p.version, p.files ?? { 'lib/old.mjs': `old ${p.version}` });
  }
  const installed = { version: 2, plugins: {} };
  for (const c of cli) {
    const path = join(home, '.claude', 'plugins', 'cache', c.mp, c.name, c.version);
    mkPlugin(path, c.name, c.version, c.files ?? { 'lib/new.mjs': `new ${c.version}` });
    put(join(path, '.in_use', '4242'), '');
    (installed.plugins[`${c.name}@${c.mp}`] ??= []).push({ scope: c.scope ?? 'user', installPath: path, version: c.version });
  }
  put(join(home, '.claude', 'plugins', 'installed_plugins.json'), JSON.stringify(installed));
  const known = {};
  for (const [mp, names] of Object.entries(marketplaces)) {
    const loc = join(home, '.claude', 'plugins', 'marketplaces', mp);
    put(join(loc, '.claude-plugin', 'marketplace.json'), JSON.stringify({ name: mp, plugins: names.map((n) => ({ name: n })) }));
    known[mp] = { source: {}, installLocation: loc };
  }
  put(join(home, '.claude', 'plugins', 'known_marketplaces.json'), JSON.stringify(known));
  return {
    ctx, home, userData,
    rpmDir: (acct, id) => join(userData, 'rpm', acct, orgOf[acct], id),
    manifestFile: (acct) => join(userData, 'rpm', acct, orgOf[acct], 'manifest.json'),
  };
}

const both = () => ({
  rpm: {
    [ACCT_A]: [
      { id: 'plugin_AAA', name: 'session-sync', mp: 'agent-plugins', version: '0.5.24' },
      { id: 'plugin_BBB', name: 'agent-companion', mp: 'agent-templates', version: '0.31.95' },
      { id: 'plugin_CCC', name: 'workspace-bridge', mp: 'agent-plugins', version: '0.1.0' },
    ],
    [ACCT_B]: [
      { id: 'plugin_DDD', name: 'example-bus', mp: 'example-bus', version: '2.2.7' },
      { id: 'plugin_EEE', name: 'cowork-plugin-management', mp: 'knowledge-work-plugins', kind: 'anthropic_catalog', version: '0.2.2' },
    ],
  },
  cli: [
    { name: 'session-sync', mp: 'goodstuff', version: '0.5.25' },
    { name: 'agent-companion', mp: 'agent-templates', version: '0.31.95' },
    { name: 'example-bus', mp: 'example-bus', version: '2.3.0' },
    { name: 'example-bus', mp: 'example-bus', scope: 'project', version: '2.2.11' },
  ],
  marketplaces: { goodstuff: ['discord', 'session-sync', 'workspace-bridge'], 'agent-templates': ['agent-companion'], 'example-bus': ['example-bus'] },
});

const treeOf = (root) => {
  const out = [];
  const walk = (d, rel) => { for (const e of readdirSync(d, { withFileTypes: true })) { const r = rel ? `${rel}/${e.name}` : e.name; if (e.isDirectory()) walk(join(d, e.name), r); else out.push(r); } };
  walk(root, '');
  return out.sort();
};
const state = (plan, plugin, acct) => plan.accounts.find((a) => a.acct === acct).plugins.find((p) => p.plugin === plugin).state;

test('plan: each copy is current, behind, ahead, without a CLI install, or a catalog plugin; the CLI marketplace name need not match', () => {
  const w = world(both());
  const plan = planPlugins(w.ctx, { home: w.home, settings: pluginMirrorSettings({}) });
  assert.equal(state(plan, 'session-sync', ACCT_A), 'behind');          // marketplace agent-plugins vs goodstuff: matched by plugin name
  assert.equal(plan.accounts.find((a) => a.acct === ACCT_A).plugins[0].match, 'name');
  assert.equal(state(plan, 'agent-companion', ACCT_A), 'current');
  assert.equal(state(plan, 'workspace-bridge', ACCT_A), 'no-cli');
  assert.equal(state(plan, 'example-bus', ACCT_B), 'behind');
  assert.equal(plan.accounts.find((a) => a.acct === ACCT_B).plugins.find((p) => p.plugin === 'example-bus').cliVersion, '2.3.0');   // the user-scope install, not the project one
  assert.equal(state(plan, 'cowork-plugin-management', ACCT_B), 'no-cli');
  // a newer app copy is never touched, an equal one neither
  const w2 = world({ ...both(), rpm: { [ACCT_A]: [{ id: 'plugin_AAA', name: 'session-sync', mp: 'agent-plugins', version: '0.5.30' }, { id: 'plugin_BBB', name: 'agent-companion', mp: 'agent-templates', version: '0.31.95' }] } });
  const p2 = planPlugins(w2.ctx, { home: w2.home, settings: pluginMirrorSettings({}) });
  assert.equal(state(p2, 'session-sync', ACCT_A), 'ahead');
  assert.equal(state(p2, 'agent-companion', ACCT_A), 'current');
});

test('pickCli: same marketplace first, user scope before project scope, highest version', () => {
  const list = [
    { marketplace: 'a', scope: 'project', version: '3.0.0', path: 'p1' }, { marketplace: 'a', scope: 'user', version: '1.0.0', path: 'p2' },
    { marketplace: 'b', scope: 'user', version: '9.0.0', path: 'p3' }, { marketplace: 'a', scope: 'user', version: '1.2.0', path: 'p4' },
  ];
  assert.equal(pickCli(list, 'a').path, 'p4');
  assert.equal(pickCli(list, 'a').match, 'marketplace');
  assert.equal(pickCli(list, 'zzz').path, 'p3');
  assert.equal(pickCli(list, 'zzz').match, 'name');
  assert.equal(pickCli([], 'a'), null);
});

test('mirror: the copy becomes the CLI install, app-owned markers stay, manifest.json is untouched, other accounts and equal copies are not touched', () => {
  const w = world(both());
  put(join(w.rpmDir(ACCT_A, 'plugin_AAA'), '.in_use', '777'), '');
  put(join(w.rpmDir(ACCT_A, 'plugin_AAA'), '.app-marker'), 'keep');
  const manifestBefore = readFileSync(w.manifestFile(ACCT_A), 'utf8');
  const bBefore = treeOf(w.rpmDir(ACCT_B, 'plugin_DDD'));
  const eqFile = join(w.rpmDir(ACCT_A, 'plugin_BBB'), 'lib', 'old.mjs');
  const eqTime = new Date('2026-01-01T00:00:00Z');
  utimesSync(eqFile, eqTime, eqTime);
  const res = runMirror(w.ctx, { home: w.home, settings: pluginMirrorSettings({}), only: { acct: ACCT_A } });
  assert.equal(res.mirrored, 1);
  assert.equal(res.selfCopyMirrored, true);
  const dir = w.rpmDir(ACCT_A, 'plugin_AAA');
  assert.deepEqual(treeOf(dir), ['.app-marker', '.claude-plugin/plugin.json', '.in_use/777', 'lib/new.mjs']);
  assert.equal(JSON.parse(readFileSync(join(dir, '.claude-plugin', 'plugin.json'), 'utf8')).version, '0.5.25');
  assert.equal(readFileSync(w.manifestFile(ACCT_A), 'utf8'), manifestBefore);
  assert.equal(statSync(eqFile).mtimeMs, eqTime.getTime());
  assert.deepEqual(treeOf(w.rpmDir(ACCT_B, 'plugin_DDD')), bBefore);   // the other account was filtered out
  assert.deepEqual(readdirSync(join(w.userData, 'rpm', ACCT_A, ORG_A)).sort(), ['manifest.json', 'plugin_AAA', 'plugin_BBB', 'plugin_CCC']);   // no temp sibling left
  // the replaced copy is kept as the last backup, and the log has one line
  const bak = join(w.ctx.acc, 'plugin-backups', ACCT_A, 'session-sync');
  assert.ok(existsSync(join(bak, 'lib', 'old.mjs')));
  assert.equal(JSON.parse(readFileSync(`${bak}.json`, 'utf8')).version, '0.5.24');
  const log = readFileSync(join(w.ctx.acc, 'plugin-mirror.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(log.length, 1);
  assert.deepEqual([log[0].event, log[0].plugin, log[0].from, log[0].to], ['mirrored', 'session-sync', '0.5.24', '0.5.25']);
  // a second run has nothing to do
  assert.equal(runMirror(w.ctx, { home: w.home, settings: pluginMirrorSettings({}), only: { acct: ACCT_A } }).rows.length, 0);
});

test('mirror: every account is covered, and only the last replaced copy per plugin per account is kept', () => {
  const w = world(both());
  const s = pluginMirrorSettings({});
  const res = runMirror(w.ctx, { home: w.home, settings: s });
  assert.deepEqual(res.rows.map((r) => `${r.plugin}:${r.action}`).sort(), ['example-bus:mirrored', 'session-sync:mirrored']);
  assert.equal(JSON.parse(readFileSync(join(w.rpmDir(ACCT_B, 'plugin_DDD'), '.claude-plugin', 'plugin.json'), 'utf8')).version, '2.3.0');
  runMirror(w.ctx, { home: w.home, settings: s });   // nothing behind now: the backup stays the one replaced copy
  assert.deepEqual(readdirSync(join(w.ctx.acc, 'plugin-backups', ACCT_B)).sort(), ['example-bus', 'example-bus.json']);
});

test('never a downgrade, never an equal copy: a newer app copy keeps its files', () => {
  const w = world({ rpm: { [ACCT_A]: [{ id: 'plugin_AAA', name: 'session-sync', mp: 'agent-plugins', version: '0.9.0', files: { 'lib/mine.mjs': 'newer' } }] }, cli: [{ name: 'session-sync', mp: 'goodstuff', version: '0.5.25' }] });
  const res = runMirror(w.ctx, { home: w.home, settings: pluginMirrorSettings({}) });
  assert.equal(res.rows.length, 0);
  assert.deepEqual(treeOf(w.rpmDir(ACCT_A, 'plugin_AAA')), ['.claude-plugin/plugin.json', 'lib/mine.mjs']);
  assert.equal(existsSync(join(w.ctx.acc, 'plugin-backups')), false);
});

test('dry run changes nothing; the off switch mirrors nothing', () => {
  const w = world(both());
  const before = treeOf(w.rpmDir(ACCT_A, 'plugin_AAA'));
  const dry = runMirror(w.ctx, { home: w.home, settings: pluginMirrorSettings({}), dryRun: true });
  assert.deepEqual(dry.rows.map((r) => r.action), ['would-mirror', 'would-mirror']);
  assert.deepEqual(treeOf(w.rpmDir(ACCT_A, 'plugin_AAA')), before);
  const off = runMirror(w.ctx, { home: w.home, settings: pluginMirrorSettings({ pluginMirror: { enabled: false } }) });
  assert.equal(off.enabled, false);
  assert.deepEqual(treeOf(w.rpmDir(ACCT_A, 'plugin_AAA')), before);
  assert.equal(existsSync(join(w.ctx.acc, 'plugin-mirror.log')), false);
});

test('catalog plugins are mirrored only with the opt-in', () => {
  const cfg = { rpm: { [ACCT_B]: [{ id: 'plugin_EEE', name: 'cowork-plugin-management', mp: 'knowledge-work-plugins', kind: 'anthropic_catalog', version: '0.2.2' }] }, cli: [{ name: 'cowork-plugin-management', mp: 'knowledge-work-plugins', version: '0.3.0' }] };
  const w = world(cfg);
  const plan = planPlugins(w.ctx, { home: w.home, settings: pluginMirrorSettings({}) });
  assert.equal(state(plan, 'cowork-plugin-management', ACCT_B), 'catalog-skip');
  assert.equal(runMirror(w.ctx, { home: w.home, settings: pluginMirrorSettings({}) }).rows.length, 0);
  const on = runMirror(w.ctx, { home: w.home, settings: pluginMirrorSettings({ pluginMirror: { catalog: true } }) });
  assert.equal(on.mirrored, 1);
});

test('a locked copy is left whole (no temp, no half copy), recorded, and retried after the wait', () => {
  const w = world(both());
  let locks = 1;
  const rename = (a, b) => { if (locks-- > 0) { const e = new Error('resource busy'); e.code = 'EBUSY'; throw e; } return renameSyncReal(a, b); };
  const before = treeOf(w.rpmDir(ACCT_A, 'plugin_AAA'));
  const lockedUntil = new Map();
  const r1 = runMirror(w.ctx, { home: w.home, settings: pluginMirrorSettings({}), only: { plugin: 'session-sync' }, deps: { rename }, lockedUntil });
  assert.equal(r1.locked, 1);
  assert.equal(r1.rows[0].action, 'locked');
  assert.deepEqual(treeOf(w.rpmDir(ACCT_A, 'plugin_AAA')), before);
  assert.deepEqual(readdirSync(join(w.userData, 'rpm', ACCT_A, ORG_A)).sort(), ['manifest.json', 'plugin_AAA', 'plugin_BBB', 'plugin_CCC']);
  assert.ok(JSON.parse(readFileSync(join(w.ctx.acc, 'plugin-mirror.log'), 'utf8').trim()).event === 'locked');
  // inside the wait the copy is not tried; after it, it is
  const r2 = runMirror(w.ctx, { home: w.home, settings: pluginMirrorSettings({}), only: { plugin: 'session-sync' }, deps: { rename }, lockedUntil });
  assert.equal(r2.rows[0].action, 'waiting');
  lockedUntil.set(`${ACCT_A}/session-sync`, 0);
  const r3 = runMirror(w.ctx, { home: w.home, settings: pluginMirrorSettings({}), only: { plugin: 'session-sync' }, deps: { rename }, lockedUntil });
  assert.equal(r3.mirrored, 1);
  assert.ok(existsSync(join(w.rpmDir(ACCT_A, 'plugin_AAA'), 'lib', 'new.mjs')));
});

test('0.11.0: two overlapping mirror runs never build or swap the same copy at once: the second skips with busy, the first completes whole', () => {
  const w = world(both());
  const only = { plugin: 'session-sync' };
  const settings = pluginMirrorSettings({});
  let inner = null; let sawLock = null; let calls = 0;
  const rename = (a, b) => {
    if (calls++ === 0) {   // the first run is between "built the temp copy" and "moved it into place": a second run starts now
      sawLock = existsSync(mirrorLockFile(w.ctx));
      inner = runMirror(w.ctx, { home: w.home, settings, only, deps: {} });
    }
    return renameSyncReal(a, b);
  };
  const first = runMirror(w.ctx, { home: w.home, settings, only, deps: { rename } });
  assert.equal(sawLock, true, 'the lock file exists while the first run swaps');
  assert.equal(inner.rows[0].action, 'busy');
  assert.deepEqual([inner.busy, inner.failed, inner.mirrored, inner.locked], [1, 0, 0, 0]);
  assert.match(inner.rows[0].error, /another mirror run holds the lock/);
  assert.equal(first.rows[0].action, 'mirrored');
  assert.deepEqual([first.mirrored, first.failed, first.busy], [1, 0, 0]);
  assert.ok(existsSync(join(w.rpmDir(ACCT_A, 'plugin_AAA'), 'lib', 'new.mjs')));
  assert.ok(first.rows[0].backup && existsSync(join(first.rows[0].backup, 'lib', 'old.mjs')), 'the real old copy is the backup');
  assert.equal(existsSync(mirrorLockFile(w.ctx)), false, 'released when the run ends');
  assert.deepEqual(readdirSync(join(w.userData, 'rpm', ACCT_A, ORG_A)).sort(), ['manifest.json', 'plugin_AAA', 'plugin_BBB', 'plugin_CCC'], 'no temp or aside folder left');
  assert.ok(!existsSync(join(w.ctx.acc, 'plugin-mirror.log')) || !readFileSync(join(w.ctx.acc, 'plugin-mirror.log'), 'utf8').includes('"busy"'), 'a busy skip writes no log line');
  assert.ok(formatMirror(inner)[0].includes('busy'));
});

test('0.11.0: the mirror lock is taken over when its owner is gone or it is past the bound, released after a failed swap, and a live fresh one blocks', () => {
  const w = world(both());
  const only = { plugin: 'session-sync' };
  const settings = pluginMirrorSettings({});
  const lock = (pid, at) => writeFileSync(mirrorLockFile(w.ctx), JSON.stringify({ pid, at }));
  // live owner, fresh: busy, the copy is untouched, the lock stays the other run's
  const before = treeOf(w.rpmDir(ACCT_A, 'plugin_AAA'));
  lock(process.pid, w.ctx.now());
  const blocked = runMirror(w.ctx, { home: w.home, settings, only });
  assert.equal(blocked.rows[0].action, 'busy');
  assert.deepEqual(treeOf(w.rpmDir(ACCT_A, 'plugin_AAA')), before);
  assert.equal(JSON.parse(readFileSync(mirrorLockFile(w.ctx), 'utf8')).pid, process.pid, 'a busy caller never removes the holder\'s lock');
  // the owner died: taken over
  const dead = takeMirrorLock(w.ctx, { pidAlive: () => false });
  assert.equal(dead.ok, true);
  dead.release();
  assert.equal(existsSync(mirrorLockFile(w.ctx)), false);
  // alive but older than the bound: taken over
  lock(process.pid, w.ctx.now() - MIRROR_LOCK_STALE_MS - 1000);
  const old = takeMirrorLock(w.ctx);
  assert.equal(old.ok, true);
  old.release();
  // an unreadable lock file is no reason to mirror (or to wait for ever): fresh -> busy
  writeFileSync(mirrorLockFile(w.ctx), '{"pid":');
  assert.equal(takeMirrorLock(w.ctx).ok, false);
  rmSync(mirrorLockFile(w.ctx), { force: true });
  // released in finally: a swap that fails leaves no lock behind
  const rename = () => { throw new Error('disk on fire'); };
  const failed = runMirror(w.ctx, { home: w.home, settings, only, deps: { rename } });
  assert.equal(failed.failed, 1);
  assert.equal(existsSync(mirrorLockFile(w.ctx)), false);
});

test('0.11.0: a copy that changed since it was read (another run mirrored it first) is busy, not mirrored again over its own backup', () => {
  const w = world(both());
  const dir = w.rpmDir(ACCT_A, 'plugin_AAA');
  const src = join(w.home, '.claude', 'plugins', 'cache', 'goodstuff', 'session-sync', '0.5.25');
  const copy = { name: 'session-sync', path: dir, acct: ACCT_A, org: ORG_A, version: '0.5.24' };
  assert.equal(mirrorRpmCopy(w.ctx, copy, src, '0.5.25').action, 'mirrored');
  const backup = join(w.ctx.acc, 'plugin-backups', ACCT_A, 'session-sync');
  assert.ok(existsSync(join(backup, 'lib', 'old.mjs')));
  const again = mirrorRpmCopy(w.ctx, copy, src, '0.5.25');   // the same stale reading: the copy is 0.5.25 now
  assert.equal(again.action, 'busy');
  assert.match(again.error, /changed to 0\.5\.25/);
  assert.ok(existsSync(join(backup, 'lib', 'old.mjs')), 'the real old copy is still the backup');
  assert.equal(existsSync(mirrorLockFile(w.ctx)), false);
});

test('a swap that fails after the old copy moved aside puts the old copy back', () => {
  const w = world(both());
  let n = 0;
  const rename = (a, b) => { n++; if (n === 2) { const e = new Error('denied'); e.code = 'EPERM'; throw e; } return renameSyncReal(a, b); };   // 1: old aside, 2: new into place
  const before = treeOf(w.rpmDir(ACCT_A, 'plugin_AAA'));
  const r = runMirror(w.ctx, { home: w.home, settings: pluginMirrorSettings({}), only: { plugin: 'session-sync' }, deps: { rename } });
  assert.equal(r.rows[0].action, 'locked');
  assert.deepEqual(treeOf(w.rpmDir(ACCT_A, 'plugin_AAA')), before);
  assert.deepEqual(readdirSync(join(w.userData, 'rpm', ACCT_A, ORG_A)).sort(), ['manifest.json', 'plugin_AAA', 'plugin_BBB', 'plugin_CCC']);
});

test('a failed (not locked) copy waits like a locked one; a failed rollback names the old copy and the next run does not delete it', () => {
  const w = world(both());
  const real = renameSyncReal;
  let n = 0;
  // 1: old aside ok, 2: new into place fails, 3: putting the old copy back fails too
  const rename = (a, b) => { n++; if (n === 2 || n === 3) { const e = new Error('denied'); e.code = 'EPERM'; throw e; } return real(a, b); };
  const lockedUntil = new Map();
  const r1 = runMirror(w.ctx, { home: w.home, settings: pluginMirrorSettings({}), only: { plugin: 'session-sync' }, deps: { rename }, lockedUntil });
  assert.equal(r1.rows[0].action, 'failed');
  assert.equal(r1.failed, 1);
  assert.match(r1.rows[0].error, /old copy is at .*\.session-sync-old-/);
  assert.ok(lockedUntil.get(`${ACCT_A}/session-sync`) > w.ctx.now(), 'a failed copy waits before the next try');
  // the folder is gone and the old copy sits beside it; a later run does not delete it
  const aside = join(dirname(w.rpmDir(ACCT_A, 'plugin_AAA')), '.session-sync-old-plugin_AAA');
  assert.ok(existsSync(aside), 'the old copy is kept beside the missing folder');
  assert.equal(existsSync(w.rpmDir(ACCT_A, 'plugin_AAA')), false);
  runMirror(w.ctx, { home: w.home, settings: pluginMirrorSettings({}), only: { plugin: 'session-sync' } });
  assert.ok(existsSync(aside), 'the only old copy is not deleted');
});

test('the waiter watch does not log a copy it leaves for the CLI (skipped-self) every minute', () => {
  const w = world(both());
  const lines = [];
  let t = 1_000_000;
  const watch = createMirrorWatch(w.ctx, { home: w.home, settings: () => pluginMirrorSettings({}), clock: () => t, log: (l) => lines.push(l), deps: { selfRoot: w.rpmDir(ACCT_A, 'plugin_AAA') } });
  watch.tick();
  assert.equal(lines.some((l) => /skipped-self/.test(l)), false);
});

test('restore puts the replaced copy back, holds it, and a newer CLI install lifts the hold', () => {
  const w = world(both());
  const s = pluginMirrorSettings({});
  runMirror(w.ctx, { home: w.home, settings: s, only: { plugin: 'session-sync' } });
  assert.ok(existsSync(join(w.rpmDir(ACCT_A, 'plugin_AAA'), 'lib', 'new.mjs')));
  put(join(w.rpmDir(ACCT_A, 'plugin_AAA'), '.in_use', '1'), '');
  const r = restorePlugin(w.ctx, 'session-sync', { home: w.home });
  assert.equal(r.restored, 1);
  assert.deepEqual(treeOf(w.rpmDir(ACCT_A, 'plugin_AAA')), ['.claude-plugin/plugin.json', '.in_use/1', 'lib/old.mjs']);
  const plan = planPlugins(w.ctx, { home: w.home, settings: s });
  assert.equal(state(plan, 'session-sync', ACCT_A), 'held');
  assert.equal(runMirror(w.ctx, { home: w.home, settings: s }).rows.filter((x) => x.plugin === 'session-sync').length, 0);
  // the mirrored copy is now the backup: a second restore undoes the first
  assert.ok(existsSync(join(w.ctx.acc, 'plugin-backups', ACCT_A, 'session-sync', 'lib', 'new.mjs')));
  // a newer CLI install lifts the hold
  const cache = join(w.home, '.claude', 'plugins', 'cache', 'goodstuff', 'session-sync', '0.5.26');
  mkPlugin(cache, 'session-sync', '0.5.26', { 'lib/newer.mjs': 'x' });
  const inst = JSON.parse(readFileSync(join(w.home, '.claude', 'plugins', 'installed_plugins.json'), 'utf8'));
  inst.plugins['session-sync@goodstuff'][0].installPath = cache;
  writeFileSync(join(w.home, '.claude', 'plugins', 'installed_plugins.json'), JSON.stringify(inst));
  assert.equal(state(planPlugins(w.ctx, { home: w.home, settings: s }), 'session-sync', ACCT_A), 'behind');
  assert.equal(runMirror(w.ctx, { home: w.home, settings: s, only: { plugin: 'session-sync' } }).mirrored, 1);
  assert.equal(restorePlugin(w.ctx, 'nothing-here', { home: w.home }).rows.length, 0);
});

test('the waiter watch: re-mirrors a copy an hourly re-sync brought back older, at most once a minute, and leaves the copy it runs from', () => {
  const w = world(both());
  const lines = [];
  let t = 1_000_000;
  const watch = createMirrorWatch(w.ctx, { home: w.home, clock: () => t, settings: () => pluginMirrorSettings({}), log: (l) => lines.push(l), deps: { selfRoot: w.rpmDir(ACCT_A, 'plugin_AAA') } });
  const r1 = watch.tick();
  assert.deepEqual(r1.rows.map((r) => `${r.plugin}:${r.action}`).sort(), ['example-bus:mirrored', 'session-sync:skipped-self']);
  assert.ok(lines.some((l) => /example-bus in f237a702: mirrored/.test(l)));
  // the re-sync puts the old example-bus back; inside the minute nothing happens
  mkPlugin(w.rpmDir(ACCT_B, 'plugin_DDD'), 'example-bus', '2.2.7', { 'lib/resynced.mjs': 'x' });
  rmSync(join(w.rpmDir(ACCT_B, 'plugin_DDD'), 'lib', 'new.mjs'), { force: true });
  t += 20_000;
  assert.equal(watch.tick(), null);
  t += 61_000;
  const r2 = watch.tick();
  assert.equal(r2.rows.find((r) => r.plugin === 'example-bus').action, 'mirrored');
  assert.equal(JSON.parse(readFileSync(join(w.rpmDir(ACCT_B, 'plugin_DDD'), '.claude-plugin', 'plugin.json'), 'utf8')).version, '2.3.0');
});

test('the waiter watch: a changed installed_plugins.json is looked at at once; a switch turned off does nothing', () => {
  const w = world(both());
  let t = 5_000_000;
  const watch = createMirrorWatch(w.ctx, { home: w.home, clock: () => t, settings: () => pluginMirrorSettings({}) });
  watch.tick();
  t += 1000;
  assert.equal(watch.tick(), null);
  const f = join(w.home, '.claude', 'plugins', 'installed_plugins.json');
  const later = new Date(Date.now() + 5000);
  utimesSync(f, later, later);
  assert.notEqual(watch.tick(), null);
  const off = createMirrorWatch(w.ctx, { home: w.home, clock: () => t, settings: () => pluginMirrorSettings({ pluginMirror: { enabled: false } }) });
  assert.equal(off.tick(), null);
});

test('gaps: no copy and a CLI install exists, a CLI marketplace offers it (command printed), else claude.ai for the account email', () => {
  const w = world(both());
  const plan = planPlugins(w.ctx, { home: w.home, settings: pluginMirrorSettings({}), emails: { f237a702: 'b@example.test', '9697bf57': 'a@example.test' } });
  const g = (plugin, missingIn) => plan.gaps.find((x) => x.plugin === plugin && x.missingIn === missingIn);
  assert.equal(g('session-sync', ACCT_B).closes, 'cli-install');
  assert.equal(g('agent-companion', ACCT_B).closes, 'cli-install');
  assert.equal(g('workspace-bridge', ACCT_B).closes, 'cli-marketplace');
  assert.equal(g('workspace-bridge', ACCT_B).command, 'claude plugin install workspace-bridge@goodstuff');
  assert.equal(g('example-bus', ACCT_A).closes, 'cli-install');
  const cw = g('cowork-plugin-management', ACCT_A);
  assert.equal(cw.closes, 'claude-ai');
  assert.equal(cw.needsApproval, true);
  assert.match(cw.text, /add it on claude\.ai for a@example\.test/);
  assert.equal(JSON.stringify(plan).includes('—'), false);
  assert.ok(formatPlugins(plan).some((l) => /claude plugin install workspace-bridge@goodstuff/.test(l)));
  // computeGaps alone: a marketplace that is the source's own wins over another offering the name
  const accts = [{ acct: 'a', org: 'o', plugins: [{ name: 'x', marketplace: 'm2', kind: 'account_marketplace' }] }, { acct: 'b', org: 'o', plugins: [] }];
  const gaps = computeGaps(accts, new Map(), new Map([['m1', new Set(['x'])], ['m2', new Set(['x'])]]), {});
  assert.equal(gaps[0].command, 'claude plugin install x@m2');
});

test('gaps: a required userConfig option is named, an http-only plugin the account holds as a connector needs no install, nothing secret is printed', () => {
  const root = tmp('adv');
  const cfgDir = join(root, 'cfg'); const connDir = join(root, 'conn'); const mixedDir = join(root, 'mixed'); const optDir = join(root, 'opt');
  put(join(cfgDir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'cfg', version: '1.0.0', userConfig: { api_token: { type: 'string', required: true }, region: { type: 'string', required: false }, alpha: { required: true } } }));
  put(join(connDir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'conn', version: '1.0.0', userConfig: { key: { required: true } } }));
  put(join(connDir, '.mcp.json'), JSON.stringify({ mcpServers: { svc: { type: 'http', url: 'https://mcp.example.test/v1/mcp?token=SECRETVALUE123' } } }));
  put(join(mixedDir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'mixed', version: '1.0.0' }));
  put(join(mixedDir, '.mcp.json'), JSON.stringify({ svc: { type: 'http', url: 'https://mcp.example.test/mcp' }, local: { command: 'node', args: ['x.js'] } }));
  put(join(optDir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'opt', version: '1.0.0', userConfig: { region: { required: false } } }));
  const mk = (name, dir) => ({ name, marketplace: 'm1', kind: 'account_marketplace', dir });
  const accts = [
    { acct: ACCT_A, org: ORG_A, plugins: [mk('cfg', cfgDir), mk('conn', connDir), mk('mixed', mixedDir), mk('opt', optDir)] },
    { acct: ACCT_B, org: ORG_B, plugins: [] },
  ];
  const conns = { [ACCT_B]: [{ name: 'Example Tools', url: 'https://mcp.example.test/mcp' }, { name: 'Other', url: 'https://<redacted>' }] };
  const gaps = computeGaps(accts, new Map(), new Map([['m1', new Set(['cfg', 'conn', 'mixed', 'opt'])]]), {}, conns);
  const g = (p) => gaps.find((x) => x.plugin === p);
  assert.equal(g('cfg').text, 'run: claude plugin install cfg@m1; needs config: alpha, api_token');
  assert.deepEqual(g('cfg').needsConfig, ['alpha', 'api_token']);
  assert.equal(g('conn').closes, 'connector');
  assert.equal(g('conn').text, 'the account already has this as connector Example Tools: no install needed');
  assert.deepEqual(g('conn').connectors, [{ name: 'Example Tools', host: 'mcp.example.test' }]);
  assert.equal(g('mixed').text, 'run: claude plugin install mixed@m1');   // a stdio server means an install is still needed
  assert.equal(g('opt').text, 'run: claude plugin install opt@m1');       // an optional option adds nothing
  assert.equal(JSON.stringify(gaps).includes('SECRETVALUE'), false);
  // the account that does not hold the connector keeps the install advice; no captured sets at all changes nothing
  assert.equal(computeGaps(accts, new Map(), new Map([['m1', new Set(['conn'])]]), {}, { [ACCT_A]: conns[ACCT_B] }).find((x) => x.plugin === 'conn').closes, 'cli-marketplace');
  assert.equal(computeGaps(accts, new Map(), new Map([['m1', new Set(['conn'])]]), {}).find((x) => x.plugin === 'conn').closes, 'cli-marketplace');
  // the config note also rides on a gap closed by the CLI install, and an inline plugin.json mcpServers object counts
  const cli = new Map([['cfg', [{ marketplace: 'm1', scope: 'user', version: '1.0.0', path: cfgDir }]]]);
  assert.match(computeGaps(accts, cli, new Map(), {}).find((x) => x.plugin === 'cfg').text, /loads the CLI install \(1\.0\.0\); needs config: alpha, api_token$/);
  const inl = join(root, 'inl');
  put(join(inl, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'inl', version: '1.0.0', mcpServers: { s: { type: 'http', url: 'https://mcp.example.test/x' } } }));
  const g2 = computeGaps([{ acct: ACCT_A, org: ORG_A, plugins: [mk('inl', inl)] }, accts[1]], new Map(), new Map(), {}, conns);
  assert.equal(g2[0].closes, 'connector');
  assert.ok(formatPlugins({ accounts: [{ acct: ACCT_B, org: ORG_B, plugins: [] }], gaps, settings: pluginMirrorSettings({}) }).some((l) => /connector Example Tools: no install needed/.test(l)));
  // a plugin with its own skills is more than its connector: the install is still advised; a redacted connector url never matches a host
  const sk = join(root, 'sk');
  put(join(sk, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'sk', version: '1.0.0' }));
  put(join(sk, '.mcp.json'), JSON.stringify({ mcpServers: { svc: { type: 'http', url: 'https://mcp.example.test/mcp' } } }));
  put(join(sk, 'skills', 'one', 'SKILL.md'), 'x');
  const g3 = computeGaps([{ acct: ACCT_A, org: ORG_A, plugins: [mk('sk', sk)] }, accts[1]], new Map(), new Map([['m1', new Set(['sk'])]]), {}, conns);
  assert.equal(g3[0].closes, 'cli-marketplace');
  const g4 = computeGaps([{ acct: ACCT_A, org: ORG_A, plugins: [mk('conn', connDir)] }, accts[1]], new Map(), new Map([['m1', new Set(['conn'])]]), {}, { [ACCT_B]: [{ name: 'Redacted', url: 'https://mcp.example.test/<redacted>' }] });
  assert.equal(g4[0].closes, 'cli-marketplace');
  assert.equal(JSON.stringify(gaps).includes('—'), false);
});

test('readers: a manifest entry with an unsafe id or name is ignored; a missing folder is reported, not created', () => {
  const w = world({ rpm: { [ACCT_A]: [{ id: 'plugin_OK', name: 'fine', mp: 'm', version: '1.0.0' }, { id: 'plugin_GONE', name: 'gone', mp: 'm', version: null }] }, cli: [{ name: 'gone', mp: 'm', version: '2.0.0' }] });
  const m = JSON.parse(readFileSync(w.manifestFile(ACCT_A), 'utf8'));
  m.plugins.push({ id: '../escape', name: 'evil', marketplaceName: 'm', marketplaceKind: 'account_marketplace' }, { id: 'plugin_X', name: '..\\evil', marketplaceName: 'm', marketplaceKind: 'account_marketplace' });
  writeFileSync(w.manifestFile(ACCT_A), JSON.stringify(m));
  const rows = readRpm(w.ctx).filter((r) => r.name);
  assert.deepEqual(rows.map((r) => r.name), ['fine', 'gone']);
  assert.equal(rows[1].exists, false);
  const res = runMirror(w.ctx, { home: w.home, settings: pluginMirrorSettings({}) });
  assert.equal(res.rows.length, 0);
  assert.equal(existsSync(w.rpmDir(ACCT_A, 'plugin_GONE')), false);
  assert.equal(readCliInstalls(w.home).get('gone')[0].version, '2.0.0');
  assert.deepEqual([...readCliMarketplaces(w.home).keys()], []);
});

test('the command: list --json, mirror --dry-run, mirror, restore, usage', async () => {
  const w = world(both());
  const deps = { home: w.home, settings: pluginMirrorSettings({}), emails: {}, after: { waiter: { waiterStatus: () => ({ alive: false }) } } };
  const list = await pluginsCommand(w.ctx, [], deps);
  assert.equal(list.code, 0);
  assert.equal(list.json.accounts.length, 2);
  assert.ok(list.json.gaps.length > 0);
  const dry = await pluginsCommand(w.ctx, ['mirror', '--dry-run'], deps);
  assert.equal(dry.json.dryRun, true);
  assert.equal(dry.json.rows.length, 2);
  const real = await pluginsCommand(w.ctx, ['mirror'], deps);
  assert.equal(real.code, 0);
  assert.equal(real.json.mirrored, 2);
  assert.equal(real.json.waiter.action, 'no-waiter');
  const back = await pluginsCommand(w.ctx, ['restore', 'example-bus', '--account', 'f237'], deps);
  assert.equal(back.json.restored, 1);
  assert.equal((await pluginsCommand(w.ctx, ['restore'], deps)).code, 3);
  assert.equal((await pluginsCommand(w.ctx, ['bogus'], deps)).code, 3);
  for (const out of [list, dry, real, back]) assert.equal(out.lines.join('\n').includes('—'), false);
});

test('session-sync mirroring its own app copy: an older waiter is replaced and restarted from the CLI copy, only when one runs', async () => {
  const calls = [];
  const waiter = { waiterStatus: () => ({ alive: true }), replaceOldWaiter: () => ({ replaced: true }), ensureWaiter: (ctx, reason, spawn) => { calls.push(['ensure', reason, spawn('watch')]); return { action: 'spawned' }; } };
  const launch = (args, o) => { calls.push(['launch', args.join(' '), o.cli]); return { ok: true, pid: 5 }; };
  const r = await afterSelfMirror({}, '/cli/lib/cli.mjs', { waiter, launch });
  assert.equal(r.action, 'restarted');
  assert.deepEqual(calls[0], ['launch', 'accounts wait --reason watch', '/cli/lib/cli.mjs']);
  const kept = await afterSelfMirror({}, 'x', { waiter: { ...waiter, replaceOldWaiter: () => ({ replaced: false, reason: 'current' }) }, launch });
  assert.deepEqual(kept, { action: 'kept', reason: 'current' });
  assert.equal((await afterSelfMirror({}, 'x', { waiter: { ...waiter, waiterStatus: () => ({ alive: false }) } })).action, 'no-waiter');
});

test('settings: defaults on, catalog off; bad values fall back', () => {
  assert.deepEqual(pluginMirrorSettings({}), { enabled: true, catalog: false });
  assert.deepEqual(pluginMirrorSettings({ pluginMirror: { enabled: false, catalog: true } }), { enabled: false, catalog: true });
  assert.deepEqual(pluginMirrorSettings({ pluginMirror: 'x' }), { enabled: true, catalog: false });
  assert.deepEqual(pluginMirrorSettings({ pluginMirror: { catalog: 'yes' } }), { enabled: true, catalog: false });
});

import { renameSync as renameSyncReal } from 'node:fs';

test('config: pluginMirror merges key by key and describeConfig shows it', () => {
  const before = readFileSyncSafe(CONFIG_PATH);
  try {
    saveConfig({ pluginMirror: { catalog: true } });
    saveConfig({ pluginMirror: { enabled: false } });
    assert.deepEqual(loadConfig().pluginMirror, { enabled: false, catalog: true });
    assert.deepEqual(describeConfig().pluginMirror, { enabled: false, catalog: true });
  } finally {
    if (before === null) rmSync(CONFIG_PATH, { force: true }); else writeFileSync(CONFIG_PATH, before);
  }
});

test('after-switch report: a plugins step lists the gaps and the lagging copies, and formatReport prints them', async () => {
  const w = world(both());
  const sw = Date.parse('2026-12-06T11:00:00Z');
  put(join(w.ctx.acc, 'switch-history.json'), JSON.stringify([{ at: new Date(sw - 3600000).toISOString(), acct: ACCT_B }, { at: new Date(sw).toISOString(), acct: ACCT_A }]));
  const rep = await buildReport(w.ctx, { queueDir: tmp('queue') });
  assert.ok(rep.steps.plugins.gaps.length > 0);
  assert.ok(rep.steps.plugins.behind.includes(`session-sync in ${ACCT_A}`));
  assert.ok(rep.steps.plugins.gaps.every((g) => g.plugin && g.missingIn && g.text));
  const text = formatReport(rep).join('\n');
  assert.match(text, /plugins across accounts: .*is in .* but not in /);
  assert.match(text, /app copies behind the CLI install: session-sync in /);
  assert.equal(text.includes('\u2014'), false);
});

test('CLI: accounts plugins --json, mirror --dry-run, and config pluginMirror.enabled through the real entry point (temp home, fixture app data)', () => {
  const w = world(both());
  const home = w.home;
  // the fixture app data lives where the CLI under this temp home looks for it (lib/paths.mjs desktopDataRoots, per platform)
  const appData = process.platform === 'win32' ? join(home, 'AppData', 'Roaming', 'Claude')
    : process.platform === 'darwin' ? join(home, 'Library', 'Application Support', 'Claude')
      : join(home, '.config', 'Claude');
  put(join(appData, 'claude-code-sessions', 'x', 'y', 'local_s.json'), '{}');
  for (const acct of [ACCT_A, ACCT_B]) {
    const from = join(w.userData, 'rpm', acct);
    if (existsSync(from)) cpSync(from, join(appData, 'rpm', acct), { recursive: true });
  }
  const env = { ...process.env, USERPROFILE: home, HOME: home, APPDATA: join(home, 'AppData', 'Roaming'), XDG_CONFIG_HOME: join(home, '.config') };
  const cli = fileURLToPath(new URL('../lib/cli.mjs', import.meta.url));
  const run = (...a) => spawnSync(process.execPath, [cli, ...a], { encoding: 'utf8', timeout: 60000, windowsHide: true, env });
  let r = run('accounts', 'plugins', '--json');
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const j = JSON.parse(r.stdout);
  assert.equal(j.command, 'plugins'); assert.equal(j.enabled, true); assert.equal(j.accounts.length, 2);
  r = run('accounts', 'plugins', 'mirror', '--dry-run', '--json');
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(JSON.parse(r.stdout).dryRun, true);
  assert.equal(readFileSync(join(appData, 'rpm', ACCT_A, ORG_A, 'plugin_AAA', '.claude-plugin', 'plugin.json'), 'utf8').includes('0.5.24'), true, 'a dry run changes nothing');
  r = run('config', 'pluginMirror.enabled', 'false');
  assert.equal(r.status, 0, r.stderr + r.stdout);
  r = run('accounts', 'plugins', 'mirror', '--json');
  assert.equal(JSON.parse(r.stdout).enabled, false);
  assert.equal(readFileSync(join(appData, 'rpm', ACCT_A, ORG_A, 'plugin_AAA', '.claude-plugin', 'plugin.json'), 'utf8').includes('0.5.24'), true, 'off: nothing mirrored');
  r = run('config', 'pluginMirror.enabled');
  assert.equal(r.status, 2, 'a value is required');
});

test('0.11.0 fix C: two takers of one stale lock never both hold it (the takeover is a rename, only one can win)', () => {
  const w = world(both());
  const lock = (pid, at) => writeFileSync(mirrorLockFile(w.ctx), JSON.stringify({ pid, at }));
  lock(99999999, w.ctx.now());
  // B judged the lock stale; before B acts, A takes it over completely and now holds a live lock
  let a = null;
  const b = takeMirrorLock(w.ctx, {
    pidAlive: (pid) => pid === process.pid,
    afterJudge: () => { a = takeMirrorLock(w.ctx, { pidAlive: (pid) => pid === process.pid }); },
  });
  assert.equal(a.ok, true, 'A took the dead lock');
  assert.equal(b.ok, false, 'B, which renamed A\'s live lock, reports busy');
  assert.equal(JSON.parse(readFileSync(mirrorLockFile(w.ctx), 'utf8')).pid, process.pid, 'A\'s lock is back in place');
  assert.deepEqual(readdirSync(w.ctx.acc).filter((n) => n.includes('.stale-')), [], 'no leftover stale file');
  a.release();
  assert.equal(existsSync(mirrorLockFile(w.ctx)), false);
});

test('0.11.0 fix C: an empty lock file is busy while fresh and stale after the short bound', () => {
  const w = world(both());
  writeFileSync(mirrorLockFile(w.ctx), '');
  assert.equal(takeMirrorLock(w.ctx).ok, false, 'fresh empty file: being written right now');
  const old = new Date(Date.now() - 5 * 60 * 1000);
  utimesSync(mirrorLockFile(w.ctx), old, old);
  const t = takeMirrorLock(w.ctx);
  assert.equal(t.ok, true, 'an empty file past the short bound is a dead run\'s');
  t.release();
  assert.equal(existsSync(mirrorLockFile(w.ctx)), false);
});

test('0.11.0 fix C: accounts plugins mirror with every row busy is not ok:true; busy:true and code 1', async () => {
  const w = world(both());
  writeFileSync(mirrorLockFile(w.ctx), JSON.stringify({ pid: process.pid, at: w.ctx.now() }));
  const r = await pluginsCommand(w.ctx, ['mirror'], { home: w.home, settings: pluginMirrorSettings({}), emails: {} });
  assert.ok(r.json.rows.length > 0 && r.json.rows.every((x) => x.action === 'busy'));
  assert.equal(r.json.busy, true);
  assert.equal(r.json.ok, false);
  assert.equal(r.code, 1);
});
