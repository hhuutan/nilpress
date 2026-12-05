import { hold } from './session'

const BASE = '/api/v1'

/** An API call that failed. `reason` is `details.reason`, the stable tell-apart for a code. */
export class ApiFailure extends Error {
  readonly status: number
  readonly code: string
  readonly reason: string | null
  readonly details?: unknown
  /** Seconds from a `Retry-After` header, when the server sent one. */
  readonly retryAfter: number | null

  constructor(
    status: number,
    code: string,
    message: string,
    details?: unknown,
    retryAfter: number | null = null,
  ) {
    super(message)
    this.name = 'ApiFailure'
    this.status = status
    this.code = code
    this.details = details
    this.retryAfter = retryAfter
    const reason = (details as { reason?: unknown } | null | undefined)?.reason
    this.reason = typeof reason === 'string' ? reason : null
  }
}

export type QueryValue = string | number | boolean | null | undefined | readonly string[]
export type Query = Record<string, QueryValue>
export type RequestOptions = { holdOn401?: boolean }

type Reply = { status: number; body: unknown; retryAfter?: number | null }

function url(path: string, query?: Query): string {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value === undefined || value === null) continue
    params.set(key, Array.isArray(value) ? value.join(',') : String(value))
  }
  const qs = params.toString()
  return `${BASE}${path}${qs === '' ? '' : `?${qs}`}`
}

function parse(text: string): unknown {
  if (text === '') return undefined
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function failureOf(reply: Reply): ApiFailure {
  const error = (reply.body as { error?: { code?: string; message?: string; details?: unknown } })
    ?.error
  return new ApiFailure(
    reply.status,
    error?.code ?? 'http_error',
    error?.message ?? `Request failed (${reply.status})`,
    error?.details,
    reply.retryAfter ?? null,
  )
}

/**
 * A 401 that refuses the key a re-authentication sent (create or reset a user): the session is
 * fine, so the sign-in dialog must not open for it.
 */
function isReauthRefusal(reply: Reply): boolean {
  const code = failureOf(reply).code
  return code === 'invalid_credentials' || code === 'password_reset_required'
}

/**
 * Runs one call. A 401 outside `/auth/*` (other than a refused re-authentication key) keeps the call pending until the session resumes (one
 * retry) or is abandoned (the 401 is thrown). Nothing navigates.
 */
async function run<T>(
  path: string,
  attempt: () => Promise<Reply>,
  options: RequestOptions = {},
): Promise<T> {
  let reply = await attempt()
  if (
    reply.status === 401 &&
    !path.startsWith('/auth/') &&
    options.holdOn401 !== false &&
    !isReauthRefusal(reply)
  ) {
    await hold(failureOf(reply))
    reply = await attempt()
  }
  if (reply.status >= 200 && reply.status < 300) return reply.body as T
  throw failureOf(reply)
}

function send(method: string, path: string, query?: Query, body?: unknown): () => Promise<Reply> {
  // Snapshot once: a retry after a long sign-in must send what the first attempt sent.
  const json = body === undefined ? undefined : JSON.stringify(body)
  return async () => {
    const init: RequestInit = { method, credentials: 'same-origin' }
    if (json !== undefined) {
      init.headers = { 'Content-Type': 'application/json' }
      init.body = json
    }
    let res: Response
    try {
      res = await fetch(url(path, query), init)
    } catch {
      throw new ApiFailure(0, 'network', 'Network error')
    }
    const seconds = Number(res.headers.get('Retry-After'))
    const retryAfter = Number.isFinite(seconds) && res.headers.has('Retry-After') ? seconds : null
    return { status: res.status, body: parse(await res.text()), retryAfter }
  }
}

export function get<T>(path: string, query?: Query, options?: RequestOptions): Promise<T> {
  return run<T>(path, send('GET', path, query), options)
}

/** One page of a text download: its raw body (`text()` would drop a BOM), the `X-Nilpress-Next-Cursor` and `X-Nilpress-Rows` headers. */
export type TextPage = { data: ArrayBuffer; next: string | null; rows: number }

/** GETs a body as bytes (a CSV page) with the same 401 hold and failures as `get`. */
export function getTextPage(path: string, query?: Query): Promise<TextPage> {
  return run<TextPage>(path, async () => {
    let res: Response
    try {
      res = await fetch(url(path, query), { credentials: 'same-origin' })
    } catch {
      throw new ApiFailure(0, 'network', 'Network error')
    }
    const data = await res.arrayBuffer()
    if (res.status < 200 || res.status >= 300) {
      return { status: res.status, body: parse(new TextDecoder().decode(data)) }
    }
    return {
      status: res.status,
      body: {
        data,
        next: res.headers.get('X-Nilpress-Next-Cursor'),
        rows: Number(res.headers.get('X-Nilpress-Rows') ?? 0),
      },
    }
  })
}

export function post<T>(path: string, body?: unknown, query?: Query): Promise<T> {
  return run<T>(path, send('POST', path, query, body))
}
export function put<T>(path: string, body?: unknown, query?: Query): Promise<T> {
  return run<T>(path, send('PUT', path, query, body))
}
export function patch<T>(path: string, body?: unknown, query?: Query): Promise<T> {
  return run<T>(path, send('PATCH', path, query, body))
}
export function del<T = void>(path: string, query?: Query): Promise<T> {
  return run<T>(path, send('DELETE', path, query))
}

/**
 * PUTs `blob` as the raw body of `url` (a path the server gave) with `headers`, reporting
 * progress (0 to 1); XHR, because `fetch` reports no upload progress. What `headers` carry (an
 * upload ticket) authorises it, not the session: a 401 is thrown, never held for a sign-in.
 */
export function putBlob(
  url: string,
  blob: Blob,
  headers: Record<string, string>,
  onProgress?: (fraction: number) => void,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('PUT', url)
    for (const [name, value] of Object.entries(headers)) xhr.setRequestHeader(name, value)
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && onProgress !== undefined) onProgress(e.loaded / e.total)
    }
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) resolve()
      else reject(failureOf({ status: xhr.status, body: parse(xhr.responseText) }))
    }
    xhr.onerror = () => reject(new ApiFailure(0, 'network', 'Network error'))
    xhr.send(blob)
  })
}
