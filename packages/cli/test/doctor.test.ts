import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { loadProject, parseJsonc } from '../src/config.ts'
import { checkTurnstile } from '../src/doctor.ts'
import { makeProject, runCli, type TempProject } from './helpers/project.ts'

let project: TempProject | undefined
afterEach(async () => {
  await project?.cleanup()
  project = undefined
})

// biome-ignore lint/suspicious/noExplicitAny: test edits of free-form wrangler.jsonc
type Json = any

async function editWrangler(p: TempProject, fn: (w: Json) => void): Promise<void> {
  await p.edit('wrangler.jsonc', (text) => {
    const w = parseJsonc(text) as Json
    fn(w)
    return `${JSON.stringify(w, null, 2)}\n`
  })
}

/** Writes `.nilpress/public/_headers` as `nilpress build` does, for the current config. */
async function writeHeaders(p: TempProject, change: (s: string) => string = (s) => s) {
  const loaded = await loadProject(p.dir)
  const text = `${loaded.core.adminHeadersFile(loaded.config)}\n/assets/*\n  Cache-Control: public, max-age=31536000, immutable\n`
  await p.write('.nilpress/public/_headers', change(text))
}

/** Configures both Turnstile keys, so doctor has no sign-in protection warning. */
async function withTurnstile(p: TempProject): Promise<void> {
  await editWrangler(p, (w) => {
    w.vars.TURNSTILE_SITE_KEY = '0x4AAAAAAAexample'
  })
  await p.write('.dev.vars', 'TURNSTILE_SECRET_KEY=test-secret\n')
}

async function doctor(p: TempProject, env: NodeJS.ProcessEnv = {}) {
  const res = await runCli(['doctor'], { cwd: p.dir, env })
  const lines = res.stdout.split('\n')
  return {
    ...res,
    lines,
    ok: lines.filter((l) => l.startsWith('✓ ')),
    fails: lines.filter((l) => l.startsWith('✗ ')),
    warns: lines.filter((l) => l.startsWith('! ')),
    /** The indented hint line after the first line matching `re`. */
    hintAfter(re: RegExp): string | undefined {
      const i = lines.findIndex((l) => re.test(l))
      const next = lines[i + 1]
      return i >= 0 && next?.startsWith('  ') ? next.trim() : undefined
    },
  }
}

