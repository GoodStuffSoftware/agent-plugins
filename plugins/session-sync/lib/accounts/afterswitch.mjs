/**
 * afterswitch.mjs - 0.5.26: the post-switch report. When the waiter records an account switch, every post-switch step that needs no session tool and no
 * browser is looked at once and the result is written to ONE new state file, accounts/post-switch.json:
 *
 *   { v: 1, sw: <switch ms>, to: <8 hex>|null, from: <8 hex>|null, builtAt: <ms>, stage: 'early'|'final', steps: { restore, sets, stale, localEntries,
 *     sweep, rcIdentity, artifacts, connectorCheck, plugins } }
 *
 * `early` is written when the switch is first seen (the app's connector set is usually still short then); `final` once the sign-in has settled
 * (SETTLE_MS plus 30 s after the switch). The file is rewritten in place for a newer switch; state.json and switch-history.json are only read.
 * `accounts after-switch` (cli.mjs) builds the same report live (adds the Remote Control name check and the bus failure count, which spawn processes or
 * scan sessions, so the waiter does not run them) and the after-switch skill finishes the steps only a session can do.
 * Names and counts only: no url, id of a connector, token or header is written. Every step is its own try/catch: one failing step never loses the rest.
 */

import { accPath, readJson, writeJsonAtomic } from './state.mjs';
import { newestSwitchMs, afterSwitchDoneAt, reconnectStartFilter } from './restore-due.mjs';
import { restorePlan, readSets, readStaleMarker, SETTLE_MS } from './connsets.mjs';
import { readRecord as readLocal } from './localentries.mjs';
import { readSweepDone } from './rclinks.mjs';
import { readIdentityDone } from './transcript-identity.mjs';
import { readConnectorMarker, flagsFile, reconcileFlags } from './connectors.mjs';
import { readEntries, QUEUE_DIR, emailOf, readShareState } from '../artifacts.mjs';
import { signedInNow } from './appstate.mjs';
import { loadConfig } from '../config.mjs';
import { holdClearLine } from './fixerhold.mjs';
import { planPlugins } from './pluginmirror.mjs';
import { reconnectInstruction, expectedFor, usedExpected, RECONNECT_WINDOW_MS } from './connrestore.mjs';

export const postSwitchFile = (ctx) => accPath(ctx, 'post-switch.json');
/** The final report waits this long past the sign-in's settle time (the connector set of a new sign-in lands in steps). */
export const FINAL_AFTER_MS = SETTLE_MS + 30 * 1000;
const id8 = (s) => (s ? String(s).slice(0, 8) : null);
const attempt = (fn, fallback) => { try { return fn(); } catch (e) { return { ...fallback, error: String(e?.message ?? e).slice(0, 200) }; } };

export function readPostSwitch(ctx) {
  const j = readJson(postSwitchFile(ctx), null);
  return j && j.v === 1 && Number.isFinite(j.sw) && j.steps && typeof j.steps === 'object' ? j : null;
}

/** 0.5.27: plugins one account has and another lacks, and app copies that lag the CLI install (read only; `accounts plugins mirror` fixes the lag). 0.11.0: a function of its own, so `--apply` can re-read it after the mirror. */
export function pluginsStep(ctx) {
  return attempt(() => {
    const plan = planPlugins(ctx, {});   // no addresses: the report holds names and counts only (the CLI view adds the address)
    return { accounts: plan.accounts.length, behind: plan.accounts.flatMap((a) => a.plugins.filter((p) => p.state === 'behind').map((p) => `${p.plugin} in ${id8(a.acct)}`)), mirror: plan.settings.enabled, gaps: plan.gaps.map((g) => ({ plugin: g.plugin, haveIn: g.haveIn.map(id8), missingIn: id8(g.missingIn), closes: g.closes, text: g.text })) };
  }, { accounts: 0, behind: [], gaps: [] });
}

