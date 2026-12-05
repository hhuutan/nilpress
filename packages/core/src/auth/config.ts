export interface AuthConfigInput {
  sessionIdleDays?: number
  sessionMaxDays?: number
}

export interface AuthConfig {
  sessionIdleDays: number
  sessionMaxDays: number
}

const DEFAULTS: AuthConfig = { sessionIdleDays: 7, sessionMaxDays: 30 }

/** Settings that no longer exist, each with its problem; the setting is the problem's first word. */
const REMOVED = [
  'auth.passwordIterations was removed: passwords are derived by the browser and the CLI at 600,000 PBKDF2 iterations (docs/security.md#passwords)',
].map((problem) => ({ key: problem.slice('auth.'.length, problem.indexOf(' ')), problem }))

export function resolveAuthConfig(input?: AuthConfigInput): {
  config: AuthConfig
  problems: string[]
} {
  const config: AuthConfig = {
    sessionIdleDays: input?.sessionIdleDays ?? DEFAULTS.sessionIdleDays,
    sessionMaxDays: input?.sessionMaxDays ?? DEFAULTS.sessionMaxDays,
  }
  const problems: string[] = []
  for (const { key, problem } of REMOVED) {
    if (input !== undefined && input !== null && Object.hasOwn(input, key)) problems.push(problem)
  }
  const { sessionIdleDays: idle, sessionMaxDays: max } = config
  if (!Number.isInteger(idle) || idle < 1) {
    problems.push('auth.sessionIdleDays must be an integer of at least 1')
  }
  if (!Number.isInteger(max) || max < 1) {
    problems.push('auth.sessionMaxDays must be an integer of at least 1')
  }
  if (Number.isInteger(idle) && Number.isInteger(max) && idle > max) {
    problems.push('auth.sessionIdleDays must not exceed auth.sessionMaxDays')
  }
  return { config, problems }
}
