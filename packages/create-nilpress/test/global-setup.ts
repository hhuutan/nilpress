import { spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(here, '../../..')

function node(cwd: string, script: string): void {
  const r = spawnSync(process.execPath, [script], { cwd, encoding: 'utf8' })
  if (r.status !== 0) throw new Error(`${script} failed\n${r.stdout}${r.stderr}`)
}

/**
 * Prerequisites: builds the CLI (a quick esbuild run) every time, so the tests never run a stale
 * `dist/`, then regenerates `templates/starter` so it never lags behind `examples/starter`.
 */
export default function setup(): void {
  node(join(repo, 'packages/cli'), join(repo, 'scripts/build-package.mjs'))
  node(
    join(repo, 'packages/create-nilpress'),
    join(repo, 'packages/create-nilpress/scripts/copy-template.mjs'),
  )
}
