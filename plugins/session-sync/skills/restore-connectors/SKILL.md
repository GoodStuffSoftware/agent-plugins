---
description: Add the connectors an account is missing after (or before) an account switch, by driving the desktop app's built-in browser pane signed in as the target account, then check the result and report which sessions still need a click. Use when `accounts ready` shows the connectors-missing NO-GO or a `restore` key, when a session-sync notice says connectors are missing on the active account, or the user asks to restore or add connectors for the other account.
---

# Restore missing connectors on the target account

Connectors (Gmail, Drive, the Deckhand bus and so on) live on the claude.ai account and organization, not on the machine. After a switch to an account that lacks one, scheduled tasks and sessions run without it. session-sync computes the work list; this skill is the procedure that adds the connectors in a browser signed in as that account. The plugin itself calls no claude.ai API and drives no browser.

In the home chat (0.6.0) this skill runs in the session-sync chat, called by the `home` skill; other sessions do not get the restore notice.

## Rules (read first)

- **Drive the UI only.** Never call claude.ai APIs (fetch, curl, scripts) with the user's cookies or tokens. Never read the page's network log, request headers, cookies, local storage or tokens: they hold credentials and would land in your notes. Read visible page text and console errors only.
- **No windows, and never launch Chrome.** Use only the Claude desktop app's built-in pane (tools named `mcp__Claude_Browser__*`). Do not start Chrome or open a window. Reuse one pane tab and close it when done. Do not use `claude-in-chrome` or `computer-use` tools at all, for any reason.
- **Claude in Chrome never touches claude.ai Settings, Customize or Plugins pages.** Not for this job, not as a fallback. If the pane cannot be used, go to the manual fallback at the end.
- **Never enter a password or a one-time code.** Never solve a CAPTCHA.
- **Only Connect or Add.** The one other button you may press is **Continue**, inside the Add custom connector dialog. Never press Disconnect, Remove, Delete, or edit a connector's tool permissions or any other setting. Never touch payment, plan, upgrade, invite or admin screens.
- **Print only the connector name and url.** No uuids, headers, tokens or cookies, in output, logs or notes. A url that contains `<redacted>` (or is null) is never typed anywhere; it is not a real address.
- **Who runs what.** The main session runs steps 1, 2 and 4: it reads the plan, asks the user once, hands the work to ONE background browser subagent (`agent-companion:ac-browser` when it exists; otherwise any subagent that has the `mcp__Claude_Browser__*` tools) and verifies. The subagent does step 3 only. Do not start a second subagent. The subagent does not see this file: paste the whole Rules section above and the hard stops from step 3 into its brief, word for word, together with the data in step 3.

Every command uses this prefix (`--json` prints an object):

```bash
node "${CLAUDE_PLUGIN_ROOT}/lib/cli.mjs" accounts <command>
```

**One reminder per switch (0.5.23).** The session-sync wake notice that sends you here comes once per account per switch: a repeat would cost a turn on an account near its usage limit for work only the user can finish (the sign-ins). It does not come back after 30 minutes, 1 hour or 2 hours, and a change in the account's connector set does not bring it back; only a newer switch to the account does. `accounts ready` and `accounts status` keep a WARN listing what is still missing, so if the user is busy, say it in one line and let them run this skill later by hand.

**Connector check first (0.5.24; gated 0.11.0).** The notice that sent you here asks for the session's connector check only when the plugin saw a reason, and then it names the suspect connectors with the reason codes. Check those (`session_connectors_status`, reconnect `failed` rows) first; it is a separate, small step and does not replace this skill. The notice also lists servers to leave alone: they were failing before the switch (for example a plugin server that fails at every app start), so a reconnect cannot help. Do not reconnect or report them. With no notice, no check is due. A reconnected connector the account lacks is still missing: that needs this skill.

## 1. Read the restore plan (main session)

```bash
node "${CLAUDE_PLUGIN_ROOT}/lib/cli.mjs" accounts connectors --restore-plan --json
```

Add `--to <account>` to plan for an account that is not signed in yet (for example before a switch). Read only. Fields: `target`, `email`, `org` (an 8 character id prefix, not a name), `known`, `reason`, `possible`, `browser` (`pane` or null), `parity`, `saved` (the answers saved for this account, or null: `approvedAt`, `standing`, `orgName`, `providers`), `items` (`name`, `url`, `urlHidden`, `getUrl`), `steps` (ordered text) and `hardStops`.

- `known` false: say the `reason` in one line and stop (no captured set to compare yet).
- `parity` true: nothing to restore; say so and stop.
- Waived connectors are already left out of `items`. To accept a gap for good, run `accounts connector-waive <name>` instead (undo with `--remove`).
- An item with `urlHidden` true or a null `url` has no address you may type (its URL held a secret). It can be added only if it is in the connector directory (search it from Settings > Connectors); if it is not, hand it to the user with its `getUrl` text. Never add it as a custom connector.

