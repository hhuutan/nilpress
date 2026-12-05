/**
 * The local playground's port: `PLAYGROUND_PORT`, default 8787. Read by `dev`, `seed`,
 * `smoke-headers` and the admin's `vite dev` proxy, so they all reach the same Worker.
 */
const raw = process.env.PLAYGROUND_PORT ?? '8787'
if (!/^\d{1,5}$/.test(raw) || Number(raw) < 1 || Number(raw) > 65535) {
  throw new Error(`PLAYGROUND_PORT must be a port number, got "${raw}"`)
}

export const PORT = Number(raw)
/** The origin the playground Worker answers on. */
export const ORIGIN = `http://localhost:${PORT}`
