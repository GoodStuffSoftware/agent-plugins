/**
 * config.mjs — user settings, editable conversationally.
 *
 * An environment variable is a bad home for "where do my backups go". You can't
 * see it, you set it differently on every OS, a scheduled task or hook may not
 * inherit it, and you cannot ask Claude to change it. So the real setting lives
 * in a small JSON file next to the sync state, and the skills read and write it.
 *
 *   ~/.claude/session-sync/config.json
 *
 * Precedence, highest first:
 *   1. CLAUDE_SESSION_SYNC_REMOTE   (env — for CI or a one-off override)
 *   2. config.json
 *   3. the built-in default
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';

export const STATE_DIR = join(homedir(), '.claude', 'session-sync');
export const CONFIG_FILE = join(STATE_DIR, 'config.json');

/** Remote Control restore (accounts/rcrestore.mjs). Defined here, with the other settings; rcrestore.mjs re-exports it. */
export const RC_DEFAULTS = Object.freeze({ enabled: true, days: 3, wake: true, quietReconnect: true, wakeMax: 4, logonTask: true, liveRelink: 'idle-only', liveMax: 10, liveEveryMs: 600000, spawnFix: 'auto' });

export const LIVE_RELINK_MODES = Object.freeze(['off', 'idle-only']);
export const SPAWN_FIX_MODES = Object.freeze(['auto', 'off']);

/** The `rcRestore` settings from a loaded config, validated: a partial block keeps the other defaults, a bad value falls back. */
export function rcSettings(cfg = {}) {
  const raw = cfg?.rcRestore && typeof cfg.rcRestore === 'object' ? cfg.rcRestore : {};
  const days = Number(raw.days);
  const wakeMax = Number(raw.wakeMax);
  const liveMax = Number(raw.liveMax);
  const liveEveryMs = Number(raw.liveEveryMs);
  return {
    enabled: raw.enabled === undefined ? RC_DEFAULTS.enabled : raw.enabled !== false,
    days: Number.isFinite(days) && days >= 1 && days <= 90 ? days : RC_DEFAULTS.days,
    wake: raw.wake === undefined ? RC_DEFAULTS.wake : raw.wake !== false,
    quietReconnect: raw.quietReconnect === undefined ? RC_DEFAULTS.quietReconnect : raw.quietReconnect !== false,
    wakeMax: Number.isInteger(wakeMax) && wakeMax >= 1 && wakeMax <= 60 ? wakeMax : RC_DEFAULTS.wakeMax,
    logonTask: raw.logonTask === undefined ? RC_DEFAULTS.logonTask : raw.logonTask !== false,
    liveRelink: LIVE_RELINK_MODES.includes(raw.liveRelink) ? raw.liveRelink : RC_DEFAULTS.liveRelink,
    liveMax: Number.isInteger(liveMax) && liveMax >= 1 && liveMax <= 100 ? liveMax : RC_DEFAULTS.liveMax,
    liveEveryMs: Number.isFinite(liveEveryMs) && liveEveryMs >= 60000 && liveEveryMs <= 86400000 ? Math.floor(liveEveryMs) : RC_DEFAULTS.liveEveryMs,
    spawnFix: SPAWN_FIX_MODES.includes(raw.spawnFix) ? raw.spawnFix : RC_DEFAULTS.spawnFix,   // not gated by `enabled`
  };
}

/**
 * Artifact sharing across linked accounts (artifacts.mjs). enabled: on by default (it still does nothing unless accounts are
 * linked). emails: claude.ai account id (full uuid or a prefix of it) -> that account's email, which the share skill types into
 * claude.ai's Share dialog. session-sync does not know the emails by itself: the app's config holds them next to sign-in data, which
 * this plugin never reads.
 */
export function artifactShareSettings(cfg = {}) {
  const raw = cfg?.artifactShare && typeof cfg.artifactShare === 'object' ? cfg.artifactShare : {};
  const emails = {};
  if (raw.emails && typeof raw.emails === 'object' && !Array.isArray(raw.emails)) {
    for (const [k, v] of Object.entries(raw.emails)) {
      if (/^[0-9a-f-]{4,36}$/i.test(k) && typeof v === 'string' && /^[^\s@]+@[^\s@]+$/.test(v.trim())) emails[k.toLowerCase()] = v.trim();
    }
  }
  return { enabled: raw.enabled !== false, emails };
}

