/**
 * The hash of a tree's runtime sources, which a Free-plan gate is recorded with
 * (scripts/budgets/calibrate.mjs) and which `check.mjs --tag` compares with the tagged tree's.
 *
 * The runtime sources are every file under `packages/<name>/src/`, `themes/<name>/src/` and
 * `plugins/<name>/src/` (the starter's Worker bundles its plugins), plus
 * `packages/core/src/system/free-limits.json` (which lies under the first already), but not:
 * - test files: `*.test.*`, `*.spec.*`, and anything under a `test/`, `tests/` or `__tests__/`
 *   directory;
 * - dependencies and build output: anything under `node_modules/`, `dist/`, `build/`,
 *   `coverage/`, `.wrangler/`, `.nilpress/` or `.turbo/`;
 * - a site's own files (`examples/*`), such as its `nilpress.config.ts`.
 *
 * The hash is the hex SHA-256 of `path\0content\0` for each file, in the byte order of the paths,
 * where a path is relative to the root in POSIX form and a content is the file's raw bytes. It is
 * a content hash, not a commit: it is the same in any checkout of the same sources, and it
 * survives a history rewrite.
 */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'

/** The directories whose `<name>/src/` holds runtime sources. */
const ROOTS = ['packages', 'themes', 'plugins']

/** Runtime sources outside `ROOTS`' `src/` directories, or there already (hashed once). */
const EXTRA = ['packages/core/src/system/free-limits.json']

/** Directories that hold no runtime source: tests, dependencies, build output. */
const SKIPPED_DIRS = new Set([
  'test',
  'tests',
  '__tests__',
  'node_modules',
  'dist',
  'build',
  'coverage',
  '.wrangler',
  '.nilpress',
  '.turbo',
])

/** A test file: `x.test.ts`, `x.spec.tsx`. */
const isTestFile = (name) => /\.(test|spec)\./.test(name)

/** The entries of `dir`, or `[]` when it does not exist. */
async function entries(dir) {
  try {
    return await readdir(dir, { withFileTypes: true })
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
}

/** True when `path` is a regular file; false when it does not exist. */
async function isFile(path) {
  try {
    return (await lstat(path)).isFile()
  } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
}

/** The runtime source files under `dir` (`rel` its POSIX path from the root), recursively. */
async function* walk(root, rel) {
  for (const entry of await entries(join(root, ...rel.split('/')))) {
    const path = `${rel}/${entry.name}`
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRS.has(entry.name)) yield* walk(root, path)
    } else if (entry.isFile()) {
      if (!isTestFile(entry.name)) yield path
    } else {
      // A symbolic link or a special file: its content is not this tree's, so no hash is safe.
      throw new Error(`${path}: not a regular file; the runtime sources hold only files`)
    }
  }
}

/** The runtime source paths of `root`, relative and POSIX, in byte order. */
export async function sourcePaths(root) {
  const paths = new Set()
  for (const top of ROOTS) {
    for (const entry of await entries(join(root, top))) {
      if (entry.isDirectory())
        for await (const path of walk(root, `${top}/${entry.name}/src`)) paths.add(path)
    }
  }
  for (const path of EXTRA) if (await isFile(join(root, ...path.split('/')))) paths.add(path)
  return [...paths].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
}

/**
 * The hex SHA-256 of `root`'s runtime sources (see above). Fails when `root` has none, so a
 * wrong root is never hashed as an empty tree.
 * @param {string} root
 * @returns {Promise<string>}
 */
export async function sourceHash(root) {
  const paths = await sourcePaths(root)
  if (paths.length === 0) {
    throw new Error(
      `${root}: no runtime sources (packages/*/src, themes/*/src, plugins/*/src) to hash`,
    )
  }
  const hash = createHash('sha256')
  const nul = Buffer.from([0])
  for (const path of paths) {
    hash.update(Buffer.from(path, 'utf8'))
    hash.update(nul)
    hash.update(await readFile(join(root, ...path.split('/'))))
    hash.update(nul)
  }
  return hash.digest('hex')
}

/**
 * The uncommitted changes under `root`'s `packages`, `themes` and `plugins` (tracked or not, test
 * files included), as `git status --porcelain` lines: a gate recorded, or a tag checked, while
 * there are any would not measure a commit. Fails when `root` is no git work tree.
 * @param {string} root
 * @returns {Promise<string[]>}
 */
export async function runtimeSourceChanges(root) {
  const args = ['status', '--porcelain', '--untracked-files=all', '--', ...ROOTS]
  const { stdout } = await promisify(execFile)('git', args, { cwd: root })
  return stdout.split('\n').filter((line) => line.trim() !== '')
}
