import type { CommandContext, Io } from './cli.ts'
import { loadProject } from './config.ts'
import { ProjectError } from './errors.ts'
import { parseOptions } from './migrate.ts'
import { sendableOrigin } from './origin.ts'

/** A running site and the API token (`settings.manage`) that may call its system endpoints. */
export interface SystemTarget {
  /** The site origin, e.g. `https://www.example.com`. */
  url: string
  token: string
}

/** The maintenance routes that work in batches (`POST /api/v1/system/<kind>`). */
export type BatchKind = 'reindex' | 'paths/reconcile' | 'counters/recount'

export interface BatchResult {
  /** Entries processed over all calls. */
  processed: number
  /** The cursor of the call that failed; `null` when the run finished. */
  failedAt: string | null
  /** The error message when a call failed. */
  error?: string
  /**
   * The run cannot go on from `failedAt`, only start again from the beginning: a reindex gave up
   * (409) because rows of an older version kept coming back, and some are left before that cursor.
   */
  restart?: true
}

export interface PurgeResult {
  /** `purge` (a purge client is configured) or `short-ttl`. */
  mode: string
  /** False in short-TTL mode and when the purge was queued for the cron. */
  purged: boolean
  /** Tags still waiting in the purge queue. */
  queued: number
}

/** `Cache purge: mode purge, purged: yes, queued 0.` */
export const formatPurge = (p: PurgeResult) =>
  `Cache purge: mode ${p.mode}, purged: ${p.purged ? 'yes' : 'no'}, queued ${p.queued}.`

class SystemCallError extends Error {
  /** The HTTP status, when the site answered with an error. */
  readonly status: number | undefined

  constructor(message: string, status?: number) {
    super(message)
    this.status = status
  }
}

/**
 * What to do after a run that failed: the words before the command to run, and the cursor that
 * command goes on from (`null`: it starts from the beginning).
 */
export const howToGoOn = (r: BatchResult): { words: string; cursor: string | null } =>
  r.restart === true
    ? {
        words:
          'Stop what keeps writing search rows of an older version (a Worker of that version, or a ' +
          'script), then start again from the beginning with:',
        cursor: null,
      }
    : { words: 'Continue with:', cursor: r.failedAt }

