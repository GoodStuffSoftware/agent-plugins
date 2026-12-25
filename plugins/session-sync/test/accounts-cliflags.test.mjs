/** 0.14.1: `accounts <sub> --help` and a mistyped flag run nothing. Fixtures only. */
import './sandbox-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkFlags } from '../lib/accounts/cliflags.mjs';
import { cworld, cleanupWorlds } from './fixtures/cliworld.mjs';

test.after(() => cleanupWorlds());
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

test('rc-trim: --help prints usage, a typo is refused, neither takes a step', () => {
  const w = cworld();
  const h = w.run(['accounts', 'rc-trim', '--help']);
  assert.equal(h.status, 0, h.stderr);
  assert.match(h.stdout, /^Usage: accounts rc-trim /);
  const t = w.run(['accounts', 'rc-trim', '--dryrun']);
  assert.equal(t.status, 2);
  assert.match(t.stderr, /unknown flag --dryrun/);
  assert.match(t.stderr, /Usage: accounts rc-trim/);
  assert.doesNotMatch(h.stdout + t.stdout, /skipped|would trim/);
});

test('rc-trim: a stray word is refused with usage and runs nothing', () => {
  const w = cworld();
  const r = w.run(['accounts', 'rc-trim', 'help']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /unexpected argument help/);
  assert.match(r.stderr, /Usage: accounts rc-trim/);
  assert.doesNotMatch(r.stdout, /skipped|would trim|trimmed/);
  for (const a of [['help'], ['--dry-run', 'x'], ['--id', 'ab', 'cd'], ['--id=ab'], ['--dry-run=false']]) assert.equal(checkFlags('rc-trim', a)?.code, 2, a.join(' '));
  assert.equal(checkFlags('rc-trim', ['--json', '--id', 'ab', '--dry-run']), null);
});

test('checkFlags: known flags pass, unknown ones and -h are caught, unlisted subcommands are left alone', () => {
  assert.equal(checkFlags('rc-trim', ['--dry-run', '--id', 'abcd1234', '--json']), null);
  assert.equal(checkFlags('connector-waive', ['--account=ab', '--reason', 'x y']), null);
  assert.equal(checkFlags('rc-sweep', ['--befor=1']).code, 2);
  assert.equal(checkFlags('rc-repair', ['abc', '-h']).code, 0);
  assert.equal(checkFlags('launch-detached', ['--anything']), null);
});

test('every flag the skills, hooks and README pass to an accounts command is accepted', () => {
  const files = [join(ROOT, 'README.md'), join(ROOT, 'hooks', 'hooks.json')];
  for (const d of readdirSync(join(ROOT, 'skills'), { recursive: true })) if (String(d).endsWith('.md')) files.push(join(ROOT, 'skills', String(d)));
  const refused = [];
  for (const f of files) {
    if (!existsSync(f)) continue;
    for (const m of readFileSync(f, 'utf8').matchAll(/accounts ([a-z][a-z-]*)([^`\n|.;]*)/g)) {
      const flags = m[2].match(/--[a-z][a-z-]*/g) ?? [];
      const r = checkFlags(m[1], flags);
      if (r) refused.push(`${m[1]} ${flags.join(' ')}`);
    }
  }
  assert.deepEqual(refused, []);
});
