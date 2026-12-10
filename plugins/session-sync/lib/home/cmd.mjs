/**
 * home/cmd.mjs - `session-sync home <sub>` (0.6.0): set | show | clear | check | ack | report | wait.
 *
 *   homeCommand(sub, args, {ctx, cfg, log, out}) -> Promise<exit code>
 *
 * Needs neither rclone nor `enabled` (cli.mjs dispatches it before those checks). `--json` prints one JSON object. All state is in
 * state.mjs; the items come from items.mjs (pure); `check` is the one place that runs the REAL take functions (they claim).
 * `wait` starts no child process: it loops, writes a heartbeat each poll and exits with one JSON line.
 */

import { listFolders } from '../accounts/folders.mjs';
import { recordForCliSession } from '../accounts/rcrestore.mjs';
import { signedInNow } from '../accounts/appstate.mjs';
import { takeGoLiveReport } from '../accounts/golive.mjs';
import { takeConnectorReport } from '../accounts/connectors.mjs';
import { takeLocalEntryNotice } from '../accounts/localentries.mjs';
import { collectItems, fingerprint } from './items.mjs';
import { syncOwnership, markRewatched } from './comments.mjs';
import { pendingLinks } from '../accounts/cliprofiles.mjs';
import { routeFor, homeLive, homeRunning, aliveWindowMs, MAX_POLL_SEC } from './route.mjs';
import { SID_RE, readHome, writeHome, clearHome, readAck, writeAck, readAlive, writeAlive, clearAlive, readReports, writeReport, readLastNew, writeLastNew, clearLastNew, claimRelay, acquireWaitLock, touchWaitLock, releaseWaitLock } from './state.mjs';

export const HOME_USAGE = 'usage: home set [--session <cliId>] | show | clear | check [--session <cliId>] | ack [--keys k1,k2 | --all] | report --session <cliId> [--needs-auth "a,b"] [--failed "c"] [--missing "d"] (quote each value; a flag may repeat) | wait --session <cliId> [--poll-sec 60] [--max-min 480] [--gap-sec 60]   (add --json for one JSON object)';

/** Least time between two `home wait` exits with reason `new` (a different item set inside it waits for the gap to pass). */
export const NEW_GAP_MS = 60 * 1000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const NAME_BAD = /^https?:|:\/\/|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

function activeOf(ctx) { try { const a = signedInNow(ctx); return typeof a === 'string' ? a.toLowerCase() : null; } catch { return null; } }
/** The open items. First puts the comment entries in step with the loaded account (0.9.7: one that left its owner goes back to sweep mode), the one write of a read. */
const items = (ctx, cfg, now) => {
  const active = activeOf(ctx);
  try { syncOwnership(ctx, active, cfg); } catch { /* the items still come */ }
  return collectItems(ctx, { now, cfg, active });
};

/** The newest record of this CLI session in any linked account: {localId, title} (nulls when the store has none). */
export function lookupRecord(ctx, cliSessionId) {
  if (!ctx.store) return { localId: null, title: null, found: false, archived: false };
  let best = null;
  for (const a of [...new Set(listFolders(ctx.store).map((f) => f.acct))]) {
    const r = recordForCliSession(ctx, a, cliSessionId);
    if (r && (!best || String(r.rec.lastActivityAt ?? '') > String(best.rec.lastActivityAt ?? ''))) best = r;
  }
  return best ? { localId: best.rec.sessionId ?? null, title: best.rec.title ?? null, found: true, archived: best.rec.isArchived === true } : { localId: null, title: null, found: false, archived: false };
}

/**
 * `deps` (optional, from cli.mjs, which owns the link question and the restart notice): { takeLinkAsk(ctx) -> text|null, takeRestart(ctx) -> text|null }.
 * They are the same claims, counters and toast as the home's SessionStart, so a running home handles both through `check`.
 */
