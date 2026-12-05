import type { Context } from 'hono'
import type { NilpressAppEnv } from '../app'
import { boundedBody } from '../forms/body'
import { ApiError } from './errors'

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

/**
 * The request body as text, at most `limits.jsonBodyBytes` (a 413 before anything is parsed).
 * A body that declares no length is counted as it streams.
 */
async function bodyText(c: Context<NilpressAppEnv>): Promise<string> {
  const bytes = await boundedBody(c.req.raw, c.get('config').limits.jsonBodyBytes, {
    lengthOptional: true,
  })
  return new TextDecoder().decode(bytes)
}

function parse(text: string): Record<string, unknown> {
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    throw new ApiError('bad_request', 'The request body is not valid JSON')
  }
  if (!isObject(body)) throw new ApiError('bad_request', 'The request body must be a JSON object')
  return body
}

/** The request body as a JSON object, bounded by `limits.jsonBodyBytes`; anything else is a 400. */
export async function jsonBody(c: Context<NilpressAppEnv>): Promise<Record<string, unknown>> {
  return parse(await bodyText(c))
}

/** Like `jsonBody`, but an empty body is `{}`. */
export async function optionalJsonBody(
  c: Context<NilpressAppEnv>,
): Promise<Record<string, unknown>> {
  const text = await bodyText(c)
  return text.trim() === '' ? {} : parse(text)
}