/**
 * Connector parity at an account switch (accounts/connsets.mjs, busfail.mjs). enabled: false skips the connector comparison in `accounts ready`
 * (it says so in a WARN line). busUrls: the URLs of the agent bus connector, to find its uuids for `accounts bus-failures`. staleDays: how far
 * back `accounts connector-stale` looks for sessions. reconnectAfterSwitch (0.5.24): false stops the post-switch connector check the hook asks sessions for.
 * reconnectGate (0.11.0): 'evidence' (default) tells a session to run the check only when the plugin can see a reason (accounts/reconnect-gate.mjs);
 * 'always' is the 0.10.2 behaviour (every due session is told; the list of chronic failures is still added to the text).
 */
// autoRestore (0.6.0, default false): only the boolean true turns it on.
export const RECONNECT_GATE_MODES = Object.freeze(['evidence', 'always']);
export const CONNECTOR_PARITY_DEFAULTS = Object.freeze({ enabled: true, busUrls: Object.freeze(['https://deckhand.goodstuff.software/mcp']), staleDays: 7, localEntries: Object.freeze([]), reconnectAfterSwitch: true, reconnectGate: 'evidence', autoRestore: false });

/** 0.5.22 leg B: why a plugin-managed local MCP entry (name, url) is refused, or null. https only, no userinfo/query/fragment (it is stored and printed); name [a-z0-9-]+, never `agent-bus` or `plugin*`. */
export function localEntryProblem(name, url) {
  if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(name)) return 'the name must be lowercase letters, digits and hyphens, not starting with a hyphen';
  if (name === 'agent-bus' || name.startsWith('plugin')) return `the name "${name}" is reserved (agent-bus and plugin* belong to the app and plugins)`;
  let u; try { u = new URL(String(url)); } catch { return 'the URL is not valid'; }
  if (u.protocol !== 'https:') return 'the URL must be https';
  if (u.username || u.password || u.search || u.hash) return 'the URL must have no user info, query or fragment';
  return null;
}

/** The `connectorParity` settings from a loaded config, validated: a partial block keeps the other defaults, a bad value falls back. */
export function connectorParitySettings(cfg = {}) {
  const raw = cfg?.connectorParity && typeof cfg.connectorParity === 'object' ? cfg.connectorParity : {};
  const days = Number(raw.staleDays);
  const urls = Array.isArray(raw.busUrls) ? raw.busUrls.filter((u) => typeof u === 'string' && /^https:\/\/\S+$/i.test(u.trim())).map((u) => u.trim()) : [];
  return {
    enabled: raw.enabled === undefined ? CONNECTOR_PARITY_DEFAULTS.enabled : raw.enabled !== false,
    busUrls: urls.length ? urls : [...CONNECTOR_PARITY_DEFAULTS.busUrls],
    reconnectAfterSwitch: raw.reconnectAfterSwitch === undefined ? CONNECTOR_PARITY_DEFAULTS.reconnectAfterSwitch : raw.reconnectAfterSwitch !== false,
    reconnectGate: RECONNECT_GATE_MODES.includes(String(raw.reconnectGate ?? '').trim().toLowerCase()) ? String(raw.reconnectGate).trim().toLowerCase() : CONNECTOR_PARITY_DEFAULTS.reconnectGate,
    autoRestore: raw.autoRestore === undefined ? CONNECTOR_PARITY_DEFAULTS.autoRestore : raw.autoRestore === true,
    staleDays: Number.isInteger(days) && days >= 1 && days <= 90 ? days : CONNECTOR_PARITY_DEFAULTS.staleDays,
    localEntries: (Array.isArray(raw.localEntries) ? raw.localEntries : []).filter((e, i, a) => e && typeof e === 'object' && !localEntryProblem(e.name, e.url) && a.findIndex((x) => x?.name === e.name) === i).map((e) => ({ name: e.name, url: String(e.url) })),
  };
}

