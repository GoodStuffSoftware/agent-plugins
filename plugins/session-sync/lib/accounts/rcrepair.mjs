/**
 * rcrepair.mjs - `accounts rc-repair` (0.5.8): the file-side steps of the standing fix for a Remote Control session that shows a random
 * name while its Claude process runs. The app-side steps (set_remote_control off, wake, set_remote_control on) are the skill's.
 *
 *   stop that conversation's CLI (only with --stop-cli), back up the transcript, append the CLI's own clear line, and later verify the
 *   last link is a fresh `cse_` id without `noHistoryBackfill`.
 *
 * An explicit manual action: it works whatever rcRestore.enabled is. Refuses (writes and stops nothing) when the record is mid-turn, when
 * the last link is already cleared or healthy (unless force), when a CLI is live without stopCli, and whenever the process list is unknown
 * or a stopped CLI is still listed. Only pids and ids are ever kept or printed, never a command line.
 *
 * 0.5.10: "stale" is wider than noHistoryBackfill: a link minted before the current sign-in began (any owner) is dead too (rcrestore.mjs
 * linkReason), and `--at-turn-end` queues the repair for the end of the session's own turn (a Stop hook picks the request up; see the
 * bottom of this file).
 *
 * Test seams: o.listProcs (async () => [{pid, ids, resume}] | null), o.stopPids ((pids) => any), o.acct, o.projects, o.now, o.rcLog.
 */
import { copyFileSync, mkdirSync, existsSync, unlinkSync, readdirSync, statSync, openSync, readSync, closeSync } from 'node:fs';
import { join } from 'node:path';
import { hostname } from 'node:os';
import { accPath, withAccountsLock, readJson, writeJsonAtomic } from './state.mjs';
import { readSignedIn, lockStartedAtMs } from './appstate.mjs';
import { readOwed, writeOwed, addOwed } from './rcowed.mjs';
import { accountRecords, bySession, eligible, hasHistorySuppression, findTranscript, lastBridgeEntry, lastLinkedEntry, hiddenNext, appendClearLine, appendTitleRows, pruneBackups, stamp, defaultProjects, linkReason, liveRelinkPass, LIVE_QUIET_MS, isGoneBounce, suppressedMint, suppressedClearable } from './rcrestore.mjs';
import { makeForeign, classifyAll, markLinksForgotten, suppressedClearedEntry, recentSwitch, readSweepDone, sweepRanFor, SWEEP_RECENT_MS, SWEEP_ATTENTION_MS } from './rclinks.mjs';
import { spawnStatus } from './rcspawn.mjs';
import { liveCliProcs, stopPids as realStopPids } from './proc.mjs';
import { launchViaHelper } from './launcher.mjs';
import { identityTarget, rewriteTranscript, settleTitle, readIdentityDone, identityRanFor } from './transcript-identity.mjs';
import { makeBusyGuard, treeFromProcs } from './rcbusy.mjs';
import { pendingCount, dropPending, readPending } from './identity-pending.mjs';
import { idleStopHomeBar } from '../home/state.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const refuse = (reason, text, extra = {}) => ({ ok: false, status: 'refused', reason, text, ...extra });

/** The refusal text of a turn that began while the repair was waiting (the same wherever it is noticed). */
const BECAME_ACTIVE = 'That session became active meanwhile. Nothing was changed.';

/** Size and mtime of the transcript now, or null when it cannot be read. */
function noteTranscript(file) { try { const st = statSync(file); return { size: st.size, mtimeMs: st.mtimeMs }; } catch { return null; } }

const CONVERSATION_ROWS = new Set(['user', 'assistant', 'queue-operation']);
const APPENDED_MAX = 4 * 1024 * 1024;
/**
 * 0.13.0 (review P1): was a conversation row (user, assistant, queued prompt) appended to the transcript since `before` (noteTranscript)? Rows the CLI or its hooks write at a turn end
 * (system, custom-title, agent-name, last-prompt, bridge-session, mode, file-history-snapshot, attachment, ...) are bookkeeping and do not count. Anything that cannot be judged counts as
 * a turn: no earlier note, a file that shrank or cannot be read, a row cut off at the end, a row that does not parse, more than APPENDED_MAX appended. Synchronous and short.
 */
function conversationSince(file, before) {
  if (!before) return true;
  let fd = -1;
  try {
    const size = statSync(file).size;
    if (size === before.size) return false;      // nothing was appended (a touched mtime alone is no turn)
    if (size < before.size || size - before.size > APPENDED_MAX) return true;
    fd = openSync(file, 'r');
    const buf = Buffer.alloc(size - before.size + (before.size > 0 ? 1 : 0));
    let got = 0;
    while (got < buf.length) { const n = readSync(fd, buf, got, buf.length - got, (before.size > 0 ? before.size - 1 : 0) + got); if (n <= 0) break; got += n; }
    if (got < buf.length) return true;
    let text = buf.toString('utf8');
    if (before.size > 0) { if (text[0] !== '\n') return true; text = text.slice(1); }   // the file ended inside a row when it was noted
    if (!text.endsWith('\n')) return true;                                    // the last appended row is not finished
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let o; try { o = JSON.parse(line); } catch { return true; }
      if (!o || typeof o !== 'object' || CONVERSATION_ROWS.has(o.type)) return true;
    }
    return false;
  } catch { return true; } finally { if (fd >= 0) { try { closeSync(fd); } catch { /* done */ } } }
}

/** The record (newest copy) of a local session id (`local_<uuid>`) or a CLI session id, or null. */
export function resolveSession(ctx, acct, id) {
  const want = String(id ?? '').trim().toLowerCase();
  const groups = bySession(accountRecords(ctx, acct));
  return groups.find((g) => String(g.rec.sessionId ?? '').toLowerCase() === want || String(g.rec.cliSessionId ?? '').toLowerCase() === want) ?? null;
}

const fresh = (b) => !!b && typeof b.bridgeSessionId === 'string' && b.bridgeSessionId.startsWith('cse_') && b.noHistoryBackfill !== true;

/** Read-only check of the last link of a transcript. */
export function verifyLink(transcript) {
  const b = lastBridgeEntry(transcript);
  return { link: b?.bridgeSessionId ?? null, noHistoryBackfill: b?.noHistoryBackfill === true, pass: fresh(b) };
}

/**
 * @param {object} ctx
 * @param {{id:string, stopCli?:boolean, dryRun?:boolean, force?:boolean, verify?:boolean, atTurnEnd?:boolean, acct?:string, projects?:string, now?:number, rcLog?:string|null,
 *   listProcs?:Function, stopPids?:Function, platform?:string, log?:Function}} o
 * @returns {Promise<{ok:boolean, status:string, reason?:string, text:string, [k:string]:any}>}
 */
