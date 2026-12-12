/**
 * rcquiet.mjs - 0.10.0: a Remote Control reconnect message that costs no model turn.
 *
 * After an app restart one session sends every idle session the reconnect message (rcrestore.mjs WAKE_MESSAGE). The Remote Control link comes up
 * before the first model request, so a UserPromptSubmit hook that blocks the prompt is enough to reconnect the chat: no model call happens.
 * A chat whose work the restart cut off (a running turn, background agents or tasks with no completion recorded) still gets the message, so it resumes.
 *
 * Every session-sync UserPromptSubmit hook calls isReconnectPrompt() first and leaves its own state alone for such a prompt (crossorg marker,
 * rc-wake claim, home relay, artifact notices). The hooks of one prompt run in parallel as separate processes, so the recogniser is pure and strict.
 *
 * Timers (CronCreate, ScheduleWakeup) live in the CLI process and die with it; one that was still ahead at the restart counts as unfinished work.
 *
 * Judging "cut off" reads a bounded tail of the transcript (never the whole file; some are over 500 MB) and takes only record types, flags and
 * tool names out of a line, never message text. A background task that could have started before the part read makes the chat "not decidable":
 * the message goes through. Any error, an unreadable transcript, a missing session id: the message goes through. Never throws.
 */

import { openSync, readSync, closeSync, fstatSync, readdirSync } from 'node:fs';

export const WAKE_MESSAGE_CURRENT = 'Remote Control reconnect after the Claude app restart: reply ok. If the restart interrupted your work (a turn, background agents or tasks), continue it now; otherwise do nothing more.';
/** 0.5.4 to 0.9.8. */
export const WAKE_MESSAGE_OLD = 'Remote Control reconnect after the Claude app restart. No action needed: reply with the single word ok. Do not run any tools or resume any work.';
/** 0.9.9 and 0.9.10 sent WAKE_MESSAGE_CURRENT. */
export const RECONNECT_MESSAGES = Object.freeze([WAKE_MESSAGE_CURRENT, WAKE_MESSAGE_OLD]);
/** A cheap substring test for scanning transcript lines (both texts start with it). */
export const RECONNECT_SIGNATURE = 'Remote Control reconnect after the Claude app restart';

const LEAD = 'Another Claude session sent a message:';
const ELEMENT = /^<cross-session-message from="local_[0-9A-Za-z_-]{8,64}" from-name="[^"<>\n]{0,200}">\n([\s\S]*?)\n?<\/cross-session-message>/;
const ARTIFACT_TAG = '<artifact-content-authored-by-others/>';
const TRAILER_START = 'This came from another Claude session';

/**
 * Is this prompt a delivery whose WHOLE message body is the reconnect text? Accepts the bare text and the app's wrapper (an optional one-line lead,
 * the <cross-session-message> element, the optional artifact notice block inside it, an optional one-paragraph trailer after it). Anything else, such as
 * the text quoted inside a longer message or typed around other words, is not a reconnect message.
 */
export function isReconnectPrompt(prompt) {
  try {
    if (typeof prompt !== 'string' || prompt.length > 4000) return false;
    let s = prompt.replace(/\r\n/g, '\n').trim();
    if (RECONNECT_MESSAGES.includes(s)) return true;
    if (s.startsWith(LEAD + '\n')) s = s.slice(LEAD.length + 1).trimStart();
    const m = ELEMENT.exec(s);
    if (!m) return false;
    let body = m[1];
    const a = body.indexOf('\n' + ARTIFACT_TAG);
    if (a >= 0) {   // the app's block after the text: the tag, then one paragraph with no markup
      const block = body.slice(a + 1 + ARTIFACT_TAG.length).trim();
      if (block.length > 600 || /[<>]/.test(block) || block.includes('\n\n')) return false;
      body = body.slice(0, a);
    }
    if (!RECONNECT_MESSAGES.includes(body.trim())) return false;
    const rest = s.slice(m[0].length).trim();
    if (rest && !(rest.startsWith(TRAILER_START) && rest.length <= 1500 && !/[<>]/.test(rest) && !rest.includes('\n\n'))) return false;
    return true;
  } catch { return false; }
}

/** Read this much per step, backwards. */
const BLOCK = 2 * 1024 * 1024;
/** The time the read may take; the hook as a whole stays well under a second on a 500 MB transcript. Beyond it the chat is not decidable. */
export const READ_MS = 450;

