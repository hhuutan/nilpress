import { existsSync } from 'node:fs'
import { cp, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { CommandContext } from './cli.ts'
import { isObject, loadProject } from './config.ts'
import { ProjectError } from './errors.ts'
import { parseOptions } from './migrate.ts'

/** A dependency of the site whose `package.json` has `nilpress.type === "theme"`. */
export interface ThemePackage {
  /** The npm package name. */
  dependency: string
  dir: string
  /** `nilpress.name`: the theme name, and the directory of its assets under `/assets/`. */
  name: string
  /** The assets directory inside the package (`nilpress.assets`, default `assets`). */
  assets: string
  /** The package's peer range for `@nilpress/core`, when it declares one. */
  corePeer: string | null
}

const THEME_NAME = /^[a-z][a-z0-9-]{0,40}$/

/** The directory of `name` as Node's `node_modules` lookup finds it from `root`. */
export function findPackageDir(root: string, name: string): string | null {
  for (let dir = root; ; dir = dirname(dir)) {
    const candidate = join(dir, 'node_modules', name)
    if (existsSync(join(candidate, 'package.json'))) return candidate
    if (dirname(dir) === dir) return null
  }
}

/**
 * The theme packages among the site's `dependencies` and `devDependencies` (sorted by
 * dependency name). A dependency that is not installed or has no `nilpress` theme field is
 * skipped; a theme field with a bad name is an error.
 */
export async function findThemePackages(
  cwd: string,
  packageJson: Record<string, unknown>,
): Promise<ThemePackage[]> {
  const names = new Set<string>()
  for (const key of ['dependencies', 'devDependencies']) {
    const deps = packageJson[key]
    if (isObject(deps)) for (const name of Object.keys(deps)) names.add(name)
  }
  const out: ThemePackage[] = []
  for (const dependency of [...names].sort()) {
    const dir = findPackageDir(cwd, dependency)
    if (dir === null) continue
    let pkg: unknown
    try {
      pkg = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'))
    } catch {
      continue
    }
    if (!isObject(pkg) || !isObject(pkg.nilpress) || pkg.nilpress.type !== 'theme') continue
    const { name, assets } = pkg.nilpress
    if (typeof name !== 'string' || !THEME_NAME.test(name) || name === 'local') {
      throw new ProjectError(
        `${dependency}: nilpress.name must match ${THEME_NAME.source} and not be "local" (got ${JSON.stringify(name ?? null)}).`,
      )
    }
    if (assets !== undefined && typeof assets !== 'string') {
      throw new ProjectError(`${dependency}: nilpress.assets must be a directory name.`)
    }
    const peers = isObject(pkg.peerDependencies) ? pkg.peerDependencies : {}
    out.push({
      dependency,
      dir,
      name,
      assets: assets ?? 'assets',
      corePeer: typeof peers['@nilpress/core'] === 'string' ? peers['@nilpress/core'] : null,
    })
  }
  const seen = new Map<string, string>()
  for (const t of out) {
    const other = seen.get(t.name)
    if (other !== undefined) {
      throw new ProjectError(
        `${other} and ${t.dependency} are both theme packages named "${t.name}": remove one.`,
      )
    }
    seen.set(t.name, t.dependency)
  }
  return out
}

/** Semver precedence of two pre-release parts (`beta.1`): negative, 0 or positive. */
function comparePrerelease(a: string, b: string): number {
  const x = a.split('.')
  const y = b.split('.')
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const p = x[i]
    const q = y[i]
    if (p === undefined) return -1
    if (q === undefined) return 1
    const pn = /^\d+$/.test(p)
    const qn = /^\d+$/.test(q)
    if (pn && qn && Number(p) !== Number(q)) return Number(p) - Number(q)
    if (pn !== qn) return pn ? -1 : 1
    if (p !== q) return p < q ? -1 : 1
  }
  return 0
}

/**
 * Whether `version` satisfies the caret range `range` (`^x.y.z` or `^x.y.z-pre`): `>=x.y.z <(x+1).0.0`, for
 * `0.y.z` `>=0.y.z <0.(y+1).0`, for `0.0.z` exactly `0.0.z`. A prerelease suffix on `version`
 * is ignored, except against a range with a prerelease of the same `x.y.z`, where it must not
 * be lower (`^0.1.0-beta.2` takes `0.1.0-beta.2`, `0.1.0-rc.1` and `0.1.0`, not `0.1.0-beta.1`).
 * `null` when `range` is not a caret range (or `version` is not a version).
 */
export function caretSatisfied(range: string, version: string): boolean | null {
  const r = /^\^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/.exec(range.trim())
  const v = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?/.exec(version)
  if (r === null || v === null) return null
  const [rM, rm, rp] = [Number(r[1]), Number(r[2]), Number(r[3])]
  const [vM, vm, vp] = [Number(v[1]), Number(v[2]), Number(v[3])]
  const rPre = r[4]
  const vPre = v[4]
  const samePatch = vM === rM && vm === rm && vp === rp
  if (samePatch && rPre !== undefined && vPre !== undefined && comparePrerelease(vPre, rPre) < 0)
    return false
  if (rM > 0) return vM === rM && (vm > rm || (vm === rm && vp >= rp))
  if (rm > 0) return vM === 0 && vm === rm && vp >= rp
  return vM === 0 && vm === 0 && vp === rp
}