export async function rcRepair(ctx, o = {}) {
  const log = o.log ?? (() => {});
  const id = String(o.id ?? '').trim().replace(/^local_/i, '');
  if (!UUID_RE.test(id) && !UUID_RE.test(String(o.id ?? '').trim())) return refuse('bad-id', 'Give a local session id (local_<uuid>) or a CLI session id (a uuid).');
  if (!ctx.store || !ctx.userData) return refuse('no-store', 'The Claude desktop session store was not found on this machine.');
  const acct = (o.acct ?? readSignedIn(ctx.userData)) || null;
  if (!acct) return refuse('no-account', 'No signed-in account was found.');
  const g = resolveSession(ctx, acct, o.id);
  if (!g) return refuse('no-record', 'No session of the signed-in account has that id.');
  const rec = g.rec;
  const cli = String(rec.cliSessionId ?? '').toLowerCase();
  if (!UUID_RE.test(cli)) return refuse('no-cli-session', 'That session has no CLI conversation id yet.');
  const transcript = findTranscript(o.projects ?? defaultProjects(), rec);
  if (!transcript) return refuse('no-transcript', 'The transcript of that session was not found.');
  const base = { session: rec.sessionId, cliSessionId: cli, title: rec.title ?? '' };
  const nowMs = () => o.now ?? ctx.now();

  if (o.verify) {
    const v = verifyLink(transcript);
    return { ok: v.pass, status: v.pass ? 'verified' : 'verify-failed', ...base, ...v,
      text: `Last link ${v.link === null ? '(none)' : v.link === '' ? '(cleared)' : v.link}, noHistoryBackfill ${v.noHistoryBackfill ? 'yes' : 'no'}: ${v.pass ? 'PASS' : 'FAIL'}.` };
  }

  if (rec.isRunning === true && o.atTurnEnd !== true) return refuse('mid-turn', 'That session is mid-turn. Wait until it is idle.', base);   // a request for the end of the turn is made mid-turn by definition
  // 0.5.20: the waiter serves a kept request without the session's own Stop hook, so the record's flag is not the only gate: a transcript written
  // within quietMs means a turn has just started (or is running) even if the record does not say so yet (liveRelinkPass asks the same, LIVE_QUIET_MS).
  if (o.quietMs > 0) {
    let age = null; try { age = nowMs() - statSync(transcript).mtimeMs; } catch { /* unreadable: the repair itself fails later */ }
    if (age !== null && age < o.quietMs) return refuse('mid-turn', 'That session wrote its transcript a moment ago, so it may be mid-turn. Wait until it is idle.', base);
  }
  const entry = lastBridgeEntry(transcript);
  // stale: noHistoryBackfill, minted under another account, or minted before this sign-in began (read only: nothing is kept). An explicit
  // repair does not apply the automatic passes' gone-bounce guard (isGoneBounce): the user asked for this session.
  const fc = makeForeign(ctx, acct, { rcLog: o.rcLog });
  const linkWhy = entry?.bridgeSessionId ? linkReason(fc, entry, transcript, { guard: false }) : null;
  // 0.13.0: also stale when the next link would start with the history hidden (the mark, no owner, another owner): judged on the last row WITH an id, because
  // a clear row appended after it never helped (the CLI skips clear rows). 0.9.5: the transcript's credential_org rows must name the loaded account too.
  const idTarget = o.identity === false ? null : identityTarget(ctx, acct);
  const linked = entry?.bridgeSessionId ? entry : (idTarget ? lastLinkedEntry(transcript, { ctx, remember: o.dryRun !== true }) : null);
  const hid = hiddenNext(linked, idTarget);
  const reason = linkWhy ?? (hid ? `hidden history (${hid})` : null);
  const stale = reason !== null;
  if (!stale && o.force !== true) {
    const why = !entry ? 'has no link line' : !entry.bridgeSessionId ? 'is already cleared' : 'is healthy (not noHistoryBackfill, not minted before this sign-in)';
    return refuse('not-stale', `The last link ${why}; nothing to repair. --force appends the clear line anyway.`, { ...base, link: entry?.bridgeSessionId ?? null });
  }
  if (o.atTurnEnd) {
    const w = writeTurnEndRequest(ctx, { cliSessionId: cli, session: rec.sessionId, force: o.force === true, now: nowMs() });
    return { ok: true, status: 'queued', ...base, link: entry?.bridgeSessionId ?? null, why: reason, request: w.file,
      text: `Queued: when this session's turn ends, its CLI is stopped and the stale link (${entry?.bridgeSessionId || '(none)'}${reason ? `, ${reason}` : ', forced'}) is cleared after a backup. The session comes back on your next message and Remote Control reconnects then, named with the session title. Needs the session-sync Stop hook (installed with the plugin).` };
  }

  const list = o.listProcs ?? (() => liveCliProcs({ platform: o.platform ?? ctx.platform }));
  const stopFn = o.stopPids ?? ((pids) => realStopPids(pids));
  const mine = (procs) => procs.filter((p) => p.ids.includes(cli));
  let procs = await list();
  if (procs == null) return refuse('unknown-processes', 'The process list could not be read, so a live CLI cannot be ruled out. Nothing was changed.', base);
  let live = mine(procs);
  if (live.length && o.stopCli !== true) {
    return refuse('cli-live', `A CLI is running for that conversation (pid ${live.map((p) => p.pid).join(', ')}). Re-run with --stop-cli to stop it.`, { ...base, pids: live.map((p) => p.pid) });
  }
  const toStop = live.filter((p) => p.resume.includes(cli)).map((p) => p.pid);
  if (live.length && toStop.length < live.length) {
    return refuse('cli-not-stoppable', `A CLI for that conversation (pid ${live.filter((p) => !p.resume.includes(cli)).map((p) => p.pid).join(', ')}) does not name it with --resume, so it is not stopped here. Nothing was changed.`, { ...base, pids: live.map((p) => p.pid) });
  }
  if (o.dryRun) {
    const idDry = idTarget ? rewriteTranscript(transcript, idTarget, { apply: false, links: 'force' }) : null;
    const idRows = idDry?.rows ?? 0; const hsRows = idDry?.hs ?? 0; const linkRows = idDry?.links ?? 0;
    return { ok: true, status: 'dry-run', ...base, identityRows: idRows, historySuppressionRows: hsRows, linkRows, link: entry?.bridgeSessionId ?? linked?.bridgeSessionId ?? null, why: reason, wouldStop: toStop, wouldClear: true, forced: !stale,
      text: `Dry run: would ${toStop.length ? `stop pid ${toStop.join(', ')}, ` : ''}back up the transcript and ${linkRows ? `rewrite ${linkRows} link row(s) into clear rows` : 'append the clear line'} (last link ${entry?.bridgeSessionId || linked?.bridgeSessionId || '(none)'}${stale ? `, ${reason}` : ', forced'}).${idRows ? ` ${idRows} identity row(s) would be rewritten to the loaded account.` : ''}${hsRows ? ` ${hsRows} history-suppression row(s) would be deleted.` : ''}` };
  }

  // the lock is taken before the stop, so a held lock leaves the CLI running; a stop is always reported, whatever follows
  let result = null;
  let stopped = [];
  // 0.13.0: the busy guard; with an injected process list the tree is that list (claude pids only, no children), so a test never starts PowerShell
  const guard = o.busyGuard ?? makeBusyGuard(ctx, { listTree: o.listTree ?? (o.listProcs ? async () => treeFromProcs(procs) : undefined), now: nowMs, platform: o.platform ?? ctx.platform });
  const lock = await withAccountsLock(ctx, async () => {
    try {
      const g2 = resolveSession(ctx, acct, o.id);
      if (g2?.rec.isRunning === true) { result = refuse('mid-turn', BECAME_ACTIVE, base); return; }
      if (live.length) {
        // 0.13.0 (A4): never stop a CLI that has work in the background (a shell, a helper, a waiting question); asked again right here, after the lock, with a fresh listing.
        // "Cannot tell" is busy. The request stays (RETRY_REASONS): the next turn end or the waiter asks again.
        const noted = noteTranscript(transcript);   // review P1: the guard's fresh listing can take up to 20 s, and a turn may start in that gap
        const b = await guard.check({ cliSessionId: cli, transcript }, { ownTurnEnd: o.ownTurnEnd === true, fresh: true });
        if (b.busy) { result = refuse('busy-background', `That session still has work in the background (${b.reason}${b.detail ? `: ${b.detail}` : ''}), or that cannot be told. The CLI was not stopped and nothing was written.`, { ...base, busy: b.reason }); return; }
        // the record and the transcript once more, as the last reads before the stop: a turn that began meanwhile is not cut. The request stays (RETRY_REASONS: mid-turn). Nothing slow goes between here and stopFn.
        const g3 = resolveSession(ctx, acct, o.id);
        if (g3?.rec.isRunning === true || conversationSince(transcript, noted)) { result = refuse('mid-turn', BECAME_ACTIVE, base); return; }
        stopped = stopFn(toStop) ?? [];
        procs = await list();
        if (procs == null) { result = refuse('unknown-processes', `The process list could not be read after stopping the CLI (stopped pid ${stopped.join(', ') || 'none'}). Nothing was written.`, { ...base, stopped }); return; }
        live = mine(procs);
        if (live.length) { result = refuse('cli-still-live', `A CLI for that conversation is still listed after the stop (pid ${live.map((p) => p.pid).join(', ')}). Nothing was written.`, { ...base, stopped, pids: live.map((p) => p.pid) }); return; }
      }
      const again = lastBridgeEntry(transcript);
      if (again?.bridgeSessionId !== entry?.bridgeSessionId) { result = refuse('changed', `The last link changed meanwhile${stopped.length ? ` (the CLI was already stopped, pid ${stopped.join(', ')})` : ''}. Nothing was written; run it again.`, { ...base, stopped }); return; }
      const dir = accPath(ctx, 'rc-restore', 'backup', stamp(nowMs()));
      mkdirSync(dir, { recursive: true });
      const backup = join(dir, `${cli}.jsonl`);
      copyFileSync(transcript, backup);
      // the backup above already holds the original, so the rewrite takes none (backupDir null); the CLI is stopped, so live is an empty set
      let identity = null;
      if (idTarget) {
        // 0.13.0: links 'force': every link row becomes a clear row (the CLI skips clear rows when it looks for the last link, so an appended one never helped); the ids that leave are dated first
        identity = rewriteTranscript(transcript, idTarget, { apply: true, links: 'force', live: new Set(), backupDir: null, quietMs: 0, ctx, now: nowMs(), log, beforeLinks: (ids) => classifyAll(fc, ids, transcript), ...(o.writeSeams ?? {}) });
        if (identity.status === 'aborted' || identity.status === 'error') { result = refuse('identity-failed', `The identity rewrite failed (${identity.reason ?? identity.status})${stopped.length ? `; the CLI was already stopped, pid ${stopped.join(', ')}` : ''}. ${identity.damaged ? `THE TRANSCRIPT MAY BE TRUNCATED: the finished copy is ${identity.tmp}, the original is in ${dir}.` : 'Nothing else was written; run it again.'}`, { ...base, stopped, backup }); return; }
      }
      if (identity && (identity.status === 'changed' || identity.status === 'unchanged')) dropPending(ctx, transcript);   // 0.9.7: fixed here, so the pending list no longer owes it
      const identityRows = identity?.status === 'changed' ? identity.rows : 0;
      const hsRows = identity?.status === 'changed' ? (identity.hs ?? 0) : 0;
      const linkRows = identity?.status === 'changed' ? (identity.links ?? 0) : 0;
      if (linkRows > 0) {
        settleTitle(transcript, cli, rec.title, ctx);   // the link rows are clear rows now: only the title rows go in the tail (the mtime is put back)
        try { fc.flush(); } catch { /* dating the ids is a nicety */ }
        try { markLinksForgotten(ctx, cli, { atMs: nowMs(), signInAt: fc.signInStart ?? null, why: hid ?? 'repair' }); } catch { /* a guard: a missing entry only allows one more clear */ }
      } else {
        appendClearLine(transcript, cli);
        appendTitleRows(transcript, cli, rec.title);   // 0.9.10: order is rewrite, clear, title rows; the next mint reads the title from the tail
      }
      try { pruneBackups(ctx, nowMs()); } catch { /* best effort */ }
      log(`rc-repair: ${rec.sessionId}: cleared ${entry?.bridgeSessionId ?? '(none)'}; stopped ${stopped.length ? stopped.join(',') : 'none'}; backup ${dir}`);
      result = { ok: true, status: 'cleared', ...base, link: entry?.bridgeSessionId ?? null, stopped, backup, identityRows, historySuppressionRows: hsRows, linkRows, writePath: identity?.writePath ?? null,
        text: `Cleared the link ${entry?.bridgeSessionId || linked?.bridgeSessionId || '(none)'}${linkRows ? ` (${linkRows} link row(s) rewritten into clear rows)` : ''}${stopped.length ? ` after stopping pid ${stopped.join(', ')}` : ''}${identityRows ? `; ${identityRows} identity row(s) rewritten to the loaded account` : ''}${hsRows ? `; ${hsRows} history-suppression row(s) deleted` : ''}${identity?.writePath === 'in-place' ? ' (written in place after the rename was refused)' : ''}; backup ${backup}. Next: wake the session and turn Remote Control on, then run rc-repair --verify.` };
    } catch (err) {
      result = refuse('failed', `The repair failed: ${String(err?.message ?? err).slice(0, 200)}${stopped.length ? ` (the CLI was already stopped, pid ${stopped.join(', ')})` : ''}.`, { ...base, stopped });
    }
  });
  if (!lock.ok) return refuse('locked', 'Another accounts pass holds the lock. Nothing was written; run it again.', { ...base, stopped });
  // 0.13.0: a repair that stopped a process leaves the chat without a CLI, whether or not the write then succeeded: it is owed a wake (the owed list, stage 2, hooks in here). Never throws.
  if (stopped.length) { try { await (o.noteOwed ?? noteOwedAfterRepair)(ctx, cli, { now: o.now, sleep: o.noteSleep, log }); } catch { /* the owed list is a help, not part of the repair */ } }
  return result;
}

