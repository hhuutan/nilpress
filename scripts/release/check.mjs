// node scripts/release/check.mjs [--tag v<semver>] [--root <dir>]
// Packs every listed package and prints one line per problem; exits 1 when there is any.
// A tag with a pre-release part (v1.2.0-beta.1) needs a recorded Free-plan gate run but not the
// passing gates A and B: what keeps them from passing is printed as "gate not passed: …" lines.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  defaultRoot,
  option,
  packPackage,
  parseSemver,
  readJson,
  readList,
  run,
  workspacePackages,
} from './lib.mjs'
import { runtimeSourceChanges, sourceHash } from './source-hash.mjs'

const argv = process.argv.slice(2)
const root = option(argv, '--root') ?? defaultRoot
const tag = option(argv, '--tag')
/** A tag of a version with a pre-release part: its gates are information, not a refusal. */
const prerelease = tag?.startsWith('v') === true && (parseSemver(tag.slice(1))?.pre.length ?? 0) > 0

/**
 * The statistic a release's Free-plan gate is judged on (`GATE_STATISTIC` of
 * scripts/budgets/calibrate.mjs): each request class's p90 and the pooled p99 of the requests.
 */
const GATE_STATISTIC = 'p90-class+p99-pooled'

const GATE_TEXT = 'run the Free-plan gate (RELEASING.md, check 1)'
const HOUR_MS = 3_600_000
/** The hours gate B runs after gate A, at least. */
const MIN_GATE_GAP_HOURS = 12
/** The pooled samples over 7 ms that gates A and B may have together. */
const MAX_POOLED_OVER_7 = 10
/** The days a release may be tagged after gate B. */
const MAX_GATE_AGE_DAYS = 30
/** How far in the future a gate's timestamp may be, for the clocks' skew. */
const MAX_CLOCK_SKEW_MS = 5 * 60_000
/** An ISO 8601 timestamp with a time zone: `Z` or an offset. */
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/

/**
 * What keeps `calibration` (scripts/budgets/calibration.json) from supporting a tag of
 * `version` whose runtime sources hash to `hash` (source-hash.mjs), one line each. The rule
 * (RELEASING.md, check 1) needs `gates: [A, B]`, two passing gates of the same runtime sources:
 * - each complete, with no violation, judged on `GATE_STATISTIC`, of `version`;
 * - both of the tagged tree's runtime sources;
 * - each dated with a time zone and not in the future; B at least 12 hours after A, and less
 *   than 30 days old;
 * - at most 10 pooled samples over 7 ms in A and B together;
 * - no class at p90 7 ms in both (each p90 a number of ms).
 * A file that still holds the single `gate` key of earlier releases is refused.
 */
