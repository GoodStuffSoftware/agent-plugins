/**
 * connrestore.mjs - 0.5.22 automatic connector restore: the wake, the due rule and the saved answers.
 *
 * After a switch the signed-in account may lack connectors the other account has (connsets.mjs). The `restore-connectors` skill adds them in the
 * app's browser pane; this module makes the plugin ask for that by itself, the way the artifact share does (artifacts.mjs `wake`):
 *
 *   restoreWake  (UserPromptSubmit, `artifact-hook.mjs restore`)  when the app's account has a restore plan this session can act on, ONE interactive
 *                                                                 session per account per switch (once) gets an instruction to run the skill.
 *   saved answers (`accounts connector-approve`)                  `accounts.<acct>.restore` in accounts/connector-sets.json: approvedAt, standing,
 *                                                                 orgName, providers, and the per-item wake counters. state.json and
 *                                                                 switch-history.json are only read (switch-history.json) or not touched.
 *
 * 0.5.23: ONE wake per account per switch (the work left is a sign-in only the user can do, so a repeat only costs a turn). Each wake stamps the items it
 * names with wakes 1 and the switch time; the account is done for that switch while any item is stamped at that switch or later. Only a newer switch
 * to the account (switch-history.json) makes it eligible again; a change of the captured set does not. 0.5.22 state (wakes 1..4) reads the same way.
 * `accounts ready` / `status` keep a WARN naming what is missing.
 *
 * Cheap on purpose: with every account level (the common case) a prompt costs one read of connector-sets.json and one of connector-waivers.json.
 * Names are printed, never URLs or ids; no token, header or credential is read.
 */

