/**
 * home/cmd.mjs - `session-sync home <sub>` (0.6.0): set | show | clear | check | ack | report | wait | run (0.11.0).
 *
 *   homeCommand(sub, args, {ctx, cfg, log, out, deps}) -> Promise<exit code>
 *
 * Needs neither rclone nor `enabled` (cli.mjs dispatches it before those checks). `--json` prints one JSON object. All state is in
 * state.mjs; the items come from items.mjs (pure); `check` is the one place that runs the REAL take functions (they claim).
 * `wait` starts no child process: it loops, writes a heartbeat each poll and exits with one JSON line. `run` (the cold start) starts nothing either:
 * only the completion of the home chat's own background `home wait` wakes it, so a waiter spawned from here would wake nobody.
 *
 * 0.11.0 `wait`: no timeout exit unless `--max-min` (or a `home.waitMaxMin` other than the default 480) asks for one (a 7-day life cap ends it instead); exits
 * `timeout` with `why: "plugin-updated"`, `version` and `cli` (the newest copy's cli.mjs, to re-arm from) when a newer copy of the plugin is installed, at most once per
 * copy (home-update.json), so a re-arm from a stale root does not exit every 30 minutes; `--ack <keys|all>` acknowledges before the first poll (in the home only);
 * `--check` adds the `home check` object to a `new` exit; `config.json` is re-read when it changes, so a running waiter follows `comments.*`, `connectorParity.*`
 * and the like (`home.pollSec` and `home.waitMaxMin` apply at the next start). The exit line keeps its shape: `{"reason":"new|moved|timeout|already-running", ...}`, new fields only add.
 */

