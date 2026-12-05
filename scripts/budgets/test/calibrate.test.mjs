import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, describe, test } from 'node:test'
import { ENDPOINT_CLASSES } from '../../../packages/core/src/system/contract.ts'
import { calibrate, fitModel, incompleteness, uncommittedSources } from '../calibrate.mjs'
import { bindingsMs, predictP50 } from '../model.mjs'

/**
 * The calibration these tests assume, pinned here: calibration.json is refitted by every
 * calibration.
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
  model: { a: 0, b: 0, c: 0, rmseMs: 0 },
  gates: [],
}

/** The runtime-source hash a gate is recorded with (calibrate.mjs's main computes it). */
const HASH = 'ab'.repeat(32)
/** `calibrate` with the runtime-source hash a recorded gate needs. */
const gated = (report, proxy, cal, opts = {}) =>
  calibrate(report, proxy, cal, { sourceHash: HASH, ...opts })

const stats = (p50) => ({ n: 40, p50, p90: p50 * 1.5, p99: p50 * 2, max: p50 * 2 })
const d1 = (n) => Array.from({ length: n }, () => ({ statements: 1 }))

/** The model the synthetic reports are generated from. */
const TRUE = { a: 0.9, b: 0.7, c: 0.8 }
/**
 * Request classes and their costliest proxy case: the first run (ms) and the D1 calls, spread
 * so that the three coefficients are told apart.
 */
const SHAPES = [
  ['page.static', 2.1, 2],
  ['page.item', 3.0, 2],
  ['page.list', 2.5, 3],
  ['page.search', 2.8, 2],
  ['page.notFound', 2.0, 1],
  ['crawl.sitemap', 1.3, 1],
  ['media.serve', 1.6, 0],
  ['page.hit', 1.2, 0],
  ['admin.read', 1.8, 1],
  ['auth.login', 1.4, 5],
  ['auth.reauth', 2.0, 4],
  ['admin.publish', 1.6, 3],
  ['media.put', 5.0, 1],
  ['form.put', 4.0, 1],
]
/** ±0.2 ms of noise, in a fixed order. */
const NOISE = [0.2, -0.2, 0.1, -0.1, 0.2, -0.2, 0, 0.15, -0.15, 0.2, -0.2, 0.05, -0.05, 0.1]

/** A proxy case of `cls`. */
const proxyCase = (cls, jsFirstMs, calls = 0, over = {}) => ({
  id: cls,
  cls,
  kind: 'request',
  jsWarmP95: 0.3,
  jsFirstMs,
  d1: d1(calls),
  r2: 0,
  fetch: 0,
  ...over,
})
const PROXY = SHAPES.map(([cls, first, calls]) => proxyCase(cls, first, calls))

/**
 * A `bench --suite free --out` report whose classes' first p50s are `p50s` (by class), with a
 * cron job.
 */
const suite = (p50s, violations = []) => ({
  classes: [
    ...Object.entries(p50s).map(([cls, p50]) => ({
      cls,
      count: 50,
      cold: stats(p50 + 1),
      warm: stats(p50 / 2),
      first: stats(p50),
      repeat: stats(p50 / 3),
      all: stats(p50),
      exceeded: 0,
      killed: 0,
    })),
    { cls: 'cron.tick:current', count: 4, cold: stats(9), warm: null, all: stats(9) },
  ],
  isolates: [],
  startupMs: [],
  violations,
  date: '2026-11-29T10:20:30.000Z',
  host: 'staging.example.com',
  rounds: 26,
  nilpressVersion: '0.0.0',
  skipped: {},
  lighter: [],
})
/** The first p50 the true model gives each class, with NOISE added. */
const observed = () =>
  Object.fromEntries(
    PROXY.map((p, i) => [p.cls, predictP50(p, { ...seed, model: TRUE }) + NOISE[i]]),
  )
/** A report generated from TRUE, which every calibrate test that is not about the fit uses. */
const generated = (violations = []) => suite(observed(), violations)

const REQUEST_IDS = ENDPOINT_CLASSES.filter((c) => c.kind === 'request').map((c) => c.id)
/** A run with nothing left out: every request class, three cron ticks, enough rounds. */
const fullRun = () => {
  const p50s = observed()
  const run = suite(Object.fromEntries(REQUEST_IDS.map((id) => [id, p50s[id] ?? 4])))
  run.rounds = REQUEST_IDS.length
  const current = run.classes.find((c) => c.cls === 'cron.tick:current')
  current.count = 1
  run.classes.push({ ...current, cls: 'cron.tick:purge.flush', count: 2 })
  return run
}

