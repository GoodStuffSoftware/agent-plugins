// diag only: swap W7 in accounts-switch.test.mjs for the instrumented block next to this file.
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const target = join(here, '..', 'plugins', 'session-sync', 'test', 'accounts-switch.test.mjs');
const block = readFileSync(join(here, 'w7-block.txt'), 'utf8');
let text = readFileSync(target, 'utf8');
const a = text.indexOf("test('W7 a parked session");
const b = text.indexOf("test('W10 a delete");
if (a < 0 || b < 0 || b < a) throw new Error('W7 block not found');
text = text.slice(0, a) + block + text.slice(b);
text = text.replace("import { test, afterEach } from 'node:test';",
  "import { test, afterEach } from 'node:test';\nimport { appendFileSync } from 'node:fs';\nimport { loadOwnLinks } from '../lib/accounts/state.mjs';\nimport { heldSinceOf } from '../lib/accounts/appstate.mjs';");
writeFileSync(target, text);
console.log('patched');
