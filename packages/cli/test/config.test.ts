import { existsSync } from 'node:fs'
import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { loadProject, parseJsonc } from '../src/config.ts'
import { ProjectError } from '../src/errors.ts'
import { CORE_API } from '../src/project-entry.ts'
import { makeProject, runCli, type TempProject } from './helpers/project.ts'

let project: TempProject | undefined
afterEach(async () => {
  await project?.cleanup()
  project = undefined
})

describe('loadProject', () => {
  it('loads the fixture', async () => {
    project = await makeProject()
    const loaded = await loadProject(project.dir)
    expect(loaded.cwd).toBe(project.dir)
    expect([...loaded.config.collections.keys()]).toContain('services')
    expect([...loaded.config.forms.keys()]).toEqual(['quote-request'])
    expect(loaded.config.site.host).toBe('www.example.com')
    expect(loaded.wrangler.main).toBe('.nilpress/worker.ts')
    expect(loaded.packageJson.name).toBe('site-basic')
    for (const name of CORE_API) expect(loaded.core[name]).toBeDefined()
    expect(loaded.core.adminHeaders(loaded.config)['Content-Security-Policy']).toContain(
      'https://media.example.com',
    )

    const entry = await project.read('.nilpress/project.ts')
    expect(entry).toContain("export { default as config } from '../nilpress.config'")
    const bundle = await project.read('.nilpress/project.mjs')
    expect(bundle).not.toMatch(/from\s*["']@nilpress\//)
    expect(bundle).not.toMatch(/import\(\s*["']@nilpress\//)
    expect(bundle).not.toMatch(/from\s*["']hono/)
  })

  it('bundles the core installed in the site', async () => {
    project = await makeProject()
    const loaded = await loadProject(project.dir)
    const pkg = JSON.parse(
      await readFile(join(project.dir, 'node_modules/@nilpress/core/package.json'), 'utf8'),
    )
    expect(loaded.core.VERSION).toBe(pkg.version)
  })

  it('fails with a clear message when the config is missing', async () => {
    project = await makeProject()
    await rm(join(project.dir, 'nilpress.config.ts'))
    await expect(loadProject(project.dir)).rejects.toThrow(ProjectError)
    await expect(loadProject(project.dir)).rejects.toThrow(/nilpress\.config\.ts/)
  })

  it('reports bundling errors', async () => {
    project = await makeProject()
    await project.write(
      'nilpress.config.ts',
      "import { nope } from './missing'\nexport default nope\n",
    )
    await expect(loadProject(project.dir)).rejects.toThrow(/missing/)
    expect(existsSync(join(project.dir, '.nilpress/project.ts'))).toBe(true)
  })

  it('explains a core that lacks part of the API', async () => {
    project = await makeProject()
    const core = join(project.dir, 'node_modules/@nilpress/core')
    await rm(core)
    await project.write(
      'node_modules/@nilpress/core/package.json',
      '{ "name": "@nilpress/core", "version": "0.0.1", "type": "module", "main": "index.js" }',
    )
    await project.write(
      'node_modules/@nilpress/core/index.js',
      'export const VERSION = "0.0.1"\nexport const defineConfig = (c) => c\n',
    )
    await project.write(
      'nilpress.config.ts',
      "import { defineConfig } from '@nilpress/core'\nexport default defineConfig({})\n",
    )
    await expect(loadProject(project.dir)).rejects.toThrow(/older than this nilpress/)
  })

  it('needs a default export', async () => {
    project = await makeProject()
    await project.write('nilpress.config.ts', 'export const x = 1\nexport default undefined\n')
    await expect(loadProject(project.dir)).rejects.toThrow(/export default defineConfig/)
  })

  it('reports config errors', async () => {
    project = await makeProject()
    await project.edit('nilpress.config.ts', (s) =>
      s
        .replace("default: 'en', available: ['en']", "default: 'english', available: ['en']")
        .replace("'https://media.example.com'", "'http://media.example.com/path'"),
    )
    const res = await runCli(['doctor'], { cwd: project.dir })
    expect(res.code).toBe(1)
    expect(res.stderr).toContain('Invalid Nilpress config')
    expect(res.stderr).toMatch(/✗ Invalid default locale code "english"/)
    expect(res.stderr).toMatch(/✗ media\.publicBaseUrl must be an https: origin/)
  })

  it('reports a broken wrangler.jsonc', async () => {
    project = await makeProject()
    await project.write('wrangler.jsonc', '{ "name": "x", ')
    const res = await runCli(['doctor'], { cwd: project.dir })
    expect(res.code).toBe(1)
    expect(res.stderr).toContain('wrangler.jsonc')
  })
})

describe('parseJsonc', () => {
  it('parses JSONC', () => {
    const text = `// leading comment
{
  /* block
     comment */
  "a": 1, // trailing comment
  "url": "https://example.com/*not a comment*/", // the string keeps its slashes
  "list": [1, 2, 3,],
  "nested": { "b": "x,]", "c": [ { "d": true, }, ], },
}
`
    expect(parseJsonc(text)).toEqual({
      a: 1,
      url: 'https://example.com/*not a comment*/',
      list: [1, 2, 3],
      nested: { b: 'x,]', c: [{ d: true }] },
    })
  })

  it('keeps escaped quotes inside strings', () => {
    expect(parseJsonc('{ "a": "say \\"hi\\" // not a comment", }')).toEqual({
      a: 'say "hi" // not a comment',
    })
  })

  it('rejects invalid JSONC', () => {
    expect(() => parseJsonc('{ "a": 1 /* open')).toThrow(/comment/)
    expect(() => parseJsonc('{ "a": }')).toThrow()
    expect(() => parseJsonc('{ "a": 1,, }')).toThrow()
  })
})
