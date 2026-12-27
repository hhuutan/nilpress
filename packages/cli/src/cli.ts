import { backupCommand, restoreBackupCommand } from './backup.ts'
import { benchCommand } from './bench.ts'
import { buildCommand } from './build.ts'
import { deployCommand } from './deploy.ts'
import { devCommand } from './dev.ts'
import { doctorCommand } from './doctor.ts'
import { configProblems, ProjectError, UsageError } from './errors.ts'
import {
  cachePurgeCommand,
  reconcileCommand,
  recountCommand,
  reindexCommand,
} from './maintenance.ts'
import { migrateApplyCommand, migrateGenerateCommand } from './migrate.ts'
import { PromptError, type PromptInput } from './prompt.ts'
import { THEME_EJECT_USAGE, themeEjectCommand } from './theme.ts'
import { userCreateCommand, userSetPasswordCommand } from './user.ts'

export interface Writer {
  write(chunk: string): unknown
}

/** Everything a command touches outside the project files; tests pass their own. */
export interface Io {
  cwd: string
  env: NodeJS.ProcessEnv
  stdout: Writer
  stderr: Writer
  stdin: PromptInput
}

export interface CommandContext {
  /** The arguments after the command's words. */
  args: string[]
  io: Io
}

export interface Command {
  /** One or two words, e.g. `doctor` or `migrate generate`. */
  name: string
  summary: string
  /** Options shown by `nilpress <command> --help`. */
  usage?: string
  run?: (ctx: CommandContext) => Promise<number>
}

const MAINTENANCE_USAGE = [
  'Calls the site over HTTP until every entry is processed; needs NILPRESS_TOKEN (an API token',
  'with settings.manage). On a network error it prints the command that resumes the run.',
  '',
  'Options:',
  '  --url <origin>      The site (default site.url)',
  '  --collection <c>    Only this collection',
  '  --cursor <c>        Resume from a cursor',
].join('\n')