const TS_RE = /"timestamp":"(\d{4}-\d\d-\d\dT[\d:.]{8,12}Z)"/;
/** The record's own timestamp (ms), or 0. Text inside a message has its quotes escaped, so the plain pattern is the record's. */
function stampOf(line) {
  const m = TS_RE.exec(line.length > 200000 ? line.slice(0, 100000) + line.slice(-100000) : line);
  return m ? Date.parse(m[1]) || 0 : 0;
}

const TERMINAL = /<status>(completed|failed|killed|stopped)/;
/** The task a notification closes: its tool-use id (the call that started it), else its task id. A completion is written twice (queue line and user line), so ids, not counts. */
function closedId(line) {
  if (!line.includes('<task-notification>') || !TERMINAL.test(line)) return '';
  return /<tool-use-id>([^<]{1,80})</.exec(line)?.[1] ?? /<task-id>([^<]{1,80})</.exec(line)?.[1] ?? '?';
}
/** The tool calls of this line that start a background task: ids of the tool_use blocks with run_in_background. */
function startedIds(line) {
  const out = [];
  for (const seg of line.split('"type":"tool_use"').slice(1)) {
    const head = seg.length > 20000 ? seg.slice(0, 20000) : seg;
    if (head.includes('"run_in_background":true')) out.push(/"id":"([^"]{1,80})"/.exec(head)?.[1] ?? '?');
  }
  return out;
}

