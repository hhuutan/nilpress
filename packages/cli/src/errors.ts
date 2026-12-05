/** A problem with the site project the user can fix (printed without a stack trace, exit 1). */
export class ProjectError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ProjectError'
  }
}

/** A wrong command line (printed with a pointer to `--help`, exit 2). */
export class UsageError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UsageError'
  }
}

/**
 * The bundled core's `ConfigError`. The CLI never imports core's runtime, so it recognizes the
 * error by shape rather than with `instanceof`.
 */
export function configProblems(err: unknown): string[] | null {
  if (!(err instanceof Error) || err.name !== 'ConfigError') return null
  const problems = (err as Error & { problems?: unknown }).problems
  return Array.isArray(problems) ? problems.map(String) : [err.message]
}
