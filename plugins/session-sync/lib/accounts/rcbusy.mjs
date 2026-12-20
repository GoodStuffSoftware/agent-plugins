/**
 * rcbusy.mjs - 0.13.0: does a chat still have work in the background? (A4)
 *
 * A repair of a LIVE chat (rc-repair --stop-cli, the turn-end route, the waiter) stops that chat's CLI process. A chat that is idle at the prompt may still
 * have a shell it started (a dev server, a build, a watcher), a helper (subagent) writing its own transcript, or a question waiting for the user: stopping the
 * CLI would kill all of that. So before the repair is queued and again right before the stop, this guard asks. The answer is "busy" whenever it cannot tell.
 *
 * Busy when any of these holds (reason in brackets):
 *   - the process list is unknown                                         [unknown-processes]
 *   - the transcript cannot be read                                        [transcript-unreadable]
 *   - a helper transcript `<transcript minus .jsonl>/subagents/*.jsonl` was written in the last 5 minutes, or the folder cannot be listed [subagent-recent|subagents-unreadable]
 *   - a tool call (tool_use) in the last ~4 MB of the transcript has no result yet: a question or permission waits, or a tool is running [open-tool-use]
 *   - a process below that CLI's claude.exe is bash, sh, powershell, pwsh, cmd, python* or node, except: the subtree of an MCP server (not background work),
 *     and, for a repair asked for by the chat's own turn end (ownTurnEnd), the subtree of that chat's own short-lived hook processes    [child-process]
 *   - a node process whose command line cannot be read                    [child-unreadable]
 *
 * One process listing per guard (= per pass), shared by all chats checked with it: about 55 Claude processes run on the real machine, so the listing is one
 * hidden PowerShell call for the whole pass; `fresh: true` (right before a stop) lists again. Only pids, parent pids, names and three flags are kept: a command
 * line is read for the flags and the conversation ids and is never stored, logged or printed.
 *
 * Test seams: makeBusyGuard(ctx, {listTree, now, platform, readdirFn}); treeFromProcs(procs) builds a tree of claude pids only (no children) from proc.mjs's list.
 */

import { execFile } from 'node:child_process';
import { statSync, readdirSync, openSync, readSync, closeSync, fstatSync } from 'node:fs';
import { join, dirname, basename } from 'node:path';

export const SUBAGENT_RECENT_MS = 5 * 60 * 1000;
export const TOOL_TAIL_BYTES = 4 * 1024 * 1024;
const END_MARK = 'ok-end';
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const ID_FLAG = new RegExp(`--(?:resume|session-id)(?:=|\\s+)["']?(${UUID})`, 'gi');
const MCP_RE = /mcp|modelcontextprotocol/i;                    // an MCP server's command line (npx @x/foo-mcp, node server-mcp.js, ...)
const HOOK_RE = /rc-turn-end|--from-hook|plugins[\\/]+cache/i;  // the session-sync hook and the other plugin hooks the app runs around a turn

const SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  `Get-CimInstance -ClassName Win32_Process | ForEach-Object { 'P' + [char]9 + [string]$_.ProcessId + [char]9 + [string]$_.ParentProcessId + [char]9 + [string]$_.Name + [char]9 + (([string]$_.CommandLine) -replace '[\\t\\r\\n]', ' ') }`,
  `'${END_MARK}'`,
].join('; ');

/** A tree: {procs: Map<pid, {pid, ppid, name, mcp, hook, noCmd}>, kids: Map<ppid, pid[]>, claude: Map<cliId, pid[]>}. */
function emptyTree() { return { procs: new Map(), kids: new Map(), claude: new Map() }; }

/**
 * Parse the listing: lines `P<tab>pid<tab>ppid<tab>name<tab>cmdline`, then the end mark. null when it is not complete and readable, or when a claude.exe has no
 * readable command line (it could be the chat's own). The command line is dropped after the flags and ids are taken from it.
 */
