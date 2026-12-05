// node scripts/release/publish.mjs --from <dir> [--dry-run]
// Verifies SHA256SUMS, then publishes each tarball with npm trusted publishing (OIDC).
// Provenance is not requested with a flag: npm generates it automatically for trusted publishes from a
// public repository, and passing --provenance from a private repository makes the publish fail.
// It never reads or writes npm credentials: authentication comes from the CI identity.
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { compareSemver, option, parseSemver, run } from './lib.mjs'

const argv = process.argv.slice(2)
const from = option(argv, '--from')
const dryRun = argv.includes('--dry-run')
if (!from) {
  console.error('usage: node scripts/release/publish.mjs --from <dir> [--dry-run]')
  process.exit(1)
}
const dir = resolve(from)

function fail(message) {
  console.error(message)
  process.exit(1)
}

// Static npm credentials are never forwarded. The GitHub OIDC variables (ACTIONS_ID_TOKEN_REQUEST_*) must
// reach npm: trusted publishing mints its identity from them.
const DENIED_ENV = /^(NPM_TOKEN|NODE_AUTH_TOKEN)$|^npm_config_.*_auth/i
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !DENIED_ENV.test(key)))

// 1. Verify the tarballs against SHA256SUMS before touching the registry.
const sumsPath = join(dir, 'SHA256SUMS')
if (!existsSync(sumsPath)) fail(`${sumsPath} not found`)
const entries = readFileSync(sumsPath, 'utf8')
  .split('\n')
  .filter((line) => line.trim() !== '')
  .map((line) => {
    const m = /^([0-9a-f]{64}) {2}(\S+)$/.exec(line)
    if (!m) fail(`malformed SHA256SUMS line: ${line}`)
    return { digest: m[1], file: m[2] }
  })
const listed = new Set(entries.map((e) => e.file))
const extra = readdirSync(dir).filter((f) => f.endsWith('.tgz') && !listed.has(f))
if (extra.length > 0) fail(`tarballs not listed in SHA256SUMS: ${extra.join(', ')}`)
for (const { digest, file } of entries) {
  const path = join(dir, file)
  if (!existsSync(path)) fail(`${file} is listed in SHA256SUMS but missing`)
  if (createHash('sha256').update(readFileSync(path)).digest('hex') !== digest)
    fail(`checksum mismatch: ${file}`)
}

// 2. npm >= 11.5.1 is required for trusted publishing.
const versionResult = await run('npm', ['--version'], { env }).catch(() => ({
  code: 1,
  stdout: '',
}))
const npmVersion = parseSemver(versionResult.stdout.trim())
if (
  versionResult.code !== 0 ||
  !npmVersion ||
  compareSemver(npmVersion, parseSemver('11.5.1')) < 0
) {
  fail(
    `npm >= 11.5.1 is required for trusted publishing (found ${versionResult.stdout.trim() || 'none'})`,
  )
}

// 3. Publish in order, skipping what the registry already has (a re-run resumes).
function runInherit(args) {
  return new Promise((resolveRun) => {
    const child = spawn('npm', args, { env, stdio: 'inherit' })
    child.on('error', () => resolveRun(1))
    child.on('close', (code) => resolveRun(code ?? 1))
  })
}

for (const { file } of entries) {
  const path = join(dir, file)
  const manifest = JSON.parse((await run('tar', ['-xOzf', path, 'package/package.json'])).stdout)
  const spec = `${manifest.name}@${manifest.version}`
  const view = await run('npm', ['view', spec, 'version'], { env })
  if (view.code === 0 && view.stdout.trim() !== '') {
    console.log(`skip ${spec} (already published)`)
    continue
  }
  if (
    view.code !== 0 &&
    !/E404|404 Not Found|is not in this registry/i.test(view.stderr + view.stdout)
  ) {
    fail(`npm view ${spec} failed (exit ${view.code}), not publishing:\n${view.stderr.trim()}`)
  }
  const parsed = parseSemver(manifest.version)
  if (!parsed) fail(`${spec}: unparseable version ${manifest.version}, not publishing`)
  // The dist-tag is always explicit. A version with a pre-release part (1.2.0-beta.1) goes under
  // `next`, so that `npm install <name>` and `npm create nilpress` keep resolving the final release
  // on `latest`; any other version goes under `latest`. Without --tag, npm 11 and later refuse to
  // publish a pre-release, and earlier npm would make it `latest`.
  const tag = parsed.pre.length ? 'next' : 'latest'
  const args = ['publish', path, '--access', 'public']
  if (dryRun) args.push('--dry-run')
  args.push('--tag', tag)
  console.log(`publish ${spec} (tag ${tag})${dryRun ? ' [dry run]' : ''}`)
  const code = await runInherit(args)
  if (code !== 0) fail(`npm publish failed for ${spec} (exit ${code}); re-run to resume`)
}
