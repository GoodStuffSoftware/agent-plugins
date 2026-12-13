#!/usr/bin/env node
/**
 * artifact-hook.mjs - the two hook commands of the artifact share (artifacts.mjs). A separate, small entry point on purpose: they run
 * in every session (the wake on every prompt), and cli.mjs loads the whole sync engine first.
 *
 *   node artifact-hook.mjs capture   PostToolUse, matcher "Artifact": queue a newly published artifact. Prints nothing.
 *   node artifact-hook.mjs wake      UserPromptSubmit: tell ONE session to share when a browser reachable from its account can send or accept
 *                                    an entry (entries 2+ minutes old, once per 30 minutes per account). Prints nothing otherwise.
 *   node artifact-hook.mjs restore   UserPromptSubmit (0.5.22, accounts/connrestore.mjs): tell ONE interactive session to run the restore-connectors skill when
 *                                    the app's account lacks connectors the other account has and the session can act on it (once per switch (0.5.23), claim
 *                                    30 minutes per account). Level 0 (no import, three stats): a switched-off feature, or the accounts/restore-due.json marker the last "nothing to do" decision left (level, parked). Prints nothing otherwise.
 *                                    0.5.24: the same command also asks an interactive session, once per switch, to check its connectors (session_connectors_status,
 *                                    reconnect failed ones; accounts/connrestore.mjs reconnectCheck) when it started before the switch or within 10 minutes after it;
 *                                    `connectorParity.reconnectAfterSwitch` false turns that off. Both due: one combined instruction. Level 0: switch-history.json and one marker stat.
 *                                    0.5.26: the first interactive session after a switch is told once to run the `after-switch` skill instead (restore-due.mjs
 *                                    claimAfterSwitchNudge; level 0: switch-history.json and a few stats); that session gets no restore or reconnect text on that prompt.
 *
 * Any error: exit 0 with no output, so a prompt or a tool call is never broken by this.
 */

