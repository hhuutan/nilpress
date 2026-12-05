import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, test } from 'vitest'
// @ts-expect-error a plain .mjs module without declarations
import { noticesFor } from '../scripts/notices.mjs'

describe('noticesFor', () => {
  test('lists the modules sorted by name with their license texts', () => {
    const text: string = noticesFor([
      { name: 'zeta', version: '2.0.0', license: 'ISC', text: 'ISC text' },
      { name: 'alpha', version: '1.0.0', license: 'MIT', text: 'MIT text' },
    ])
    expect(text.indexOf('alpha@1.0.0 — MIT')).toBeGreaterThan(-1)
    expect(text.indexOf('zeta@2.0.0 — ISC')).toBeGreaterThan(text.indexOf('alpha@1.0.0 — MIT'))
    expect(text).toContain('MIT text')
    expect(text).toContain('ISC text')
    expect(text.split('\n')[0]).toMatch(/third-party/i)
  })
})

describe('the built admin', () => {
  const file = resolve(process.cwd(), 'dist/admin/THIRD-PARTY-NOTICES.txt')
  test.skipIf(!existsSync(file))('ships THIRD-PARTY-NOTICES.txt', () => {
    const text = readFileSync(file, 'utf8')
    expect(text).toContain('preact@10.29.8 — MIT')
    expect(text).toContain('prosemirror-model')
  })
  if (!existsSync(file))
    console.log('dist/admin is absent: run `pnpm --filter @nilpress/admin build`')
})