async function callSystem(target: SystemTarget, path: string, body: unknown): Promise<unknown> {
  let res: Response
  try {
    res = await fetch(new URL(`/api/v1/system/${path}`, target.url), {
      method: 'POST',
      headers: { authorization: `Bearer ${target.token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      // A 307/308 would resend the token to wherever Location points.
      redirect: 'manual',
    })
  } catch (err) {
    throw new SystemCallError(`Could not reach ${target.url}: ${(err as Error).message}`)
  }
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel()
    throw new SystemCallError(
      `${path} answered ${res.status} with Location ${res.headers.get('location') ?? '(none)'}: the CLI does not follow redirects with a token. Pass the site's final origin with --url.`,
    )
  }
  const text = await res.text()
  if (!res.ok) {
    const hint =
      res.status === 401 || res.status === 403
        ? ' (the token needs the settings.manage permission)'
        : ''
    throw new SystemCallError(
      `${path} answered ${res.status}${hint}: ${text.slice(0, 300)}`,
      res.status,
    )
  }
  try {
    return JSON.parse(text)
  } catch {
    throw new SystemCallError(
      `${path} answered with something that is not JSON: ${text.slice(0, 200)}`,
    )
  }
}

/**
 * Calls `POST /api/v1/system/<kind>` until the cursor is null. A page that ends exactly at the
 * limit returns a cursor and the next call returns `processed: 0, cursor: null`, which ends the
 * loop like any other. `onBatch` is called after each call.
 */
export async function runBatches(
  target: SystemTarget,
  kind: BatchKind,
  start: { collection?: string; cursor?: string },
  onBatch: (b: { processed: number; total: number; cursor: string | null }) => void = () => {},
): Promise<BatchResult> {
  let cursor: string | null = start.cursor ?? null
  let total = 0
  for (;;) {
    let r: { processed: number; cursor: string | null }
    try {
      const body = await callSystem(target, kind, {
        ...(start.collection === undefined ? {} : { collection: start.collection }),
        ...(cursor === null ? {} : { cursor }),
      })
      const o = body as { processed?: unknown; cursor?: unknown }
      if (typeof o?.processed !== 'number' || (o.cursor !== null && typeof o.cursor !== 'string')) {
        throw new SystemCallError(
          `${kind} answered with an unexpected body: ${JSON.stringify(body)}`,
        )
      }
      r = { processed: o.processed, cursor: o.cursor }
      // The same cursor back means no progress: stop rather than call forever.
      if (r.cursor !== null && r.cursor === cursor) {
        throw new SystemCallError(
          `${kind} returned the cursor it was given (${cursor}): the site made no progress, so the run stopped.`,
        )
      }
    } catch (err) {
      if (!(err instanceof SystemCallError)) throw err
      const failed: BatchResult = { processed: total, failedAt: cursor, error: err.message }
      return kind === 'reindex' && err.status === 409 ? { ...failed, restart: true } : failed
    }
    total += r.processed
    onBatch({ processed: r.processed, total, cursor: r.cursor })
    if (r.cursor === null) return { processed: total, failedAt: null }
    cursor = r.cursor
  }
}

/** `POST /api/v1/system/cache/purge`: purges every cached page of the site. */
export async function purgeCache(target: SystemTarget): Promise<PurgeResult> {
  const body = await callSystem(target, 'cache/purge', {})
  const o = body as { mode?: unknown; purged?: unknown; queued?: unknown } | null
  if (
    typeof o?.mode !== 'string' ||
    typeof o.purged !== 'boolean' ||
    typeof o.queued !== 'number'
  ) {
    throw new SystemCallError(
      `cache/purge answered with an unexpected body: ${JSON.stringify(body).slice(0, 200)}`,
    )
  }
  return { mode: o.mode, purged: o.purged, queued: o.queued }
}

const OPTIONS = {
  url: { type: 'string' },
  collection: { type: 'string' },
  cursor: { type: 'string' },
} as const

async function targetOf(url: string | undefined, io: Io): Promise<SystemTarget> {
  const token = io.env.NILPRESS_TOKEN
  if (!token) {
    throw new ProjectError(
      'NILPRESS_TOKEN is not set: create an API token with the settings.manage permission (Admin > Account) and export it.',
    )
  }
  const project = url === undefined ? await loadProject(io.cwd) : undefined
  const origin =
    url === undefined
      ? sendableOrigin((project as NonNullable<typeof project>).config.site.url, 'config')
      : sendableOrigin(url, 'flag')
  return { url: origin, token }
}

function resumeCommand(
  cmd: string,
  collection: string | undefined,
  cursor: string | null,
  url?: string,
) {
  return [
    `nilpress ${cmd}`,
    ...(collection === undefined ? [] : [`--collection ${collection}`]),
    ...(cursor === null ? [] : [`--cursor ${cursor}`]),
    ...(url === undefined ? [] : [`--url ${url}`]),
  ].join(' ')
}

/** The words of each command and what its last line says. */
const BATCH_COMMANDS: Record<BatchKind, { cmd: string; done: string }> = {
  reindex: { cmd: 'reindex', done: 'Reindexed' },
  'paths/reconcile': { cmd: 'paths reconcile', done: 'Reconciled' },
  'counters/recount': { cmd: 'counters recount', done: 'Recounted' },
}

async function batchCommand(kind: BatchKind, { args, io }: CommandContext): Promise<number> {
  const { cmd, done } = BATCH_COMMANDS[kind]
  const v = parseOptions(args, OPTIONS)
  const target = await targetOf(v.url, io)
  const r = await runBatches(
    target,
    kind,
    {
      ...(v.collection === undefined ? {} : { collection: v.collection }),
      ...(v.cursor === undefined ? {} : { cursor: v.cursor }),
    },
    (b) =>
      io.stdout.write(
        `processed ${b.processed} (${b.total} so far)${b.cursor === null ? '' : `, cursor ${b.cursor}`}\n`,
      ),
  )
  if (r.error !== undefined) {
    const { words, cursor } = howToGoOn(r)
    io.stderr.write(
      `${r.error}\nStopped after ${r.processed} entries. ${words}\n  ${resumeCommand(cmd, v.collection, cursor, v.url)}\n`,
    )
    return 1
  }
  // The site answers without a cursor only once no row of an older version is left.
  const complete =
    kind !== 'reindex'
      ? ''
      : v.collection === undefined
        ? ' The search index is complete.'
        : ` The search index of ${v.collection} is complete.`
  io.stdout.write(`${done} ${r.processed} entries.${complete}\n`)
  if (kind === 'paths/reconcile') {
    // Changed URLs leave cached pages behind otherwise.
    try {
      const p = await purgeCache(target)
      io.stdout.write(`${formatPurge(p)}\n`)
    } catch (err) {
      io.stderr.write(
        `The paths are reconciled, but the cache purge failed: ${(err as Error).message}\nRun nilpress cache purge.\n`,
      )
      return 1
    }
  }
  return 0
}

/** `nilpress reindex [--collection <c>] [--cursor <c>] [--url <origin>]` */
export const reindexCommand = (ctx: CommandContext) => batchCommand('reindex', ctx)

/** `nilpress paths reconcile [--collection <c>] [--cursor <c>] [--url <origin>]` */
export const reconcileCommand = (ctx: CommandContext) => batchCommand('paths/reconcile', ctx)

/** `nilpress counters recount [--collection <c>] [--cursor <c>] [--url <origin>]` */
export const recountCommand = (ctx: CommandContext) => batchCommand('counters/recount', ctx)

/** `nilpress cache purge [--url <origin>]` */
export async function cachePurgeCommand({ args, io }: CommandContext): Promise<number> {
  const v = parseOptions(args, { url: { type: 'string' } })
  const target = await targetOf(v.url, io)
  try {
    const p = await purgeCache(target)
    io.stdout.write(`${formatPurge(p)}\n`)
    return 0
  } catch (err) {
    io.stderr.write(`${(err as Error).message}\n`)
    return 1
  }
}