/** `report` in the suite format that judges the pooled p99: `over7` of its pooled samples over 7 ms. */
const pooledRun = (report, over7 = 0) => ({
  ...report,
  pooled: { n: 700, p50: 4, p90: 5, p99: 7, max: 9 },
  pooledOver7: over7,
})

describe('calibrate', () => {
  test('fits a, b, c by least squares and reports the RMSE', () => {
    const lines = []
    const next = gated(generated(), PROXY, seed, { log: (line) => lines.push(line) })
    const { a, b, c, rmseMs } = next.model
    assert.ok(Math.abs(a - TRUE.a) <= 0.1, `a ${a}`)
    assert.ok(Math.abs(b - TRUE.b) <= 0.1, `b ${b}`)
    assert.ok(Math.abs(c - TRUE.c) <= 0.1, `c ${c}`)
    // The noise is at most 0.2 ms, so the residuals are too, nearly.
    assert.ok(rmseMs > 0 && rmseMs <= 0.2, `rmse ${rmseMs}`)
    // It prints the RMSE and one residual per class.
    assert.match(lines.join('\n'), new RegExp(`RMSE ${rmseMs.toFixed(2)} ms over 14 classes`))
    for (const [cls] of SHAPES)
      assert.ok(
        lines.some((l) => l.includes(cls)),
        cls,
      )
    // Without noise, it finds the model exactly.
    const exact = gated(
      suite(Object.fromEntries(PROXY.map((p) => [p.cls, predictP50(p, { ...seed, model: TRUE })]))),
      PROXY,
      seed,
    )
    assert.deepEqual(exact.model, { ...TRUE, rmseMs: 0 })
  })

  test('the least squares fit is the one of the normal equations', () => {
    // y = 1 + 2·x1 + 3·x2 exactly, on four points.
    const fit = fitModel([
      { cls: 'w', x1: 0, x2: 0, y: 1 },
      { cls: 'x', x1: 1, x2: 0, y: 3 },
      { cls: 'y', x1: 0, x2: 1, y: 4 },
      { cls: 'z', x1: 1, x2: 1, y: 6 },
    ])
    assert.deepEqual(
      [fit.a, fit.b, fit.c].map((n) => n.toFixed(6)),
      ['1.000000', '2.000000', '3.000000'],
    )
    assert.equal(fit.rmseMs.toFixed(6), '0.000000')
    // One point off by 0.4: least squares spreads it, residuals sum to zero.
    const off = fitModel([
      { cls: 'w', x1: 0, x2: 0, y: 1 },
      { cls: 'x', x1: 1, x2: 0, y: 3 },
      { cls: 'y', x1: 0, x2: 1, y: 4 },
      { cls: 'z', x1: 1, x2: 1, y: 6.4 },
    ])
    assert.equal(off.residuals.reduce((s, r) => s + r.residualMs, 0).toFixed(9), '0.000000000')
    assert.equal(off.rmseMs.toFixed(3), '0.100')
    assert.throws(
      () =>
        fitModel([
          { cls: 'w', x1: 0, x2: 0, y: 1 },
          { cls: 'x', x1: 1, x2: 0, y: 3 },
        ]),
      /at least 3/,
    )
    // Two classes with the same shape: the coefficients cannot be told apart.
    assert.throws(
      () =>
        fitModel([
          { cls: 'w', x1: 1, x2: 1, y: 1 },
          { cls: 'x', x1: 2, x2: 2, y: 2 },
          { cls: 'y', x1: 3, x2: 3, y: 3 },
        ]),
      /cannot be told apart/,
    )
  })

  test('reads each class against its costliest proxy case, first run and bindings together', () => {
    // auth.login: a sign-in with 5 D1 calls (3.805 ms) and an unknown email with 2 (1.522 ms),
    // whose first run is the longer. 1.4 + 3.805 > 1.9 + 1.522, so the sign-in is the one.
    const unknown = proxyCase('auth.login', 1.9, 2, { id: 'auth.login (unknown email)' })
    const withUnknown = [...PROXY, unknown]
    const report = generated()
    const lines = []
    const next = gated(report, withUnknown, seed, { log: (line) => lines.push(line) })
    assert.deepEqual(next.model, gated(report, PROXY, seed).model)
    assert.ok(
      lines.some((l) => l.includes('auth.login') && l.includes('1.40')),
      lines.join('\n'),
    )
    // A case without a first run, or a class without a first p50, is no point of the fit.
    const cronCase = proxyCase('cron.tick:current', undefined, 3, { kind: 'cron' })
    assert.deepEqual(gated(report, [...PROXY, cronCase], seed).model, next.model)
    const noFirst = generated()
    noFirst.classes.push({ ...noFirst.classes[0], cls: 'export.page', first: null })
    const exportCase = proxyCase('export.page', 1.2, 1)
    assert.deepEqual(gated(noFirst, [...PROXY, exportCase], seed).model, next.model)
    // The bindings term is the model's own binding costs.
    assert.equal(bindingsMs(PROXY[9], seed).toFixed(3), '3.805')
  })

  test('leaves no per-class factor in the calibration', () => {
    const next = gated(generated(), PROXY, seed)
    assert.deepEqual(Object.keys(next).sort(), [
      'd1CallMs',
      'd1StatementMs',
      'fetchMs',
      'gates',
      'model',
      'r2CallMs',
      'referenceHost',
      'referenceMs',
      'source',
      'startupFactor',
    ])
    const old = { ...seed, firstFactor: { default: 8 }, jsFactor: { default: 22 }, coldFactor: {} }
    assert.deepEqual(Object.keys(gated(generated(), PROXY, old)).sort(), Object.keys(next).sort())
    assert.equal(next.startupFactor, 5)
    assert.equal(next.referenceMs, 0.262)
  })

  test('stamps the statistic only on a report of the pooled format', () => {
    const old = gated(generated(), PROXY, seed)
    assert.equal(old.gates[0].statistic, undefined)
    assert.equal(old.gates[0].pooledOver7, null)
    // A pooled field without stats (null) is not the format either.
    assert.equal(gated({ ...generated(), pooled: null }, PROXY, seed).gates[0].statistic, undefined)
    const pooled = pooledRun(generated())
    assert.equal(gated(pooled, PROXY, seed).gates[0].statistic, 'p90-class+p99-pooled')
    assert.deepEqual(gated(pooled, PROXY, seed, { gate: false }).gates, [])
  })

  test('the source names no host', () => {
    const next = gated(generated(), PROXY, seed)
    assert.doesNotMatch(next.source, /staging\.example\.com/)
    assert.doesNotMatch(next.source, /example/)
    assert.match(
      next.source,
      /^nilpress bench --suite free on a staging site, 2026-11-29, 26 rounds$/,
    )
  })

  test('the gate record has no host', () => {
    const report = pooledRun(fullRun())
    report.events = [{ isolate: 'i1', n: 1, classN: 1, cls: 'page.item', cpuMs: 4 }]
    report.rows = { invocations: 1, read: 10, written: 0 }
    report.isolates = [{ isolate: 'i1', events: 1, overageMs: 0 }]
    const next = gated(report, PROXY, seed)
    const text = JSON.stringify(next)
    assert.doesNotMatch(text, /staging\.example\.com/)
    assert.doesNotMatch(text, /example/)
    assert.doesNotMatch(text, /isolate|events|cpuMs/)
    assert.deepEqual(Object.keys(next.gates[0]).sort(), [
      'classP90',
      'complete',
      'date',
      'incomplete',
      'nilpressVersion',
      'pooledOver7',
      'sourceHash',
      'statistic',
      'violations',
    ])
  })

  test('--no-gate keeps gates as they were', () => {
    const next = gated(fullRun(), PROXY, seed, { gate: false })
    assert.deepEqual(next.gates, [])
    // The model is still fitted.
    assert.notDeepEqual(next.model, seed.model)
    const recorded = [{ date: '2026-11-01T00:00:00.000Z', complete: true }]
    assert.deepEqual(
      gated(fullRun(), PROXY, { ...seed, gates: recorded }, { gate: false }).gates,
      recorded,
    )
    // No hash is needed to leave the gates alone.
    assert.deepEqual(calibrate(fullRun(), PROXY, seed, { gate: false }).gates, [])
    assert.equal(gated(fullRun(), PROXY, seed).gates[0].complete, true)
  })

  test('drops the old single gate key', () => {
    const old = { ...seed, gate: { date: '2026-11-01', complete: true } }
    delete old.gates
    assert.equal('gate' in gated(fullRun(), PROXY, old), false)
    const kept = gated(fullRun(), PROXY, old, { gate: false })
    assert.equal('gate' in kept, false)
    assert.deepEqual(kept.gates, [])
  })

  test('records the gate', () => {
    const next = gated(pooledRun(generated()), PROXY, seed)
    assert.equal(next.gates.length, 1)
    const [gate] = next.gates
    assert.equal(gate.violations, 0)
    // The full timestamp: check.mjs --tag needs the hours between two gates.
    assert.equal(gate.date, '2026-11-29T10:20:30.000Z')
    assert.equal(gate.nilpressVersion, '0.0.0')
    assert.equal(gate.sourceHash, HASH)
    // The statistic the suite judged the run on: check.mjs --tag refuses a gate without it.
    assert.equal(gate.statistic, 'p90-class+p99-pooled')
    assert.equal(
      next.source,
      'nilpress bench --suite free on a staging site, 2026-11-29, 26 rounds',
    )
    const failing = gated(generated(['page.item: p90 8 ms > 7 ms']), PROXY, seed)
    assert.equal(failing.gates[0].violations, 1)
    // A report whose markers named no single version records null, which check.mjs refuses.
    const unknown = gated({ ...generated(), nilpressVersion: null }, PROXY, seed)
    assert.equal(unknown.gates[0].nilpressVersion, null)
  })

  test("records the pooled samples over 7 ms and each judged class's p90", () => {
    const report = pooledRun(fullRun(), 4)
    report.classes.find((c) => c.cls === 'page.item').all.p90 = 7
    report.classes.push({ ...report.classes[0], cls: 'GET /about' })
    // A class the suite sent and measured nothing of (count 0) has no p90.
    const unmeasured = report.classes.find((c) => c.cls === 'form.submit')
    Object.assign(unmeasured, { count: 0, all: null })
    const { gates } = gated(report, PROXY, seed)
    assert.equal(gates[0].pooledOver7, 4)
    // Every request and cron class the suite judges, at the p90 of its `all` samples.
    const judged = report.classes.filter(
      (c) => (REQUEST_IDS.includes(c.cls) || c.cls.startsWith('cron.tick')) && c.all !== null,
    )
    assert.deepEqual(gates[0].classP90, Object.fromEntries(judged.map((c) => [c.cls, c.all.p90])))
    assert.equal(gates[0].classP90['page.item'], 7)
    assert.equal(gates[0].classP90['cron.tick:purge.flush'], 13.5)
    assert.equal('GET /about' in gates[0].classP90, false)
    assert.equal('form.submit' in gates[0].classP90, false)
  })

  test('refuses to record a gate of the pooled format without its count over 7 ms', () => {
    const report = { ...pooledRun(generated()) }
    delete report.pooledOver7
    assert.throws(() => gated(report, PROXY, seed), /pooledOver7/)
    for (const bad of [-1, 1.5, '3', 701]) {
      assert.throws(() => gated({ ...report, pooledOver7: bad }, PROXY, seed), /pooledOver7/)
    }
    // The model alone needs no count.
    assert.deepEqual(gated(report, PROXY, seed, { gate: false }).gates, [])
  })

  test('refuses to record a gate without the runtime-source hash', () => {
    assert.throws(() => calibrate(fullRun(), PROXY, seed), /source hash/)
    assert.throws(() => calibrate(fullRun(), PROXY, seed, { sourceHash: 'abc' }), /source hash/)
  })

  test('--append keeps gate A and adds gate B', () => {
    const a = gated(pooledRun(fullRun(), 3), PROXY, seed)
    const b = gated({ ...pooledRun(fullRun(), 5), date: '2026-11-30T01:00:00.000Z' }, PROXY, a, {
      append: true,
    })
    assert.equal(b.gates.length, 2)
    assert.deepEqual(b.gates[0], a.gates[0])
    assert.equal(b.gates[1].date, '2026-11-30T01:00:00.000Z')
    assert.equal(b.gates[1].pooledOver7, 5)
    // A third run with --append keeps the last one as A: at most 2 entries.
    const c = gated({ ...pooledRun(fullRun(), 1), date: '2026-12-01T01:00:00.000Z' }, PROXY, b, {
      append: true,
    })
    assert.deepEqual(c.gates, [b.gates[1], { ...c.gates[1] }])
    assert.equal(c.gates[1].pooledOver7, 1)
    // Without --append the new entry replaces them.
    const d = gated(pooledRun(fullRun(), 2), PROXY, c)
    assert.equal(d.gates.length, 1)
    assert.equal(d.gates[0].pooledOver7, 2)
    // On an empty record, --append records the one gate.
    assert.equal(gated(pooledRun(fullRun()), PROXY, seed, { append: true }).gates.length, 1)
  })

  test('--append warns when the gate it keeps as A failed or is incomplete', () => {
    const warning =
      /gate A .* (failed|is incomplete).*check\.mjs --tag refuses this pair.*without --append/
    const appended = (a) => {
      const lines = []
      gated(pooledRun(fullRun()), PROXY, a, { append: true, log: (l) => lines.push(l) })
      return lines
    }
    const failed = gated(pooledRun(generated(['page.item: p90 8 ms > 7 ms'])), PROXY, seed)
    assert.ok(
      appended(failed).some((l) => warning.test(l)),
      appended(failed).join('\n'),
    )
    const partial = gated({ ...pooledRun(fullRun()), rounds: 1 }, PROXY, seed)
    assert.equal(partial.gates[0].complete, false)
    assert.ok(
      appended(partial).some((l) => warning.test(l)),
      appended(partial).join('\n'),
    )
    // A passing A, an empty record, or no --append: no warning.
    const passing = gated(pooledRun(fullRun()), PROXY, seed)
    assert.ok(!appended(passing).some((l) => warning.test(l)))
    assert.ok(!appended(seed).some((l) => warning.test(l)))
    const lines = []
    gated(pooledRun(fullRun()), PROXY, failed, { log: (l) => lines.push(l) })
    assert.ok(!lines.some((l) => warning.test(l)))
  })

  test('records a complete gate for a full run', () => {
    const next = gated(fullRun(), PROXY, seed)
    assert.equal(next.gates[0].complete, true)
    assert.deepEqual(next.gates[0].incomplete, [])
  })

  test('records an incomplete gate, with the reasons, for a partial run', () => {
    const partial = {
      ...fullRun(),
      rounds: 1,
      skipped: { 'page.list': 'the services list has one page' },
    }
    partial.classes = partial.classes.filter(
      (c) => c.cls !== 'cron.tick:current' && c.cls !== 'page.list',
    )
    const next = gated(partial, PROXY, seed)
    assert.equal(next.gates[0].complete, false)
    assert.deepEqual(next.gates[0].incomplete, [
      'page.list skipped (the services list has one page)',
      '2 cron ticks measured, at least 3 needed',
      `1 rounds for ${REQUEST_IDS.length - 1} request classes: one round per class`,
    ])
  })

  test('names the request classes a restricted run did not measure', () => {
    const run = fullRun()
    run.classes = run.classes.filter((c) => c.cls.startsWith('cron') || c.cls === 'page.item')
    run.rounds = 1
    const missing = REQUEST_IDS.filter((id) => id !== 'page.item')
    assert.deepEqual(incompleteness(run), [`not measured: ${missing.join(', ')}`])
    assert.ok(missing.includes('form.submit') && missing.includes('auth.login'))
    // A run restricted to the classes the fit needs fits, and its gate is incomplete.
    const fitted = fullRun()
    fitted.classes = fitted.classes.filter(
      (c) => c.cls.startsWith('cron') || SHAPES.some(([cls]) => cls === c.cls),
    )
    assert.equal(gated(fitted, PROXY, seed).gates[0].complete, false)
  })

  test('a request class with fewer than 10 judged samples makes the gate incomplete', () => {
    const run = fullRun()
    const few = (cls, n) => {
      const c = run.classes.find((x) => x.cls === cls)
      c.all = { ...c.all, n }
    }
    assert.deepEqual(incompleteness(run), [])
    few('form.submit', 3)
    few('page.item', 9)
    assert.deepEqual(incompleteness(run), [
      'page.item: 9 judged samples, at least 10 needed',
      'form.submit: 3 judged samples, at least 10 needed',
    ])
    assert.equal(gated(run, PROXY, seed).gates[0].complete, false)
    few('page.item', 10)
    few('form.submit', 10)
    assert.deepEqual(incompleteness(run), [])
  })

  test('a run that measured less than the worst case makes the gate incomplete', () => {
    const run = fullRun()
    assert.deepEqual(incompleteness(run), [])
    const chunk =
      'crawl.sitemap: /sitemap-projects-en-4.xml holds 10 URLs, fewer than sitemapChunk (250): it measures less than a full chunk.'
    const search =
      'page.search: "oak" matches 3 entries of projects, fewer than searchResults (30): it renders less than a full page of results (pass --search).'
    run.lighter = [chunk, search]
    assert.deepEqual(incompleteness(run), [`measured less: ${chunk}`, `measured less: ${search}`])
    const next = gated(pooledRun(run), PROXY, seed)
    assert.equal(next.gates[0].complete, false)
    assert.deepEqual(next.gates[0].incomplete, [
      `measured less: ${chunk}`,
      `measured less: ${search}`,
    ])
    // A report that does not say (from a CLI before `lighter`) cannot vouch for a full measure.
    delete run.lighter
    assert.deepEqual(incompleteness(run), [
      'the report does not say whether the run measured less than the worst case: run the suite with a CLI that records `lighter`',
    ])
  })

  test('counts cron ticks over every job and request classes only', () => {
    const run = fullRun()
    run.classes.push({ ...run.classes[0], cls: 'GET /about' })
    // The legacy kind is not a request class.
    assert.deepEqual(incompleteness(run), [])
    run.classes = run.classes.map((c) => (c.cls.startsWith('cron') ? { ...c, count: 1 } : c))
    assert.deepEqual(incompleteness(run), ['2 cron ticks measured, at least 3 needed'])
  })

  test('fails when fewer than three classes of the report have a proxy case', () => {
    assert.throws(() => gated(generated(), PROXY.slice(0, 2), seed), /at least 3/)
  })
})

