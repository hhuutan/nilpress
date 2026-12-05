export type ThrottleState = {
  locked: boolean
  retryAfterSeconds: number
  turnstileRequired: boolean
}

export type ThrottleOptions = {
  /** How long a count runs before it starts over. Default 15. */
  windowMinutes?: number
  /** Soft keys ask for Turnstile once this many earlier attempts are counted. Default 5. */
  turnstileAt?: number
  /** The attempt that takes a lock key's count past this is refused and locks it. Default 10. */
  lockAt?: number
  /** How long a lock lasts. Default 15. */
  lockMinutes?: number
}

/** The login counting window, also the age after which an attempt row is spent. */
export const LOGIN_WINDOW_MS = 15 * 60_000
const MINUTE_MS = 60_000

/** A backoff key's first this many attempts in a window are free. */
export const BACKOFF_AFTER = 10
/** The backoff after attempt `BACKOFF_AFTER + 1`; it doubles with every later attempt. */
export const BACKOFF_FIRST_SECONDS = 30
/** The longest backoff. */
export const BACKOFF_MAX_SECONDS = 900

type AttemptRow = { failures: number; window_start: string; locked_until: string | null }

/**
 * Attempt counters in `np_login_attempts`, one row per key. Every attempt is counted before
 * it is verified, so parallel attempts cannot pass the limit.
 */
export class LoginThrottle {
  private readonly windowMs: number
  private readonly turnstileAt: number
  private readonly lockAt: number
  private readonly lockMs: number

  constructor(
    private readonly db: D1Database,
    private readonly now: () => string,
    opts: ThrottleOptions = {},
  ) {
    this.windowMs = (opts.windowMinutes ?? 15) * MINUTE_MS
    this.turnstileAt = opts.turnstileAt ?? 5
    this.lockAt = opts.lockAt ?? 10
    this.lockMs = (opts.lockMinutes ?? 15) * MINUTE_MS
  }

  /**
   * Counts this attempt on every key, one atomic upsert per key in one batch. A lock key
   * whose count passes `lockAt` locks for `lockMinutes`; while any lock key is locked the
   * attempt is refused (`locked`) and the locked key is left as it is, so the lock is never
   * extended. Soft keys never lock: they ask for Turnstile once `turnstileAt` earlier
   * attempts are counted. A count whose window has expired, or whose lock has passed,
   * starts over at 1.
   *
   * A backoff key counts like a soft key, and also slows guessing down without ever locking
   * for long: the attempt that takes its count to n > `BACKOFF_AFTER` is let through but
   * starts a backoff of `min(BACKOFF_MAX_SECONDS, BACKOFF_FIRST_SECONDS × 2^(n − 11))`, and an
   * attempt during a backoff is refused and changes nothing. Its count starts over only when
   * its window has expired, never when a backoff passes.
   */
  async reserve(
    lockKeys: string[],
    softKeys: string[] = [],
    backoffKeys: string[] = [],
  ): Promise<ThrottleState> {
    const open: ThrottleState = { locked: false, retryAfterSeconds: 0, turnstileRequired: false }
    if (lockKeys.length + softKeys.length + backoffKeys.length === 0) return open
    const now = this.now()
    const nowMs = Date.parse(now)
    const cutoff = new Date(nowMs - this.windowMs).toISOString()
    const lockUntil = new Date(nowMs + this.lockMs).toISOString()
    // In DO UPDATE SET every column reads the row as it was before this statement.
    const locked = 'locked_until IS NOT NULL AND locked_until > ?2'
    const restart = 'window_start <= ?3 OR locked_until IS NOT NULL'
    const counted = `INSERT INTO np_login_attempts (key, failures, window_start, locked_until)
      VALUES (?1, 1, ?2, NULL)
      ON CONFLICT(key) DO UPDATE SET
        failures = CASE WHEN ${locked} THEN failures WHEN ${restart} THEN 1 ELSE failures + 1 END,
        window_start = CASE WHEN ${locked} THEN window_start WHEN ${restart} THEN ?2
          ELSE window_start END,
        locked_until = CASE WHEN ${locked} THEN locked_until WHEN ${restart} THEN NULL
          WHEN ?5 IS NOT NULL AND failures + 1 > ?5 THEN ?4 ELSE NULL END
      RETURNING failures, window_start, locked_until`
    // The backoff of attempt n = failures + 1 is FIRST << (n - AFTER - 1), capped; the shift is
    // capped too, so that it cannot overflow. The timestamp has the same form as toISOString().
    const backoff = `INSERT INTO np_login_attempts (key, failures, window_start, locked_until)
      VALUES (?1, 1, ?2, NULL)
      ON CONFLICT(key) DO UPDATE SET
        failures = CASE WHEN ${locked} THEN failures WHEN window_start <= ?3 THEN 1
          ELSE failures + 1 END,
        window_start = CASE WHEN ${locked} THEN window_start WHEN window_start <= ?3 THEN ?2
          ELSE window_start END,
        locked_until = CASE WHEN ${locked} THEN locked_until WHEN window_start <= ?3 THEN NULL
          WHEN failures + 1 > ?4 THEN strftime('%Y-%m-%dT%H:%M:%fZ', ?2,
            '+' || MIN(?6, ?5 << MIN(failures - ?4, 20)) || ' seconds')
          ELSE NULL END
      RETURNING failures, window_start, locked_until`
    const statement = (key: string, lockAt: number | null) =>
      this.db.prepare(counted).bind(key, now, cutoff, lockUntil, lockAt)
    // Read before the upserts in the same batch: whether a backoff was already running.
    const before = (key: string) =>
      this.db.prepare('SELECT locked_until FROM np_login_attempts WHERE key = ?').bind(key)
    const results = await this.db.batch<AttemptRow | { locked_until: string | null }>([
      ...backoffKeys.map(before),
      ...lockKeys.map((key) => statement(key, this.lockAt)),
      ...softKeys.map((key) => statement(key, null)),
      ...backoffKeys.map((key) =>
        this.db
          .prepare(backoff)
          .bind(key, now, cutoff, BACKOFF_AFTER, BACKOFF_FIRST_SECONDS, BACKOFF_MAX_SECONDS),
      ),
    ])
    const prior = results.slice(0, backoffKeys.length)
    const counts = results.slice(backoffKeys.length) as D1Result<AttemptRow>[]

    let lockedUntilMs = 0
    const refuseUntil = (until: string | null | undefined) => {
      if (until && until > now) lockedUntilMs = Math.max(lockedUntilMs, Date.parse(until))
    }
    for (const result of counts.slice(0, lockKeys.length)) {
      refuseUntil(result.results[0]?.locked_until)
    }
    for (const result of prior) refuseUntil(result.results[0]?.locked_until)
    const turnstileRequired = counts
      .slice(lockKeys.length)
      .some((result) => (result.results[0]?.failures ?? 0) > this.turnstileAt)
    if (lockedUntilMs === 0) return { ...open, turnstileRequired }
    return {
      locked: true,
      retryAfterSeconds: Math.ceil((lockedUntilMs - nowMs) / 1000),
      turnstileRequired,
    }
  }