/**
 * 0.14.1 (rcTrim.idleStop): stop the CLI of an idle chat so it can be trimmed, with rc-repair's own gates and stop: the accounts lock, not mid-turn, every CLI of
 * the chat named by --resume, never the session-sync home chat, the busy guard (background work, open tool call, "cannot tell" = busy) with a fresh listing, nothing appended since, and a second
 * listing that must show it gone. Nothing is written and the chat is not put on the owed list: it comes back on the user's next message.
 * o: { id (session id), cli, transcript, acct, now, listProcs, stopPids, busyGuard, listTree, platform }. Returns { ok, reason, stopped, attempted }: attempted is
 * true once the stop was called, whatever came of it (the caller then stops nothing else). Never throws.
 */
export async function stopIdleCli(ctx, o = {}) {
  let stopped = []; let attempted = false;
  const no = (reason) => ({ ok: false, reason, stopped, attempted });
  try {
    const acct = (o.acct ?? readSignedIn(ctx.userData)) || null;
    const cli = String(o.cli ?? '').toLowerCase();
    if (!acct || !UUID_RE.test(cli) || !o.transcript) return no('bad-request');
    const list = o.listProcs ?? (() => liveCliProcs({ platform: o.platform ?? ctx.platform }));
    const nowMs = () => o.now ?? ctx.now();
    let procs = null;
    const guard = o.busyGuard ?? makeBusyGuard(ctx, { listTree: o.listTree ?? (o.listProcs ? async () => treeFromProcs(procs) : undefined), now: nowMs, platform: o.platform ?? ctx.platform });
    const running = () => { const g = resolveSession(ctx, acct, o.id); return !g || g.rec.isRunning === true; };
    const lock = await withAccountsLock(ctx, async () => {
      procs = await list();
      if (procs == null) return no('unknown-processes');
      const live = procs.filter((p) => p.ids.includes(cli));
      if (!live.length) return no('no-cli');
      // the home chat, also when the process to stop names it beside this chat's id
      const bar = idleStopHomeBar(ctx, { id: o.id, clis: [cli, ...live.flatMap((p) => p.ids)] });
      if (bar) return no(bar);   // also when home.json cannot say which chat is the home
      if (live.some((p) => !p.resume.includes(cli))) return no('cli-not-stoppable');
      if (running()) return no('mid-turn');
      const noted = noteTranscript(o.transcript);
      const b = await guard.check({ cliSessionId: cli, transcript: o.transcript }, { fresh: true });
      if (b.busy) return no(`busy-background: ${b.reason}`);
      if (running() || conversationSince(o.transcript, noted)) return no('mid-turn');
      attempted = true;
      stopped = (o.stopPids ?? ((pids) => realStopPids(pids)))(live.map((p) => p.pid)) ?? [];
      procs = await list();
      if (procs == null) return no('unknown-processes');
      return procs.some((p) => p.ids.includes(cli)) ? no('cli-still-live') : { ok: true, reason: null, stopped, attempted };
    });
    return lock.ok ? lock.value : no('locked');
  } catch (e) { return no(String(e?.message ?? e).slice(0, 200)); }
}