function gateProblems(calibration, version, hash) {
  const out = []
  const say = (text) => out.push(`${text}: ${GATE_TEXT}`)
  if (calibration !== null && typeof calibration === 'object' && 'gate' in calibration) {
    say(
      'scripts/budgets/calibration.json still has the single `gate` key: record gates A and B as `gates`',
    )
  }
  const gates = calibration?.gates
  if (!Array.isArray(gates)) {
    say('scripts/budgets/calibration.json records no gates')
    return out
  }
  if (gates.length !== 2) {
    say(
      `scripts/budgets/calibration.json records ${gates.length} ${gates.length === 1 ? 'gate' : 'gates'}, two are needed (A and B)`,
    )
    return out
  }
  const names = ['A', 'B']
  // A full timestamp with its time zone, as calibrate.mjs records it: a day alone cannot tell
  // 12 hours apart, and a local time would depend on the machine that checks it.
  const at = gates.map((g) =>
    typeof g?.date === 'string' && TIMESTAMP.test(g.date) ? Date.parse(g.date) : Number.NaN,
  )
  const counted = (n) => Number.isInteger(n) && n >= 0
  const p90s = (g) =>
    g?.classP90 !== null && typeof g?.classP90 === 'object' && !Array.isArray(g.classP90)
  gates.forEach((g, i) => {
    const name = `gate ${names[i]}`
    if (g === null || typeof g !== 'object' || Array.isArray(g)) {
      say(`${name} is no gate record`)
      return
    }
    if (g.complete !== true) {
      const why = Array.isArray(g.incomplete) ? ` (${g.incomplete.join('; ')})` : ''
      say(`${name} measured an incomplete run${why}`)
    }
    if (g.statistic !== GATE_STATISTIC) {
      say(
        `${name} was not judged on each class's p90 and the pooled p99 (statistic ${GATE_STATISTIC})`,
      )
    }
    if (g.violations !== 0) say(`${name} had ${g.violations ?? 'unrecorded'} violation(s)`)
    if (Number.isNaN(at[i])) say(`${name} has no valid timestamp (${g.date})`)
    else if (at[i] > Date.now() + MAX_CLOCK_SKEW_MS)
      say(`${name} is dated in the future (${g.date})`)
    if (g.nilpressVersion !== version) say(`${name} measured ${g.nilpressVersion}, not ${version}`)
    if (typeof g.sourceHash !== 'string' || !/^[0-9a-f]{64}$/.test(g.sourceHash)) {
      say(`${name} records no runtime-source hash`)
    }
    if (!counted(g.pooledOver7)) say(`${name} records no count of pooled samples over 7 ms`)
    if (!p90s(g)) say(`${name} records no per-class p90`)
    else {
      // A p90 is a number of ms: a string "7" would slip past the rule on p90 7 in both gates.
      const bad = Object.entries(g.classP90).filter(
        ([, p90]) => typeof p90 !== 'number' || !Number.isFinite(p90) || p90 < 0,
      )
      if (bad.length > 0) {
        say(
          `${name} records a per-class p90 that is no number of ms (${bad.map(([cls]) => cls).join(', ')})`,
        )
      }
    }
  })
  const [a, b] = gates
  if (a?.sourceHash !== b?.sourceHash) {
    say('gates A and B measured different runtime sources: run both on the same commit')
  } else if (typeof b?.sourceHash === 'string' && b.sourceHash !== hash) {
    say(
      'the runtime sources differ from the ones gates A and B measured (scripts/release/source-hash.mjs): gate the tagged tree',
    )
  }
  if (!Number.isNaN(at[0]) && !Number.isNaN(at[1])) {
    if (at[1] - at[0] < MIN_GATE_GAP_HOURS * HOUR_MS) {
      say(`gate B ran less than ${MIN_GATE_GAP_HOURS} hours after gate A`)
    }
    if (Date.now() - Math.max(at[0], at[1]) > MAX_GATE_AGE_DAYS * 86_400_000) {
      say(`the Free-plan gates are older than ${MAX_GATE_AGE_DAYS} days`)
    }
  }
  if (counted(a?.pooledOver7) && counted(b?.pooledOver7)) {
    const sum = a.pooledOver7 + b.pooledOver7
    if (sum > MAX_POOLED_OVER_7) {
      say(`${sum} pooled samples over 7 ms across gates A and B, at most ${MAX_POOLED_OVER_7}`)
    }
  }
  if (p90s(a) && p90s(b)) {
    for (const [cls, p90] of Object.entries(a.classP90)) {
      if (p90 === 7 && b.classP90[cls] === 7) say(`${cls} is at p90 7 ms in both gates`)
    }
  }
  return out
}

const problems = []
const problem = (name, text) => problems.push(`${name}: ${text}`)
/** What a pre-release tag's gates would be refused for, printed but not counted as a problem. */
const notPassed = []

const list = readList(root)
const workspace = workspacePackages(root)
const byName = new Map(workspace.map((p) => [p.manifest.name, p]))
const rootManifest = readJson(join(root, 'package.json'))

for (const name of list)
  if (!byName.has(name)) problem(name, 'listed package is missing from the workspace')
for (const { manifest } of workspace) {
  if (manifest.private !== true && !list.includes(manifest.name)) {
    problem(
      manifest.name,
      'non-private workspace package is missing from scripts/release/packages.json',
    )
  }
}

const present = list.filter((name) => byName.has(name))
const versions = new Map(present.map((name) => [name, byName.get(name).manifest.version]))

