/**
 * REGRESSION: the incremental diff's `session-sync` exclusion must be anchored
 * to the sync ROOT, not matched by bare directory name at any depth.
 *
 * WHAT WENT WRONG (reproduced on a real machine, not hypothesised):
 * scanTree() skipped any directory literally named `session-sync` at EVERY
 * depth. On a live ~/.claude that silently dropped 21 real files under
 *
 *   ~/.claude/plugins/marketplaces/goodstuff/plugins/session-sync/
 *
 * — the marketplace's own checkout of this plugin — from every future
 * incremental backup, with no warning logged anywhere. The plugin's own state
 * directory only ever lives at `<root>/session-sync`, so matching it anywhere
 * else is pure collateral damage: any user-created directory called
 * `session-sync` (a skill, an agent, a project folder) would be excluded from
 * all future backups, permanently and silently.
 *
 * These tests use the ACTUAL colliding path, and drive the ACTUAL exclusion
 * list production uses (`SCAN_EXCLUDES`, imported — never a hand-copied
 * duplicate, which is exactly how the previous test round missed this).
 */

import './sandbox-env.mjs';   // must stay the first import: a run without --import must still never touch ~/.claude/session-sync (guard: sandbox.test.mjs)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scanTree, planIncremental } from '../lib/manifest.mjs';
import { push, SCAN_EXCLUDES } from '../lib/sync.mjs';
import { findRclone } from '../lib/rclone.mjs';
import { resolveAll } from '../lib/paths.mjs';

const haveRclone = !!findRclone();
const skipReason = haveRclone ? false : 'rclone is not installed on this machine';

// The real path, verbatim, that the unanchored match dropped from live backups.
// (0.8.2: plugins/marketplaces is now excluded on purpose, so the probe lives under another plugins/ folder.)
const MARKETPLACE_DIR = 'plugins/data/goodstuff/session-sync';
const MARKETPLACE_FILE = `${MARKETPLACE_DIR}/lib/cli.mjs`;
const MARKETPLACE_MANIFEST = `${MARKETPLACE_DIR}/.claude-plugin/plugin.json`;
// A user's own directory that just happens to share the name.
const USER_DIR_FILE = 'projects/my-app/session-sync/notes.md';
// The plugin's own state dir — a DIRECT child of the root. Must stay excluded.
const STATE_FILE = 'session-sync/sync.log';

function fakeClaudeHome() {
  const root = mkdtempSync(join(tmpdir(), 'ss-excl-'));
  const write = (rel, body) => {
    const full = join(root, ...rel.split('/'));
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, body);
  };
  write('CLAUDE.md', 'rules');
  write(STATE_FILE, 'a log line\n');
  write('session-sync/manifest.json', '{}');
  write(MARKETPLACE_FILE, 'export const x = 1;\n');
  write(MARKETPLACE_MANIFEST, '{"name":"session-sync"}');
  write(USER_DIR_FILE, 'my notes\n');
  return { root, write };
}

function cleanup(root) { rmSync(root, { recursive: true, force: true }); }

test('scanTree keeps the marketplace checkout of this plugin — plugins/marketplaces/goodstuff/plugins/session-sync/** is REAL user data', () => {
  const { root } = fakeClaudeHome();
  try {
    const tree = scanTree(root, SCAN_EXCLUDES);
    assert.ok(tree[MARKETPLACE_FILE],
      `${MARKETPLACE_FILE} must be INCLUDED — it is the marketplace's own checkout, not this plugin's state dir. Dropping it silently removed 21 real files from every backup on a live machine.`);
    assert.ok(tree[MARKETPLACE_MANIFEST],
      `${MARKETPLACE_MANIFEST} must be INCLUDED for the same reason`);
    assert.ok(tree[USER_DIR_FILE],
      'a user directory that merely shares the name "session-sync" must never be excluded from their backup');
  } finally { cleanup(root); }
});

