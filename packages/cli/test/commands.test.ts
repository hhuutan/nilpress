import { existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import { checkVerifier } from '../../core/src/auth/password.ts'
import { parseTail, percentile } from '../src/bench.ts'
import type { Io } from '../src/cli.ts'
import { loadProject } from '../src/config.ts'
import { watchProject } from '../src/dev.ts'
import { renderStatements } from '../src/sql.ts'
import {
  type FakeWrangler,
  fakeWrangler,
  makeProject,
  runCli,
  type TempProject,
} from './helpers/project.ts'

const projects: TempProject[] = []
const servers: Server[] = []
async function site() {
  const p = await makeProject()
  projects.push(p)
  return p
}
afterEach(async () => {
  await Promise.all(projects.splice(0).map((p) => p.cleanup()))
  await Promise.all(servers.splice(0).map((s) => new Promise((done) => s.close(done))))
})

/** A stdin that is not a terminal and carries `text`. */
function piped(text: string): Io['stdin'] {
  const s = new PassThrough()
  s.end(text)
  return s
}

const PASSWORD = 'a-very-secret-password'

interface Seen {
  method: string
  url: string
  headers: IncomingMessage['headers']
  body: string
}

/** A local fake site (port 0). `answer` gets each request and returns [status, json body, headers]. */
async function fakeSite(
  answer: (req: Seen, n: number) => [number, unknown, Record<string, string | string[]>?],
) {
  const seen: Seen[] = []
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const entry: Seen = {
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }
      seen.push(entry)
      const [status, body, headers] = answer(entry, seen.length)
      res.writeHead(status, { 'content-type': 'application/json', ...headers })
      res.end(status === 204 || body === undefined ? undefined : JSON.stringify(body))
    })
  })
  servers.push(server)
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return { url, seen }
}

describe('user create', () => {
  it('renders statements that create a user who can sign in', async () => {
    const p = await site()
    const project = await loadProject(p.dir)
    const { core, config } = project
    const db = new DatabaseSync(':memory:')
    db.exec(core.renderMigration(core.diffSnapshots(null, core.snapshotFor(config)), 'test'))
    const salt = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString('base64url')
    const key = await core.deriveClientKey(PASSWORD, salt, 1000)
    const stmts = await core.buildCreateUserStatements(
      {
        email: "O'Brien@example.com",
        credential: { salt, key },
        name: "Pat O'Brien",
        roles: ['editor'],
      },
      { now: '2026-11-28T12:00:00.000Z' },
    )
    db.exec(renderStatements(stmts))
    const user = db.prepare('SELECT id, email, name, password_hash FROM np_users').get() as {
      id: string
      email: string
      name: string
      password_hash: string
    }
    expect(user.email).toBe("o'brien@example.com")
    expect(user.name).toBe("Pat O'Brien")
    expect(user.password_hash).toMatch(/^pbkdf2c-sha256\$600000\$/)
    expect(await checkVerifier(key, user.password_hash)).toBe('ok')
    const wrong = await core.deriveClientKey('wrong-password-here', salt, 1000)
    expect(await checkVerifier(wrong, user.password_hash)).toBe('mismatch')
    expect(db.prepare('SELECT role_id FROM np_user_roles WHERE user_id = ?').all(user.id)).toEqual([
      { role_id: 'editor' },
    ])
  })

  it('keeps the password out of logs, argv and the leftover file', async () => {
    const p = await site()
    const fw = fakeWrangler(p.dir)
    const r = await runCli(
      ['user', 'create', '--email', 'a@example.com', '--role', 'owner', '--password-stdin'],
      { cwd: p.dir, env: fw.env, stdin: piped(`${PASSWORD}\n`) },
    )
    expect(r.code).toBe(0)
    const calls = await fw.calls()
    expect(calls).toHaveLength(1)
    const argv = calls[0]?.argv ?? []
    expect(argv.slice(0, 3)).toEqual(['d1', 'execute', 'example-co'])
    expect(argv).toContain('--local')
    const file = argv[argv.indexOf('--file') + 1] as string
    expect(file).toBeTruthy()
    expect(existsSync(file)).toBe(false)
    expect(calls[0]?.file?.mode).toBe(0o600)
    expect(calls[0]?.file?.text).toContain("'a@example.com'")
    for (const text of [r.stdout, r.stderr, JSON.stringify(calls), calls[0]?.file?.text ?? '']) {
      expect(text).not.toContain(PASSWORD)
    }
  })

  it('refuses unknown roles, a missing role and a remote run without confirmation', async () => {
    const p = await site()
    const fw = fakeWrangler(p.dir)
    const run = (...args: string[]) =>
      runCli(['user', 'create', ...args], { cwd: p.dir, env: fw.env, stdin: piped(PASSWORD) })
    const unknown = await run('--email', 'a@example.com', '--role', 'superuser', '--password-stdin')
    expect(unknown.code).toBe(2)
    expect(unknown.stderr).toMatch(/built-in role ids only \(owner, admin, editor, viewer\)/)
    expect((await run('--email', 'a@example.com', '--password-stdin')).code).toBe(2)
    const remote = await run(
      '--email',
      'a@example.com',
      '--role',
      'owner',
      '--password-stdin',
      '--remote',
    )
    expect(remote.code).toBe(1)
    expect(remote.stderr).toMatch(/--yes/)
    expect(await fw.calls()).toEqual([])
  })

  it('needs a terminal or --password-stdin', async () => {
    const p = await site()
    const fw = fakeWrangler(p.dir)
    const r = await runCli(['user', 'create', '--email', 'a@example.com', '--role', 'owner'], {
      cwd: p.dir,
      env: fw.env,
      stdin: piped(''),
    })
    expect(r.code).toBe(1)
    expect(r.stderr).toMatch(/--password-stdin/)
  })

  it('user create explains an unmigrated database', async () => {
    const p = await site()
    const fw = fakeWrangler(p.dir)
    await fw.respond([
      {
        argv: ['d1', 'execute'],
        stderr: '✘ [ERROR] no such table: np_role_permissions: SQLITE_ERROR\n',
        code: 1,
      },
    ])
    const r = await runCli(
      ['user', 'create', '--email', 'a@example.com', '--role', 'owner', '--password-stdin'],
      { cwd: p.dir, env: fw.env, stdin: piped(PASSWORD) },
    )
    expect(r.code).toBe(1)
    expect(r.stderr).toContain(
      'The database has no Nilpress tables yet: run nilpress migrate apply --local (or --remote) first.',
    )
  })

  it('runs against the remote database with --yes', async () => {
    const p = await site()
    const fw = fakeWrangler(p.dir)
    const r = await runCli(
      [
        'user',
        'create',
        '--email',
        'a@example.com',
        '--role',
        'admin,editor',
        '--password-stdin',
        '--remote',
        '--yes',
      ],
      { cwd: p.dir, env: fw.env, stdin: piped(PASSWORD) },
    )
    expect(r.code).toBe(0)
    expect((await fw.calls())[0]?.argv).toContain('--remote')
  })
})

