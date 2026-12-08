#!/usr/bin/env node
/**
 * home-hook.mjs - the hook commands of the session-sync home chat (home/hook.mjs). A separate, small entry point on purpose, like
 * artifact-hook.mjs: the first one runs on every prompt of every session, and cli.mjs loads the whole sync engine first.
 *
 *   node home-hook.mjs            UserPromptSubmit: the relay (hook.mjs homeHookText). Prints one hookSpecificOutput JSON line or nothing.
 *   node home-hook.mjs clear      SessionStart, matcher "clear" (0.6.0): /clear gives the home chat a new CLI session id; when the record of the new
 *                                 id carries the app local id stored in home.json, home.json follows (hook.mjs readoptHome). Prints nothing.
 *
 * Imports only config.mjs, accounts/state.mjs (makeCtx) and home/hook.mjs; hook.mjs loads the heavy modules on demand, after its cheap early exits.
 * Any error: exit 0 with no output (the failure goes to sync.log), so a prompt or a session start is never broken by this.
 */

import { appendFileSync, mkdirSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { STATE_DIR, loadConfig } from './config.mjs';
import { makeCtx } from './accounts/state.mjs';
import { homeHookText, readoptHome, readHookInput } from './home/hook.mjs';

const mode = process.argv[2] === 'clear' ? 'clear' : 'prompt';

function log(line) {
  try { mkdirSync(STATE_DIR, { recursive: true }); appendFileSync(join(STATE_DIR, 'sync.log'), `${new Date().toISOString()}  ${line}\n`); } catch { /* ignore */ }
}

try {
  const input = await readHookInput();
  if (mode === 'clear') {
    if (await readoptHome(makeCtx(), input)) log('home-hook clear: home.json follows the new session id');
  } else {
    const text = await homeHookText(makeCtx(), input, { cfg: loadConfig() });
    if (text) {
      log('home-hook: instruction given');
      try { writeSync(1, `${JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: text } })}\n`); } catch { /* no stdout */ }
    }
  }
} catch (e) { log(`home-hook ${mode} failed: ${e?.message || e}`); }
process.exit(0);