/**
 * 0.13.0 (rc-fixes-plan 3.4, 5): the chat whose process a repair stopped is owed a wake: it goes on the owed list (rc-owed.json, why 'repair'), so the next batch brings it
 * back, and it leaves the list by itself once its CLI is live again with a link (dropOwed). Called with the chat's CLI session id after the repair released the lock, so it takes
 * the accounts lock itself (three tries with a short wait: another pass holds it only briefly). Only a chat that is eligible for the restore is added; a missing owed file is made.
 * Returns 'added' | 'skipped' (no account, no record, not eligible) | 'locked'. Never throws.
 * o: { now, sleep (ms) => Promise, log, tries, waitMs }
 */
export async function noteOwedAfterRepair(ctx, cli, o = {}) {
  try {
    const acct = readSignedIn(ctx.userData);
    if (!acct) return 'skipped';
    const found = resolveSession(ctx, acct, cli);
    if (!found || !eligible(found.rec) || !found.rec.sessionId) return 'skipped';
    const sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    for (let i = 0; i < (o.tries ?? 3); i++) {
      if (i) await sleep(o.waitMs ?? 250);
      const lock = await withAccountsLock(ctx, async () => {
        const file = accPath(ctx, 'rc-owed.json');
        writeOwed(file, addOwed(readOwed(file), found.rec.sessionId, { now: o.now ?? ctx.now(), start: lockStartedAtMs(ctx) || 0, acct, why: 'repair' }));
      });
      if (lock.ok) { o.log?.(`rc-owed: a repaired chat goes on the owed list (${String(cli).slice(0, 8)}), account ${String(acct).slice(0, 8)}`); return 'added'; }
    }
    return 'locked';
  } catch { return 'skipped'; }
}

/* ------------------------------------------------------------------ relink at the end of the session's own turn (0.5.10) */

/**
 * A session cannot clear its own link: its CLI holds the link in memory and appends to the transcript. `accounts rc-repair <id>
 * --at-turn-end` therefore only RECORDS a request (accounts/rc-turn-end/<cliSessionId>.json). The Stop hook (`rc-turn-end --from-hook`)
 * of that session sees the request when the turn ends and starts one hidden, detached helper (launcher.mjs launchViaHelper: the hook's
 * own node exits at once; the real process is started outside the app's job) that waits about 2 s, runs the rc-repair --stop-cli path
 * above, and deletes the request. No polling and no quiet window. The session comes back on its next message (the app resumes it), and
 * Remote Control reconnects then with a fresh link named after the session title.
 */
export const TURN_END_DELAY_MS = 2000;
/** A request older than this was never served (the session ended some other way): dropped, never acted on. */
export const TURN_END_MAX_AGE_MS = 6 * 3600 * 1000;
/** The hook starts the helper at most this many times per request, and not again within TURN_END_GAP_MS (a helper that is still working). */
export const TURN_END_MAX_LAUNCHES = 3;
export const TURN_END_GAP_MS = 60 * 1000;
const SAFE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const turnEndDir = (ctx) => accPath(ctx, 'rc-turn-end');
export const turnEndFile = (ctx, cliSessionId) => join(turnEndDir(ctx), `${String(cliSessionId).toLowerCase()}.json`);

/** Record the request. Atomic; a second request for the same conversation replaces the first. */
export function writeTurnEndRequest(ctx, { cliSessionId, session, force = false, now }) {
  const file = turnEndFile(ctx, cliSessionId);
  writeJsonAtomic(file, { v: 1, cliSessionId: String(cliSessionId).toLowerCase(), session: session ?? null, force: force === true, at: now ?? ctx.now(), launches: 0, launchedAt: 0 });
  return { file };
}

/** Delete the request (and the `.bak` the atomic writer leaves). Never throws. */
export function removeTurnEndRequest(ctx, cliSessionId) {
  const file = turnEndFile(ctx, cliSessionId);
  for (const f of [file, `${file}.bak`]) { try { unlinkSync(f); } catch { /* none */ } }
}

/**
 * The Stop hook: is there a request for THIS session? If so, start the helper and return at once. Never throws, never waits.
 * input: the hook's stdin JSON ({session_id, ...}). o: { now, launch(args) (test seam; default launchViaHelper), log(line) }
 * @returns {{launched:boolean, reason:string}}  reason: none | bad-session | expired | in-flight | launched | launch-failed
 */
