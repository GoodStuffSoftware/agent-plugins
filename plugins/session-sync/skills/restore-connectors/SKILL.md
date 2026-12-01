---
description: Add the connectors an account is missing after (or before) an account switch, by driving the desktop app's built-in browser pane signed in as the target account, then check the result and report which sessions still need a click. Use when `accounts ready` shows the connectors-missing NO-GO or a `restore` key, when a session-sync notice says connectors are missing on the active account, or the user asks to restore or add connectors for the other account.
---

# Restore missing connectors on the target account

Connectors (Gmail, Drive, the Deckhand bus and so on) live on the claude.ai account and organization, not on the machine. After a switch to an account that lacks one, scheduled tasks and sessions run without it. session-sync computes the work list; this skill is the procedure that adds the connectors in a browser signed in as that account. The plugin itself calls no claude.ai API and drives no browser.

## Rules (read first)

- **Drive the UI only.** Never call claude.ai APIs (fetch, curl, scripts) with the user's cookies or tokens. Reading the page's own network log is fine.
- **No windows, and never launch Chrome.** Use only the Claude desktop app's built-in pane (`mcp__Claude_Browser__*`). Do not start Chrome or open a window. Reuse one pane tab and close it when done.
- **Claude in Chrome never touches claude.ai Settings, Customize or Plugins pages.** Not for this job, not as a fallback. If the pane cannot be used, go to the manual fallback at the end.
- **Never enter a password or a one-time code.** Never solve a CAPTCHA.
- **Print only the connector name and url.** No uuids, headers, tokens or cookies, in output, logs or notes.
- **Who runs what.** The main session runs steps 1, 2 and 4: it reads the plan, asks the user once, hands the work to ONE background browser subagent (`agent-companion:ac-browser` when it exists; otherwise any subagent that has the browser tools) and verifies. The subagent does step 3 only. Do not start a second subagent.

Every command uses this prefix (`--json` prints an object):

```bash
node "${CLAUDE_PLUGIN_ROOT}/lib/cli.mjs" accounts <command>
```

## 1. Read the restore plan (main session)

```bash
node "${CLAUDE_PLUGIN_ROOT}/lib/cli.mjs" accounts connectors --restore-plan --json
```

Add `--to <account>` to plan for an account that is not signed in yet (for example before a switch). Read only. Fields: `target`, `email`, `org` (8 chars), `known`, `reason`, `possible`, `browser` (`pane` or null), `parity`, `items` (`name`, `url`), `steps` (ordered text) and `hardStops`.

- `known` false: say the `reason` in one line and stop (no captured set to compare yet).
- `parity` true: nothing to restore; say so and stop.
- Waived connectors are already left out of `items`. To accept a gap for good, run `accounts connector-waive <name>` instead (undo with `--remove`).

## 2. Ask once per switch (main session)

Ask the user in chat, one question: "Add these N connectors (name list) to <email> (org <org>) in the app's browser pane? I stop at any password, code or account chooser and hand that step to you." A yes covers that list for this switch only; do not ask again for the same switch. A no: print the manual fallback (end of this file) and stop.

Use the pane only when `browser` is `pane` and the email the pane is signed in as equals `email`. If `browser` is null, or the pane email differs from `email` (compare after reading the pane's account menu in step 3), do not sign in, switch or add anything: print the manual fallback.

## 3. Add the connectors (background browser subagent)

Give the subagent `email`, `org`, `items` and the hard stops below. It works in the pane only.

1. Open `https://claude.ai` in one pane tab. Read the account menu (bottom-left): the email must equal `email`. Open the org switcher: the org must be the plan's `org`. Anything else is a hard stop.
2. Open Settings > Connectors. Note what is already connected; skip an item that is already there (by name or url).
3. For each item: use **Browse connectors**, search the name, and **Connect** (directory route). If the name is not listed, use **Add custom connector** with the item's name and url, then **Add** and **Connect**. Button labels can differ by app version; match by meaning, and tell the main session the labels you actually saw.
4. If a provider page (Google or another) opens for consent, continue only when it shows an already signed-in session and a plain Allow or Continue that you can read as being for exactly this connector and the expected account. Otherwise it is a hard stop.
5. Close the tab you opened.

**Hard stops.** Stop that step at once, do not retry, and hand it to the user with the step text:

- a password field
- a one-time or 2FA code request
- a CAPTCHA
- an account chooser (more than one account, or the target email absent)
- a consent or OAuth screen you cannot read as plainly this connector
- the pane signed out, or signed in as another account
- the org cannot be confirmed
- any error page

The subagent reports per item only: name, url, and one of added, already there, handed to user (which hard stop).

## 4. Verify and report (main session)

The new set shows in the app's log only after a session refreshes its connectors, so give it a moment, then:

```bash
node "${CLAUDE_PLUGIN_ROOT}/lib/cli.mjs" accounts connectors --json
node "${CLAUDE_PLUGIN_ROOT}/lib/cli.mjs" accounts connectors --restore-plan --json
```

When the target's set has not moved yet (`eventAt` unchanged), say "added, verified after the next session refresh" rather than claiming parity. `parity` true is done. Then list sessions that still hold the old connector ids (connector-stale):

```bash
node "${CLAUDE_PLUGIN_ROOT}/lib/cli.mjs" accounts connector-stale --json
```

Each listed session needs one click in the app sidebar to pick up the new set (nothing is lost, no restart; an agent cannot open other sessions). Report in one block: connectors added, items handed to the user, stale sessions to click. Never ask the user to restart Claude.

## Manual fallback (copy this to the user)

Built from the plan's `steps`; print them as a numbered list, with this frame:

1. In the Claude app (or a browser), open claude.ai and check the account menu shows `<email>`.
2. Pick org `<org>` in the org switcher.
3. Settings > Connectors.
4. For each connector in the plan: Browse connectors, search the name, Connect and allow access for `<email>`; if it is not listed, Add custom connector, enter the name and the url, Add, Connect.
5. Back in the session: run `accounts connectors --restore-plan` again (parity true means done), then click each session listed by `accounts connector-stale` once in the sidebar.

Stop at any password, code or account chooser: those are yours to enter.
