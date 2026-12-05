import { existsSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { CommandContext, Io } from './cli.ts'
import { isObject, loadProject, type Project } from './config.ts'
import { databaseName, parseOptions, wranglerJson } from './migrate.ts'
import { caretSatisfied, findThemePackages } from './theme.ts'
import { spawnWrangler } from './wrangler.ts'

export type CheckStatus = 'ok' | 'fail' | 'warn'

export interface Check {
  status: CheckStatus
  message: string
  /** How to fix it (failures and warnings). */
  hint?: string
}

const ok = (message: string): Check => ({ status: 'ok', message })
const fail = (message: string, hint: string): Check => ({ status: 'fail', message, hint })
const warn = (message: string, hint?: string): Check =>
  hint === undefined ? { status: 'warn', message } : { status: 'warn', message, hint }

const MARK: Record<CheckStatus, string> = { ok: '✓', fail: '✗', warn: '!' }

export const WORKER_MAIN = '.nilpress/worker.ts'
export const ASSETS_DIR = '.nilpress/public'
export const CRON = '* * * * *'
export const MIN_COMPATIBILITY_DATE = '2026-11-01'
const GITIGNORED = ['.nilpress/', '.dev.vars', '.wrangler/', 'backups/']
const TODO = 'TODO'

/** `nilpress doctor`: prints one line per check; exit 1 on any ✗. */
export async function doctorCommand(ctx: CommandContext): Promise<number> {
  const v = parseOptions(ctx.args, { local: { type: 'boolean' } })
  const project = await loadProject(ctx.io.cwd)
  const checks = await runDoctor(project)
  // Only the local database: doctor never reaches the network.
  if (v.local === true) checks.push(await checkRolePermissions(project, ctx.io))
  ctx.io.stdout.write(formatChecks(checks))
  return checks.some((c) => c.status === 'fail') ? 1 : 0
}

export function formatChecks(checks: Check[]): string {
  const lines: string[] = []
  for (const c of checks) {
    lines.push(`${MARK[c.status]} ${c.message}`)
    if (c.hint !== undefined && c.status !== 'ok') lines.push(`  ${c.hint}`)
  }
  const fails = checks.filter((c) => c.status === 'fail').length
  const warns = checks.filter((c) => c.status === 'warn').length
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`
  lines.push('')
  lines.push(
    fails + warns === 0
      ? 'All checks passed.'
      : `${plural(fails, 'problem')}, ${plural(warns, 'warning')}.`,
  )
  return `${lines.join('\n')}\n`
}

/** Every check of the site, in display order. */
export async function runDoctor(project: Project): Promise<Check[]> {
  return [
    ...checkWorker(project),
    ...checkDatabases(project),
    ...checkBuckets(project),
    ...checkCron(project),
    await checkGitignore(project),
    await checkAdminVersion(project),
    await checkHeaders(project),
    ...checkCosts(project),
    await checkTurnstileKeys(project),
    ...(await checkThemePackage(project)),
  ]
}

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined)
const stripDot = (p: string | undefined) => p?.replace(/^\.\//, '').replace(/\/$/, '')

function checkWorker({ wrangler: w }: Project): Check[] {
  const checks: Check[] = []
  const main = str(w.main)
  checks.push(
    stripDot(main) === WORKER_MAIN
      ? ok(`main is ${WORKER_MAIN}`)
      : fail(
          `main is ${JSON.stringify(w.main ?? null)}, not "${WORKER_MAIN}"`,
          `set "main": "${WORKER_MAIN}" in wrangler.jsonc (nilpress build writes the Worker there)`,
        ),
  )
  const assets = isObject(w.assets) ? w.assets : {}
  checks.push(
    stripDot(str(assets.directory)) === ASSETS_DIR
      ? ok(`assets.directory is ${ASSETS_DIR}`)
      : fail(
          `assets.directory is ${JSON.stringify(assets.directory ?? null)}, not "${ASSETS_DIR}"`,
          `set "assets": { "directory": "${ASSETS_DIR}", "binding": "ASSETS" } in wrangler.jsonc`,
        ),
  )
  checks.push(
    assets.binding === 'ASSETS'
      ? ok('assets.binding is ASSETS')
      : fail(
          `assets.binding is ${JSON.stringify(assets.binding ?? null)}, not "ASSETS"`,
          'set "assets": { …, "binding": "ASSETS" } in wrangler.jsonc: the Worker serves the admin shell through it',
        ),
  )
  checks.push(
    w.minify === true
      ? ok('minify is on')
      : fail(
          'minify is not true',
          'set "minify": true in wrangler.jsonc (smaller Worker, faster cold starts)',
        ),
  )
  const date = str(w.compatibility_date)
  checks.push(
    date !== undefined && /^\d{4}-\d{2}-\d{2}$/.test(date) && date >= MIN_COMPATIBILITY_DATE
      ? ok(`compatibility_date ${date}`)
      : fail(
          `compatibility_date is ${JSON.stringify(w.compatibility_date ?? null)}, older than ${MIN_COMPATIBILITY_DATE}`,
          `set "compatibility_date": "${MIN_COMPATIBILITY_DATE}" (or later) in wrangler.jsonc`,
        ),
  )
  return checks
}

interface Binding {
  binding: string
  [key: string]: unknown
}

function bindings(list: unknown): Binding[] {
  if (!Array.isArray(list)) return []
  return list.filter((b): b is Binding => isObject(b) && typeof b.binding === 'string')
}

const isUnset = (v: unknown) => typeof v !== 'string' || v.trim() === ''
/** A D1 id still holding a scaffold placeholder (`TODO`, `TODO-db-id`, `TODO-aux-id`). */
const isPlaceholderId = (v: unknown) => isUnset(v) || (v as string).trim().startsWith(TODO)

function checkDatabases({ wrangler: w, config }: Project): Check[] {
  const checks: Check[] = []
  const dbs = bindings(w.d1_databases)
  const expectedDir: Record<string, string> = { DB: 'migrations', DB_AUX: 'migrations-aux' }
  if (!dbs.some((d) => d.binding === 'DB')) {
    checks.push(
      fail(
        'no D1 binding DB',
        'add { "binding": "DB", "database_name": "<name>", "database_id": "<id>", "migrations_dir": "migrations" } to d1_databases (create the database with npx wrangler d1 create <name>)',
      ),
    )
  }
  if (config.auxDatabase === true && !dbs.some((d) => d.binding === 'DB_AUX')) {
    checks.push(
      fail(
        'no D1 binding DB_AUX, and nilpress.config.ts sets auxDatabase: true (every request would fail)',
        'add { "binding": "DB_AUX", "database_name": "<name>-aux", "database_id": "<id>", "migrations_dir": "migrations-aux" } to d1_databases (create the database with npx wrangler d1 create <name>-aux)',
      ),
    )
  }
  for (const db of dbs) {
    const problems: Check[] = []
    const name = str(db.database_name)
    const dir = expectedDir[db.binding]
    if (dir !== undefined && stripDot(str(db.migrations_dir)) !== dir) {
      problems.push(
        fail(
          `D1 binding ${db.binding} has migrations_dir ${JSON.stringify(db.migrations_dir ?? null)}, not "${dir}"`,
          `set "migrations_dir": "${dir}" on the ${db.binding} database: nilpress migrate writes there`,
        ),
      )
    }
    if (isUnset(name)) {
      problems.push(
        fail(
          `D1 binding ${db.binding} has database_name ${JSON.stringify(db.database_name ?? null)}`,
          'choose a database name, create it with npx wrangler d1 create <name> and set database_name and database_id',
        ),
      )
    } else if (isPlaceholderId(db.database_id)) {
      problems.push(
        fail(
          `D1 binding ${db.binding} has database_id ${JSON.stringify(db.database_id ?? null)}`,
          `create the database with npx wrangler d1 create ${name} and set database_id to the id it prints`,
        ),
      )
    }
    checks.push(...(problems.length > 0 ? problems : [ok(`D1 binding ${db.binding} (${name})`)]))
  }
  const main = dbs.find((d) => d.binding === 'DB')
  const aux = dbs.find((d) => d.binding === 'DB_AUX')
  if (main !== undefined && aux !== undefined) {
    const shared = (key: 'database_name' | 'database_id') =>
      !isUnset(main[key]) && str(main[key])?.trim() === str(aux[key])?.trim()
    const same = [
      ...(shared('database_name') ? [`database_name ${str(main.database_name)}`] : []),
      ...(shared('database_id') ? [`database_id ${str(main.database_id)}`] : []),
    ]
    if (same.length > 0) {
      checks.push(
        fail(
          `DB and DB_AUX use the same D1 database (${same.join(', ')}): the aux migrations would never run`,
          'create a second database with npx wrangler d1 create <name>-aux for DB_AUX, or set auxDatabase: false in nilpress.config.ts and remove DB_AUX to use one database',
        ),
      )
    }
  }
  return checks
}

function attachmentForms(project: Project): string[] {
  return [...project.config.forms.values()]
    .filter((f) => Object.values(f.fields).some((d) => d.kind === 'attachments'))
    .map((f) => f.name)
}

function checkBuckets(project: Project): Check[] {
  const checks: Check[] = []
  const buckets = bindings(project.wrangler.r2_buckets)
  const byBinding = new Map(buckets.map((b) => [b.binding, b]))
  const forms = attachmentForms(project)
  const required: [string, string][] = [['MEDIA', 'media files']]
  if (forms.length > 0) required.push(['FORM_FILES', `the attachments of ${forms.join(', ')}`])
  for (const [binding, purpose] of required) {
    const bucket = byBinding.get(binding)
    if (bucket === undefined) {
      const why =
        binding === 'FORM_FILES' ? ` (forms ${forms.join(', ')} have attachments fields)` : ''
      checks.push(
        fail(
          `no R2 binding ${binding}${why}`,
          `add { "binding": "${binding}", "bucket_name": "<name>" } to r2_buckets (create the bucket with npx wrangler r2 bucket create <name>)`,
        ),
      )
      continue
    }
    if (isUnset(bucket.bucket_name)) {
      checks.push(
        fail(
          `R2 binding ${binding} has bucket_name ${JSON.stringify(bucket.bucket_name ?? null)}`,
          'choose a bucket name, create it with npx wrangler r2 bucket create <name> and set bucket_name',
        ),
      )
      continue
    }
    checks.push(ok(`R2 binding ${binding} (${bucket.bucket_name}) for ${purpose}`))
  }
  const media = byBinding.get('MEDIA')?.bucket_name
  const files = byBinding.get('FORM_FILES')?.bucket_name
  if (!isUnset(media) && media === files) {
    checks.push(
      fail(
        `MEDIA and FORM_FILES use the same bucket (${media})`,
        'give FORM_FILES its own bucket: form attachments are private and must never share the public media bucket',
      ),
    )
  }
  return checks
}

function checkCron({ wrangler: w }: Project): Check[] {
  const crons = isObject(w.triggers) && Array.isArray(w.triggers.crons) ? w.triggers.crons : []
  if (!crons.includes(CRON)) {
    return [
      fail(
        `triggers.crons does not include "${CRON}"`,
        `set "triggers": { "crons": ["${CRON}"] } in wrangler.jsonc: every minute the Worker runs one small job (purge flush, hook delivery, cleanup)`,
      ),
    ]
  }
  const others = crons.filter((c) => c !== CRON)
  return [
    ok(`cron trigger ${CRON}`),
    ...(others.length === 0
      ? []
      : [
          warn(
            `triggers.crons has other expressions: ${others.map((c) => JSON.stringify(c)).join(', ')}`,
            `Nilpress runs from "${CRON}" alone; an account has 5 cron triggers in total, so each extra one leaves room for one less Nilpress site`,
          ),
        ]),
  ]
}

/** Whether `.gitignore` lines ignore `entry` (a file or `dir/`) at the site root. */
export function gitignoreCovers(lines: string[], entry: string): boolean {
  const name = entry.replace(/\/$/, '')
  let covered = false
  for (const raw of lines) {
    const line = raw.trim()
    if (line === '' || line.startsWith('#')) continue
    const negated = line.startsWith('!')
    const pattern = (negated ? line.slice(1) : line)
      .replace(/^\//, '')
      .replace(/\/\*\*?$/, '')
      .replace(/\/$/, '')
    if (pattern.includes('/')) continue
    const re = new RegExp(
      `^${pattern
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*/g, '[^/]*')
        .replace(/\?/g, '[^/]')}$`,
    )
    if (re.test(name)) covered = !negated
  }
  return covered
}

async function checkGitignore({ cwd }: Project): Promise<Check> {
  const text = await readFile(join(cwd, '.gitignore'), 'utf8').catch(() => '')
  const lines = text.split(/\r?\n/)
  const missing = GITIGNORED.filter((e) => !gitignoreCovers(lines, e))
  return missing.length === 0
    ? ok(`.gitignore covers ${GITIGNORED.join(', ')}`)
    : fail(
        `.gitignore does not cover ${missing.join(', ')}`,
        `add ${missing.join(', ')} to .gitignore (build output, local secrets, local state and backups)`,
      )
}

/** The `version` of `name` installed for `root`, by Node's `node_modules` lookup. */
export async function installedVersion(root: string, name: string): Promise<string | null> {
  let dir = root
  for (;;) {
    const file = join(dir, 'node_modules', name, 'package.json')
    if (existsSync(file)) {
      const pkg = JSON.parse(await readFile(file, 'utf8')) as { version?: unknown }
      return typeof pkg.version === 'string' ? pkg.version : null
    }
    const parent = dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}

async function checkAdminVersion({ cwd }: Project): Promise<Check> {
  const core = await installedVersion(cwd, '@nilpress/core')
  const admin = await installedVersion(cwd, '@nilpress/admin')
  const spec = core === null ? '@nilpress/admin' : `@nilpress/admin@${core}`
  if (admin === null) {
    return fail('@nilpress/admin is not installed', `install @nilpress/admin: npm install ${spec}`)
  }
  return admin === core
    ? ok(`@nilpress/admin ${admin} matches @nilpress/core`)
    : fail(
        `@nilpress/admin ${admin} does not match @nilpress/core ${core ?? '(not installed)'}`,
        `install the same version of both: npm install ${spec}`,
      )
}

async function checkHeaders({ cwd, config, core }: Project): Promise<Check> {
  const publicDir = join(cwd, ASSETS_DIR)
  if (!existsSync(publicDir) || !statSync(publicDir).isDirectory()) {
    return warn(`${ASSETS_DIR}/ not built yet`, 'run nilpress build')
  }
  const file = `${ASSETS_DIR}/_headers`
  const text = await readFile(join(cwd, file), 'utf8').catch(() => null)
  if (text === null) {
    return fail(
      `${file} is missing: the admin pages would have no security headers`,
      'run nilpress build',
    )
  }
  return text.includes(core.adminHeadersFile(config))
    ? ok(`${file} has the admin headers`)
    : fail(
        `${file} does not have this config's admin headers (Content-Security-Policy or the /admin rules differ)`,
        'run nilpress build',
      )
}

