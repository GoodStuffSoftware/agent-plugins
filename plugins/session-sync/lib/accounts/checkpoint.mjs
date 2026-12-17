/**
 * checkpoint.mjs - 0.5.28 pre-switch prep for `accounts ready`: which sessions of the loaded account are warm, how big their context is, and
 * (with `--checkpoint`) which of them are asked to save their state before the switch.
 *
 * Why: after a switch a continued session re-reads its whole context uncached (about 126k to 198k tokens on the first turn) and loses the thinking
 * it did in the other org. The extra cost is real only for a session resumed within about an hour (the prompt cache TTL). A session that gets a
 * message with the CHECKPOINT line in its first lines (agent-companion 0.31.97) saves its decisions, open tasks and key facts to files and writes
 * a marker at ~/.claude/agent-companion/state/checkpoints/<sessionId>.json: {v:1, at, reason, files, summaryChars}.
 *
 * The send itself is an agent's send_message tool call (the wake works the same way: no code here can start a turn), so `--checkpoint` only
 * decides who gets the message and prints it; it never waits on a marker and never changes the verdict.
 *
 * Transcripts: only the TAIL is read, and only record type, timestamp, usage numbers, the tool-use flag and compact markers are taken out of
 * a line (with patterns, never a message body); no message text is kept or printed.
 */

import { openSync, readSync, closeSync, fstatSync, statSync, readFileSync, appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { accPath } from './state.mjs';
import { accountRecords, findTranscript, interactiveSession, LIVE_QUIET_MS } from './rcrestore.mjs';

export const CHECKPOINT_LINE = 'CHECKPOINT: account switch (session-sync)';
export const WINDOW_MS = 60 * 60 * 1000;
export const MAX_SENDS = 8;
export const BIG_CONTEXT = 120000;
const TAIL_MAX = 4 * 1024 * 1024;
const BLOCK = 256 * 1024;
const RECORD_PREFILTER_MS = 3 * 3600 * 1000;   // a record whose last activity is older than this cannot have a turn in the window

/** The message a session gets: the CHECKPOINT line first, then what to do (agent-companion 0.31.97 acts on the first line). */
export function checkpointMessage() {
  return `${CHECKPOINT_LINE}\nThe Claude app account is about to be switched. Save your decisions, open tasks and key facts to files and write the checkpoint marker as your checkpoint instructions say, then reply with one short line. Do not resume or start other work.`;
}

const N = (re, s) => { const m = re.exec(s); return m ? Number(m[1]) : 0; };

/**
 * What the tail of a transcript says, without reading a message body. Scans lines newest first until the last assistant record is found.
 * @returns {{lastAssistantAt:number|null, ctxTokens:number|null, midTurn:boolean, compactAfter:boolean, mtimeMs:number, size:number}|null}
 */
export function tailFacts(file, { maxBytes = TAIL_MAX } = {}) {
  let fd;
  try { fd = openSync(file, 'r'); } catch { return null; }
  try {
    const st = fstatSync(fd);
    const out = { lastAssistantAt: null, ctxTokens: null, midTurn: false, compactAfter: false, mtimeMs: st.mtimeMs, size: st.size };
    let pos = st.size; let carry = Buffer.alloc(0); let read = 0; let decided = false; let sawTurnLine = false;
    const handle = (line) => {   // newest first
      if (!line.length) return;
      if (line.includes('"isSidechain":true')) return;
      if (line.includes('"subtype":"compact_boundary"') || line.includes('"isCompactSummary":true')) { out.compactAfter = true; return; }
      const asst = line.includes('"type":"assistant"');
      if (!asst) {
        if (!sawTurnLine && line.includes('"type":"user"')) { sawTurnLine = true; out.midTurn = true; }   // a prompt or a tool result with no answer yet
        return;
      }
      if (line.includes('"model":"<synthetic>"')) return;
      const s = line.toString('latin1');
      const ts = [...s.matchAll(/"timestamp":"([^"]+)"/g)].pop();
      const at = ts ? Date.parse(ts[1]) : NaN;
      if (!Number.isFinite(at)) return;
      const ui = s.indexOf('"usage":{');
      const u = ui >= 0 ? s.slice(ui, ui + 700) : '';
      const sum = N(/"input_tokens":(\d+)/, u) + N(/"cache_read_input_tokens":(\d+)/, u) + N(/"cache_creation_input_tokens":(\d+)/, u);
      if (!sawTurnLine) { sawTurnLine = true; if (line.includes('"type":"tool_use"')) out.midTurn = true; }
      out.lastAssistantAt = at;
      out.ctxTokens = sum > 0 ? sum : null;
      decided = true;
    };
    while (pos > 0 && !decided && read < maxBytes) {
      const len = Math.min(BLOCK, pos);
      const buf = Buffer.alloc(len);
      pos -= len;
      let got = 0; while (got < len) { const n = readSync(fd, buf, got, len - got, pos + got); if (n <= 0) break; got += n; }
      read += len;
      const all = Buffer.concat([buf.subarray(0, got), carry]);
      let end = all.length;
      for (let i = all.length - 1; i >= 0 && !decided; i--) {
        if (all[i] !== 0x0a) continue;
        handle(all.subarray(i + 1, end)); end = i;
      }
      carry = all.subarray(0, end);
    }
    if (!decided && pos <= 0) handle(carry);
    return out;
  } catch { return null; } finally { try { closeSync(fd); } catch { /* ignore */ } }
}

const SAFE = /^[A-Za-z0-9_-]{8,64}$/;
/** A marker written up to this long before the session's last assistant turn still counts as newer: the session writes it, then answers with a short reply stamped after it. */
/** 0.5.29: agent-companion writes this reason at every compaction; the session never saved its own decisions, so it still gets the checkpoint message. */
export const PRE_COMPACT = 'pre-compact';
export const MARKER_GRACE_MS = 10 * 60 * 1000;
const cleanPath = (f) => f.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 300);

