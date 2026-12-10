/**
 * home/comments-cmd.mjs - `session-sync comments <sub>` and the ArtifactComments hook body (0.7.0): watch | unwatch | list | seen.
 *
 *   commentsCommand(sub, args, {ctx, cfg, log, out}) -> Promise<exit code>     `--json` prints one JSON object
 *   commentsHookText(ctx, input, {cfg, log}) -> string                         '' = say nothing; else one additionalContext line
 *
 * The plugin makes no claude.ai call: the home chat reads the comments with ArtifactComments and reports them here with `seen`
 * (skills/home/SKILL.md). The registry and the pure logic are in comments.mjs.
 */

import { join, dirname } from 'node:path';
import { SID_RE } from './state.mjs';
import { lookupRecord } from './cmd.mjs';
import {
  readRegistry, writeRegistry, withRegistryLock, addWatch, removeWatch, dueEntries, dueAtOf, applySweep, parseThreads, pruneRegistry, settingsOf, artifactIdOf, urlOf, REFUSED_RE, isStale, ownedBy,
} from './comments.mjs';

export const COMMENTS_USAGE = 'usage: comments watch <url> --session <cliId> [--local <local_id>] | unwatch <url> --session <cliId> | list | seen <url> --threads "<id>:<n>[:r],..." [--failed]   (add --json for one JSON object)';

/** Title and owner of an artifact from the artifacts queue (artifacts.mjs shape, read only); nulls when it is not queued here. */
async function queueInfo(ctx, id) {
  try {
    const { readEntry } = await import('../artifacts.mjs');
    const e = readEntry(join(dirname(ctx.acc), 'artifact-queue'), id);
    return { title: e?.title ?? null, ownerAccount: e?.ownerAccount ?? null };
  } catch { return { title: null, ownerAccount: null }; }
}

/** The account the app is signed in as now (lower case), or null when it cannot be told. */
async function activeNow(ctx) {
  try { const { signedInNow } = await import('../accounts/appstate.mjs'); const a = signedInNow(ctx); return typeof a === 'string' && a ? a.toLowerCase() : null; } catch { return null; }
}

/** Register a session for an artifact: the cli id, the app's local id (the lookup `home set` uses), title and owner from the queue. Returns {entry, added}. */
async function register(ctx, cfg, { id, cliId, localId = null }) {
  const now = ctx.now();
  const q = await queueInfo(ctx, id);
  let local = localId;
  if (!local) { try { local = lookupRecord(ctx, cliId).localId; } catch { local = null; } }
  return withRegistryLock(ctx, () => {
    const reg = readRegistry(ctx);
    const r = addWatch(reg, { id, title: q.title, ownerAccount: q.ownerAccount, cliId, localId: local, now, pollMin: settingsOf(cfg).pollMin });
    writeRegistry(ctx, reg);
    return r;
  });
}

/**
 * PostToolUse, matcher ArtifactComments. A refused `watch` (the account minted no live channel) registers the session and answers with one
 * context line for that session only; `watch` with on:false removes the session; anything else is silence. Never throws.
 */
export async function commentsHookText(ctx, input, { cfg = {}, log = () => {} } = {}) {
  try {
    if (input?.tool_name !== 'ArtifactComments') return '';
    const ti = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
    if (String(ti.action ?? '').toLowerCase() !== 'watch') return '';
    const id = artifactIdOf(ti.url);
    const cliId = typeof input.session_id === 'string' ? input.session_id.toLowerCase() : '';
    if (!id || !SID_RE.test(cliId)) return '';
    if (ti.on === false || String(ti.on).toLowerCase() === 'false') {
      const removed = withRegistryLock(ctx, () => { const reg = readRegistry(ctx); const ok = removeWatch(reg, id, cliId); if (ok) writeRegistry(ctx, reg); return ok; });
      if (removed) log(`comments: session ${cliId.slice(0, 8)} stopped watching ${id}`);
      return '';
    }
    if (!settingsOf(cfg).relay) return '';
    // A refused watch may arrive as a PostToolUse result or, when the tool reports an error, as a PostToolUseFailure with `error` and no result.
    const resp = [input.tool_response ?? input.tool_output ?? null, input.error ?? null];
    let text = ''; try { text = JSON.stringify(resp); } catch { text = ''; }
    if (!REFUSED_RE.test(text)) return '';
    const r = await register(ctx, cfg, { id, cliId });
    log(`comments: session ${cliId.slice(0, 8)} registered for ${id}${r.added ? '' : ' (again)'}`);
    return 'session-sync relays new comments on this artifact to this session: its live watch is not available for this account, so session-sync checks it for you. When a session-sync message says there is new comment activity, read the comments with ArtifactComments read.';
  } catch (e) { try { log(`comments hook failed: ${e?.message || e}`); } catch { /* none */ } return ''; }
}

