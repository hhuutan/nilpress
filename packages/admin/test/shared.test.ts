// @vitest-environment node
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const ENTRY = resolve(dirname(fileURLToPath(import.meta.url)), '../../core/src/shared.ts')

function resolveImport(from: string, spec: string): string | null {
  const base = resolve(dirname(from), spec)
  for (const c of [`${base}.ts`, join(base, 'index.ts'), base]) {
    if (existsSync(c) && c.endsWith('.ts')) return c
  }
  return null
}

describe('@nilpress/core/shared', () => {
  it('reaches neither hono nor the site code', () => {
    const seen = new Set<string>()
    const bare: string[] = []
    const queue = [ENTRY]
    while (queue.length > 0) {
      const file = queue.pop() as string
      if (seen.has(file)) continue
      seen.add(file)
      const source = readFileSync(file, 'utf8')
      for (const m of source.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)) {
        const spec = m[1] as string
        if (spec.startsWith('.')) {
          const next = resolveImport(file, spec)
          expect(next, `${file} imports ${spec}`).not.toBeNull()
          queue.push(next as string)
        } else bare.push(spec)
      }
    }
    expect(seen.size).toBeGreaterThan(5)
    expect(bare.filter((s) => s === 'hono' || s.startsWith('hono/'))).toEqual([])
    expect([...seen].filter((f) => /\/site\//.test(f.replace(/.*\/core\/src\//, '')))).toEqual([])
    expect(bare).toEqual([])
  })
})