/** The agent-companion checkpoint marker for a session: named by the CLI session id (or the local_ id). {at, newer} or null. */
export function readMarker(home, ids, lastTurnMs) {
  const dir = join(home, '.claude', 'agent-companion', 'state', 'checkpoints');
  for (const id of ids) {
    if (!id || !SAFE.test(id)) continue;
    const p = join(dir, `${id}.json`);
    let text; try { text = readFileSync(p, 'utf8'); } catch { continue; }
    let j = null; try { j = JSON.parse(text.replace(/^﻿/, '')); } catch { /* unreadable marker */ }
    const at = j && typeof j.at === 'string' ? Date.parse(j.at) : NaN;
    // 0.5.28 (crossorg.mjs): the file list the session wrote (paths only, at most 10, each cut at 300 characters)
    const files = Array.isArray(j?.files) ? j.files.filter((f) => typeof f === 'string' && f.trim()).slice(0, 10).map(cleanPath) : [];
    const reason = typeof j?.reason === 'string' ? j.reason : null;
    return Number.isFinite(at) ? { at: new Date(at).toISOString(), newer: at >= lastTurnMs - MARKER_GRACE_MS, id, files, reason } : { at: null, newer: false, id, files, reason };
  }
  return null;
}

/**
 * The sessions of `acct` whose last assistant turn ended within `windowMs`, newest turn first.
 * o: { home, projects, now, windowMs, self:[ids], midTurnIds:[8-char ids] }
 */
export function activeSessions(ctx, acct, o = {}) {
  const now = o.now ?? ctx.now();
  const windowMs = o.windowMs ?? WINDOW_MS;
  const home = o.home;
  const projects = o.projects ?? join(home, '.claude', 'projects');
  const self = new Set((o.self ?? []).filter(Boolean).map((s) => String(s).toLowerCase()));
  const held = new Set((o.midTurnIds ?? []).map((s) => String(s).toLowerCase()));
  const seen = new Set();
  const rows = [];
  for (const { rec } of accountRecords(ctx, acct, { sinceMs: now - RECORD_PREFILTER_MS })) {
    if (!interactiveSession(rec)) continue;
    const cli = typeof rec.cliSessionId === 'string' ? rec.cliSessionId : null;
    const local = typeof rec.sessionId === 'string' ? rec.sessionId : null;
    const key = (cli ?? local ?? '').toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const file = findTranscript(projects, rec);
    if (!file) continue;
    let mtime; try { mtime = statSync(file).mtimeMs; } catch { continue; }
    if (now - mtime > windowMs + 5 * 60 * 1000) continue;   // nothing was written within the window (a little slack for clock skew)
    const t = tailFacts(file);
    if (!t || !t.lastAssistantAt || now - t.lastAssistantAt > windowMs || t.lastAssistantAt > now + 5 * 60 * 1000) continue;
    const isSelf = [cli, local, local?.replace(/^local_/, '')].some((x) => x && self.has(String(x).toLowerCase()));
    const quiet = now - t.mtimeMs >= LIVE_QUIET_MS;
    const midTurn = t.midTurn || !quiet || held.has(String(local ?? '').replace(/^local_/, '').slice(0, 8).toLowerCase());
    const marker = readMarker(home, [cli, local, local?.replace(/^local_/, '')], t.lastAssistantAt);
    const tokens = t.compactAfter ? null : t.ctxTokens;
    rows.push({
      session: local ?? cli, cliSessionId: cli, title: typeof rec.title === 'string' ? rec.title : '(untitled)',
      lastTurnAt: new Date(t.lastAssistantAt).toISOString(),
      contextTokens: tokens, contextK: tokens === null ? null : Math.round(tokens / 1000),
      compacted: t.compactAfter, big: tokens !== null && tokens > BIG_CONTEXT,
      midTurn, self: isSelf, checkpoint: marker ? { at: marker.at, newerThanLastTurn: marker.newer, reason: marker.reason } : null,
    });
  }
  return rows.sort((a, b) => (a.lastTurnAt < b.lastTurnAt ? 1 : a.lastTurnAt > b.lastTurnAt ? -1 : 0));
}

