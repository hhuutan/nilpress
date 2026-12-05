import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  budgetProblems,
  DESIGN_P50_MS,
  gate,
  hostFactor,
  medianBatchP95,
  normalise,
  p95,
  predictP50,
  SWEEP_MARGIN,
  warmP95,
} from '../model.mjs'

/**
 * The calibration these tests assume, pinned here: calibration.json is refitted by every
 * calibration, and its model would change the expected values.
 */
const seed = {
  source: 'fixture',
  referenceMs: 0.262,
  referenceHost: 'the reference host',
  startupFactor: 5,
  d1CallMs: 0.75,
  d1StatementMs: 0.011,
  r2CallMs: 0.4,
  fetchMs: 0.3,
  model: { a: 1, b: 0.5, c: 2, rmseMs: 0.5 },
  gate: null,
}
const cls = { id: 'page.item', kind: 'request', d1Max: 3, r2Max: 1, fetchMax: 0 }
const sample = (over) => ({
  id: 'page.item',
  cls: 'page.item',
  jsWarmP95: 0.5,
  kind: 'request',
  d1: [],
  r2: 0,
  fetch: 0,
  ...over,
})

describe('the model', () => {
  test('predictP50 is a + b·jsFirst + c·bindings', () => {
    const s = sample({
      jsFirstMs: 2,
      d1: [{ statements: 1 }, { statements: 120 }],
      r2: 1,
      fetch: 1,
    })
    // bindings: (0.75 + 0.011) + (0.75 + 1.32) + 0.4 + 0.3 = 3.531 ms
    // 1 + 0.5 × 2 + 2 × 3.531 = 9.062
    assert.equal(predictP50(s, seed).toFixed(3), '9.062')
    assert.equal(predictP50(sample({ jsFirstMs: 0 }), seed), 1)
    // The warm JS time plays no part.
    assert.equal(
      predictP50(sample({ jsFirstMs: 2, jsWarmP95: 1.4 }), seed),
      predictP50(sample({ jsFirstMs: 2, jsWarmP95: 0.1 }), seed),
    )
    // A sample without a first run (a cron case) has no prediction.
    assert.throws(() => predictP50(sample({ kind: 'cron' }), seed), /no first run/)
    assert.throws(
      () => predictP50(sample({ jsFirstMs: 1 }), { ...seed, model: undefined }),
      /model/,
    )
  })

  test('the sweep holds a limit to 90% of a 4 ms design p50', () => {
    assert.equal(DESIGN_P50_MS, 4)
    assert.equal(SWEEP_MARGIN, 0.9)
  })

  test('gate fails on a binding cap', () => {
    const r = gate(sample({ d1: Array(4).fill({ statements: 1 }), r2: 2, fetch: 1 }), cls)
    assert.deepEqual(r.reasons, ['d1 4 calls > 3', 'r2 2 calls > 1', 'fetch 1 call > 0'])
    assert.equal(r.ok, false)
  })

  test('gate fails over the warm JS budget, and on nothing else', () => {
    assert.deepEqual(gate(sample({ jsWarmP95: 1.6 }), cls), {
      ok: false,
      reasons: ['js 1.60 ms > 1.5 ms warm'],
    })
    assert.deepEqual(gate(sample({ jsWarmP95: 1.5 }), cls), { ok: true, reasons: [] })
    // A first run of any length is not a hard gate, and no CI check judges first runs: only the
    // release gate on a real Free account does.
    assert.deepEqual(gate(sample({ jsFirstMs: 40 }), cls), { ok: true, reasons: [] })
  })

  test('caps and the warm-JS budget fail whatever the base measured', () => {
    const slow = sample({ id: 'page.item (slow)', jsWarmP95: 1.7, jsFirstMs: 3 })
    const chatty = sample({ id: 'page.item (chatty)', d1: Array(5).fill({ statements: 1 }) })
    const fine = sample({ id: 'page.item (fine)', jsFirstMs: 2 })
    const gated = [slow, chatty, fine].map((s) => ({ ...s, ...gate(s, cls) }))
    const expected = [
      'page.item (slow): js 1.70 ms > 1.5 ms warm',
      'page.item (chatty): d1 5 calls > 3',
    ]
    // The base measured the same: no regression, the hard gates still fail.
    const same = gated.flatMap((r) => [
      {
        id: r.id,
        metric: 'jsWarmP95',
        baseMs: r.jsWarmP95,
        headMs: r.jsWarmP95,
        ratio: 1,
        ok: true,
      },
    ])
    assert.deepEqual(budgetProblems(gated, same), expected)
    // The base was slower still: still failing.
    const slower = same.map((row) => ({ ...row, baseMs: row.headMs * 2, ratio: 0.5 }))
    assert.deepEqual(budgetProblems(gated, slower), expected)
    // No base at all (the check skipped), or a case new in head: the same.
    assert.deepEqual(budgetProblems(gated, null), expected)
    const fresh = gated.map((r) => ({
      id: r.id,
      metric: 'jsWarmP95',
      baseMs: null,
      headMs: r.jsWarmP95,
      ratio: null,
      ok: true,
      newInHead: 'not on the base',
    }))
    assert.deepEqual(budgetProblems(gated, fresh), expected)
  })

  test('a regression against the base fails the run too', () => {
    const fine = sample({ id: 'page.item (fine)', jsFirstMs: 2 })
    const gated = [{ ...fine, ...gate(fine, cls) }]
    const rows = [
      { id: fine.id, metric: 'jsWarmP95', baseMs: 0.5, headMs: 0.5, ratio: 1, ok: true },
      { id: fine.id, metric: 'jsFirstMs', baseMs: 1.6, headMs: 2, ratio: 1.25, ok: false },
    ]
    assert.deepEqual(budgetProblems(gated, rows), [
      'page.item (fine): first run 2.00 ms, 1.60 ms on the base (+25%)',
    ])
    const confirmed = [{ ...rows[1], confirm: { baseMs: 1.6, headMs: 2.08, ratio: 1.3 } }]
    assert.deepEqual(budgetProblems(gated, confirmed), [
      'page.item (fine): first run 2.00 ms, 1.60 ms on the base (+25%); measured again 2.08 ms, 1.60 ms on the base (+30%)',
    ])
  })
})