/**
 * Build the report for the newest switch. o: { now, live, queueDir, busUrls (live only) }. Never throws; null when no switch is recorded.
 * @returns {Promise<null|{v:1, sw:number, to:string|null, from:string|null, builtAt:number, stage:string, steps:object}>}
 */
export async function buildReport(ctx, o = {}) {
  const now = o.now ?? ctx.now();
  const sw = newestSwitchMs(ctx.acc);
  if (!sw) return null;
  let to = null; let from = null;
  try {
    // read only: rclinks.switchHistory may seed and write the file
    const raw = readJson(accPath(ctx, 'switch-history.json'), []);
    const l = (Array.isArray(raw) ? raw : []).map((e) => ({ at: typeof e?.at === 'number' ? e.at : Date.parse(e?.at), acct: String(e?.acct ?? '').toLowerCase() })).filter((e) => Number.isFinite(e.at) && e.acct).sort((a, b) => a.at - b.at);
    to = id8(l[l.length - 1]?.acct); from = id8(l[l.length - 2]?.acct);
  } catch { /* unknown */ }
  const steps = {};
  steps.restore = attempt(() => {
    // the same email and share state as the CLI's restore plan, so `possible`, `browser` and `reason` mean the same here (the address itself is not kept)
    let email = null; let shareState = null;
    try { const a = signedInNow(ctx); email = a ? emailOf(loadConfig().artifactShare?.emails ?? {}, a) : null; } catch { email = null; }
    try { shareState = readShareState(o.queueDir ?? QUEUE_DIR); } catch { shareState = null; }
    const p = restorePlan(ctx, { now, email, shareState });
    return { known: p.known, parity: p.parity, possible: p.possible, browser: p.browser, reason: p.reason, missing: p.items.map((x) => x.name) };
  }, { known: false });
  steps.sets = attempt(() => ({ accounts: Object.entries(readSets(ctx).accounts).map(([a, e]) => ({ acct: id8(a), count: e.connectors.length, names: [...new Set(e.connectors.map((x) => x.name).filter(Boolean))].slice(0, 40), settled: !!e.settled, withheld: !!e.withheld, eventAt: e.eventAt ?? null })) }), { accounts: [] });
  steps.stale = attempt(() => {
    const m = readStaleMarker(ctx);
    if (!m) return { marker: false };
    return { marker: true, computed: !!m.stale, count: m.stale?.count ?? null, known: m.stale?.known ?? null, sessionCount: (m.stale?.sessions ?? []).length };
  }, { marker: false });
  steps.localEntries = attempt(() => {
    const r = readLocal(ctx);
    // held = turned off because the account has a connector at the same url: not a fault, so never listed as needing sign-in
    const held = [...new Set([...Object.entries(r.entries).filter(([, e]) => e.held).map(([k]) => k), ...(r.last?.entries ?? []).filter((x) => x.state === 'held').map((x) => x.name)])];
    return { entries: Object.keys(r.entries), held, checkedAt: r.last?.at || null, error: r.last?.error ?? null, notOk: (r.last?.entries ?? []).filter((x) => !held.includes(x.name) && /fail|error|unreach|auth/i.test(`${x.state} ${x.auth ?? ''}`)).map((x) => x.name) };
  }, { entries: [] });
  steps.sweep = attempt(() => { const d = readSweepDone(ctx); return { recorded: !!d, forSwitch: !!d && Math.abs(d.at - sw) < 5 * 60 * 1000, firstDoneAt: d?.firstDoneAt ?? null, secondDoneAt: d?.secondDoneAt ?? null }; }, { recorded: false });
  steps.rcIdentity = attempt(() => { const d = readIdentityDone(ctx); const ran = !!d && Math.abs(d.at - sw) < 5 * 60 * 1000 && d.doneAt !== null; return { recorded: ran, rewritten: ran ? d.changedFiles : 0, running: ran ? d.running.length : 0 }; }, { recorded: false, rewritten: 0, running: 0 });
  steps.artifacts = attempt(() => {
    const e = readEntries(o.queueDir ?? QUEUE_DIR);
    return { pending: e.filter((x) => x.status === 'pending').length, open: e.filter((x) => ['pending', 'invited', 'accepted'].includes(x.status)).length };
  }, { pending: 0, open: 0 });
  steps.connectorCheck = attempt(() => {
    const m = readConnectorMarker(ctx);
    const f = reconcileFlags(ctx) ?? readJson(flagsFile(ctx), null);   // 0.9.1: re-judged against the settled set and waivers, nothing written
    const open = f && Date.parse(f.switchAt) === Date.parse(m?.switchAt ?? '') ? Object.entries(f.tasks ?? {}) : [];
    const name = ([id, t]) => t.displayName || id;
    const flagged = open.filter(([, t]) => !t.unconfirmed).map(name);
    const unconfirmed = open.filter(([, t]) => t.unconfirmed).map(name);
    return { marker: !!m, forSwitch: !!m && Math.abs(Date.parse(m.switchAt) - sw) < 5 * 60 * 1000, checkedTasks: Object.keys(m?.checked ?? {}).length, flagged, unconfirmed };
  }, { marker: false });
  steps.plugins = pluginsStep(ctx);
  if (o.live) {
    steps.rcNames = await (async () => {
      try { const { rcNameStatus } = await import('./rcrepair.mjs'); const r = await rcNameStatus(ctx, { now }); return { checked: r.checked, randomNamed: r.randomNamedCount, queued: r.queuedCount, staleLeft: r.staleLeft, spawnPending: r.spawnPending, attention: r.sweepAttention ?? r.attention, attentionWhy: r.sweepWhy ?? r.attentionWhy, suppressed: r.suppressedCount ?? 0, titleSuspect: r.titleSuspectCount ?? 0 }; } catch (e) { return { checked: false, error: String(e?.message ?? e).slice(0, 200) }; }
    })();
    steps.bus = await (async () => {
      try { const { busFailures } = await import('./busfail.mjs'); const r = busFailures(ctx, { since: sw, busUrls: o.busUrls ?? [], now }); return { sessions: r.sessions.length, reason: r.reason }; } catch (e) { return { sessions: null, error: String(e?.message ?? e).slice(0, 200) }; }
    })();
  }
  const settledAt = sw + FINAL_AFTER_MS;
  return { v: 1, sw, to, from, builtAt: now, stage: now >= settledAt ? 'final' : 'early', steps };
}

