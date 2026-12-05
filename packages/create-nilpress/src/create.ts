import { spawnSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { basename, join, relative, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

export interface Io {
  cwd: string
  env: NodeJS.ProcessEnv
  isTTY: boolean
  /** Where the answers are read from when `isTTY` (default stdin). */
  input?: NodeJS.ReadableStream
  stdout: { write(text: string): unknown }
  stderr: { write(text: string): unknown }
}

const TEMPLATE = fileURLToPath(new URL('../templates/starter', import.meta.url))
const STARTER_THEME = '@nilpress/theme-starter'

const USAGE = `Usage: create-nilpress [dir] [options]

Creates a Nilpress site from the starter.

Options:
  --name <site name>      the site's name (default "My Site")
  --url <https://...>     the site's URL, an https origin (default https://example.com)
  --locale <code>         the default locale, such as en or pt-BR (default en)
  --locales <a,b>         every locale of the site (default: the default locale)
  --theme <package>       the theme package (default ${STARTER_THEME})
  --eject-theme           copy the theme into the site (nilpress theme eject)
  --yes                   do not prompt, use the defaults for what is not given
  --no-install            do not install the dependencies
  --no-git                do not run git init and the first commit
  -h, --help              show this help
`

class CreateError extends Error {}

/**
 * The longest slug: `<slug>-form-files` must stay within R2's 63-character bucket-name limit
 * (and the Worker and database names well within theirs).
 */
const MAX_SLUG = 50

/** A lowercase, dash-separated name usable as a Worker, database and bucket name. */
export function slugify(text: string): string {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_SLUG)
    .replace(/-+$/, '')
  return slug === '' ? 'my-site' : slug
}

/** Core's locale rule (`resolve.ts`): `en`, `vi`, `pt-BR`. */
const LOCALE_RE = /^[a-z]{2}(-[A-Z]{2})?$/

/** Why core would refuse `site.url` (the rules of core's `site/config.ts`), or null. */
export function siteUrlProblem(url: string): string | null {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return `invalid URL "${url}": use an absolute https URL such as https://www.example.com`
  }
  if (u.protocol !== 'https:') return `invalid URL "${url}": the site URL must use https`
  // `new URL` drops a default port (:443), so the text is checked too.
  if (/^https:\/\/[^/?#]*:\d+(?:[/?#]|$)/i.test(url)) {
    return `invalid URL "${url}": the site URL must not contain a port`
  }
  if (u.pathname !== '/' || u.search !== '' || u.hash !== '') {
    return `invalid URL "${url}": the site URL must not contain a path, query or hash`
  }
  return null
}

/** Why core would refuse one of `locales`, or null. */
export function localesProblem(locales: string[]): string | null {
  const bad = locales.find((l) => !LOCALE_RE.test(l))
  return bad === undefined
    ? null
    : `invalid locale "${bad}": use a lowercase language code with an optional uppercase region, such as en, vi or pt-BR`
}

const splitList = (text: string) =>
  text
    .split(',')
    .map((l) => l.trim())
    .filter((l) => l !== '')

const tsString = (value: string): string =>
  `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, ' ')}'`

/** Replaces `pattern` once; the template is ours, so a missing pattern is a build bug. */
function replaceOnce(text: string, pattern: RegExp, replacement: string, what: string): string {
  if (!pattern.test(text))
    throw new Error(`create-nilpress: the template has no ${what} (build bug)`)
  return text.replace(pattern, () => replacement)
}

export interface Answers {
  dir: string
  name: string
  url: string
  locale: string
  locales: string[]
  theme: string
}

export function rewriteConfig(text: string, a: Answers): string {
  let out = replaceOnce(
    text,
    /site: \{ url: '[^']*', name: '[^']*' \}/,
    `site: { url: ${tsString(a.url)}, name: ${tsString(a.name)} }`,
    'site url and name',
  )
  const available = a.locales.map(tsString).join(', ')
  out = replaceOnce(
    out,
    /locales: \{ default: '[^']*', available: \[[^\]]*\] \}/,
    `locales: { default: ${tsString(a.locale)}, available: [${available}] }`,
    'locales',
  )
  if (a.theme !== STARTER_THEME) {
    out = replaceOnce(
      out,
      /import theme from '@nilpress\/theme-starter'/,
      `import theme from ${tsString(a.theme)}`,
      'theme import',
    )
  }
  return out
}

export function rewriteWrangler(text: string, a: Answers, slug: string): string {
  let out = replaceOnce(
    text,
    /^\/\/ .*'s site: /m,
    `// ${a.name.replace(/\n/g, ' ')}'s site: `,
    'header comment',
  )
  out = replaceOnce(out, /("name"\s*:\s*)"[^"]*"/, `"name": "${slug}"`, 'name')
  // Each D1 binding's database_name: the one after its "binding" (same object, no nesting).
  for (const [binding, name] of [
    ['DB', `${slug}-db`],
    ['DB_AUX', `${slug}-aux`],
  ] as const) {
    const field = new RegExp(
      `("binding"\\s*:\\s*"${binding}"[^{}]*?"database_name"\\s*:\\s*)"[^"]*"`,
    )
    if (!field.test(out)) {
      throw new Error(`create-nilpress: the template has no ${binding} database_name (build bug)`)
    }
    out = out.replace(field, (_all, head: string) => `${head}"${name}"`)
  }
  // Each D1 binding's preview_database_id: wrangler names the local database after it, so
  // replacing the TODO database_id later keeps the local data.
  for (const [binding, id] of [
    ['DB', `${slug}-db-local`],
    ['DB_AUX', `${slug}-aux-local`],
  ] as const) {
    const field = new RegExp(
      `("binding"\\s*:\\s*"${binding}"[^{}]*?"preview_database_id"\\s*:\\s*)"[^"]*"`,
    )
    if (!field.test(out)) {
      throw new Error(
        `create-nilpress: the template has no ${binding} preview_database_id (build bug)`,
      )
    }
    out = out.replace(field, (_all, head: string) => `${head}"${id}"`)
  }
  // Each R2 binding's bucket_name: the names the next steps create.
  for (const [binding, name] of [
    ['MEDIA', `${slug}-media`],
    ['FORM_FILES', `${slug}-form-files`],
  ] as const) {
    const field = new RegExp(`("binding"\\s*:\\s*"${binding}"[^{}]*?"bucket_name"\\s*:\\s*)"[^"]*"`)
    if (!field.test(out)) {
      throw new Error(`create-nilpress: the template has no ${binding} bucket_name (build bug)`)
    }
    out = out.replace(field, (_all, head: string) => `${head}"${name}"`)
  }
  return out
}

function rewritePackage(text: string, a: Answers, slug: string): string {
  const pkg = JSON.parse(text)
  pkg.name = slug
  if (a.theme !== STARTER_THEME) {
    delete pkg.dependencies[STARTER_THEME]
    pkg.dependencies[a.theme] = 'latest'
  }
  return `${JSON.stringify(pkg, null, 2)}\n`
}

function readmeFor(name: string, runner: string): string {
  return `# ${name}

A Nilpress site on Cloudflare Workers, D1 and R2.

\`\`\`sh
${runner} nilpress migrate apply --local                     # create the local databases
${runner} nilpress user create --email you@example.com --role owner --local
${runner} nilpress dev                                       # http://localhost:8787, admin at /admin
${runner} nilpress doctor                                    # checks nilpress.config.ts and wrangler.jsonc
${runner} nilpress deploy                                    # build, migrate and deploy
\`\`\`

Local secrets go in \`.dev.vars\` (copy \`.dev.vars.example\`; it is gitignored). Edit
\`nilpress.config.ts\` to change the content model, then run \`nilpress migrate generate\`.
`
}

/** pnpm skips install scripts unless told: esbuild and workerd need theirs. */
const PNPM_WORKSPACE = `# pnpm runs these packages' install scripts (esbuild and workerd need them).
allowBuilds:
  esbuild: true
  workerd: true
onlyBuiltDependencies:
  - esbuild
  - workerd
`

function detectPackageManager(env: NodeJS.ProcessEnv): 'pnpm' | 'npm' {
  return (env.npm_config_user_agent ?? '').startsWith('pnpm') ? 'pnpm' : 'npm'
}

function assertEmptyTarget(target: string): void {
  if (!existsSync(target)) return
  const entries = readdirSync(target).filter((entry) => entry !== '.git')
  if (entries.length > 0) throw new CreateError(`${target} is not empty`)
}

function exec(io: Io, command: string, args: string[], cwd: string): boolean {
  const r = spawnSync(command, args, {
    cwd,
    stdio: 'inherit',
    env: io.env,
    shell: process.platform === 'win32',
  })
  return r.error === undefined && r.status === 0
}

/** Reads the answers line by line; the questions go to `write`. */
interface Asker {
  ask(question: string, fallback: string): Promise<string>
  close(): void
}

function makeAsker(input: NodeJS.ReadableStream, write: (text: string) => unknown): Asker {
  const rl = createInterface({ input, terminal: false })
  const lines = rl[Symbol.asyncIterator]()
  return {
    async ask(question, fallback) {
      write(`${question} (${fallback}): `)
      const next = await lines.next()
      const answer = next.done ? '' : next.value.trim()
      return answer === '' ? fallback : answer
    },
    close: () => rl.close(),
  }
}

const defaultAsker: Asker = { ask: async (_question, fallback) => fallback, close: () => {} }

const DEPLOYMENT_DOC = 'https://github.com/hhuutan/nilpress/blob/main/docs/deployment.md'

function nextSteps(o: {
  slug: string
  dir: string
  runner: string
  pm: string
  cwd: string
  installed: boolean
}): string {
  const { slug, runner } = o
  const where = relative(o.cwd, o.dir) || '.'
  const quoted = /\s/.test(where) ? `"${where}"` : where
  const steps = [
    ...(o.installed ? [] : [`${o.pm} install`]),
    `${runner} nilpress migrate apply --local`,
    `${runner} nilpress user create --email you@example.com --role owner --local`,
    `${runner} nilpress dev`,
  ]
  return `
Created ${slug} in ${where}

Next steps${where === '.' ? '' : `\n  cd ${quoted}`}

${steps.map((step, i) => `  ${i + 1}. ${step}`).join('\n')}

When you are ready to deploy (full guide: ${DEPLOYMENT_DOC}):

  1. Create the databases and the buckets (run \`npx wrangler login\` first):
       npx wrangler d1 create ${slug}-db --location apac
       npx wrangler d1 create ${slug}-aux --location apac
       npx wrangler r2 bucket create ${slug}-media
       npx wrangler r2 bucket create ${slug}-form-files
     ${slug}-aux holds form submissions, login attempts, passkey challenges and the purge queue
     (auxDatabase: true), so they never slow down the content database.
     --location apac is a hint for where a database lives; use wnam, enam, weur, eeur or oc
     instead to pick another region (it cannot be changed after creation).
     The form-files bucket holds private form attachments: it is private and must never get a
     custom domain.
  2. Fill in the two D1 ids: put the database_id values the commands above print into
     wrangler.jsonc (replace TODO-db-id and TODO-aux-id). The buckets are already named there:
     create them with exactly those names. \`${runner} nilpress doctor\` checks the ids.
     Your local data stays: wrangler keeps it under the preview_database_id values.
  3. Connect custom domains to the site and to the media bucket (never to the form-files bucket).
  4. Create a Cache Purge API token (Zone -> Cache Purge and Zone -> Zone Read; only Cache Purge
     if you set CF_ZONE_ID in vars) and store it with
     \`npx wrangler secret put NILPRESS_PURGE_TOKEN\`.
  5. Set TURNSTILE_SITE_KEY in vars in wrangler.jsonc.
  6. Run \`npx wrangler secret put <NAME>\` for each secret: TURNSTILE_SECRET_KEY,
     NILPRESS_PURGE_TOKEN and, if you use the plugins, TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID and
     INDEXNOW_KEY.
  7. ${runner} nilpress deploy
`
}

export async function main(argv: string[], io: Io): Promise<number> {
  try {
    return await run(argv, io)
  } catch (error) {
    if (error instanceof CreateError) {
      io.stderr.write(`create-nilpress: ${error.message}\n`)
      return 1
    }
    throw error
  }
}

async function run(argv: string[], io: Io): Promise<number> {
  let parsed: ReturnType<typeof parseCli>
  try {
    parsed = parseCli(argv)
  } catch (error) {
    throw new CreateError(`${(error as Error).message}\n\n${USAGE}`)
  }
  const { values, positionals } = parsed
  if (values.help) {
    io.stdout.write(USAGE)
    return 0
  }
  if (positionals.length > 1) throw new CreateError('expected at most one directory')

  const interactive = io.isTTY && !values.yes
  const asker = interactive
    ? makeAsker(io.input ?? process.stdin, (text) => io.stdout.write(text))
    : defaultAsker
  const ask = (question: string, fallback: string) => asker.ask(question, fallback)
  /**
   * A value from its flag (refused with a CreateError when `problem` finds one) or from the
   * prompt (asked again until `problem` finds none).
   */
  const valid = async (
    given: string | undefined,
    question: string,
    fallback: string,
    problem: (value: string) => string | null,
  ): Promise<string> => {
    if (given !== undefined) {
      const why = problem(given)
      if (why !== null) throw new CreateError(why)
      return given
    }
    for (;;) {
      const value = await ask(question, fallback)
      const why = problem(value)
      if (why === null) return value
      // Without a terminal the defaults are used, and they are valid: this only runs at a prompt.
      if (!interactive) throw new CreateError(why)
      io.stderr.write(`${why}\n`)
    }
  }
  let answers: Answers
  try {
    const dir = positionals[0] ?? (await ask('Project directory', 'my-site'))
    const name = values.name ?? (await ask('Site name', 'My Site'))
    const url = await valid(values.url, 'Site URL', 'https://example.com', siteUrlProblem)
    const locale = await valid(values.locale, 'Default locale', 'en', (l) => localesProblem([l]))
    const extra = splitList(
      await valid(values.locales, 'All locales, comma-separated', locale, (l) =>
        localesProblem(splitList(l)),
      ),
    )
    const theme = values.theme ?? (await ask('Theme package', STARTER_THEME))
    if (!/^(@[\w.-]+\/)?[\w.-]+$/.test(theme)) throw new CreateError(`invalid theme "${theme}"`)
    const locales = [locale, ...extra.filter((l) => l !== locale)]
    answers = { dir, name, url, locale, locales, theme }
  } finally {
    asker.close()
  }

  const target = resolve(io.cwd, answers.dir)
  assertEmptyTarget(target)
  if (!existsSync(TEMPLATE)) throw new CreateError('the template is missing from this package')

  const slug = slugify(basename(target))
  const pm = detectPackageManager(io.env)
  const runner = pm === 'pnpm' ? 'pnpm exec' : 'npx'

  mkdirSync(target, { recursive: true })
  cpSync(TEMPLATE, target, { recursive: true })
  renameSync(join(target, 'gitignore'), join(target, '.gitignore'))
  const edit = (file: string, fn: (text: string) => string) =>
    writeFileSync(join(target, file), fn(readFileSync(join(target, file), 'utf8')))
  edit('nilpress.config.ts', (t) => rewriteConfig(t, answers))
  edit('wrangler.jsonc', (t) => rewriteWrangler(t, answers, slug))
  edit('package.json', (t) => rewritePackage(t, answers, slug))
  writeFileSync(join(target, 'README.md'), readmeFor(answers.name, runner))
  if (pm === 'pnpm') writeFileSync(join(target, 'pnpm-workspace.yaml'), PNPM_WORKSPACE)

  let installed = false
  if (values.install) {
    io.stdout.write(`\nInstalling dependencies with ${pm}...\n`)
    installed = exec(io, pm, ['install'], target)
    if (!installed) io.stderr.write(`create-nilpress: ${pm} install failed; run it yourself\n`)
  }
  if (values['eject-theme']) {
    if (installed) {
      const args =
        pm === 'pnpm'
          ? ['exec', 'nilpress', 'theme', 'eject']
          : ['exec', '--', 'nilpress', 'theme', 'eject']
      if (!exec(io, pm, args, target)) {
        io.stderr.write('create-nilpress: nilpress theme eject failed; run it yourself\n')
      }
    } else {
      io.stdout.write('Skipped theme eject: run `nilpress theme eject` after installing.\n')
    }
  }
  if (values.git) {
    const ok =
      (existsSync(join(target, '.git')) || exec(io, 'git', ['init', '-q'], target)) &&
      exec(io, 'git', ['add', '-A'], target) &&
      exec(io, 'git', ['commit', '-q', '-m', 'Initial commit from create-nilpress'], target)
    if (!ok) io.stderr.write('create-nilpress: could not make the first git commit; skipped\n')
  }

  io.stdout.write(nextSteps({ slug, dir: target, runner, pm, cwd: io.cwd, installed }))
  return 0
}

function parseCli(argv: string[]) {
  const parsed = parseArgs({
    args: argv,
    allowPositionals: true,
    allowNegative: true,
    options: {
      name: { type: 'string' },
      url: { type: 'string' },
      locale: { type: 'string' },
      locales: { type: 'string' },
      theme: { type: 'string' },
      'eject-theme': { type: 'boolean', default: false },
      yes: { type: 'boolean', short: 'y', default: false },
      install: { type: 'boolean', default: true },
      git: { type: 'boolean', default: true },
      help: { type: 'boolean', short: 'h', default: false },
    },
  })
  return parsed
}
