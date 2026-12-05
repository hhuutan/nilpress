import { RepoError } from '../content/types'

export type ApiErrorCode =
  | 'bad_request'
  | 'unauthorized'
  | 'invalid_credentials'
  | 'password_reset_required'
  | 'forbidden'
  | 'turnstile_required'
  | 'csrf_failed'
  | 'not_found'
  | 'conflict'
  | 'slug_taken'
  | 'paid_plan_required'
  | 'payload_too_large'
  | 'validation_failed'
  | 'too_many_attempts'
  | 'internal'
  | 'schema_out_of_date'

const STATUS: Record<ApiErrorCode, number> = {
  bad_request: 400,
  unauthorized: 401,
  invalid_credentials: 401,
  password_reset_required: 401,
  forbidden: 403,
  turnstile_required: 403,
  csrf_failed: 403,
  not_found: 404,
  conflict: 409,
  slug_taken: 409,
  paid_plan_required: 409,
  payload_too_large: 413,
  validation_failed: 422,
  too_many_attempts: 429,
  internal: 500,
  schema_out_of_date: 503,
}

export type ApiErrorOptions = {
  /** Rendered as `error.details`. */
  details?: unknown
  /** Rendered as a `Retry-After` header, in seconds. */
  retryAfterSeconds?: number
}

/**
 * An error with an HTTP status, rendered as `{ error: { code, message, details? } }`, plus a
 * `Retry-After` header when `retryAfterSeconds` is set.
 */
export class ApiError extends Error {
  readonly status: number
  readonly code: ApiErrorCode
  readonly details?: unknown
  readonly retryAfterSeconds?: number
  constructor(code: ApiErrorCode, message: string, opts: ApiErrorOptions = {}) {
    super(message)
    this.name = 'ApiError'
    this.code = code
    this.status = STATUS[code]
    if (opts.details !== undefined) this.details = opts.details
    if (opts.retryAfterSeconds !== undefined) this.retryAfterSeconds = opts.retryAfterSeconds
  }
}

const SCHEMA_OUT_OF_DATE =
  'The database is behind the site configuration: run nilpress migrate apply (add --local for nilpress dev).'

/**
 * The log line (the hint, then the original message) for an error of a database missing a
 * table or column the config needs, as when migrations were not applied; `null` otherwise.
 */
export function schemaOutOfDateLog(err: unknown): string | null {
  const message = err instanceof Error ? err.message : String(err)
  return /no such (table|column)/.test(message) ? `${SCHEMA_OUT_OF_DATE} (${message})` : null
}

function toApiError(err: unknown): ApiError {
  if (err instanceof ApiError) return err
  if (err instanceof RepoError) return new ApiError(err.code, err.message, { details: err.details })
  const schemaLog = schemaOutOfDateLog(err)
  if (schemaLog !== null) {
    console.error(schemaLog)
    return new ApiError('schema_out_of_date', SCHEMA_OUT_OF_DATE)
  }
  console.error('Unhandled error in the Nilpress API:', err)
  return new ApiError('internal', 'Internal error')
}

/** The JSON error response for `err`. Unknown errors become a 500 without their message. */
export function errorResponse(err: unknown): Response {
  const e = toApiError(err)
  const error: { code: string; message: string; details?: unknown } = {
    code: e.code,
    message: e.message,
  }
  if (e.details !== undefined) error.details = e.details
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (e.retryAfterSeconds !== undefined) headers['retry-after'] = String(e.retryAfterSeconds)
  return new Response(JSON.stringify({ error }), { status: e.status, headers })
}