export const COMMANDS: Command[] = [
  {
    name: 'dev',
    summary: 'Build and run the site locally (wrangler dev)',
    usage: [
      'Builds, writes .nilpress/dev-worker.ts and runs wrangler dev on it. Pages are never cached',
      '(every response is a MISS) and nothing is purged. Changes in theme/, public/ and',
      'nilpress.config.ts rebuild the output; a failed rebuild is printed and watching goes on.',
      'The admin is copied once (there is no admin dev server).',
      '',
      'Options:',
      '  --port <n>  The port wrangler dev listens on',
    ].join('\n'),
    run: devCommand,
  },
  {
    name: 'build',
    summary: 'Build the Worker and the static assets into .nilpress/',
    usage:
      'Writes .nilpress/worker.ts and .nilpress/public/ (the admin app, hashed theme/assets, public/ files, _headers).\nPrints the build id, the Worker bundle size (gzip), the admin size and the asset count.',
    run: buildCommand,
  },
  {
    name: 'migrate generate',
    summary: 'Write a migration for the config changes',
    usage: [
      'Compares the config with migrations/_snapshot.json and writes migrations/<NNNN>_<name>.sql',
      'and the new snapshot. Prints "No schema changes" when there is nothing to migrate. With',
      'auxDatabase: true, the changes of the DB_AUX tables (form submissions and their pending',
      'uploads, login attempts, passkey challenges, the purge queue) go to migrations-aux/,',
      'numbered on their own. Turning auxDatabase on or off for an existing database is refused',
      '(tables cannot move yet).',
      '',
      'Renames are declared in migrations/renames.json, e.g.',
      '  { "collections": { "articles": "posts" }, "fields": { "posts.name": "posts.title" },',
      '    "forms": { "contact": "quote-request" } }',
      'Field keys use the new collection name. An entry that does not match the snapshot and the',
      'config is an error (nothing is written); applied entries are removed from the file. Renamed',
      'and removed collections and forms also get their paths, redirects, permissions and cache',
      'cleaned up in the same migration.',
      '',
      'Options:',
      '  --name <slug>        Name the migration (default initial-schema, then schema-update)',
      '  --allow-destructive  Write a migration that drops columns or tables (their data is lost)',
      '  --write-manual       Write a migration that needs manual steps, with a -- MANUAL: line',
      '                       per step; edit the file before applying',
    ].join('\n'),
    run: migrateGenerateCommand,
  },
  {
    name: 'migrate apply',
    summary: 'Apply pending migrations (--local or --remote)',
    usage: [
      'Applies the migrations in migrations/ that the database has not applied yet, with',
      'wrangler d1 migrations apply. Refuses files that still contain -- MANUAL: lines. With',
      'auxDatabase: true, then the same for DB_AUX and migrations-aux/ (its own bookmark,',
      'confirmation and backup).',
      '',
      'Options:',
      '  --local   The local development database (the default without --remote)',
      '  --remote  The production database: prints the Time Travel bookmark and the restore',
      '            command first, then asks for confirmation',
      '  --yes     Do not ask for confirmation (needed with --remote without a terminal)',
      '',
      'Before a migration that can drop or move data (marked -- nilpress: destructive or',
      '-- nilpress: renames, or with DROP, RENAME, DELETE FROM or UPDATE), --remote writes a',
      'backup (nilpress backup) to backups/ first; a failed backup stops the apply.',
      '  --skip-backup  Apply without that backup (Time Travel stays the way back)',
      '  --backup       Also back up a --local database first',
    ].join('\n'),
    run: migrateApplyCommand,
  },
  {
    name: 'user create',
    summary: 'Create a user',
    usage: [
      'The password is read from a hidden prompt (asked twice) or, with --password-stdin, from',
      'stdin. It is never a command-line argument.',
      '',
      'Options:',
      '  --email <e>         The account email (required)',
      '  --name <n>          Display name',
      '  --role <id>[,<id>]  Built-in role ids only: owner, admin, editor, viewer (required)',
      '  --password-stdin    Read the password from stdin',
      '  --local | --remote  The local database (default) or the production database',
      '  --yes               Do not ask for confirmation (--remote)',
    ].join('\n'),
    run: userCreateCommand,
  },
  {
    name: 'user set-password',
    summary: "Set a user's password",
    usage: [
      'Stores a new password (also the way to recover a locked-out owner, or an account whose',
      'password a pre-release version set) and ends the places where the user is signed in.',
      'API tokens and passkeys are kept. The password comes from a hidden prompt (twice) or',
      '--password-stdin.',
      '',
      'Options:',
      '  --email <e>         The account email (required; it must exist)',
      '  --password-stdin    Read the password from stdin',
      '  --local | --remote  The local database (default) or the production database',
      '  --yes               Do not ask for confirmation (--remote)',
    ].join('\n'),
    run: userSetPasswordCommand,
  },
  {
    name: 'reindex',
    summary: 'Rebuild the search index',
    usage: MAINTENANCE_USAGE,
    run: reindexCommand,
  },
  {
    name: 'paths reconcile',
    summary: 'Rebuild the path index',
    usage: `${MAINTENANCE_USAGE}\n\nEnds with a cache purge, because changed URLs leave cached pages behind.`,
    run: reconcileCommand,
  },
  {
    name: 'counters recount',
    summary: "Count every collection's entries into its counters again",
    usage: `${MAINTENANCE_USAGE}\n\nThe cron does this every week. Editors can go on working while it runs.`,
    run: recountCommand,
  },
  {
    name: 'cache purge',
    summary: 'Purge the whole site from the CDN cache',
    usage:
      'Needs NILPRESS_TOKEN (an API token with settings.manage).\n\nOptions:\n  --url <origin>  The site (default site.url)',
    run: cachePurgeCommand,
  },
  {
    name: 'backup',
    summary: 'Write a logical backup of the database',
    usage: [
      'Writes the schema and the rows of the database as SQL (wrangler d1 export refuses databases',
      'with search tables), to backups/<database>-<YYYYMMDD-HHmmss>.sql (UTC) with mode 0600; with',
      'auxDatabase: true, DB_AUX too, to backups/<aux database name>-<stamp>.sql. Search',
      'tables are written empty: restore ends with a reindex. R2 objects (media, form attachments)',
      'are not included. The file holds password hashes, token hashes and form submissions.',
      'Exits with 1 when rows changed during the backup (the file is kept): run it again while',
      'the site is quiet.',
      '',
      'Options:',
      '  --local | --remote   The local database (default) or the production database',
      '  --output <file>      Write here instead (DB_AUX: the same name ending in -aux.sql)',
      '  --include-transient  Also keep sessions, login attempts, passkey challenges and the',
      '                       purge queue',
    ].join('\n'),
    run: backupCommand,
  },
  {
    name: 'restore',
    summary: 'Restore a backup',
    usage: [
      'nilpress restore <file> runs a backup file with wrangler d1 execute --file, into an empty',
      'database: the one whose binding (DB or DB_AUX) the backup names. Then, for DB, with',
      'NILPRESS_TOKEN and a site URL, runs nilpress reindex, nilpress counters recount and',
      'nilpress cache purge; otherwise it prints the three commands (search stays empty and the',
      'cache old until they have run).',
      '',
      'Options:',
      '  --local | --remote  The local database (default) or the production database (prints the',
      '                      Time Travel bookmark first, asks for confirmation unless --yes)',
      '  --db main|aux       Restore into DB or DB_AUX, whatever binding the backup names',
      '  --yes               Do not ask for confirmation (--remote)',
      '  --force             Drop the Nilpress tables of a non-empty database first; asks for the',
      '                      database name',
      '  --confirm-db <name> The database name, for --force without a terminal',
      '  --url <origin>      The site to reindex, recount and purge (default site.url with --remote)',
    ].join('\n'),
    run: restoreBackupCommand,
  },
  {
    name: 'theme eject',
    summary: "Copy the theme package's sources into theme/",
    usage: THEME_EJECT_USAGE,
    run: themeEjectCommand,
  },
  {
    name: 'deploy',
    summary: 'Build, migrate and deploy',
    usage: [
      'Builds, runs doctor (a ✗ stops here), applies the pending migrations to the remote database',
      '(then to DB_AUX with auxDatabase: true; Time Travel bookmark printed, confirmation unless',
      '--yes), then runs wrangler deploy.',
      'Migrations run first: the old Worker briefly runs against the new schema. Migrations that',
      'can drop or move data are preceded by a backup to backups/ (see nilpress migrate apply).',
      '',
      'Options:',
      '  --yes          Do not ask for confirmation',
      '  --skip-backup  Do not back up before risky migrations',
    ].join('\n'),
    run: deployCommand,
  },
  {
    name: 'doctor',
    summary: 'Check the project setup',
    usage:
      'Checks wrangler.jsonc, .gitignore, the installed packages and the build output.\nPrints ✓, ✗ (problem) or ! (warning) per check; exits with 1 on any problem.\n\nOptions:\n  --local  Also read the local database: roles that grant permissions of collections or\n           forms that no longer exist',
    run: doctorCommand,
  },
  {
    name: 'bench',
    summary: 'Measure page timings and CPU time on a deployed site',
    usage: [
      'Owner-run: needs NILPRESS_TOKEN (update rights on the measured collection). Requests',
      '<path>?preview=1 (an uncached render) and prints wall times; CPU time comes from',
      'wrangler tail --format json > tail.json recorded alongside. Then run',
      'nilpress bench --tail-file tail.json (no other option) to summarise the recording',
      'without new requests.',
      '',
      'Options:',
      '  --remote            Required for requests: the measurement is for a deployed site',
      '  --url <origin>      The site (default site.url)',
      '  --path <p>          The page to render (default /)',
      '  --runs <n>          Number of requests (default 50)',
      '  --login --email <e> Also time 5 logins, a password change and a logout',
      '  --password-stdin    Read the --login password from stdin (else a hidden prompt)',
      '  --tail-file <f>     Report p50/p95 CPU time and the outcome (ok, exceededCpu) per request kind',
      '',
      'nilpress bench --suite free --remote --url <origin> checks the Workers Free plan contract on',
      'a staging site: every endpoint class and cron job at p90 <= 7 ms and max <= 10 ms of CPU,',
      'fresh isolates included, the pooled p99 of all request samples <= 7 ms, no exceededCpu, no',
      'killed invocation, no isolate overage, startup <= 300 ms. Each',
      'round purges the whole cache, deploys a new version (no rebuild), then sends every class',
      'twice, a different class first each round; wrangler tail records the CPU times. It creates',
      'a bench entry and media (deleted at the end) and exits with 1 on any violation.',
      '  --rounds <n>        Rounds (default: one per class measured)',
      '  --fresh deploy|none Deploy before each round (default deploy)',
      '  --classes <a,b>     The endpoint classes to measure (default all the site can serve)',
      '  --collection <c>    The collection read and written (default the first with an item route)',
      '  --search <term>     The term page.search searches (default: first word of the first entry title)',
      '  --form <f>          Also measure form submissions and exports of this form; their sends are',
      '                      paced to the form throttle (9 per 10 minutes), over rounds of about',
      '                      100 s or more; a class with fewer than 10 judged samples is incomplete',
      '  --login --email <e> Also measure logins and a re-authentication (--password-stdin)',
      '  --out <file.json>   Write the report as JSON',
      '  --yes               Do not ask before deploying and purging',
    ].join('\n'),
    run: benchCommand,
  },
]