import { appendFileSync, mkdirSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { STATE_DIR, loadConfig } from './config.mjs';
import { restoreQuiet, reconnectQuiet, afterSwitchQuiet, claimAfterSwitchNudge, nudgedSessionFinished, noteAfterSwitchSkip, afterSwitchInstruction } from './accounts/restore-due.mjs';
import { isReconnectPrompt } from './accounts/rcquiet.mjs';
import { QUEUE_DIR, entryFromHook, isNewArtifact, enqueue, wake, featureOn, activeAccount, interactiveSessionFor } from './artifacts.mjs';

const mode = process.argv[2];

function log(line) {
  try { mkdirSync(STATE_DIR, { recursive: true }); appendFileSync(join(STATE_DIR, 'sync.log'), `${new Date().toISOString()}  ${line}\n`); } catch { /* ignore */ }
}

/**
 * 0.6.0: the role of this session for session-sync notices ('legacy' | 'home' | 'other', home/state.mjs modeFor). Loaded on demand: the quiet level 0
 * paths of the restore hook import nothing. A failure counts as 'legacy' (the old behaviour), never as silence.
 */
async function modeOf(sid, cfg) {
  try { return (await import('./home/state.mjs')).modeFor({ acc: join(STATE_DIR, 'accounts') }, sid, cfg).mode; } catch { return 'legacy'; }
}

/**
 * The hook payload from stdin. Read as a stream, not with readFileSync(0): on macOS a pipe whose data has not arrived yet makes the
 * synchronous read throw EAGAIN, which here would silently drop the payload (a CI run lost one of nine concurrent captures that way).
 * A 3 s timer keeps a runner that never closes stdin from holding the prompt.
 */
async function readInput() {
  if (process.stdin.isTTY) return {};
  try {
    const text = await new Promise((resolve) => {
      const chunks = [];
      const done = () => resolve(Buffer.concat(chunks).toString('utf8'));
      const timer = setTimeout(done, 3000);
      process.stdin.on('data', (c) => chunks.push(c));
      process.stdin.on('end', () => { clearTimeout(timer); done(); });
      process.stdin.on('error', () => { clearTimeout(timer); done(); });
    });
    const j = JSON.parse(text || '{}');
    return j && typeof j === 'object' ? j : {};
  } catch { return {}; }
}

try {
  const input = await readInput();
  // 0.10.0: a Remote Control reconnect message (accounts/rcquiet.mjs) is none of this hook's business: no notice, no claim, no marker is spent on it
  if (mode !== 'capture' && isReconnectPrompt(input.prompt)) process.exit(0);
  if (mode === 'capture') {
    // Cheapest checks first: the matcher already limits this to the Artifact tool, and only a publish without a url is new.
    if (input.tool_name === 'Artifact' && isNewArtifact(input.tool_input)) {
      const cfg = loadConfig();
      if (featureOn(cfg)) {
        const entry = entryFromHook(input, { ownerAccount: await activeAccount() });
        if (entry) {
          const r = enqueue(QUEUE_DIR, entry);
          if (r.added) log(`artifact-share: queued ${entry.id} (owner ${entry.ownerAccount ? entry.ownerAccount.slice(0, 8) : 'unknown'})`);
        }
      }
    }
  } else if (mode === 'restore') {
    // 0.5.22: the connector restore wake. Its own modules load only here; with every account level it is one small read.
    const prompt = String(input.prompt ?? '').trim();
    const sid = typeof input.session_id === 'string' ? input.session_id : '';
    // Level 0: nothing is imported or read before these exits. A switched-off feature, then the marker the last "nothing to do" decision left
    // (accounts/restore-due.json: same stat signature of the three files it read; level, parked and backoff accounts all land here).
    // 0.5.24: the post-switch connector check (reconnect) rides the same hook; its level 0 is two small reads (switch-history.json and the session's marker file), no imports.
    const acc = join(STATE_DIR, 'accounts');
    const cp = prompt && sid && !prompt.startsWith('/') ? loadConfig().connectorParity : null;
    if (cp && cp.enabled !== false) {
      // 0.5.26: a session that was nudged and ran the after-switch skill (marked done) has had its connector check and restore handoff from the skill
      const finished = nudgedSessionFinished(acc, sid);
      const restoreDue = !finished && !restoreQuiet(acc);
      const reconnectDue = !finished && cp.reconnectAfterSwitch !== false && !reconnectQuiet(acc, sid);
      // 0.5.26: the once-per-switch nudge to run the after-switch skill. Level 0: switch-history.json and two stats. Only an interactive session takes the claim.
      const nudgeDue = cp.reconnectAfterSwitch !== false && !afterSwitchQuiet(acc, Date.now(), sid);
      // 0.6.0: a session that is not the session-sync chat gets no nudge and no restore handoff (those are the home's); its connector check is the silent one
      const silent = (restoreDue || reconnectDue || nudgeDue) && (await modeOf(sid, loadConfig())) === 'other';
      if (restoreDue || reconnectDue || nudgeDue) {
        // 0.5.26: the nudge decision comes first and imports nothing heavy; a session that can never take it leaves a memo (level 0 from its next prompt on)
        let nudge = '';
        if (nudgeDue && !silent) {
          try {
            const active = await activeAccount();
            const interactive = active ? await interactiveSessionFor(active, sid) : null;
            if (active && !interactive) noteAfterSwitchSkip(acc, sid);
            else if (active && claimAfterSwitchNudge(acc, Date.now(), sid)) { nudge = afterSwitchInstruction(sid); log(`after-switch: skill nudge given to session ${sid.slice(0, 8)}`); }
          } catch (e) { log(`after-switch nudge failed: ${e?.message || e}`); }
        }
        // The nudged session gets only the nudge: the skill does the connector check and the restore handoff itself. Their markers are NOT spent here, so a
        // session that never runs the skill still gets them on its next prompt (the nudge claim is spent for the switch, so it is not repeated).
        let text = nudge;
        if (!nudge && ((restoreDue && !silent) || reconnectDue)) {
          const { makeCtx } = await import('./accounts/state.mjs');
          const { restoreWake, reconnectCheck, combineInstructions } = await import('./accounts/connrestore.mjs');
          const ctx = makeCtx();
          const cfg = loadConfig();
          let rc = { act: false };
          if (reconnectDue) { try { rc = await reconnectCheck({ ctx, cfg, sessionKey: sid, silent, transcript: typeof input.transcript_path === 'string' ? input.transcript_path : undefined }); } catch (e) { log(`connector-reconnect failed: ${e?.message || e}`); } }
          let d = { act: false };
          // a restore failure must not swallow the connector check whose marker is already spent
          if (restoreDue && !silent) { try { d = await restoreWake({ ctx, cfg, sessionKey: sid, sessionCheck: (active) => interactiveSessionFor(active, sid) }); } catch (e) { log(`connector-restore failed: ${e?.message || e}`); } }
          if (rc.act) log(`connector-reconnect: instruction given to session ${sid.slice(0, 8)}`);
          if (d.act) log(`connector-restore: instruction given to session ${sid.slice(0, 8)} for ${d.due.length} connector(s)`);
          text = rc.act && d.act ? combineInstructions(rc.text, d.text) : rc.act ? rc.text : d.act ? d.text : '';
        }
        if (text) { try { writeSync(1, `${JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: text } })}\n`); } catch { /* no stdout */ } }
      }
    }
  } else if (mode === 'crossorg') {
    // 0.5.28: first prompt after an account switch. 'off' exits before any file is read.
    const prompt = String(input.prompt ?? '').trim();
    const sid = typeof input.session_id === 'string' ? input.session_id : '';
    const transcript = typeof input.transcript_path === 'string' ? input.transcript_path : '';
    const cfg = prompt && sid && transcript && !prompt.startsWith('/') ? loadConfig() : null;
    if (cfg && cfg.crossOrg.prompt !== 'off') {
      const { crossOrgCheck } = await import('./accounts/crossorg.mjs');
      // block only a prompt the user can send again: a session the app does not list as interactive (headless, -p, resume) is warned instead
      let promptMode = cfg.crossOrg.prompt;
      if (promptMode === 'block') { try { const active = await activeAccount(); if (!active || !(await interactiveSessionFor(active, sid))) promptMode = 'warn'; } catch { promptMode = 'warn'; } }
      const out = await crossOrgCheck({ acc: join(STATE_DIR, 'accounts'), sid, transcript, mode: promptMode, emails: cfg.artifactShare?.emails ?? {}, home: homedir() });
      if (out) {
        log(`cross-org: ${out.decision === 'block' ? 'blocked' : 'warned'} session ${sid.slice(0, 8)}`);
        try { writeSync(1, `${JSON.stringify(out)}\n`); } catch { /* no stdout */ }
      }
    }
  } else if (mode === 'wake') {
    const prompt = String(input.prompt ?? '').trim();
    const sid = typeof input.session_id === 'string' ? input.session_id : '';
    // 0.6.0: only the session-sync chat is told about artifacts; any other session says nothing (home.routing false: every session, as before)
    const cfgW = prompt && sid && !prompt.startsWith('/') ? loadConfig() : null;
    if (cfgW && (await modeOf(sid, cfgW)) !== 'other') {
      const d = await wake({ cfg: cfgW, sessionKey: sid, sessionCheck: (active) => interactiveSessionFor(active, sid) });
      if (d.act) {
        log(`artifact-share: instruction given to session ${String(input.session_id ?? '').slice(0, 8)} for ${d.due.length} artifact(s)`);
        try { writeSync(1, `${JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: d.text } })}\n`); } catch { /* no stdout */ }
      }
    }
  }
} catch (e) { log(`artifact-share ${mode} failed: ${e?.message || e}`); }
process.exit(0);
