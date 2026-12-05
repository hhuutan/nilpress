import { existsSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { buildSite } from '../src/build.ts'
import { loadProject } from '../src/config.ts'
import { makeProject, runCli, type TempProject } from './helpers/project.ts'

const projects: TempProject[] = []
async function site(opts?: Parameters<typeof makeProject>[0]) {
  const p = await makeProject(opts)
  projects.push(p)
  return p
}
afterEach(async () => {
  await Promise.all(projects.splice(0).map((p) => p.cleanup()))
})

const cacheVersion = (workerTs: string) => /cacheVersion: '([^']*)'/.exec(workerTs)?.[1]
const hashedCss = async (p: TempProject) =>
  (await readdir(join(p.dir, '.nilpress/public/assets/local'))).filter((f) => f.endsWith('.css'))

describe('nilpress build', () => {
  it('builds the fixture', async () => {
    const p = await site()
    const r = await runCli(['build'], { cwd: p.dir })
    expect(r.stderr).toBe('')
    expect(r.code).toBe(0)
    expect(existsSync(join(p.dir, '.nilpress/worker.ts'))).toBe(true)
    expect(existsSync(join(p.dir, '.nilpress/public/admin/index.html'))).toBe(true)
    expect(existsSync(join(p.dir, '.nilpress/public/admin/assets/index-stub.js'))).toBe(true)
    expect(existsSync(join(p.dir, '.nilpress/public/favicon.ico'))).toBe(true)
    const css = await hashedCss(p)
    expect(css).toHaveLength(1)
    expect(css[0]).toMatch(/^site\.[0-9a-f]{8}\.css$/)
    const manifest = JSON.parse(await p.read('.nilpress/assets-manifest.json'))
    expect(manifest).toEqual({
      'local/site.css': `local/${css[0]}`,
      'nilpress/forms.js': expect.stringMatching(/^nilpress\/forms\.[0-9a-f]{8}\.js$/),
    })
    expect(await p.read('.nilpress/public/.assetsignore')).toContain('admin/.vite')
    const worker = await p.read('.nilpress/worker.ts')
    expect(worker).toContain("import { createWorker } from '@nilpress/core'")
    expect(worker).toContain("import config from '../nilpress.config'")
    expect(cacheVersion(worker)).toMatch(/^[0-9a-f]{12}$/)
    expect(r.stdout).toContain(`build id ${cacheVersion(worker)}`)
    expect(r.stdout).toMatch(/Worker bundle\s+[\d.]+ KB gzip/)
    expect(r.stdout).toMatch(/Admin\s+[\d.]+ KB in 3 files/)
    expect(r.stdout).toMatch(/Theme assets\s+1/)
  })

  it('writes the forms script', async () => {
    const p = await site()
    expect((await runCli(['build'], { cwd: p.dir })).code).toBe(0)
    const manifest = JSON.parse(await p.read('.nilpress/assets-manifest.json'))
    const key = manifest['nilpress/forms.js'] as string
    expect(key).toMatch(/^nilpress\/forms\.[0-9a-f]{8}\.js$/)
    const script = await readFile(join(p.dir, '.nilpress/public/assets', key))
    expect(script.byteLength).toBeLessThanOrEqual(4096)
    expect(script.toString('utf8')).toContain('data-nilpress-form')

    // A site without attachments fields gets no forms script.
    await p.edit('nilpress.config.ts', (t) => t.replace('photos: attachments({ max: 3 }),', ''))
    expect((await runCli(['build'], { cwd: p.dir })).code).toBe(0)
    const without = JSON.parse(await p.read('.nilpress/assets-manifest.json'))
    expect(Object.keys(without)).toEqual(['local/site.css'])
  })

  it('build prints the startup proxy', async () => {
    const p = await site()
    const r = await runCli(['build'], { cwd: p.dir, env: { NILPRESS_STARTUP_PROBE: 'on' } })
    expect(r.code).toBe(0)
    expect(r.stdout).toMatch(/startup \(Node proxy\) \d+ ms ≈ \d+ ms on Workers/)
  })

  it('is reproducible', async () => {
    const p = await site()
    await runCli(['build'], { cwd: p.dir })
    const first = [
      await p.read('.nilpress/worker.ts'),
      await p.read('.nilpress/assets-manifest.json'),
    ]
    await runCli(['build'], { cwd: p.dir })
    expect([
      await p.read('.nilpress/worker.ts'),
      await p.read('.nilpress/assets-manifest.json'),
    ]).toEqual(first)
  })

  it('regenerates public/ from scratch', async () => {
    const p = await site()
    await runCli(['build'], { cwd: p.dir })
    await p.write('.nilpress/public/stale.txt', 'old')
    await p.edit('theme/assets/site.css', (t) => `${t}/* v2 */\n`)
    await runCli(['build'], { cwd: p.dir })
    expect(existsSync(join(p.dir, '.nilpress/public/stale.txt'))).toBe(false)
    expect(await hashedCss(p)).toHaveLength(1)
  })

  it('leaves the previous build intact when bundling fails', async () => {
    const p = await site()
    const project = await loadProject(p.dir)
    await buildSite(project)
    const worker = await p.read('.nilpress/worker.ts')
    const manifest = await p.read('.nilpress/assets-manifest.json')
    const css = await hashedCss(p)
    await p.edit('theme/assets/site.css', (t) => `${t}/* v2 */\n`)
    await p.edit('theme/index.tsx', (t) => `${t}\nexport const = {`)
    // The project was loaded before the break, so only the Worker bundle fails.
    await expect(buildSite(project)).rejects.toThrow(/Could not bundle/)
    expect(await p.read('.nilpress/worker.ts')).toBe(worker)
    expect(await p.read('.nilpress/assets-manifest.json')).toBe(manifest)
    expect(await hashedCss(p)).toEqual(css)
    expect(existsSync(join(p.dir, '.nilpress/public.next'))).toBe(false)
  })

  it('changes the build id with the theme', async () => {
    const p = await site()
    await runCli(['build'], { cwd: p.dir })
    const before = cacheVersion(await p.read('.nilpress/worker.ts'))
    await p.edit('theme/index.tsx', (t) => t.replace('Page not found', 'Nothing here'))
    await runCli(['build'], { cwd: p.dir })
    const after = cacheVersion(await p.read('.nilpress/worker.ts'))
    expect(after).toMatch(/^[0-9a-f]{12}$/)
    expect(after).not.toBe(before)
  })

  it('changes the build id with an asset', async () => {
    const p = await site()
    await runCli(['build'], { cwd: p.dir })
    const before = cacheVersion(await p.read('.nilpress/worker.ts'))
    await p.edit('theme/assets/site.css', (t) => `${t}a { color: red }\n`)
    await runCli(['build'], { cwd: p.dir })
    expect(cacheVersion(await p.read('.nilpress/worker.ts'))).not.toBe(before)
  })

  it('keeps undeclared plugins out', async () => {
    const p = await site()
    const inputs = async () =>
      Object.keys((await buildSite(await loadProject(p.dir))).metafile.inputs)
    const without = await inputs()
    expect(without.some((i) => i.includes('plugins/telegram'))).toBe(false)
    expect(without.some((i) => i.includes('plugins/indexnow'))).toBe(false)
    // The workspace core is bundled for the worker.
    expect(without.some((i) => i.includes('packages/core/src'))).toBe(true)

    const { symlink, realpath } = await import('node:fs/promises')
    const plugin = await realpath(join(__dirname, '../../../plugins/telegram'))
    await symlink(plugin, join(p.dir, 'node_modules/@nilpress/plugin-telegram'), 'dir')
    await p.edit('nilpress.config.ts', (t) =>
      t
        .replace(
          "import { theme } from './theme'",
          "import { telegram } from '@nilpress/plugin-telegram'\nimport { theme } from './theme'",
        )
        .replace('  theme,\n', '  theme,\n  plugins: [telegram()],\n'),
    )
    const withTelegram = await inputs()
    expect(withTelegram.some((i) => i.includes('plugins/telegram'))).toBe(true)
    expect(withTelegram.some((i) => i.includes('plugins/indexnow'))).toBe(false)
  })

  it('refuses reserved public files', async () => {
    for (const file of [
      'admin/x.html',
      'robots.txt',
      'assets/a.css',
      'sitemap-1.xml',
      '_headers',
      'index.html',
      'feed.xml',
    ]) {
      const p = await site()
      if (file === 'feed.xml') {
        await p.edit('theme/index.tsx', (t) =>
          t.replace('  notFound:', "  feed: { collection: 'services' },\n  notFound:"),
        )
      }
      await p.write(`public/${file}`, 'x')
      const r = await runCli(['build'], { cwd: p.dir })
      expect(r.code, file).toBe(1)
      expect(r.stderr, file).toContain(`public/${file}`)
      expect(existsSync(join(p.dir, '.nilpress/worker.ts')), file).toBe(false)
    }
  })

  it('allows feed.xml without a theme feed', async () => {
    const p = await site()
    await p.write('public/feed.xml', 'x')
    expect((await runCli(['build'], { cwd: p.dir })).code).toBe(0)
  })

  it('writes _headers', async () => {
    const p = await site()
    await runCli(['build'], { cwd: p.dir })
    const project = await loadProject(p.dir)
    const headers = await p.read('.nilpress/public/_headers')
    expect(headers.startsWith(project.core.adminHeadersFile(project.config))).toBe(true)
    expect(headers).toContain('/assets/*\n  Cache-Control: public, max-age=31536000, immutable')
  })

  it('satisfies doctor', async () => {
    const p = await site()
    await runCli(['build'], { cwd: p.dir })
    const r = await runCli(['doctor'], { cwd: p.dir })
    expect(r.stdout).not.toMatch(/✗.*_headers/)
    expect(r.stdout).toContain('has the admin headers')
  })

  it('needs @nilpress/admin', async () => {
    const p = await site({ adminVersion: null })
    const r = await runCli(['build'], { cwd: p.dir })
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('install @nilpress/admin')
  })
})
