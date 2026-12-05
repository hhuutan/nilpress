import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import {
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, extname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { gzipSync } from 'node:zlib'
import { build, type Message, type Metafile, transform } from 'esbuild'
import type { CommandContext } from './cli.ts'
import { loadProject, OUT_DIR, type Project } from './config.ts'
import { ASSETS_DIR } from './doctor.ts'
import { workerEntrySource } from './entry-template.ts'
import { ProjectError } from './errors.ts'
import { findThemePackages } from './theme.ts'

export interface BuildResult {
  /** The first 12 hex characters of the SHA-256 over the Worker bundle and the manifest. */
  buildId: string
  /** The gzip size of the minified Worker bundle (wrangler's own bundle differs slightly). */
  workerGzipBytes: number
  adminBytes: number
  adminFiles: number
  /** The theme assets in the manifest. */
  assetCount: number
  /**
   * `<theme name>/<path>` → `<theme name>/<path with .<hash8> before the extension>`, and
   * `nilpress/forms.js` (the forms script) when a form has attachments fields.
   */
  manifest: Record<string, string>
  /** The esbuild metafile of the bundle the build id comes from. */
  metafile: Metafile
}

/** Names `public/` may not use: the Worker or the build owns them. */
const RESERVED_DIRS = new Set(['admin', 'assets', 'api', 'media', 'forms'])
/** `index.html` would be served for `/` before the Worker runs, shadowing the home page. */
const RESERVED_FILES = new Set([
  '_headers',
  '_redirects',
  'robots.txt',
  '.assetsignore',
  'index.html',
])
const IMMUTABLE = 'public, max-age=31536000, immutable'

/** Every file under `dir` as a `/`-separated path relative to it, sorted. */
async function walk(dir: string, prefix = ''): Promise<string[]> {
  const entries = await readdir(join(dir, prefix), { withFileTypes: true })
  const out: string[] = []
  for (const entry of entries) {
    const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`
    if (entry.isDirectory()) out.push(...(await walk(dir, rel)))
    else if (entry.isFile()) out.push(rel)
  }
  return out.sort()
}

const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex')

/** `site.css` → `site.1a2b3c4d.css`. */
function hashedName(path: string, content: Uint8Array): string {
  const ext = extname(path)
  return `${path.slice(0, path.length - ext.length)}.${sha256(content).slice(0, 8)}${ext}`
}

/** The manifest key of the forms script (`ctx.form(name).script`). */
const FORMS_SCRIPT = 'nilpress/forms.js'

const hasAttachments = (form: { fields: Record<string, { kind: string }> }) =>
  Object.values(form.fields).some((f) => f.kind === 'attachments')

/** The site core's forms script, minified for ES2020 browsers. */
async function formsScript(project: Project): Promise<Uint8Array> {
  const { code } = await transform(project.core.FORMS_CLIENT_SOURCE, {
    loader: 'js',
    minify: true,
    target: 'es2020',
    legalComments: 'none',
  })
  return new TextEncoder().encode(code)
}

/** The feed path of the theme, which the Worker serves. */
function feedPath(project: Project): string | null {
  const feed = project.config.theme?.feed
  return feed === undefined ? null : (feed.path ?? '/feed.xml')
}

/** `public/` files that would shadow something the Worker or the build serves. */
function reservedPublicFiles(files: string[], feed: string | null): string[] {
  return files.filter((file) => {
    const first = file.split('/')[0] as string
    const isTop = !file.includes('/')
    if (RESERVED_DIRS.has(first)) return true
    if (isTop && (RESERVED_FILES.has(file) || /^sitemap.*\.xml$/.test(file))) return true
    return feed !== null && file === feed.replace(/^\//, '')
  })
}

async function copyTree(from: string, to: string): Promise<{ files: number; bytes: number }> {
  await cp(from, to, { recursive: true })
  let bytes = 0
  const files = await walk(to)
  for (const file of files) bytes += (await stat(join(to, file))).size
  return { files: files.length, bytes }
}

function adminDist(cwd: string): string {
  // The nearest node_modules up from the site, as the package manager hoists them.
  for (let dir = cwd; ; dir = dirname(dir)) {
    const pkg = join(dir, 'node_modules', '@nilpress', 'admin')
    if (existsSync(join(pkg, 'package.json'))) {
      // The package ships its Vite output as dist/admin/ (base /admin/), served at /admin/.
      if (!existsSync(join(pkg, 'dist', 'admin', 'index.html'))) {
        throw new ProjectError(`@nilpress/admin has no dist/admin/index.html (looked in ${pkg}).`)
      }
      return join(pkg, 'dist', 'admin')
    }
    if (dirname(dir) === dir) {
      throw new ProjectError('@nilpress/admin is not installed: install @nilpress/admin.')
    }
  }
}

/** The Worker bundle (as the entry with an empty cache version), minified for workerd. */
async function bundleWorker(
  cwd: string,
  outDir: string,
  manifestPath: string,
): Promise<{ code: string; metafile: Metafile }> {
  try {
    const result = await build({
      stdin: {
        contents: workerEntrySource(''),
        resolveDir: outDir,
        sourcefile: 'worker.ts',
        loader: 'ts',
      },
      absWorkingDir: cwd,
      bundle: true,
      write: false,
      metafile: true,
      platform: 'neutral',
      format: 'esm',
      conditions: ['workerd', 'worker'],
      mainFields: ['module', 'main'],
      jsx: 'automatic',
      jsxImportSource: 'hono/jsx',
      minify: true,
      external: ['node:*', 'cloudflare:*'],
      outfile: join(outDir, 'worker.bundle.js'),
      // The manifest of this build, not the one of the previous build still in outDir.
      plugins: [
        {
          name: 'nilpress-manifest',
          setup(b) {
            b.onResolve({ filter: /assets-manifest\.json$/ }, () => ({ path: manifestPath }))
          },
        },
      ],
      logLevel: 'silent',
    })
    return { code: result.outputFiles[0]?.text ?? '', metafile: result.metafile }
  } catch (err) {
    const errors = (err as { errors?: Message[] }).errors
    if (!Array.isArray(errors)) throw err
    const lines = errors.map((m) => {
      const where = m.location ? `${m.location.file}:${m.location.line}: ` : ''
      return `  ${where}${m.text}`
    })
    throw new ProjectError(`Could not bundle the Worker:\n${lines.join('\n')}`)
  }
}

/** `_headers`: the admin rules (verbatim, doctor compares them) and the immutable theme assets. */
function headersFile(project: Project): string {
  return `${project.core.adminHeadersFile(project.config)}\n/assets/*\n  Cache-Control: ${IMMUTABLE}\n`
}

/**
 * Builds the site into `.nilpress/`: `worker.ts`, `assets-manifest.json` and `public/` (the admin
 * app, hashed theme assets, the site's `public/` files, `_headers`, `.assetsignore`). The output
 * is regenerated from scratch and reproducible: the same sources give the same bytes.
 */
export async function buildSite(project: Project): Promise<BuildResult> {
  const { cwd } = project
  const outDir = join(cwd, OUT_DIR)
  const publicFinal = join(cwd, ASSETS_DIR)
  // Everything is staged first: a failed build leaves the previous output untouched.
  const publicOut = join(outDir, 'public.next')
  const manifestNext = join(outDir, 'assets-manifest.next.json')

  const adminFrom = adminDist(cwd)
  const publicFrom = join(cwd, 'public')
  const publicFiles = existsSync(publicFrom) ? await walk(publicFrom) : []
  const reserved = reservedPublicFiles(publicFiles, feedPath(project))
  if (reserved.length > 0) {
    throw new ProjectError(
      `public/ has files the site or the build serves itself: ${reserved.map((f) => `public/${f}`).join(', ')}. ` +
        'Rename or remove them (admin/, assets/, api/, media/, forms/, _headers, _redirects, robots.txt, index.html, sitemap*.xml and the feed path are reserved).',
    )
  }

  await rm(publicOut, { recursive: true, force: true })
  await mkdir(publicOut, { recursive: true })
  try {
    return await stageAndSwap()
  } finally {
    await rm(publicOut, { recursive: true, force: true })
    await rm(manifestNext, { force: true })
  }

  async function stageAndSwap(): Promise<BuildResult> {
    // Theme assets: <theme package>/<assets>/** → assets/<theme name>/<hashed path>, and
    // theme/assets/** → assets/local/<hashed path>.
    const manifest: Record<string, string> = {}
    let assetCount = 0
    const addAssets = async (from: string, name: string) => {
      for (const file of existsSync(from) ? await walk(from) : []) {
        const content = await readFile(join(from, file))
        const hashed = `${name}/${hashedName(file, content)}`
        const target = join(publicOut, 'assets', ...hashed.split('/'))
        await mkdir(dirname(target), { recursive: true })
        await writeFile(target, content)
        manifest[`${name}/${file}`] = hashed
        assetCount += 1
      }
    }
    for (const pkg of await findThemePackages(cwd, project.packageJson)) {
      const from = join(pkg.dir, pkg.assets)
      if (!existsSync(from)) {
        throw new ProjectError(
          `${pkg.dependency} has no ${pkg.assets}/ directory (nilpress.assets).`,
        )
      }
      await addAssets(from, pkg.name)
    }
    await addAssets(join(cwd, 'theme', 'assets'), 'local')
    if ([...project.config.forms.values()].some(hasAttachments)) {
      if (Object.keys(manifest).some((key) => key.startsWith('nilpress/'))) {
        throw new ProjectError('A theme named "nilpress" would shadow the forms script: rename it.')
      }
      const script = await formsScript(project)
      const hashed = hashedName(FORMS_SCRIPT, script)
      const target = join(publicOut, 'assets', ...hashed.split('/'))
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, script)
      manifest[FORMS_SCRIPT] = hashed
    }
    const sorted = Object.fromEntries(Object.entries(manifest).sort(([a], [b]) => (a < b ? -1 : 1)))
    const manifestJson = `${JSON.stringify(sorted, null, 2)}\n`
    await writeFile(manifestNext, manifestJson)

    const admin = await copyTree(adminFrom, join(publicOut, 'admin'))
    for (const file of publicFiles) {
      const target = join(publicOut, ...file.split('/'))
      await mkdir(dirname(target), { recursive: true })
      await cp(join(publicFrom, ...file.split('/')), target)
    }
    await writeFile(join(publicOut, '_headers'), headersFile(project))
    await writeFile(join(publicOut, '.assetsignore'), 'admin/.vite\n')

    const { code, metafile } = await bundleWorker(cwd, outDir, manifestNext)
    const buildId = sha256(code + manifestJson).slice(0, 12)
    // The bundle succeeded: swap the staged output in.
    await rm(publicFinal, { recursive: true, force: true })
    await rename(publicOut, publicFinal)
    await rename(manifestNext, join(outDir, 'assets-manifest.json'))
    await writeFile(join(outDir, 'worker.ts'), workerEntrySource(buildId))

    return {
      buildId,
      workerGzipBytes: gzipSync(code).length,
      adminBytes: admin.bytes,
      adminFiles: admin.files,
      assetCount,
      manifest: sorted,
      metafile,
    }
  }
}

/** The module init of a bundle in a fresh Node process, in ms, on stdout. */
const STARTUP_PROBE =
  'const t0 = performance.now(); await import(process.argv[1]); process.stdout.write(String(performance.now() - t0))'

/**
 * The median time `import(bundleFile)` takes in `runs` fresh Node child processes, in ms. The
 * bundle is an ES module for Node (see `bundleForNode`): its module scope is what Workers
 * counts as startup. The startup warm-up is not in it: in Node it goes on after the import,
 * from its first `await` (`system/warm-up.ts`), where workerd runs it within startup. So this is
 * a lower bound: the Worker Startup Time of `wrangler deploy` is the authoritative figure.
 */
export async function measureStartupMs(bundleFile: string, runs = 3): Promise<number> {
  const run = promisify(execFile)
  const times: number[] = []
  for (let i = 0; i < runs; i++) {
    const { stdout } = await run(process.execPath, [
      '--input-type=module',
      '-e',
      STARTUP_PROBE,
      pathToFileURL(bundleFile).href,
    ])
    times.push(Number(stdout))
  }
  times.sort((a, b) => a - b)
  const mid = times.length >> 1
  return times.length % 2 === 1
    ? (times[mid] as number)
    : ((times[mid - 1] as number) + (times[mid] as number)) / 2
}

/** Bundles the site's Worker entry for Node into `outfile`, for `measureStartupMs`. */
async function bundleForNode(cwd: string, outDir: string, outfile: string): Promise<void> {
  await build({
    stdin: {
      contents: workerEntrySource('startup'),
      resolveDir: outDir,
      sourcefile: 'worker.ts',
      loader: 'ts',
    },
    absWorkingDir: cwd,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    jsx: 'automatic',
    jsxImportSource: 'hono/jsx',
    external: ['node:*'],
    outfile,
    logLevel: 'silent',
    // Some dependencies use require() of Node built-ins from ESM output.
    banner: {
      js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);",
    },
  })
}

/**
 * Workers module init is about this many times Node's (`startupFactor` of the CI proxy's
 * calibration.json).
 */
const STARTUP_FACTOR = 5
/** Startup budget of the Free plan contract, in ms on Workers. */
const STARTUP_MAX_MS = 300

const kb = (bytes: number) => `${(bytes / 1024).toFixed(1)} KB`

/** `nilpress build`. */
export async function buildCommand({ io }: CommandContext): Promise<number> {
  const project = await loadProject(io.cwd)
  const r = await buildSite(project)
  if (io.env.NILPRESS_STARTUP_PROBE === 'off') {
    io.stdout.write(
      [
        `Built ${OUT_DIR}/ (build id ${r.buildId})`,
        `  Worker bundle  ${kb(r.workerGzipBytes)} gzip`,
        `  Admin          ${kb(r.adminBytes)} in ${r.adminFiles} files`,
        `  Theme assets   ${r.assetCount}`,
        '  startup (Node proxy) skipped (NILPRESS_STARTUP_PROBE=off)',
        '',
      ].join('\n'),
    )
    return 0
  }
  const scratch = await mkdtemp(join(tmpdir(), 'nilpress-startup-'))
  let startupMs: number
  try {
    const bundle = join(scratch, 'worker.mjs')
    await bundleForNode(project.cwd, join(project.cwd, OUT_DIR), bundle)
    startupMs = await measureStartupMs(bundle)
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
  const onWorkers = startupMs * STARTUP_FACTOR
  io.stdout.write(
    [
      `Built ${OUT_DIR}/ (build id ${r.buildId})`,
      `  Worker bundle  ${kb(r.workerGzipBytes)} gzip`,
      `  Admin          ${kb(r.adminBytes)} in ${r.adminFiles} files`,
      `  Theme assets   ${r.assetCount}`,
      `  startup (Node proxy) ${Math.round(startupMs)} ms ≈ ${Math.round(onWorkers)} ms on Workers`,
      "    (module scope only: it ends at the warm-up's first await; the Worker Startup Time",
      '    that wrangler deploy prints is the real figure)',
      '',
    ].join('\n'),
  )
  if (onWorkers > STARTUP_MAX_MS) {
    io.stderr.write(
      `Warning: module init takes ${Math.round(startupMs)} ms in Node (≈ ${Math.round(onWorkers)} ms on Workers); the Free plan contract allows ${STARTUP_MAX_MS} ms (${STARTUP_MAX_MS / STARTUP_FACTOR} ms in Node). Move work out of module scope.\n`,
    )
  }
  return 0
}
