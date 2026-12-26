/**
 * Secret files and their copies are never uploaded or downloaded, in ~/.claude AND in the desktop session stores.
 * Every file here is a throwaway fixture with fake content in a temp folder; no real secret file is ever touched.
 * `rclone lsf` (a listing, local folder only) checks that rclone and the scan agree on each name.
 */
import './sandbox-env.mjs';   // must stay the first import (guard: sandbox.test.mjs)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SECRET_EXCLUDES, cleanExcludes, globToRegExp } from '../lib/excludes.mjs';
import { scanTree, planIncremental } from '../lib/manifest.mjs';
import { buildMap, push, pull, SCAN_EXCLUDES } from '../lib/sync.mjs';
import { desktopDataRoots, resolveAll, SESSION_DIRS } from '../lib/paths.mjs';
import { findRclone, runRclone } from '../lib/rclone.mjs';

const rclone = findRclone();

const SECRETS = [
  '.credentials.json', '.credentials.json.bak',
  '.claude.json', 'backups/.claude.json.backup.1700000000000',
  'a1/b2/local_x/.claude/.claude.json', 'a1/b2/local_x/.claude/backups/.claude.json.backup.17',
  'mcp.json', 'deep/down/mcp.json.old',
  'retired-wake-1/credentials/.deckhand-bus-token',
  'retired-wake-1/credentials/.deckhand-bus-token.laptop-restore-quarantine',
  'retired-wake-1/credentials/.deckhand-machine-oauth.json.laptop-restore-quarantine',
  'retired-wake-1/credentials/.deckhand-machine-oauth.json.spent-2026-09-03T00-00-00',
  '.deckhand-machine-oauth.json',
  'agent-companion/secrets/some-key.dpapi', 'agent-companion/secrets/sub/other.dpapi',
  'agent-companion/leak-fingerprint.key', 'agent-companion/leak-fingerprint.key.bak',
  'a1/b2/local_x/.claude/agent-companion/secrets/k.dpapi',
  // every pattern also as a suffixed copy, in a backups/ folder and in a session store's .claude/ folder
  'backups/.credentials.json.old', 'a1/b2/local_x/.claude/.credentials.json.bak',
  'backups/mcp.json.bak', 'a1/b2/local_x/.claude/mcp.json',
  'backups/.deckhand-bus-token.old', 'a1/b2/local_x/.claude/.deckhand-bus-token',
  'backups/.deckhand-machine-oauth.json', 'a1/b2/local_x/.claude/.deckhand-machine-oauth.json.bak',
  'backups/agent-companion/secrets/k.dpapi.bak',
  'leak-fingerprint.key.txt', 'backups/leak-fingerprint.key.1', 'a1/b2/local_x/.claude/agent-companion/leak-fingerprint.key',
  'sessions/1234.ab12.key', 'sessions/1234.ab12.key.bak',
  'a1/b2/local_x/.claude/sessions/77.cd.key', 'backups/.claude/sessions/77.cd.key.old',
  'projects/p/sessions/notes.key', 'backups/sessions/1.abc.key', 'agent-companion/state/sdk/x/sessions/1.abc.key',
  'projects/p/connector-downloads/a.pdf', 'projects/p/connector-downloads/mail/2/deep.docx.bak',
  'backups/connector-downloads/a.pdf', 'a1/b2/local_x/.claude/projects/p/connector-downloads/x/y.bin',
];

const KEPT = [
  'CLAUDE.md', 'settings.json', 'projects/p/0f0f.jsonl', 'projects/p/memory/MEMORY.md', 'tasks/t/1.json',
  'a1/b2/local_x.json', '.mcp.json', 'claude.json', 'credentials.json', 'my-mcp.json', 'notes/about.claude.json.md',
  'retired-wake-1/credentials/readme.md', 'skills/x/credentials/SKILL.md', 'agent-companion/secrets.md',
  'agent-companion/other/keep.md', 'agent-companion/leak-fingerprint.md',
  'sessions/1234.json', 'a1/b2/local_x/.claude/sessions/77.json', 'a1/b2/local_x/local_y.json',
  'tasks/scheduled_tasks.json', 'keys/my.key', 'sessions/sub/x.key',
  'projects/p/connector-downloads.md', 'projects/p/connector-downloads-notes/keep.md',
  'projects/p/mcp.json-notes/keep.md',   // a folder whose name starts like a secret file is not a secret file
];

const EXTRA = ['private-key.pem*', '/only-root.txt', 'vault/', '*.{p12,pfx}'];
const EXTRA_OUT = ['private-key.pem', 'x/private-key.pem.bak', 'only-root.txt', 'vault/a', 'x/vault/b/c', 'x/cert.p12', 'cert.pfx'];
const EXTRA_IN = ['x/only-root.txt', 'vault.md', 'cert.p12.md'];