describe('user set-password', () => {
  const lookup = (rows: unknown[]) => ({
    argv: ['d1', 'execute', 'example-co', '--local', '--json'],
    stdout: JSON.stringify([{ results: rows, success: true }]),
  })

  it('refuses an unknown email', async () => {
    const p = await site()
    const fw = fakeWrangler(p.dir)
    await fw.respond([lookup([])])
    const r = await runCli(
      ['user', 'set-password', '--email', 'x@example.com', '--password-stdin'],
      {
        cwd: p.dir,
        env: fw.env,
        stdin: piped(PASSWORD),
      },
    )
    expect(r.code).toBe(1)
    expect(r.stderr).toMatch(/No user with that email/)
    const calls = await fw.calls()
    expect(calls.some((c) => c.argv.includes('--file'))).toBe(false)
    expect(calls[0]?.argv.at(-1)).toBe("SELECT id FROM np_users WHERE email = 'x@example.com'")
  })

  it('explains an unmigrated database', async () => {
    const p = await site()
    const fw = fakeWrangler(p.dir)
    await fw.respond([
      {
        argv: ['d1', 'execute'],
        stderr: '✘ [ERROR] no such table: np_users: SQLITE_ERROR\n',
        code: 1,
      },
    ])
    const r = await runCli(
      ['user', 'set-password', '--email', 'x@example.com', '--password-stdin'],
      { cwd: p.dir, env: fw.env, stdin: piped(PASSWORD) },
    )
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('run nilpress migrate apply --local (or --remote) first.')
  })

  it('sets the password through a rendered file', async () => {
    const p = await site()
    const fw = fakeWrangler(p.dir)
    await fw.respond([lookup([{ id: 'u1' }])])
    const r = await runCli(
      ['user', 'set-password', '--email', 'X@Example.com', '--password-stdin'],
      {
        cwd: p.dir,
        env: fw.env,
        stdin: piped(PASSWORD),
      },
    )
    expect(r.code).toBe(0)
    const call = (await fw.calls()).find((c) => c.argv.includes('--file'))
    expect(call?.file?.mode).toBe(0o600)
    expect(call?.file?.text).toMatch(
      /UPDATE np_users SET password_hash = 'pbkdf2c-sha256\$600000\$/,
    )
    expect(call?.file?.text).toContain("WHERE email = 'x@example.com'")
    expect(JSON.stringify(call)).not.toContain(PASSWORD)
    expect(existsSync(call?.argv[call.argv.indexOf('--file') + 1] as string)).toBe(false)
  })
})