export function helpText(): string {
  const width = Math.max(...COMMANDS.map((c) => c.name.length)) + 4
  return [
    'Usage: nilpress <command> [options]',
    '',
    'Commands:',
    ...COMMANDS.map((c) => `  ${c.name.padEnd(width)}${c.summary}`),
    '',
    'Options:',
    `  ${'-h, --help'.padEnd(width)}Show the help (of a command: nilpress <command> --help)`,
    '',
  ].join('\n')
}

function commandHelp(c: Command): string {
  return [
    `Usage: nilpress ${c.name} [options]`,
    '',
    c.summary,
    ...(c.usage ? ['', c.usage] : []),
    '',
  ].join('\n')
}

/** The command named by the leading words of `argv` (two-word names first). */
function findCommand(argv: string[]): { command: Command; args: string[] } | null {
  for (const words of [2, 1]) {
    const name = argv.slice(0, words).join(' ')
    const command = COMMANDS.find((c) => c.name === name)
    if (command && argv.length >= words) return { command, args: argv.slice(words) }
  }
  return null
}

const isHelp = (arg: string) => arg === '--help' || arg === '-h'

/** Runs `nilpress <argv>`; resolves with the exit code. */
export async function main(argv: string[], partial: Partial<Io> = {}): Promise<number> {
  const io: Io = {
    cwd: partial.cwd ?? process.cwd(),
    env: partial.env ?? process.env,
    stdout: partial.stdout ?? process.stdout,
    stderr: partial.stderr ?? process.stderr,
    stdin: partial.stdin ?? process.stdin,
  }
  const first = argv[0]
  if (first === undefined) {
    io.stderr.write(helpText())
    return 2
  }
  if (isHelp(first) || first === 'help') {
    io.stdout.write(helpText())
    return 0
  }
  const found = findCommand(argv)
  if (found === null) {
    const name = argv.slice(0, COMMANDS.some((c) => c.name.startsWith(`${first} `)) ? 2 : 1)
    io.stderr.write(`Unknown command "${name.join(' ')}".\n\n${helpText()}`)
    return 2
  }
  const { command, args } = found
  if (args.some(isHelp)) {
    io.stdout.write(commandHelp(command))
    return 0
  }
  if (command.run === undefined) {
    io.stderr.write(`nilpress ${command.name} is not available in this version yet.\n`)
    return 1
  }
  try {
    return await command.run({ args, io })
  } catch (err) {
    return reportError(err, command, io)
  }
}

function reportError(err: unknown, command: Command, io: Io): number {
  const problems = configProblems(err)
  if (problems !== null) {
    io.stderr.write(
      `Invalid Nilpress config (nilpress.config.ts):\n${problems.map((p) => `✗ ${p}`).join('\n')}\n`,
    )
    return 1
  }
  if (err instanceof UsageError) {
    io.stderr.write(`${err.message}\nRun nilpress ${command.name} --help for its options.\n`)
    return 2
  }
  if (err instanceof ProjectError || err instanceof PromptError) {
    io.stderr.write(`${err.message}\n`)
    return 1
  }
  io.stderr.write(
    `nilpress ${command.name} failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`,
  )
  return 1
}
