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
 * Judging "cut off" reads a bounded tail of the transcript (never the whole file; some are over 500 MB) and takes only record types, flags and
 * tool names out of a line, never message text. A background task that could have started before the part read makes the chat "not decidable":
 * the message goes through. Any error, an unreadable transcript, a missing session id: the message goes through. Never throws.
 */

import { openSync, readSync, closeSync, fstatSync } from 'node:fs';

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

export const TAIL_BYTES = 16 * 1024 * 1024;
const BLOCK = 1024 * 1024;

/** The tail of a file as latin1 lines, oldest first. {lines, complete (the window reaches the start of the file)} or null. */
function tailLines(file, maxBytes) {
  let fd;
  try { fd = openSync(file, 'r'); } catch { return null; }
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - maxBytes);
    const buf = Buffer.alloc(size - start);
    let got = 0;
    while (got < buf.length) { const n = readSync(fd, buf, got, buf.length - got, start + got); if (n <= 0) break; got += n; }
    let text = buf.subarray(0, got).toString('latin1');
    if (start > 0) { const i = text.indexOf('\n'); text = i >= 0 ? text.slice(i + 1) : ''; }   // the first line is cut
    return { lines: text.split('\n'), complete: start === 0 };
  } catch { return null; } finally { try { closeSync(fd); } catch { /* ignore */ } }
}
void BLOCK;

/**
 * What the transcript says about work in flight, from its tail. No message text is read: record types, flags, tool names and the stop reason.
 * @returns {{decidable:boolean, cutOff:boolean, why:string}}
 */
export function judgeTail(file, { maxBytes = TAIL_BYTES } = {}) {
  const t = tailLines(file, maxBytes);
  if (!t) return { decidable: false, cutOff: false, why: 'unreadable' };
  let lastMain = null;     // 'user-prompt' | 'user-result' | 'interrupted' | 'assistant-done' | 'assistant-open'
  let bgStarted = 0; let bgDone = 0;
  let pending = 0;         // queue-operation enqueue without a dequeue
  for (const line of t.lines) {
    if (!line) continue;
    if (line.includes('"type":"queue-operation"')) {
      if (line.includes(RECONNECT_SIGNATURE)) continue;   // the reconnect message itself
      if (line.includes('"operation":"enqueue"')) pending++;
      else if (line.includes('"operation":"dequeue"') || line.includes('"operation":"remove"')) pending = Math.max(0, pending - 1);
      if (line.includes('<task-notification>') && /<status>(completed|failed|killed|stopped)/.test(line)) bgDone++;
      continue;
    }
    const user = line.includes('"type":"user"');
    const asst = !user && line.includes('"type":"assistant"');
    if (!user && !asst) continue;
    if (line.includes('"isSidechain":true')) continue;
    if (user) {
      if (line.includes(RECONNECT_SIGNATURE)) continue;   // this prompt: already in the transcript when the hook runs
      if (line.includes('<task-notification>')) { if (/<status>(completed|failed|killed|stopped)/.test(line)) bgDone++; lastMain = 'user-result'; continue; }
      if (line.includes('[Request interrupted by user')) { lastMain = 'interrupted'; continue; }
      lastMain = line.includes('"tool_use_id"') ? 'user-result' : 'user-prompt';
      continue;
    }
    if (line.includes('"model":"<synthetic>"')) continue;
    const toolUse = line.includes('"type":"tool_use"');
    if (toolUse && line.includes('"run_in_background":true')) bgStarted++;
    lastMain = (line.includes('"stop_reason":"end_turn"') && !toolUse) ? 'assistant-done' : 'assistant-open';
  }
  if (lastMain === null) return { decidable: false, cutOff: false, why: 'no-main-record' };
  if (!t.complete && bgDone > 0 && bgStarted < bgDone) return { decidable: false, cutOff: false, why: 'background-before-window' };
  if (!t.complete) return { decidable: false, cutOff: false, why: 'window-short' };   // a task could have started before the part read
  if (bgStarted > bgDone) return { decidable: true, cutOff: true, why: 'background-open' };
  if (pending > 0) return { decidable: true, cutOff: true, why: 'queued-prompt' };
  if (lastMain === 'assistant-done' || lastMain === 'interrupted') return { decidable: true, cutOff: false, why: lastMain === 'interrupted' ? 'user-stopped' : 'idle' };
  return { decidable: true, cutOff: true, why: `turn-running:${lastMain}` };
}

export const BLOCK_REASON = 'Remote Control is reconnected. This chat had no unfinished work, so it was not sent to the model.';

/**
 * The hook decision for one prompt.
 * o: { prompt, transcript, enabled (rcRestore.quiet), judge (tests) }
 * @returns {{block:boolean, why:string}} block only when the prompt is a reconnect message, the chat is decidable and nothing was cut off.
 */
export function reconnectDecision(o = {}) {
  try {
    if (o.enabled === false) return { block: false, why: 'setting-off' };
    if (!isReconnectPrompt(o.prompt)) return { block: false, why: 'not-reconnect' };
    if (typeof o.transcript !== 'string' || !o.transcript) return { block: false, why: 'no-transcript' };
    const j = (o.judge ?? judgeTail)(o.transcript);
    if (!j.decidable) return { block: false, why: `undecidable:${j.why}` };
    if (j.cutOff) return { block: false, why: `cut-off:${j.why}` };
    return { block: true, why: j.why };
  } catch { return { block: false, why: 'error' }; }
}

/** The hook's stdout object for a block. suppressOriginalPrompt keeps the long message out of the block notice (Claude Code docs, UserPromptSubmit). */
export const blockOutput = () => ({ decision: 'block', reason: BLOCK_REASON, hookSpecificOutput: { hookEventName: 'UserPromptSubmit', suppressOriginalPrompt: true } });