describe('reindex, paths reconcile and cache purge', () => {
  const env = (fw: FakeWrangler) => ({
    ...fw.env,
    NILPRESS_TOKEN: 'np_secret',
  })

  it('loops until the cursor is null', async () => {
    const p = await site()
    const s = await fakeSite((_req, n) => [
      200,
      n < 3 ? { processed: 50, cursor: `pages:id${n}` } : { processed: 7, cursor: null },
    ])
    const r = await runCli(['reindex', '--url', s.url], {
      cwd: p.dir,
      env: env(fakeWrangler(p.dir)),
    })
    expect(r.code).toBe(0)
    expect(s.seen).toHaveLength(3)
    expect(s.seen.map((x) => JSON.parse(x.body))).toEqual([
      {},
      { cursor: 'pages:id1' },
      { cursor: 'pages:id2' },
    ])
    expect(s.seen[0]?.url).toBe('/api/v1/system/reindex')
    expect(s.seen[0]?.headers.authorization).toBe('Bearer np_secret')
    expect(r.stdout).toContain('Reindexed 107 entries. The search index is complete.\n')
  })

  it('counters recount loops the maintenance route until the cursor is null', async () => {
    const p = await site()
    const s = await fakeSite((_req, n) => [
      200,
      n < 3 ? { processed: 5, cursor: `pages:id${n}` } : { processed: 2, cursor: null },
    ])
    const r = await runCli(['counters', 'recount', '--url', s.url, '--collection', 'pages'], {
      cwd: p.dir,
      env: env(fakeWrangler(p.dir)),
    })
    expect(r.code).toBe(0)
    expect(s.seen.map((x) => x.url)).toEqual(Array(3).fill('/api/v1/system/counters/recount'))
    expect(s.seen.map((x) => JSON.parse(x.body))).toEqual([
      { collection: 'pages' },
      { collection: 'pages', cursor: 'pages:id1' },
      { collection: 'pages', cursor: 'pages:id2' },
    ])
    expect(r.stdout).toContain('Recounted 12 entries.\n')
    expect(r.stdout).not.toContain('search index')
  })

  it('handles a final empty batch after a page that ended at the limit', async () => {
    const p = await site()
    const s = await fakeSite((_req, n) => [
      200,
      n === 1 ? { processed: 50, cursor: 'pages:z' } : { processed: 0, cursor: null },
    ])
    const r = await runCli(['reindex', '--url', s.url], {
      cwd: p.dir,
      env: env(fakeWrangler(p.dir)),
    })
    expect(r.code).toBe(0)
    expect(s.seen).toHaveLength(2)
  })

  it('starts at --cursor and passes --collection', async () => {
    const p = await site()
    const s = await fakeSite(() => [200, { processed: 1, cursor: null }])
    const r = await runCli(
      ['reindex', '--url', s.url, '--collection', 'pages', '--cursor', 'pages:abc'],
      { cwd: p.dir, env: env(fakeWrangler(p.dir)) },
    )
    expect(r.code).toBe(0)
    expect(JSON.parse(s.seen[0]?.body ?? '')).toEqual({ collection: 'pages', cursor: 'pages:abc' })
  })

  it('refuses to send the token to a placeholder site.url', async () => {
    const p = await site()
    const s = await fakeSite(() => [200, { processed: 0, cursor: null }])
    const r = await runCli(['reindex'], { cwd: p.dir, env: env(fakeWrangler(p.dir)) })
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('still a placeholder')
    expect(s.seen).toHaveLength(0)
    const ok = await runCli(['reindex', '--url', s.url], {
      cwd: p.dir,
      env: env(fakeWrangler(p.dir)),
    })
    expect(ok.code).toBe(0)
    expect(s.seen).toHaveLength(1)
  })

  it('refuses to send the token over http to a remote host', async () => {
    const p = await site()
    const r = await runCli(['reindex', '--url', 'http://staging.example.net'], {
      cwd: p.dir,
      env: env(fakeWrangler(p.dir)),
    })
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('not https')
  })

  it('does not follow a redirect', async () => {
    const p = await site()
    const other = await fakeSite(() => [200, { processed: 0, cursor: null }])
    const s = await fakeSite(() => [307, {}, { location: `${other.url}/api/v1/system/reindex` }])
    const r = await runCli(['reindex', '--url', s.url], {
      cwd: p.dir,
      env: env(fakeWrangler(p.dir)),
    })
    expect(r.code).toBe(1)
    expect(r.stderr).toContain(other.url)
    expect(other.seen).toHaveLength(0)
  })

  it('needs NILPRESS_TOKEN', async () => {
    const p = await site()
    const r = await runCli(['reindex', '--url', 'http://127.0.0.1:1'], { cwd: p.dir })
    expect(r.code).toBe(1)
    expect(r.stderr).toMatch(/NILPRESS_TOKEN/)
  })

  it('prints the resume command on a network error', async () => {
    const p = await site()
    const s = await fakeSite((_req, n) => [200, { processed: 50, cursor: `pages:p${n}` }])
    let calls = 0
    servers[0]?.on('request', () => {
      // After the second answer, drop the connection of the next request.
      if (++calls === 2) servers[0]?.close()
    })
    const r = await runCli(['reindex', '--url', s.url, '--collection', 'pages'], {
      cwd: p.dir,
      env: env(fakeWrangler(p.dir)),
    })
    expect(r.code).toBe(1)
    expect(r.stderr).toMatch(/Could not reach/)
    expect(r.stderr).toMatch(/nilpress reindex --collection pages --cursor pages:p2/)
  })

  it('prints a command that starts again when the reindex gives up on old rows', async () => {
    const p = await site()
    // The cursor of that call starts after old rows that are left: going on from it never ends.
    const s = await fakeSite((_req, n) =>
      n === 1
        ? [200, { processed: 50, cursor: 'pages:~old:20:7' }]
        : [409, { error: { code: 'conflict', message: 'still has rows of an older version' } }],
    )
    const run = (...args: string[]) =>
      runCli(['reindex', '--url', s.url, ...args], { cwd: p.dir, env: env(fakeWrangler(p.dir)) })
    const r = await run('--collection', 'pages')
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('still has rows of an older version')
    expect(r.stderr).toContain('Stop what keeps writing search rows of an older version')
    expect(r.stderr).toContain(`\n  nilpress reindex --collection pages --url ${s.url}\n`)
    expect(r.stderr).not.toContain('--cursor')
    // Also when the run was given the cursor.
    const resumed = await run('--cursor', 'pages:~old:20:7')
    expect(resumed.code).toBe(1)
    expect(resumed.stderr).toContain(`\n  nilpress reindex --url ${s.url}\n`)
    expect(resumed.stderr).not.toContain('--cursor')
  })

  it('reports an HTTP error with the permission hint', async () => {
    const p = await site()
    const s = await fakeSite(() => [403, { error: { code: 'forbidden' } }])
    const r = await runCli(['reindex', '--url', s.url], {
      cwd: p.dir,
      env: env(fakeWrangler(p.dir)),
    })
    expect(r.code).toBe(1)
    expect(r.stderr).toMatch(/403.*settings\.manage/)
  })

  it('reconcile ends with a cache purge', async () => {
    const p = await site()
    const s = await fakeSite((req, n) =>
      req.url.endsWith('/cache/purge')
        ? [200, { mode: 'purge', purged: true, queued: 0 }]
        : [200, n < 2 ? { processed: 50, cursor: 'pages:a' } : { processed: 2, cursor: null }],
    )
    const r = await runCli(['paths', 'reconcile', '--url', s.url], {
      cwd: p.dir,
      env: env(fakeWrangler(p.dir)),
    })
    expect(r.code).toBe(0)
    expect(s.seen.map((x) => x.url)).toEqual([
      '/api/v1/system/paths/reconcile',
      '/api/v1/system/paths/reconcile',
      '/api/v1/system/cache/purge',
    ])
    expect(r.stdout).toMatch(/mode purge, purged: yes, queued 0/)
  })

  it('reconcile does not purge after a failed run', async () => {
    const p = await site()
    const s = await fakeSite(() => [500, { error: 'boom' }])
    const r = await runCli(['paths', 'reconcile', '--url', s.url], {
      cwd: p.dir,
      env: env(fakeWrangler(p.dir)),
    })
    expect(r.code).toBe(1)
    expect(s.seen.map((x) => x.url)).toEqual(['/api/v1/system/paths/reconcile'])
  })

  it('cache purge prints mode, purged and queued', async () => {
    const p = await site()
    const s = await fakeSite(() => [200, { mode: 'purge', purged: false, queued: 12 }])
    const r = await runCli(['cache', 'purge', '--url', s.url], {
      cwd: p.dir,
      env: env(fakeWrangler(p.dir)),
    })
    expect(r.code).toBe(0)
    expect(r.stdout).toMatch(/mode purge, purged: no, queued 12/)
  })

  it('cache purge refuses an unexpected response shape', async () => {
    const p = await site()
    const s = await fakeSite(() => [200, { mode: 'purge', purged: 1, queued: 0 }])
    const r = await runCli(['cache', 'purge', '--url', s.url], {
      cwd: p.dir,
      env: env(fakeWrangler(p.dir)),
    })
    expect(r.code).toBe(1)
    expect(r.stderr).toMatch(/cache\/purge answered with an unexpected body/)
  })

  it('stops when the site returns the same cursor again', async () => {
    const p = await site()
    const s = await fakeSite(() => [200, { processed: 50, cursor: 'pages:stuck' }])
    const r = await runCli(['reindex', '--url', s.url], {
      cwd: p.dir,
      env: env(fakeWrangler(p.dir)),
    })
    expect(r.code).toBe(1)
    expect(s.seen).toHaveLength(2)
    expect(r.stderr).toMatch(/returned the cursor it was given \(pages:stuck\)/)
  })
})