/** The hostnames of `routes` / `route` entries, `*` wildcards kept. */
function routeHosts(w: Project['wrangler']): string[] {
  const entries = [
    ...(Array.isArray(w.routes) ? w.routes : []),
    ...(w.route === undefined ? [] : [w.route]),
  ]
  const hosts: string[] = []
  for (const e of entries) {
    const pattern = typeof e === 'string' ? e : isObject(e) ? str(e.pattern) : undefined
    if (pattern === undefined) continue
    const host = pattern
      .replace(/^https?:\/\//, '')
      .split('/')[0]
      ?.split(':')[0]
    if (host) hosts.push(host.toLowerCase())
  }
  return hosts
}

function hostMatches(pattern: string, host: string): boolean {
  if (pattern.startsWith('*.')) return host.endsWith(pattern.slice(1))
  if (pattern.startsWith('*')) return host.endsWith(pattern.slice(1))
  return pattern === host
}

function checkCosts(project: Project): Check[] {
  const { config, wrangler: w } = project
  const checks: Check[] = []
  const host = new URL(config.site.origin).hostname.toLowerCase()
  if (host.endsWith('.workers.dev')) {
    checks.push(
      warn(
        `site.url's host ${host} is on workers.dev: do not count on any edge caching there (every view may be rendered and read D1) and every visit counts against the daily request quota — attach a custom domain, and use workers.dev for previews`,
      ),
    )
  } else if (routeHosts(w).some((p) => hostMatches(p, host))) {
    checks.push(ok(`site host ${host} has a route or custom domain`))
  } else {
    checks.push(
      warn(
        `site.url's host ${host} is not a configured route or custom domain in wrangler.jsonc`,
        `add { "pattern": "${host}", "custom_domain": true } to routes`,
      ),
    )
  }
  checks.push(
    config.media.publicBaseUrl === null
      ? warn(
          'media.publicBaseUrl is not set: images are served through the Worker, so each image counts as a Worker request — attach a custom domain to the MEDIA bucket',
          'then set media.publicBaseUrl in nilpress.config.ts',
        )
      : ok(`media served from ${config.media.publicBaseUrl}`),
  )
  const cpu = isObject(w.limits) ? w.limits.cpu_ms : undefined
  checks.push(
    config.platform === 'free' && cpu !== undefined
      ? warn(
          `wrangler.jsonc sets limits.cpu_ms (a paid-plan setting) but the config's platform is 'free': set \`platform: 'paid'\` to use the paid limits`,
        )
      : ok(`platform: ${config.platform}`),
  )
  if (config.platform === 'free') {
    const vars = isObject(w.vars) ? w.vars : {}
    const zone = (str(vars.CF_ZONE_ID) ?? '').trim()
    checks.push(
      zone === ''
        ? warn(
            'CF_ZONE_ID is not set: on each isolate, the first cache purge looks the zone up by name first, 1 to 3 more fetch calls on that request',
            'set vars.CF_ZONE_ID in wrangler.jsonc to the zone id of the site (see docs/free-plan.md)',
          )
        : ok('CF_ZONE_ID is set'),
    )
  }
  return checks
}

export interface TurnstileState {
  siteKey: string
  secretKey: string
  /** Whether a `.dev.vars` file exists (the secret is visible only there). */
  devVars: boolean
  /** Forms with `turnstile: true`. */
  turnstileForms: string[]
  /** The hostname of the config's `site.url`. */
  siteHost: string
}

/** Hosts of a site that only ever runs locally, where sign-in needs no Turnstile. */
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

/**
 * The widget renders only with both keys. The secret is visible locally only in `.dev.vars`;
 * production sets it with `wrangler secret put`, which doctor cannot see. Without Turnstile,
 * password sign-in on a public site has only the address throttle and the per-account
 * backoff, so doctor warns.
 */
export function checkTurnstile(s: TurnstileState): Check {
  const secretHint =
    'production: npx wrangler secret put TURNSTILE_SECRET_KEY; local runs: TURNSTILE_SECRET_KEY in .dev.vars (see .dev.vars.example)'
  if (s.siteKey !== '' && s.secretKey !== '') return ok('Turnstile site key and secret key are set')
  if (s.siteKey !== '') {
    return s.devVars
      ? fail(
          'TURNSTILE_SITE_KEY is set but .dev.vars has no TURNSTILE_SECRET_KEY',
          `set both keys or neither: ${secretHint}`,
        )
      : warn('TURNSTILE_SITE_KEY is set: make sure TURNSTILE_SECRET_KEY is set too', secretHint)
  }
  if (s.secretKey !== '') {
    return fail(
      'TURNSTILE_SECRET_KEY is set but TURNSTILE_SITE_KEY is empty',
      'set vars.TURNSTILE_SITE_KEY in wrangler.jsonc, or remove the secret',
    )
  }
  if (s.turnstileForms.length > 0) {
    return warn(
      `forms ${s.turnstileForms.join(', ')} ask for Turnstile but TURNSTILE_SITE_KEY is empty, so they are not protected`,
      `create a Turnstile widget, set vars.TURNSTILE_SITE_KEY in wrangler.jsonc and the secret key (${secretHint})`,
    )
  }
  if (!LOCAL_HOSTS.has(s.siteHost)) {
    return warn(
      'Turnstile is not configured: password sign-in is limited only per address and by a slow per-account backoff',
      'set TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY, or add the rate limiting rule in docs/deployment.md#waf-rate-limits',
    )
  }
  return ok('Turnstile is not configured (no form asks for it)')
}

/** `KEY=value` lines of a dotenv file; read only, never written. */
function parseDotenv(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const raw of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(raw)
    if (!m) continue
    let value = m[2] ?? ''
    if (/^(["']).*\1$/.test(value)) value = value.slice(1, -1)
    // An empty value (as in .dev.vars.example) counts as unset.
    if (value.trim() !== '') out[m[1] as string] = value
  }
  return out
}

async function checkTurnstileKeys(project: Project): Promise<Check> {
  const devVarsText = await readFile(join(project.cwd, '.dev.vars'), 'utf8').catch(() => null)
  const devVars = devVarsText === null ? {} : parseDotenv(devVarsText)
  const vars = isObject(project.wrangler.vars) ? project.wrangler.vars : {}
  return checkTurnstile({
    siteKey: (devVars.TURNSTILE_SITE_KEY ?? str(vars.TURNSTILE_SITE_KEY) ?? '').trim(),
    secretKey: (devVars.TURNSTILE_SECRET_KEY ?? '').trim(),
    devVars: devVarsText !== null,
    turnstileForms: [...project.config.forms.values()]
      .filter((f) => f.turnstile)
      .map((f) => f.name),
    siteHost: new URL(project.config.site.origin).hostname.toLowerCase(),
  })
}

/** The active theme package (when the theme is not `local`) is installed and fits the core. */
async function checkThemePackage(project: Project): Promise<Check[]> {
  const name = project.config.theme?.name ?? 'local'
  if (name === 'local') return []
  let packages: Awaited<ReturnType<typeof findThemePackages>>
  try {
    packages = await findThemePackages(project.cwd, project.packageJson)
  } catch (err) {
    return [fail((err as Error).message, 'fix the theme packages in package.json')]
  }
  const pkg = packages.find((t) => t.name === name)
  if (pkg === undefined) {
    return [
      fail(
        `theme package for ${name} not found`,
        `install the package whose package.json has "nilpress": { "type": "theme", "name": "${name}" }, or move the theme into theme/`,
      ),
    ]
  }
  const checks: Check[] = [ok(`theme package ${pkg.dependency} provides theme ${name}`)]
  if (pkg.corePeer === null) {
    checks.push(
      warn(
        `${pkg.dependency} declares no peer dependency on @nilpress/core`,
        'ask the package author to add "peerDependencies": { "@nilpress/core": "^x.y.z" }',
      ),
    )
    return checks
  }
  const core = await installedVersion(project.cwd, '@nilpress/core')
  if (pkg.corePeer.startsWith('workspace:')) {
    // A package linked from this monorepo: its peer range is rewritten when it is published.
    checks.push(ok(`${pkg.dependency} is a workspace package (peer range ${pkg.corePeer})`))
    return checks
  }
  const satisfied = core === null ? null : caretSatisfied(pkg.corePeer, core)
  if (satisfied === null && core !== null) {
    checks.push(
      warn(
        `${pkg.dependency} peer range for @nilpress/core is ${pkg.corePeer}, not a ^x.y.z range: doctor cannot check it against ${core}`,
      ),
    )
  } else if (satisfied === false) {
    checks.push(
      fail(
        `${pkg.dependency} peer range for @nilpress/core is ${pkg.corePeer}, installed is ${core}`,
        `install a version of ${pkg.dependency} that supports @nilpress/core ${core}, or a core in ${pkg.corePeer}`,
      ),
    )
  } else if (satisfied === true) {
    checks.push(
      ok(`@nilpress/core ${core} satisfies the ${pkg.dependency} peer range ${pkg.corePeer}`),
    )
  }
  return checks
}

/** Permission namespaces that are not collections: system areas (forms are checked apart). */
const SYSTEM_NAMESPACES = new Set([
  'site',
  'theme',
  'media',
  'audit',
  'plugins',
  'settings',
  'users',
  'roles',
  'tokens',
])
const COLLECTION_ACTIONS = new Set(['read', 'create', 'update', 'delete', 'publish', '*'])

/**
 * Whether a granted permission is for a collection or form the config no longer has:
 * `forms.<name>.…` of an unknown form, or `<name>.<collection action>` whose `<name>` is no
 * collection, system area, plugin or namespace of a configured access permission.
 */
export function orphanPermission(
  permission: string,
  known: { collections: Set<string>; forms: Set<string>; namespaces: Set<string> },
): boolean {
  const parts = permission.split('.')
  const [ns, second] = parts
  if (ns === 'forms') {
    return (
      parts.length >= 3 && second !== undefined && !second.includes('*') && !known.forms.has(second)
    )
  }
  if (parts.length !== 2 || ns === undefined || ns.includes('*') || second === undefined)
    return false
  if (known.collections.has(ns) || known.namespaces.has(ns) || SYSTEM_NAMESPACES.has(ns))
    return false
  return COLLECTION_ACTIONS.has(second)
}

/** Roles of the local database that grant permissions of removed collections or forms. */
async function checkRolePermissions(project: Project, io: Io): Promise<Check> {
  const { config } = project
  let database: string
  try {
    database = databaseName(project, 'DB')
  } catch (err) {
    return warn('could not read the roles of the local database', (err as Error).message)
  }
  const r = await spawnWrangler(
    [
      'd1',
      'execute',
      database,
      '--local',
      '--json',
      '--command',
      'SELECT role_id, permission FROM np_role_permissions ORDER BY role_id, permission',
    ],
    { cwd: io.cwd, env: io.env },
  )
  const value = r.code === 0 ? wranglerJson(r.stdout, '[') : undefined
  const results = Array.isArray(value) && isObject(value[0]) ? value[0].results : undefined
  if (!Array.isArray(results)) {
    return warn(
      `could not read the roles of the local database ${database}`,
      'apply the migrations locally first: nilpress migrate apply --local',
    )
  }
  const namespaces = new Set<string>(config.plugins.map((p) => p.name))
  for (const c of config.collections.values()) {
    for (const p of Object.values(c.access)) namespaces.add(p.split('.')[0] ?? '')
  }
  for (const f of config.forms.values()) {
    for (const p of Object.values(f.access)) namespaces.add(p.split('.')[0] ?? '')
  }
  namespaces.delete('forms')
  const known = {
    collections: new Set(config.collections.keys()),
    forms: new Set(config.forms.keys()),
    namespaces,
  }
  const orphans = results
    .filter(isObject)
    .filter((row) => typeof row.permission === 'string' && orphanPermission(row.permission, known))
    .map((row) => `${String(row.role_id)}: ${String(row.permission)}`)
  return orphans.length === 0
    ? ok('local roles grant no permissions of removed collections or forms')
    : warn(
        `local roles grant permissions of collections or forms that no longer exist: ${orphans.join(', ')}`,
        'remove them from the roles in the admin; for a renamed collection or form, declare the rename in migrations/renames.json instead',
      )
}