export function parseTree(stdout) {
  const lines = String(stdout ?? '').split(/\r?\n/).map((l) => l.trimEnd()).filter((l) => l !== '');
  if (lines[lines.length - 1] !== END_MARK) return null;
  const t = emptyTree();
  for (const l of lines.slice(0, -1)) {
    const m = /^P\t(\d+)\t(\d+)\t([^\t]*)(?:\t([\s\S]*))?$/.exec(l);
    if (!m || !m[3]) return null;
    const pid = Number(m[1]); const ppid = Number(m[2]);
    const name = m[3].toLowerCase().replace(/\.exe$/, '');
    const cmd = m[4] ?? '';
    const noCmd = !cmd.trim();
    if (name === 'claude') {
      if (noCmd) return null;
      ID_FLAG.lastIndex = 0;
      for (let x = ID_FLAG.exec(cmd); x; x = ID_FLAG.exec(cmd)) { const id = x[1].toLowerCase(); (t.claude.get(id) ?? t.claude.set(id, []).get(id)).push(pid); }
    }
    t.procs.set(pid, { pid, ppid, name, mcp: !noCmd && MCP_RE.test(cmd), hook: !noCmd && HOOK_RE.test(cmd), noCmd });
    (t.kids.get(ppid) ?? t.kids.set(ppid, []).get(ppid)).push(pid);
  }
  return t;
}

/** Test seam and fallback: a tree with only the claude pids (proc.mjs's [{pid, ids}]) and no children. null when the list is null. */
export function treeFromProcs(list) {
  if (!Array.isArray(list)) return null;
  const t = emptyTree();
  for (const p of list) {
    t.procs.set(p.pid, { pid: p.pid, ppid: 0, name: 'claude', mcp: false, hook: false, noCmd: false });
    for (const id of p.ids ?? []) { const k = String(id).toLowerCase(); (t.claude.get(k) ?? t.claude.set(k, []).get(k)).push(p.pid); }
  }
  return t;
}

/** One hidden PowerShell listing of every process. Windows only; null elsewhere, on an error or a timeout. Test seam: o.execFileFn. */
export function listTreeReal(o = {}) {
  if ((o.platform ?? process.platform) !== 'win32') return Promise.resolve(null);
  const run = o.execFileFn ?? execFile;
  return new Promise((resolve) => {
    try {
      run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', SCRIPT],
        { windowsHide: true, timeout: o.timeoutMs ?? 20000, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 },
        (err, stdout) => resolve(err ? null : parseTree(stdout)));
    } catch { resolve(null); }
  });
}

const BUSY_NAME = /^(?:bash|sh|powershell|pwsh|cmd|python[\d.]*w?|node)$/;

/** A descendant of one of the chat's claude pids that counts as background work: {name, pid} or null. `unreadable` = a node whose command line could not be read. */
function backgroundChild(tree, rootPids, ownTurnEnd) {
  const seen = new Set(rootPids);
  const stack = [...rootPids];
  while (stack.length) {
    const cur = stack.pop();
    for (const kid of tree.kids.get(cur) ?? []) {
      if (seen.has(kid)) continue;
      seen.add(kid);
      const p = tree.procs.get(kid);
      if (!p) continue;
      if (p.mcp) continue;                       // an MCP server and everything it started is not background work
      if (ownTurnEnd && p.hook) continue;        // the chat's own hook, running right now around this turn end
      if (BUSY_NAME.test(p.name)) {
        if (p.name === 'node' && p.noCmd) return { name: p.name, pid: kid, unreadable: true };   // cannot tell it from an MCP server or a hook
        return { name: p.name, pid: kid };
      }
      stack.push(kid);
    }
  }
  return null;
}