const SOURCE_FILE = /\.(?:tsx?|jsx?|mjs|mts)$/

async function walk(dir: string, prefix = ''): Promise<string[]> {
  const out: string[] = []
  for (const entry of await readdir(join(dir, prefix), { withFileTypes: true })) {
    const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`
    if (entry.isDirectory()) out.push(...(await walk(dir, rel)))
    else if (entry.isFile()) out.push(rel)
  }
  return out.sort()
}

/**
 * Removes the top-level `name: '…'` property of the first `defineTheme({` call in `text`
 * (on its own line, at the indentation of the object's first property); `null` when there is no such call or property.
 */
export function removeThemeName(text: string): string | null {
  const call = /defineTheme\(\s*\{[ \t]*\r?\n(?=([ \t]*)\S)/.exec(text)
  if (call === null) return null
  const indent = call[1] as string
  const from = call.index + call[0].length
  const prop = new RegExp(`^${indent}name:[ \\t]*(['"\`])[^'"\`\\n]*\\1,?[ \\t]*\\r?\\n`, 'm')
  const m = prop.exec(text.slice(from))
  if (m === null) return null
  const start = from + m.index
  return text.slice(0, start) + text.slice(start + m[0].length)
}

/** `nilpress theme eject [--force]`. */
export async function themeEjectCommand({ args, io }: CommandContext): Promise<number> {
  const v = parseOptions(args, { force: { type: 'boolean' } })
  const project = await loadProject(io.cwd)
  const active = project.config.theme?.name ?? 'local'
  const pkg =
    active === 'local'
      ? undefined
      : (await findThemePackages(project.cwd, project.packageJson)).find((t) => t.name === active)
  if (pkg === undefined) {
    throw new ProjectError(
      active === 'local'
        ? 'The theme is local (theme/): there is no theme package to eject.'
        : `No theme package for "${active}" is installed (a dependency with nilpress.name "${active}").`,
    )
  }
  const themeDir = join(project.cwd, 'theme')
  if (existsSync(themeDir) && v.force !== true) {
    throw new ProjectError(
      'theme/ already exists: move it away, or pass --force to overwrite its files.',
    )
  }
  const srcDir = join(pkg.dir, 'src')
  if (!existsSync(srcDir)) {
    throw new ProjectError(`${pkg.dependency} ships no src/ to eject.`)
  }

  // Plan every change first, so a refusal leaves the site untouched.
  const configFile = join(project.cwd, 'nilpress.config.ts')
  const configText = await readFile(configFile, 'utf8')
  const escaped = pkg.dependency.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&')
  const importRe = new RegExp(`(import\\s+\\w+\\s+from\\s+)(['"])${escaped}\\2`)
  if (!importRe.test(configText)) {
    throw new ProjectError(
      `nilpress.config.ts has no \`import <name> from '${pkg.dependency}'\`: change the import to ./theme and copy ${pkg.dependency}/src to theme/ yourself.`,
    )
  }
  const rewritten: Record<string, string> = {}
  for (const file of await walk(srcDir)) {
    if (!SOURCE_FILE.test(file)) continue
    const text = await readFile(join(srcDir, file), 'utf8')
    if (!/defineTheme\(/.test(text)) continue
    const without = removeThemeName(text)
    if (without === null) {
      throw new ProjectError(
        `Could not find \`name: '…'\` as the first-level property of defineTheme({ … }) in ${pkg.dependency}/src/${file}: remove it by hand after copying.`,
      )
    }
    rewritten[file] = without
  }
  if (Object.keys(rewritten).length === 0) {
    throw new ProjectError(`No defineTheme({ … }) call found in ${pkg.dependency}/src.`)
  }

  await mkdir(themeDir, { recursive: true })
  await cp(srcDir, themeDir, { recursive: true })
  for (const [file, text] of Object.entries(rewritten)) {
    await writeFile(join(themeDir, file), text)
  }
  const assetsDir = join(pkg.dir, pkg.assets)
  if (existsSync(assetsDir)) await cp(assetsDir, join(themeDir, 'assets'), { recursive: true })
  await writeFile(configFile, configText.replace(importRe, "$1'./theme'"))

  io.stdout.write(
    [
      `Ejected ${pkg.dependency} into theme/ (sources and assets); the config now imports ./theme.`,
      `The theme is now called "local": its assets are served at /assets/local/.`,
      `Remove the dependency: npm uninstall ${pkg.dependency}`,
      '',
    ].join('\n'),
  )
  return 0
}

/** Usage for `nilpress theme eject --help`. */
export const THEME_EJECT_USAGE = [
  "Copies the active theme package's src/ to theme/ and its assets to theme/assets/, removes the",
  "name from the copied defineTheme({ … }) call (the theme becomes 'local') and changes the",
  "config's import of the package to ./theme. Prints the dependency to remove.",
  '',
  'Options:',
  '  --force  Overwrite files in an existing theme/',
].join('\n')