describe('dev', () => {
  it('never caches and runs wrangler dev on the dev entry', async () => {
    const p = await site()
    const fw = fakeWrangler(p.dir)
    const r = await runCli(['dev', '--port', '8799'], { cwd: p.dir, env: fw.env })
    expect(r.code).toBe(0)
    const entry = await p.read('.nilpress/dev-worker.ts')
    expect(entry).toContain("cacheVersion: 'dev'")
    expect(entry).toContain('purgeClient: null')
    expect(entry).toContain('dev: true')
    expect(entry).toContain('cache: noCache')
    expect(entry).toContain('match: async () => undefined')
    expect(entry).toContain('put: async () => {}')
    expect(entry).toContain('delete: async () => false')
    const calls = await fw.calls()
    expect(calls.map((c) => c.argv)).toEqual([['dev', '.nilpress/dev-worker.ts', '--port', '8799']])
    expect(calls[0]?.env.CI).toBe('1')
    expect(existsSync(join(p.dir, '.dev.vars'))).toBe(false)
  })

  it('rejects a bad port', async () => {
    const p = await site()
    const r = await runCli(['dev', '--port', 'abc'], { cwd: p.dir, env: fakeWrangler(p.dir).env })
    expect(r.code).toBe(2)
  })

  it('rebuilds on a change and survives a failed rebuild', async () => {
    const p = await site()
    let builds = 0
    let failNext = false
    const errors: unknown[] = []
    const watcher = watchProject(
      p.dir,
      async () => {
        builds++
        if (failNext) throw new Error('syntax error in theme')
      },
      (err) => errors.push(err),
      30,
    )
    const until = async (cond: () => boolean) => {
      for (let i = 0; i < 100 && !cond(); i++) await new Promise((r) => setTimeout(r, 50))
      expect(cond()).toBe(true)
    }
    try {
      await new Promise((r) => setTimeout(r, 100))
      await p.write('theme/a.txt', '1')
      await until(() => builds === 1)
      failNext = true
      await p.write('theme/a.txt', '2')
      await until(() => errors.length === 1)
      expect((errors[0] as Error).message).toMatch(/syntax error/)
      failNext = false
      await p.write('theme/a.txt', '3')
      await until(() => builds === 3)
      await p.write('public/new.txt', 'x')
      await until(() => builds === 4)
      await p.edit('nilpress.config.ts', (t) => `${t}\n`)
      await until(() => builds === 5)
    } finally {
      watcher.close()
    }
  })
})