// Versions: lockstep, the tag, core's VERSION constant.
const distinct = [...new Set(versions.values())]
if (distinct.length > 1) {
  problem(
    'versions',
    `listed packages differ: ${present.map((n) => `${n}@${versions.get(n)}`).join(', ')}`,
  )
}
const reference = versions.get('@nilpress/core') ?? distinct[0]
if (tag !== undefined && (!tag.startsWith('v') || tag.slice(1) !== reference)) {
  problem('tag', `${tag} does not match the package version ${reference}`)
}
if (tag !== undefined) {
  const budgets = join(root, 'scripts', 'budgets')
  let calibration
  try {
    calibration = readJson(join(budgets, 'calibration.json'))
  } catch {
    problem('budgets', `scripts/budgets/calibration.json is missing or invalid: ${GATE_TEXT}`)
  }
  let hash = null
  try {
    hash = await sourceHash(root)
  } catch (error) {
    problem('budgets', `the runtime sources cannot be hashed (${error.message}): ${GATE_TEXT}`)
  }
  if (calibration !== undefined && hash !== null) {
    const gateLines = gateProblems(calibration, reference, hash)
    if (!prerelease) {
      for (const text of gateLines) problem('budgets', text)
    } else {
      // A pre-release publishes its gate result, whatever it is, so it needs one on record.
      const gates = calibration?.gates
      if (!Array.isArray(gates) || gates.length === 0) {
        problem(
          'budgets',
          `scripts/budgets/calibration.json records no gate run: a pre-release publishes its Free-plan gate result: ${GATE_TEXT}`,
        )
      }
      for (const text of gateLines) notPassed.push(`gate not passed: budgets: ${text}`)
    }
  }
  // The gates measured a build of a commit: the tagged tree must be a commit too, or its hash
  // could name sources that no commit holds.
  try {
    const changes = await runtimeSourceChanges(root)
    if (changes.length > 0) {
      problem(
        'sources',
        `uncommitted changes under packages, themes or plugins (${changes.map((l) => l.trim()).join('; ')}): commit them, then gate and tag that commit`,
      )
    }
  } catch (error) {
    problem(
      'sources',
      `cannot read the git status of the runtime sources (${String(error.message).trim().split('\n')[0]}): check a tag in a git work tree`,
    )
  }
}
if (byName.has('@nilpress/core')) {
  const source = join(byName.get('@nilpress/core').dir, 'src', 'index.ts')
  const m = /export const VERSION = '([^']*)'/.exec(readFileSync(source, 'utf8'))
  if (!m) problem('@nilpress/core', 'src/index.ts has no VERSION constant')
  else if (m[1] !== reference)
    problem('@nilpress/core', `VERSION ${m[1]} differs from package version ${reference}`)
  const worker = join(byName.get('@nilpress/core').dir, 'src', 'system', 'contract.ts')
  const w = /export const WORKER_VERSION = '([^']*)'/.exec(readFileSync(worker, 'utf8'))
  if (!w) problem('@nilpress/core', 'src/system/contract.ts has no WORKER_VERSION constant')
  else if (w[1] !== reference)
    problem('@nilpress/core', `WORKER_VERSION ${w[1]} differs from package version ${reference}`)
}

const forbiddenPath = (path) => {
  const parts = path.split('/')
  const base = parts[parts.length - 1]
  if (/^\.dev\.vars/.test(base) || /^\.env/.test(base)) return !/\.example$/.test(base)
  if (base.endsWith('.map') || base.endsWith('.tsbuildinfo') || base.endsWith('.sqlite'))
    return true
  return [
    'backups',
    'test',
    '.nilpress',
    '.wrangler',
    'node_modules',
    'test-results',
    'playwright-report',
    'playwright.config.ts',
  ].some((part) => parts.includes(part))
}

const targetsOf = (manifest) => {
  const targets = []
  const walk = (value) => {
    if (typeof value === 'string') targets.push(value)
    else if (value && typeof value === 'object') for (const v of Object.values(value)) walk(v)
  }
  walk(manifest.exports)
  walk(manifest.bin)
  return targets.filter((t) => t.startsWith('./') && !t.includes('*'))
}

function* walkFiles(dir) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) yield* walkFiles(path)
    else yield path
  }
}

