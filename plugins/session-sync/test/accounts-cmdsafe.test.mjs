/**
 * 0.8.1 spawnPlan: a connector name with a space and a url with a query string reach `claude` intact (the "Grocery Run" refusal), no cmd.exe injection
 * (& | ^ in an argument run nothing extra; a quote, % or control character is refused naming the argument, never the url), and a .cmd shim with the
 * native target beside it is spawned with no shell. A fake claude records its argv; nothing real is run.
 */

import './sandbox-env.mjs';   // must stay the first import (guard: sandbox.test.mjs)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, rmSync, mkdirSync, existsSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runClaude, spawnPlan, resolveShim, claudeCommand } from '../lib/accounts/localentries.mjs';
import { addWeb } from '../lib/accounts/webadd.mjs';

const winOnly = { skip: process.platform !== 'win32' ? 'a Windows .cmd shim' : false };
const dirs = [];
test.after(() => { for (const d of dirs) try { rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } });

/** A temp dir with a recording fake claude (argv -> args.json) behind a .cmd shim (and a plain .mjs). */
function fake() {
  const d = mkdtempSync(join(tmpdir(), 'ss-cmdsafe-')); dirs.push(d);
  const out = join(d, 'args.json');
  const script = join(d, 'fake.mjs');
  writeFileSync(script, `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.argv.slice(2))); console.log('connected https://x.test/link');`);
  const shim = join(d, 'claude.cmd');
  writeFileSync(shim, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
  return { d, out, script, shim, got: () => (existsSync(out) ? JSON.parse(readFileSync(out, 'utf8')) : null) };
}

const NAME = 'Grocery Run';
const URL_Q = 'https://grocery-run.example.test/mcp?a=1&b=two%20words&c=x#frag';

test('a name with a space and a url with ? = & % # pass through a .cmd shim to claude intact', winOnly, async () => {
  const f = fake();
  const args = ['mcp', 'add', '--web', NAME, 'https://grocery-run.example.test/mcp?a=1&b=two#frag'];
  const r = await runClaude(args, { claude: f.shim });
  assert.equal(r.ok, true, r.error ?? r.stderr);
  assert.deepEqual(f.got(), args);
});

test('addWeb: the same name and a url with a query string reach the fake claude intact', winOnly, async () => {
  const f = fake();
  const r = await addWeb({ name: NAME, url: 'https://grocery-run.example.test/mcp?a=1&b=2' }, { claude: f.shim });
  assert.doesNotMatch(String(r.error ?? ''), /refused/);
  assert.deepEqual(f.got(), ['mcp', 'add', '--web', NAME, 'https://grocery-run.example.test/mcp?a=1&b=2']);
});

test('injection characters & | ^ in a name or url run nothing extra and arrive intact', winOnly, async () => {
  for (const evil of ['a & echo pwned > pwned.txt', 'a | echo pwned > pwned.txt', 'a ^ b', 'x&y|z^w', '(a) <b> !c! 1>2']) {
    const f = fake();
    const marker = join(f.d, 'pwned.txt');
    const args = ['mcp', 'add', evil, `https://a.test/x?q=${encodeURIComponent(evil).replace(/%/g, '')}&z=${evil.replace(/[^&|^]/g, '')}`];
    const r = await runClaude(args, { claude: f.shim, cwd: f.d });
    assert.equal(r.ok, true, `${evil}: ${r.error ?? r.stderr}`);
    assert.deepEqual(f.got(), args, evil);
    assert.equal(existsSync(marker), false, `nothing extra ran for: ${evil}`);
  }
});

test('a quote, a percent sign or a control character is refused, naming the connector and never the url', winOnly, async () => {
  for (const bad of ['a" & echo pwned > pwned.txt & "', 'a%PATH%b', 'a\nb', 'a\0b']) {
    const f = fake();
    const r = await runClaude(['mcp', 'add', bad, 'https://secret-host.example.test/mcp'], { claude: f.shim, cwd: f.d });
    assert.equal(r.ok, false);
    assert.match(r.error, /^refused: argument "/);
    assert.match(r.error, /not safe for cmd\.exe/);
    assert.equal(f.got(), null, 'the child never ran');
    assert.equal(existsSync(join(f.d, 'pwned.txt')), false);
  }
  const f = fake();
  const u = await runClaude(['mcp', 'add', NAME, 'https://secret-host.example.test/mcp?x="1"'], { claude: f.shim });
  assert.equal(u.ok, false);
  assert.match(u.error, /argument the url /);
  assert.doesNotMatch(u.error, /secret-host/);
});

test('spawnPlan: a shim with the native claude.exe or node + cli.js beside it is spawned with no shell, every argument raw', () => {
  const exe = 'C:/n/npm/node_modules/@anthropic-ai/claude-code/bin/claude.exe';
  const have = (set) => (p) => set.includes(String(p).replace(/\\/g, '/'));
  assert.deepEqual(resolveShim('C:/n/npm/claude.cmd', have([exe])), { cmd: exe.replace(/\//g, '\\'), pre: [] });
  const js = resolveShim('C:/n/npm/claude.cmd', have(['C:/n/npm/node_modules/@anthropic-ai/claude-code/cli.js']));
  assert.equal(js.cmd, process.execPath);
  assert.equal(js.pre.length, 1);
  assert.equal(resolveShim('C:/n/npm/claude.cmd', have([])), null);
  const c = claudeCommand({ claude: 'C:/zzz-no-such/claude.cmd' }, {}, 'win32');
  const p = spawnPlan(c, ['mcp', 'add', 'a "b" %x%', 'https://u.test']);
  assert.match(p.error, /argument "a /);
  assert.deepEqual(spawnPlan({ cmd: 'x', pre: ['p'] }, ['a b']), { cmd: 'x', argv: ['p', 'a b'] });
});

test('a real shim resolved to a target runs with no shell: even a quote in a name arrives intact', winOnly, async () => {
  const f = fake();
  // lay out npm's package beside the shim: node.exe is the test's own, cli.js is the fake
  const pkg = join(f.d, 'node_modules', '@anthropic-ai', 'claude-code'); mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, 'cli.js'), readFileSync(f.script, 'utf8'));
  const args = ['mcp', 'add', 'Grocery "Run" 100%', 'https://a.test/x?y=1&z=2'];
  const r = await runClaude(args, { claude: f.shim, cwd: f.d });
  assert.equal(r.ok, true, r.error ?? r.stderr);
  assert.deepEqual(f.got(), args);
});
