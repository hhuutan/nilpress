import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { NilpressConfigInput, ResolvedConfig } from '@nilpress/core'
import { build, type Message } from 'esbuild'
import { ProjectError } from './errors.ts'
import { CORE_API, type CoreApi, projectEntrySource } from './project-entry.ts'

/** The parts of `wrangler.jsonc` the CLI reads. Values come from the user: check before use. */
export interface WranglerConfig {
  name?: unknown
  main?: unknown
  compatibility_date?: unknown
  minify?: unknown
  assets?: { directory?: unknown; binding?: unknown; [key: string]: unknown }
  routes?: unknown
  route?: unknown
  d1_databases?: unknown
  r2_buckets?: unknown
  vars?: Record<string, unknown>
  triggers?: { crons?: unknown }
  limits?: { cpu_ms?: unknown }
  [key: string]: unknown
}

export interface Project {
  /** The site root. */
  cwd: string
  config: ResolvedConfig
  /** The site's `@nilpress/core`, bundled with the config. */
  core: CoreApi
  wrangler: WranglerConfig
  packageJson: Record<string, unknown>
}

/** The CLI's build output directory inside the site. */
export const OUT_DIR = '.nilpress'

/**
 * Loads the site in `cwd`: bundles `nilpress.config.ts` together with the core API into
 * `.nilpress/project.mjs` (so the site's own `@nilpress/core` runs, compiled by esbuild), imports
 * it, resolves the config and reads `wrangler.jsonc` and `package.json`.
 */
export async function loadProject(cwd: string): Promise<Project> {
  if (!existsSync(join(cwd, 'nilpress.config.ts'))) {
    throw new ProjectError(
      `No nilpress.config.ts in ${cwd}: run nilpress in the site's root directory.`,
    )
  }
  const packageJson = await readJsonObject(join(cwd, 'package.json'), 'package.json')
  const wrangler = await readWranglerConfig(cwd)
  const { config: input, core } = await importProject(cwd)
  const config = core.resolveConfig(input)
  return { cwd, config, core, wrangler, packageJson }
}

/** Project loads so far in this process: each import gets its own URL. */
let loads = 0

async function importProject(cwd: string): Promise<{ config: NilpressConfigInput; core: CoreApi }> {
  const dir = join(cwd, OUT_DIR)
  await mkdir(dir, { recursive: true })
  const entry = join(dir, 'project.ts')
  const outfile = join(dir, 'project.mjs')
  await writeFile(entry, projectEntrySource())
  try {
    await build({
      entryPoints: [entry],
      outfile,
      absWorkingDir: cwd,
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node22',
      jsx: 'automatic',
      jsxImportSource: 'hono/jsx',
      external: ['node:*'],
      // Bundled CommonJS dependencies may call `require` for Node built-ins.
      banner: {
        js: "import { createRequire as __npCreateRequire } from 'node:module'; const require = __npCreateRequire(import.meta.url);",
      },
      logLevel: 'silent',
    })
  } catch (err) {
    const errors = (err as { errors?: Message[] }).errors
    if (!Array.isArray(errors)) throw err
    throw new ProjectError(
      `Could not bundle nilpress.config.ts:\n${errors.map(formatMessage).join('\n')}`,
    )
  }
  // A new URL each time: a long-running command (dev) reloads the project after edits. Not `?t=`:
  // Vite (Vitest) strips that timestamp query and would return the first load from its cache.
  loads += 1
  const mod = (await import(`${pathToFileURL(outfile).href}?load=${loads}`)) as Record<
    string,
    unknown
  >
  if (!isObject(mod.config)) {
    throw new ProjectError('nilpress.config.ts must `export default defineConfig({ … })`.')
  }
  const core = {} as Record<string, unknown>
  for (const name of CORE_API) core[name] = mod[name]
  const missing = CORE_API.filter((name) => mod[name] === undefined)
  if (missing.length > 0) {
    throw new ProjectError(
      `The installed @nilpress/core does not export ${missing.join(', ')}: it is older than this nilpress. Install the same version of both.`,
    )
  }
  return { config: mod.config as unknown as NilpressConfigInput, core: core as unknown as CoreApi }
}

function formatMessage(m: Message): string {
  const where = m.location ? `${m.location.file}:${m.location.line}:${m.location.column + 1}: ` : ''
  return `  ${where}${m.text}`
}

/** Reads and parses `wrangler.jsonc`. */
export async function readWranglerConfig(cwd: string): Promise<WranglerConfig> {
  const file = join(cwd, 'wrangler.jsonc')
  if (!existsSync(file)) throw new ProjectError(`No wrangler.jsonc in ${cwd}.`)
  let value: unknown
  try {
    value = parseJsonc(await readFile(file, 'utf8'))
  } catch (err) {
    throw new ProjectError(`wrangler.jsonc: ${(err as Error).message}`)
  }
  if (!isObject(value)) throw new ProjectError('wrangler.jsonc: expected an object')
  return value as WranglerConfig
}

async function readJsonObject(file: string, label: string): Promise<Record<string, unknown>> {
  let value: unknown
  try {
    value = JSON.parse(await readFile(file, 'utf8'))
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    throw new ProjectError(
      code === 'ENOENT'
        ? `No ${label} in ${dirname(file)}.`
        : `${label}: ${(err as Error).message}`,
    )
  }
  if (!isObject(value)) throw new ProjectError(`${label}: expected an object`)
  return value
}

export function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/**
 * Parses JSON with comments (`//`, `/* *\/`) and trailing commas, as wrangler accepts it.
 * Comments become spaces (newlines kept), so `JSON.parse` positions still point at the source.
 */
export function parseJsonc(text: string): unknown {
  let out = ''
  let i = 0
  const n = text.length
  while (i < n) {
    const ch = text[i] as string
    if (ch === '"') {
      const start = i
      i++
      while (i < n && text[i] !== '"') i += text[i] === '\\' ? 2 : 1
      i++
      out += text.slice(start, i)
    } else if (ch === '/' && text[i + 1] === '/') {
      while (i < n && text[i] !== '\n') {
        out += ' '
        i++
      }
    } else if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2)
      if (end === -1) throw new SyntaxError('Unterminated block comment')
      out += text.slice(i, end + 2).replace(/[^\n]/g, ' ')
      i = end + 2
    } else {
      out += ch
      i++
    }
  }
  return JSON.parse(removeTrailingCommas(out))
}

/** Drops a `,` followed (after whitespace) by `}` or `]`, outside strings. */
function removeTrailingCommas(text: string): string {
  let out = ''
  let i = 0
  const n = text.length
  while (i < n) {
    const ch = text[i] as string
    if (ch === '"') {
      const start = i
      i++
      while (i < n && text[i] !== '"') i += text[i] === '\\' ? 2 : 1
      i++
      out += text.slice(start, i)
      continue
    }
    if (ch === ',') {
      let j = i + 1
      while (j < n && /\s/.test(text[j] as string)) j++
      if (text[j] === '}' || text[j] === ']') {
        out += ' '
        i++
        continue
      }
    }
    out += ch
    i++
  }
  return out
}
