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

/** Flags whose next word is their value. Every other flag is a switch. */
const VALUE = {
  ready: '--to', 'rc-sweep': '--before', 'rc-trim': '--id', 'rc-identity': '--to --days', 'connector-check': '--since', connectors: '--to',
  'connector-add-web': '--to', 'connector-waive': '--account --reason --remove', 'connector-approve': '--account --org-name --provider',
  'connector-stale': '--days', 'cli-identity': '--profile', 'after-switch': '--session', 'bus-failures': '--since', plugins: '--account', wait: '--reason',
};

/**
 * The only flags that may also be written `--flag=value`: the dispatcher reads that form for these. It matches every other flag as an exact word, so
 * `--dry-run=true` would not be seen and the real command would run.
 */
const EQUALS = { ready: '--to', 'connector-waive': '--account --reason --remove', 'connector-approve': '--account --org-name --provider' };

/** How many words that are neither a flag nor a flag's value a subcommand takes (none when not listed). A stray word would otherwise run the real thing. */
const WORDS = {
  answer: 1, 'rc-repair': 1, 'rc-restore': 1, 'connector-add-web': 1, 'connector-waive': 1, 'cli-profile': 2, 'cli-identity': 1, plugins: 2, 'local-entry': 3,
};

/** Helpers the plugin starts itself: their arguments are not checked, but `--help` must not run them. */
const INTERNAL = ['launch-detached', 'golive-run', 'rc-turn-end-run'];

const words = (s) => new Set((s ?? '').split(' ').filter(Boolean));

/** null = run it; else { code: 0 (help) | 2 (unknown flag, `=value` on a switch or stray word), text }. A subcommand that is not listed is left to the dispatcher. */
export function checkFlags(sub, args) {
  const help = args.includes('--help') || args.includes('-h');
  if (!Object.hasOwn(T, sub)) return help && INTERNAL.includes(sub) ? { code: 0, text: `Usage: accounts ${sub} (internal helper; nothing was run)` } : null;
  const [flags, synopsis] = T[sub];
  const usage = `Usage: accounts ${sub} ${synopsis} [--json]`;
  if (help) return { code: 0, text: usage };
  const refuse = (why) => ({ code: 2, text: `accounts ${sub}: ${why}\n${usage}` });
  const known = new Set([...words(flags), '--json']);
  const value = words(VALUE[sub]);
  const equals = words(EQUALS[sub]);
  let taken = 0;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('-')) {
      const name = a.split('=')[0];
      if (!known.has(name)) return refuse(`unknown flag ${name}`);
      if (name !== a && !equals.has(name)) return refuse(value.has(name) ? `write ${name} <value>, not ${name}=<value>` : `${name} takes no =value`);
    } else if (!value.has(args[i - 1]) && ++taken > (WORDS[sub] ?? 0)) return refuse(`unexpected argument ${a}`);
  }
  return null;
}