/**
 * Plugin mirror (0.5.27, accounts/pluginmirror.mjs): `enabled` (default true) copies a newer CLI plugin install over an older desktop-app copy in every
 * account; `catalog` (default false) also does it for anthropic_catalog plugins. `config pluginMirror.enabled|catalog`.
 */
export const PLUGIN_MIRROR_DEFAULTS = Object.freeze({ enabled: true, catalog: false });
export function pluginMirrorSettings(cfg = {}) {
  const raw = cfg?.pluginMirror && typeof cfg.pluginMirror === 'object' ? cfg.pluginMirror : {};
  return {
    enabled: raw.enabled === undefined ? PLUGIN_MIRROR_DEFAULTS.enabled : raw.enabled !== false,
    catalog: raw.catalog === undefined ? PLUGIN_MIRROR_DEFAULTS.catalog : raw.catalog === true,
  };
}

/**
 * CLI identity (0.9.4, accounts/cliidentity.mjs): `align` (default true) lets session-sync write the loaded account's stored `oauthAccount` block into
 * `~/.claude.json` at a switch, in the SessionStart hook and by hand. false: align is skipped everywhere; capture still runs. `config cliIdentity.align true|false`.
 */
export const CLI_IDENTITY_DEFAULTS = Object.freeze({ align: true });
export function cliIdentitySettings(cfg = {}) {
  const raw = cfg?.cliIdentity && typeof cfg.cliIdentity === 'object' ? cfg.cliIdentity : {};
  return { align: raw.align === undefined ? CLI_IDENTITY_DEFAULTS.align : raw.align !== false };
}

/**
 * Transcript identity (0.9.5, accounts/transcript-identity.mjs): after a switch, conversations modified in the last `days` days (1-365, default 30) whose
 * CLI is not running are rewritten so their credential_org rows name the loaded account and their history-suppression rows are deleted (else Remote Control links mint without history).
 * `config rcIdentity.enabled true|false`, `config rcIdentity.days <n>`.
 */
export const RC_IDENTITY_DEFAULTS = Object.freeze({ enabled: true, days: 30 });
export function rcIdentitySettings(cfg = {}) {
  const raw = cfg?.rcIdentity && typeof cfg.rcIdentity === 'object' ? cfg.rcIdentity : {};
  const days = Number(raw.days);
  return { enabled: raw.enabled === undefined ? RC_IDENTITY_DEFAULTS.enabled : raw.enabled !== false,
    days: Number.isFinite(days) && days >= 1 && days <= 365 ? Math.floor(days) : RC_IDENTITY_DEFAULTS.days };
}

/**
 * Cross-org first-prompt notice (0.5.28, accounts/crossorg.mjs): `prompt` is 'warn' (default: a one-time warning with the first prompt of a session that
 * last ran under the other account before the newest switch), 'block' (the same text blocks that prompt once; sending it again goes through) or 'off'.
 * `config crossOrg.prompt warn|block|off`.
 */
export const CROSS_ORG_PROMPT_MODES = Object.freeze(['warn', 'block', 'off']);
export const CROSS_ORG_DEFAULTS = Object.freeze({ prompt: 'warn' });
export function crossOrgSettings(cfg = {}) {
  const raw = cfg?.crossOrg && typeof cfg.crossOrg === 'object' ? cfg.crossOrg : {};
  const p = String(raw.prompt ?? '').trim().toLowerCase();
  return { prompt: CROSS_ORG_PROMPT_MODES.includes(p) ? p : CROSS_ORG_DEFAULTS.prompt };
}

/**
 * The comment relay (0.7.0, lib/home/comments.mjs): `relay` (default true; false = no registration, no due item), `pollMin` (default 10, 1-240: how long after a
 * sweep the next one is due) and `maxPollMin` (default 60, 1-1440: the backoff ceiling while nothing changes; never below pollMin). A bad value falls back.
 * 0.11.0: `quietMaxPollMin` (default 240, 1-1440; never below maxPollMin) is the ceiling for an artifact that has never had a thread (set it to maxPollMin's value
 * to get the 0.10.2 cadence back); `batchAheadMin` (default 15, 0-240; 0 = off) sweeps the entries that fall due within that many minutes together with one that is due now.
 */