describe('warm JS times', () => {
  test('the warm p95 is the least disturbed batch p95, so disturbed batches do not move it', () => {
    const steady = Array.from({ length: 100 }, (_, i) => 0.4 + i / 1000)
    assert.equal(p95(steady).toFixed(3), '0.495')
    // One batch hit by a burst of noise: a third of its runs take 3 ms.
    const noisy = steady.map((ms, i) => (i % 3 === 0 ? 3 : ms))
    assert.equal(p95(noisy), 3)
    assert.equal(warmP95([steady, noisy, steady, steady, steady]).toFixed(3), '0.495')
    // Interference only adds time: even most batches disturbed leave the minimum alone.
    assert.equal(warmP95([noisy, noisy, steady, noisy, noisy]).toFixed(3), '0.495')
    assert.equal(warmP95([[1], [3], [2], [4]]), 1)
    // The median, kept for diagnosis, does move.
    assert.equal(medianBatchP95([[1], [3], [2], [4]]), 2.5)
    assert.equal(medianBatchP95([steady, noisy, noisy, steady, noisy]), 3)
  })

  test('JS times scale to the reference host by its reference time over this host one', () => {
    const cal = { ...seed, referenceMs: 0.3 }
    assert.equal(hostFactor(cal, 0.3), 1)
    assert.equal(hostFactor(cal, 0.6), 0.5)
    const n = normalise(sample({ jsWarmP95: 1.2, batchP95s: [1, 1.2, 1.6], medianP95: 1.2 }), 0.5)
    assert.equal(n.jsRawP95, 1.2)
    assert.equal(n.jsWarmP95, 0.6)
    assert.deepEqual(n.batchP95s, [0.5, 0.6, 0.8])
    assert.equal(n.medianP95, 0.6)
    assert.throws(() => hostFactor({ ...seed, referenceMs: undefined }, 0.3), /no referenceMs/)
    assert.throws(() => hostFactor(cal, 0), /measured 0 ms/)
  })

  test('a host twice as slow gets the same verdicts', () => {
    const cal = { ...seed, referenceMs: 0.3 }
    const cases = [
      sample({ jsWarmP95: 0.5 }),
      sample({ jsWarmP95: 1.44 }), // within the warm budget
      sample({ jsWarmP95: 1.6 }), // over it
      sample({ jsWarmP95: 0.9, d1: [{ statements: 20 }, { statements: 10 }], r2: 1 }),
      sample({ jsWarmP95: 0.4, kind: 'cron', d1: [{ statements: 4 }] }),
    ]
    const verdicts = (factor, scale) =>
      cases.map((c) => gate(normalise({ ...c, jsWarmP95: c.jsWarmP95 * scale }, factor), cls))
    // The reference host measures the workload at 0.3 ms; a host twice as slow at 0.6 ms, and
    // every case at twice the time.
    const here = verdicts(hostFactor(cal, 0.3), 1)
    const slow = verdicts(hostFactor(cal, 0.6), 2)
    assert.deepEqual(slow, here)
    assert.deepEqual(
      here.map((v) => v.ok),
      [true, true, false, true, true],
    )
    // Without the normalisation, the slow host fails a case that passes.
    assert.ok(
      cases.some((c) => gate(c, cls).ok && !gate({ ...c, jsWarmP95: c.jsWarmP95 * 2 }, cls).ok),
    )
  })
})