const scratch = mkdtempSync(join(tmpdir(), 'nilpress-release-check-'))
try {
  for (const name of present) {
    const { dir, manifest } = byName.get(name)
    const needsBin = name === 'nilpress' || name === 'create-nilpress'

    if (manifest.private === true) problem(name, 'still private ("private": true)')
    if (!manifest.license) problem(name, 'missing license')
    if (typeof manifest.description !== 'string' || manifest.description.trim() === '')
      problem(name, 'missing description')
    if (!Array.isArray(manifest.keywords) || manifest.keywords.length === 0)
      problem(name, 'missing keywords')
    if (name === '@nilpress/core') {
      for (const dep of Object.keys(manifest.dependencies ?? {})) {
        if (dep !== 'hono') {
          problem(name, `runtime dependency "${dep}": hono is the only one allowed`)
        }
      }
    }
    if (!manifest.repository?.directory) problem(name, 'missing repository.directory')
    if (manifest.repository?.url !== rootManifest.repository?.url) {
      problem(
        name,
        `repository.url differs from the root package.json (${manifest.repository?.url})`,
      )
    }
    if (!Array.isArray(manifest.files) || manifest.files.length === 0)
      problem(name, 'missing files')
    if (!manifest.exports && !needsBin) problem(name, 'missing exports')
    if (needsBin && !manifest.bin) problem(name, 'missing bin')
    if (manifest.publishConfig?.access !== 'public')
      problem(name, 'missing publishConfig.access "public"')

    for (const field of ['dependencies', 'peerDependencies', 'devDependencies']) {
      for (const [dep, range] of Object.entries(manifest[field] ?? {})) {
        if (list.includes(dep) && range !== 'workspace:^') {
          problem(name, `${field}.${dep} is "${range}", expected "workspace:^"`)
        }
      }
    }

    // Pack for real and inspect the tarball.
    const out = join(scratch, name.replace(/\W/g, '_'))
    mkdirSync(out)
    let tarball
    try {
      tarball = await packPackage(dir, out)
    } catch (error) {
      problem(name, `pack failed: ${error.message.split('\n')[0]}`)
      continue
    }
    const listing = await run('tar', ['-tzf', tarball])
    const files = listing.stdout
      .split('\n')
      .filter((f) => f && !f.endsWith('/'))
      .map((f) => f.replace(/^package\//, ''))
    const fileSet = new Set(files)

    if (!files.some((f) => /^LICENSE(\.\w+)?$/i.test(f))) problem(name, 'tarball has no LICENSE')

    const unpacked = join(out, 'unpacked')
    mkdirSync(unpacked)
    await run('tar', ['-xzf', tarball, '-C', unpacked])
    const packed = readJson(join(unpacked, 'package', 'package.json'))
    for (const target of targetsOf(packed)) {
      const path = target.replace(/^\.\//, '')
      if (target.endsWith('.ts') && !target.endsWith('.d.ts'))
        problem(name, `packed manifest points at a TypeScript source: ${target}`)
      if (!fileSet.has(path))
        problem(name, `packed manifest target ${target} is not in the tarball`)
    }
    for (const file of walkFiles(join(unpacked, 'package'))) {
      if (!file.endsWith('package.json')) continue
      if (readFileSync(file, 'utf8').includes('workspace:')) {
        problem(
          name,
          `packed ${file.slice(join(unpacked, 'package').length + 1)} contains "workspace:"`,
        )
      }
    }
    if (name === '@nilpress/admin') {
      const notices = 'dist/admin/THIRD-PARTY-NOTICES.txt'
      let text = ''
      try {
        text = readFileSync(join(unpacked, 'package', notices), 'utf8')
      } catch {}
      for (const dep of ['preact', 'prosemirror-model']) {
        if (!text.includes(`\n${dep}@`)) problem(name, `tarball lacks ${notices} naming ${dep}`)
      }
    }
    for (const file of files) if (forbiddenPath(file)) problem(name, `tarball contains ${file}`)
  }
} finally {
  rmSync(scratch, { recursive: true, force: true })
}

for (const line of notPassed) console.log(line)
for (const line of problems) console.log(line)
if (problems.length > 0) process.exit(1)
console.log(`release check passed for ${present.length} packages`)