export const COMMENTS_DEFAULTS = Object.freeze({ relay: true, pollMin: 10, maxPollMin: 60, quietMaxPollMin: 240, batchAheadMin: 15 });
export function commentsSettings(cfg = {}) {
  const raw = cfg?.comments && typeof cfg.comments === 'object' ? cfg.comments : {};
  const int = (v, lo, hi, d) => { const n = typeof v === 'number' ? v : NaN; return Number.isInteger(n) && n >= lo && n <= hi ? n : d; };
  const pollMin = int(raw.pollMin, 1, 240, COMMENTS_DEFAULTS.pollMin);
  const maxPollMin = Math.max(pollMin, int(raw.maxPollMin, 1, 1440, COMMENTS_DEFAULTS.maxPollMin));
  return {
    relay: raw.relay === undefined ? COMMENTS_DEFAULTS.relay : raw.relay !== false, pollMin, maxPollMin,
    quietMaxPollMin: Math.max(maxPollMin, int(raw.quietMaxPollMin, 1, 1440, COMMENTS_DEFAULTS.quietMaxPollMin)),
    batchAheadMin: int(raw.batchAheadMin, 0, 240, COMMENTS_DEFAULTS.batchAheadMin),
  };
}

/**
 * The home chat (0.6.0, lib/home/*): `routing` (default true; false = legacy, every session is told what is waiting as before), `pollSec` (default 60,
 * 1-600: how often `home wait` looks; the waiter counts as running for 3 polls, at least 3 minutes) and `waitMaxMin` (1-1440; default 480). Since 0.11.0 the default 480
 * means NO timeout exit: a `home wait` runs until something new appears, up to its 7-day life cap. Any other value in range (or `--max-min <n>`) makes it exit `timeout` after
 * that many minutes; for exactly 480 minutes pass `--max-min 480` (a configured 480 cannot be told from the default). A running waiter re-reads this file when it changes,
 * except `pollSec` and `waitMaxMin`, which apply at its next start. A bad value falls back to the default.
 */
export const HOME_DEFAULTS = Object.freeze({ routing: true, pollSec: 60, waitMaxMin: 480 });
export function homeSettings(cfg = {}) {
  const raw = cfg?.home && typeof cfg.home === 'object' ? cfg.home : {};
  const int = (v, lo, hi, d) => { const n = typeof v === 'number' ? v : NaN; return Number.isInteger(n) && n >= lo && n <= hi ? n : d; };
  return {
    routing: raw.routing === undefined ? HOME_DEFAULTS.routing : raw.routing !== false,
    pollSec: int(raw.pollSec, 1, 600, HOME_DEFAULTS.pollSec),
    waitMaxMin: int(raw.waitMaxMin, 1, 1440, HOME_DEFAULTS.waitMaxMin),
  };
}

/**
 * The fixer hold (0.12.0, lib/accounts/fixerhold.mjs): `accounts ready` asks the separate auto-fixer to stop claiming work while an account switch is in
 * progress. `enabled` (default true; only the boolean false turns it off) and `minutes` (default 60, whole number 1-1440: how long the hold lasts from each prep run).
 */
export const FIXER_HOLD_DEFAULTS = Object.freeze({ enabled: true, minutes: 60 });
export function fixerHoldSettings(cfg = {}) {
  const raw = cfg?.fixerHold && typeof cfg.fixerHold === 'object' ? cfg.fixerHold : {};
  const m = typeof raw.minutes === 'number' ? raw.minutes : NaN;
  return { enabled: raw.enabled !== false, minutes: Number.isInteger(m) && m >= 1 && m <= 1440 ? m : FIXER_HOLD_DEFAULTS.minutes };
}

