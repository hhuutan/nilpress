import { cp, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { buildRouteTable, matchRoute } from '../../core/src/site/router.ts'
import { createRenderContext, themeRouteData } from '../../core/src/site/theme.ts'
import { loadProject } from '../src/config.ts'
import { runDoctor } from '../src/doctor.ts'
import { FIXTURES, makeProject, runCli, type TempProject } from './helpers/project.ts'

const projects: TempProject[] = []
async function site(): Promise<TempProject> {
  const p = await makeProject({ fixture: 'site-theme-pkg' })
  projects.push(p)
  await installFixture(p)
  return p
}
async function installFixture(p: TempProject) {
  const to = join(p.dir, 'node_modules/nilpress-theme-fixture')
  await mkdir(to, { recursive: true })
  await cp(join(FIXTURES, 'theme-pkg'), to, { recursive: true })
  // The fixture's peer range follows the workspace version, so the release commit passes too.
  const manifest = join(to, 'package.json')
  const range = `^${await coreVersion()}`
  const original = await readFile(manifest, 'utf8')
  const rewritten = original.replace('"*"', `"${range}"`)
  // Fail loudly if the fixture's peer range no longer reads "*" and the rewrite did nothing.
  if (rewritten === original || !rewritten.includes(`"${range}"`)) {
    throw new Error('theme fixture: the peer range rewrite did not apply')
  }
  await writeFile(manifest, rewritten)
}
async function coreVersion(): Promise<string> {
  const pkg = JSON.parse(await readFile(join(FIXTURES, '../../../core/package.json'), 'utf8'))
  return pkg.version as string
}

afterEach(async () => {
  await Promise.all(projects.splice(0).map((p) => p.cleanup()))
})

/** The home page's HTML, rendered from the built manifest. */
async function renderHome(p: TempProject): Promise<string> {
  const project = await loadProject(p.dir)
  const theme = project.config.theme as NonNullable<typeof project.config.theme>
  // biome-ignore lint/suspicious/noExplicitAny: the bundled core's types match the workspace's
  const config = project.config as any
  const table = buildRouteTable(config, themeRouteData(theme))
  const match = matchRoute(table, config, '/')
  if (match === null) throw new Error('no home route')
  const manifest = JSON.parse(await p.read('.nilpress/assets-manifest.json'))
  const ctx = createRenderContext({
    config,
    table,
    theme,
    match,
    media: new Map(),
    assetManifest: manifest,
  })
  // Components are plain functions returning JSX nodes: call them, then stringify.
  const view = (theme.routes.home as { view: (p: unknown) => unknown }).view({ ctx, data: {} })
  return String(theme.layout({ ctx, children: view }))
}

describe('theme package assets in the build', () => {
  it('copies package assets and resolves ctx.asset, with a local fallback', async () => {
    const p = await site()
    await p.write('theme/assets/logo.svg', '<svg xmlns="http://www.w3.org/2000/svg"/>')
    const r = await runCli(['build'], { cwd: p.dir })
    expect(r.stderr).toBe('')
    expect(r.code).toBe(0)
    const files = await readdir(join(p.dir, '.nilpress/public/assets/fixture'))
    expect(files).toHaveLength(1)
    expect(files[0]).toMatch(/^site\.[0-9a-f]{8}\.css$/)
    const manifest = JSON.parse(await p.read('.nilpress/assets-manifest.json'))
    expect(manifest['fixture/site.css']).toBe(`fixture/${files[0]}`)
    const html = await renderHome(p)
    expect(html).toContain(`href="/assets/fixture/${files[0]}"`)
    expect(html).toMatch(/data-logo="\/assets\/local\/logo\.[0-9a-f]{8}\.svg"/)
    expect(r.stdout).toMatch(/Theme assets\s+2/)
  })

  it('rejects a theme package named local', async () => {
    const p = await site()
    await p.edit('node_modules/nilpress-theme-fixture/package.json', (t) =>
      t.replace('"name": "fixture"', '"name": "local"'),
    )
    const r = await runCli(['build'], { cwd: p.dir })
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('local')
  })
})

describe('nilpress theme eject', () => {
  it('copies sources and assets, rewrites name and import, and renders the same', async () => {
    const p = await site()
    await runCli(['build'], { cwd: p.dir })
    const before = await renderHome(p)
    const r = await runCli(['theme', 'eject'], { cwd: p.dir })
    expect(r.stderr).toBe('')
    expect(r.code).toBe(0)
    expect(r.stdout).toContain('nilpress-theme-fixture')
    const src = await p.read('theme/index.tsx')
    expect(src).toContain('defineTheme({')
    expect(src).not.toMatch(/name:\s*'fixture'/)
    expect(await p.read('theme/assets/site.css')).toContain('margin')
    const config = await p.read('nilpress.config.ts')
    expect(config).toContain("import theme from './theme'")
    expect(config).not.toContain('nilpress-theme-fixture')
    // Rebuild without the package: it is the local theme now.
    const b = await runCli(['build'], { cwd: p.dir })
    expect(b.stderr).toBe('')
    expect(b.code).toBe(0)
    const after = await renderHome(p)
    expect(after).toBe(before.replaceAll('/assets/fixture/', '/assets/local/'))
  })

  it('refuses when theme/ exists, unless --force', async () => {
    const p = await site()
    await p.write('theme/old.txt', 'x')
    const refused = await runCli(['theme', 'eject'], { cwd: p.dir })
    expect(refused.code).toBe(1)
    expect(refused.stderr).toContain('theme/')
    expect(await p.read('nilpress.config.ts')).toContain('nilpress-theme-fixture')
    const forced = await runCli(['theme', 'eject', '--force'], { cwd: p.dir })
    expect(forced.stderr).toBe('')
    expect(forced.code).toBe(0)
  })

  it('refuses when the theme is local', async () => {
    const p = await makeProject()
    projects.push(p)
    const r = await runCli(['theme', 'eject'], { cwd: p.dir })
    expect(r.code).toBe(1)
    expect(r.stderr).toMatch(/theme package/)
  })

  it('refuses when the config import is not found, leaving files alone', async () => {
    const p = await site()
    await p.edit('nilpress.config.ts', (t) =>
      t.replace(
        "import theme from 'nilpress-theme-fixture'",
        "import { default as theme } from 'nilpress-theme-fixture'",
      ),
    )
    // A named-default import is not the `import theme from` form the rewrite understands.
    const r = await runCli(['theme', 'eject'], { cwd: p.dir })
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('import')
    expect((await readdir(p.dir)).includes('theme')).toBe(false)
  })
})

describe('doctor: theme package', () => {
  it('fails when no package provides the theme name', async () => {
    const p = await makeProject()
    projects.push(p)
    await p.edit('theme/index.tsx', (t) =>
      t.replace('defineTheme({', "defineTheme({\n  name: 'ghost',"),
    )
    const checks = await runDoctor(await loadProject(p.dir))
    const c = checks.find((x) => x.message.includes('ghost'))
    expect(c?.status).toBe('fail')
    expect(c?.message).toBe('theme package for ghost not found')
  })

  it('passes with a matching package and a satisfied peer range', async () => {
    const p = await site()
    const checks = await runDoctor(await loadProject(p.dir))
    expect(checks.filter((c) => /theme/i.test(c.message)).map((c) => c.status)).toEqual([
      'ok',
      'ok',
    ])
  })

  it('fails when the installed core is outside the peer range', async () => {
    const p = await site()
    const v = await coreVersion()
    await p.edit('node_modules/nilpress-theme-fixture/package.json', (t) =>
      t.replace(`^${v}`, '^9.0.0'),
    )
    const checks = await runDoctor(await loadProject(p.dir))
    const c = checks.find((x) => x.message.includes('@nilpress/core') && /peer/.test(x.message))
    expect(c?.status).toBe('fail')
  })

  it('warns on a peer range that is not a caret range', async () => {
    const p = await site()
    const v = await coreVersion()
    await p.edit('node_modules/nilpress-theme-fixture/package.json', (t) =>
      t.replace(`^${v}`, `>=${v}`),
    )
    const checks = await runDoctor(await loadProject(p.dir))
    const c = checks.find((x) => /peer/.test(x.message))
    expect(c?.status).toBe('warn')
  })
})

describe('doctor: workspace peer range', () => {
  it('treats a workspace: peer range as satisfied', async () => {
    const p = await site()
    const v = await coreVersion()
    await p.edit('node_modules/nilpress-theme-fixture/package.json', (t) =>
      t.replace(`^${v}`, 'workspace:^'),
    )
    const checks = await runDoctor(await loadProject(p.dir))
    const peer = checks.filter((x) => /peer/.test(x.message))
    expect(peer.map((c) => c.status)).toEqual(['ok'])
  })
})

describe('caret ranges', () => {
  it('follows caret semantics', async () => {
    const { caretSatisfied } = await import('../src/theme.ts')
    expect(caretSatisfied('^1.2.3', '1.9.0')).toBe(true)
    expect(caretSatisfied('^1.2.3', '2.0.0')).toBe(false)
    expect(caretSatisfied('^1.2.3', '1.2.2')).toBe(false)
    expect(caretSatisfied('^0.3.1', '0.3.9')).toBe(true)
    expect(caretSatisfied('^0.3.1', '0.4.0')).toBe(false)
    expect(caretSatisfied('^0.0.3', '0.0.3')).toBe(true)
    expect(caretSatisfied('^0.0.3', '0.0.4')).toBe(false)
    expect(caretSatisfied('^0.0.0', '0.0.0-beta.1')).toBe(true)
    // A pre-release range, as a published pre-release's peer range reads.
    expect(caretSatisfied('^0.1.0-beta.1', '0.1.0-beta.1')).toBe(true)
    expect(caretSatisfied('^0.1.0-beta.1', '0.1.0-beta.2')).toBe(true)
    expect(caretSatisfied('^0.1.0-beta.1', '0.1.0-rc.1')).toBe(true)
    expect(caretSatisfied('^0.1.0-beta.1', '0.1.0')).toBe(true)
    expect(caretSatisfied('^0.1.0-beta.1', '0.1.4')).toBe(true)
    expect(caretSatisfied('^0.1.0-beta.2', '0.1.0-beta.1')).toBe(false)
    expect(caretSatisfied('^0.1.0-beta.2', '0.1.0-alpha.9')).toBe(false)
    expect(caretSatisfied('^0.1.0-beta.1', '0.0.9')).toBe(false)
    expect(caretSatisfied('^0.1.0-beta.1', '0.2.0')).toBe(false)
    expect(caretSatisfied('^1.0.0-rc.1', '1.3.0')).toBe(true)
    expect(caretSatisfied('^1.0.0-rc.1', '2.0.0-beta.1')).toBe(false)
    expect(caretSatisfied('>=1.0.0', '1.0.0')).toBeNull()
  })
})
