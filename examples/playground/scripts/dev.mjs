#!/usr/bin/env node
/**
 * `pnpm --filter playground dev`: builds the admin and its `_headers` (`build-assets.mjs`),
 * then runs `wrangler dev` locally on `PLAYGROUND_PORT` (default 8787).
 *
 * Local state (D1, R2) lives in wrangler's default `.wrangler/state` unless `PLAYGROUND_PERSIST`
 * names another directory (relative to this playground), which is passed as `--persist-to`.
 * With `PLAYGROUND_PERSIST_FRESH=1` that directory is wiped first. The browser smoke uses both,
 * so its runs never touch the state of a playground someone is working in. The wipe only
 * accepts a directory inside `.wrangler/` other than the default state.
 */
import { spawn, spawnSync } from 'node:child_process'
import { rmSync } from 'node:fs'
import { dirname, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PORT } from './port.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const persistArgs = []
const persist = process.env.PLAYGROUND_PERSIST
if (persist !== undefined && persist !== '') {
  const dir = resolve(root, persist)
  if (process.env.PLAYGROUND_PERSIST_FRESH === '1') {
    const inside = relative(resolve(root, '.wrangler'), dir)
    const safe =
      inside !== '' &&
      !inside.startsWith('..') &&
      !inside.startsWith(sep) &&
      inside !== 'state' &&
      !inside.startsWith(`state${sep}`)
    if (!safe) {
      console.error(
        `dev: refusing to wipe ${dir} (only a directory under .wrangler/ other than state)`,
      )
      process.exit(1)
    }
    rmSync(dir, { recursive: true, force: true })
    console.log(`dev: wiped ${dir}`)
  }
  persistArgs.push('--persist-to', dir)
} else if (process.env.PLAYGROUND_PERSIST_FRESH === '1') {
  console.error(
    'dev: PLAYGROUND_PERSIST_FRESH needs PLAYGROUND_PERSIST (the default state is never wiped)',
  )
  process.exit(1)
}

const build = spawnSync(process.execPath, ['scripts/build-assets.mjs'], {
  cwd: root,
  stdio: 'inherit',
})
if (build.status !== 0) process.exit(build.status ?? 1)

const wrangler = spawn(
  'pnpm',
  ['exec', 'wrangler', 'dev', '--port', String(PORT), ...persistArgs],
  {
    cwd: root,
    stdio: 'inherit',
  },
)
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => wrangler.kill(signal))
}
wrangler.on('exit', (code, signal) => process.exit(code ?? (signal === null ? 0 : 1)))
