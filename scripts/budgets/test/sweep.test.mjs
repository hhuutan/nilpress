import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  chooseValue,
  DESIGN_P50_MS,
  isRaise,
  judge,
  mergeLimits,
  SWEEP,
  SWEEP_MARGIN,
  sweep,
} from '../sweep.mjs'

const listPageSize = SWEEP.find((e) => e.key === 'listPageSize')

describe('limit sweep', () => {
  test('picks the largest passing candidate', async () => {
    // 6 to 18 pass, 24 and above fail.
    const tried = []
    const value = await chooseValue(listPageSize, async (_, n) => {
      tried.push(n)
      return { ok: n <= 18, predictedMs: n / 4 }
    })
    assert.deepEqual(value, { key: 'listPageSize', value: 18, predictedMs: 4.5 })
    assert.deepEqual(tried, [48, 30, 24, 18])
  })

  test('fails and names the key when no candidate passes', async () => {
    await assert.rejects(
      chooseValue(listPageSize, async () => ({ ok: false })),
      { message: 'no candidate for listPageSize' },
    )
  })

  test('a key with no passing candidate keeps its value, and the sweep goes on', async () => {
    // listPageSize fails at every candidate; searchResults passes up to 20.
    const chosen = await sweep(['listPageSize', 'searchResults'], async (entry, n) => ({
      ok: entry.key === 'searchResults' && n <= 20,
      predictedMs: 5,
    }))
    assert.deepEqual(chosen, [
      { key: 'listPageSize', value: null, predictedMs: null, noCandidate: true },
      { key: 'searchResults', value: 20, predictedMs: 5 },
    ])
    assert.deepEqual(mergeLimits({ listPageSize: 48, searchResults: 30 }, chosen), {
      listPageSize: 48,
      searchResults: 20,
    })
  })

  test('richTextBytes is swept over the rich text pages too', () => {
    const richText = SWEEP.find((e) => e.key === 'richTextBytes')
    assert.deepEqual(richText.cases, ['admin.save', 'admin.publish', 'page.item (worst)'])
  })

  test('every key has ascending candidates and a case', () => {
    for (const e of SWEEP) {
      assert.ok(e.cases.length > 0, e.key)
      assert.deepEqual(
        e.candidates,
        [...e.candidates].sort((a, b) => a - b),
        e.key,
      )
      assert.ok(Object.keys(e.overrides(e.candidates[0]).limits).includes(e.key), e.key)
    }
  })

  test('--write lowers a key but never raises one: a raise needs an account run', () => {
    const current = { sitemapChunk: 250, relationsPerPage: 20, searchResults: 30 }
    const chosen = [
      { key: 'sitemapChunk', value: 1_000, predictedMs: null },
      { key: 'relationsPerPage', value: 100, predictedMs: 2 },
      { key: 'searchResults', value: 20, predictedMs: 3 },
    ]
    assert.deepEqual(mergeLimits(current, chosen), {
      sitemapChunk: 250,
      relationsPerPage: 20,
      searchResults: 20,
    })
    assert.deepEqual(
      chosen.map((c) => isRaise(current, c)),
      [true, true, false],
    )
  })

  test('a raised batch leaves maintenanceBytes as it is', () => {
    const current = { maintenanceBatch: 10, maintenanceBytes: 40_000 }
    assert.deepEqual(mergeLimits(current, [{ key: 'maintenanceBatch', value: 30 }]), current)
  })

  test('the batch carries maintenanceBytes with it', () => {
    const next = mergeLimits(
      { maintenanceBatch: 50, maintenanceBytes: 200_000, csvChunkRows: 500 },
      [{ key: 'maintenanceBatch', value: 30 }],
    )
    assert.deepEqual(next, { maintenanceBatch: 30, maintenanceBytes: 120_000, csvChunkRows: 500 })
  })

  /** The calibration these tests assume: p50 = 1 + 0.5 × first + 1 × bindings. */
  const cal = {
    d1CallMs: 0.75,
    d1StatementMs: 0.011,
    r2CallMs: 0.4,
    fetchMs: 0.3,
    model: { a: 1, b: 0.5, c: 1, rmseMs: 0.5 },
  }

  test('chooses the largest candidate under 4 ms × margin', async () => {
    assert.equal(DESIGN_P50_MS * SWEEP_MARGIN, 3.6)
    const classes = [{ id: 'page.list', d1Max: 3, r2Max: 0, fetchMax: 0 }]
    // Each entry on a page adds 0.1 ms to the first run; two D1 calls of one statement each
    // (1.522 ms). p50 = 1 + 0.5 × (1 + n / 10) + 1.522: 3.322 at 6, 3.472 at 9, 3.622 at 12.
    const page = (n) => ({
      id: 'page.list',
      cls: 'page.list',
      kind: 'request',
      jsWarmP95: 0.3,
      jsFirstMs: 1 + n / 10,
      d1: [{ statements: 1 }, { statements: 1 }],
      r2: 0,
      fetch: 0,
    })
    const tried = []
    const value = await chooseValue(listPageSize, async (_, n) => {
      tried.push(n)
      return judge([page(n)], classes, cal, SWEEP_MARGIN)
    })
    assert.equal(value.value, 9)
    assert.equal(value.predictedMs.toFixed(3), '3.472')
    assert.deepEqual(tried, [48, 30, 24, 18, 12, 9])
    // At 100% of the design p50 (4 ms), 24 passes: 1 + 0.5 × 3.4 + 1.522 = 4.222 does not, 18 does.
    const loose = await chooseValue(listPageSize, async (_, n) => judge([page(n)], classes, cal))
    assert.equal(loose.value, 18)
  })

  test('a fetch over the class cap does not fail a candidate', () => {
    const classes = [{ id: 'admin.publish', d1Max: 3, r2Max: 0, fetchMax: 1 }]
    const base = {
      id: 'p',
      cls: 'admin.publish',
      kind: 'request',
      jsWarmP95: 0.5,
      jsFirstMs: 2,
      d1: [],
      r2: 0,
    }
    // p50 1 + 0.5 × 2 + 0.3 (one fetch, the cap) = 2.3 ms.
    const capped = judge([{ ...base, fetch: 2 }], classes, cal)
    assert.equal(capped.ok, true)
    assert.equal(capped.predictedMs.toFixed(2), '2.30')
    assert.equal(judge([{ ...base, jsWarmP95: 1.6, fetch: 2 }], classes, cal).ok, false)
    assert.equal(judge([], classes, cal).ok, false)
  })

  test('a candidate over a binding cap or the warm JS margin is not chosen', () => {
    const classes = [{ id: 'page.list', d1Max: 3, r2Max: 0, fetchMax: 1 }]
    const base = {
      id: 'p',
      cls: 'page.list',
      kind: 'request',
      jsFirstMs: 1,
      d1: [],
      r2: 0,
      fetch: 0,
    }
    // js 1.4 ms: within 1.5 ms, over 1.35 ms.
    const edge = { ...base, jsWarmP95: 1.4 }
    assert.equal(judge([edge], classes, cal).ok, true)
    const atMargin = judge([edge], classes, cal, SWEEP_MARGIN)
    assert.equal(atMargin.ok, false)
    assert.match(atMargin.lines[0], /over 90% of the budgets/)
    assert.equal(judge([{ ...base, jsWarmP95: 1.0 }], classes, cal, SWEEP_MARGIN).ok, true)
    const chatty = { ...base, jsWarmP95: 0.2, d1: Array(4).fill({ statements: 1 }) }
    assert.equal(judge([chatty], classes, cal, SWEEP_MARGIN).ok, false)
  })

  test('a cron case has no first run: the hard gates and the warm JS margin judge it', () => {
    const classes = [{ id: 'cron.tick', d1Max: 4, r2Max: 2, fetchMax: 40 }]
    const tick = {
      id: 'cron.tick:deliveries (full batch)',
      cls: 'cron.tick:deliveries',
      kind: 'cron',
      jsWarmP95: 0.08,
      d1: Array(3).fill({ statements: 2 }),
      r2: 0,
      fetch: 5,
    }
    const calm = judge([tick], classes, cal, SWEEP_MARGIN)
    assert.equal(calm.ok, true)
    assert.equal(calm.predictedMs, null)
    assert.match(calm.lines[0], /js 0\.08 ms, no first run/)
    assert.equal(judge([{ ...tick, jsWarmP95: 1.4 }], classes, cal, SWEEP_MARGIN).ok, false)
    assert.equal(judge([{ ...tick, d1: Array(5).fill({ statements: 1 }) }], classes, cal).ok, false)
  })
})