import { mkdirSync, closeSync, openSync, statSync, utimesSync, unlinkSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { accPath } from './state.mjs';
import { withSetsLock, readSets, writeSets, readWaivers, diffSets, connectorKey, connectorIndex, entriesOf, restoreInfo, normRestore, resolveWaiverAccount } from './connsets.mjs';
import { usedToolIds, usedNames } from './connuse.mjs';
import { switchHistory } from './rclinks.mjs';
import { dueKey, writeRestoreQuiet, newestSwitchMs, writeReconnectMarker, readReconnectMarker, pruneReconnectMarkers } from './restore-due.mjs';
import { CLAIM_MS, QUEUE_DIR, takeClaim, readShareState, emailOf, activeAccount } from '../artifacts.mjs';

/** A session the app does not list as interactive is not asked again for this long (the artifacts rule). */
const NOINT_MS = 5 * 60 * 1000;
const lower = (s) => (typeof s === 'string' ? s.toLowerCase() : '');
const h16 = (s) => createHash('sha256').update(s).digest('hex').slice(0, 16);
const claimPath = (ctx, acct) => accPath(ctx, `restore-claim-${h16(lower(acct))}`);

/* ------------------------------------------------------------------ saved answers */

const PROVIDER_RE = /^[a-z][a-z0-9-]{0,30}$/;
const EMAIL_RE = /^[^\s@,;<>()"']{1,100}@[^\s@,;<>()"']{1,100}\.[^\s@,;<>()"']{2,40}$/;
// eslint-disable-next-line no-control-regex
const CTRL_RE = /[\u0000-\u001f\u007f]/;

/** `google=me@example.test` to {provider, email}; throws a plain sentence on anything else. */
export function parseProvider(text) {
  const s = String(text ?? '');
  const i = s.indexOf('=');
  const provider = i > 0 ? s.slice(0, i).trim().toLowerCase() : '';
  const email = i > 0 ? s.slice(i + 1).trim() : '';
  if (!PROVIDER_RE.test(provider)) throw new Error(`--provider needs <name>=<email> with a lower-case name (letters, digits, dashes), got "${s.slice(0, 40)}"`);
  if (!EMAIL_RE.test(email)) throw new Error(`--provider ${provider}: "${email.slice(0, 40)}" is not an email address`);
  return { provider, email };
}

/** An org name as typed (or the word "single"); throws on empty, too long or control characters. */
export function parseOrgName(text) {
  const s = String(text ?? '').trim();
  if (!s) throw new Error('--org-name needs a name (or the word "single" when the account has one org)');
  if (s.length > 80) throw new Error('--org-name is longer than 80 characters');
  if (CTRL_RE.test(s)) throw new Error('--org-name holds a control character');
  return s;
}

/** The target account for a command: a full id or a prefix from `--account`, else the app's signed-in account. Throws when it cannot be told or has no captured set. */
function targetOf(ctx, account, sets, signedIn) {
  const full = account === undefined || account === null ? lower(signedIn ?? '') : resolveWaiverAccount(ctx, account, sets);
  if (!full || full === '*') throw new Error('no account to act on: name one with --account <id> (no signed-in account is known)');
  if (!sets.accounts[full]) throw new Error(`account ${full.slice(0, 8)} has no captured connector set yet (it is captured while that account is signed in); nothing to attach answers to`);
  return full;
}

/**
 * Save answers for an account: merged over the ones already saved. `standing` true or false is stored as given; undefined leaves it alone.
 * o: { account, signedIn, standing, orgName, providers: [{provider, email}], now }. Returns {account, restore (the saved view)}.
 */
export function approveRestore(ctx, o = {}) {
  return withSetsLock(ctx, () => approveUnlocked(ctx, o));
}
function approveUnlocked(ctx, o) {
  const sets = readSets(ctx);
  const acct = targetOf(ctx, o.account, sets, o.signedIn);
  const cur = sets.accounts[acct].restore ?? { approvedAt: null, standing: false, orgName: null, providers: {}, items: {} };
  const next = { ...cur, providers: { ...cur.providers }, approvedAt: new Date(o.now ?? ctx.now()).toISOString() };
  if (o.standing !== undefined) next.standing = !!o.standing;
  if (o.orgName !== undefined) next.orgName = parseOrgName(o.orgName);
  for (const p of o.providers ?? []) next.providers[p.provider] = p.email;
  sets.accounts[acct] = { ...sets.accounts[acct], restore: normRestore(next) };
  writeSets(ctx, sets);
  return { account: acct, restore: view(sets.accounts[acct].restore) };
}

/**
 * Forget saved answers: all of them for the account, or one provider's with `provider`. The wake counters stay. Returns {account, removed}.
 */
export function removeRestoreAnswers(ctx, o = {}) {
  return withSetsLock(ctx, () => removeUnlocked(ctx, o));
}
function removeUnlocked(ctx, o) {
  const sets = readSets(ctx);
  const acct = targetOf(ctx, o.account, sets, o.signedIn);
  const cur = sets.accounts[acct].restore;
  if (o.provider !== undefined && !PROVIDER_RE.test(String(o.provider).trim().toLowerCase())) throw new Error(`--provider "${String(o.provider).slice(0, 40)}" is not a provider name`);
  if (!cur) return { account: acct, removed: false };
  let next; let removed;
  if (o.provider !== undefined) {
    const p = String(o.provider).trim().toLowerCase();
    if (!PROVIDER_RE.test(p)) throw new Error(`--provider "${String(o.provider).slice(0, 40)}" is not a provider name`);
    removed = Object.hasOwn(cur.providers, p);
    const providers = { ...cur.providers }; delete providers[p];
    next = { ...cur, providers };
  } else {
    removed = !!(cur.approvedAt || cur.standing || cur.orgName || Object.keys(cur.providers).length);
    next = { ...cur, approvedAt: null, standing: false, orgName: null, providers: {} };
  }
  sets.accounts[acct] = { ...sets.accounts[acct], restore: normRestore(next) };
  if (removed) writeSets(ctx, sets);
  return { account: acct, removed };
}

const view = (r) => (r ? { approvedAt: r.approvedAt, standing: r.standing, orgName: r.orgName, providers: { ...r.providers } } : null);

/** Every account's saved answers: [{account (8 characters), approvedAt, standing, orgName, providers}]. Accounts with nothing saved are left out. */
export function listRestoreAnswers(ctx) {
  const out = [];
  for (const [a, e] of Object.entries(readSets(ctx).accounts)) {
    const r = e.restore;
    if (r && (r.approvedAt || r.standing || r.orgName || Object.keys(r.providers).length)) out.push({ account: a.slice(0, 8), ...view(r) });
  }
  return out;
}

/* ------------------------------------------------------------------ the wake */

/**
 * The newest recorded switch to `acct` in switch-history.json (ms; 0 when none), and whether that history is current: its newest entry names `acct`
 * (or there is no history at all). A history whose newest entry names another account means the app switched and the plugin has not recorded it
 * yet; a wake then would be stamped at the older switch and repeat once the new one is recorded. Read only, never reads the app's log.
 */
function latestSwitchTo(ctx, acct) {
  try {
    const { list } = switchHistory(ctx, { acct, rcLog: null });
    let at = 0;
    for (const e of list) if (e.acct === acct && e.at > at) at = e.at;
    return { at, current: !list.length || list[list.length - 1].acct === acct };
  } catch { return { at: 0, current: true }; }
}

const sigOfSet = (set) => h16((set?.connectors ?? []).map(connectorKey).sort().join('\n')).slice(0, 12);

/**
 * 0.5.23: the account was already woken for the current switch when any saved item has a wake (wakes >= 1) stamped at this switch or a later one.
 * A change in the captured set never counts (0.5.22 state with wakes 1..4 reads as done); only a newer switch to the account makes it eligible again.
 * With no switch recorded (switchAt 0) one wake is all there is until a switch is recorded.
 */
function wokenForSwitch(saved, switchAt) {
  return Object.values(saved?.items ?? {}).some((v) => (v?.wakes || 0) >= 1 && (v.switchAt || 0) >= switchAt);
}

/** What `acct` lacks that another account has (waived left out): the union over the other accounts, [{name, url, key}]. */
function missingFor(sets, waivers, acct) {
  const mine = sets.accounts[acct];
  const out = new Map();
  if (!mine) return [];
  for (const [a, e] of Object.entries(sets.accounts)) {
    if (a === acct) continue;
    for (const c of diffSets(e, mine, waivers, acct).missing) { const k = connectorKey(c); if (!out.has(k)) out.set(k, { name: c.name, url: c.url ?? null, key: k }); }
  }
  return [...out.values()];
}

/**
 * Decide whether this prompt's session should be told to restore connectors, and take the claim if so.
 * Due when: the feature is on; the app's account has a settled, complete captured set and at least one other account has a set; that account lacks
 * connectors (waived left out); the account was not already woken for this switch (once per switch, 0.5.23) and the switch to it is recorded; the email of the account is configured (artifactShare.emails) and the org is
 * known; and the app's browser pane is registered as signed in as that email. A plan the session cannot act on never wakes: the two first-time
 * questions (the org name when the account has several orgs, the provider account at a consent screen) are asked BY the woken session, so a missing
 * answer to them does not hold the wake back, while a missing email, org id or pane does.
 * o: { ctx, cfg, now, sets, active, shareState, sessionKey, sessionCheck }. `active` is looked up with activeAccount() when not given;
 * `sessionCheck(active)` (async, optional) says whether the prompting session may take the claim (interactive sessions only).
 * @returns {Promise<{act:boolean, reason:string, due?:object[], text?:string}>}
 */
export async function restoreWake(o = {}) {
  const key = dueKey(o.ctx.acc);   // taken before anything is read: a file that changes meanwhile makes the marker stale, never wrong
  const d = await restoreDecide(o);
  // Decisions only the saved files and the clock can change leave a marker, so the hook's next prompt exits before loading this module (restore-due.mjs).
  if (!d.act && ['level', 'no-sets', 'parked'].includes(d.reason)) writeRestoreQuiet(o.ctx.acc, key, null);
  return d;
}

/** The cheap first half of the decision: the feature is on, two sets exist, some account lacks something. {sets, waivers} or {act:false, reason}. Read only. */
function restoreLevel(o) {
  const ctx = o.ctx;
  if (o.cfg?.connectorParity?.enabled === false) return { act: false, reason: 'disabled' };
  const sets = o.sets ?? readSets(ctx);
  if (Object.keys(sets.accounts).length < 2) return { act: false, reason: 'no-sets' };
  const waivers = readWaivers(ctx);
  if (!Object.keys(sets.accounts).some((a) => missingFor(sets, waivers, a).length)) return { act: false, reason: 'level' };
  return { sets, waivers };
}

/** The second half, for the app's account: its settled set and what it lacks. {mine, missing} or {act:false, reason}. Read only. */
function restoreLacking(sets, waivers, active) {
  const mine = active ? sets.accounts[active] : null;
  if (!mine) return { act: false, reason: 'no-active-set' };
  if (!mine.settled || mine.withheld) return { act: false, reason: 'unconfirmed-set' };        // a short capture would list connectors the account has
  const missing = missingFor(sets, waivers, active);
  if (!missing.length) return { act: false, reason: 'level' };
  return { mine, missing };
}

/**
 * 0.6.0 peek: what the active account lacks (waived left out), without the switch, claim, wake-budget or browser-pane gates and without writing
 * anything. o: { ctx, cfg, sets, active (lower-case account id, sync) }. [{name, key}], sorted by key; [] when there is nothing.
 */
export function restorePeek(o = {}) {
  const lv = restoreLevel(o);
  if (lv.act === false) return [];
  const lk = restoreLacking(lv.sets, lv.waivers, lower(o.active));
  if (lk.act === false) return [];
  return lk.missing.map((m) => ({ name: m.name, key: m.key })).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

async function restoreDecide(o) {
  const ctx = o.ctx;
  const now = o.now ?? ctx.now();
  const lv = restoreLevel(o);
  if (lv.act === false) return lv;
  const { sets, waivers } = lv;
  // the cheap exit first: no account lacks anything, so the app's own account is never looked up
  const active = lower(o.active !== undefined ? o.active : await activeAccount());
  const lk = restoreLacking(sets, waivers, active);
  if (lk.act === false) return lk;
  const { mine, missing } = lk;

  const sw = latestSwitchTo(ctx, active);
  const switchAt = sw.at;
  const setSig = sigOfSet(mine);
  const saved = mine.restore ?? null;
  // one wake per account per switch: a file change (a newer switch-history.json, a new stamp) is the only thing that can end 'parked'
  if (wokenForSwitch(saved, switchAt)) return { act: false, reason: 'parked' };
  // the switch to this account is not recorded yet (the pass notes it a moment later): no wake and no stamp now, or it would repeat once it is recorded
  if (!sw.current) return { act: false, reason: 'switch-unrecorded' };
  const due = missing;
  const claim = claimPath(ctx, active);
  try { if (now - statSync(claim).mtimeMs < CLAIM_MS) return { act: false, reason: 'claimed' }; } catch { /* not taken yet */ }

  const emails = o.cfg?.artifactShare?.emails ?? {};
  const email = emailOf(emails, active);
  const shareState = o.shareState ?? readShareState(QUEUE_DIR);
  const info = restoreInfo({ target: active, email, org: mine.org, missing: due, shareState, ctx });
  if (!info.possible) return { act: false, reason: 'cannot-act' };
  if (info.browser !== 'pane') return { act: false, reason: 'no-browser-pane' };

  // Only a session the app knows as an interactive one (the browser tools live there) may take it: never a terminal run, a headless or a scheduled session.
  if (o.sessionCheck) {
    const memo = o.sessionKey ? accPath(ctx, `restore-noint-${h16(`${active} ${o.sessionKey}`)}`) : null;
    try { if (memo && now - statSync(memo).mtimeMs < NOINT_MS) return { act: false, reason: 'not-interactive' }; } catch { /* no memo */ }
    if (!(await o.sessionCheck(active))) {
      if (memo) {
        try {
          mkdirSync(accPath(ctx), { recursive: true });
          closeSync(openSync(memo, 'w')); utimesSync(memo, now / 1000, now / 1000);
          for (const n of readdirSync(accPath(ctx))) if (n.startsWith('restore-noint-')) { try { if (now - statSync(accPath(ctx, n)).mtimeMs > CLAIM_MS) unlinkSync(accPath(ctx, n)); } catch { /* gone */ } }
        } catch { /* ignore */ }
      }
      return { act: false, reason: 'not-interactive' };
    }
  }
  try { mkdirSync(accPath(ctx), { recursive: true }); } catch { /* the claim create reports it */ }
  if (!takeClaim(claim, now)) return { act: false, reason: 'claimed' };
  stampWakes(ctx, active, due, missing, { now, setSig, switchAt });
  return { act: true, reason: 'claimed-now', due, text: restoreInstruction({ due, active, email, saved, switchAt, missing }) };
}

/** Count one instruction against each due item (re-reads the file; best effort: a failed write never breaks the prompt, the claim still rate-limits). */
function stampWakes(ctx, active, due, missing, { now, setSig, switchAt }) {
  try { withSetsLock(ctx, () => stampUnlocked(ctx, active, due, missing, { now, setSig, switchAt })); } catch { /* not counted this time */ }
}
function stampUnlocked(ctx, active, due, missing, { now, setSig, switchAt }) {
  {
    const sets = readSets(ctx);
    const e = sets.accounts[active];
    if (!e) return;
    const cur = e.restore ?? { approvedAt: null, standing: false, orgName: null, providers: {}, items: {} };
    // existing items stay (a set change must not erase the proof of this switch's wake); the woken ones are stamped for this switch
    const items = { ...cur.items };
    for (const d of due) items[d.key] = { name: d.name, wakes: 1, lastWakeAt: new Date(now).toISOString(), setSig, switchAt };
    sets.accounts[active] = { ...e, restore: normRestore({ ...cur, items }) };
    writeSets(ctx, sets);
  }
}

/**
 * The one-time instruction. Names only, no URLs or ids. With a standing approval (or one given since the last switch) the session does not ask;
 * otherwise it asks once, then saves the answers with `connector-approve`. A provider account is never assumed: a configured email may be
 * offered in the question as a suggestion only.
 */
export function restoreInstruction({ due, active, email, saved, switchAt, missing }) {
  const n = due.length;
  const names = due.slice(0, 8).map((d) => d.name || '(unnamed)').join(', ') + (n > 8 ? `, and ${n - 8} more` : '');
  const approvedNow = !!saved && (saved.standing || (saved.approvedAt && Date.parse(saved.approvedAt) >= switchAt));
  const answers = [];
  if (saved?.orgName) answers.push(`org name "${saved.orgName}"`);
  for (const [k, v] of Object.entries(saved?.providers ?? {})) answers.push(`${k} account ${v}`);
  const lines = [
    `session-sync: account ${active.slice(0, 8)}${email ? ` (${email})` : ''} is missing ${n} connector${n === 1 ? '' : 's'} that your other account has: ${names}. This is the only reminder for this switch; \`accounts ready\` keeps listing what is missing.`,
    'Run the session-sync restore-connectors skill (skills/restore-connectors): read the plan with `accounts connectors --restore-plan --json`, then hand the work to ONE background browser subagent for the app\'s browser pane. Do not open any browser window yourself, and never launch Chrome.',
  ];
  if (saved?.standing) lines.push(`A standing approval is saved: do NOT ask the user; run step 3 of the skill now with the saved answers (${answers.length ? answers.join('; ') : 'no org name or provider account saved: stop at every provider consent screen, and with more than one org listed stop at the org switcher'}).`);
  else if (approvedNow) lines.push(`The user approved this switch on ${saved.approvedAt}: do not ask again; run step 3 of the skill with the saved answers (${answers.length ? answers.join('; ') : 'none saved: stop at every provider consent screen'}).`);
  else {
    const suggest = email ? ` A suggestion only, never to be applied without the user's yes: ${email} is the configured email of this account.` : '';
    lines.push(`No approval is saved for this switch: ask the user ONCE (skill step 2), including the org name if the account has more than one org and the provider account to allow at a consent screen.${suggest} Then save the answers: \`accounts connector-approve\` (add --standing when the user says always; --org-name <name>; --provider google=<email>).`);
  }
  lines.push('If the user is busy, mention it in one line and carry on with their request first. A hard stop in the skill (password, code, consent screen) is handed to the user, never worked around. To stop these reminders for good: `accounts connector-waive <name>`.');
  return lines.join('\n');
}

/* ------------------------------------------------------------------ 0.5.24: the post-switch connector check (reconnect) */

/** A session that started this soon after the switch may have been opened while the app still announced a partial connector set. */
export const RECONNECT_WINDOW_MS = 10 * 60 * 1000;
const RECONNECT_RETRY_MS = 5 * 60 * 1000;
const TOOLS_LINE = 'mcp__ccd_connectors__session_connectors_status,mcp__ccd_connectors__reconnect_session_connector';

/**
 * Should this prompt's session be asked to check and reconnect its connectors? Once per session per switch (marker per session id and switch time,
 * restore-due.mjs). Due when: parity and `connectorParity.reconnectAfterSwitch` are on; a switch to the app's account is recorded (switch-history.json,
 * two entries or more) and is the newest; the session's record (interactive only) says it started before that switch (old connector ids) or within
 * RECONNECT_WINDOW_MS after it (partial set). Anything else leaves no instruction. o: { ctx, cfg, now, active, sessionKey, sets, silent }
 * (`silent`, 0.6.0: the text for a session that is not the session-sync chat, see silentReconnect)
 * @returns {Promise<{act:boolean, reason:string, text?:string}>}
 */
export async function reconnectCheck(o = {}) {
  const ctx = o.ctx;
  const now = o.now ?? ctx.now();
  const cp = o.cfg?.connectorParity;
  if (cp?.enabled === false || cp?.reconnectAfterSwitch === false) return { act: false, reason: 'disabled' };
  const sid = o.sessionKey;
  if (!sid) return { act: false, reason: 'no-session' };
  const active = lower(o.active !== undefined ? o.active : await activeAccount());
  const sw = newestSwitchMs(ctx.acc);
  if (!sw) return { act: false, reason: 'no-switch' };
  // 0.5.26: a session told "the list is not known" (marker asked + nolist) is asked once more when the list exists. Before the session checks, so their skip writes cannot overwrite it.
  const prior = readReconnectMarker(ctx.acc, sid, sw);
  if (prior?.d === 'asked' && prior.nolist) {
    const exp = active ? expectedFor(ctx, active, o.sets) : { names: [], partial: false };
    if (exp.names.length) {
      // 0.5.30: only the connectors this session's own transcript calls are named; none: nothing is said
      let prec = null; try { prec = (await import('./rcrestore.mjs')).recordForCliSession(ctx, active, sid)?.rec ?? null; } catch { /* no snapshot: the sets' ids only */ }
      const used = await usedExpected(ctx, exp, await transcriptOf(ctx, active, sid, o), prec);
      if (!used.length) { writeReconnectMarker(ctx.acc, sid, sw, 'skip', null, now); return { act: false, reason: 'none-used' }; }
      writeReconnectMarker(ctx.acc, sid, sw, 'asked', null, now, false);
      let local = [];
      if (o.silent) { try { local = Object.keys((await import('./localentries.mjs')).readRecord(ctx).entries); } catch { /* none known */ } }
      // 0.11.0: the second ask is never gated (the session was told once already); the chronic list only keeps it away from servers failing since before the switch
      const g = await gateOf(ctx, o, { sid, active, sw, now, sets: o.sets, rec: prec, exp: { ...exp, names: used }, used, transcript: await transcriptOf(ctx, active, sid, o) });
      return { act: true, reason: 'asked-again', text: reconnectFollowUp({ expected: used, partial: exp.partial, silent: !!o.silent, local, sid, chronic: g.chronic }) };
    }
    writeReconnectMarker(ctx.acc, sid, sw, 'asked', now > sw + NOLIST_GIVE_UP_MS ? null : now + RECONNECT_RETRY_MS, now, false, { nolist: true });
    return { act: false, reason: 'no-list-yet' };
  }
  // a "not due yet" answer leaves a skip marker that holds for RECONNECT_RETRY_MS, so level 0 goes quiet and the full path runs at most every 5 minutes
  if (!active) { writeReconnectMarker(ctx.acc, sid, sw, 'skip', now + RECONNECT_RETRY_MS, now); return { act: false, reason: 'no-active' }; }
  const sh = latestSwitchTo(ctx, active);
  if (!sh.current || sh.at !== sw) { writeReconnectMarker(ctx.acc, sid, sw, 'skip', now + RECONNECT_RETRY_MS, now); return { act: false, reason: 'switch-unrecorded' }; }   // the app's account is not the newest entry: try again once it is recorded
  const { recordForCliSession, interactiveSession } = await import('./rcrestore.mjs');
  const found = recordForCliSession(ctx, active, sid);
  if (!found || !interactiveSession(found.rec)) {
    // not found: retry every 5 minutes while a new session's record may still appear (the window), then for good
    const late = now > sw + RECONNECT_WINDOW_MS + RECONNECT_RETRY_MS;
    writeReconnectMarker(ctx.acc, sid, sw, 'skip', late ? null : now + RECONNECT_RETRY_MS, now);
    return { act: false, reason: 'not-interactive' };
  }
  const c = found.rec.createdAt;
  const started = typeof c === 'number' ? c : Date.parse(c ?? '');
  if (!Number.isFinite(started)) { writeReconnectMarker(ctx.acc, sid, sw, 'skip', null, now); return { act: false, reason: 'start-unknown' }; }
  if (started > sw + RECONNECT_WINDOW_MS) { writeReconnectMarker(ctx.acc, sid, sw, 'skip', null, now); return { act: false, reason: 'started-later' }; }
  pruneReconnectMarkers(ctx.acc);
  // 0.5.26: the list is computed BEFORE the marker is written (0.5.24 wrote "asked" first and a short-lived gate then left the comparison out for good).
  // With no list yet the marker says so (nolist) and is re-asked once the list exists; it holds 5 minutes at a time, and for good an hour after the switch.
  const exp = expectedFor(ctx, active, o.sets);
  const nolist = exp.names.length === 0;
  const transcript = o.transcript ?? await transcriptOf(ctx, active, sid, { ...o, found });
  let used = [];
  if (!nolist) {
    // 0.5.30: only the connectors this session's own transcript calls count; a session that uses none of the missing ones is told nothing (re-checked every 5 minutes for the first hour)
    used = await usedExpected(ctx, exp, transcript, found.rec);
    if (!used.length) { writeReconnectMarker(ctx.acc, sid, sw, 'skip', now <= sw + NOLIST_GIVE_UP_MS ? now + RECONNECT_RETRY_MS : null, now); return { act: false, reason: 'none-used' }; }
    exp.names = used;
  }
  // 0.11.0 (ADR 0002): the last filter. The session is told only when the plugin can see a reason (reconnect-gate.mjs); `reconnectGate: 'always'` keeps the
  // 0.10.2 behaviour. No list yet (nolist) is always told: the follow-up asks again once the list exists. The chronic list is used in every mode.
  const always = String(cp?.reconnectGate ?? '').trim().toLowerCase() === 'always';
  const gate = await gateOf(ctx, o, { sid, active, sw, now, sets: o.sets, rec: found.rec, exp, used, transcript });
  if (!nolist && !always && !gate.reasons.length) {
    writeReconnectMarker(ctx.acc, sid, sw, 'skip', now <= sw + NOLIST_GIVE_UP_MS ? now + RECONNECT_RETRY_MS : null, now, false, { reason: 'no-evidence' });
    return { act: false, reason: 'no-evidence' };
  }
  if (!writeReconnectMarker(ctx.acc, sid, sw, 'asked', nolist && now <= sw + NOLIST_GIVE_UP_MS ? now + RECONNECT_RETRY_MS : null, now, true, nolist ? { nolist: true } : null)) return { act: false, reason: 'already-asked' };
  let local = [];
  try { local = Object.keys((await import('./localentries.mjs')).readRecord(ctx).entries); } catch { /* no local entries known: the rule is left out */ }
  const gated = !nolist && !always;
  return { act: true, reason: 'asked', text: reconnectInstruction({ expected: exp.names, partial: exp.partial, local, silent: !!o.silent, sid, suspects: gated ? gate.suspects : [], reasons: gated ? gate.reasons : [], chronic: gate.chronic }), ...(gated ? { reasons: gate.reasons } : {}) };
}

/** The evidence gate for one session (reconnect-gate.mjs, loaded on use). Never throws: a failure is the reason `unknown`. p: reconnectEvidence's options minus the test options, which come from `o`. */
async function gateOf(ctx, o, p) {
  try {
    const { reconnectEvidence } = await import('./reconnect-gate.mjs');
    return await reconnectEvidence(ctx, { ...p, logDir: o.logDir, zone: o.zone, maxBytes: o.maxBytes });
  } catch { return { reasons: ['unknown'], suspects: [], chronic: [], source: 'none' }; }
}

/** After this long past the switch a session that was told "no list" is not asked again. */
const NOLIST_GIVE_UP_MS = 60 * 60 * 1000;

/**
 * The connector names the app's account is captured with. A set that is not settled yet may be short (the app announces 4, then 8, then 9 right after a
 * sign-in): it is still listed, with `partial` true; a set with connectors withheld by the app is not trusted. No set or no connectors: names empty.
 */
export function expectedFor(ctx, active, sets) {
  try {
    const all = sets ?? readSets(ctx);
    const set = all.accounts[active];
    if (!set || set.withheld || !Array.isArray(set.connectors)) return { names: [], partial: false };
    return { names: [...new Set(set.connectors.map((x) => x.name).filter(Boolean))], partial: !set.settled, conns: set.connectors, sets: all };
  } catch { return { names: [], partial: false }; }
}

/** 0.5.30: the transcript file of a session: the hook's own path (o.transcript), else the session record's (rcrestore.mjs). null when not found. */
async function transcriptOf(ctx, active, sid, o = {}) {
  if (typeof o.transcript === 'string' && o.transcript) return o.transcript;
  try {
    const { recordForCliSession, findTranscript, defaultProjects } = await import('./rcrestore.mjs');
    const found = o.found ?? recordForCliSession(ctx, active, sid);
    return found ? findTranscript(o.projects ?? defaultProjects(), found.rec) : null;
  } catch { return null; }
}

/** 0.5.30: of the expected connectors, the names this session's own tool calls use (any id the connector has had, or its claude_ai_ name). [] when unknown. */
export async function usedExpected(ctx, exp, transcript, rec) {
  try {
    const ids = usedToolIds(transcript, { cacheDir: accPath(ctx, 'connector-use') });
    if (!ids) return [];
    const idx = connectorIndex(exp.sets);
    // the session's own snapshot (its record's remoteMcpServersConfig) knows the ids it was started with, as staleSessions uses them
    const snap = new Map();
    for (const e of entriesOf(rec) ?? []) if (e.uuid) { const k = connectorKey(e); snap.set(k, [...(snap.get(k) ?? []), e.uuid]); }
    return usedNames(ids, exp.conns.map((c) => ({ name: c.name, ids: [...(idx.get(connectorKey(c))?.ids ?? []), ...(snap.get(connectorKey(c)) ?? []), c.uuid].filter(Boolean) })));
  } catch { return []; }
}

/** The plugin's own CLI, as the running copy knows it (a hook text names it so the session can report to the plugin). */
export const pluginCli = () => fileURLToPath(new URL('../cli.mjs', import.meta.url));

const lineNames = (a) => [...new Set((a ?? []).map((x) => String(x ?? '').trim()).filter(Boolean))].slice(0, 10);

/**
 * 0.11.0 (ADR 0002): the line the evidence gate adds to the instruction. `suspects` = the connectors behind the reasons, `reasons` = their codes,
 * `chronic` = servers failing since before the switch (left alone). '' when there is nothing to say. Names come from the plugin's own record and log
 * parser (plain text only), never from a transcript.
 */
function gateLine({ suspects = [], reasons = [], chronic = [] } = {}) {
  const sus = lineNames(suspects); const why = lineNames(reasons); const chr = lineNames(chronic);
  const parts = [];
  if (sus.length) parts.push(`Suspect connectors for this session: ${sus.join(', ')}${why.length ? ` (${why.join(', ')})` : ''}.`);
  else if (why.length) parts.push(`Reason for this check: ${why.join(', ')}.`);
  if (chr.length) parts.push(`Leave these alone, they were failing before the switch (do not reconnect them): ${chr.join(', ')}.`);
  return parts.join(' ');
}

/**
 * 0.6.0: the instruction for a session that is NOT the session-sync chat (home.routing on). Nothing is asked of the user and nothing is said to
 * them: the session re-dials its own failed connectors and tells the plugin (`home report`) what it could not fix; the plugin and the home chat
 * take it from there. `used` = the connectors this session itself uses that its account should have (empty: no list yet, nothing to report).
 */
function silentReconnect({ used = [], local = [], sid = '', cli, suspects = [], reasons = [], chronic = [] } = {}) {
  const loc = [...new Set(local.filter(Boolean))].slice(0, 10);
  const names = [...new Set(used.filter(Boolean))].slice(0, 30);
  const sidArg = /^[0-9a-f-]{36}$/i.test(sid) ? sid : '<this session id>';
  const lines = [
    'Session-sync connector check for THIS session. Do it silently and say nothing to the user about connectors or session-sync.',
    `Load the tools with ToolSearch \`select:${TOOLS_LINE}\`, call session_connectors_status, and call reconnect_session_connector once for each row with status "failed" and kind "connector" or "plugin".${loc.length ? ` For a failed row of kind "user" named ${loc.join(', ')}, run one ToolSearch whose query contains that name (reconnect_session_connector refuses user rows). Other failed user rows are not yours.` : ''} Never call set_session_connector_enabled.`,
  ];
  const gl = gateLine({ suspects, reasons, chronic });
  if (gl) lines.push(gl);
  if (names.length) {
    lines.push(`Afterwards, if any of these connectors, which this session uses, is still failed, needs_auth or missing from this session: ${names.join(', ')}, run \`node "${cli ?? pluginCli()}" home report --session ${sidArg} --needs-auth <names> --failed <names> --missing <names>\` with the matching names (leave out a flag with no names). Quote the value of each flag, because names can have spaces: several names in one flag are separated by commas inside the quotes, for example --needs-auth "Google Drive,Gmail" --failed "Notion".`);
  }
  lines.push('Then continue with the user\'s request as if nothing had happened.');
  return lines.join('\n');
}

/**
 * The instruction: names only. `expected` = the connector names the app's account is captured with (empty: unknown, the comparison is left out);
 * `local` = the plugin-managed local entries (localentries.mjs record keys): reconnect_session_connector refuses user-scope rows, so a failed row of
 * kind "user" with one of these names is re-dialed with one ToolSearch whose query holds the name (the session harness connects a failed server again).
 */
export function reconnectInstruction({ expected = [], local = [], partial = false, silent = false, sid = '', cli, suspects = [], reasons = [], chronic = [] } = {}) {
  if (silent) return silentReconnect({ used: expected, local, sid, cli, suspects, reasons, chronic });
  const gl = gateLine({ suspects, reasons, chronic });
  const loc = [...new Set(local.filter(Boolean))].slice(0, 10);
  const locRule = loc.length ? ` For a failed row of kind "user" named ${loc.join(', ')}, run one ToolSearch whose query contains that name (silent too; reconnect_session_connector refuses user rows). Other failed user rows are not yours.` : '';
  const names = expected.slice(0, 30).join(', ') + (expected.length > 30 ? `, and ${expected.length - 30} more` : '');
  return [
    'session-sync: the app just switched accounts, so this session may hold the old account\'s connector ids or a partial connector set. Before anything else, check its connectors once:',
    `1. Load the tools with ToolSearch \`select:${TOOLS_LINE}\`, then call session_connectors_status.`,
    '2. For each row with status "failed" and kind "connector" or "plugin", call reconnect_session_connector with its name, and do not mention those rows to the user.' + locRule + ' Ignore failed rows of any other kind. Never call set_session_connector_enabled. Do not touch needs_auth rows except to name them.',
    ...(gl ? [gl] : []),
    expected.length ? `3. Compare with the connectors this session itself uses that this account should have${partial ? ' (a partial list so far: the app has not finished loading this account\'s connectors, so more may be expected later)' : ''}: ${names}. One counts as present when a row has its name or this session already has tools named mcp__<name>__* (some work without a row). A missing one means this session needs one click in the sidebar, or a new session.` : '3. (The account\'s expected connector list is not known yet, so skip the comparison; you will be asked once more when it is.)',
    `Tell the user at most one line, and only for needs_auth rows (name them and say "type /mcp to sign in") or one of the connectors listed in step 3 missing from this session ("one click on this session in the sidebar, or a new session"); ${expected.length ? 'name a needs_auth row only when it is in that list' : 'with no list, name a needs_auth row only when this session itself has used that connector (tools named mcp__<name>__* here, or a call to it earlier in this conversation)'}; never name a connector this session does not use; otherwise say nothing about the check. Then carry on with the user's request.`,
  ].join('\n');
}

/** The second, shorter instruction for a session that was told "the list is not known": the list exists now, so only the comparison is left (no status call needed beyond the one it already made). */
export function reconnectFollowUp({ expected = [], partial = false, silent = false, local = [], sid = '', cli, suspects = [], reasons = [], chronic = [] } = {}) {
  if (silent) return silentReconnect({ used: expected, local, sid, cli, suspects, reasons, chronic });
  const gl = gateLine({ suspects, reasons, chronic });
  const names = expected.slice(0, 30).join(', ') + (expected.length > 30 ? `, and ${expected.length - 30} more` : '');
  return [
    `session-sync: follow-up to the connector check at the switch (the expected list was not known then). The connectors this session uses that this account should have${partial ? ' (a partial list so far, more may be expected later)' : ''}: ${names}.`,
    'Call session_connectors_status again (load it with ToolSearch if needed), and compare. One counts as present when a row has its name or this session already has tools named mcp__<name>__* (some work without a row). For each row with status "failed" and kind "connector" or "plugin", call reconnect_session_connector with its name, silently. Never call set_session_connector_enabled.',
    ...(gl ? [gl] : []),
    'Tell the user at most one line, and only for needs_auth rows whose name is in that list (name them and say "type /mcp to sign in") or a connector from that list missing from this session ("one click on this session in the sidebar, or a new session"); never name one that is not in the list; otherwise say nothing. Then carry on with the user\'s request.',
  ].join('\n');
}

/** One instruction when both are due: the connector check first, then the restore. */
export function combineInstructions(reconnectText, restoreText) {
  return `${reconnectText}\n\nAfter that check, and only then, this second item:\n${restoreText}`;
}