describe('nilpress doctor', () => {
  it('doctor passes on a good fixture', async () => {
    project = await makeProject()
    await writeHeaders(project)
    await withTurnstile(project)
    const res = await doctor(project)
    expect(res.fails).toEqual([])
    expect(res.warns).toEqual([])
    expect(res.ok.length).toBeGreaterThanOrEqual(10)
    expect(res.code).toBe(0)
  })

  it('warns when password sign-in has no Turnstile on a public host', async () => {
    project = await makeProject()
    await writeHeaders(project)
    const res = await doctor(project)
    expect(res.fails).toEqual([])
    expect(res.warns).toEqual([
      '! Turnstile is not configured: password sign-in is limited only per address and by a slow per-account backoff',
    ])
    expect(res.hintAfter(/Turnstile is not configured/)).toBe(
      'set TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY, or add the rate limiting rule in docs/deployment.md#waf-rate-limits',
    )
    expect(res.code).toBe(0)
  })

  it('warns when the site is not built yet', async () => {
    project = await makeProject()
    await withTurnstile(project)
    const res = await doctor(project)
    expect(res.fails).toEqual([])
    expect(res.warns).toHaveLength(1)
    expect(res.warns[0]).toMatch(/not built yet/)
    expect(res.hintAfter(/not built yet/)).toMatch(/nilpress build/)
    expect(res.code).toBe(0)
  })

  it('doctor flags missing bindings', async () => {
    project = await makeProject()
    await writeHeaders(project)
    await editWrangler(project, (w) => {
      w.r2_buckets = w.r2_buckets.filter((b: Json) => b.binding !== 'MEDIA')
      delete w.triggers
    })
    const res = await doctor(project)
    expect(res.fails).toHaveLength(2)
    expect(res.fails.join('\n')).toMatch(/MEDIA/)
    expect(res.fails.join('\n')).toMatch(/\* \* \* \* \*/)
    expect(res.hintAfter(/✗ .*MEDIA/)).toMatch(/r2_buckets/)
    expect(res.hintAfter(/✗ .*triggers\.crons/)).toMatch(/triggers/)
    expect(res.stdout).toMatch(/2 problems/)
    expect(res.code).toBe(1)
  })

  it('flags a form with attachments and no FORM_FILES bucket', async () => {
    project = await makeProject()
    await writeHeaders(project)
    await editWrangler(project, (w) => {
      w.r2_buckets = w.r2_buckets.filter((b: Json) => b.binding !== 'FORM_FILES')
    })
    const res = await doctor(project)
    expect(res.fails).toHaveLength(1)
    expect(res.fails[0]).toMatch(/FORM_FILES/)
    expect(res.fails[0]).toMatch(/quote-request/)
    expect(res.code).toBe(1)
  })

  it('does not ask for FORM_FILES without attachments fields', async () => {
    project = await makeProject()
    await project.edit('nilpress.config.ts', (s) =>
      s.replace('photos: attachments({ max: 3 }),', ''),
    )
    await writeHeaders(project)
    await editWrangler(project, (w) => {
      w.r2_buckets = w.r2_buckets.filter((b: Json) => b.binding !== 'FORM_FILES')
    })
    const res = await doctor(project)
    expect(res.fails).toEqual([])
    expect(res.code).toBe(0)
  })

  it('flags _headers with a different CSP', async () => {
    project = await makeProject()
    await writeHeaders(project, (s) =>
      s.replaceAll('https://media.example.com', 'https://old-media.example.com'),
    )
    const res = await doctor(project)
    expect(res.fails).toHaveLength(1)
    expect(res.fails[0]).toMatch(/_headers/)
    expect(res.fails[0]).toMatch(/Content-Security-Policy/)
    expect(res.hintAfter(/✗ .*_headers/)).toMatch(/nilpress build/)
    expect(res.code).toBe(1)
  })

  it('flags a built site without _headers', async () => {
    project = await makeProject()
    await project.write('.nilpress/public/index.txt', 'x')
    const res = await doctor(project)
    expect(res.fails).toHaveLength(1)
    expect(res.fails[0]).toMatch(/_headers/)
    expect(res.code).toBe(1)
  })

  it('flags TODO-prefixed D1 ids with the wrangler create hint', async () => {
    project = await makeProject()
    await writeHeaders(project)
    await editWrangler(project, (w) => {
      w.d1_databases[0].database_id = 'TODO-db-id'
    })
    const res = await doctor(project)
    expect(res.fails).toEqual(['✗ D1 binding DB has database_id "TODO-db-id"'])
    expect(res.hintAfter(/✗ .*database_id/)).toMatch(/wrangler d1 create example-co/)
    expect(res.code).toBe(1)
  })

  it('accepts real bucket names and still flags an empty bucket name', async () => {
    project = await makeProject()
    await writeHeaders(project)
    await editWrangler(project, (w) => {
      w.r2_buckets[0].bucket_name = 'example-co-media'
      w.r2_buckets[1].bucket_name = 'example-co-form-files'
    })
    expect((await doctor(project)).fails).toEqual([])
    await editWrangler(project, (w) => {
      w.r2_buckets[0].bucket_name = ''
    })
    const res = await doctor(project)
    expect(res.fails).toHaveLength(1)
    expect(res.hintAfter(/✗ .*MEDIA/)).toMatch(/wrangler r2 bucket create/)
  })

  it('flags auxDatabase without a DB_AUX binding', async () => {
    project = await makeProject()
    await writeHeaders(project)
    await project.edit('nilpress.config.ts', (s) =>
      s.replace(
        'export default defineConfig({\n',
        'export default defineConfig({\n  auxDatabase: true,\n',
      ),
    )
    const res = await doctor(project)
    expect(res.code).toBe(1)
    expect(res.fails).toEqual([expect.stringContaining('no D1 binding DB_AUX')])
    expect(res.hintAfter(/no D1 binding DB_AUX/)).toMatch(/"migrations_dir": "migrations-aux"/)

    await editWrangler(project, (w) => {
      w.d1_databases.push({
        binding: 'DB_AUX',
        database_name: 'example-co-aux',
        database_id: 'TODO',
        migrations_dir: 'migrations',
      })
    })
    const wrong = await doctor(project)
    expect(wrong.fails).toEqual([
      '✗ D1 binding DB_AUX has migrations_dir "migrations", not "migrations-aux"',
      '✗ D1 binding DB_AUX has database_id "TODO"',
    ])

    await editWrangler(project, (w) => {
      w.d1_databases[1].migrations_dir = 'migrations-aux'
      w.d1_databases[1].database_id = '7d1e0c2b-3a4f-4b5c-8d6e-9f0a1b2c3d4e'
    })
    const good = await doctor(project)
    expect(good.fails).toEqual([])
    expect(good.ok).toContain('✓ D1 binding DB_AUX (example-co-aux)')
  })

  it('flags DB and DB_AUX sharing a database', async () => {
    project = await makeProject()
    await writeHeaders(project)
    await project.edit('nilpress.config.ts', (s) =>
      s.replace(
        'export default defineConfig({\n',
        'export default defineConfig({\n  auxDatabase: true,\n',
      ),
    )
    await editWrangler(project, (w) => {
      w.d1_databases.push({
        ...w.d1_databases[0],
        binding: 'DB_AUX',
        migrations_dir: 'migrations-aux',
      })
    })
    const sameBoth = await doctor(project)
    expect(sameBoth.code).toBe(1)
    expect(sameBoth.fails).toEqual([
      expect.stringMatching(/DB and DB_AUX use the same D1 database/),
    ])
    expect(sameBoth.hintAfter(/same D1 database/)).toMatch(/auxDatabase: false/)

    await editWrangler(project, (w) => {
      w.d1_databases[1].database_name = 'example-co-aux'
    })
    const sameId = await doctor(project)
    expect(sameId.fails).toEqual([expect.stringMatching(/DB and DB_AUX use the same D1 database/)])

    await editWrangler(project, (w) => {
      w.d1_databases[1].database_id = '7d1e0c2b-3a4f-4b5c-8d6e-9f0a1b2c3d4e'
      w.d1_databases[1].database_name = w.d1_databases[0].database_name
    })
    const sameName = await doctor(project)
    expect(sameName.fails).toEqual([
      expect.stringMatching(/DB and DB_AUX use the same D1 database/),
    ])
  })

  it('flags the wrangler.jsonc settings nilpress build relies on', async () => {
    project = await makeProject()
    await writeHeaders(project)
    await editWrangler(project, (w) => {
      w.main = 'src/worker.ts'
      w.assets = { directory: 'dist', binding: 'STATIC' }
      w.minify = false
      w.compatibility_date = '2026-10-31'
      w.d1_databases[0].migrations_dir = 'db'
    })
    const res = await doctor(project)
    const text = res.fails.join('\n')
    expect(text).toMatch(/main/)
    expect(text).toMatch(/assets\.directory/)
    expect(text).toMatch(/assets\.binding/)
    expect(text).toMatch(/minify/)
    expect(text).toMatch(/compatibility_date/)
    expect(text).toMatch(/migrations_dir/)
    expect(res.fails).toHaveLength(6)
    expect(res.code).toBe(1)
  })

  it('wants * * * * *', async () => {
    project = await makeProject()
    await writeHeaders(project)
    await editWrangler(project, (w) => {
      w.triggers = { crons: ['*/10 * * * *'] }
    })
    const res = await doctor(project)
    expect(res.fails).toEqual([expect.stringContaining('"* * * * *"')])
    expect(res.hintAfter(/✗ .*triggers\.crons/)).toMatch(/\* \* \* \* \*/)
    expect(res.code).toBe(1)
  })

  it('warns about extra cron expressions', async () => {
    project = await makeProject()
    await writeHeaders(project)
    await withTurnstile(project)
    await editWrangler(project, (w) => {
      w.triggers = { crons: ['* * * * *', '0 3 * * *'] }
    })
    const res = await doctor(project)
    expect(res.fails).toEqual([])
    expect(res.warns).toEqual([expect.stringMatching(/other expressions: "0 3 \* \* \*"/)])
    expect(res.hintAfter(/! .*other expressions/)).toMatch(/5 cron triggers/)
    expect(res.code).toBe(0)
  })

  it('flags MEDIA and FORM_FILES sharing a bucket', async () => {
    project = await makeProject()
    await writeHeaders(project)
    await editWrangler(project, (w) => {
      for (const b of w.r2_buckets) b.bucket_name = 'example-co-files'
    })
    const res = await doctor(project)
    expect(res.fails).toHaveLength(1)
    expect(res.fails[0]).toMatch(/same bucket/)
    expect(res.code).toBe(1)
  })

  it('flags an incomplete .gitignore', async () => {
    project = await makeProject()
    await writeHeaders(project)
    await project.write('.gitignore', 'node_modules\n/.nilpress\n.wrangler/*\n')
    const res = await doctor(project)
    expect(res.fails).toHaveLength(1)
    expect(res.fails[0]).toMatch(/\.gitignore/)
    expect(res.fails[0]).toContain('.dev.vars')
    expect(res.fails[0]).toContain('backups/')
    expect(res.fails[0]).not.toContain('.nilpress/')
    expect(res.code).toBe(1)
  })

  it('flags an admin version that differs from core', async () => {
    project = await makeProject({ adminVersion: '9.9.9' })
    await writeHeaders(project)
    const res = await doctor(project)
    expect(res.fails).toHaveLength(1)
    expect(res.fails[0]).toMatch(/@nilpress\/admin 9\.9\.9/)
    expect(res.code).toBe(1)
  })

  it('flags a missing @nilpress/admin', async () => {
    project = await makeProject({ adminVersion: null })
    await writeHeaders(project)
    const res = await doctor(project)
    expect(res.fails).toHaveLength(1)
    expect(res.hintAfter(/✗ .*@nilpress\/admin/)).toMatch(/install @nilpress\/admin/)
    expect(res.code).toBe(1)
  })

  it('doctor warns about free-plan costs', async () => {
    project = await makeProject()
    await project.edit('nilpress.config.ts', (s) =>
      s
        .replace("'https://www.example.com'", "'https://example.workers.dev'")
        .replace("media: { publicBaseUrl: 'https://media.example.com' },", ''),
    )
    await writeHeaders(project)
    await withTurnstile(project)
    await editWrangler(project, (w) => {
      delete w.routes
      w.limits = { cpu_ms: 30000 }
      w.vars = { ...(w.vars as object), CF_ZONE_ID: '' }
    })
    const res = await doctor(project)
    expect(res.fails).toEqual([])
    expect(res.warns).toHaveLength(4)
    const text = res.stdout
    expect(text).toContain(
      'do not count on any edge caching there (every view may be rendered and read D1) and every visit counts against the daily request quota — attach a custom domain, and use workers.dev for previews',
    )
    expect(text).toContain(
      'images are served through the Worker, so each image counts as a Worker request — attach a custom domain to the MEDIA bucket',
    )
    expect(text).toContain("set `platform: 'paid'` to use the paid limits")
    expect(text).toContain(
      'CF_ZONE_ID is not set: on each isolate, the first cache purge looks the zone up by name first',
    )
    expect(res.hintAfter(/! CF_ZONE_ID is not set/)).toMatch(
      /set vars\.CF_ZONE_ID in wrangler\.jsonc/,
    )
    expect(res.code).toBe(0)
  })

  it('asks for CF_ZONE_ID on the free platform only', async () => {
    project = await makeProject()
    await writeHeaders(project)
    await withTurnstile(project)
    await editWrangler(project, (w) => {
      w.vars = { ...(w.vars as object), CF_ZONE_ID: '' }
    })
    const free = await doctor(project)
    expect(free.warns).toEqual([expect.stringMatching(/CF_ZONE_ID is not set/)])
    await project.edit('nilpress.config.ts', (s) =>
      s.replace('defineConfig({', "defineConfig({\n  platform: 'paid',"),
    )
    const paid = await doctor(project)
    expect(paid.warns).toEqual([])
  })

  it('warns when the site host has no route or custom domain', async () => {
    project = await makeProject()
    await writeHeaders(project)
    await withTurnstile(project)
    await editWrangler(project, (w) => {
      w.routes = ['example.com/*', { pattern: '*.example.org/*', zone_name: 'example.org' }]
    })
    const res = await doctor(project)
    expect(res.fails).toEqual([])
    expect(res.warns).toHaveLength(1)
    expect(res.warns[0]).toMatch(/www\.example\.com/)
    expect(res.code).toBe(0)
  })

  it('accepts a route pattern for the site host', async () => {
    project = await makeProject()
    await writeHeaders(project)
    await withTurnstile(project)
    await editWrangler(project, (w) => {
      w.routes = [{ pattern: 'www.example.com/*', zone_name: 'example.com' }]
    })
    const res = await doctor(project)
    expect(res.warns).toEqual([])
    expect(res.code).toBe(0)
  })

  it('warns about a Turnstile site key without a local secret', async () => {
    project = await makeProject()
    await writeHeaders(project)
    await editWrangler(project, (w) => {
      w.vars.TURNSTILE_SITE_KEY = '0x4AAAAAAAexample'
    })
    const res = await doctor(project)
    expect(res.fails).toEqual([])
    expect(res.warns).toHaveLength(1)
    expect(res.warns[0]).toMatch(/TURNSTILE_SECRET_KEY/)
    expect(res.code).toBe(0)
  })
})