import { readFileSync, statSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { listFolders } from '../accounts/folders.mjs';
import { cacheCopies, rpmCopies } from '../accounts/ready.mjs';
import { compareVersions, PLUGIN_VERSION } from '../accounts/version.mjs';
import { HOME_DEFAULTS, loadConfig, CONFIG_FILE } from '../config.mjs';
import { recordForCliSession } from '../accounts/rcrestore.mjs';
import { signedInNow } from '../accounts/appstate.mjs';
import { takeGoLiveReport } from '../accounts/golive.mjs';
import { takeConnectorReport } from '../accounts/connectors.mjs';
import { takeLocalEntryNotice } from '../accounts/localentries.mjs';
import { collectItems, fingerprint, ITEM_ACTIONS } from './items.mjs';
import { pendingLinks } from '../accounts/cliprofiles.mjs';
import { listTreeReal, claudeAncestor } from '../accounts/rcbusy.mjs';
import { routeFor, homeLive, homeRunning, aliveWindowMs, MAX_POLL_SEC } from './route.mjs';
import { SID_RE, readHome, writeHome, clearHome, readAck, writeAck, readAlive, writeAlive, clearAlive, readReports, writeReport, readLastNew, writeLastNew, clearLastNew, readUpdateSeen, writeUpdateSeen, claimRelay, acquireWaitLock, touchWaitLock, releaseWaitLock } from './state.mjs';

export const HOME_USAGE = 'usage: home set [--session <cliId>] | show | clear | check [--session <cliId>] | ack [--keys k1,k2 | --all] | report --session <cliId> [--needs-auth "a,b"] [--failed "c"] [--missing "d"] (quote each value; a flag may repeat) | wait --session <cliId> [--poll-sec 60] [--max-min <n>] [--gap-sec 60] [--ack k1,k2|all] [--check] | run --session <cliId> [--cli <path to the newest cli.mjs>]   (add --json for one JSON object)';

/** Least time between two `home wait` exits with reason `new` (a different item set inside it waits for the gap to pass). */
export const NEW_GAP_MS = 60 * 1000;
/** 0.11.0: a `home wait` without `--max-min` runs this long, then exits `timeout` (it does not wake the home for a plain timeout before that). */
export const WAIT_LIFE_MS = 7 * 24 * 3600 * 1000;
/** A newer copy in the cache or the app's folders ends a waiter only after it ran this long (a re-arm from an old copy would otherwise exit again at once); a change of the waiter's own copy ends it at once. */
export const UPDATE_MIN_RUN_MS = 30 * 60 * 1000;

const SELF_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The versions installed now: this copy as it is on disk, the CLI cache's copies and the desktop app's. Never throws. */
export function installedCopies(ctx) {
  const out = [];
  try { out.push({ kind: 'self', path: SELF_ROOT, version: String(JSON.parse(readFileSync(join(SELF_ROOT, '.claude-plugin', 'plugin.json'), 'utf8')).version ?? '') }); } catch { /* unreadable: no signal */ }
  try { out.push(...cacheCopies(homedir())); } catch { /* none */ }
  try { out.push(...rpmCopies(ctx)); } catch { /* none */ }
  return out;
}
/** True when a newer version than `selfVersion` is installed: this copy's own files changed (at once), or another copy is newer and the waiter ran at least `minRunMs`. Pure. */
export function pluginUpdated(copies, selfVersion, ranMs, minRunMs = UPDATE_MIN_RUN_MS) {
  return newerCopy(copies, selfVersion, ranMs, minRunMs) !== null;
}
/** The newest copy that is ahead of `selfVersion` and may end a waiter now (see pluginUpdated), or null; on an equal version this copy, then the CLI cache, then a desktop copy. Pure. */
export function newerCopy(copies, selfVersion, ranMs, minRunMs = UPDATE_MIN_RUN_MS) {
  if (!selfVersion) return null;
  const rank = (c) => (c.kind === 'self' ? 0 : c.kind === 'cache' ? 1 : 2);
  let best = null;
  for (const c of copies) {
    if (compareVersions(c.version, selfVersion) !== 1 || !(c.kind === 'self' || ranMs >= minRunMs)) continue;
    const cmp = best ? compareVersions(c.version, best.version) : 1;
    if (cmp === 1 || (cmp === 0 && rank(c) < rank(best))) best = c;
  }
  return best;
}
/** What a copy is remembered by once a waiter exited for it. */
export const copyKey = (c) => `${c.path ?? c.kind}@${c.version}`;
/** The cli.mjs of a copy (this copy's own when it has no path). */
export const cliOfCopy = (c) => (c?.path ? join(c.path, 'lib', 'cli.mjs') : fileURLToPath(new URL('../cli.mjs', import.meta.url)));
const NAME_BAD = /^https?:|:\/\/|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

function activeOf(ctx) { try { const a = signedInNow(ctx); return typeof a === 'string' ? a.toLowerCase() : null; } catch { return null; } }
/** The open items. */
const items = (ctx, cfg, now) => collectItems(ctx, { now, cfg, active: activeOf(ctx) });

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
export async function homeCommand(sub, args, { ctx, cfg: cfg0, log = () => {}, out = (s) => console.log(s), deps = {} }) {
  let cfg = cfg0;   // a long `wait` re-reads config.json when it changes (below)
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

  /** Make `sid` the home; returns {rec, replaced}. */
  const setHome = (sid) => {
    const old = readHome(ctx);
    const rec = lookupRecord(ctx, sid);
    writeHome(ctx, { cliSessionId: sid, localId: rec.localId, title: rec.title, setAt: now() });
    log(`home set: ${sid}${old && old.cliSessionId !== sid ? ` (was ${old.cliSessionId})` : ''}`);
    return { rec, replaced: old && old.cliSessionId !== sid ? old : null };
  };

  /**
   * What `home check` does, as one object: lists the open items and, in the home, takes the pending notices and claims the relay (`text`). Shared by `check`,
   * `wait --check` and `run`. Returns {mode, obj, lines}; `obj` is the `check --json` object.
   */
  const buildCheck = (sid) => {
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
        const sets = [its, rest];
        for (const s of sets) { const fresh = s.filter((i) => !acked.has(i.key)); if (fresh.length) claimRelay(ctx, fingerprint(fresh)); }
      } catch { /* the claim is a courtesy */ }
    }
    const note = route.mode === 'home' ? null : route.mode === 'legacy' ? 'home routing is off (home.routing false): nothing was claimed' : 'this session is not the session-sync chat: nothing was claimed';
    // 0.8.0: a connector-link item carries its sign-in link here (read from accounts/web-adds.json); the link is never part of the key or the fingerprint
    const links = new Map(); try { for (const l of pendingLinks(ctx, now())) links.set(`connector-link:${l.acct.slice(0, 8)}:${l.name}`, l.link); } catch { /* no links */ }
    const shown = its.map((i) => (i.kind === 'connector-link' && links.has(i.key) ? { ...i, link: links.get(i.key) } : i));
    return {
      mode: route.mode, texts, shown, note,
      obj: { ok: true, mode: route.mode, fp: fingerprint(its), items: shown, text: texts, ...(note ? { note } : {}) },
      lines: [...(note ? [`(${note})`] : []), ...texts, its.length ? `${its.length} item(s):` : 'no items', ...shown.map((i) => `  ${i.kind}  ${i.key}  ${i.summary}${i.needsUser ? '  [needs the user]' : ''}${i.link ? `  link: ${i.link}` : ''}`)].join('\n'),
    };
  };

  /** Acknowledge `given` keys (null = every current item). A key whose item is gone is dropped from the record. Returns {add, keys}. */
  const ackKeys = (given) => {
    const live = new Set(items(ctx, cfg, now()).map((i) => i.key));
    const add = given ?? [...live];
    const kept = readAck(ctx).keys.filter((k) => live.has(k));      // an acknowledged key whose item is gone is dropped
    writeAck(ctx, [...kept, ...add], now());
    log(`home ack: ${add.length} key(s)`);
    return { add, keys: readAck(ctx).keys };
  };

  if (sub === 'set') {
    const sid = sidOf();
    if (!SID_RE.test(sid)) return fail('home set: no session id. Pass --session <cliSessionId> or run it inside the session (CLAUDE_CODE_SESSION_ID).');
    const { rec, replaced } = setHome(sid);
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
    const c = buildCheck(sidOf());
    emit(c.obj, c.lines);
    return 0;
  }

  if (sub === 'ack') {
    const given = flag('keys') !== undefined ? list('keys') : null;
    if (has('--keys') && !given?.length) return fail('home ack: --keys needs a comma-separated list; --all acknowledges every current item.');
    const { add, keys } = ackKeys(given);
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
    // 0.11.0: only an explicit limit makes a timeout exit (the flag, or a `home.waitMaxMin` that is not the default); otherwise the waiter loops on until its life cap
    const cfgMax = Number.isInteger(cfg.home?.waitMaxMin) && cfg.home.waitMaxMin !== HOME_DEFAULTS.waitMaxMin ? cfg.home.waitMaxMin : undefined;
    const bounded = has('--max-min') || cfgMax !== undefined;
    const limitMs = bounded ? num(flag('max-min') ?? cfgMax, HOME_DEFAULTS.waitMaxMin) * 60 * 1000 : (deps.lifeMs ?? WAIT_LIFE_MS);
    const gapMs = flag('gap-sec') !== undefined ? num(flag('gap-sec'), NEW_GAP_MS / 1000) * 1000 : NEW_GAP_MS;
    const nap = deps.sleep ?? sleep;
    const wantCheck = has('--check');
    const started = now();
    const announced = new Set();   // plugin-updated keys this waiter has handled (in-process: survives a failing state write)
    // 0.13.0 (review W1): the Claude process this waiter was started from, found once now (listTreeReal gives the parents). When that process is stopped (an account switch, a repair) the waiter
    // would live on as an orphan: its exit reaches nobody, `home show` says 'waiter running', and the next `home wait` of the chat ends 'already-running'. So each poll checks that the pid still
    // exists and, when it is gone, removes the heartbeat and exits without acknowledging or consuming anything. Not found (no listing, not Windows, no claude above this process): as before.
    // A test run (the sandbox preload sets SESSION_SYNC_TEST_SANDBOX, children inherit it) never lists the real processes unless it injects deps.listTree.
    const selfPid = deps.pid ?? process.pid;
    const isAlive = deps.alive ?? ((pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; } });
    let parentPid = null; let parentSought = null;
    // item C: the listing can take up to 20 s, so it runs AFTER the lock and the heartbeat are taken (a second waiter started meanwhile is refused, `home show` sees this one);
    // findParent is asked once (a second ask gets the same answer)
    const findParent = () => parentSought ?? (parentSought = (async () => {
      try { const lt = deps.listTree ?? (process.env.SESSION_SYNC_TEST_SANDBOX ? null : () => listTreeReal()); const tree = lt ? await lt() : null; parentPid = tree ? claudeAncestor(tree, selfPid) : null; } catch { parentPid = null; }
    })());
    const parentGone = () => { if (parentPid === null) return false; try { return !isAlive(parentPid); } catch { return false; } };
    // already-running: the heartbeat belongs to the other waiter (clearAlive is pid-guarded too, but this exit never touches it)
    const finish = (obj) => { if (obj.reason !== 'already-running') clearAlive(ctx); log(`home wait: exit ${obj.reason}${obj.why ? ` (${obj.why})` : ''}`); out(JSON.stringify(obj)); return 0; };
    // config.json is read again whenever it changed (a stat per poll), so `comments.relay false`, `comments.batchAheadMin 0` and the like reach a waiter that lives for days
    const cfgFile = deps.configFile ?? CONFIG_FILE;
    const cfgStamp = () => { try { const s = statSync(cfgFile); return `${s.mtimeMs}:${s.size}`; } catch { return ''; } };
    let cfgSeen = cfgStamp();
    const refreshCfg = () => {
      const st = cfgStamp();
      if (st === cfgSeen) return;
      cfgSeen = st;
      try { cfg = (deps.loadConfig ?? loadConfig)(); log('home wait: config changed, reloaded'); } catch (e) { log(`home wait: config reload failed: ${e?.message || e}`); }   // the old settings stay
    };
    // --ack before the first poll, whatever the waiter then does (also when it exits already-running): the keys the home handled in its last wake, or `all`.
    // Only in the home: a session that is not the home (it exits `moved` below) must not acknowledge the home's items. Once, and only after the chat's process was found alive.
    let ackDone = false;
    const ackFirst = () => {
      if (ackDone) return; ackDone = true;
      if (has('--ack') && readHome(ctx)?.cliSessionId === sid) {
        try {
          const v = flag('ack');
          if (v === 'all') ackKeys(null);
          else if (v) { const given = list('ack'); if (given.length) ackKeys(given); }
        } catch (e) { log(`home wait: --ack failed: ${e?.message || e}`); }
      }
    };
    const onSignal = () => { clearAlive(ctx); releaseWaitLock(ctx); process.exit(0); };
    process.once('SIGTERM', onSignal); process.once('SIGINT', onSignal);
    let locked = false; let keepalive = null;
    try {
      for (let first = true; ; first = false) {
        if (!first && parentGone()) return finish({ reason: 'cli-gone' });   // the chat's Claude process is gone: nobody hears this exit; nothing is acknowledged or consumed
        try {
          // the home first (a waiter of a session that is not the home never touches the real heartbeat), then another live waiter
          const home = readHome(ctx);
          if (!home || home.cliSessionId !== sid) return finish({ reason: 'moved', home: home ? home.cliSessionId : null });
          if (first) {
            const a = readAlive(ctx);
            const lock = a && a.pid !== process.pid && homeRunning(ctx, home, now()) ? { ok: false, pid: a.pid } : acquireWaitLock(ctx, aliveWindowMs(pollSec), now());   // two waiters started at once: only one creates the lock
            if (!lock.ok) {
              // refused: the other waiter's files stay as they are; still the same answers as before the listing moved (a gone process first, then the ack)
              await findParent();
              if (parentGone()) return finish({ reason: 'cli-gone' });
              ackFirst();
              return finish({ reason: 'already-running', pid: lock.pid });
            }
            locked = true;
          } else touchWaitLock(ctx, now());
        } catch (e) { log(`home wait: poll failed: ${e?.message || e}`); }
        writeAlive(ctx, sid, now(), pollSec);
        if (first) {
          // the listing runs with the heartbeat and the lock held and renewed (a slow listing cannot let them go stale)
          const beat = () => { try { writeAlive(ctx, sid, now(), pollSec); touchWaitLock(ctx, now()); } catch { /* the next beat retries */ } };
          keepalive = setInterval(beat, deps.keepaliveMs ?? Math.min(5000, Math.max(250, aliveWindowMs(pollSec) / 4)));
          keepalive.unref?.();
          try { await findParent(); } finally { clearInterval(keepalive); keepalive = null; }
          if (parentGone()) return finish({ reason: 'cli-gone' });   // nothing is acknowledged or consumed
          ackFirst();
          writeAlive(ctx, sid, now(), pollSec);
          const home2 = readHome(ctx);   // the home may have moved while the listing ran
          if (!home2 || home2.cliSessionId !== sid) return finish({ reason: 'moved', home: home2 ? home2.cliSessionId : null });
        }
        refreshCfg();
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
              if (parentGone()) return finish({ reason: 'cli-gone' });   // it ended during this poll: the set stays for the next waiter
              writeLastNew(ctx, fp, now());
              claimRelay(ctx, fp);   // the home is handling this set: no other session relays it
              let check = null;
              if (wantCheck) { try { check = buildCheck(sid).obj; } catch (e) { log(`home wait: check failed: ${e?.message || e}`); } }   // the exit line then carries what `home check --json` prints
              return finish({ reason: 'new', fp, items: fresh, ...(check ? { check } : {}) });
            }
          }
        } catch (e) { log(`home wait: poll failed: ${e?.message || e}`); }
        // a newer plugin copy: end here, once per copy, so the home's re-arm can start the new code from the `cli` named in the line. A copy already announced is not announced
        // again: a re-arm from the old root (or a copy of another account that is legitimately ahead) would otherwise end this waiter every 30 minutes
        try {
          const nc = newerCopy((deps.installed ?? installedCopies)(ctx), deps.selfVersion ?? PLUGIN_VERSION, now() - started, deps.updateMinRunMs);
          if (nc) {
            const seen = readUpdateSeen(ctx); const key = copyKey(nc);
            if (!seen.includes(key) && !announced.has(key)) {
              // the memory is what stops a re-arm from ending every 30 minutes: when it cannot be written, keep waiting rather than exit for a copy that would be announced again
              let saved = true;
              try { writeUpdateSeen(ctx, [...seen, key], now()); } catch (e) { saved = false; log(`home wait: could not remember the update, not ending for it: ${e?.message || e}`); }
              announced.add(key);   // this waiter never ends twice for one copy, saved or not
              if (saved) return finish({ reason: 'timeout', why: 'plugin-updated', version: nc.version, cli: cliOfCopy(nc) });
            }
          }
        } catch { /* no signal */ }
        if (now() - started >= limitMs) return finish({ reason: 'timeout', ...(bounded ? {} : { why: 'life-cap' }) });
        await nap(Math.min(pollMs, Math.max(1, limitMs - (now() - started))));
      }
    } finally {
      process.off('SIGTERM', onSignal); process.off('SIGINT', onSignal);
      if (keepalive) clearInterval(keepalive);
      clearAlive(ctx);
      if (locked) releaseWaitLock(ctx);
    }
  }

  /**
   * 0.11.0 `run`: the cold start (first run, after /clear, after a crash) in one call: `set` when this session is not the home, `check`, then the items with
   * the command for each kind and the re-arm line. It starts nothing: the home chat re-arms with its own background `home wait`, because only that job's exit wakes it.
   */
  if (sub === 'run') {
    const sid = sidOf();
    if (!SID_RE.test(sid)) return fail('home run: --session <cliSessionId> is required.');
    let home = readHome(ctx);
    let replaced = null; let didSet = false; let replacedState = null;
    if (!home || home.cliSessionId !== sid) {
      // taking over from another chat is allowed (the cold start after a crash needs it) but never silent: the output says whether that chat was live and had a waiter
      if (home) { try { replacedState = { live: homeLive(ctx, home, { fresh: true }), running: homeRunning(ctx, home, now()) }; } catch { replacedState = null; } }
      ({ replaced } = setHome(sid)); home = readHome(ctx); didSet = true;
    }
    const c = buildCheck(sid);
    const acked = new Set(readAck(ctx).keys);
    const fresh = c.shown.filter((i) => !acked.has(i.key));
    // the cli to run and re-arm from: `--cli <path>` (the `cli` of a plugin-updated exit), else the newest installed copy when one is ahead of this one, else this copy
    const cli = (() => {
      const given = flag('cli');
      if (given && /cli\.mjs$/i.test(given) && existsSync(given)) return given;
      try { const nc = newerCopy((deps.installed ?? installedCopies)(ctx), deps.selfVersion ?? PLUGIN_VERSION, Infinity); if (nc && existsSync(cliOfCopy(nc))) return cliOfCopy(nc); } catch { /* this copy */ }
      return fileURLToPath(new URL('../cli.mjs', import.meta.url));
    })();
    const actionOf = (i) => {
      if (typeof i.command === 'string' && i.command) return i.command;
      const a = ITEM_ACTIONS[i.kind];
      if (typeof a === 'string') return a;
      if (!a || typeof a !== 'object') return null;
      return typeof a.command === 'string' && a.command ? `node "${cli}" ${a.command.replace(/<sid>/g, sid)}` : (a.how ?? a.action ?? a.text ?? null);   // ITEM_ACTIONS: {command (a cli.mjs subcommand, or null), how}
    };
    const running = homeRunning(ctx, home, now());
    const hb = running ? readAlive(ctx) : null;
    const keys = fresh.map((i) => i.key).join(',');
    const keyArg = /^[A-Za-z0-9:_.,@=-]+$/.test(keys) ? keys : `"${keys.replace(/"/g, '')}"`;
    const rearm = running ? null : `node "${cli}" home wait --session ${sid} --check${keys ? ` --ack ${keyArg}` : ''}`;
    const ackCmd = running && keys ? `node "${cli}" home ack --keys ${keyArg}` : null;
    const shown = c.shown.map((i) => ({ ...i, action: actionOf(i), handled: acked.has(i.key) }));
    const replacedNote = replaced ? ` It replaces ${replaced.title ? `"${replaced.title}"` : replaced.cliSessionId}${replacedState?.live ? ', which is still live' : ''}${replacedState?.running ? ' and has a waiter running (that waiter exits as moved)' : ''}.` : '';
    emit({ ...c.obj, ok: true, set: didSet, replaced, ...(replacedState ? { replacedState } : {}), home, items: shown, rearm: { running, pid: hb?.pid ?? null, command: rearm, ack: ackCmd, cli } },
      [didSet ? `This is now the session-sync chat${home?.title ? ` ("${home.title}")` : ''}.${replacedNote}` : null,
        c.lines,
        ...shown.flatMap((i) => (i.action ? [`    ${i.kind}: ${i.action}`] : [])),
        running ? `waiter: running (pid ${hb?.pid ?? '?'}), do not start another${ackCmd ? `; when the items are handled: ${ackCmd}` : ''}` : `re-arm: ${rearm}   (run_in_background)`].filter(Boolean).join('\n'));
    return 0;
  }

  return fail(HOME_USAGE);
}
