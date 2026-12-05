import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test'
import { createApp } from '@nilpress/core'
import { beforeEach, describe, expect, it } from 'vitest'
import input from '../nilpress.config'
import { MANIFEST, now, ownerApi, resetSite, SITE, seedStarter } from './helpers/seed'

let cacheCount = 0

async function appFor(locales: { default: string; available: string[] }) {
  return createApp(
    { ...input, locales },
    { now, cache: await caches.open(`locales-${++cacheCount}`), assetManifest: MANIFEST },
  )
}

async function get(app: Awaited<ReturnType<typeof appFor>>, path: string) {
  const ctx = createExecutionContext()
  const res = await app.request(`${SITE}${path}`, {}, env, ctx)
  const text = await res.text()
  await waitOnExecutionContext(ctx)
  return { status: res.status, text }
}

beforeEach(async () => {
  await resetSite()
  await seedStarter(await ownerApi(await appFor({ default: 'en', available: ['en', 'vi'] })))
})

describe('locales the starter has no text for', () => {
  it('serves /fr/ with English fallbacks', async () => {
    const app = await appFor({ default: 'en', available: ['en', 'fr'] })
    for (const path of ['/fr', '/fr/projects', '/fr/services', '/fr/search']) {
      const { status, text } = await get(app, path)
      expect(status, path).toBe(200)
      expect(text, path).toContain('<html lang="fr"')
    }
  })

  it('starts with a default the theme does not know', async () => {
    const app = await appFor({ default: 'fr', available: ['fr', 'de'] })
    for (const path of ['/', '/de/services']) {
      const { status, text } = await get(app, path)
      expect(status, path).toBe(200)
      expect(text, path).toContain('Skip to content')
    }
  })
})
