/**
 * cliflags.mjs - which flags each `accounts` subcommand takes. A flag that is not listed is refused (exit 2) before anything runs, and
 * `--help` / `-h` prints the usage line and does nothing else: a typed flag must never turn into a real run (0.14.1).
 * The internal helpers launch-detached, golive-run and rc-turn-end-run are not listed: the plugin builds their arguments itself.
 */
const T = {
  ready: ['--to --live --checkpoint --no-fix --no-hold', '[--to <acct>] [--live] [--checkpoint] [--no-fix] [--no-hold]'],
  status: ['--all --remote --live', '[--all] [--remote] [--live]'],
  answer: ['', 'yes|no'],
  link: ['--now --from-hook', '[--now]'],
  rectify: ['--from-hook --dry-run --no-remote', '[--dry-run] [--no-remote]'],
  unlink: ['--when-app-exits', '[--when-app-exits]'],
  rollback: ['--exact --dry-run', '[--exact] [--dry-run]'],
  'go-live': ['--yes --no-relaunch --quit-app', '[--yes] [--no-relaunch] [--quit-app]'],
  'rc-repair': ['--stop-cli --at-turn-end --dry-run --force --verify', '<id> [--stop-cli | --at-turn-end] [--dry-run] [--force] [--verify]'],
  'rc-sweep': ['--before --dry-run', '[--before <iso>] [--dry-run]'],
  'rc-trim': ['--dry-run --id', '[--dry-run] [--id <id>]'],
  'rc-identity': ['--to --apply --days', '[--to <acct>] [--apply] [--days <n>]'],
  'rc-spawn-fix': ['--dry-run', '[--dry-run]'],
  'rc-restore': ['--if-app-stopped --live --all --dry-run', '--if-app-stopped | install-logon-task | uninstall-logon-task | --live [--all] [--dry-run]'],
  'connector-check': ['--since --dry-run --background', '[--since <iso>] [--dry-run] [--background]'],
  connectors: ['--backfill --restore-plan --to', '[--backfill] | --restore-plan [--to <acct>]'],
  'connector-add-web': ['--to --all', '<name> | --all [--to <acct>]'],
  'connector-waive': ['--account --reason --remove --list', '<name|url> [--account <acct>] [--reason <text>] | --remove <name|url> | --list'],
  'connector-approve': ['--account --org-name --provider --standing --no-standing --list --remove', '[--account <acct>] [--standing | --no-standing] [--org-name <name>] [--provider <name>=<email>] | --list | --remove'],
  'connector-stale': ['--days --all', '[--days <n>] [--all]'],
  'cli-profile': ['', 'add <folder> | remove <folder> | list | check'],
  'cli-identity': ['--profile --dry-run', 'status | capture [--profile <folder>] | align [--dry-run]'],
  'after-switch': ['--done --apply --session', '[--apply] [--session <cliId>] [--done]'],
  'bus-failures': ['--since', '[--since <iso>]'],
  plugins: ['--dry-run --account', '[mirror [--dry-run] | restore <plugin> [--account <id>]]'],
  'local-entry': ['--dry-run', 'add <name> <https url> | remove <name> | list | apply [--dry-run] | off'],
  wait: ['--reason', '[--reason <why>]'],
};

/** Subcommands that take no positional word: only these flags, each exact, and the word after a value flag. A stray word or `--id=x` would otherwise run the real thing. */
const STRICT = { 'rc-trim': ['--id'] };

/** null = run it; else { code: 0 (help) | 2 (unknown flag or stray word), text }. A subcommand that is not listed is left to the dispatcher. */
export function checkFlags(sub, args) {
  if (!Object.hasOwn(T, sub)) return null;
  const [flags, synopsis] = T[sub];
  const usage = `Usage: accounts ${sub} ${synopsis} [--json]`;
  if (args.includes('--help') || args.includes('-h')) return { code: 0, text: usage };
  const known = new Set([...flags.split(' ').filter(Boolean), '--json']);
  const bad = args.find((a) => a.startsWith('-') && !known.has(a.split('=')[0]));
  if (bad !== undefined) return { code: 2, text: `accounts ${sub}: unknown flag ${bad.split('=')[0]}\n${usage}` };
  if (!Object.hasOwn(STRICT, sub)) return null;
  const stray = args.find((a, i) => !known.has(a) && !STRICT[sub].includes(args[i - 1]));
  return stray === undefined ? null : { code: 2, text: `accounts ${sub}: unexpected argument ${stray}\n${usage}` };
}