/**
 * The trim of bookkeeping rows in very long chats (0.13.0, lib/accounts/rctrim.mjs). `enabled` (default false; only the boolean true turns it on) and
 * `rows` (default 85000, whole number 50000-99000: a chat with at least this many rows is a candidate).
 * `holdReconnect` (0.14.1, default true; only false turns it off): a chat queued for trimming is not reconnected until trimmed, 60 minutes at most.
 * `trimAtQuit` (0.14.1, default false): when the desktop app has fully quit, the watcher trims every due chat.
 * `idleStop` (0.14.1, default false): the watcher may stop the CLI of a chat idle 30 minutes or more so that it can be trimmed.
 */
export const RC_TRIM_DEFAULTS = Object.freeze({ enabled: false, rows: 85000, holdReconnect: true, trimAtQuit: false, idleStop: false });
export function rcTrimSettings(cfg = {}) {
  const raw = cfg?.rcTrim && typeof cfg.rcTrim === 'object' ? cfg.rcTrim : {};
  const n = typeof raw.rows === 'number' ? raw.rows : NaN;
  return { enabled: raw.enabled === true, rows: Number.isInteger(n) && n >= 50000 && n <= 99000 ? n : RC_TRIM_DEFAULTS.rows, holdReconnect: raw.holdReconnect !== false, trimAtQuit: raw.trimAtQuit === true, idleStop: raw.idleStop === true };
}