/** Who gets the message: not this session, not mid-turn, not already checkpointed since the last turn; at most `max`, newest turn first. */
export function planSends(rows, { max = MAX_SENDS } = {}) {
  const send = []; const skipped = [];
  for (const r of rows) {
    const why = r.self ? 'self' : r.midTurn ? 'mid-turn' : r.checkpoint?.newerThanLastTurn && r.checkpoint.reason !== PRE_COMPACT ? 'checkpoint-current' : send.length >= max ? 'over-cap' : null;
    if (why) skipped.push({ session: r.session, reason: why }); else send.push({ session: r.session, cliSessionId: r.cliSessionId, title: r.title });
  }
  return { send, skipped };
}

export const sendsLog = (ctx) => accPath(ctx, 'checkpoint-sends.log');

/** One JSON line per session handed to the calling agent for sending: {at, session, result}. `result` is "handed-off": the CLI cannot call send_message itself. */
export function logSends(ctx, sends, { now = ctx.now(), result = 'handed-off' } = {}) {
  if (!sends.length) return false;
  try {
    mkdirSync(ctx.acc, { recursive: true });
    appendFileSync(sendsLog(ctx), sends.map((s) => `${JSON.stringify({ at: new Date(now).toISOString(), session: String(s.session ?? '').replace(/^local_/, '').slice(0, 8), result })}\n`).join(''));
    return true;
  } catch { return false; }
}

/** The facts `accounts ready` carries: the list, and with `send` the plan plus the exact message. Never throws. */
export function checkpointFacts(ctx, acct, o = {}) {
  if (!acct) return { windowMin: 60, checked: false, reason: 'the loaded account is not known', sessions: [], send: null };
  try {
    const rows = activeSessions(ctx, acct, o);
    const facts = { windowMin: Math.round((o.windowMs ?? WINDOW_MS) / 60000), checked: true, sessions: rows, send: null };
    if (o.send) {
      const plan = planSends(rows, { max: o.max ?? MAX_SENDS });
      const logged = logSends(ctx, plan.send, { now: o.now ?? ctx.now() });
      const message = checkpointMessage();
      // 0.11.0: `calls` is the ready-made argument list for the agent's send_message calls, one per planned session, in the order of `to`
      const calls = plan.send.map((t) => ({ session_id: t.session, message }));
      facts.send = { message, to: plan.send, calls, skipped: plan.skipped, logged, logFile: 'accounts/checkpoint-sends.log' };
    }
    return facts;
  } catch (e) { return { windowMin: 60, checked: false, reason: String(e?.message ?? e).slice(0, 160), sessions: [], send: null }; }
}

const clip = (s, n = 60) => (String(s).length > n ? `${String(s).slice(0, n - 1)}~` : String(s));

/** Plain lines for `ready`: titles, sizes and checkpoint state; with a send plan, the instruction for the agent that ran the command. */
export function formatCheckpoint(cp) {
  if (!cp) return [];
  if (!cp.checked) return [`sessions active in the last ${cp.windowMin} min: not checked (${cp.reason})`];
  const out = [`sessions active in the last ${cp.windowMin} min: ${cp.sessions.length}`];
  for (const r of cp.sessions) {
    const size = r.contextK === null ? (r.compacted ? 'just compacted' : 'size unknown') : `~${r.contextK}k tokens`;
    const ck = r.checkpoint ? (r.checkpoint.at ? `checkpoint ${r.checkpoint.at}${r.checkpoint.reason === PRE_COMPACT ? ' (pre-compact, not an offload)' : r.checkpoint.newerThanLastTurn ? ' (newer than the last turn)' : ' (older than the last turn)'}` : 'checkpoint marker unreadable') : 'no checkpoint';
    out.push(`  ${clip(r.title)} (${String(r.session).replace(/^local_/, '').slice(0, 8)}): ${size}, ${ck}${r.midTurn ? ', mid-turn' : ''}${r.self ? ', this session' : ''}${r.big ? '; run /compact after the checkpoint' : ''}`);
  }
  const s = cp.send;
  if (s) {
    const calls = Array.isArray(s.calls) ? s.calls : s.to.map((t) => ({ session_id: t.session, message: s.message }));
    if (calls.length) {
      // 0.11.0: all the sends go out as parallel calls in ONE message; each call's arguments are listed, the text is printed once
      out.push(`checkpoint: ${calls.length} send_message calls, all in ONE message (parallel), arguments below; do not wait for replies; a refused send is only reported`);
      calls.forEach((c, i) => out.push(`  call ${i + 1}: session_id ${c.session_id}`));
    } else out.push('checkpoint: no send_message calls needed (no session to ask); do not wait for replies');
    if (s.skipped.length) out.push(`checkpoint skipped: ${s.skipped.map((k) => `${String(k.session).replace(/^local_/, '').slice(0, 8)} (${k.reason})`).join(', ')}`);
    if (calls.length) { out.push('  message (the same text in every call):'); for (const l of s.message.split('\n')) out.push(`  | ${l}`); }
  }
  return out;
}