describe('doctor: empty .dev.vars values', () => {
  it('counts an empty value as unset', async () => {
    project = await makeProject()
    await writeHeaders(project)
    await project.write(
      '.dev.vars',
      'TURNSTILE_SECRET_KEY=\nTELEGRAM_BOT_TOKEN=\nTELEGRAM_CHAT_ID=\nINDEXNOW_KEY=\n',
    )
    const res = await doctor(project)
    expect(res.fails).toEqual([])
    // No key is set, so the only warning is that Turnstile is not configured.
    expect(res.warns).toEqual([expect.stringMatching(/^! Turnstile is not configured:/)])
  })

  it('still flags a site key whose secret is empty in .dev.vars', async () => {
    project = await makeProject()
    await writeHeaders(project)
    await editWrangler(project, (w) => {
      w.vars.TURNSTILE_SITE_KEY = '0x4AAAAAAAexample'
    })
    await project.write('.dev.vars', 'TURNSTILE_SECRET_KEY=\n')
    const res = await doctor(project)
    expect(res.fails).toHaveLength(1)
    expect(res.fails[0]).toMatch(/TURNSTILE_SECRET_KEY/)
  })

  it('an empty TURNSTILE_SITE_KEY in .dev.vars does not hide the wrangler var', async () => {
    project = await makeProject()
    await writeHeaders(project)
    await editWrangler(project, (w) => {
      w.vars.TURNSTILE_SITE_KEY = '0x4AAAAAAAexample'
    })
    await project.write('.dev.vars', 'TURNSTILE_SITE_KEY=\nTURNSTILE_SECRET_KEY=secret\n')
    const res = await doctor(project)
    expect(res.fails).toEqual([])
    expect(res.warns).toEqual([])
  })
})