export function turnEndHook(ctx, input, o = {}) {
  try {
    const id = String(input?.session_id ?? '').toLowerCase();
    if (!SAFE_ID.test(id)) return { launched: false, reason: 'bad-session' };
    if (!ctx?.acc || !existsSync(turnEndFile(ctx, id))) return { launched: false, reason: 'none' };   // the usual turn: one stat
    const now = o.now ?? ctx.now();
    const req = readJson(turnEndFile(ctx, id), null);
    if (!req || req.cliSessionId !== id || !(now - req.at < TURN_END_MAX_AGE_MS) || (req.launches ?? 0) >= TURN_END_MAX_LAUNCHES) {
      removeTurnEndRequest(ctx, id);
      return { launched: false, reason: 'expired' };
    }
    if (now - (req.launchedAt ?? 0) < TURN_END_GAP_MS) return { launched: false, reason: 'in-flight' };
    writeJsonAtomic(turnEndFile(ctx, id), { ...req, launches: (req.launches ?? 0) + 1, launchedAt: now });
    const r = (o.launch ?? ((args) => launchViaHelper(args, { ctx })))(['accounts', 'rc-turn-end-run', id]);
    o.log?.(`rc-turn-end: ${id.slice(0, 8)}: ${r.ok ? 'helper started' : `helper NOT started (${r.error ?? 'unknown'})`}`);
    return { launched: r.ok === true, reason: r.ok ? 'launched' : 'launch-failed' };
  } catch (e) {
    try { o.log?.(`rc-turn-end failed: ${e?.message ?? e}`); } catch { /* never fail a turn */ }
    return { launched: false, reason: 'error' };
  }
}

/** Refusals that leave the request in place, so the next Stop hook tries again (bounded by TURN_END_MAX_LAUNCHES). */
const RETRY_REASONS = new Set(['locked', 'unknown-processes', 'cli-still-live', 'failed', 'changed', 'mid-turn', 'busy-background']);

/**
 * The helper: wait, then the existing `--stop-cli` repair for the request's conversation, then delete the request. A mid-turn refusal (the
 * app has not yet marked the turn as ended) is retried a few times, TURN_END_DELAY_MS apart. A refusal because another pass holds the accounts
 * lock (several helpers end at once, or a sweep runs) is retried too, with growing waits and jitter, for up to TURN_END_LOCK_WAIT_MS: an idle
 * session has no next turn to try again at (0.5.20).
 * o: { cliSessionId, delayMs, midTurnTries (5), lockWaitMs (90 s), random() (jitter seam), sleep(ms), log(line), + rcRepair's seams: listProcs, stopPids, acct, projects, now, rcLog, platform }
 * @returns {Promise<{ran:boolean, reason?:string, result?:object}>}
 */
export async function runTurnEnd(ctx, o = {}) {
  const id = String(o.cliSessionId ?? '').toLowerCase();
  const log = o.log ?? (() => {});
  if (!SAFE_ID.test(id)) return { ran: false, reason: 'bad-session' };
  const req = readJson(turnEndFile(ctx, id), null);
  if (!req || req.cliSessionId !== id) return { ran: false, reason: 'no-request' };
  const sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  await sleep(o.delayMs ?? TURN_END_DELAY_MS);
  const { cliSessionId: _a, delayMs: _b, midTurnTries: _c, sleep: _d, lockWaitMs: _e, random: _f, ...seams } = o;
  const lockWaitMs = o.lockWaitMs ?? TURN_END_LOCK_WAIT_MS;
  const random = o.random ?? Math.random;
  let r = null; let lockWaited = 0; let lockTries = 0; let backoff = 1000;
  for (;;) {
    for (let i = 0; i < Math.max(1, o.midTurnTries ?? 5); i++) {
      // 0.13.0: ownTurnEnd (default: the Stop hook's helper): the chat's own short-lived hook processes are not background work; the waiter's serve passes false
      r = await rcRepair(ctx, { ...seams, ownTurnEnd: o.ownTurnEnd ?? true, id, stopCli: true, force: req.force === true, log });
      if (r.reason !== 'mid-turn') break;
      await sleep(o.delayMs ?? TURN_END_DELAY_MS);
    }
    if (r.reason !== 'locked' || lockWaited >= lockWaitMs) break;
    const wait = Math.round(backoff * (0.5 + random()));   // 0.5x to 1.5x: helpers that collided do not collide again
    await sleep(wait);
    lockWaited += wait; lockTries++; backoff = Math.min(backoff * 2, 10_000);
  }
  if (lockTries) log(`rc-turn-end: ${id.slice(0, 8)}: the accounts lock was busy, ${lockTries} retr${lockTries === 1 ? 'y' : 'ies'} over ${Math.round(lockWaited / 1000)} s`);
  const keep = !r.ok && RETRY_REASONS.has(r.reason);
  if (!keep) removeTurnEndRequest(ctx, id);
  log(`rc-turn-end: ${id.slice(0, 8)}: ${r.ok ? r.status : `refused (${r.reason})`}${keep ? ', request kept for the next turn' : ''}`);
  return { ran: true, result: r, kept: keep };
}

/** How long a helper keeps retrying a busy accounts lock before it keeps the request. */
export const TURN_END_LOCK_WAIT_MS = 90 * 1000;
/** The waiter serves a kept request itself, at most this many times (looks that find the session mid-turn do not count). */
export const TURN_END_WAITER_MAX_TRIES = 5;
/** The waiter looks at a kept request again no sooner than this after its own try (the waiter keeps the time in memory). */
export const TURN_END_WAITER_GAP_MS = 2 * 60 * 1000;
/** 0.13.0 (review R5): a request whose chat still had work in the background (or whose turn began in the gap) is not a try, but each such look lists the processes, so it is not due again for this long (kept in the request: `busyAt`). */
export const TURN_END_BUSY_GAP_MS = 10 * 60 * 1000;

/**
 * 0.5.20: the requests the waiter may serve now. A request that is kept (its helper was refused, or no turn of that session ended since it
 * was queued) is no longer left for a next turn that an idle session never has. Expired requests are dropped. Not due: a helper started by the
 * hook is in flight (TURN_END_GAP_MS), or the waiter already tried TURN_END_WAITER_MAX_TRIES times. Never throws.
 * @returns {string[]} CLI session ids, oldest request first
 */
export function dueTurnEndRequests(ctx, o = {}) {
  const now = o.now ?? ctx.now();
  const due = [];
  try {
    for (const name of readdirSync(turnEndDir(ctx))) {
      const m = /^(.+)\.json$/.exec(name);
      if (!m || !SAFE_ID.test(m[1])) continue;
      const id = m[1].toLowerCase();
      const req = readJson(turnEndFile(ctx, id), null);
      if (!req || req.cliSessionId !== id) continue;
      if (!(now - req.at < TURN_END_MAX_AGE_MS)) { removeTurnEndRequest(ctx, id); continue; }
      if ((req.waiterTries ?? 0) >= TURN_END_WAITER_MAX_TRIES) continue;
      if (now - (req.launchedAt ?? 0) < TURN_END_GAP_MS) continue;
      if (Number.isFinite(req.busyAt) && now - req.busyAt < TURN_END_BUSY_GAP_MS) continue;   // asked a moment ago: still busy then
      due.push({ id, at: req.at });
    }
  } catch { /* no folder: nothing is queued */ }
  return due.sort((a, b) => a.at - b.at).map((d) => d.id);
}

