#!/usr/bin/env node
/**
 * home-hook.mjs - the hook commands of the session-sync home chat (home/hook.mjs). A separate, small entry point on purpose, like
 * artifact-hook.mjs: the first one runs on every prompt of every session, and cli.mjs loads the whole sync engine first.
 *
 *   node home-hook.mjs            UserPromptSubmit: the relay (hook.mjs homeHookText). Prints one hookSpecificOutput JSON line or nothing.
 *   node home-hook.mjs comments   PostToolUse, matcher "ArtifactComments" (0.7.0, home/comments-cmd.mjs commentsHookText): a refused `watch` registers the session for the
 *                                 comment relay and prints one hookSpecificOutput line for that session only; `watch` with on:false unregisters; else nothing.
 *   node home-hook.mjs clear      SessionStart, matcher "clear" (0.6.0): /clear gives the home chat a new CLI session id; when the record of the new
 *                                 id carries the app local id stored in home.json, home.json follows (hook.mjs readoptHome). Prints nothing.
 *
 * Imports only config.mjs, accounts/state.mjs (makeCtx) and home/hook.mjs, all dynamically inside the try (an import error is a silent exit 0);
 * hook.mjs loads the heavy modules on demand, after its cheap early exits.
 * Any error: exit 0 with no output (the failure goes to sync.log), so a prompt or a session start is never broken by this.
 */

import { appendFileSync, mkdirSync, writeSync } from 'node:fs';
import { join } from 'node:path';

const mode = process.argv[2] === 'clear' ? 'clear' : process.argv[2] === 'comments' ? 'comments' : 'prompt';

async function log(line) {
  try { const { STATE_DIR } = await import('./config.mjs'); mkdirSync(STATE_DIR, { recursive: true }); appendFileSync(join(STATE_DIR, 'sync.log'), `${new Date().toISOString()}  ${line}\n`); } catch { /* ignore */ }
}

try {
  const { loadConfig } = await import('./config.mjs');
  const { makeCtx } = await import('./accounts/state.mjs');
  const { homeHookText, readoptHome, readHookInput } = await import('./home/hook.mjs');
  const input = await readHookInput();
  // 0.10.0: a Remote Control reconnect message (accounts/rcquiet.mjs) spends no relay claim and gets no instruction
  if (mode === 'prompt' && (await import('./accounts/rcquiet.mjs')).isReconnectPrompt(input?.prompt)) process.exit(0);
  if (mode === 'comments') {
    const { commentsHookText } = await import('./home/comments-cmd.mjs');
    const text = await commentsHookText(makeCtx(), input, { cfg: loadConfig(), log });
    if (text) { try { writeSync(1, `${JSON.stringify({ hookSpecificOutput: { hookEventName: input?.hook_event_name === 'PostToolUseFailure' ? 'PostToolUseFailure' : 'PostToolUse', additionalContext: text } })}\n`); } catch { /* no stdout */ } }
  } else if (mode === 'clear') {
    if (await readoptHome(makeCtx(), input)) await log('home-hook clear: home.json follows the new session id');
  } else {
    const text = await homeHookText(makeCtx(), input, { cfg: loadConfig() });
    if (text) {
      await log('home-hook: instruction given');
      try { writeSync(1, `${JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: text } })}\n`); } catch { /* no stdout */ }
    }
  }
} catch (e) { await log(`home-hook ${mode} failed: ${e?.message || e}`); }
process.exit(0);