export const DEFAULTS = Object.freeze({
  // <rclone remote>:<path>. The path is yours — put it wherever you keep things.
  remote: 'gdrive:Claude/live',
  // Turn syncing off on one machine without uninstalling (e.g. a shared box).
  enabled: true,
  // Desktop notifications for sync start/finish. Failures always notify;
  // this is the master kill switch — false silences EVERYTHING, failures
  // included, because that's a deliberate opt-out, not a filter.
  notifications: true,
  // How chatty ROUTINE (non-failure) toasts are, once `notifications` is true:
  //   'all'       — a toast for every start and every success (the old, only,
  //                 behaviour — noisy on a machine with many short sessions).
  //   'first-run' — show the routine "backing up" / "backed up" / "restored"
  //                 toasts once, ever, to confirm the plugin is alive, then
  //                 go quiet. DEFAULT.
  //   'failures'  — routine toasts never show; only failures and conflicts do.
  //   'needs-you' — only alerts you must act on: no routine toasts and no "please wait" one either.
  // Failures, the pull "please wait" warning, and conflict notices are NEVER
  // gated by this — see notify.mjs's own doc comment on `persist`.
  notifyMode: 'first-run',
  // Windows alerts go through the user's ONE shared alert sender script, not through session-sync.
  // alertSender: the script file; alertApp: the app name it is called with (the shared tools own the name and the look).
  alertSender: join(homedir(), '.claude', 'tools', 'tell-me-when-alert.ps1'),
  alertApp: 'Session Sync',
  // A failed backup alerts only when no push has succeeded for this many hours (1 to 720), then at most once a day until one does.
  backupAlertHours: 24,
  // Minimum minutes between two successful pushes, independent of the sync
  // lock. The lock only stops two pushes running AT ONCE; on its own, a hook
  // that fires seconds after the last one finished gets a fresh lock instantly
  // and syncs again. This is what actually caps "N conversations in an hour
  // = N syncs." For a hook-started auto-pull it holds back the expensive,
  // notifying pull(). The cheap remote check has its own window (next key).
  debounceMinutes: 5,
  // Minutes that all chat starts on this machine share ONE look at the remote's
  // marker file (a Google Drive read that can take seconds to a minute). The first
  // start after the window opens runs the check in the background; the starts after
  // it skip it. A check that failed, found the sync lock busy or never finished does
  // not count, so the next start checks again. 0 = no sharing: every start runs its
  // own check (still in the background, so no start ever waits for the remote). A
  // manual auto-pull, pull or push never looks at this. Invalid values use 5.
  remoteCheckMinutes: 5,
  // Extra rclone --exclude patterns, on top of the built-in secret-file excludes (lib/excludes.mjs). Applied to every
  // synced tree, push and pull, e.g. ["my-key.txt*"].
  extraExcludes: [],
  // Several claude.ai accounts signed into the desktop app on this machine:
  //   'ask'  — ask once (via the SessionStart hook) whether to share conversations,
  //            tasks and settings between them. DEFAULT.
  //   'auto' — share without asking.
  //   'off'  — never ask, never touch the per-account folders.
  // Env CLAUDE_PLUGIN_OPTION_ACCOUNTLINK overrides the file when set to a valid value.
  accountLink: 'ask',
  // While the account go-live runs with Claude closed, show progress: a tray icon with the current step and a start and end
  // balloon on Windows, a start and end notification on macOS and Linux. false: nothing is shown (the go-live still runs).
  progressIcon: true,
  // Remote Control restore after a restart of the Claude desktop app (accounts/rcrestore.mjs). Windows only; elsewhere it does nothing.
  //   enabled: relink stale links and mark sessions so the app reconnects them at its next start (free, no model turn)
  //   days:    only sessions active within this many days are looked at (1-90)
  //   wake:    after the restart, the first prompt of one session wakes the rest with one short turn each (costs a turn per session)
  //   quietReconnect: a reconnect message to a chat with no unfinished work is blocked by the hook, so it costs no model turn (false: every woken chat takes a turn, as before 0.10.0)
  //   logonTask: a hidden "At log on" task runs the relink after a Windows restart, when the quit step could not (false: no task)
  //   liveRelink: 'idle-only' (default) clears a stale link of a session whose CLI is not running while the app runs; 'off' never does
  //   liveMax / liveEveryMs: the most links one live pass clears (default 10), and how often the watcher looks (default 600000 ms)
  //   spawnFix: 'auto' (default) detaches the Remote Control spawn record of a session started from claude.ai under another account, at the
  //             next stop of Claude (an account switch or quit; whatever `enabled` says); 'off' never edits a record (detection still reports)
  rcRestore: RC_DEFAULTS,
  // Share new artifacts with the other linked account (invite sent and accepted by an agent-driven browser; artifacts.mjs; `config artifactShare.enabled|email`).
  artifactShare: Object.freeze({ enabled: true, emails: Object.freeze({}) }),
  // Connector parity at an account switch (see connectorParitySettings; `config connectorParity.enabled|staleDays|busUrls`).
  connectorParity: CONNECTOR_PARITY_DEFAULTS,
  // Mirror a newer CLI plugin install over older desktop-app copies in every account (see pluginMirrorSettings; `config pluginMirror.enabled|catalog`).
  pluginMirror: PLUGIN_MIRROR_DEFAULTS,
  // First prompt after an account switch (see crossOrgSettings; `config crossOrg.prompt warn|block|off`).
  crossOrg: CROSS_ORG_DEFAULTS,
  // Keep the CLI's cached identity (`oauthAccount` of ~/.claude.json) in step with the app's account (see cliIdentitySettings; `config cliIdentity.align true|false`).
  cliIdentity: CLI_IDENTITY_DEFAULTS,
  // Rewrite recent transcripts to name the loaded account after a switch (see rcIdentitySettings; `config rcIdentity.enabled|days`).
  rcIdentity: RC_IDENTITY_DEFAULTS,
  // The one session-sync chat of this machine (see homeSettings; edit config.json: home.routing|pollSec|waitMaxMin).
  home: HOME_DEFAULTS,
  // The comment relay for artifacts this account cannot watch (see commentsSettings; `config comments.relay|pollMin|maxPollMin`).
  comments: COMMENTS_DEFAULTS,
  // The fixer hold set by `accounts ready` (see fixerHoldSettings; `config fixerHold.enabled|minutes`).
  fixerHold: FIXER_HOLD_DEFAULTS,
  // The trim of bookkeeping rows in very long chats, off by default (see rcTrimSettings; `config rcTrim.enabled|rows|holdReconnect|trimAtQuit|idleStop`).
  rcTrim: RC_TRIM_DEFAULTS,
});

/** remoteCheckMinutes: a finite number 0..1440 (0 = no sharing); anything else is the default. */
export const REMOTE_CHECK_DEFAULT_MIN = 5;
export function remoteCheckMinutes(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1440 ? v : REMOTE_CHECK_DEFAULT_MIN;
}

export const ACCOUNT_LINK_MODES = Object.freeze(['ask', 'auto', 'off']);