function tree(files) {
  const root = mkdtempSync(join(tmpdir(), 'ss-secret-'));
  for (const rel of files) {
    const full = join(root, ...rel.split('/'));
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, 'fixture');
  }
  return root;
}
const rm = (p) => rmSync(p, { recursive: true, force: true });
const excludesOf = (args) => args.flatMap((a, i) => (a === '--exclude' ? [args[i + 1]] : []));
const matches = (patterns, rel) => patterns.map(globToRegExp).some((re) => re.test(rel));

test('every secret name and its copies match at any depth; ordinary files do not', () => {
  for (const rel of SECRETS) assert.ok(matches(SECRET_EXCLUDES, rel), `${rel} must be excluded`);
  for (const rel of KEPT) assert.ok(!matches(SECRET_EXCLUDES, rel), `${rel} must stay`);
});

test('the scan drops every secret fixture and keeps the rest; the home rclone list carries the same patterns', () => {
  const root = tree([...SECRETS, ...KEPT]);
  try {
    assert.deepEqual(Object.keys(scanTree(root, SCAN_EXCLUDES)).sort(), [...KEPT].sort());
    const ex = resolveAll().excludes;
    for (const p of SECRET_EXCLUDES) assert.ok(ex.includes(p), `rclone list has ${p}`);
  } finally { rm(root); }
});

test('rclone filters and the scan agree on every case, extra patterns included', { skip: rclone ? false : 'rclone is not installed' }, () => {
  const all = [...SECRETS, ...KEPT, ...EXTRA_OUT, ...EXTRA_IN];
  const patterns = [...SECRET_EXCLUDES, ...cleanExcludes(EXTRA)];
  const root = tree(all);
  try {
    const args = ['lsf', '-R', '--files-only', root, ...patterns.flatMap((p) => ['--exclude', p])];
    const listed = execFileSync(rclone, args, { encoding: 'utf8', windowsHide: true }).split(/\r?\n/).filter(Boolean).sort();
    const scanned = Object.keys(scanTree(root, { excludePathPatterns: patterns.map(globToRegExp) })).sort();
    assert.deepEqual(listed, scanned);
    assert.deepEqual(scanned, [...KEPT, ...EXTRA_IN].sort());
  } finally { rm(root); }
});

test('buildMap: every entry, session stores included, carries the secret excludes and the owner\'s patterns', () => {
  for (const name of SESSION_DIRS) mkdirSync(join(desktopDataRoots()[0], name), { recursive: true });
  const { map } = buildMap('remote:x', { extraExcludes: ['mine.txt*', 'vault/'] });
  assert.equal(map.length, 1 + SESSION_DIRS.length);
  for (const m of map) {
    for (const p of [...SECRET_EXCLUDES, 'mine.txt*', 'vault/**']) assert.ok(m.excludes.includes(p), `${m.label} excludes ${p}`);
    assert.deepEqual(m.extraExcludes, ['mine.txt*', 'vault/**']);
  }
});

test('buildMap reads extraExcludes from the config file', () => {
  const dir = join(process.env.USERPROFILE, '.claude', 'session-sync');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'config.json');
  writeFileSync(file, JSON.stringify({ extraExcludes: ['from-config.txt'] }));
  try {
    assert.ok(buildMap('remote:x').map[0].excludes.includes('from-config.txt'));
  } finally { rm(file); }
});

// Needs rclone: the copy is faked, but push writes its sync marker with the real one.
test('push (full and incremental) and pull apply the excludes to a session-store entry', { skip: rclone ? false : 'rclone is not installed' }, async () => {
  const root = tree([...SECRETS, ...KEPT, 'mine.txt']);
  const work = mkdtempSync(join(tmpdir(), 'ss-secret-work-'));
  const manifestFile = join(work, 'manifest.json');
  const extraExcludes = ['mine.txt*'];
  const map = [{ local: root, remote: join(work, 'remote'), excludes: [...SECRET_EXCLUDES, ...extraExcludes], extraExcludes, label: 'local-agent-mode-sessions' }];
  const calls = [];
  const runner = async (args) => {
    const at = args.indexOf('--files-from');
    calls.push({ args, list: at < 0 ? null : (await import('node:fs')).readFileSync(args[at + 1], 'utf8').split('\n').filter(Boolean) });
    return { code: 0, stdout: '', stderr: '' };
  };
  const opts = { map, manifestFile, quiet: true, runner, deferredFile: join(work, 'd.json'), healthFile: join(work, 'h.json'), seedFile: join(work, 's.txt') };
  try {
    await push(map[0].remote, opts);
    assert.deepEqual(excludesOf(calls[0].args), map[0].excludes, 'full push');

    for (const rel of [...SECRETS, ...KEPT, 'mine.txt']) writeFileSync(join(root, ...rel.split('/')), 'changed fixture');
    calls.length = 0;
    await push(map[0].remote, opts);
    assert.deepEqual([...calls[0].list].sort(), [...KEPT].sort(), 'incremental push sends no secret and no owner-excluded file');

    calls.length = 0;
    await pull(map[0].remote, { map, quiet: true, runner });
    assert.deepEqual(excludesOf(calls[0].args), map[0].excludes, 'pull');
  } finally { rm(root); rm(work); }
});

