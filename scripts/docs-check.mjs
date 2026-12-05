// Checks the user documentation in docs/ (and the root and package READMEs that link it):
//  1. every relative link resolves to a file, and a `#anchor` to a heading of that file;
//  2. every fenced `ts` / `tsx` block of the code-bearing docs type-checks against the workspace
//     `@nilpress/core` (`tsc --noEmit`). A block is skipped when the line before it is
//     `<!-- docs-check: skip -->`.
// Usage: node scripts/docs-check.mjs
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** The docs whose `ts` / `tsx` blocks are compiled. */
export const CODE_DOCS = ['configuration.md', 'content-types.md', 'themes.md', 'plugins.md']
export const SKIP_MARKER = '<!-- docs-check: skip -->'

/** Markdown files to check: the root README, `docs/*.md` and the package READMEs linking them. */
export function markdownFiles(base = root) {
  const files = []
  if (existsSync(join(base, 'README.md'))) files.push(join(base, 'README.md'))
  const docs = join(base, 'docs')
  if (existsSync(docs)) {
    for (const name of readdirSync(docs).sort())
      if (name.endsWith('.md')) files.push(join(docs, name))
  }
  for (const group of ['packages', 'plugins', 'themes']) {
    const dir = join(base, group)
    if (!existsSync(dir)) continue
    for (const name of readdirSync(dir).sort()) {
      const readme = join(dir, name, 'README.md')
      if (existsSync(readme)) files.push(readme)
    }
  }
  return files
}

/** The headings' anchors the way GitHub makes them (duplicates get `-1`, `-2`, …). */
export function anchorsOf(markdown) {
  const seen = new Map()
  const anchors = new Set()
  let fence = null
  for (const line of markdown.split('\n')) {
    const f = /^\s*(```+|~~~+)/.exec(line)
    if (f) {
      if (fence === null) fence = f[1][0]
      else if (f[1][0] === fence) fence = null
      continue
    }
    if (fence !== null) continue
    const m = /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line)
    if (!m) continue
    const base = m[1]
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/[`*_]/g, '')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s-]/gu, '')
      .trim()
      .replace(/\s/g, '-')
    const n = seen.get(base) ?? 0
    seen.set(base, n + 1)
    anchors.add(n === 0 ? base : `${base}-${n}`)
  }
  return anchors
}