test('scanTree still excludes the plugin\'s OWN state dir at the root — the self-sustaining sync.log loop stays fixed', () => {
  const { root } = fakeClaudeHome();
  try {
    const tree = scanTree(root, SCAN_EXCLUDES);
    assert.equal(tree[STATE_FILE], undefined,
      '<root>/session-sync/sync.log is this plugin\'s own bookkeeping and must stay out of the diff');
    assert.equal(tree['session-sync/manifest.json'], undefined,
      '<root>/session-sync/manifest.json must stay out of the diff too');
    assert.ok(tree['CLAUDE.md'], 'sanity: ordinary root files are still scanned');
  } finally { cleanup(root); }
});

test('planIncremental carries the anchoring through — a change under the marketplace path is a change to be pushed', () => {
  const { root, write } = fakeClaudeHome();
  const manifestFile = join(root, '..', `ss-excl-manifest-${process.pid}.json`);
  try {
    const map = [{ local: root, remote: 'x:y', excludes: [], label: '~/.claude' }];
    // First plan: no baseline, so record one and commit it by hand.
    const first = planIncremental(map, manifestFile, 'x:y', SCAN_EXCLUDES);
    assert.equal(first.plan[0].full, true, 'sanity: no baseline yet means a full sync');
    writeFileSync(manifestFile, JSON.stringify({ 'x:y': first.nextForRemote }));

    write(MARKETPLACE_FILE, 'export const x = 2;   // edited\n');
    const second = planIncremental(map, manifestFile, 'x:y', SCAN_EXCLUDES);
    const files = second.plan[0].files;
    assert.ok(files.includes(MARKETPLACE_FILE),
      `an edit to ${MARKETPLACE_FILE} must show up as a file to push; the unanchored exclusion made it invisible forever`);
  } finally {
    cleanup(root);
    try { rmSync(manifestFile, { force: true }); } catch { /* best effort */ }
  }
});

test('end-to-end: a file under plugins/marketplaces/.../session-sync/ actually reaches the remote on an INCREMENTAL push', { skip: skipReason }, async () => {
  const { root, write } = fakeClaudeHome();
  const remoteDir = mkdtempSync(join(tmpdir(), 'ss-excl-remote-'));
  const manifestFile = join(remoteDir, '..', `ss-excl-e2e-${process.pid}.json`);
  try {
    const map = [{ local: root, remote: remoteDir, excludes: ['session-sync/**'], label: '~/.claude' }];
    const first = await push(remoteDir, { map, manifestFile, quiet: true });
    assert.ok(first.ok, 'the initial full push must succeed');

    // Now the incremental path — the one the unanchored exclusion broke.
    write(MARKETPLACE_FILE, 'export const x = 3;   // edited after the baseline\n');
    const second = await push(remoteDir, { map, manifestFile, quiet: true });
    assert.ok(second.ok, 'the incremental push must succeed');
    assert.notEqual(second.skipped, true,
      'an edit under the marketplace path must NOT read as "nothing to push" — that is the silent data loss');

    const landed = join(remoteDir, ...MARKETPLACE_FILE.split('/'));
    assert.ok(existsSync(landed), `${MARKETPLACE_FILE} must exist on the remote after the incremental push`);

    assert.equal(existsSync(join(remoteDir, 'session-sync')), false,
      'the plugin\'s own state dir must still never be copied');
  } finally {
    cleanup(root);
    cleanup(remoteDir);
    try { rmSync(manifestFile, { force: true }); } catch { /* best effort */ }
  }
});