/**
 * Serve one kept request from the waiter: the helper's work without the 2 s wait. A session that is mid-turn is refused by the repair itself
 * (its own Stop hook serves it then); any other kept refusal counts as one waiter try. A transcript written within LIVE_QUIET_MS also counts as
 * mid-turn (o.quietMs, default LIVE_QUIET_MS). o: runTurnEnd's seams.
 *
 * The try count is a read-modify-write of the request file with no lock: the Stop hook's helper may delete the file (or the hook rewrite
 * launchedAt) between the read and the rename. Worst case: a deleted request comes back for one more no-op round (not-stale), or one extra
 * helper starts (the accounts lock serializes them). Bounded by TURN_END_MAX_AGE_MS, 3 hook launches and TURN_END_WAITER_MAX_TRIES: accepted.
 */
export async function serveTurnEndRequest(ctx, id, o = {}) {
  const r = await runTurnEnd(ctx, { quietMs: LIVE_QUIET_MS, ownTurnEnd: false, ...o, cliSessionId: id, delayMs: 0, midTurnTries: 1 });   // 0.13.0: the waiter is not the chat's own turn end
  try {
    // a refusal for work in the background (busy-background) or a turn that began meanwhile (mid-turn) is no try; the first one is spaced by busyAt (a mid-turn look lists nothing: its own Stop hook serves it)
    if (r.kept && r.result?.reason !== 'mid-turn') {
      const req = readJson(turnEndFile(ctx, id), null);
      if (req && req.cliSessionId === String(id).toLowerCase()) {
        const busy = r.result?.reason === 'busy-background';
        writeJsonAtomic(turnEndFile(ctx, id), busy ? { ...req, busyAt: o.now ?? ctx.now() } : { ...req, waiterTries: (req.waiterTries ?? 0) + 1 });
      }
    }
  } catch { /* the count is a bound, not a promise */ }
  return r;
}

/**
 * 0.5.12: queue the `rc-repair --at-turn-end` of sessions that came back from an account switch with a random name (a gone-bounce link minted
 * after the switch, an idle session, its CLI live: liveRelinkPass `bounced`). Only records the same request the command records, so the stop
 * happens at the end of that session's own turn (its Stop hook) and never mid-turn; a request already there is left alone (it keeps its launch
 * count). After the repair the next link follows a clear line, which isGoneBounce never calls a bounce, so a session is not repaired twice.
 * Never throws.
 * @returns {string[]} the CLI session ids queued now
 */
export function queueBouncedRepairs(ctx, bounced, o = {}) {
  const queued = [];
  for (const b of Array.isArray(bounced) ? bounced : []) {
    try {
      const cli = String(b?.cliSessionId ?? '').toLowerCase();
      if (!SAFE_ID.test(cli) || existsSync(turnEndFile(ctx, cli))) continue;
      writeTurnEndRequest(ctx, { cliSessionId: cli, session: b.id ?? null, now: o.now ?? ctx.now() });
      queued.push(cli);
      const short = String(b.id ?? cli).replace(/^local_/, '').slice(0, 8);
      // 0.13.0: an entry of liveRelinkPass `hidden` (the waiter tags it `hidden: true`) shows the hidden-history mark; it is no random name, so it gets its own words
      o.log?.(b.hidden === true
        ? `rc-bounce: ${short} has its history hidden (link ${b.link}); repair queued for the end of its turn`
        : `rc-bounce: ${short} came back with a random name (link ${b.link}); repair queued for the end of its turn`);
    } catch (e) { try { o.log?.(`rc-bounce: queue failed ${e?.message ?? e}`); } catch { /* never throws */ } }
  }
  return queued;
}

/**
 * 0.13.0 (A4): the queue-time busy guard of the waiter. The entries of liveRelinkPass `hidden` and `bounced` carry `{id, cliSessionId, title, link}` and
 * no transcript path: it is resolved here (resolveSession + findTranscript). A chat that cannot be resolved counts as busy ("cannot tell" is busy).
 * One guard serves the whole list, so the process list is read at most once (lazily, by the first chat that gets that far) and not at all when
 * the list is empty or every chat is stopped earlier by a file check. A request already queued is not asked again (queueBouncedRepairs skips it).
 * The stop itself asks again, with a fresh listing, inside rcRepair.
 * @param {object} ctx
 * @param {object[]} list entries {id, cliSessionId, title, link}; duplicates by CLI id are looked at once
 * @param {{guard?:object, listTree?:Function, acct?:string, projects?:string, now?:number|Function, platform?:string, log?:Function}} o
 * @returns {Promise<{ready:object[], busy:{entry:object, reason:string, detail?:string}[]}>} never throws
 */
export async function filterBusyRepairs(ctx, list, o = {}) {
  const out = { ready: [], busy: [] };
  const entries = (Array.isArray(list) ? list : []).filter((e) => e && typeof e === 'object');
  if (!entries.length) return out;
  const guard = o.guard ?? makeBusyGuard(ctx, { listTree: o.listTree, now: o.now ?? (() => ctx.now()), platform: o.platform ?? ctx.platform });
  const seen = new Set();
  for (const entry of entries) {
    const cli = String(entry.cliSessionId ?? '').toLowerCase();
    if (seen.has(cli)) continue;
    seen.add(cli);
    const busy = (reason, detail) => out.busy.push({ entry, reason, ...(detail ? { detail } : {}) });
    try {
      if (!SAFE_ID.test(cli)) { busy('bad-session'); continue; }
      if (existsSync(turnEndFile(ctx, cli))) { out.ready.push(entry); continue; }   // already queued: the queue leaves it alone, nothing to ask
      const acct = o.acct ?? readSignedIn(ctx.userData);
      const g = acct ? resolveSession(ctx, acct, entry.id ?? cli) ?? resolveSession(ctx, acct, cli) : null;
      if (!g || String(g.rec.cliSessionId ?? '').toLowerCase() !== cli) { busy('unresolved'); continue; }
      const transcript = findTranscript(o.projects ?? defaultProjects(), g.rec);
      if (!transcript) { busy('transcript-unreadable'); continue; }
      const b = await guard.check({ cliSessionId: cli, transcript }, { ownTurnEnd: false });
      if (b.busy) busy(b.reason, b.detail); else out.ready.push(entry);
    } catch { busy('error'); }
  }
  for (const b of out.busy) { try { o.log?.(`rc-busy: ${String(b.entry.id ?? b.entry.cliSessionId).replace(/^local_/, '').slice(0, 8)} left alone for now (${b.reason}${b.detail ? `: ${b.detail}` : ''}); asked again on a later pass`); } catch { /* a log never stops the pass */ } }
  return out;
}

/* ------------------------------------------------------------------ the report after a switch (0.5.20) */

const shortId = (id) => String(id ?? '').replace(/^local_/, '').slice(0, 8);

/**
 * 0.9.3: the newest version folder under the app's own `claude-code` folder (`<userData>/claude-code/<x.y.z>`), or null. The app's CLI is the
 * one that mints the links, so its version is the first thing to read when names change after an app update. Folder names only.
 */
export function appCliVersion(ctx, o = {}) {
  const dir = o.dir ?? (ctx.userData ? join(ctx.userData, 'claude-code') : null);
  if (!dir) return null;
  try {
    const key = (v) => v.split('.').map((n) => Number(n));
    const cmp = (a, b) => { const x = key(a), y = key(b); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i]; return 0; };
    return readdirSync(dir).filter((n) => /^\d+\.\d+\.\d+$/.test(n)).sort(cmp).pop() ?? null;
  } catch { return null; }
}