/** `[text](target)` links outside code, with their 1-based line numbers. */
export function linksOf(markdown) {
  const links = []
  let fence = null
  markdown.split('\n').forEach((line, i) => {
    const f = /^\s*(```+|~~~+)/.exec(line)
    if (f) {
      if (fence === null) fence = f[1][0]
      else if (f[1][0] === fence) fence = null
      return
    }
    if (fence !== null) return
    const text = line.replace(/`[^`]*`/g, '')
    for (const m of text.matchAll(/\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
      links.push({ target: m[1], line: i + 1 })
    }
  })
  return links
}

/** What a package README's absolute link to a file of this repository starts with. */
export const REPO_BLOB = 'https://github.com/hhuutan/nilpress/blob/main/'

/** Problems with the relative links, and the links into this repository, of one markdown file. */
export function checkLinks(file, base = root) {
  const problems = []
  const markdown = readFileSync(file, 'utf8')
  for (const { target, line } of linksOf(markdown)) {
    const isRepoUrl = target.startsWith(REPO_BLOB)
    if (!isRepoUrl && /^[a-z][a-z0-9+.-]*:/i.test(target)) continue // https:, mailto:, …
    const [path, anchor] = (isRepoUrl ? target.slice(REPO_BLOB.length) : target).split('#')
    const where = `${relative(base, file)}:${line}`
    const resolved = isRepoUrl
      ? resolve(base, decodeURI(path))
      : path === ''
        ? file
        : resolve(dirname(file), decodeURI(path))
    if (!existsSync(resolved)) {
      problems.push(`${where}: "${target}" does not exist`)
      continue
    }
    if (anchor !== undefined && anchor !== '' && resolved.endsWith('.md')) {
      if (!anchorsOf(readFileSync(resolved, 'utf8')).has(anchor)) {
        problems.push(`${where}: "${target}" has no heading "#${anchor}"`)
      }
    }
  }
  return problems
}

/** The `ts` / `tsx` fenced blocks of a markdown text: { lang, code, line, skip }. */
export function codeBlocks(markdown) {
  const lines = markdown.split('\n')
  const blocks = []
  for (let i = 0; i < lines.length; i++) {
    const open = /^```(tsx?)\s*$/.exec(lines[i])
    if (!open) continue
    let prev = i - 1
    while (prev >= 0 && lines[prev].trim() === '') prev--
    const skip = prev >= 0 && lines[prev].trim() === SKIP_MARKER
    const body = []
    let j = i + 1
    while (j < lines.length && !/^```\s*$/.test(lines[j])) body.push(lines[j++])
    blocks.push({ lang: open[1], code: body.join('\n'), line: i + 1, skip })
    i = j
  }
  return blocks
}

const tsconfig = (cacheDir) => {
  const at = (...p) => join(root, ...p)
  return {
    compilerOptions: {
      strict: true,
      noUncheckedIndexedAccess: true,
      exactOptionalPropertyTypes: true,
      module: 'ESNext',
      moduleResolution: 'Bundler',
      target: 'ES2022',
      types: ['@cloudflare/workers-types'],
      jsx: 'react-jsx',
      jsxImportSource: 'hono/jsx',
      skipLibCheck: true,
      noEmit: true,
      baseUrl: cacheDir,
      paths: {
        '@nilpress/core': [at('packages/core/src/index.ts')],
        '@nilpress/plugin-telegram': [at('plugins/telegram/src/index.ts')],
        '@nilpress/plugin-indexnow': [at('plugins/indexnow/src/index.ts')],
        '@nilpress/theme-starter': [at('themes/starter/src/index.tsx')],
      },
    },
    include: ['./*.ts', './*.tsx'],
  }
}

/** Type-checks the blocks; returns the problems, with locations in the markdown files. */
export function checkCode(base = root) {
  // Inside packages/core/node_modules (gitignored), so `hono` and the Workers types resolve.
  const cacheDir = join(base, 'packages/core/node_modules/.cache/docs-check')
  rmSync(cacheDir, { recursive: true, force: true })
  mkdirSync(cacheDir, { recursive: true })
  const origin = new Map()
  let count = 0
  try {
    for (const name of CODE_DOCS) {
      const file = join(base, 'docs', name)
      if (!existsSync(file)) continue
      for (const block of codeBlocks(readFileSync(file, 'utf8'))) {
        if (block.skip) continue
        const out = `${name.replace(/\.md$/, '')}-${block.line}.${block.lang}`
        // A block without imports or exports is a script: make it a module of its own.
        const isModule = /^\s*(import|export)\s/m.test(block.code)
        writeFileSync(join(cacheDir, out), isModule ? block.code : `${block.code}\nexport {}\n`)
        origin.set(out, `docs/${name}:${block.line}`)
        count++
      }
    }
    if (count === 0) return { count, problems: [] }
    writeFileSync(join(cacheDir, 'tsconfig.json'), JSON.stringify(tsconfig(cacheDir), null, 2))
    const need = createRequire(join(root, 'packages/core/package.json'))
    const tsc = need.resolve('typescript/lib/tsc.js')
    const r = spawnSync(
      process.execPath,
      [tsc, '-p', join(cacheDir, 'tsconfig.json'), '--pretty', 'false'],
      {
        encoding: 'utf8',
        cwd: cacheDir,
      },
    )
    if (r.status === 0) return { count, problems: [] }
    const problems = `${r.stdout}${r.stderr}`
      .split('\n')
      .filter((l) => l.trim() !== '')
      .map((l) => {
        const m = /^(?:.*[\\/])?([\w.-]+\.tsx?)\((\d+),(\d+)\): (.*)$/.exec(l)
        const src = m && origin.get(m[1])
        // The block's first code line is one below its fence.
        return m && src
          ? `${src.replace(/:(\d+)$/, (_, n) => `:${Number(n) + Number(m[2])}`)}: ${m[4]}`
          : l
      })
    return { count, problems }
  } finally {
    rmSync(cacheDir, { recursive: true, force: true })
  }
}

function main() {
  const problems = []
  const files = markdownFiles()
  for (const file of files) problems.push(...checkLinks(file))
  const code = checkCode()
  problems.push(...code.problems)
  if (problems.length > 0) {
    console.error(
      `docs-check: ${problems.length} problem(s)\n${problems.map((p) => `  ${p}`).join('\n')}`,
    )
    process.exit(1)
  }
  console.log(`docs-check: ${files.length} markdown files, ${code.count} code blocks: OK`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main()