## 2. Ask once per switch (main session)

**Auto restore (0.6.0).** When config `connectorParity.autoRestore` is true (`config connectorParity.autoRestore true`, default false), skip the ask: run step 3 with the saved answers, or with the defaults of a first run (one org only, no provider account, which means stop at every provider consent screen). The hard stops in step 3 are unchanged and still go to the user. In the home chat this is how the `home` skill runs this skill.

**Standing approval skips the question.** When `saved.standing` is true, or `saved.approvedAt` is later than the last switch to this account, do not ask: run step 3 with the saved answers (`saved.orgName` is the org name, or "single" for single org only; `saved.providers` maps a provider to the account allowed at its consent screen, for example `google: <email>`). A provider with no saved account is "none: stop at every provider consent screen". The hard stops in step 3 still apply in full. A session-sync wake notice that says the user approved this switch means the same thing.

**First run (nothing saved, or the approval is older than the last switch):** ask once, as below. After the answer, save it so the next switch does not ask again:

```bash
node "${CLAUDE_PLUGIN_ROOT}/lib/cli.mjs" accounts connector-approve [--standing] [--org-name <name|single>] [--provider google=<email>]
```

Add `--standing` only when the user says "always" (or equivalent). Without it the approval covers this switch only. `connector-approve --list` shows what is saved; `connector-approve --remove` (with `--provider <name>` for one provider account) undoes it. Never save a provider account the user did not name.

Ask the user in chat, one question (when `web.available` is true, say the connectors are added by sign-in links, one click each, instead of the pane): "Add these N connectors (name list) to <email> (org <org>) in the app's browser pane? I stop at any password, code, payment, upgrade, admin prompt or account chooser and hand that step to you. Two answers I need with the yes: (a) if this account has more than one org, the org NAME to use; (b) the account to allow at a provider consent screen (for example the Google account for Gmail or Drive), which need not be <email>. With no provider account named, I stop at every provider consent screen."

A yes covers that list for this switch only; do not ask again for the same switch. A no: print the manual fallback (end of this file) and stop.

**CLI profile route (0.8.0), first.** The `web` object also has `profile`: the folder of a registered CLI profile (`accounts cli-profile list`) that is signed in as the target account, or null. When `web.available` is true and `profile` is set, the target does not have to be the account the CLI is signed in as: registering the profile is the consent, so this route needs no ask. Run `node "${CLAUDE_PLUGIN_ROOT}/lib/cli.mjs" accounts connector-add-web --all --to <account>` in a background Bash. It adds the items that have a usable url one at a time (never two `claude` children on one folder) and records each sign-in link while it waits. Read the pending links with `home check --json` (`connector-link` items, `item.link`) or `accounts connector-add-web` output. Hand the links, never open them yourself, to ONE background browser subagent (the same rules and hard stops as step 3, pasted word for word) that works only in the pane and finishes the provider consent; it takes several links in turn in one run. A link that needs a claude.ai session as the target account while the pane holds another account is a hard stop for that link: do not sign in or switch, hand it to the user (open the link in a browser signed in as `email`). Every other hard stop goes to the user too, gathered into one message for the run. Items the command refuses (hidden url) and any item still missing afterwards go to the pane route.

**Link route (0.5.25), ahead of the pane route.** The restore plan also carries a `web` object (`available`, `cliEmail`, `cliOrg`, `reason`). When `web.available` is true (the CLI is signed in as the target account), the same once-per-switch ask covers it: run `node "${CLAUDE_PLUGIN_ROOT}/lib/cli.mjs" accounts connector-add-web <name>` per item that has a usable url, in the background (one command per item; each prints a link, then waits for the add to finish). Give the user the links: one click each, in a browser signed in as `email`. Never open a link yourself and never run `claude mcp add --web` directly. Items the command refuses (hidden url) and any item still missing afterwards go to the pane route. When `web.available` is false, keep the pane route and say the `web.reason` in one line.