/** A recurring cron job expires by itself after this long (the CLI's own limit). */
const RECURRING_LIFE_MS = 7 * 86400000;
/** Timer facts of one assistant line: ScheduleWakeup calls (due time) and CronDelete calls (job id). Structure only; the prompt text is never read. */
function timerCallsOf(line) {
  const wakes = []; const dels = [];
  if (line.includes('"name":"ScheduleWakeup"')) {
    for (const seg of line.split('"name":"ScheduleWakeup"').slice(1)) {
      const d = /"delaySeconds":(\d{1,9})/.exec(seg.length > 20000 ? seg.slice(0, 20000) : seg);
      if (d) wakes.push(Number(d[1]) * 1000);
    }
  }
  if (line.includes('"name":"CronDelete"')) {
    for (const seg of line.split('"name":"CronDelete"').slice(1)) { const m = /^,"input":\{"id":"([^"]{1,80})"/.exec(seg); if (m) dels.push(m[1]); }
  }
  return { wakes, dels };
}
/** The result of a CronCreate call: the job id, whether it repeats, whether it is written to disk (survives the app), when it fires next (ms). */
const CRON_RESULT = /"toolUseResult":\{"id":"([^"]{1,80})","humanSchedule":"[^"]{0,200}","recurring":(true|false),"durable":(true|false),"nextFireAt":(\d{10,16})/;

/**
 * One line to the small fact the verdict needs, or null. Only record types, flags, tool names and the stop reason are looked at, never text.
 * main: 'user-prompt' | 'user-result' | 'interrupted' | 'assistant-done' | 'assistant-open'
 */
function factOf(line) {
  if (line.includes('"type":"queue-operation"')) {
    const f = { ts: stampOf(line), pend: 0, doneId: closedId(line) };
    // a reconnect message's own enqueue is a queue item like any other (its dequeue balances it), but the newest one also marks the moment the hook is judging
    if (line.includes(RECONNECT_SIGNATURE)) { if (!line.includes('"operation":"enqueue"')) return null; f.wake = true; f.doneId = ''; }
    if (line.includes('"operation":"enqueue"')) f.pend = 1;
    else if (line.includes('"operation":"dequeue"') || line.includes('"operation":"remove"')) f.pend = -1;
    return f;
  }
  const user = line.includes('"type":"user"');
  const asst = !user && line.includes('"type":"assistant"');
  if (!user && !asst) return null;
  if (line.includes('"isSidechain":true')) return null;
  const f = { ts: stampOf(line), main: null, startIds: [], doneId: '' };
  if (user) {
    if (line.includes(RECONNECT_SIGNATURE)) return null;   // this prompt: already in the transcript when the hook runs
    if (line.includes('<task-notification>')) { f.doneId = closedId(line); f.main = 'user-result'; return f; }
    f.main = line.includes('[Request interrupted by user') ? 'interrupted' : line.includes('"tool_use_id"') ? 'user-result' : 'user-prompt';
    if (f.main === 'user-result' && line.includes('"nextFireAt"')) {
      const m = CRON_RESULT.exec(line.length > 200000 ? line.slice(0, 100000) : line);
      if (m) f.cron = { id: m[1], recurring: m[2] === 'true', durable: m[3] === 'true', next: Number(m[4]) };
    }
    return f;
  }
  if (line.includes('"model":"<synthetic>"')) return null;
  const toolUse = line.includes('"type":"tool_use"');
  if (toolUse && line.includes('"run_in_background":true')) f.startIds = startedIds(line);
  if (toolUse && (line.includes('"name":"ScheduleWakeup"') || line.includes('"name":"CronDelete"'))) { const t = timerCallsOf(line); f.wakeDelays = t.wakes; f.cronDels = t.dels; }
  f.main = (line.includes('"stop_reason":"end_turn"') && !toolUse) ? 'assistant-done' : 'assistant-open';
  return f;
}

/**
 * What the transcript says about work in flight. The file is read BACKWARDS in blocks, so its size does not matter, until what is needed is known:
 * - the last record of the chat itself (a turn running, finished, or stopped by the user);
 * - every background task and queued prompt from sinceMs on. A background agent or task dies with the CLI process it ran in, so one started before
 *   the app run that just ended (sinceMs: its start, the previous rc-wake claim) cannot be pending; what lies before sinceMs is not counted.
 * Without sinceMs the whole file is the window. Not decidable: unreadable, no chat record, the read took longer than readMs, or it went past
 * maxBytes before reaching sinceMs or the start of the file.
 * A timer (ScheduleWakeup whose due time, or a session-only CronCreate job whose next fire or 7 day life, lies after restartMs and that no CronDelete
 * removed, matched by the job id of the tool result) lives in the CLI and died with the app: the chat has something to resume.
 * o: { sinceMs (0 or absent: whole file), restartMs (the running app's start; 0 or absent: now), maxBytes, readMs, endOffset (judge the file as it stood at this byte: replay, tests), now (tests) }
 * @returns {{decidable:boolean, cutOff:boolean, why:string, bytes?:number}}
 */
export function judgeTail(file, o = {}) {
  const sinceMs = Number.isFinite(o.sinceMs) && o.sinceMs > 0 ? o.sinceMs : 0;
  const maxBytes = o.maxBytes ?? Infinity;
  const t0 = Date.now(); const limit = o.readMs ?? READ_MS;
  let fd;
  try { fd = openSync(file, 'r'); } catch { return { decidable: false, cutOff: false, why: 'unreadable' }; }
  try {
    const size = fstatSync(fd).size;
    let pos = Math.min(size, Number.isFinite(o.endOffset) ? o.endOffset : size);
    const end = pos;
    let carry = ''; let main = null; let reached = false; let start = pos; let wakeSeen = false;
    const facts = [];   // newest first, from sinceMs on
    outer: while (true) {
      if (pos === 0) { start = 0; reached = true; break; }
      if (Date.now() - t0 > limit) return { decidable: false, cutOff: false, why: 'time-limit', bytes: end - pos };
      if (end - pos >= maxBytes) return { decidable: false, cutOff: false, why: 'window-short', bytes: end - pos };
      const from = Math.max(0, pos - Math.min(BLOCK, maxBytes - (end - pos)));
      const buf = Buffer.alloc(pos - from);
      let got = 0;
      while (got < buf.length) { const n = readSync(fd, buf, got, buf.length - got, from + got); if (n <= 0) break; got += n; }
      if (got < buf.length) return { decidable: false, cutOff: false, why: 'unreadable' };
      let text = buf.toString('latin1') + carry;
      pos = from;
      let lines;
      if (from > 0) { const i = text.indexOf('\n'); if (i < 0) { carry = text; continue; } carry = text.slice(0, i); lines = text.slice(i + 1).split('\n'); }
      else { carry = ''; lines = text.split('\n'); }
      for (let k = lines.length - 1; k >= 0; k--) {
        if (!lines[k]) continue;
        const f = factOf(lines[k]);
        if (!f) continue;
        if (f.main && !main) main = f;
        if (f.wake && !wakeSeen) {   // the message being judged: queue operations at and after its enqueue (its own dequeue, a prompt taken together with it) are not pending work
          wakeSeen = true; f.pend = 0;
          for (const g of facts) g.pend = 0;
        }
        if (sinceMs && f.ts && f.ts < sinceMs) { reached = true; if (main) break outer; continue; }
        facts.push(f);
      }
      if (sinceMs && !reached) {   // any record shows the age of this block, not only the ones the verdict uses (attachments, snapshots)
        for (let k = 0, seen = 0; k < lines.length && seen < 20; k++) { if (!lines[k]) continue; seen++; const ts = stampOf(lines[k]); if (ts) { if (ts < sinceMs) reached = true; break; } }
        if (reached && main) break;
      }
      if (pos === 0) { start = 0; reached = true; break; }
    }
    if (!main) return { decidable: false, cutOff: false, why: 'no-main-record' };
    if (!reached) return { decidable: false, cutOff: false, why: 'window-short' };
    const open = new Set(); let pending = 0;
    const restart = Number.isFinite(o.restartMs) && o.restartMs > 0 ? o.restartMs : (o.now ?? Date.now());
    let wakeDue = false; const crons = new Map();
    for (let i = facts.length - 1; i >= 0; i--) {   // oldest first
      const f = facts[i];
      if (f.pend) pending = Math.max(0, pending + f.pend);
      for (const id of f.startIds ?? []) open.add(id);
      if (f.doneId) open.delete(f.doneId);
      for (const ms of f.wakeDelays ?? []) if (f.ts && f.ts + ms > restart) wakeDue = true;
      if (f.cron) crons.set(f.cron.id, { ...f.cron, ts: f.ts });
      for (const id of f.cronDels ?? []) crons.delete(id);
    }
    let timer = wakeDue;
    for (const c of crons.values()) {
      if (c.durable) continue;   // written to disk: the CLI brings it back, nothing is lost
      if (c.recurring ? (c.ts && c.ts + RECURRING_LIFE_MS > restart) : c.next > restart) timer = true;
    }
    const bytes = end - pos;
    if (open.size > 0) return { decidable: true, cutOff: true, why: 'background-open', bytes };
    if (pending > 0) return { decidable: true, cutOff: true, why: 'queued-prompt', bytes };
    if (timer) return { decidable: true, cutOff: true, why: 'timer-open', bytes };
    if (main.main === 'assistant-done' || main.main === 'interrupted') return { decidable: true, cutOff: false, why: main.main === 'interrupted' ? 'user-stopped' : 'idle', bytes };
    return { decidable: true, cutOff: true, why: `turn-running:${main.main}`, bytes };
  } catch { return { decidable: false, cutOff: false, why: 'error' }; } finally { try { closeSync(fd); } catch { /* ignore */ } }
}

/**
 * Start (ms) of the app run that just ended: the newest rc-wake claim older than the running app's start (the claim file is named by the start of its
 * app run, rcrestore.decideWake). Work from before it died when that run ended, so it is not pending now. 0 when there is none (the first run seen,
 * the folder unreadable, the running app's start unknown): then the whole transcript is the window.
 */
export function previousAppStartMs(accDir, currentStartMs) {
  try {
    if (!accDir || !Number.isFinite(currentStartMs) || currentStartMs <= 0) return 0;
    let best = 0;
    for (const n of readdirSync(accDir)) {
      const m = /^rc-wake-(\d+)$/.exec(n);
      if (m) { const v = Number(m[1]); if (v < currentStartMs && v > best) best = v; }
    }
    return best;
  } catch { return 0; }
}

export const BLOCK_REASON = 'Remote Control is reconnected. This chat had no unfinished work, so it was not sent to the model.';

/**
 * The hook decision for one prompt.
 * o: { prompt, transcript, enabled (rcRestore.quietReconnect), sinceMs (start of the previous app run), restartMs (start of the running app), judge (tests) }
 * @returns {{block:boolean, why:string}} block only when the prompt is a reconnect message, the chat is decidable and nothing was cut off.
 */
export function reconnectDecision(o = {}) {
  try {
    if (o.enabled === false) return { block: false, why: 'setting-off' };
    if (!isReconnectPrompt(o.prompt)) return { block: false, why: 'not-reconnect' };
    if (typeof o.transcript !== 'string' || !o.transcript) return { block: false, why: 'no-transcript' };
    const j = (o.judge ?? judgeTail)(o.transcript, { sinceMs: o.sinceMs, restartMs: o.restartMs });
    if (!j.decidable) return { block: false, why: `undecidable:${j.why}` };
    if (j.cutOff) return { block: false, why: `cut-off:${j.why}` };
    return { block: true, why: j.why };
  } catch { return { block: false, why: 'error' }; }
}

/** The hook's stdout object for a block. suppressOriginalPrompt keeps the long message out of the block notice (Claude Code docs, UserPromptSubmit). */
export const blockOutput = () => ({ decision: 'block', reason: BLOCK_REASON, hookSpecificOutput: { hookEventName: 'UserPromptSubmit', suppressOriginalPrompt: true } });