/**
 * Read-only: where the Remote Control names stand for the signed-in account, for `accounts ready` and `accounts status`. It runs the live relink
 * as a dry run over every record (nothing is cleared, nothing is stopped, no ledger is written) and reads the sweep record and the spawn records.
 *   randomNamed   sessions that have a random name now: the CLI is live and holds a gone-bounce link minted after the switch; `queued` says whether
 *                 the repair for the end of that session's turn is on file (rc-turn-end/<cli id>.json)
 *   staleLeft     sessions with a stale or foreign link and no live CLI: they would come back with a random name on the next resume (the sweep clears them)
 *   suppressed    (0.9.3) sessions whose live CLI minted a link with history hidden right after the sign-in: claude.ai names them "Chat on <host>".
 *                 Reported by every status (0.9.10: the live relink clears such a link once per session when the transcript no longer names another sign-in and its CLI is gone or idle; a live CLI's link is still only reported). suppressedCount, suppressedOwner (the newest
 *                 link's owner, 8 chars), cliVersion (the app's CLI), host
 *   spawnPending  sessions started from claude.ai under another account, waiting for the spawn fix
 *   sweep         the switch sweep of the current sign-in: ran (first pass finished), when, and the second pass
 *   attention     the sign-in began more than SWEEP_ATTENTION_MS ago (within the sweep window), Claude runs, and no sweep has finished for it
 * o: { acct, now, appRunning (default true), sweepExpected (default true; false when rcRestore or its live relink is off: the waiter then never sweeps), projects, rcLog, liveCliIds (test seam), cimTimeoutMs }. Never throws: { checked:false, error } on failure.
 */
export async function rcNameStatus(ctx, o = {}) {
  const now = o.now ?? ctx.now();
  const out = { checked: false, acct: null, switchAt: null, randomNamed: [], randomNamedCount: 0, queuedCount: 0, staleLeft: 0, liveUnknown: false,
    spawnPending: 0, titleSuspect: [], titleSuspectCount: 0, titleUnfixableCount: 0, suppressed: [], suppressedCount: 0, suppressedOwner: null, cliVersion: null, host: null, sweepAttention: false, identity: { ran: false, rewritten: 0, running: 0 }, identityPending: 0, sweep: { ran: false, startedAt: null, firstDoneAt: null, secondDoneAt: null }, attention: false, attentionWhy: null };
  try {
    const acct = (o.acct ?? readSignedIn(ctx.userData)) || null;
    out.acct = acct ? String(acct).slice(0, 8) : null;
    out.identityPending = pendingCount(ctx, now);   // 0.9.7: conversations the identity pass skipped (CLI running), fixed by the waiter when the CLI closes
    if (!acct || !ctx.store || !ctx.userData) return out;
    const sw = recentSwitch(ctx, acct, now, Infinity, { rcLog: o.rcLog });
    out.switchAt = sw === null ? null : new Date(sw).toISOString();
    const done = readSweepDone(ctx);
    const ran = sw !== null && sweepRanFor(done, acct, sw);
    const mine = sw !== null && !!done && done.at === sw && done.acct === String(acct).toLowerCase();
    out.sweep = { ran, startedAt: mine && done.startedAt ? new Date(done.startedAt).toISOString() : null,
      firstDoneAt: mine && done.firstDoneAt ? new Date(done.firstDoneAt).toISOString() : null, secondDoneAt: mine && done.secondDoneAt ? new Date(done.secondDoneAt).toISOString() : null };
    try { const id = readIdentityDone(ctx); if (sw !== null && identityRanFor(id, acct, sw)) out.identity = { ran: true, rewritten: id.changedFiles, running: id.running.length }; } catch { /* a status line never fails the report */ }
    let titleStat = null;
    try { titleStat = rcTitleStatus(ctx, { acct, now, projects: o.projects }); out.titleSuspect = titleStat.suspects; out.titleSuspectCount = titleStat.suspects.length; out.titleUnfixableCount = titleStat.unfixable.length; } catch { /* a status line never fails the report */ }
    try { out.spawnPending = spawnStatus(ctx, { acct }).pending.length; } catch { /* a status line never fails the report */ }
    const res = await liveRelinkPass(ctx, { dryRun: true, all: true, acct, now, projects: o.projects, rcLog: o.rcLog, cimTimeoutMs: o.cimTimeoutMs ?? 10000,
      ...('liveCliIds' in o ? { liveCliIds: o.liveCliIds } : {}) });
    if (res.ran) {
      out.checked = true;
      out.randomNamed = res.bounced.map((b) => ({ id: shortId(b.id), cliSessionId: String(b.cliSessionId).slice(0, 8), title: b.title ?? '', queued: existsSync(turnEndFile(ctx, b.cliSessionId)) }));
      out.randomNamedCount = out.randomNamed.length;
      out.queuedCount = out.randomNamed.filter((b) => b.queued).length;
      out.suppressed = (res.suppressed ?? []).map((b) => ({ id: shortId(b.id), cliSessionId: String(b.cliSessionId).slice(0, 8), title: b.title ?? '' }));
      out.suppressedCount = out.suppressed.length;
      if (out.suppressedCount) {
        const newest = [...res.suppressed].sort((a, b) => (b.at ?? 0) - (a.at ?? 0))[0];
        out.suppressedOwner = newest?.owner ? String(newest.owner).slice(0, 8) : null;
        out.cliVersion = appCliVersion(ctx, { dir: o.cliDir });
        out.host = o.host ?? hostname();
      }
      // 0.9.10 review M1: a session already counted above (random name, "Chat on <host>") is not warned a second time as a title suspect
      if (titleStat && titleStat.suspects.length) {
        const seen = new Set([...out.randomNamed, ...out.suppressed].map((b) => b.cliSessionId));
        out.titleSuspect = titleStat.suspects.filter((t) => !seen.has(t.cliSessionId));
        out.titleSuspectCount = out.titleSuspect.length;
      }
      out.liveUnknown = res.unknown > 0;
      out.staleLeft = res.unknown > 0 ? res.candidates : Math.max(0, res.candidates - res.skippedLive);
    }
    const age = sw === null ? null : now - sw;
    if (sw !== null && !ran && o.appRunning !== false && o.sweepExpected !== false && age >= (o.attentionMs ?? SWEEP_ATTENTION_MS) && age <= SWEEP_RECENT_MS) {
      out.attention = true; out.sweepAttention = true;
      out.sweepWhy = mine && done.startedAt ? 'the switch sweep started but has not finished' : 'no switch sweep has run for the current sign-in'; out.attentionWhy = out.sweepWhy;
    }
    if (out.suppressedCount > 0) {   // 0.9.3: reported by every status; ready shows it as a warning (sweepAttention alone is its NO-GO)
      out.attention = true;
      const sup = suppressedText(out, acct);
      out.attentionWhy = out.attentionWhy ? `${out.attentionWhy}; ${sup}` : sup;
    }
  } catch (e) { out.error = String(e?.message ?? e).slice(0, 200); }
  return out;
}

const TITLE_DAYS = 30;

