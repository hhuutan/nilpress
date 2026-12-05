#!/usr/bin/env node
/**
 * Seeds the local playground (`pnpm --filter playground dev` must be running): tables, the
 * sample owner (owner@example.test / playground-password) and the sample content.
 *
 *   node scripts/seed.mjs [base]   (default: http://localhost:$PLAYGROUND_PORT, port 8787)
 */
import { ORIGIN } from './port.mjs'

const base = process.argv[2] ?? ORIGIN
const res = await fetch(new URL('/__seed', base), {
  method: 'POST',
  headers: { origin: new URL(base).origin },
})
const body = await res.text()
console.log(`POST /__seed → ${res.status} ${body}`)
if (!res.ok) process.exit(1)