test('planIncremental applies an entry\'s extraExcludes to the first scan too', () => {
  const root = tree(['keep.md', 'mine.txt']);
  try {
    const { nextForRemote } = planIncremental([{ local: root, extraExcludes: ['mine.txt'], label: 'l' }], join(root, 'none.json'), 'r', SCAN_EXCLUDES);
    assert.deepEqual(Object.keys(nextForRemote.l), ['keep.md']);
  } finally { rm(root); }
});

test('excluding deletes nothing: push and pull leave excluded files on both sides and only copy', { skip: rclone ? false : 'rclone is not installed' }, async () => {
  const local = tree(['CLAUDE.md', 'sessions/1.ab.key', 'projects/p/connector-downloads/local-only.pdf', 'mcp.json']);
  const remote = tree(['settings.json', 'sessions/2.cd.key', 'projects/p/connector-downloads/remote-only.pdf', '.credentials.json']);
  const work = mkdtempSync(join(tmpdir(), 'ss-secret-work-'));
  const map = [{ local, remote, excludes: [...SECRET_EXCLUDES], label: '~/.claude' }];
  const calls = [];
  const runner = (args, o) => { calls.push(args); return runRclone(args, o); };
  const opts = { map, manifestFile: join(work, 'm.json'), quiet: true, runner, deferredFile: join(work, 'd.json'), healthFile: join(work, 'h.json'), seedFile: join(work, 's.txt') };
  const files = (root) => Object.keys(scanTree(root)).filter((f) => f !== '.last-push').sort();   // .last-push: the push marker
  try {
    await push(remote, opts);                                          // full
    writeFileSync(join(local, 'CLAUDE.md'), 'changed fixture');
    await push(remote, opts);                                          // incremental
    await pull(remote, { map, quiet: true, runner });
    assert.deepEqual(files(local), ['CLAUDE.md', 'mcp.json', 'projects/p/connector-downloads/local-only.pdf', 'sessions/1.ab.key', 'settings.json']);
    assert.deepEqual(files(remote), ['.credentials.json', 'CLAUDE.md', 'projects/p/connector-downloads/remote-only.pdf', 'sessions/2.cd.key', 'settings.json']);
    assert.ok(calls.length >= 3);
    for (const args of calls) {
      assert.ok(['lsf', 'copy', 'copyto'].includes(args[0]), `verb ${args[0]}`);
      assert.ok(!args.some((a) => /^--(delete|max-delete)/.test(a)), 'no delete flag');
    }
  } finally { rm(local); rm(remote); rm(work); }
});

test('a malformed extraExcludes pattern is skipped, logged and recorded as a failed backup; push does not throw', async () => {
  const dir = join(process.env.USERPROFILE, '.claude', 'session-sync');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'config.json');
  writeFileSync(file, JSON.stringify({ extraExcludes: ['a[', 'good.txt'] }));
  const work = mkdtempSync(join(tmpdir(), 'ss-secret-work-'));
  const healthFile = join(work, 'h.json');
  const remote = join(work, 'remote');
  const logs = [];
  const alerts = [];
  const opts = { manifestFile: join(work, 'm.json'), onLog: (l) => logs.push(l), runner: async () => ({ code: 0, stdout: '', stderr: '' }), deferredFile: join(work, 'd.json'), healthFile, seedFile: join(work, 's.txt'), quiet: true };
  try {
    const built = buildMap(remote);
    assert.deepEqual(built.badExcludes, ['a[']);
    assert.ok(built.map[0].excludes.includes('good.txt'));
    assert.ok(!built.map[0].excludes.includes('a['));
    await push(remote, opts);
    assert.ok(logs.some((l) => l.includes('"a[" is malformed')), 'warning logged');
    assert.equal(JSON.parse(readFileSync(healthFile, 'utf8')).lastOk, null, 'not recorded as a good backup');
    // later, past the alert window: the existing alert fires (this pass has nothing new to send)
    await push(remote, { ...opts, quiet: false, notifyMode: 'needs-you', now: () => Date.now() + 48 * 3600000, notifyFn: (title) => alerts.push(title) });
    assert.deepEqual(alerts, ['Claude backup is FAILING']);
  } finally { rm(file); rm(work); }
});

test('cleanExcludes never splits a string into characters; a malformed pattern throws', () => {
  assert.deepEqual(cleanExcludes('a.key'), ['a.key']);
  assert.deepEqual(cleanExcludes([' a.key ', '', 7, null, 'dir/']), ['a.key', 'dir/**']);
  assert.deepEqual(cleanExcludes(undefined), []);
  assert.deepEqual(cleanExcludes({ a: 1 }), []);
  for (const bad of ['a[', 'a{b', 'a{{b']) assert.throws(() => globToRegExp(bad), /exclude pattern/);
});