/** The newest helper transcript's age in ms, null when there is none; throws on a listing error other than "no such folder". */
function newestSubagentAge(transcript, now, readdir = readdirSync) {
  const dir = join(dirname(transcript), basename(transcript).replace(/\.jsonl$/i, ''), 'subagents');
  let names;
  try { names = readdir(dir); } catch (e) { if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') return null; throw e; }
  let newest = null;
  for (const n of names) {
    if (!/\.jsonl$/i.test(n)) continue;
    let st; try { st = statSync(join(dir, n)); } catch (e) { if (e?.code === 'ENOENT') continue; throw e; }
    const age = now - st.mtimeMs;
    if (newest === null || age < newest) newest = age;
  }
  return newest;
}

/** Is a tool call in the tail of the transcript still without its result? (Helper turns, isSidechain, are not the chat's own.) Throws when the file cannot be read. */
export function hasOpenToolUse(transcript, tailBytes = TOOL_TAIL_BYTES) {
  const fd = openSync(transcript, 'r');
  let text;
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - tailBytes);
    const buf = Buffer.alloc(size - start);
    let got = 0;
    while (got < buf.length) { const n = readSync(fd, buf, got, buf.length - got, start + got); if (n <= 0) break; got += n; }
    text = buf.toString('utf8', 0, got);
    if (start > 0) { const nl = text.indexOf('\n'); text = nl < 0 ? '' : text.slice(nl + 1); }   // the first line of a tail is cut
  } finally { closeSync(fd); }
  const open = new Set();
  for (const line of text.split('\n')) {
    if (!line.includes('tool_use') && !line.includes('tool_result')) continue;
    let o; try { o = JSON.parse(line); } catch { continue; }
    if (!o || o.isSidechain === true) continue;
    const content = o.message?.content;
    if (!Array.isArray(content)) continue;
    for (const b of content) {
      if (b?.type === 'tool_use' && typeof b.id === 'string') open.add(b.id);
      else if (b?.type === 'tool_result' && typeof b.tool_use_id === 'string') open.delete(b.tool_use_id);
    }
  }
  return open.size > 0;
}

/**
 * @param {object} ctx
 * @param {{listTree?:Function, now?:number|(()=>number), platform?:string}} o  listTree: async () => tree | null (the seam; default: one PowerShell listing)
 * @returns {{check:(chat:{cliSessionId:string, transcript:string}, c?:{ownTurnEnd?:boolean, fresh?:boolean})=>Promise<{busy:boolean, reason:string|null, detail?:string}>, listings:()=>number}}
 */
export function makeBusyGuard(ctx, o = {}) {
  const listTree = o.listTree ?? (() => listTreeReal({ platform: o.platform ?? ctx?.platform }));
  const nowMs = () => (typeof o.now === 'function' ? o.now() : (o.now ?? ctx?.now?.() ?? Date.now()));
  let memo = null; let listings = 0;
  const tree = (fresh) => {
    if (!memo || fresh) { listings++; memo = Promise.resolve().then(() => listTree()).catch(() => null); }
    return memo;
  };
  const busy = (reason, detail) => ({ busy: true, reason, ...(detail ? { detail } : {}) });
  async function check({ cliSessionId, transcript }, c = {}) {
    try {
      const cli = String(cliSessionId ?? '').toLowerCase();
      if (!cli || !transcript) return busy('transcript-unreadable');
      try { statSync(transcript); } catch { return busy('transcript-unreadable'); }
      let age;
      try { age = newestSubagentAge(transcript, nowMs(), o.readdirFn); } catch { return busy('subagents-unreadable'); }
      if (age !== null && age < SUBAGENT_RECENT_MS) return busy('subagent-recent');
      let open;
      try { open = hasOpenToolUse(transcript); } catch { return busy('transcript-unreadable'); }
      if (open) return busy('open-tool-use');
      const t = await tree(c.fresh === true);
      if (!t) return busy('unknown-processes');
      const roots = t.claude.get(cli) ?? [];
      const ch = backgroundChild(t, roots, c.ownTurnEnd === true);
      if (ch) return busy(ch.unreadable ? 'child-unreadable' : 'child-process', `${ch.name} pid ${ch.pid}`);
      return { busy: false, reason: null };
    } catch { return busy('error'); }
  }
  return { check, listings: () => listings };
}
