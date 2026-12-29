/** 0.14.1: a Remote Control link owned by another account is no link, so the chat stays owed. Fixtures only. */
import './sandbox-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeLastLink } from '../lib/accounts/rcrestore.mjs';
import { dropOwed, newState, addOwed } from '../lib/accounts/rcowed.mjs';
import { makeForeign, ledgerFile, switchHistoryFile } from '../lib/accounts/rclinks.mjs';

const OLD = '11111111-1111-4111-8111-111111111111';
const NEW = '22222222-2222-4222-8222-222222222222';
const CLI = '33333333-3333-4333-8333-333333333333';

test('a live chat holding the parked account\'s link stays owed; own and unknown-owner links count as back', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ss-owner-'));
  try {
    const projects = join(dir, 'projects');
    mkdirSync(join(projects, 'p'), { recursive: true });
    writeFileSync(join(projects, 'p', `${CLI}.jsonl`), `${JSON.stringify({ type: 'bridge-session', sessionId: CLI, bridgeSessionId: 'cse_fixture' })}\n`);
    const ctx = { acc: join(dir, 'acc') };
    mkdirSync(ctx.acc, { recursive: true });
    writeFileSync(switchHistoryFile(ctx), JSON.stringify([{ at: '2026-01-01T00:00:00Z', acct: OLD }, { at: '2026-01-02T00:00:00Z', acct: NEW }]));
    const recs = [{ id: 'local_a', cli: CLI, here: true, rec: { cliSessionId: CLI } }];
    const run = (ledger) => {
      writeFileSync(ledgerFile(ctx), JSON.stringify({ v: 1, links: ledger }));
      const foreign = makeForeign(ctx, NEW, { rcLog: join(dir, 'no-log') });
      const lastLink = makeLastLink(projects, recs, { foreign });
      const state = addOwed(newState({ start: 1, acct: NEW, now: 1 }), 'local_a', { now: 1, start: 1, acct: NEW });
      return dropOwed(state, { recs, live: new Set([CLI]), lastLink, eligible: () => true }).dropped.map((d) => d.why);
    };
    assert.deepEqual(run({ cse_fixture: { acct: OLD, firstSeen: 1 } }), [], 'owned by the other account: still owed');
    assert.deepEqual(run({ cse_fixture: { acct: NEW, firstSeen: 1 } }), ['back']);
    writeFileSync(switchHistoryFile(ctx), '[]');
    assert.deepEqual(run({}), ['back'], 'owner unknown: as before');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