/**
 * The waiter's call (every loop while the app runs; cheap when nothing is owed): write the early report when the switch has none, and the final one
 * once FINAL_AFTER_MS has passed. Returns the stage written, or null. Never throws.
 */
export async function afterSwitchStep(ctx, o = {}) {
  try {
    const now = o.now ?? ctx.now();
    const sw = newestSwitchMs(ctx.acc);
    if (!sw) return null;
    const cur = readPostSwitch(ctx);
    if (cur && cur.sw === sw && (cur.stage === 'final' || now < sw + FINAL_AFTER_MS)) return null;
    const rep = await buildReport(ctx, { now, queueDir: o.queueDir });
    if (!rep) return null;
    writeJsonAtomic(postSwitchFile(ctx), rep);
    return rep.stage;
  } catch { return null; }
}

/** One line per step for the CLI and the skill. */
export function formatReport(rep) {
  if (!rep) return ['after-switch: no account switch is recorded (switch-history.json has fewer than two entries); nothing to check'];
  const s = rep.steps;
  const out = [`switch at ${new Date(rep.sw).toISOString()}: ${rep.from ?? '?'} -> ${rep.to ?? '?'} (report ${rep.stage}, built ${new Date(rep.builtAt).toISOString()})`];
  if (s.restore) out.push(`restore plan: ${!s.restore.known ? `unknown (${s.restore.reason ?? s.restore.error ?? 'no data'})` : s.restore.parity ? 'level with the other account(s)' : `${s.restore.missing.length} connector(s) to add: ${s.restore.missing.join(', ')} (${s.restore.browser ?? 'no browser'}${s.restore.possible ? '' : ', not possible yet'})`}`);
  if (s.sets) out.push(`connector sets: ${s.sets.accounts.map((a) => `${a.acct} has ${a.count}${a.settled ? '' : ' (not settled)'}`).join('; ') || 'none captured'}`);
  if (s.stale) out.push(`stale sessions: ${!s.stale.marker ? 'no marker' : !s.stale.computed ? 'not computed yet (the set has not settled)' : `${s.stale.count} out of date`}`);
  if (s.localEntries) out.push(`local connector entries: ${s.localEntries.entries.length ? `${s.localEntries.entries.join(', ')}${s.localEntries.held.length ? `; held (account connector in use): ${s.localEntries.held.join(', ')}` : ''}${s.localEntries.notOk.length ? `; needs sign-in or not ok: ${s.localEntries.notOk.join(', ')}` : ''}` : 'none managed'}`);
  if (s.sweep) out.push(`switch sweep (Remote Control links): ${s.sweep.forSwitch ? (s.sweep.firstDoneAt ? 'first pass done' : 'started, not finished') : 'not recorded for this switch'}`);
  if (s.rcIdentity) out.push(`conversation identity (history on the claude.ai link): ${s.rcIdentity.recorded ? `${s.rcIdentity.rewritten} conversation(s) rewritten, ${s.rcIdentity.running} running CLI(s) left` : 'not recorded for this switch'}`);
  if (s.artifacts) out.push(`artifact queue: ${s.artifacts.pending} pending, ${s.artifacts.open} open`);
  if (s.connectorCheck) out.push(`scheduled-task connector check: ${s.connectorCheck.forSwitch ? `${s.connectorCheck.checkedTasks} task(s) checked${s.connectorCheck.flagged.length ? `; flagged: ${s.connectorCheck.flagged.join(', ')}` : ''}${s.connectorCheck.unconfirmed?.length ? `; unconfirmed (the account's connector list had not settled; re-judged at each home check): ${s.connectorCheck.unconfirmed.join(', ')}` : ''}` : 'not recorded for this switch'}`);
  if (s.plugins) out.push(`plugins across accounts: ${s.plugins.gaps.length || s.plugins.behind.length ? [...s.plugins.gaps.map((g) => `${g.plugin} is in ${g.haveIn.join(', ')} but not in ${g.missingIn} (${g.text})`), ...(s.plugins.behind.length ? [`app copies behind the CLI install: ${s.plugins.behind.join(', ')}${s.plugins.mirror ? ' (the waiter mirrors them; or run accounts plugins mirror)' : ' (mirror is off)'}`] : [])].join('; ') : 'every account has the same plugins, copies current'}`);
  if (s.rcNames) out.push(`Remote Control names: ${s.rcNames.checked ? `${s.rcNames.randomNamed} random-named, ${s.rcNames.queued} queued, ${s.rcNames.staleLeft} stale links left${s.rcNames.attention ? `; ATTENTION: ${s.rcNames.attentionWhy}` : ''}${s.rcNames.suppressed > 0 ? `; ${s.rcNames.suppressed} session(s) connected as "Chat on <host>" (see accounts status)` : ''}${s.rcNames.titleSuspect > 0 ? `; ${s.rcNames.titleSuspect} session(s) with a Remote Control title not from the session (link minted without history; see accounts status)` : ''}` : `not checked (${s.rcNames.error ?? 'unknown'})`}`);
  if (s.bus) out.push(`bus failures since the switch: ${s.bus.sessions ?? 'unknown'}`);
  return out;
}

