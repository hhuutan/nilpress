import { env } from 'cloudflare:test'
import { expect, it } from 'vitest'
import pkg from '../package.json'
import { VERSION } from '../src/index'

it('runs inside workerd with a D1 binding', async () => {
  const row = await env.DB.prepare('select 1 as one').first<{ one: number }>()
  expect(row?.one).toBe(1)
  expect(VERSION).toBe(pkg.version)
})
