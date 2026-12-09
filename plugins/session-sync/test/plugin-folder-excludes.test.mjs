/**
 * 0.8.2: ~/.claude/plugins/{marketplaces,cache,repos} are never pushed or pulled. rclone held files there open and
 * `claude plugin update` failed with EPERM on Windows. The argument lists are captured with a stand-in runner
 * (no real rclone runs). installed_plugins.json and known_marketplaces.json stay in scope.
 */
import './sandbox-env.mjs';   // must stay the first import (guard: sandbox.test.mjs)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { push, pull, SCAN_EXCLUDES } from '../lib/sync.mjs';
import { scanTree } from '../lib/manifest.mjs';
import { resolveAll } from '../lib/paths.mjs';

const WANT = ['/plugins/marketplaces/**', '/plugins/cache/**', '/plugins/repos/**'];

function excludesOf(args) {
  const out = [];
  args.forEach((a, i) => { if (a === '--exclude') out.push(args[i + 1]); });
  return out;
}

function fakeHome() {
  const root = mkdtempSync(join(tmpdir(), 'ss-plug-'));
  const write = (rel, body) => {
    const full = join(root, ...rel.split('/'));
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, body);
  };
  write('CLAUDE.md', 'rules');
  write('plugins/installed_plugins.json', '{}');
  write('plugins/known_marketplaces.json', '{}');
  write('plugins/marketplaces/goodstuff/README.md', 'x');
  write('plugins/cache/goodstuff/session-sync/0.8.1/a.js', 'x');
  write('plugins/repos/r/a.txt', 'x');
  return { root, write };
}

test('the home excludes carry the three plugin folders, anchored at the root', () => {
  const ex = resolveAll().excludes;
  for (const w of WANT) assert.ok(ex.includes(w), `${w} must be excluded`);
  assert.ok(!ex.some((e) => /installed_plugins|known_marketplaces/.test(e)), 'the two json files keep syncing');
});

test('push (full) passes the plugin excludes to rclone', async () => {
  const { root } = fakeHome();
  const remote = mkdtempSync(join(tmpdir(), 'ss-plug-remote-'));
  const manifestFile = join(remote, 'manifest.json');
  const calls = [];
  try {
    const map = [{ local: root, remote, excludes: resolveAll().excludes, label: '~/.claude' }];
    // writeMarker runs the real rclone (absent on CI), after the copy under test; the captured args are what matters.
    await push(remote, { map, manifestFile, quiet: true, runner: async (args) => { calls.push(args); return { code: 0, stdout: '', stderr: '' }; } }).catch(() => {});
    const copy = calls.find((a) => a[0] === 'copy');
    assert.ok(copy, 'a copy ran');
    const ex = excludesOf(copy);
    for (const w of WANT) assert.ok(ex.includes(w), `push args carry --exclude ${w}`);
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(remote, { recursive: true, force: true }); }
});

test('pull passes the plugin excludes to rclone, and never asks it to delete', async () => {
  const { root } = fakeHome();
  const remote = mkdtempSync(join(tmpdir(), 'ss-plug-remote-'));
  const calls = [];
  try {
    const map = [{ local: root, remote, excludes: resolveAll().excludes, label: '~/.claude' }];
    await pull(remote, { map, quiet: true, runner: async (args) => { calls.push(args); return { code: 0, stdout: '', stderr: '' }; } });
    const copy = calls.find((a) => a[0] === 'copy');
    assert.ok(copy, 'a copy ran');
    assert.equal(copy[1], remote, 'pull copies remote -> local');
    const ex = excludesOf(copy);
    for (const w of WANT) assert.ok(ex.includes(w), `pull args carry --exclude ${w}`);
    assert.ok(!calls.some((a) => a[0] === 'sync' || a.includes('--delete-before') || a.includes('--delete-after') || a.includes('--delete-during')), 'pull is copy only');
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(remote, { recursive: true, force: true }); }
});

test('buildMap-based home entry carries the excludes for both directions', async () => {
  const { buildMap } = await import('../lib/sync.mjs');
  const { map } = buildMap('remote:x');
  const home = map.find((m) => m.label === '~/.claude');
  for (const w of WANT) assert.ok(home.excludes.includes(w));
});

test('the incremental scan skips the three folders and keeps the two json files', () => {
  const { root } = fakeHome();
  try {
    const tree = scanTree(root, SCAN_EXCLUDES);
    assert.ok(tree['plugins/installed_plugins.json'] && tree['plugins/known_marketplaces.json']);
    assert.ok(tree['CLAUDE.md']);
    assert.ok(!Object.keys(tree).some((k) => /^plugins\/(marketplaces|cache|repos)\//.test(k)), 'no plugin folder file is scanned');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
