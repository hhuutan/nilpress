// @vitest-environment node
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'check-budget.mjs')
const KB = 1024

type Chunk = {
  file: string
  name?: string
  src?: string
  isEntry?: boolean
  isDynamicEntry?: boolean
  imports?: string[]
  dynamicImports?: string[]
  css?: string[]
}

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/**
 * A fake build: a Vite manifest plus its files. `sizes` maps each file to its byte size;
 * the bytes are random, so the gzip size is about the same as the raw size.
 */
function build(manifest: Record<string, Chunk>, sizes: Record<string, number>): string {
  const dir = mkdtempSync(join(tmpdir(), 'np-budget-'))
  dirs.push(dir)
  mkdirSync(join(dir, '.vite'))
  mkdirSync(join(dir, 'assets'))
  writeFileSync(join(dir, '.vite', 'manifest.json'), JSON.stringify(manifest))
  for (const [file, size] of Object.entries(sizes))
    writeFileSync(join(dir, file), randomBytes(size))
  return dir
}

function run(dir: string) {
  const res = spawnSync(process.execPath, [SCRIPT, dir], { encoding: 'utf8' })
  return { code: res.status, out: `${res.stdout}${res.stderr}` }
}

/** An entry with one static import, one stylesheet and the three kinds of lazy chunks. */
const MANIFEST: Record<string, Chunk> = {
  'index.html': {
    file: 'assets/index-AbC123_x.js',
    name: 'index',
    src: 'index.html',
    isEntry: true,
    imports: ['_shared-Q1w2E3r4.js'],
    dynamicImports: ['src/richtext/index.ts', 'src/media/compress.ts', 'src/i18n/vi.json'],
    css: ['assets/index-Zx9_Yw8v.css'],
  },
  '_shared-Q1w2E3r4.js': { file: 'assets/shared-Q1w2E3r4.js', name: 'shared' },
  'src/richtext/index.ts': {
    file: 'assets/richtext-Ab-12cDe.js',
    src: 'src/richtext/index.ts',
    isDynamicEntry: true,
    imports: ['_shared-Q1w2E3r4.js'],
    css: ['assets/richtext-Ff00Gg11.css'],
  },
  'src/media/compress.ts': {
    file: 'assets/compress-Hh22Ii33.js',
    src: 'src/media/compress.ts',
    isDynamicEntry: true,
  },
  'src/i18n/vi.json': {
    file: 'assets/i18n-vi-Jj44Kk55.js',
    src: 'src/i18n/vi.json',
    isDynamicEntry: true,
  },
}

const FILES: Record<string, number> = {
  'assets/index-AbC123_x.js': 40 * KB,
  'assets/shared-Q1w2E3r4.js': 20 * KB,
  'assets/index-Zx9_Yw8v.css': 8 * KB,
  'assets/richtext-Ab-12cDe.js': 80 * KB,
  'assets/richtext-Ff00Gg11.css': 2 * KB,
  'assets/compress-Hh22Ii33.js': 4 * KB,
  'assets/i18n-vi-Jj44Kk55.js': 6 * KB,
}

describe('check-budget', () => {
  it('passes a build within every budget and prints the table', () => {
    const { code, out } = run(build(MANIFEST, FILES))
    expect(code).toBe(0)
    // The initial set: the entry, its static import and its stylesheet (about 68 KB).
    expect(out).toMatch(/initial\s.*\b(6\d|7\d)\.\d KB\s.*96.0 KB\s.*ok/)
    expect(out).toMatch(/richtext\s.*\b8\d\.\d KB\s.*120\.0 KB\s.*ok/)
    expect(out).toMatch(/compress\s.*\b4\.\d KB\s.*20\.0 KB\s.*ok/)
    expect(out).toMatch(/i18n-vi\s.*\b6\.\d KB\s.*20\.0 KB\s.*ok/)
  })

  it('fails when the initial set is over budget', () => {
    const { code, out } = run(build(MANIFEST, { ...FILES, 'assets/shared-Q1w2E3r4.js': 140 * KB }))
    expect(code).toBe(1)
    expect(out).toMatch(/initial\s.*OVER/)
  })

  it('fails when a lazy chunk is over its budget', () => {
    const { code, out } = run(build(MANIFEST, { ...FILES, 'assets/compress-Hh22Ii33.js': 24 * KB }))
    expect(code).toBe(1)
    expect(out).toMatch(/compress\s.*OVER/)
  })

  it('fails on a lazy chunk without a budget, naming it', () => {
    const manifest: Record<string, Chunk> = {
      ...MANIFEST,
      'src/content/Editor.tsx': {
        file: 'assets/Editor-Ll66Mm77.js',
        src: 'src/content/Editor.tsx',
        isDynamicEntry: true,
      },
    }
    const { code, out } = run(build(manifest, { ...FILES, 'assets/Editor-Ll66Mm77.js': 1 * KB }))
    expect(code).toBe(1)
    expect(out).toContain('assets/Editor-Ll66Mm77.js')
  })

  it('fails without a manifest', () => {
    const dir = mkdtempSync(join(tmpdir(), 'np-budget-'))
    dirs.push(dir)
    const { code, out } = run(dir)
    expect(code).toBe(1)
    expect(out).toContain('manifest')
  })
})

describe('the production build', () => {
  const PKG = join(dirname(fileURLToPath(import.meta.url)), '..')

  it('puts the whole rich-text editor in one budgeted richtext-* chunk', () => {
    const out = mkdtempSync(join(tmpdir(), 'np-build-'))
    dirs.push(out)
    const vite = join(PKG, 'node_modules', 'vite', 'bin', 'vite.js')
    // Vitest sets NODE_ENV=test, which would build Preact's debug helpers into the entry.
    const built = spawnSync(process.execPath, [vite, 'build', '--outDir', out, '--emptyOutDir'], {
      cwd: PKG,
      encoding: 'utf8',
      env: { ...process.env, NODE_ENV: 'production' },
    })
    expect(built.status, `${built.stdout}${built.stderr}`).toBe(0)

    const { code, out: report } = run(out)
    expect(code, report).toBe(0)
    expect(report).toMatch(/richtext\s+\d+\s+\d+\.\d KB\s+120\.0 KB\s+ok/)

    const manifest = JSON.parse(
      readFileSync(join(out, '.vite', 'manifest.json'), 'utf8'),
    ) as Record<string, Chunk>
    const editor = Object.entries(manifest).find(([key]) => key.includes('src/richtext/'))
    expect(editor?.[1].file).toMatch(/^assets\/richtext-[\w-]+\.js$/)
    // Nothing of ProseMirror is in the entry chunk.
    const entry = Object.values(manifest).find((c) => c.isEntry === true) as Chunk
    expect(readFileSync(join(out, entry.file), 'utf8')).not.toContain('ProseMirror-hideselection')
  }, 120_000)
})
