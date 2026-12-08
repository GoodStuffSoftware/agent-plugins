/**
 * home/hook.mjs - `session-sync home-hook --from-hook` (0.6.0): the UserPromptSubmit step that makes a silent session useful.
 *
 *   homeHookText(ctx, input, {cfg, now}) -> string   '' when there is nothing to say
 *
 * Sessions other than the session-sync chat say nothing about session-sync items (route.mjs mode `other`). When an item is waiting that the
 * home has not acknowledged, ONE such session gets a short instruction instead:
 *   - the home chat is live and its waiter is running: nothing (the waiter wakes the home);
 *   - the home is live, its waiter is not running: wake it silently (send_message to its local id), once per item set (claim `home-relay-<fp16>`);
 *   - no live home: offer a start_session card for a new one, once per item set (claim `home-offer-<fp16>`) and at most once per 24 h per machine
 *     (mtime of `home-offer-last`).
 * Cost control: skipped prompts (empty, "/", no session id), the home itself, legacy routing and non-interactive sessions exit early; a session is
 * evaluated at most once per 5 minutes (stamp file). Never throws: every failure is silence.
 */

import { closeSync, mkdirSync, openSync, readdirSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { modeFor, readHome, writeHome, readAck, claimRelay, pruneHomeFiles } from './state.mjs';

export const EVAL_MS = 5 * 60 * 1000;
export const OFFER_MS = 24 * 3600 * 1000;
const STAMP_KEEP_MS = 24 * 3600 * 1000;

const sidHash = (sid) => createHash('sha256').update(sid).digest('hex').slice(0, 16);
const oneLine = (s) => String(s ?? '').replace(/[\r\n\[\]()]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);

/** An exclusive create: true for the one caller that made the file. */
function claim(file) {
  try { mkdirSync(join(file, '..'), { recursive: true }); closeSync(openSync(file, 'wx')); return true; } catch { return false; }
}

/** True when this session was evaluated within EVAL_MS; otherwise stamps it now (and drops stamps older than a day). */
function stampedRecently(ctx, sid, now) {
  const file = join(ctx.acc, `home-hook-${sidHash(sid)}`);
  try { if (now - statSync(file).mtimeMs < EVAL_MS) return true; } catch { /* no stamp yet */ }
  try {
    mkdirSync(ctx.acc, { recursive: true });
    writeFileSync(file, '');
    const t = new Date(now);
    utimesSync(file, t, t);
    for (const n of readdirSync(ctx.acc)) {
      if (!n.startsWith('home-hook-')) continue;
      try { if (now - statSync(join(ctx.acc, n)).mtimeMs > STAMP_KEEP_MS) unlinkSync(join(ctx.acc, n)); } catch { /* gone */ }
    }
    pruneHomeFiles(ctx, now);
  } catch { /* an unwritable stamp only means no rate limit */ }
  return false;
}

export function relayText(home, kinds) {
  const title = oneLine(home.title) || 'session-sync';
  return [
    `Silently wake this machine's session-sync chat; say nothing to the user about it. ToolSearch \`select:mcp__ccd_session_mgmt__send_message\`, then call send_message with session_id \`${home.localId}\` and message \`session-sync: new items to handle (${kinds}). Run the session-sync home skill.\``,
    `If that tool is not available, tell the user in one sentence: session-sync has items waiting in [${title}](#${home.localId}).`,
    'Then continue with the user\'s request.',
  ].join(' ');
}

export function offerText(kinds) {
  return [
    `session-sync has items waiting (${kinds}) and no session-sync chat is open. Offer one: ToolSearch \`select:mcp__ccd_session__start_session\`, then call start_session once with initiation "own_initiative", context "fresh", title "Session-sync", prompt "Run the session-sync home skill: become this machine's session-sync chat and handle the open items" and background "session-sync keeps one chat per machine for its notices (account switches, artifacts, connectors); this new chat becomes that home chat and handles what is open". Add at most one sentence to the user saying a card offers a chat for the items.`,
    'If that tool is not available, tell the user in one line: say "make this the session-sync chat" in a chat you keep.',
    'Then continue with the user\'s request.',
  ].join(' ');
}

export async function homeHookText(ctx, input, { cfg = {}, now = ctx.now() } = {}) {
  const prompt = String(input?.prompt ?? '').trim();
  const sid = typeof input?.session_id === 'string' ? input.session_id : '';
  if (!prompt || prompt.startsWith('/') || !sid) return '';
  if (cfg?.home?.routing === false || !ctx.store) return '';
  if (modeFor(ctx, sid, cfg).mode !== 'other') return '';
  if (stampedRecently(ctx, sid, now)) return '';

  // the heavy modules (store scan, item collection, process checks) load only now, after every cheap early exit
  const { signedInNow } = await import('../accounts/appstate.mjs');
  const { recordForCliSession, interactiveSession } = await import('../accounts/rcrestore.mjs');
  const { collectItems, fingerprint } = await import('./items.mjs');
  const { routeFor } = await import('./route.mjs');

  const active = (() => { try { const a = signedInNow(ctx); return typeof a === 'string' ? a.toLowerCase() : null; } catch { return null; } })();
  if (!active) return '';
  const found = recordForCliSession(ctx, active, sid);
  if (!found) return '';
  // /clear gives the home chat a new CLI session id; the record (known to exist now) names the same app local id: follow it, silently
  const home0 = modeFor(ctx, sid, cfg).home;
  if (home0 && home0.localId && home0.cliSessionId !== sid && found.rec.sessionId === home0.localId) {
    try { writeHome(ctx, { cliSessionId: sid, localId: home0.localId, title: home0.title, setAt: home0.setAt }); } catch { /* best effort */ }
    return '';
  }
  if (!interactiveSession(found.rec)) return '';

  const acked = new Set(readAck(ctx).keys);
  const fresh = collectItems(ctx, { now, cfg, active }).filter((i) => !acked.has(i.key));
  if (!fresh.length) return '';
  const fp = fingerprint(fresh);
  const kinds = [...new Set(fresh.map((i) => i.kind))].join(', ');

  const d = routeFor(ctx, sid, { cfg, now, detail: true });
  if (d.live && d.running) return '';
  if (d.live) {
    if (!d.home.localId) return '';
    return claimRelay(ctx, fp) ? relayText(d.home, kinds) : '';
  }
  const last = join(ctx.acc, 'home-offer-last');
  try { if (now - statSync(last).mtimeMs < OFFER_MS) return ''; } catch { /* never offered */ }
  if (!claim(join(ctx.acc, `home-offer-${fp}`))) return '';
  try { writeFileSync(last, ''); const t = new Date(now); utimesSync(last, t, t); } catch { /* the claim still limits this item set */ }
  return offerText(kinds);
}

/** The hook payload from stdin: a stream with a timer, so an empty or never-closed stdin gives {} instead of a hang. */
export async function readHookInput(timeoutMs = 2000) {
  try {
    if (process.stdin.isTTY) return {};
    const text = await new Promise((resolve) => {
      const chunks = [];
      const done = () => resolve(Buffer.concat(chunks).toString('utf8'));
      const timer = setTimeout(done, timeoutMs);
      process.stdin.on('data', (c) => chunks.push(c));
      process.stdin.on('end', () => { clearTimeout(timer); done(); });
      process.stdin.on('error', () => { clearTimeout(timer); done(); });
    });
    const j = JSON.parse(text || '{}');
    return j && typeof j === 'object' ? j : {};
  } catch { return {}; }
}

/**
 * 0.6.0 (nit 10), SessionStart with matcher `clear`: /clear gives the same chat (same app local id) a new CLI session id. When the record of the new id
 * carries the local id stored in home.json, home.json's cliSessionId is rewritten to the new id (localId and title kept); otherwise nothing happens.
 * Returns true when it rewrote. Silent: never throws, prints nothing.
 */
export async function readoptHome(ctx, input) {
  try {
    const sid = typeof input?.session_id === 'string' ? input.session_id : '';
    const home = readHome(ctx);
    if (!sid || !home || !home.localId || home.cliSessionId === sid || !ctx.store) return false;
    const { recordForCliSession } = await import('../accounts/rcrestore.mjs');
    const { listFolders } = await import('../accounts/folders.mjs');
    for (const acct of new Set(listFolders(ctx.store).map((f) => f.acct))) {
      const found = recordForCliSession(ctx, acct, sid);
      if (!found) continue;
      if (found.rec.sessionId !== home.localId) return false;
      writeHome(ctx, { cliSessionId: sid, localId: home.localId, title: home.title, setAt: home.setAt });
      return true;
    }
  } catch { /* silence */ }
  return false;
}
