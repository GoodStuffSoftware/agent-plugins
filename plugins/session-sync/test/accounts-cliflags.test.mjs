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
      const word = m[2].match(/^ +(mirror|restore|capture|align|status|add|remove|list|apply|off|check|install-logon-task|uninstall-logon-task)\b/)?.[1];   // the mode decides which flags are read
      const args = [...(word ? [word] : []), ...(m[2].match(/--[a-z][a-z-]*/g) ?? [])];
      const r = checkFlags(m[1], args);
      if (r) refused.push(`${m[1]} ${args.join(' ')}: ${r.text.split('\n')[0]}`);
    }
  }
  assert.deepEqual(refused, []);
});

test('--flag=value on a switch is refused: it must not run the real command', () => {
  const w = cworld();
  for (const [sub, flag] of [['rollback', '--dry-run=true'], ['rectify', '--dry-run=1'], ['unlink', '--when-app-exits=true']]) {
    const r = w.run(['accounts', sub, flag]);
    assert.equal(r.status, 2, `${sub} ${flag}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, new RegExp(`${flag.split('=')[0]} takes no =value`));
    assert.match(r.stderr, new RegExp(`Usage: accounts ${sub}`));
    assert.equal(r.stdout, '');
  }
  const cases = [['rollback', '--exact=1'], ['rc-repair', 'abc', '--dry-run=1'], ['rc-repair', 'abc', '--stop-cli=1'], ['rc-sweep', '--dry-run=true'],
    ['rc-sweep', '--before=2026-01-01'], ['rc-restore', '--live', '--dry-run=1'], ['rc-spawn-fix', '--dry-run=1'], ['rc-trim', '--dry-run=1'],
    ['connector-check', '--dry-run=1'], ['cli-identity', 'align', '--dry-run=1'], ['local-entry', 'apply', '--dry-run=1'], ['plugins', 'mirror', '--dry-run=1'],
    ['link', '--now=1'], ['go-live', '--yes=1'], ['ready', '--live=0'], ['connector-approve', '--standing=false'], ['rc-identity', '--apply=no']];
  for (const [sub, ...a] of cases) assert.equal(checkFlags(sub, a)?.code, 2, `${sub} ${a.join(' ')}`);
  for (const [sub, a] of [['ready', '--to=ab'], ['connector-waive', '--remove=x'], ['connector-approve', '--provider=a=b@c.d']]) assert.equal(checkFlags(sub, [a]), null, `${sub} ${a}`);
});

test('a stray word is refused on every subcommand, and the words a subcommand takes still pass', () => {
  for (const [sub, ...a] of [['unlink', 'help'], ['rollback', 'dry-run'], ['link', 'now'], ['rectify', 'dry'], ['rc-sweep', 'help'], ['go-live', 'yes'],
    ['connector-add-web', 'Google', 'Drive'], ['rc-repair', 'abc', 'dry-run']]) assert.equal(checkFlags(sub, a)?.code, 2, `${sub} ${a.join(' ')}`);
  for (const [sub, ...a] of [['answer', 'yes'], ['rc-repair', 'abc', '--dry-run'], ['rc-restore', 'install-logon-task'], ['connector-add-web', '--all', '--to', 'ab'],
    ['connector-waive', 'Gmail', '--reason', 'x y'], ['connector-waive', '--remove', 'Gmail', '--account', 'ab'], ['cli-profile', 'add', 'C:/x'],
    ['cli-identity', 'capture', '--profile', 'C:/x'], ['plugins', 'restore', 'p', '--account', 'ab'], ['local-entry', 'add', 'n', 'https://x'],
    ['after-switch', '--apply', '--session', 'ab'], ['wait', '--reason', 'link'], ['connectors', '--restore-plan', '--to', 'ab']]) assert.equal(checkFlags(sub, a), null, `${sub} ${a.join(' ')}`);
});

test('R2: a stray word or a flag the mode does not read is refused, and nothing runs', () => {
  const cases = [['plugins', 'mirror', 'dry-run'], ['local-entry', 'off', 'dry-run'], ['local-entry', 'apply', 'dry-run'], ['local-entry', 'off', '--dry-run'],
    ['local-entry', 'add', 'n', 'https://x', '--dry-run'], ['local-entry', 'remove', 'n', '--dry-run'], ['rc-restore', 'install-logon-task', '--dry-run'],
    ['rc-restore', 'uninstall-logon-task', '--dry-run'], ['rc-restore', '--if-app-stopped', '--dry-run'], ['plugins', 'restore', 'p', '--dry-run'],
    ['cli-identity', 'capture', '--dry-run'], ['cli-identity', 'status', '--dry-run'], ['connector-check', '--background', '--dry-run'],
    ['connector-waive', 'dry-run'], ['connector-waive', 'list'], ['connector-waive', '--remove', 'x', 'y'], ['connector-add-web', 'dry-run'],
    ['connector-add-web', 'all'], ['connector-add-web', 'x', '--all'], ['rc-repair', 'dry-run'], ['rc-repair', 'abc', '--verify', '--stop-cli'],
    ['after-switch', '--apply', '--session', 'dry-run'], ['local-entry', 'remove', 'dry_run'], ['local-entry', 'remove', '\u2014dry-run'], ['connectors', '--to', 'ab']];
  for (const [sub, ...a] of cases) assert.equal(checkFlags(sub, a)?.code, 2, `${sub} ${a.join(' ')}`);
  for (const [sub, ...a] of [['local-entry', 'apply', '--dry-run'], ['local-entry', 'off'], ['plugins', 'mirror', '--dry-run'], ['plugins'], ['plugins', 'list'],
    ['rc-restore', '--live', '--all', '--dry-run'], ['rc-restore', '--if-app-stopped'], ['cli-identity', 'align', '--dry-run'], ['connector-check', '--background'],
    ['connector-check', '--since', '2026-01-01', '--dry-run'], ['rc-repair', 'abc', '--verify'], ['connector-waive', '--list'], ['connector-waive', 'Gmail', '--reason', 'dry-run'],
    ['connectors', '--backfill']]) assert.equal(checkFlags(sub, a), null, `${sub} ${a.join(' ')}`);
  const w = cworld();
  for (const a of [['local-entry', 'off', '--dry-run'], ['local-entry', 'off', 'dry-run'], ['plugins', 'mirror', 'dry-run'], ['rc-restore', 'uninstall-logon-task', '--dry-run'], ['cli-identity', 'capture', '--dry-run']]) {
    const r = w.run(['accounts', ...a]);
    assert.equal(r.status, 2, `${a.join(' ')}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, new RegExp(`Usage: accounts ${a[0]}`));
    assert.equal(r.stdout, '', a.join(' '));
  }
});

test('--help on an internal helper runs nothing', () => {
  for (const sub of ['launch-detached', 'golive-run', 'rc-turn-end-run']) assert.equal(checkFlags(sub, ['--help'])?.code, 0, sub);
});