describe('checkTurnstile', () => {
  it('needs both keys or neither', () => {
    const base = { devVars: true, turnstileForms: [] as string[], siteHost: 'localhost' }
    expect(checkTurnstile({ ...base, siteKey: '', secretKey: '' }).status).toBe('ok')
    expect(checkTurnstile({ ...base, siteKey: 'k', secretKey: 's' }).status).toBe('ok')
    expect(checkTurnstile({ ...base, siteKey: 'k', secretKey: '' }).status).toBe('fail')
    expect(checkTurnstile({ ...base, siteKey: '', secretKey: 's' }).status).toBe('fail')
    expect(checkTurnstile({ ...base, devVars: false, siteKey: 'k', secretKey: '' }).status).toBe(
      'warn',
    )
  })

  it('warns when forms ask for Turnstile and no key is set', () => {
    const check = checkTurnstile({
      devVars: false,
      siteKey: '',
      secretKey: '',
      turnstileForms: ['contact'],
      siteHost: 'www.example.com',
    })
    expect(check.status).toBe('warn')
    expect(check.message).toContain('contact')
  })

  it('warns that password sign-in has only the slow backoff without Turnstile', () => {
    const none = { siteKey: '', secretKey: '', devVars: false, turnstileForms: [] as string[] }
    expect(checkTurnstile({ ...none, siteHost: 'www.example.com' })).toEqual({
      status: 'warn',
      message:
        'Turnstile is not configured: password sign-in is limited only per address and by a slow per-account backoff',
      hint: 'set TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY, or add the rate limiting rule in docs/deployment.md#waf-rate-limits',
    })
    expect(checkTurnstile({ ...none, siteHost: 'localhost' }).status).toBe('ok')
    expect(checkTurnstile({ ...none, siteHost: '127.0.0.1' }).status).toBe('ok')
    expect(checkTurnstile({ ...none, siteHost: '[::1]' }).status).toBe('ok')
  })
})

