# 0001: keep another account's Remote Control sessions detached by projection

Status: accepted (session-sync 0.9.0)

## Context

A Code-tab session started from claude.ai or the phone under account A has a live `remoteControlSpawn` (no `detachedAt`) and `cse_` ids in `bridgeSessionIds`. session-sync hard-links every `local_*.json` across the account folders, so account B's folder holds the same live spawn.

After a switch to B, resuming that session adopts a lease because the spawn is live. About 3 seconds later a reconcile sees that B's serve intent is not on and stops the session. `remote-control.log` shows `stopping session (policy)`. This was checked against app 18.35363.2.

The app reads session records only at store init (startup or a switch), keeps them in memory and never reads them again. It saves with tmp+rename, which breaks a hard link. So the copy in B's folder at the moment B loads decides the outcome. An edit made before the load wins; one made after is lost.

Until 0.9.0 the fix (0.5.9) set `detachedAt` in place and only while the app was stopped. A switch therefore needed a quit from the tray.

## Decision

For a session whose live spawn belongs to account X, every copy in a folder of another account Y is kept as a projection:

- it has its own inode, not a hard link of X's copy;
- `remoteControlSpawn.detachedAt` is set to one fixed value per session and spawn, kept in the ledger `accounts/rc-spawn-proj.json`;
- the foreign `cse_` ids that 0.5.9 would remove for Y are removed.

X's own copies are never edited by a projection. The waiter's live pass and the full pass both keep the projection current after every save, so B's copy is already detached when B loads. Ownership belongs to the spawn: the account that holds the live spawn keeps it, and the others see it detached. 0.5.9 and the projection share one ownership rule.

## Rejected options

1. **Edit in the sign-in window** between the app's flush and its re-read. The window is milliseconds. The waiter learns of a switch from `config.json` plus a 2 second debounce, so it is too slow by orders of magnitude.
2. **Live route through the app or a session tool.** `set_remote_control` refuses sessions started from another device, and `detach_session` only moves a sidebar row. The app never re-reads a record it holds, so there is nothing to call.
3. **Turn serve on for the second account.** It needs no edit, but it is a security setting that lets that account's claude.ai drive this computer, and reattaching to A's `cse_` ids from B may still fail. That is the user's decision, not the plugin's.
4. **Detach in place everywhere while the app runs** (one shared inode). rectify relinks B to A's newer inode after every A save, and a detached shared inode would detach A's own session at its next load. It breaks the owner.
5. **Pre-switch hook.** Nothing runs before a switch and the app gives no signal. Projection makes one unnecessary.

## Consequences

- A projected group has two inodes (the owner's class and the projection class) instead of one. Copies are kept in sync by content per class, not by inode.
- A session mid-turn on the phone under A is untouched, because A's copy is never edited.
- If the ledger is lost, a projected copy that wins is read as a real detach and reaches the owner. That is the same end state as 0.5.9 after a quit, so the failure is safe.
- A session the new account already loaded with a live spawn before this release cannot be fixed live. It is fixed at the next switch away and back, or at the next quit.
- A full pass no longer detaches the owner's spawn. The owner keeps its live spawn, a change from 0.5.9.
- A session whose owner cannot be dated is not projected and is reported as undated.
- A projected group whose plan cannot be made (the newest copy is unreadable or too large, the spawn has no id, the owner the ledger names is still in the group and cannot be dated, the record does not round trip) is held and owed. The pass leaves every copy as it is and tries again later. When that owner has left the group, the accounts that remain are all foreign to the spawn and keep their projections, so the group is not held for good. It never falls back to plain linking, which would relink across the two classes: the owner's free copy onto the projection's inode, or the projection onto the owner's live one.

## How to reverse

Run `config rcRestore.spawnFix off`. Projection stops, and the full pass does not repair either. Or revert the 0.9.0 change. Projected copies are ordinary records; the next plain rectify relinks them.