export function loadConfig() {
  let file = {};
  try { file = JSON.parse(readFileSync(CONFIG_FILE, 'utf8')); } catch { /* absent or corrupt -> defaults */ }
  const cfg = { ...DEFAULTS, ...file };
  cfg.artifactShare = artifactShareSettings(file);
  cfg.connectorParity = connectorParitySettings(file);
  cfg.pluginMirror = pluginMirrorSettings(file);
  cfg.crossOrg = crossOrgSettings(file);
  cfg.cliIdentity = cliIdentitySettings(file);
  cfg.rcIdentity = rcIdentitySettings(file);
  cfg.home = homeSettings(file);
  cfg.comments = commentsSettings(file);
  cfg.fixerHold = fixerHoldSettings(file);
  cfg.rcTrim = rcTrimSettings(file);
  cfg.remoteCheckMinutes = remoteCheckMinutes(file.remoteCheckMinutes);
  cfg.rcRestore = rcSettings(file);   // nested: a partial block keeps the other defaults, a bad value falls back
  const fromEnv = String(process.env.CLAUDE_PLUGIN_OPTION_ACCOUNTLINK ?? '').trim().toLowerCase();
  const fromFile = String(cfg.accountLink ?? '').trim().toLowerCase();
  // an unknown value never enables linking: it falls back to the default ('ask')
  cfg.accountLink = ACCOUNT_LINK_MODES.includes(fromEnv) ? fromEnv
    : ACCOUNT_LINK_MODES.includes(fromFile) ? fromFile : DEFAULTS.accountLink;
  // env wins, but only when actually set to something
  if (process.env.CLAUDE_SESSION_SYNC_REMOTE) {
    cfg.remote = process.env.CLAUDE_SESSION_SYNC_REMOTE;
    cfg.remoteFrom = 'env';
  } else {
    cfg.remoteFrom = file.remote ? 'config' : 'default';
  }
  return cfg;
}

export function saveConfig(patch) {
  let current = {};
  try { current = JSON.parse(readFileSync(CONFIG_FILE, 'utf8')); } catch {}
  const next = { ...current, ...patch };
  if (patch.rcRestore && typeof patch.rcRestore === 'object') next.rcRestore = { ...(current.rcRestore && typeof current.rcRestore === 'object' ? current.rcRestore : {}), ...patch.rcRestore };
  if (patch.artifactShare && typeof patch.artifactShare === 'object') {
    const cur = current.artifactShare && typeof current.artifactShare === 'object' ? current.artifactShare : {};
    next.artifactShare = { ...cur, ...patch.artifactShare };
    if (patch.artifactShare.emails) next.artifactShare.emails = { ...(cur.emails && typeof cur.emails === 'object' ? cur.emails : {}), ...patch.artifactShare.emails };
  }
  if (patch.connectorParity && typeof patch.connectorParity === 'object') next.connectorParity = { ...(current.connectorParity && typeof current.connectorParity === 'object' ? current.connectorParity : {}), ...patch.connectorParity };
  if (patch.pluginMirror && typeof patch.pluginMirror === 'object') next.pluginMirror = { ...(current.pluginMirror && typeof current.pluginMirror === 'object' ? current.pluginMirror : {}), ...patch.pluginMirror };
  if (patch.home && typeof patch.home === 'object') next.home = { ...(current.home && typeof current.home === 'object' ? current.home : {}), ...patch.home };
  if (patch.comments && typeof patch.comments === 'object') next.comments = { ...(current.comments && typeof current.comments === 'object' ? current.comments : {}), ...patch.comments };
  if (patch.fixerHold && typeof patch.fixerHold === 'object') next.fixerHold = { ...(current.fixerHold && typeof current.fixerHold === 'object' ? current.fixerHold : {}), ...patch.fixerHold };
  if (patch.rcTrim && typeof patch.rcTrim === 'object') next.rcTrim = { ...(current.rcTrim && typeof current.rcTrim === 'object' ? current.rcTrim : {}), ...patch.rcTrim };
  if (patch.crossOrg && typeof patch.crossOrg === 'object') next.crossOrg = { ...(current.crossOrg && typeof current.crossOrg === 'object' ? current.crossOrg : {}), ...patch.crossOrg };
  if (patch.rcIdentity && typeof patch.rcIdentity === 'object') next.rcIdentity = { ...(current.rcIdentity && typeof current.rcIdentity === 'object' ? current.rcIdentity : {}), ...patch.rcIdentity };
  if (patch.cliIdentity && typeof patch.cliIdentity === 'object') next.cliIdentity = { ...(current.cliIdentity && typeof current.cliIdentity === 'object' ? current.cliIdentity : {}), ...patch.cliIdentity };
  // Never persist derived fields
  delete next.remoteFrom;
  mkdirSync(dirname(CONFIG_FILE), { recursive: true });
  writeFileSync(CONFIG_FILE, JSON.stringify(next, null, 2) + '\n');
  return next;
}