/**
 * 0.9.10, read only: the Remote Control sessions whose phone title is probably not the desktop title. A link minted with `noHistoryBackfill: true` has
 * no history to take a title from, so the phone derives one from a message. Flagged: an eligible record (Remote Control on) whose transcript's LAST bridge
 * entry is such a link (a cleared link, an empty entry, is already repaired: the next resume mints a history-allowed one).
 * causes (why the link was minted without history, and why the repair is or is not under way):
 *   foreignRows         the transcript still names another sign-in (identity rows); the identity pass or the turn-end repair rewrites them, then clears the link
 *   historySuppression  the transcript carries a history-suppression row; the rewrite removes it
 *   pending             the conversation waits in rc-identity-pending.json for its CLI to close
 * queued: the repair is on file (pending entry, or rc-turn-end/<cli id>.json). With no cause and nothing queued the link is a lone suppressed mint: the live
 * relink clears it once per session (suppressedClearable), when its CLI is idle.
 * o: { acct, now, projects, days }. Returns { checked, suspects: [{id, cliSessionId (8), title, link (8), causes, queued, running}], unfixable: [{id, cliSessionId (8), title, why}] }. Never throws.
 * A suspect is only a session a repair pass can still clear; a lone suppressed mint already cleared once, or one the guard leaves alone, goes to `unfixable` (a count, no warning).
 */
export function rcTitleStatus(ctx, o = {}) {
  const out = { checked: false, suspects: [], unfixable: [] };
  try {
    const acct = (o.acct ?? readSignedIn(ctx.userData)) || null;
    if (!acct || !ctx.store) return out;
    const now = o.now ?? ctx.now();
    const projects = o.projects ?? defaultProjects();
    const target = identityTarget(ctx, acct);
    const fc = makeForeign(ctx, acct, { rcLog: o.rcLog });
    let pending = [];
    try { pending = readPending(ctx).map((e) => e.cli); } catch { /* none */ }
    for (const r of bySession(accountRecords(ctx, acct, { sinceMs: now - (o.days ?? TITLE_DAYS) * 24 * 3600 * 1000 }))) {
      const rec = r.rec;
      if (!eligible(rec)) continue;
      const tp = findTranscript(projects, rec);
      if (!tp) continue;
      const last = lastBridgeEntry(tp);
      if (!last?.bridgeSessionId || last.noHistoryBackfill !== true) continue;
      const cli = String(rec.cliSessionId).toLowerCase();
      const causes = [];
      if (target) {
        const w = rewriteTranscript(tp, target);
        if (w.status === 'would-change') { if (w.rows > 0) causes.push('foreignRows'); if (w.hs > 0) causes.push('historySuppression'); }
      }
      if (!causes.includes('historySuppression') && hasHistorySuppression(tp)) causes.push('historySuppression');
      const isPending = pending.includes(cli);
      if (isPending) causes.push('pending');
      if (!causes.length && !isGoneBounce(tp, last)) {
        // M1: a lone suppressed mint is cleared by the live relink once per session (suppressedClearable); one already cleared once, or a link the
        // repair guards (not dated after the sign-in), stays as it is. Counted apart, never promised a fix.
        const why = suppressedClearedEntry(ctx, cli) ? 'cleared-once' : (!suppressedMint(tp, last, fc?.signInStart, fc) || !suppressedClearable(ctx, acct, tp, cli)) ? 'guarded' : null;
        if (why) { out.unfixable.push({ id: shortId(rec.sessionId), cliSessionId: cli.slice(0, 8), title: String(rec.title ?? '').replace(/\s+/g, ' ').trim().slice(0, 80), why }); continue; }
      }
      const queued = isPending || existsSync(turnEndFile(ctx, cli));
      out.suspects.push({ id: shortId(rec.sessionId), cliSessionId: cli.slice(0, 8), title: String(rec.title ?? '').replace(/\s+/g, ' ').trim().slice(0, 80), link: String(last.bridgeSessionId).slice(0, 8), causes, queued, running: rec.isRunning === true });
    }
    out.checked = true;
  } catch { /* a status line never fails the report */ }
  return out;
}

/** The one sentence about suppressed mints (ids and versions only). */
export function suppressedText(rc, acct = rc.acct) {
  const owner = rc.suppressedOwner;
  const loaded = String(acct ?? rc.acct ?? '').slice(0, 8);
  const ownerPart = owner ? (loaded && owner.toLowerCase() !== loaded.toLowerCase() ? `link owner ${owner}, loaded account ${loaded}` : `link owner ${owner}`) : 'link owner unknown';
  return `${rc.suppressedCount} session(s) connected as "Chat on ${rc.host ?? '<host>'}" with history hidden; ${ownerPart}; app CLI ${rc.cliVersion ?? 'unknown'}`;
}

/** 0.9.10: one line per session whose phone title is not the desktop title (rcTitleStatus). Titles and 8-character ids only. */
export function titleSuspectLine(t) {
  const why = t.causes?.length ? `; cause: ${t.causes.join(', ')}` : '';
  return `Remote Control title not from the session: "${t.title || t.id}" (link minted without history; ${t.queued ? 'fix queued' : 'fix on the next repair pass'}${why}).`;
}

/** Plain lines for the report: ids and counts only. */
export function formatRcNames(rc) {
  if (!rc) return [];
  const pend = rc.identityPending > 0 ? `; ${rc.identityPending} conversation(s) wait to be fixed when their CLI closes (identity rows)` : '';   // 0.9.7
  if (!rc.checked) return [`Remote Control names: not checked${rc.error ? ` (${rc.error})` : ''}${pend}.`];
  const sweep = rc.switchAt === null ? 'no switch recorded' : rc.sweep.ran ? `switch sweep ran ${rc.sweep.firstDoneAt}${rc.sweep.secondDoneAt ? `, second pass ${rc.sweep.secondDoneAt}` : ', second pass pending'}` : rc.sweep.startedAt ? 'switch sweep started, not finished' : 'switch sweep has NOT run for this sign-in';
  const out = [`Remote Control names: ${rc.randomNamedCount} session(s) with a random name now (repair queued for ${rc.queuedCount}${rc.randomNamedCount ? `: ${rc.randomNamed.map((b) => `${b.id}${b.queued ? '' : ' not queued'}`).join(', ')}` : ''}); ${rc.staleLeft} stale link(s) left${rc.liveUnknown ? ' (process list unknown)' : ''}; spawn fix pending ${rc.spawnPending}; ${sweep}${pend}.`];
  if (rc.identity?.ran) out.push(`  conversation identity: ${rc.identity.rewritten} conversation(s) rewritten, ${rc.identity.running} running CLI(s) left.`);
  if (rc.suppressedCount > 0) out.push(`  ${suppressedText(rc)}.`);
  for (const t of (rc.titleSuspect ?? []).slice(0, 5)) out.push(`  ${titleSuspectLine(t)}`);
  if ((rc.titleUnfixableCount ?? 0) > 0) out.push(`  ${rc.titleUnfixableCount} session(s) with a link minted without history that no automatic repair pass will clear (cleared once already, or left alone by the guard); accounts rc-repair <id> --stop-cli clears one on request.`);
  if ((rc.titleSuspectCount ?? 0) > 5) out.push(`  ... and ${rc.titleSuspectCount - 5} more session(s) with a title not from the session.`);
  if (rc.sweepAttention ?? rc.attention) out.push(`  needs attention: ${rc.sweepWhy ?? rc.attentionWhy}. Run: accounts rc-sweep (the accounts skill, \`Random Remote Control name on a running session\`).`);
  return out;
}