export async function homeCommand(sub, args, { ctx, cfg, log = () => {}, out = (s) => console.log(s), deps = {} }) {
  const has = (f) => args.includes(f);
  const flag = (name) => { const i = args.indexOf(`--${name}`); return i >= 0 && i + 1 < args.length && !args[i + 1].startsWith('--') ? args[i + 1] : undefined; };
  const json = has('--json');
  const emit = (obj, text) => out(json ? JSON.stringify(obj, null, 2) : text);
  const fail = (msg, code = 2) => { console.error(msg); return code; };
  const sidOf = () => String(flag('session') ?? process.env.CLAUDE_CODE_SESSION_ID ?? process.env.CLAUDE_SESSION_ID ?? '').trim().toLowerCase();
  const now = () => ctx.now();
  const list = (name) => (flag(name) ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  /** A name list flag: every occurrence counts, and the words after one up to the next `--flag` are one value (so an unquoted "Google Drive,Gmail" still works); each value is a comma list. */
  const listAll = (name) => {
    const out = [];
    for (let i = 0; i < args.length; i++) {
      if (args[i] !== `--${name}`) continue;
      const words = [];
      for (let j = i + 1; j < args.length && !args[j].startsWith('--'); j++) words.push(args[j]);
      out.push(...words.join(' ').split(',').map((x) => x.trim()).filter(Boolean));
    }
    return [...new Set(out)];
  };

  if (sub === 'set') {
    const sid = sidOf();
    if (!SID_RE.test(sid)) return fail('home set: no session id. Pass --session <cliSessionId> or run it inside the session (CLAUDE_CODE_SESSION_ID).');
    const old = readHome(ctx);
    const rec = lookupRecord(ctx, sid);
    writeHome(ctx, { cliSessionId: sid, localId: rec.localId, title: rec.title, setAt: now() });
    log(`home set: ${sid}${old && old.cliSessionId !== sid ? ` (was ${old.cliSessionId})` : ''}`);
    const replaced = old && old.cliSessionId !== sid ? old : null;
    emit({ ok: true, home: readHome(ctx), replaced }, `This is now the session-sync chat${rec.title ? ` ("${rec.title}")` : ''}.${replaced ? ` It replaces ${replaced.title ? `"${replaced.title}"` : replaced.cliSessionId}.` : ''}`);
    return 0;
  }

  if (sub === 'clear') {
    const had = clearHome(ctx);
    log(`home clear: ${had ? 'cleared' : 'none was set'}`);
    emit({ ok: true, cleared: had }, had ? 'No session-sync chat is set any more.' : 'No session-sync chat was set.');
    return 0;
  }

  if (sub === 'show') {
    const home = readHome(ctx);
    const its = items(ctx, cfg, now());
    const acked = readAck(ctx);
    const live = home ? homeLive(ctx, home, { fresh: true }) : false;
    const running = home ? homeRunning(ctx, home, now()) : false;
    const routing = cfg.home?.routing === false ? 'legacy' : 'home';
    const fresh = its.filter((i) => !acked.keys.includes(i.key));
    emit({ ok: true, routing, home, live, running, items: its, acked: acked.keys, new: fresh.map((i) => i.key), reports: readReports(ctx).length },
      [`routing: ${routing}`,
        home ? `home: ${home.title ? `"${home.title}" ` : ''}${home.cliSessionId}${home.localId ? ` (${home.localId})` : ''}, ${live ? 'live' : 'not live (archived or gone)'}, waiter ${running ? 'running' : 'not running'}` : 'home: none set',
        `items: ${its.length} (${fresh.length} not yet handled)`, ...its.map((i) => `  ${acked.keys.includes(i.key) ? '[handled]' : '[new]    '} ${i.kind}  ${i.key}  ${i.summary}${i.needsUser ? '  [needs the user]' : ''}`)].join('\n'));
    return 0;
  }

  if (sub === 'check') {
    const sid = sidOf();
    const route = routeFor(ctx, sid, { now: now(), cfg });
    const its = items(ctx, cfg, now());          // before the takes: a take claims, and the claim would hide its item
    const texts = [];
    if (route.mode === 'home') {
      for (const t of [takeGoLiveReport, takeConnectorReport, takeLocalEntryNotice, deps.takeLinkAsk, deps.takeRestart]) { try { const s = typeof t === 'function' ? t(ctx) : null; if (s) texts.push(s); } catch { /* one source never blocks */ } }
      // the home is handling this set now: no other session relays it again (the same claim hook.mjs takes before it relays)
      // both sets: the one as it was before the takes, and the remainder after them (a take removes its item, so the set another session computes next is the remainder)
      try {
        const acked = new Set(readAck(ctx).keys);
        const rest = items(ctx, cfg, now());
        const noRewatch = (set) => set.filter((i) => i.kind !== 'comments-rewatch');   // the mark below removes those items: the set another session computes next has none
        const sets = [its, rest, noRewatch(its), noRewatch(rest)];
        for (const s of sets) { const fresh = s.filter((i) => !acked.has(i.key)); if (fresh.length) claimRelay(ctx, fingerprint(fresh)); }
      } catch { /* the claim is a courtesy */ }
      // 0.9.7: the re-arm items are in this answer: mark them handed out (once per artifact per account load)
      try { markRewatched(ctx, its.filter((i) => i.kind === 'comments-rewatch')); } catch { /* shown again at the next check */ }
    }
    const note = route.mode === 'home' ? null : route.mode === 'legacy' ? 'home routing is off (home.routing false): nothing was claimed' : 'this session is not the session-sync chat: nothing was claimed';
    // 0.8.0: a connector-link item carries its sign-in link here (read from accounts/web-adds.json); the link is never part of the key or the fingerprint
    const links = new Map(); try { for (const l of pendingLinks(ctx, now())) links.set(`connector-link:${l.acct.slice(0, 8)}:${l.name}`, l.link); } catch { /* no links */ }
    const shown = its.map((i) => (i.kind === 'connector-link' && links.has(i.key) ? { ...i, link: links.get(i.key) } : i));
    emit({ ok: true, mode: route.mode, fp: fingerprint(its), items: shown, text: texts, ...(note ? { note } : {}) },
      [...(note ? [`(${note})`] : []), ...texts, its.length ? `${its.length} item(s):` : 'no items', ...shown.map((i) => `  ${i.kind}  ${i.key}  ${i.summary}${i.needsUser ? '  [needs the user]' : ''}${i.link ? `  link: ${i.link}` : ''}${i.kind === 'comments-rewatch' ? `  url: ${i.url}  sessions: ${i.sessions.map((x) => x.localId).join(', ') || '(none)'}${i.noLocalId.length ? `  no local id: ${i.noLocalId.join(', ')}` : ''}` : ''}`)].join('\n'));
    return 0;
  }

  if (sub === 'ack') {
    const its = items(ctx, cfg, now());
    const live = new Set(its.map((i) => i.key));
    const given = flag('keys') !== undefined ? list('keys') : null;
    if (has('--keys') && !given?.length) return fail('home ack: --keys needs a comma-separated list; --all acknowledges every current item.');
    const add = given ?? [...live];
    const kept = readAck(ctx).keys.filter((k) => live.has(k));      // an acknowledged key whose item is gone is dropped
    writeAck(ctx, [...kept, ...add], now());
    const keys = readAck(ctx).keys;
    log(`home ack: ${add.length} key(s)`);
    emit({ ok: true, acked: keys, added: add }, `Acknowledged ${add.length} item(s); ${keys.length} key(s) on record.`);
    return 0;
  }

  if (sub === 'report') {
    const sid = sidOf();
    if (!SID_RE.test(sid)) return fail('home report: --session <cliSessionId> is required.');
    const clean = (l) => l.filter((n) => !NAME_BAD.test(n));
    const needsAuth = clean(listAll('needs-auth')); const failed = clean(listAll('failed')); const missing = clean(listAll('missing'));
    const title = (() => { try { return lookupRecord(ctx, sid).title; } catch { return null; } })();
    const r = writeReport(ctx, sid, { title, needsAuth, failed, missing }, now());
    log(`home report: ${sid.slice(0, 8)} ${r ? 'written' : 'cleared'}`);
    emit({ ok: true, report: r }, r ? 'Reported to the session-sync chat.' : 'Nothing to report; any earlier report of this session is cleared.');
    return 0;
  }

  if (sub === 'wait') {
    const sid = sidOf();
    if (!SID_RE.test(sid)) return fail('home wait: --session <cliSessionId> is required.');
    const num = (v, d) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : d; };
    const pollSec = Math.min(num(flag('poll-sec') ?? cfg.home?.pollSec, 60), MAX_POLL_SEC);   // the heartbeat window is 3 polls; see route.mjs
    const pollMs = pollSec * 1000;
    const maxMs = num(flag('max-min') ?? cfg.home?.waitMaxMin, 480) * 60 * 1000;
    const gapMs = flag('gap-sec') !== undefined ? num(flag('gap-sec'), NEW_GAP_MS / 1000) * 1000 : NEW_GAP_MS;
    const started = now();
    const finish = (obj) => { clearAlive(ctx); log(`home wait: exit ${obj.reason}`); out(JSON.stringify(obj)); return 0; };
    const onSignal = () => { clearAlive(ctx); releaseWaitLock(ctx); process.exit(0); };
    process.once('SIGTERM', onSignal); process.once('SIGINT', onSignal);
    let locked = false;
    try {
      for (let first = true; ; first = false) {
        try {
          // the home first (a waiter of a session that is not the home never touches the real heartbeat), then another live waiter
          const home = readHome(ctx);
          if (!home || home.cliSessionId !== sid) return finish({ reason: 'moved', home: home ? home.cliSessionId : null });
          if (first) {
            const a = readAlive(ctx); if (a && a.pid !== process.pid && homeRunning(ctx, home, now())) return finish({ reason: 'already-running', pid: a.pid });
            const lock = acquireWaitLock(ctx, aliveWindowMs(pollSec), now());   // two waiters started at once: only one creates the lock
            if (!lock.ok) return finish({ reason: 'already-running', pid: lock.pid });
            locked = true;
          } else touchWaitLock(ctx, now());
        } catch (e) { log(`home wait: poll failed: ${e?.message || e}`); }
        writeAlive(ctx, sid, now(), pollSec);
        try {
          const acked = new Set(readAck(ctx).keys);
          const fresh = items(ctx, cfg, now()).filter((i) => !acked.has(i.key));
          if (!fresh.length) clearLastNew(ctx);
          else {
            // one `new` exit per item set: the same set again (the home skipped or failed `ack`) does not wake it, and any set waits out the gap
            const fp = fingerprint(fresh);
            const last = readLastNew(ctx);
            const age = last ? now() - last.at : Infinity;
            if (!last || (last.fp !== fp && (age < 0 || age >= gapMs))) {
              writeLastNew(ctx, fp, now());
              claimRelay(ctx, fp);   // the home is handling this set: no other session relays it
              return finish({ reason: 'new', fp, items: fresh });
            }
          }
        } catch (e) { log(`home wait: poll failed: ${e?.message || e}`); }
        if (now() - started >= maxMs) return finish({ reason: 'timeout' });
        await sleep(Math.min(pollMs, Math.max(1, maxMs - (now() - started))));
      }
    } finally {
      process.off('SIGTERM', onSignal); process.off('SIGINT', onSignal);
      clearAlive(ctx);
      if (locked) releaseWaitLock(ctx);
    }
  }

  return fail(HOME_USAGE);
}
