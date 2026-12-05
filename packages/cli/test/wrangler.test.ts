import { execFileSync } from 'node:child_process'
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { spawnWrangler } from '../src/wrangler.ts'
import { FAKE_WRANGLER, fakeWrangler } from './helpers/project.ts'

const WRANGLER_TS = resolve(fileURLToPath(import.meta.url), '../../src/wrangler.ts')

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'nilpress-wrangler-'))
  await writeFile(join(dir, 'package.json'), '{ "name": "site", "private": true }\n')
})
afterEach(() => rm(dir, { recursive: true, force: true }))

describe('spawnWrangler', () => {
  it('spawns wrangler with node', async () => {
    const fake = fakeWrangler(dir)
    const tricky = 'SELECT "a b" AS x; -- $HOME `id` \'q\''
    const res = await spawnWrangler(['d1', 'execute', 'DB', '--command', tricky], {
      cwd: dir,
      env: { ...fake.env, CI: '' },
    })
    expect(res).toEqual({ code: 0, stdout: '', stderr: '' })
    const calls = await fake.calls()
    expect(calls).toHaveLength(1)
    expect(calls[0]?.argv).toEqual(['d1', 'execute', 'DB', '--command', tricky])
    expect(calls[0]?.env.CI).toBe('1')
    expect(calls[0]?.cwd).toBe(dir)
    expect(calls[0]?.stdin).toBe('')
  })

  it('returns the output and exit code and writes the input', async () => {
    const fake = fakeWrangler(dir)
    await fake.respond([
      { argv: ['d1', 'execute'], stdout: '[{"results":[]}]', stderr: 'warning', code: 3 },
    ])
    const res = await spawnWrangler(['d1', 'execute', 'DB'], {
      cwd: dir,
      env: fake.env,
      input: 'secret value\n',
    })
    expect(res).toEqual({ code: 3, stdout: '[{"results":[]}]', stderr: 'warning' })
    expect((await fake.calls())[0]?.stdin).toBe('secret value\n')
  })

  it('survives a wrangler that exits without reading its input', async () => {
    const bin = join(dir, 'early-exit.mjs')
    await writeFile(bin, 'process.exit(4)\n')
    // Far more than a pipe buffer: the write fails with EPIPE once the process is gone.
    const res = await spawnWrangler(['d1', 'execute'], {
      cwd: dir,
      env: { NILPRESS_WRANGLER_BIN: bin },
      input: 'x'.repeat(8 * 1024 * 1024),
    })
    expect(res.code).toBe(4)
  })

  it("resolves wrangler's bin from the site", async () => {
    const pkg = join(dir, 'node_modules/wrangler')
    await mkdir(join(pkg, 'bin'), { recursive: true })
    await writeFile(
      join(pkg, 'package.json'),
      JSON.stringify({
        name: 'wrangler',
        version: '4.169.0',
        bin: { wrangler: './bin/wrangler.js' },
      }),
    )
    await cp(FAKE_WRANGLER, join(pkg, 'bin/wrangler.js'))
    const fake = fakeWrangler(dir)
    const { NILPRESS_WRANGLER_BIN: _, ...env } = fake.env
    const res = await spawnWrangler(['--version'], { cwd: dir, env })
    expect(res.code).toBe(0)
    expect((await fake.calls())[0]?.argv).toEqual(['--version'])
  })

  it('explains a missing wrangler', async () => {
    // In a child process without NODE_PATH: pnpm sets it for scripts, and Node's resolution
    // would find the workspace's wrangler through it.
    const { NODE_PATH: _, ...env } = process.env
    const script = `import { spawnWrangler } from ${JSON.stringify(WRANGLER_TS)}
spawnWrangler(['--version'], { cwd: ${JSON.stringify(dir)}, env: {} }).then(
  () => console.log('resolved'),
  (err) => console.log(err.message),
)`
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      env,
      encoding: 'utf8',
    })
    expect(out).toMatch(/wrangler is not installed in .*: install wrangler/)
  })
})
