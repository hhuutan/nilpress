// The third-party notices of the admin bundle: `noticesFor` formats them, `collectModules` reads
// them from node_modules at build time. Nothing here is a runtime dependency of the package.
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * @param {{ name: string; version: string; license: string; text: string }[]} modules
 * @returns {string}
 */
export function noticesFor(modules) {
  const sorted = [...modules].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  const blocks = sorted.map((m) => `${m.name}@${m.version} — ${m.license}\n\n${m.text.trim()}\n`)
  return [
    'Third-party notices: the packages bundled into the Nilpress admin app.',
    '',
    ...blocks.flatMap((b) => [b, '']),
  ]
    .join('\n')
    .replace(/\n+$/, '\n')
}

/** The directory of the npm package a module id lives in, or null for the project's own files. */
export function packageDirOf(id) {
  const clean = id.replace(/^\0/, '').split('?')[0].replaceAll('\\', '/')
  const marker = '/node_modules/'
  const at = clean.lastIndexOf(marker)
  if (at === -1) return null
  const rest = clean.slice(at + marker.length).split('/')
  const length = rest[0]?.startsWith('@') ? 2 : 1
  if (rest.length <= length) return null
  return clean.slice(0, at + marker.length) + rest.slice(0, length).join('/')
}

/** Reads `package.json` and the `LICENSE*` file of every package behind the module ids. */
export function collectModules(ids) {
  const dirs = new Set()
  for (const id of ids) {
    const dir = packageDirOf(id)
    if (dir !== null) dirs.add(dir)
  }
  const modules = []
  for (const dir of dirs) {
    const manifestPath = join(dir, 'package.json')
    if (!existsSync(manifestPath)) continue
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    if (typeof manifest.name !== 'string' || typeof manifest.version !== 'string') continue
    const file = readdirSync(dir).find((f) => /^(licen[sc]e|copying)(\.\w+)?$/i.test(f))
    const license =
      typeof manifest.license === 'string'
        ? manifest.license
        : (manifest.license?.type ?? 'UNKNOWN')
    modules.push({
      name: manifest.name,
      version: manifest.version,
      license,
      text:
        file === undefined
          ? `No license file; the package.json declares ${license}.`
          : readFileSync(join(dir, file), 'utf8'),
    })
  }
  return modules
}

/** A Vite plugin that emits `THIRD-PARTY-NOTICES.txt` next to the bundle. */
export function noticesPlugin() {
  return {
    name: 'nilpress-third-party-notices',
    generateBundle(_options, bundle) {
      const ids = []
      for (const chunk of Object.values(bundle)) {
        if (chunk.type === 'chunk') ids.push(...Object.keys(chunk.modules))
      }
      this.emitFile({
        type: 'asset',
        fileName: 'THIRD-PARTY-NOTICES.txt',
        source: noticesFor(collectModules(ids)),
      })
    },
  }
}