describe('deploy', () => {
  const bookmark = {
    argv: ['d1', 'time-travel', 'info'],
    stdout: JSON.stringify({ bookmark: '00000085-0000024c-4c6a' }),
  }
  const applied = {
    argv: ['d1', 'execute'],
    stdout: JSON.stringify([{ results: [], success: true }]),
  }

  it('builds, checks, migrates, then deploys', async () => {
    const p = await site()
    expect((await runCli(['migrate', 'generate'], { cwd: p.dir })).code).toBe(0)
    const fw = fakeWrangler(p.dir)
    // A silent deploy: the fake's default output would go to the test runner's stdout.
    await fw.respond([bookmark, applied, { argv: ['deploy'] }])
    const r = await runCli(['deploy', '--yes'], { cwd: p.dir, env: fw.env })
    expect(r.stderr).toBe('')
    expect(r.code).toBe(0)
    const argvs = (await fw.calls()).map((c) => c.argv.slice(0, 3).join(' '))
    expect(argvs).toEqual([
      'd1 execute example-co',
      'd1 time-travel info',
      'd1 migrations apply',
      'deploy',
    ])
    expect(r.stdout).toMatch(/Time Travel bookmark.*00000085-0000024c-4c6a/)
    expect(existsSync(join(p.dir, '.nilpress/worker.ts'))).toBe(true)
  })

  it('stops before any wrangler call when doctor finds a problem', async () => {
    const p = await site()
    await p.edit('wrangler.jsonc', (t) => t.replace('2f8c3a1e-6b4d-4e2a-9c7f-1d5e8b0a4c3f', 'TODO'))
    const fw = fakeWrangler(p.dir)
    const r = await runCli(['deploy', '--yes'], { cwd: p.dir, env: fw.env })
    expect(r.code).toBe(1)
    expect(r.stdout).toMatch(/✗/)
    expect(r.stderr).toMatch(/nothing was deployed/)
    expect(await fw.calls()).toEqual([])
  })

  it('does not deploy when the migrations fail', async () => {
    const p = await site()
    await runCli(['migrate', 'generate'], { cwd: p.dir })
    const fw = fakeWrangler(p.dir)
    await fw.respond([
      bookmark,
      applied,
      { argv: ['d1', 'migrations', 'apply'], code: 1, stderr: 'boom' },
    ])
    const r = await runCli(['deploy', '--yes'], { cwd: p.dir, env: fw.env })
    expect(r.code).toBe(1)
    expect(r.stderr).toMatch(/migrations of the remote database example-co did not complete/)
    expect((await fw.calls()).some((c) => c.argv[0] === 'deploy')).toBe(false)
  })

  it('says which database was migrated when DB_AUX fails', async () => {
    const p = await site()
    await p.edit('nilpress.config.ts', (t) =>
      t.replace(
        'export default defineConfig({\n',
        'export default defineConfig({\n  auxDatabase: true,\n',
      ),
    )
    await p.edit('wrangler.jsonc', (t) =>
      t.replace(
        '"migrations_dir": "migrations" // nilpress migrate generate writes here\n    }\n',
        '"migrations_dir": "migrations" // nilpress migrate generate writes here\n    },\n    { "binding": "DB_AUX", "database_name": "example-co-aux", "database_id": "7d1e0c2b-3a4f-4b5c-8d6e-9f0a1b2c3d4e", "migrations_dir": "migrations-aux" }\n',
      ),
    )
    expect((await runCli(['migrate', 'generate'], { cwd: p.dir })).code).toBe(0)
    const fw = fakeWrangler(p.dir)
    await fw.respond([
      bookmark,
      applied,
      { argv: ['d1', 'migrations', 'apply', 'example-co-aux'], code: 1, stderr: 'boom' },
    ])
    const r = await runCli(['deploy', '--yes'], { cwd: p.dir, env: fw.env })
    expect(r.code).toBe(1)
    expect(r.stderr).not.toMatch(/Migrations were not applied/)
    expect(r.stderr).toMatch(/example-co was migrated/)
    expect(r.stderr).toMatch(/migrations of the remote database example-co-aux did not complete/)
    expect((await fw.calls()).some((c) => c.argv[0] === 'deploy')).toBe(false)
  })
})