/** Where a registered session stands: live | archived | gone | unknown (no store to look in). Also refreshes a missing local id. */
function stateOf(ctx, s) {
  if (!ctx.store) return 'unknown';
  let r; try { r = lookupRecord(ctx, s.cliId); } catch { return 'unknown'; }
  if (!r.found) return 'gone';
  if (!s.localId && r.localId) s.localId = r.localId;
  return r.archived ? 'archived' : 'live';
}

export async function commentsCommand(sub, args, { ctx, cfg, log = () => {}, out = (s) => console.log(s), active: activeOpt } = {}) {
  const has = (f) => args.includes(f);
  const flag = (name) => { const i = args.indexOf(`--${name}`); return i >= 0 && i + 1 < args.length && !args[i + 1].startsWith('--') ? args[i + 1] : undefined; };
  const json = has('--json');
  const emit = (obj, text) => out(json ? JSON.stringify(obj, null, 2) : text);
  const fail = (msg, code = 2) => { console.error(msg); return code; };
  const now = ctx.now();
  const s = settingsOf(cfg);
  const active = sub === 'list' || sub === 'seen' ? (activeOpt !== undefined ? activeOpt : await activeNow(ctx)) : null;   // 0.9.7: the loaded account decides what is due
  const target = args.find((a, i) => !a.startsWith('--') && !(i > 0 && args[i - 1].startsWith('--') && !['--json', '--failed'].includes(args[i - 1])) && artifactIdOf(a));
  const sidOf = () => String(flag('session') ?? process.env.CLAUDE_CODE_SESSION_ID ?? process.env.CLAUDE_SESSION_ID ?? '').trim().toLowerCase();
  const ago = (t) => (t == null ? 'never' : `${Math.round((now - t) / 60000)} min ago`);

  if (sub === 'watch' || sub === 'unwatch') {
    const id = artifactIdOf(target);
    const cliId = sidOf();
    if (!id) return fail(`comments ${sub}: an artifact url (https://claude.ai/artifact/<id>) is required. ${COMMENTS_USAGE}`);
    if (!SID_RE.test(cliId)) return fail(`comments ${sub}: --session <cliId> is required (or run it inside the session).`);
    if (sub === 'watch') {
      const r = await register(ctx, cfg, { id, cliId, localId: flag('local') });
      log(`comments watch: ${cliId.slice(0, 8)} -> ${id}`);
      emit({ ok: true, relay: s.relay, entry: r.entry, added: r.added }, `Registered ${cliId.slice(0, 8)} for ${r.entry.url}${s.relay ? '' : ' (comments.relay is false: nothing is relayed until it is turned on)'}.`);
      return 0;
    }
    const removed = withRegistryLock(ctx, () => { const reg = readRegistry(ctx); const ok = removeWatch(reg, id, cliId); if (ok) writeRegistry(ctx, reg); return ok; });
    log(`comments unwatch: ${cliId.slice(0, 8)} -> ${id} (${removed ? 'removed' : 'was not registered'})`);
    emit({ ok: true, removed }, removed ? `Stopped relaying ${urlOf(id)} to ${cliId.slice(0, 8)}.` : 'That session was not registered for that artifact.');
    return 0;
  }

  if (sub === 'list') {
    const { reg, dropped } = withRegistryLock(ctx, () => {
      const reg = readRegistry(ctx);
      const before = JSON.stringify(reg.artifacts);
      const { dropped } = pruneRegistry(reg, now, (sess) => stateOf(ctx, sess));
      if (dropped.length || JSON.stringify(reg.artifacts) !== before) writeRegistry(ctx, reg);
      return { reg, dropped };
    });
    if (dropped.length) log(`comments list: pruned ${dropped.join(', ')}`);
    const due = new Set(dueEntries(reg, now, cfg, active).map((e) => e.artifactId));
    const entries = Object.values(reg.artifacts).sort((a, b) => (a.artifactId < b.artifactId ? -1 : 1)).map((e) => ({
      artifactId: e.artifactId, url: e.url, title: e.title, ownerAccount: e.ownerAccount, sessions: e.sessions, threads: Object.keys(e.seen).length,
      lastSweepAt: e.lastSweepAt, intervalMin: e.intervalMin, dueAt: dueAtOf(e, active), due: due.has(e.artifactId), watchable: ownedBy(e, active), failures: e.fail?.n ?? 0, stale: isStale(e, now),
    }));
    emit({ ok: true, relay: s.relay, pollMin: s.pollMin, maxPollMin: s.maxPollMin, pruned: dropped, entries },
      [`comment relay: ${s.relay ? 'on' : 'off'} (poll ${s.pollMin} min, up to ${s.maxPollMin})`, ...(entries.length ? entries.map((e) => `  ${e.due ? '[due]' : e.watchable ? '[live]' : '[wait]'} ${e.title ?? e.url}  ${e.url}  sessions ${e.sessions.length}  swept ${ago(e.lastSweepAt)}, every ${e.intervalMin} min`) : ['  nothing registered'])].join('\n'));
    return 0;
  }

  if (sub === 'seen') {
    const id = artifactIdOf(target);
    if (!id) return fail(`comments seen: an artifact url is required. ${COMMENTS_USAGE}`);
    const failed = has('--failed');
    const parsed = failed ? { ok: true, threads: {} } : (flag('threads') !== undefined || has('--threads') ? parseThreads(flag('threads') ?? '') : { ok: false, error: 'comments seen: --threads "<id>:<n>[:r],..." is required (an empty "" means no threads), or --failed when the read failed.' });
    if (!parsed.ok) return fail(parsed.error);
    const res = withRegistryLock(ctx, () => {
      const reg = readRegistry(ctx);
      const e = reg.artifacts[id];
      if (!e) return null;
      for (const sess of e.sessions) if (!sess.localId) stateOf(ctx, sess);
      const changed = applySweep(e, parsed.threads, now, cfg, { failed, active });
      writeRegistry(ctx, reg);
      return { e, changed };
    });
    if (!res) { emit({ ok: false, error: 'not-registered', url: urlOf(id) }, `${urlOf(id)} is not registered.`); return 1; }
    const { e, changed } = res;
    const targets = changed.length ? e.sessions.map((x) => ({ localId: x.localId, cliId: x.cliId, title: e.title })) : [];
    log(`comments seen: ${id} ${failed ? 'read failed' : `${Object.keys(parsed.threads).length} thread(s), ${changed.length} changed`}; next in ${e.intervalMin} min`);
    emit({ ok: true, url: e.url, title: e.title, failed, changed, targets, intervalMin: e.intervalMin, failures: e.fail?.n ?? 0, nextDueAt: dueAtOf(e, active) },
      [failed ? 'Read failed: sweep recorded, nothing else changed.' : changed.length ? `${changed.length} thread(s) with new activity:` : 'No new activity.',
        ...changed.map((c) => `  ${c.threadId}  ${c.reason}  (${c.n} comment${c.n === 1 ? '' : 's'})`),
        ...targets.map((t) => `  tell ${t.localId ?? '(no local id)'}  cli ${t.cliId}`), `next sweep in ${e.intervalMin} min`].join('\n'));
    return 0;
  }

  return fail(COMMENTS_USAGE);
}
