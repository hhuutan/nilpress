import { existsSync, type FSWatcher, watch } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { buildSite } from './build.ts'
import type { CommandContext, Io } from './cli.ts'
import { loadProject, OUT_DIR } from './config.ts'
import { devEntrySource } from './entry-template.ts'
import { configProblems, UsageError } from './errors.ts'
import { parseOptions } from './migrate.ts'
import { streamWrangler } from './wrangler.ts'

export const DEV_ENTRY = `${OUT_DIR}/dev-worker.ts`
const DEBOUNCE_MS = 200

export interface ProjectWatcher {
  close(): void
}

/**
 * Calls `rebuild` (debounced, never two at once) when something under `theme/` or `public/`, or
 * `nilpress.config.ts`, changes. A rebuild that throws goes to `onError`; watching continues.
 */
export function watchProject(
  cwd: string,
  rebuild: () => Promise<void>,
  onError: (err: unknown) => void,
  debounceMs = DEBOUNCE_MS,
): ProjectWatcher {
  let timer: NodeJS.Timeout | undefined
  let running = false
  let again = false
  let closed = false
  const run = async () => {
    if (closed) return
    if (running) {
      again = true
      return
    }
    running = true
    try {
      await rebuild()
    } catch (err) {
      onError(err)
    } finally {
      running = false
      if (again) {
        again = false
        schedule()
      }
    }
  }
  const schedule = () => {
    clearTimeout(timer)
    timer = setTimeout(() => void run(), debounceMs)
  }
  const watchers: FSWatcher[] = []
  for (const dir of ['theme', 'public']) {
    if (existsSync(join(cwd, dir))) {
      watchers.push(watch(join(cwd, dir), { recursive: true }, schedule))
    }
  }
  // The config file is watched through its directory: editors often replace the file.
  watchers.push(
    watch(cwd, (_event, name) => {
      if (name === 'nilpress.config.ts') schedule()
    }),
  )
  for (const w of watchers) w.on('error', onError)
  return {
    close() {
      closed = true
      clearTimeout(timer)
      for (const w of watchers) w.close()
    },
  }
}

function errorText(err: unknown): string {
  const problems = configProblems(err)
  if (problems !== null)
    return `Invalid Nilpress config:\n${problems.map((p) => `✗ ${p}`).join('\n')}`
  if (err instanceof Error)
    return err.name === 'ProjectError' ? err.message : (err.stack ?? err.message)
  return String(err)
}

/** One build of the site as `dev` runs it: reload the project, build, report. */
async function buildOnce(io: Io, label: string): Promise<void> {
  const r = await buildSite(await loadProject(io.cwd))
  io.stdout.write(`${label} (build id ${r.buildId})\n`)
}

/** `nilpress dev [--port <n>]`: build, run `wrangler dev` on `.nilpress/dev-worker.ts`, rebuild on changes. */
export async function devCommand({ args, io }: CommandContext): Promise<number> {
  const v = parseOptions(args, { port: { type: 'string' } })
  if (
    v.port !== undefined &&
    !(/^\d+$/.test(v.port) && Number(v.port) >= 1 && Number(v.port) <= 65535)
  ) {
    throw new UsageError(`--port must be a port number (1-65535); got ${v.port}.`)
  }
  await buildOnce(io, `Built ${OUT_DIR}/`)
  await writeFile(join(io.cwd, DEV_ENTRY), devEntrySource())

  const wrangler = streamWrangler(
    ['dev', DEV_ENTRY, ...(v.port === undefined ? [] : ['--port', v.port])],
    {
      cwd: io.cwd,
      env: io.env,
    },
  )
  const watcher = watchProject(
    io.cwd,
    () => buildOnce(io, 'Rebuilt'),
    (err) => io.stderr.write(`Rebuild failed (still watching):\n${errorText(err)}\n`),
  )
  const stop = () => wrangler.kill('SIGINT')
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  try {
    return await wrangler.exit
  } finally {
    process.removeListener('SIGINT', stop)
    process.removeListener('SIGTERM', stop)
    watcher.close()
  }
}