test('0.5.19: agent-companion state and ci-budget are excluded from the scan and the rclone list; projects and the desktop store stay in', () => {
  const { root, write } = fakeClaudeHome();
  try {
    write('agent-companion/state/run.json', '{}');
    write('agent-companion/ci-budget/b.json', '{}');
    write('agent-companion/other/keep.md', 'k');
    write('projects/p/s.jsonl', '{}');
    write('local-agent-mode-sessions/x/local_1.json', '{}');
    const tree = scanTree(root, SCAN_EXCLUDES);
    assert.equal(tree['agent-companion/state/run.json'], undefined);
    assert.equal(tree['agent-companion/ci-budget/b.json'], undefined);
    assert.ok(tree['agent-companion/other/keep.md'], 'the rest of agent-companion stays');
    assert.ok(tree['projects/p/s.jsonl']);
    assert.ok(tree['local-agent-mode-sessions/x/local_1.json']);
    const ex = resolveAll().excludes;
    assert.ok(ex.includes('/agent-companion/state/**') && ex.includes('/agent-companion/ci-budget/**'));
    assert.ok(!ex.some((e) => /^(projects|local-agent-mode-sessions)/.test(e)));
  } finally { cleanup(root); }
});

test('0.13.0 A6: the temp file of a transcript trim is excluded from the scan (so from the incremental push list) and from the rclone list; the transcript itself stays', () => {
  const { root, write } = fakeClaudeHome();
  try {
    write('projects/p/x.jsonl', '{}');
    write('projects/p/x.jsonl.trim-4242.tmp', '{}');
    write('projects/p/sub/y.jsonl.trim-7.tmp', '{}');
    write('projects/p/notes.tmp', 'k');            // another .tmp name is real data here
    write('projects/p/trim-4242.tmp', 'k');        // no ".trim-" suffix after a dot: not the pattern
    const tree = scanTree(root, SCAN_EXCLUDES);
    assert.ok(tree['projects/p/x.jsonl'], 'the transcript stays');
    assert.equal(tree['projects/p/x.jsonl.trim-4242.tmp'], undefined, 'the temp file is never sent');
    assert.equal(tree['projects/p/sub/y.jsonl.trim-7.tmp'], undefined, 'at any depth');
    assert.ok(tree['projects/p/notes.tmp'] && tree['projects/p/trim-4242.tmp'], 'only the trim temp name is excluded');
    assert.ok(resolveAll().excludes.includes('**/*.trim-*.tmp'), 'the rclone list excludes it too (full copies and pulls)');
  } finally { cleanup(root); }
});

test('0.13.0 P9: the temp file of a transcript identity rewrite is excluded from the scan (so from the incremental push list); every temp name written next to a transcript is covered by the scan list AND the rclone list', () => {
  const { root, write } = fakeClaudeHome();
  try {
    const ex = resolveAll().excludes;
    // every temp name the plugin writes next to a transcript (a .jsonl in projects/<key>/): [sample name, the rclone glob that covers it]
    //   transcript-identity.mjs: `${file}.${pid}.${n}.rcident.tmp`      rctrim.mjs: `${file}.trim-${pid}.tmp`
    // (backups, the owed list and every other file of the plugin live under session-sync/, which both lists exclude as a whole)
    const TEMPS = [['x.jsonl.4242.1.rcident.tmp', '**/*.rcident.tmp'], ['x.jsonl.31337.12.rcident.tmp', '**/*.rcident.tmp'], ['x.jsonl.trim-4242.tmp', '**/*.trim-*.tmp']];
    write('projects/p/x.jsonl', '{}');
    write('projects/p/notes.tmp', 'k');                 // another .tmp name is real data here
    write('projects/p/rcident.tmp', 'k');               // no ".rcident.tmp" suffix after a dot
    for (const [name] of TEMPS) { write(`projects/p/${name}`, '{}'); write(`projects/p/sub/${name}`, '{}'); }
    const tree = scanTree(root, SCAN_EXCLUDES);
    assert.ok(tree['projects/p/x.jsonl'], 'the transcript stays');
    for (const [name, glob] of TEMPS) {
      assert.equal(tree[`projects/p/${name}`], undefined, `${name}: never sent by the incremental push`);
      assert.equal(tree[`projects/p/sub/${name}`], undefined, `${name}: at any depth`);
      assert.ok(ex.includes(glob), `${name}: the rclone list has ${glob}`);
    }
    assert.ok(tree['projects/p/notes.tmp'] && tree['projects/p/rcident.tmp'], 'only the plugin\'s own temp names are excluded');
  } finally { cleanup(root); }
});