  /** After a verified attempt: deletes `clearKeys` and gives `releaseKeys` one attempt back. */
  async succeeded(clearKeys: string[], releaseKeys: string[]): Promise<void> {
    const statements = this.succeededStatements(clearKeys, releaseKeys)
    if (statements.length > 0) await this.db.batch(statements)
  }

  /** The statements of `succeeded`, to send later (in a request's deferred writes). */
  succeededStatements(clearKeys: string[], releaseKeys: string[]): D1PreparedStatement[] {
    return [
      ...clearKeys.map((key) =>
        this.db.prepare('DELETE FROM np_login_attempts WHERE key = ?').bind(key),
      ),
      ...releaseKeys.map((key) =>
        this.db
          .prepare(
            'UPDATE np_login_attempts SET failures = failures - 1 WHERE key = ? AND failures > 0',
          )
          .bind(key),
      ),
    ]
  }
}

/**
 * The throttle key of a client address: `ip:<address>`, an IPv6 address reduced to its /64
 * prefix (one subscriber usually holds a whole /64), an IPv4-mapped IPv6 address to its IPv4
 * form, and `ip:unknown` for a missing or malformed address.
 */
export function ipKey(ip: string | null): string {
  return `ip:${ipPart(ip)}`
}

/** The address part of `ipKey`, also used in pair keys. */
export function ipPart(ip: string | null): string {
  const value = ip?.trim().toLowerCase() ?? ''
  if (value === '') return 'unknown'
  if (!value.includes(':')) return isIPv4(value) ? value : 'unknown'
  const groups = ipv6Groups(value)
  if (groups === null) return 'unknown'
  const mapped = groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff
  if (mapped) {
    const [hi, lo] = [groups[6] as number, groups[7] as number]
    return [hi >> 8, hi & 0xff, lo >> 8, lo & 0xff].join('.')
  }
  return `${groups
    .slice(0, 4)
    .map((g) => g.toString(16))
    .join(':')}::/64`
}

function isIPv4(value: string): boolean {
  const parts = value.split('.')
  return parts.length === 4 && parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255)
}

/** The eight 16-bit groups of an IPv6 address, or null when it is malformed. */
function ipv6Groups(value: string): number[] | null {
  const address = value.split('%')[0] as string
  const halves = address.split('::')
  if (halves.length > 2) return null
  /** One side of `::`; only the address's last group may be a dotted IPv4 tail. */
  const parse = (half: string, last: boolean): number[] | null => {
    if (half === '') return []
    const out: number[] = []
    const parts = half.split(':')
    for (const [i, part] of parts.entries()) {
      if (last && i === parts.length - 1 && part.includes('.')) {
        if (!isIPv4(part)) return null
        const [a, b, c, d] = part.split('.').map(Number) as [number, number, number, number]
        out.push((a << 8) | b, (c << 8) | d)
      } else if (/^[0-9a-f]{1,4}$/.test(part)) {
        out.push(Number.parseInt(part, 16))
      } else {
        return null
      }
    }
    return out
  }
  const head = parse(halves[0] as string, halves.length === 1)
  const tail = halves.length === 2 ? parse(halves[1] as string, true) : []
  if (head === null || tail === null) return null
  if (halves.length === 1) return head.length === 8 ? head : null
  const missing = 8 - head.length - tail.length
  if (missing < 1) return null
  return [...head, ...new Array<number>(missing).fill(0), ...tail]
}
