import './sandbox-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const skill = 'skills/accounts/SKILL.md';
const refs = ['link-and-undo', 'remote-control', 'before-a-switch'];

test('accounts SKILL.md stays under 14 KB', () => {
  assert.ok(Buffer.byteLength(read(skill)) < 14 * 1024);
});

test('every reference exists and is linked from SKILL.md', () => {
  const s = read(skill);
  for (const r of refs) {
    const rel = `references/${r}.md`;
    assert.ok(fs.existsSync(path.join(root, 'skills/accounts', rel)), `${rel} exists`);
    assert.ok(s.includes(rel), `${rel} linked`);
  }
  const files = fs.readdirSync(path.join(root, 'skills/accounts/references')).filter((f) => f.endsWith('.md'));
  assert.equal(files.length, refs.length, 'no unlinked reference file');
});

test('home skill lists every ITEM_ACTIONS kind', async () => {
  const mod = await import(pathToFileURL(path.join(root, 'lib/home/items.mjs')).href);
  const home = read('skills/home/SKILL.md');
  const keys = Object.keys(mod.ITEM_ACTIONS);
  assert.ok(keys.length > 0);
  for (const k of keys) {
    const a = mod.ITEM_ACTIONS[k];
    assert.ok(a === null || typeof a === 'object', `${k} action is an object or null`);
    assert.ok(home.includes(`\`${k}\``), `home skill mentions ${k}`);
  }
});

test('touched docs have no em dashes', () => {
  for (const f of [skill, 'skills/accounts/references/link-and-undo.md', 'skills/accounts/references/remote-control.md', 'skills/accounts/references/before-a-switch.md', 'skills/after-switch/SKILL.md', 'skills/restore-connectors/SKILL.md', 'skills/home/SKILL.md', 'docs/adr/0002-connector-check-evidence-gate.md', 'docs/adr/0003-home-wake-path.md']) {
    assert.ok(!read(f).includes('—'), `${f} has no em dash`);
  }
});