describe('bench', () => {
  const page = { 'x-nilpress-cache': 'BYPASS' }

  it('requests the preview with the token', async () => {
    const p = await site()
    const s = await fakeSite(() => [200, {}, page])
    const r = await runCli(
      ['bench', '--remote', '--url', s.url, '--path', '/about', '--runs', '4'],
      {
        cwd: p.dir,
        env: { NILPRESS_TOKEN: 'np_secret' },
      },
    )
    expect(r.code).toBe(0)
    expect(s.seen).toHaveLength(4)
    for (const req of s.seen) {
      expect(req.url).toBe('/about?preview=1')
      expect(req.headers.authorization).toBe('Bearer np_secret')
    }
    expect(r.stdout).toMatch(/wrangler tail --format json > tail\.json/)
    expect(r.stdout).toMatch(/preview render {2}n=4/)
  })

  it('--login makes 5 logins, 1 password change and a logout', async () => {
    const p = await site()
    const s = await fakeSite((req) =>
      req.url === '/api/v1/auth/salt'
        ? [200, { salt: 'AAECAwQFBgcICQoLDA0ODw', iterations: 600000, algorithm: 'pbkdf2-sha256' }]
        : req.url === '/api/v1/auth/login'
          ? [200, { user: {} }, { 'set-cookie': '__Host-np_session=abc; Path=/; HttpOnly' }]
          : req.url.startsWith('/api/v1/auth/')
            ? [204, undefined]
            : [200, {}, page],
    )
    const r = await runCli(
      [
        'bench',
        '--remote',
        '--url',
        s.url,
        '--runs',
        '1',
        '--login',
        '--email',
        'a@example.com',
        '--password-stdin',
      ],
      { cwd: p.dir, env: { NILPRESS_TOKEN: 'np_secret' }, stdin: piped(`${PASSWORD}\n`) },
    )
    expect(r.stderr).toBe('')
    expect(r.code).toBe(0)
    const auth = s.seen.filter((x) => x.url.startsWith('/api/v1/auth/'))
    expect(auth.map((x) => x.url)).toEqual([
      '/api/v1/auth/salt',
      ...Array(5).fill('/api/v1/auth/login'),
      '/api/v1/auth/password',
      '/api/v1/auth/logout',
    ])
    for (const req of auth) expect(req.headers.origin).toBe(s.url)
    expect(JSON.parse(auth[0]?.body ?? '')).toEqual({ email: 'a@example.com' })
    const { core } = await loadProject(p.dir)
    const key = await core.deriveClientKey(PASSWORD, 'AAECAwQFBgcICQoLDA0ODw')
    for (const login of auth.slice(1, 6)) {
      expect(JSON.parse(login.body ?? '')).toEqual({ email: 'a@example.com', key })
    }
    expect(auth[6]?.headers.cookie).toBe('__Host-np_session=abc')
    const change = JSON.parse(auth[6]?.body ?? '')
    expect(Object.keys(change).sort()).toEqual(['currentKey', 'newKey', 'newSalt'])
    expect(change.currentKey).toBe(key)
    expect(change.newSalt).toHaveLength(22)
    expect(change.newKey).toBe(await core.deriveClientKey(PASSWORD, change.newSalt))
    expect(auth.map((x) => x.body ?? '').join('')).not.toContain(PASSWORD)
    expect(r.stdout).not.toContain(PASSWORD)
  })

  it('needs --remote and a token', async () => {
    const p = await site()
    expect((await runCli(['bench', '--url', 'http://127.0.0.1:1'], { cwd: p.dir })).code).toBe(2)
    expect(
      (await runCli(['bench', '--remote', '--url', 'http://127.0.0.1:1'], { cwd: p.dir })).code,
    ).toBe(1)
  })

  it('never sends the token to another origin', async () => {
    const p = await site()
    const s = await fakeSite(() => [200, {}, page])
    const env = { NILPRESS_TOKEN: 'np_secret' }
    // `/\t/host` passes the prefix check but resolves to another host: the origin check stops it.
    const paths = [
      '//other.example/x',
      '/\\other.example/x',
      'https://other.example/x',
      '/\t/other.example/x',
    ]
    for (const path of paths) {
      const r = await runCli(['bench', '--remote', '--url', s.url, '--path', path, '--runs', '1'], {
        cwd: p.dir,
        env,
      })
      expect({ path, code: r.code }).toEqual({ path, code: 2 })
      expect(r.stderr).toMatch(/--path/)
    }
    expect(s.seen).toEqual([])
  })

  it('never follows a redirect', async () => {
    const p = await site()
    const other = await fakeSite(() => [200, {}, page])
    const env = { NILPRESS_TOKEN: 'np_secret' }
    const moved = (path: string) => ({ location: `${other.url}${path}` })

    const preview = await fakeSite((req) => [307, {}, moved(req.url)])
    const r = await runCli(['bench', '--remote', '--url', preview.url, '--runs', '1'], {
      cwd: p.dir,
      env,
    })
    expect(r.code).toBe(1)
    expect(r.stderr).toMatch(/answered 307 with Location http:\/\/127\.0\.0\.1:\d+\/\?preview=1/)

    const login = await fakeSite((req) =>
      req.url.startsWith('/api/v1/auth/') ? [308, {}, moved(req.url)] : [200, {}, page],
    )
    const l = await runCli(
      [
        'bench',
        '--remote',
        '--url',
        login.url,
        '--runs',
        '1',
        '--login',
        '--email',
        'a@example.com',
        '--password-stdin',
      ],
      { cwd: p.dir, env, stdin: piped(`${PASSWORD}\n`) },
    )
    expect(l.code).toBe(1)
    expect(l.stderr).toMatch(/POST \/api\/v1\/auth\/salt answered 308 with Location/)
    expect(l.stderr).not.toContain(PASSWORD)
    expect(other.seen).toEqual([])
  })

  it('turns an invalid --url into a usage error', async () => {
    const p = await site()
    const env = { NILPRESS_TOKEN: 'np_secret' }
    for (const url of ['not a url', 'ftp://www.example.com']) {
      const r = await runCli(['bench', '--remote', '--url', url, '--runs', '1'], {
        cwd: p.dir,
        env,
      })
      expect({ url, code: r.code }).toEqual({ url, code: 2 })
      expect(r.stderr).toMatch(/--url/)
    }
  })

  it('reports p50/p95 CPU time and the outcomes per request kind from a tail file', async () => {
    const p = await site()
    const s = await fakeSite(() => [200, {}, page])
    const event = (cpuTime: number, url: string, outcome = 'ok') =>
      JSON.stringify({
        outcome,
        cpuTime,
        wallTime: 20,
        event: { request: { url, method: 'GET' } },
      })
    const lines = [
      ...[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => event(n, 'https://example.com/?preview=1')),
      event(14, 'https://example.com/api/v1/auth/login').replace('GET', 'POST'),
      event(61, 'https://example.com/api/v1/auth/login', 'exceededCpu').replace('GET', 'POST'),
      'not json',
    ]
    await writeFile(join(p.dir, 'tail.json'), `${lines.join('\n')}\n`)
    const r = await runCli(
      ['bench', '--remote', '--url', s.url, '--runs', '1', '--tail-file', 'tail.json'],
      {
        cwd: p.dir,
        env: { NILPRESS_TOKEN: 'np_secret' },
      },
    )
    expect(r.code).toBe(0)
    // `--runs` given: the renders run first, then the file is summarised.
    expect(s.seen).toHaveLength(1)
    expect(r.stdout).toMatch(
      /GET \/ \(preview\) {2}n=10 {2}p50 5\.0 ms {2}p95 10\.0 ms {2}max 10\.0 ms {2}outcome ok=10\n/,
    )
    expect(r.stdout).toMatch(
      /POST \/api\/v1\/auth\/login {2}n=2 .*max 61\.0 ms {2}outcome exceededCpu=1, ok=1\n/,
    )
    expect(r.stdout).not.toMatch(/OVER|within the 10 ms/)
    expect(r.stdout).toMatch(/1 request ended with outcome exceededCpu/)
    expect(r.stdout).toMatch(/POST \/api\/v1\/auth\/login {2}cpu 61\.0 ms {2}outcome exceededCpu/)
    expect(r.stdout).toMatch(/enforced per isolate: an isolate may exceed it for about 2000 ms/)
  })

  it('reads a recorded tail file alone, without requests, a token or --remote', async () => {
    const p = await site()
    const lines = [
      JSON.stringify({
        outcome: 'ok',
        cpuTime: 9,
        event: { request: { url: 'https://example.com/', method: 'GET' } },
      }),
    ]
    await writeFile(join(p.dir, 'tail.json'), `${lines.join('\n')}\n`)
    const r = await runCli(['bench', '--tail-file', 'tail.json'], { cwd: p.dir, env: {} })
    expect(r.stderr).toBe('')
    expect(r.code).toBe(0)
    expect(r.stdout).not.toMatch(/Benchmarking/)
    expect(r.stdout).toMatch(/GET \/ {2}n=1 {2}p50 9\.0 ms .*outcome ok=1/)
    expect(r.stdout).not.toMatch(/ended with outcome exceededCpu|outcome is not ok/)

    const missing = await runCli(['bench', '--tail-file', 'nope.json'], { cwd: p.dir, env: {} })
    expect(missing.code).toBe(1)
    expect(missing.stderr).toMatch(/Cannot read nope\.json/)
  })

  it('parses the pretty-printed multi-line events wrangler tail --format json writes', () => {
    // wrangler 4 writes each event as an indented object over many lines, one after another.
    const recorded = `{
  "wallTime": 41,
  "cpuTime": 39,
  "truncated": false,
  "executionModel": "stateless",
  "outcome": "ok",
  "scriptName": "example-co",
  "diagnosticsChannelEvents": [],
  "exceptions": [],
  "logs": [
    {
      "message": [
        "a log line with } and { and an escaped \\" quote"
      ],
      "level": "log",
      "timestamp": 1764316800000
    }
  ],
  "eventTimestamp": 1764316800000,
  "event": {
    "request": {
      "url": "https://www.example.com/api/v1/auth/login",
      "method": "POST",
      "headers": {
        "content-type": "application/json"
      }
    },
    "response": {
      "status": 200
    }
  },
  "entrypoint": "default"
}
{
  "wallTime": 66,
  "cpuTime": 12,
  "truncated": false,
  "executionModel": "stateless",
  "outcome": "exceededCpu",
  "scriptName": "example-co",
  "diagnosticsChannelEvents": [],
  "exceptions": [],
  "logs": [],
  "eventTimestamp": 1764316801000,
  "event": {
    "request": {
      "url": "https://www.example.com/?preview=1",
      "method": "GET",
      "headers": {}
    },
    "response": {
      "status": 200
    }
  },
  "entrypoint": "default"
}
`
    const report = parseTail(recorded)
    expect(report.events).toBe(2)
    expect(report.skipped).toBe(0)
    expect(report.kinds).toEqual([
      {
        kind: 'GET / (preview)',
        count: 1,
        p50: 12,
        p95: 12,
        max: 12,
        outcomes: { exceededCpu: 1 },
      },
      { kind: 'POST /api/v1/auth/login', count: 1, p50: 39, p95: 39, max: 39, outcomes: { ok: 1 } },
    ])
    expect(report.flagged).toEqual([{ kind: 'GET / (preview)', cpu: 12, outcome: 'exceededCpu' }])

    // Noise between events is skipped a line at a time; an unbalanced brace does not swallow the
    // events after it. One event per line keeps working, and values may follow on one line.
    const one = (cpuTime: number) =>
      JSON.stringify({
        outcome: 'ok',
        cpuTime,
        event: { request: { url: 'https://www.example.com/about', method: 'GET' } },
      })
    const mixed = [
      'Successfully created tail, expires at 2026-11-28T12:00:00Z',
      '{ not json',
      one(3),
      `${one(4)} ${one(5)}`,
      '42',
      recorded,
    ].join('\n')
    const r = parseTail(mixed)
    expect(r.events).toBe(5)
    expect(r.skipped).toBe(3)
    expect(r.kinds.find((k) => k.kind === 'GET /about')).toMatchObject({ count: 3, max: 5 })
  })

  it('explains a tail file without CPU times', () => {
    const line = JSON.stringify({ outcome: 'ok', event: { request: { url: 'https://x.test/' } } })
    expect(() => parseTail(`${line}\n`)).toThrow(/none with a CPU time.*outcome, event/)
    expect(() => parseTail('')).toThrow(/no JSON events/)
    expect(() => parseTail('Connected to example-co, waiting for logs...\n')).toThrow(
      /no JSON events/,
    )
    expect(percentile([1, 2, 3, 4], 50)).toBe(2)
  })
})

describe('files', () => {
  it('the temp SQL directory is removed even when wrangler fails', async () => {
    const p = await site()
    const fw = fakeWrangler(p.dir)
    await fw.respond([
      { argv: ['d1', 'execute'], code: 1, stderr: 'UNIQUE constraint failed: np_users.email' },
    ])
    const r = await runCli(
      ['user', 'create', '--email', 'a@example.com', '--role', 'owner', '--password-stdin'],
      { cwd: p.dir, env: fw.env, stdin: piped(PASSWORD) },
    )
    expect(r.code).toBe(1)
    expect(r.stderr).toMatch(/set-password/)
    const file = (await fw.calls())[0]?.argv.at(-2) as string
    expect(existsSync(file)).toBe(false)
    expect(existsSync(join(file, '..'))).toBe(false)
  })
})