describe('the tree a gate is recorded in', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'nilpress-calibrate-test-'))
  after(() => rmSync(scratch, { recursive: true, force: true }))
  let n = 0
  const write = (root, path, content) => {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), content)
  }
  const git = (root, ...args) => {
    const r = spawnSync(
      'git',
      [
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.com',
        '-c',
        'commit.gpgsign=false',
        '-c',
        'core.hooksPath=/dev/null',
        ...args,
      ],
      { cwd: root, encoding: 'utf8' },
    )
    assert.equal(r.status, 0, r.stderr)
  }
  /** A committed git tree with a core source, a theme, a plugin and docs. */
  const repo = () => {
    const root = join(scratch, `repo${n++}`)
    write(root, 'packages/core/src/index.ts', "export const VERSION = '0.1.0'\n")
    write(root, 'themes/starter/src/page.tsx', 'export const Page = () => null\n')
    write(root, 'plugins/telegram/src/index.ts', 'export {}\n')
    write(root, 'docs/free-plan.md', 'docs\n')
    git(root, 'init', '-q')
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'fixture')
    return root
  }
  const REFUSED = /^commit the runtime sources before recording a gate/

  test('refuses to record a gate while packages, themes or plugins have uncommitted changes', async () => {
    assert.equal(await uncommittedSources(repo()), null)
    for (const [path, content] of [
      // A tracked source changed, a new theme file, a new plugin file, a test file (no runtime
      // source, but the tree is no longer the commit's).
      ['packages/core/src/index.ts', "export const VERSION = '0.1.1'\n"],
      ['themes/starter/src/extra.tsx', 'export {}\n'],
      ['plugins/telegram/src/more.ts', 'export {}\n'],
      ['packages/core/test/x.test.ts', 'test\n'],
    ]) {
      const root = repo()
      write(root, path, content)
      const why = await uncommittedSources(root)
      assert.match(why ?? '', REFUSED, path)
      assert.ok(why?.includes(path), why ?? '')
    }
    // A change outside the runtime directories is no reason.
    const docs = repo()
    write(docs, 'docs/free-plan.md', 'changed\n')
    write(docs, 'scripts/budgets/calibration.json', '{}\n')
    assert.equal(await uncommittedSources(docs), null)
    // Committed, the change is the tree's.
    const committed = repo()
    write(committed, 'themes/starter/src/extra.tsx', 'export {}\n')
    git(committed, 'add', 'themes/starter/src/extra.tsx')
    git(committed, 'commit', '-q', '-m', 'extra')
    assert.equal(await uncommittedSources(committed), null)
  })

  test('refuses to record a gate outside a git work tree', async () => {
    const root = join(scratch, 'plain')
    write(root, 'packages/core/src/index.ts', 'export {}\n')
    assert.match((await uncommittedSources(root)) ?? '', REFUSED)
  })
})