describe('doctor --local: permissions of removed collections and forms', () => {
  const FAKE = join(dirname(fileURLToPath(import.meta.url)), 'fixtures/fake-wrangler-sqlite.mjs')

  async function withRoles(rows: [string, string][]) {
    project = await makeProject()
    await writeHeaders(project)
    await withTurnstile(project)
    const file = join(project.dir, 'local.sqlite')
    const db = new DatabaseSync(file)
    db.exec('CREATE TABLE np_role_permissions (role_id TEXT NOT NULL, permission TEXT NOT NULL)')
    const insert = db.prepare('INSERT INTO np_role_permissions VALUES (?, ?)')
    for (const [role, permission] of rows) insert.run(role, permission)
    db.close()
    const log = join(project.dir, 'd1.log')
    return {
      env: { NILPRESS_WRANGLER_BIN: FAKE, FAKE_D1_DATABASE: file, FAKE_D1_LOG: log },
      log,
    }
  }

  it('lists roles granting permissions for collections or forms that no longer exist', async () => {
    const { env, log } = await withRoles([
      ['writer', 'articles.update'],
      ['writer', 'services.update'],
      ['inbox', 'forms.contact.read'],
      ['inbox', 'forms.quote-request.read'],
      ['ok', '*'],
      ['ok', '*.read'],
      ['ok', 'media.*'],
      ['ok', 'settings.manage'],
      ['ok', 'forms.*'],
      ['ok', 'audit.view'],
    ])
    const plain = await runCli(['doctor'], { cwd: project?.dir as string, env })
    expect(plain.code).toBe(0)
    expect(await readFile(log, 'utf8').catch(() => '')).toBe('')

    const res = await runCli(['doctor', '--local'], { cwd: project?.dir as string, env })
    const warns = res.stdout.split('\n').filter((l) => l.startsWith('! '))
    expect(warns).toHaveLength(1)
    expect(warns[0]).toContain('writer: articles.update')
    expect(warns[0]).toContain('inbox: forms.contact.read')
    expect(warns[0]).not.toContain('services.update')
    expect(res.code).toBe(0)
    const calls = (await readFile(log, 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
    expect(calls).toHaveLength(1)
    expect(calls[0].argv).toEqual(
      expect.arrayContaining(['d1', 'execute', 'example-co', '--local', '--json']),
    )
  })

  it('passes when every permission names a collection or form of the config', async () => {
    const { env } = await withRoles([['writer', 'services.update']])
    const res = await runCli(['doctor', '--local'], { cwd: project?.dir as string, env })
    expect(res.stdout).toContain(
      '✓ local roles grant no permissions of removed collections or forms',
    )
    expect(res.code).toBe(0)
  })

  it('warns when the local database cannot be read', async () => {
    const { env } = await withRoles([])
    const res = await runCli(['doctor', '--local'], {
      cwd: project?.dir as string,
      env: { ...env, FAKE_D1_FAIL: '.' },
    })
    expect(res.stdout).toMatch(/! could not read the roles of the local database/)
    expect(res.code).toBe(0)
  })
})
