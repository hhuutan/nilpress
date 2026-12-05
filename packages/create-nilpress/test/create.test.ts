import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { main } from '../src/create.ts'

const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(here, '../../..')
const temps: string[] = []

afterEach(async () => {
  for (const dir of temps.splice(0)) await rm(dir, { recursive: true, force: true })
})

async function tmp(): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'create-nilpress-')))
  temps.push(dir)
  return dir
}

interface Result {
  code: number
  stdout: string
  stderr: string
}

async function create(
  cwd: string,
  argv: string[],
  env: NodeJS.ProcessEnv = {},
  answers?: string,
): Promise<Result> {
  let stdout = ''
  let stderr = ''
  const code = await main(argv, {
    cwd,
    env,
    isTTY: answers !== undefined,
    ...(answers === undefined ? {} : { input: Readable.from([answers]) }),
    stdout: { write: (s: string) => (stdout += s) },
    stderr: { write: (s: string) => (stderr += s) },
  })
  return { code, stdout, stderr }
}

const FLAGS = ['--yes', '--no-install', '--no-git']

describe('create-nilpress', () => {
  it('scaffolds', async () => {
    const cwd = await tmp()
    const r = await create(cwd, [
      'my-site',
      ...FLAGS,
      '--name',
      "Bob's Bakery",
      '--url',
      'https://bakery.test',
      '--locale',
      'fr',
      '--locales',
      'fr,en',
    ])
    expect(r.code, r.stderr).toBe(0)
    const site = join(cwd, 'my-site')
    for (const file of [
      'nilpress.config.ts',
      'wrangler.jsonc',
      'package.json',
      'tsconfig.json',
      'README.md',
      '.gitignore',
      '.dev.vars.example',
      'public/favicon.ico',
      'migrations/0001_initial-schema.sql',
      'migrations/_snapshot.json',
      'migrations-aux/0001_initial-schema.sql',
    ]) {
      expect(existsSync(join(site, file)), file).toBe(true)
    }
    for (const gone of [
      'test',
      'e2e',
      'vitest.config.ts',
      'gitignore',
      '.dev.vars',
      'node_modules',
    ]) {
      expect(existsSync(join(site, gone)), gone).toBe(false)
    }

    const config = await readFile(join(site, 'nilpress.config.ts'), 'utf8')
    expect(config).toContain("url: 'https://bakery.test'")
    expect(config).toContain("name: 'Bob\\'s Bakery'")
    expect(config).toContain("locales: { default: 'fr', available: ['fr', 'en'] }")
    expect(config).not.toContain('example.com')

    const wrangler = await readFile(join(site, 'wrangler.jsonc'), 'utf8')
    expect(wrangler).toContain('"name": "my-site"')
    expect(wrangler).toContain('"database_name": "my-site-db"')
    expect(wrangler).toContain('"database_name": "my-site-aux"')
    expect(wrangler).toContain('"database_id": "TODO-db-id"')
    expect(wrangler).toContain('"database_id": "TODO-aux-id"')
    expect(wrangler).toContain('"bucket_name": "my-site-media"')
    expect(wrangler).toContain('"bucket_name": "my-site-form-files"')
    expect(wrangler).not.toMatch(/example-co|"routes"/)

    const pkg = JSON.parse(await readFile(join(site, 'package.json'), 'utf8'))
    expect(pkg.name).toBe('my-site')
    expect(JSON.stringify(pkg)).not.toContain('workspace:')
    expect(pkg.scripts.test).toBeUndefined()
    expect(pkg.devDependencies.vitest).toBeUndefined()

    const ignore = (await readFile(join(site, '.gitignore'), 'utf8')).split('\n')
    for (const line of [
      '.nilpress/',
      '.dev.vars*',
      '!.dev.vars.example',
      '.wrangler/',
      'backups/',
    ]) {
      expect(ignore, line).toContain(line)
    }
    expect(await readFile(join(site, 'README.md'), 'utf8')).not.toMatch(
      /Starter site|create-nilpress copies/,
    )

    expect(r.stdout).toContain('wrangler d1 create my-site-db --location apac')
    expect(r.stdout).toContain('wrangler d1 create my-site-aux --location apac')
    expect(r.stdout).toContain('wrangler r2 bucket create my-site-media')
    expect(r.stdout).toContain('wrangler r2 bucket create my-site-form-files')
    expect(r.stdout.replace(/\s+/g, ' ')).toMatch(/must never get a custom domain/)
    expect(r.stdout).toContain('migrate apply --local')
    expect(r.stdout).toContain('nilpress dev')
    expect(r.stdout).toContain('nilpress deploy')
  })

  it('uses the defaults without a TTY and swaps the theme', async () => {
    const cwd = await tmp()
    const r = await create(cwd, ['site', ...FLAGS, '--theme', '@acme/theme'])
    expect(r.code, r.stderr).toBe(0)
    const config = await readFile(join(cwd, 'site/nilpress.config.ts'), 'utf8')
    expect(config).toContain("import theme from '@acme/theme'")
    expect(config).toContain("name: 'My Site'")
    expect(config).toContain("url: 'https://example.com'")
    expect(config).toContain("locales: { default: 'en', available: ['en'] }")
    const pkg = JSON.parse(await readFile(join(cwd, 'site/package.json'), 'utf8'))
    expect(pkg.dependencies['@acme/theme']).toBeDefined()
    expect(pkg.dependencies['@nilpress/theme-starter']).toBeUndefined()
  })

  it('prompts for the missing values', async () => {
    const cwd = await tmp()
    const r = await create(
      cwd,
      ['--no-install', '--no-git'],
      {},
      'shop\nAcme Shop\n\nvi\nvi,en\n@acme/theme\n',
    )
    expect(r.code, r.stderr).toBe(0)
    for (const q of [
      'Project directory',
      'Site name',
      'Site URL',
      'Default locale',
      'Theme package',
    ]) {
      expect(r.stdout, q).toContain(q)
    }
    const config = await readFile(join(cwd, 'shop/nilpress.config.ts'), 'utf8')
    expect(config).toContain("name: 'Acme Shop'")
    expect(config).toContain("url: 'https://example.com'")
    expect(config).toContain("locales: { default: 'vi', available: ['vi', 'en'] }")
    expect(config).toContain("import theme from '@acme/theme'")
    const pkg = JSON.parse(await readFile(join(cwd, 'shop/package.json'), 'utf8'))
    expect(pkg.name).toBe('shop')
    expect(pkg.dependencies['@acme/theme']).toBeDefined()
  })

  it('prompts with defaults on empty answers and skips what flags give', async () => {
    const cwd = await tmp()
    const r = await create(cwd, ['site', '--name', 'Given', '--no-install', '--no-git'], {}, '')
    expect(r.code, r.stderr).toBe(0)
    expect(r.stdout).not.toContain('Site name')
    const config = await readFile(join(cwd, 'site/nilpress.config.ts'), 'utf8')
    expect(config).toContain("name: 'Given'")
    expect(config).toContain("locales: { default: 'en', available: ['en'] }")
    expect(config).toContain("import theme from '@nilpress/theme-starter'")
  })

  it.each([
    ['--url', 'http://www.example.com', /https/],
    ['--url', 'https://www.example.com:8443', /port/],
    ['--url', 'https://www.example.com/blog', /path/],
    ['--url', 'https://www.example.com/?a=1', /path/],
    ['--url', 'not a url', /https/],
    ['--locale', 'EN', /locale "EN"/],
    ['--locales', 'en,zh-Hant', /locale "zh-Hant"/],
  ])('rejects %s %s like core does', async (flag, value, message) => {
    const cwd = await tmp()
    const r = await create(cwd, ['site', ...FLAGS, flag, value])
    expect(r.code).toBe(1)
    expect(r.stderr).toMatch(message)
    expect(existsSync(join(cwd, 'site'))).toBe(false)
  })

  it('accepts an https origin with a trailing slash and a region locale', async () => {
    const cwd = await tmp()
    const r = await create(cwd, [
      'site',
      ...FLAGS,
      '--url',
      'https://www.example.com/',
      '--locales',
      'en,pt-BR',
    ])
    expect(r.code, r.stderr).toBe(0)
    const config = await readFile(join(cwd, 'site/nilpress.config.ts'), 'utf8')
    expect(config).toContain("locales: { default: 'en', available: ['en', 'pt-BR'] }")
  })

  it('accepts any valid locale', async () => {
    const cwd = await tmp()
    const r = await create(cwd, ['site', ...FLAGS, '--locale', 'fr', '--locales', 'fr,de'])
    expect(r.code, r.stderr).toBe(0)
    const config = await readFile(join(cwd, 'site/nilpress.config.ts'), 'utf8')
    expect(config).toContain("locales: { default: 'fr', available: ['fr', 'de'] }")
  })

  it('asks again for an invalid URL or locale', async () => {
    const cwd = await tmp()
    const r = await create(
      cwd,
      ['--no-install', '--no-git'],
      {},
      'shop\nAcme Shop\nhttp://localhost:8787\nhttps://www.example.com\nEN\nvi\nvi,zh-Hant\nvi,en\n\n',
    )
    expect(r.code, r.stderr).toBe(0)
    expect(r.stderr).toMatch(/https/)
    expect(r.stderr).toMatch(/locale "EN"/)
    expect(r.stderr).toMatch(/locale "zh-Hant"/)
    const config = await readFile(join(cwd, 'shop/nilpress.config.ts'), 'utf8')
    expect(config).toContain("url: 'https://www.example.com'")
    expect(config).toContain("locales: { default: 'vi', available: ['vi', 'en'] }")
  })

  it('keeps the bucket names within the R2 limit', async () => {
    const cwd = await tmp()
    const dir = `${'a'.repeat(49)}-${'b'.repeat(20)}`
    const r = await create(cwd, [dir, ...FLAGS])
    expect(r.code, r.stderr).toBe(0)
    const wrangler = await readFile(join(cwd, dir, 'wrangler.jsonc'), 'utf8')
    const slug = 'a'.repeat(49)
    expect(wrangler).toContain(`"bucket_name": "${slug}-form-files"`)
    expect(`${slug}-form-files`.length).toBeLessThanOrEqual(63)
    expect(r.stdout).toContain(`Created ${slug} `)
  })

  it('refuses a non-empty dir', async () => {
    const cwd = await tmp()
    await mkdir(join(cwd, 'site'))
    await writeFile(join(cwd, 'site/notes.txt'), 'x')
    const r = await create(cwd, ['site', ...FLAGS])
    expect(r.code).toBe(1)
    expect(r.stderr).toMatch(/not empty/)
    expect(readdirSync(join(cwd, 'site'))).toEqual(['notes.txt'])
  })

  it('accepts a dir that only holds .git', async () => {
    const cwd = await tmp()
    await mkdir(join(cwd, 'site/.git'), { recursive: true })
    const r = await create(cwd, ['site', ...FLAGS])
    expect(r.code, r.stderr).toBe(0)
  })

  it('rejects an unknown option', async () => {
    const r = await create(await tmp(), ['site', '--bogus'])
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('--bogus')
  })

  it('skips --eject-theme under --no-install', async () => {
    const cwd = await tmp()
    const r = await create(cwd, ['site', ...FLAGS, '--eject-theme'])
    expect(r.code, r.stderr).toBe(0)
    expect(r.stdout).toMatch(/skipped.*eject/i)
  })

  it('fresh scaffold is ready', async () => {
    const cwd = await tmp()
    const r = await create(cwd, ['site', ...FLAGS, '--locales', 'en,vi'])
    expect(r.code, r.stderr).toBe(0)
    const site = join(cwd, 'site')
    const modules = join(site, 'node_modules')
    await mkdir(join(modules, '@nilpress'), { recursive: true })
    const links: [string, string][] = [
      ['@nilpress/core', 'packages/core'],
      ['@nilpress/plugin-telegram', 'plugins/telegram'],
      ['@nilpress/plugin-indexnow', 'plugins/indexnow'],
      ['@nilpress/theme-starter', 'themes/starter'],
    ]
    for (const [name, dir] of links) await symlink(join(repo, dir), join(modules, name), 'dir')
    // A stub admin like the CLI's test helper: no Vite build is needed.
    const coreVersion = JSON.parse(await readFile(join(repo, 'packages/core/package.json'), 'utf8'))
      .version as string
    const admin = join(modules, '@nilpress/admin')
    await mkdir(join(admin, 'dist/admin/assets'), { recursive: true })
    await mkdir(join(admin, 'dist/admin/.vite'), { recursive: true })
    await writeFile(
      join(admin, 'package.json'),
      JSON.stringify({ name: '@nilpress/admin', version: coreVersion, type: 'module' }),
    )
    await writeFile(join(admin, 'dist/admin/index.html'), '<!doctype html><div id="app"></div>\n')
    await writeFile(join(admin, 'dist/admin/assets/index-stub.js'), 'export {}\n')
    await writeFile(join(admin, 'dist/admin/.vite/manifest.json'), '{}\n')
    await symlink(
      await realpath(join(repo, 'packages/core/node_modules/hono')),
      join(modules, 'hono'),
      'dir',
    )

    const run = async (argv: string[]): Promise<Result> => {
      const r = spawnSync(process.execPath, [join(repo, 'packages/cli/dist/bin.mjs'), ...argv], {
        cwd: site,
        encoding: 'utf8',
        env: { ...process.env, CI: '1' },
      })
      return { code: r.status ?? -1, stdout: r.stdout, stderr: r.stderr }
    }

    const built = await run(['build'])
    expect(built.code, built.stderr + built.stdout).toBe(0)
    const generate = await run(['migrate', 'generate'])
    expect(generate.code, generate.stderr).toBe(0)
    expect(generate.stdout + generate.stderr).toContain('No schema changes')
    const doctor = await run(['doctor'])
    expect(doctor.code).toBe(1)
    const fails = doctor.stdout.split('\n').filter((l) => l.startsWith('✗'))
    expect(fails).toEqual([
      '✗ D1 binding DB has database_id "TODO-db-id"',
      '✗ D1 binding DB_AUX has database_id "TODO-aux-id"',
    ])
    expect(doctor.stdout).toMatch(/wrangler d1 create/)
  })

  it('writes pnpm build settings for pnpm only', async () => {
    const cwd = await tmp()
    const pnpm = await create(cwd, ['a', ...FLAGS], {
      npm_config_user_agent: 'pnpm/12.15.0 npm/? node/v24',
    })
    expect(pnpm.code, pnpm.stderr).toBe(0)
    const yaml = await readFile(join(cwd, 'a/pnpm-workspace.yaml'), 'utf8')
    expect(yaml).toContain('allowBuilds:\n  esbuild: true\n  workerd: true\n')
    expect(yaml).toContain('onlyBuiltDependencies:\n  - esbuild\n  - workerd\n')
    const npm = await create(cwd, ['b', ...FLAGS], { npm_config_user_agent: 'npm/11.5.1 node/v24' })
    expect(npm.code, npm.stderr).toBe(0)
    expect(existsSync(join(cwd, 'b/pnpm-workspace.yaml'))).toBe(false)
  })

  it("pnpm installs the scaffold's build dependencies without an ignored-builds error", async () => {
    const cwd = await tmp()
    const r = await create(cwd, ['a', ...FLAGS], {
      npm_config_user_agent: 'pnpm/12.15.0 npm/? node/v24',
    })
    expect(r.code, r.stderr).toBe(0)
    const dir = join(cwd, 'project')
    await mkdir(dir)
    await writeFile(
      join(dir, 'pnpm-workspace.yaml'),
      await readFile(join(cwd, 'a/pnpm-workspace.yaml'), 'utf8'),
    )
    await writeFile(
      join(dir, 'package.json'),
      JSON.stringify({ name: 'x', private: true, dependencies: { esbuild: '0.28.2' } }),
    )
    const store = spawnSync('pnpm', ['store', 'path'], { cwd: repo, encoding: 'utf8' })
    expect(store.status, store.stderr).toBe(0)
    const install = spawnSync(
      'pnpm',
      ['install', '--offline', '--store-dir', store.stdout.trim()],
      { cwd: dir, encoding: 'utf8', env: { ...process.env, CI: '1' } },
    )
    const output = `${install.stdout}${install.stderr}`
    expect(install.status, output).toBe(0)
    expect(output).not.toContain('ERR_PNPM_IGNORED_BUILDS')
    expect(output).not.toMatch(/onlyBuiltDependencies/)
  })

  it('ships no leftovers', async () => {
    const cwd = await tmp()
    const r = await create(cwd, ['site', ...FLAGS])
    expect(r.code, r.stderr).toBe(0)
    const site = join(cwd, 'site')
    for (const gone of ['.nilpress', 'playwright.config.ts', 'test-results', 'playwright-report']) {
      expect(existsSync(join(site, gone)), gone).toBe(false)
    }
    const pkg = JSON.parse(await readFile(join(site, 'package.json'), 'utf8'))
    expect(pkg.scripts.e2e).toBeUndefined()
    expect(pkg.devDependencies['@playwright/test']).toBeUndefined()
  })

  it('writes stable preview database ids', async () => {
    const cwd = await tmp()
    const r = await create(cwd, ['my-site', ...FLAGS])
    expect(r.code, r.stderr).toBe(0)
    const wrangler = await readFile(join(cwd, 'my-site/wrangler.jsonc'), 'utf8')
    expect(wrangler).toContain('"preview_database_id": "my-site-db-local"')
    expect(wrangler).toContain('"preview_database_id": "my-site-aux-local"')
    expect(wrangler).not.toContain('example-co-local')
  })

  it('prints local steps first', async () => {
    const cwd = await tmp()
    const r = await create(cwd, ['my site', ...FLAGS])
    expect(r.code, r.stderr).toBe(0)
    const out = r.stdout
    const install = out.indexOf('npm install')
    const migrate = out.indexOf('migrate apply --local')
    const create_ = out.indexOf('wrangler d1 create')
    expect(install).toBeGreaterThan(-1)
    expect(install).toBeLessThan(migrate)
    expect(migrate).toBeLessThan(create_)
    expect(out).toContain('cd "my site"')
    expect(out).toContain('https://github.com/hhuutan/nilpress/blob/main/docs/deployment.md')
  })

  it('does not print an install step after a successful install', async () => {
    const cwd = await tmp()
    const bin = join(cwd, 'bin')
    await mkdir(bin)
    await writeFile(join(bin, 'npm'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    const r = await create(cwd, ['site', '--yes', '--no-git'], {
      PATH: `${bin}:${process.env.PATH}`,
    })
    expect(r.code, r.stderr).toBe(0)
    expect(r.stdout).not.toMatch(/\d\. npm install/)
  })
})