Use the pane only when `browser` is `pane` and the email the pane is signed in as equals `email`. If `browser` is null, or the pane email differs from `email` (compare after reading the pane's account menu in step 3), do not sign in, switch or add anything: print the manual fallback.

## 3. Add the connectors (background browser subagent)

Give the subagent: the full Rules section and the hard stops below (verbatim), `email`, the `org` id prefix plus the org NAME the user gave (or "single org only"), the provider account the user named (or "none: stop at every provider consent screen"), and `items` (name and url only; mark each item whose url is hidden or null). It works in the pane only.

1. Open `https://claude.ai` in one pane tab. Read the account menu (bottom-left): the email shown must equal `email`. Open the org switcher: it shows org names, not ids. With one org listed, use it. With more than one, use the org name the user gave; if none was given, or no listed name matches it, that is a hard stop. Never guess an org.
2. Open Settings > Connectors. It opens the Plugins page (there is no Browse connectors button). Note what is already connected; skip an item that is already there (by name or url).
3. For each item: search the connector directory for the name and press **Add** (directory route). If the name is not listed and the item has a usable url (not hidden, not null), open the **Add** dropdown and choose **Add custom connector**: enter Name (the item's name) and MCP server URL (the item's url), press **Continue**, then **Add**. If the name is not listed and the url is hidden or null, do not add a custom connector: report the item as handed to the user. Button labels can differ by app version; match by meaning, and tell the main session the labels you actually saw. Press only Connect, Add, Continue or Allow; never Disconnect, Remove, Delete or any settings control.
4. If a provider page (Google or another) opens for consent, continue only when all of these hold: it shows an already signed-in session, it shows exactly the provider account the user named (no account chooser), and it shows a plain Allow or Continue that you can read as being for exactly this connector. If no provider account was named, or you cannot confirm it from what the page shows, it is a hard stop.
5. Close the tab you opened.

**Hard stops.** Stop that step at once, do not retry, and hand it to the user with the step text:

- a password field
- a one-time or 2FA code request
- a CAPTCHA
- an account chooser (more than one account, or the target email absent)
- a provider consent screen whose account you cannot confirm as the one the user named, or that you cannot read as plainly this connector
- the pane signed out, or signed in as another account
- the org cannot be confirmed (more than one org listed and none named for you or matched by name)
- any payment, upgrade, plan or billing screen, any invite, and any "ask your admin" or owner-only prompt (a Team or Enterprise org may block custom connectors for non-owners)
- a Disconnect, Remove or Delete prompt, or any request to change a setting other than Connect or Add
- an item whose url is hidden or null and that is not in the directory
- any error page

The subagent reports per item only: name, url (or "hidden"), and one of added, already there, handed to user (which hard stop).

## 4. Verify and report (main session)

The new set shows in the app's log only after a session refreshes its connectors. Check once, and once more at most, a minute apart:

```bash
node "${CLAUDE_PLUGIN_ROOT}/lib/cli.mjs" accounts connectors --json
node "${CLAUDE_PLUGIN_ROOT}/lib/cli.mjs" accounts connectors --restore-plan --json
```

When the target's set has not moved yet (`eventAt` unchanged) after the second check, stop checking and say "added, verified after the next session refresh" rather than claiming parity. `parity` true is done. Then list sessions that still hold the old connector ids (connector-stale):

```bash
node "${CLAUDE_PLUGIN_ROOT}/lib/cli.mjs" accounts connector-stale --json
```

Each listed session needs one click in the app sidebar to pick up the new set (nothing is lost, no restart; an agent cannot open other sessions). Report in one block: connectors added, items handed to the user, stale sessions to click. Never ask the user to restart Claude.

## Local entries (0.5.22: nothing for you to do)

Some servers hold their own sign-in (for example `bus` and `grocery-run`). On a machine where they are configured (`accounts local-entry list`), session-sync adds them to Claude Code's user config by itself and keeps them from loading twice: while the signed-in account's connector set has the same URL, the local entry is held off (a `deniedMcpServers` mark in `~/.claude/settings.json`); when the account lacks it, the entry loads. The restore plan above still lists the account connector, because the account is where it belongs: once the account has it, the local entry is held off. Never add, remove or edit these entries by hand or with `claude mcp` from this skill, and never touch `permissions`. A local entry that needs its one-time sign-in is a WARN line in `accounts ready` and `accounts status`: tell the user to type `/mcp` in a new Code-tab session.

## Manual fallback (copy this to the user)

Built from the plan's `steps`; print them as a numbered list, with this frame:

1. In the Claude app (or a browser), open claude.ai and check the account menu shows `<email>`.
2. Pick org `<org>` in the org switcher (it shows names; use the one that belongs to this account).
3. Settings > Connectors.
4. For each connector in the plan: search the connector directory for the name, press Add, and allow access with the provider account you choose; if it is not listed and the plan shows a url, open the Add dropdown, Add custom connector, enter the Name and the MCP server URL, Continue, then Add. A connector whose url is hidden: copy the url from the other account's Settings > Connectors entry or from the service's own setup page.
5. Back in the session: run `accounts connectors --restore-plan` again (parity true means done), then click each session listed by `accounts connector-stale` once in the sidebar.

Stop at any password, code or account chooser: those are yours to enter.