/**
 * Validate a remote string before we save it — a typo here means backups
 * silently going nowhere, which is the failure mode this whole plugin is
 * paranoid about. This checks SHAPE only; whether the remote exists is
 * answered by rclone in preflight.
 */
export function validateRemote(remote) {
  if (typeof remote !== 'string' || !remote.trim()) {
    return { ok: false, error: 'Remote must be a non-empty string, e.g. "gdrive:Claude/live".' };
  }
  const s = remote.trim();
  const idx = s.indexOf(':');
  if (idx < 1) {
    return { ok: false, error: `"${s}" is missing the remote name. Use "<remote>:<path>", e.g. "gdrive:Claude/live" or "s3:my-bucket/claude".` };
  }
  const name = s.slice(0, idx);
  if (!/^[A-Za-z0-9_.-]+$/.test(name)) {
    return { ok: false, error: `"${name}" is not a valid rclone remote name (letters, digits, _ . - only).` };
  }
  if (s.includes('\\')) {
    return { ok: false, error: 'Use forward slashes in the remote path.' };
  }
  const path = s.slice(idx + 1);
  if (!path) {
    return {
      ok: true, value: s, name, path: '',
      warning: `"${s}" writes to the ROOT of that remote. Consider a subfolder like "${name}:Claude/live" so the backup does not mix with your other files.`,
    };
  }
  return { ok: true, value: s, name, path };
}

/** Human-readable summary for the status/setup skills. */
export function describeConfig(cfg = loadConfig()) {
  const v = validateRemote(cfg.remote);
  return {
    remote: cfg.remote,
    remoteName: v.ok ? v.name : null,
    remotePath: v.ok ? v.path : null,
    source: cfg.remoteFrom,          // env | config | default
    enabled: cfg.enabled !== false,
    notifications: cfg.notifications !== false,
    notifyMode: cfg.notifyMode || DEFAULTS.notifyMode,
    alertSender: cfg.alertSender || DEFAULTS.alertSender,
    alertApp: cfg.alertApp || DEFAULTS.alertApp,
    backupAlertHours: cfg.backupAlertHours ?? DEFAULTS.backupAlertHours,
    debounceMinutes: Number.isFinite(cfg.debounceMinutes) ? cfg.debounceMinutes : DEFAULTS.debounceMinutes,
    remoteCheckMinutes: remoteCheckMinutes(cfg.remoteCheckMinutes),
    accountLink: cfg.accountLink || DEFAULTS.accountLink,
    progressIcon: cfg.progressIcon !== false,
    rcRestore: rcSettings(cfg),
    artifactShare: artifactShareSettings(cfg),
    connectorParity: connectorParitySettings(cfg),
    pluginMirror: pluginMirrorSettings(cfg),
    crossOrg: crossOrgSettings(cfg),
    cliIdentity: cliIdentitySettings(cfg),
    rcIdentity: rcIdentitySettings(cfg),
    home: homeSettings(cfg),
    comments: commentsSettings(cfg),
    fixerHold: fixerHoldSettings(cfg),
    rcTrim: rcTrimSettings(cfg),
    extraExcludes: cfg.extraExcludes || [],
    configFile: CONFIG_FILE,
    configExists: existsSync(CONFIG_FILE),
    valid: v.ok,
    problem: v.ok ? (v.warning || null) : v.error,
  };
}
