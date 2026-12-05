import { buildSite } from './build.ts'
import type { CommandContext } from './cli.ts'
import { loadProject, OUT_DIR } from './config.ts'
import { formatChecks, runDoctor } from './doctor.ts'
import { ProjectError } from './errors.ts'
import { applyAll, databaseName, parseOptions, targetsOf } from './migrate.ts'
import { streamWrangler } from './wrangler.ts'

/**
 * `nilpress deploy [--yes] [--skip-backup]`: build, doctor (any ✗ stops everything, no wrangler
 * call), apply the pending migrations to the remote database (bookmark printed, confirmation
 * unless `--yes`, a backup before risky migrations unless `--skip-backup`; `DB`, then `DB_AUX`
 * with `auxDatabase`), then
 * `wrangler deploy`. Migrations run first, so the old Worker briefly runs against the new
 * schema; generated migrations are additive unless marked destructive.
 */
export async function deployCommand({ args, io }: CommandContext): Promise<number> {
  const v = parseOptions(args, { yes: { type: 'boolean' }, 'skip-backup': { type: 'boolean' } })
  const project = await loadProject(io.cwd)
  const built = await buildSite(project)
  io.stdout.write(`Built ${OUT_DIR}/ (build id ${built.buildId})\n`)

  const checks = await runDoctor(project)
  io.stdout.write(formatChecks(checks))
  if (checks.some((c) => c.status === 'fail')) {
    io.stderr.write('doctor found problems: nothing was deployed.\n')
    return 1
  }

  const done = new Map<string, boolean>()
  let applied: number
  try {
    applied = await applyAll(
      project,
      'remote',
      {
        yes: v.yes === true,
        skipBackup: v['skip-backup'] === true,
        onDone: (database, didApply) => done.set(database, didApply),
      },
      io,
    )
  } catch (err) {
    // A database is already migrated: say so after the error instead of losing it.
    if (!(err instanceof ProjectError) || ![...done.values()].includes(true)) throw err
    io.stderr.write(`${err.message}\n`)
    applied = 1
  }
  if (applied !== 0) {
    const migrated = [...done].filter(([, a]) => a).map(([database]) => database)
    const failed = targetsOf(project.config)
      .map((t) => databaseName(project, t.binding))
      .find((database) => !done.has(database))
    const stopped = `The migrations of the remote database ${failed ?? '?'} did not complete: the Worker was not deployed.`
    io.stderr.write(
      migrated.length === 0
        ? `${stopped}\n`
        : `${migrated.join(', ')} was migrated, but ${stopped.charAt(0).toLowerCase()}${stopped.slice(1)}\nThe running Worker now uses the new schema of ${migrated.join(', ')}. Fix the problem above and run nilpress deploy again (it applies only what is pending), or restore ${migrated.join(', ')} with the Time Travel bookmark printed above.\n`,
    )
    return 1
  }

  const code = await streamWrangler(['deploy'], { cwd: io.cwd, env: io.env }).exit
  if (code !== 0) io.stderr.write(`wrangler deploy exited with ${code}.\n`)
  return code === 0 ? 0 : 1
}