/* ------------------------------------------------------------------ 0.11.0: `accounts after-switch --apply`, the digest and the next list */

/** Names and counts only in the digest: a url or an id never goes in, even when a name carries one. */
const scrub = (s) => String(s ?? '').replace(/https?:\/\/\S+/gi, '').replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '').replace(/\s+/g, ' ').trim();
const nameList = (a, max = 5) => { const l = [...new Set((a ?? []).map(scrub).filter(Boolean))]; return l.slice(0, max).join(', ') + (l.length > max ? `, and ${l.length - max} more` : ''); };
const hhmm = (ms) => { const d = new Date(ms); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
const rcNotClean = (r) => !!r && (!r.checked || r.randomNamed > 0 || r.queued > 0 || !!r.attention);

/**
 * The digest: at most 6 lines, the one source of the CLI text, the JSON `digest` and the home item's summary. Names and counts only.
 * rep: a report (buildReport / readPostSwitch). o: { used: sessionUsedConnectors result, evidence: {reasons, suspects, chronic}|null, apply: the apply result|null }.
 * @returns {string[]}
 */
export function digestLines(rep, o = {}) {
  if (!rep) return ['No account switch is recorded; nothing to check.'];
  const s = rep.steps ?? {};
  const out = [`Switch: ${rep.from ?? '?'} -> ${rep.to ?? '?'}, ${hhmm(rep.sw)}.`];
  const used = o.used ?? { known: false };
  const reasons = o.evidence?.reasons ?? [];
  // evidence null (no session id, or the check is switched off) means nothing was evaluated: "not checked", never "ok"
  // 'filtered' = the hook's own pre-filters skip this session; reasons only 'unknown' = the evidence could not be read: neither is "ok"
  const named = o.evidence?.suspects?.length ? o.evidence.suspects : used.names;
  const sess = !used.known ? 'not known' : !o.evidence || o.evidence.source === 'disabled' ? 'not checked'
    : o.evidence.source === 'filtered' ? 'not checked (the hook skips this session)'
      : reasons.length && named?.length ? `check: ${nameList(named)}`
        : reasons.includes('unknown') ? 'unknown (the evidence could not be read)' : 'ok';
  const par = !s.restore?.known ? 'unknown' : s.restore.parity ? 'level' : `${s.restore.missing?.length ?? 0} to add`;
  out.push(`Connectors: this session ${sess}; restore parity ${par}.`);
  const needs = [
    ...(s.localEntries?.notOk ?? []).map((n) => `sign-in for ${scrub(n)}`),
    ...(s.restore?.known && s.restore.parity === false && s.restore.browser ? [`browser step (${scrub(s.restore.browser)})`] : []),
    ...(s.connectorCheck?.flagged ?? []).map((n) => `task ${scrub(n)} flagged`),
    ...(s.localEntries?.held ?? []).map((n) => `${scrub(n)} held`),
  ];
  out.push(`Needs you: ${needs.length ? nameList(needs, 4) : 'nothing'}.`);
  const behind = o.apply?.mirror?.after ?? s.plugins?.behind ?? [];
  const gaps = s.plugins?.gaps ?? [];
  const mbusy = !!o.apply?.mirror?.ran && !!o.apply.mirror.busy;
  const mfail = !!o.apply?.mirror?.ran && !o.apply.mirror.ok;
  const mdone = !!o.apply?.mirror?.ran && !!o.apply.mirror.ok && (o.apply.mirror.plugins?.length ?? 0) > 0;
  if (gaps.length || behind.length || mfail || mdone || mbusy) {
    const bits = [];
    if (o.apply?.mirror?.ran && o.apply.mirror.ok) bits.push(`${o.apply.mirror.plugins?.length ?? 0} copy(ies) mirrored`);
    if (mbusy) bits.push('mirror busy (another run is mirroring; run --apply again in a minute)');
    if (mfail) bits.push('mirror failed (the waiter retries; or run accounts plugins mirror)');
    if (behind.length) bits.push(`${behind.length} copy(ies) behind${s.plugins?.mirror === false ? ' (mirror off)' : ''}`);
    if (gaps.length) bits.push(`${gaps.length} plugin gap(s): ${nameList(gaps.map((g) => g.plugin), 3)}`);
    out.push(`Plugins: ${bits.join('; ')}.`);
  }
  if (rcNotClean(s.rcNames)) out.push(`Remote Control: ${s.rcNames.checked ? `${s.rcNames.randomNamed} random-named, ${s.rcNames.queued} queued${s.rcNames.attention ? ', needs attention' : ''}` : 'not checked'}.`);
  if (s.artifacts?.pending > 0) out.push(`Artifacts: ${s.artifacts.pending} pending.`);
  // 0.12.0: the fixer hold's release line (only when a done mark just ran); the other lines are capped at 5 to leave it room
  return o.hold ? [...out.slice(0, 5), holdClearLine(o.hold)] : out.slice(0, 6);
}

/** True when any step of the report returned an error (a step that failed is never "done"). */
export const reportHasError = (rep) => !rep || Object.values(rep.steps ?? {}).some((x) => x && typeof x === 'object' && x.error);

/**
 * What is left for a session: ordered `{kind, why, how}`. connector-check only with evidence (and a known session that uses connectors), restore-connectors when
 * parity is false, share-artifacts when pending, rc-names, plugin-gap (one per gap, text for the user). o: { used, evidence, sid, local, cli }.
 */
export function nextSteps(rep, o = {}) {
  if (!rep) return [];
  const s = rep.steps ?? {};
  const out = [];
  const ev = o.evidence;
  // a session that uses only a plugin server (no connector name) is still told when the gate names that server as a suspect
  if (ev?.reasons?.length && o.used?.known && (o.used.names?.length || ev.suspects?.length)) {
    const names = o.used.names?.length ? o.used.names : ev.suspects;
    out.push({ kind: 'connector-check', why: `this session uses ${nameList(names)}; reasons: ${nameList(ev.reasons)}`,
      how: reconnectInstruction({ expected: o.used.names ?? [], partial: ev.reasons.includes('partial-set'), local: o.local ?? [], sid: o.sid ?? '', cli: o.cli, suspects: ev.suspects ?? [], reasons: ev.reasons, chronic: ev.chronic ?? [] }) });
  }
  if (s.restore?.known && s.restore.parity === false) out.push({ kind: 'restore-connectors', why: `${s.restore.missing?.length ?? 0} connector(s) to add: ${nameList(s.restore.missing)}`, how: 'hand off to the restore-connectors skill (accounts connectors --restore-plan)' });
  if (s.artifacts?.pending > 0) out.push({ kind: 'share-artifacts', why: `${s.artifacts.pending} artifact(s) pending`, how: 'hand off to the share-artifacts skill' });
  if (s.rcNames?.checked && (s.rcNames.randomNamed > 0 || s.rcNames.queued > 0 || s.rcNames.attention)) out.push({ kind: 'rc-names', why: 'Remote Control names need attention', how: 'follow `accounts ready` guidance for interactive sessions active in the last 7 days (accounts rc-sweep is not run for you)' });
  for (const g of s.plugins?.gaps ?? []) out.push({ kind: 'plugin-gap', why: `${scrub(g.plugin)}: ${scrub(g.text)}`, how: 'tell the user in one line; nothing is changed for you' });
  return out;
}

/** The kinds that keep the switch open: a session still has to handle them. */
export const OPEN_KINDS = Object.freeze(['connector-check', 'restore-connectors', 'share-artifacts']);

/**
 * `--apply`: the one unattended step, the plugin mirror the waiter already runs every minute (same runMirror: mirror lock, backup, verify; skipSelf), when the report
 * shows copies behind and `pluginMirror.enabled`. Nothing else runs: no rc-sweep, no app call. Re-reads the plugins step afterwards.
 * o: { cfg, mirror (test seam, default runMirror), home }. Mutates rep.steps.plugins. Never throws.
 * The mirror takes `accounts/plugin-mirror.lock` (pluginmirror.mjs takeMirrorLock): when the waiter's tick or another command holds it, that copy is skipped and
 * `mirror.busy` says so (the digest shows it; a second `--apply` a minute later finishes the job).
 * @returns {Promise<{mirror:{ran:boolean, ok:boolean, busy:boolean, plugins:string[], after:string[]}}>}
 */
export async function applyAfterSwitch(ctx, rep, o = {}) {
  const mirror = { ran: false, ok: true, busy: false, plugins: [], after: rep?.steps?.plugins?.behind ?? [] };
  try {
    const p = rep?.steps?.plugins;
    const enabled = (o.cfg ?? loadConfig()).pluginMirror?.enabled !== false;
    if (p?.behind?.length && enabled && !p.error) {
      mirror.ran = true;
      const run = o.mirror ?? (await import('./pluginmirror.mjs')).runMirror;
      const r = run(ctx, { skipSelf: true, ...(o.home ? { home: o.home } : {}) });
      mirror.plugins = (r.rows ?? []).filter((x) => x.action === 'mirrored').map((x) => `${x.plugin} in ${id8(x.acct)}`);
      mirror.ok = !(r.failed > 0);
      mirror.busy = (r.busy ?? 0) > 0 || (r.rows ?? []).some((x) => x.action === 'busy');
      rep.steps.plugins = pluginsStep(ctx);
      mirror.after = rep.steps.plugins.behind ?? [];
    }
  } catch (e) { mirror.ok = false; mirror.error = String(e?.message ?? e).slice(0, 200); }
  return { mirror };
}

/**
 * The reconnect evidence for the calling session, from the same gate the hook uses (reconnect-gate.mjs), for `--session`. null without a session id.
 * `connectorParity.reconnectGate: 'always'` lists the check whenever the session uses a connector. Never throws: a failure is the reason `unknown` (fail open).
 * It asks only the sessions the hook would ask (0.11.0): no reasons (source `disabled`) when `connectorParity.enabled` or `reconnectAfterSwitch` is false, and none
 * (source `filtered`, `filter` = the reason) for a session the hook's own pre-filters skip (reconnectStartFilter: record found and interactive, started before the
 * switch or within RECONNECT_WINDOW_MS after it).
 * o: { sid (cli session id), cfg, now, logDir (tests) }.
 */
export async function sessionEvidence(ctx, o = {}) {
  const sid = String(o.sid ?? '').toLowerCase();
  if (!/^[0-9a-f-]{36}$/.test(sid)) return null;
  const cfg = o.cfg ?? loadConfig();
  const cp = cfg.connectorParity;
  if (cp?.enabled === false || cp?.reconnectAfterSwitch === false) return { reasons: [], suspects: [], chronic: [], source: 'disabled' };
  try {
    const sw = newestSwitchMs(ctx.acc);
    const active = String(signedInNow(ctx) ?? '').toLowerCase();
    if (!sw || !active) return { reasons: ['unknown'], suspects: [], chronic: [], source: 'none' };
    const { recordForCliSession, findTranscript, defaultProjects, interactiveSession } = await import('./rcrestore.mjs');
    const found = recordForCliSession(ctx, active, sid);
    const pre = reconnectStartFilter(found, !!found && interactiveSession(found.rec), sw, RECONNECT_WINDOW_MS);
    if (!pre.ok) return { reasons: [], suspects: [], chronic: [], source: 'filtered', filter: pre.reason };
    const transcript = o.transcript ?? (found ? findTranscript(o.projects ?? defaultProjects(), found.rec) : null);
    const exp = expectedFor(ctx, active, undefined);
    const used = exp.names.length ? await usedExpected(ctx, exp, transcript, found?.rec) : [];
    const ev = await (await import('./reconnect-gate.mjs')).reconnectEvidence(ctx, { sid, active, sw, now: o.now, transcript, rec: found?.rec ?? null, exp, used, logDir: o.logDir });
    if (!ev.reasons.length && String(cfg.connectorParity?.reconnectGate ?? '').toLowerCase() === 'always') return { ...ev, reasons: ['always'] };
    return ev;
  } catch { return { reasons: ['unknown'], suspects: [], chronic: [], source: 'none' }; }
}

export { afterSwitchDoneAt };
