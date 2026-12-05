// node scripts/release/pack.mjs --out <dir> [--root <dir>]
// Packs every listed package in order and writes <dir>/SHA256SUMS.
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import { defaultRoot, option, packPackage, readList, workspacePackages } from './lib.mjs'

const argv = process.argv.slice(2)
const root = option(argv, '--root') ?? defaultRoot
const out = option(argv, '--out')
if (!out) {
  console.error('usage: node scripts/release/pack.mjs --out <dir>')
  process.exit(1)
}
const dest = resolve(out)
mkdirSync(dest, { recursive: true })

const byName = new Map(workspacePackages(root).map((p) => [p.manifest.name, p]))
const lines = []
for (const name of readList(root)) {
  const pkg = byName.get(name)
  if (!pkg) {
    console.error(`listed package not found in the workspace: ${name}`)
    process.exit(1)
  }
  const tarball = await packPackage(pkg.dir, dest)
  const digest = createHash('sha256').update(readFileSync(tarball)).digest('hex')
  lines.push(`${digest}  ${basename(tarball)}`)
  console.log(`packed ${basename(tarball)}`)
}
writeFileSync(resolve(dest, 'SHA256SUMS'), `${lines.join('\n')}\n`)
