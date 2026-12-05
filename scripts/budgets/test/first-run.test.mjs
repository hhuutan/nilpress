import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { firstRunSummary, measureFirstRun, runChild, warmUpProblems } from '../first-run.mjs'

describe('first-run measurement', () => {
  test('measures a first request in a fresh process', { timeout: 120_000 }, async () => {
    // One sample of a ~1 ms request is noise on a shared runner (0.56 ms vs 1.93 ms seen), so each
    // side is the least disturbed of several fresh processes (jsFirstMs is their minimum).
    const a = await measureFirstRun('page.notFound', { runs: 5 })
    assert.ok(a.jsFirstMs > 0, `jsFirstMs ${a.jsFirstMs}`)
    assert.ok(a.startupWarmMs > 0, `startupWarmMs ${a.startupWarmMs}`)
    // A second call measures in processes of its own, so its requests are first ones too: a
    // process reused warm would answer them in a fraction of the time.
    const b = await measureFirstRun('page.notFound', { runs: 5 })
    assert.equal(b.samples.length, 5)
    const ratio = b.jsFirstMs / a.jsFirstMs
    assert.ok(ratio > 1 / 3 && ratio < 3, `${a.jsFirstMs} ms, then ${b.jsFirstMs} ms`)
  })

  test('kills a measuring process that does not exit, and names its case', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'nilpress-first-run-test-'))
    try {
      const script = join(dir, 'hangs.mjs')
      // A process that never exits on its own, and ignores SIGTERM.
      await writeFile(script, "process.on('SIGTERM', () => {})\nsetInterval(() => {}, 1000)\n")
      const started = Date.now()
      await assert.rejects(
        runChild(script, ['--id', 'page.item (worst)'], { timeoutMs: 300 }),
        (err) => {
          assert.match(err.message, /^first-run page\.item \(worst\): killed after 0\.3 s/)
          return true
        },
      )
      assert.ok(Date.now() - started < 10_000, 'the process was killed')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('takes the least disturbed first run, normalised by one host factor', () => {
    const run = (jsFirstRawMs, startupRawMs) => ({
      id: 'page.search',
      cls: 'page.search',
      jsFirstRawMs,
      startupRawMs,
      passes: 1,
    })
    // Processes side by side can only add time: the fastest raw run is the case's own cost,
    // and every process is scaled by the measurement's one factor.
    const s = firstRunSummary([run(3.81, 120), run(1.98, 90), run(2.6, 100)], 0.5)
    assert.equal(s.jsFirstMs, 0.99)
    assert.deepEqual(s.samples, [1.905, 0.99, 1.3])
    assert.equal(s.startupWarmMs, 50)
    assert.equal(s.hostFactor, 0.5)
  })

  test('scales every process by the factor it is given, not one of its own', {
    timeout: 120_000,
  }, async () => {
    const a = await measureFirstRun('page.notFound', { runs: 2, hostFactor: 2 })
    assert.equal(a.hostFactor, 2)
    assert.equal(a.jsFirstMs, Math.min(...a.samples))
    // The samples are raw times × 2: halving them gives each process's raw time.
    for (const ms of a.samples) assert.ok(ms > 0, `sample ${ms}`)
  })

  test('refuses a warm-up that stopped, or has a step that failed or timed out', () => {
    const step = { cls: 'page.item', method: 'GET', path: '/projects/a', pass: 1, status: 200 }
    const report = { passes: 1, steps: [step], silenced: 0, logged: [] }
    assert.deepEqual(warmUpProblems(report), [])
    assert.deepEqual(
      warmUpProblems({
        ...report,
        steps: [
          step,
          { ...step, status: null, timedOut: true },
          {
            ...step,
            cls: 'cron.tick:audit.prune',
            method: 'SCHEDULED',
            path: '* * * * *',
            status: null,
            error: 'logged an error',
          },
        ],
        error: 'boom',
      }),
      [
        'the warm-up stopped: boom',
        'GET /projects/a (page.item, pass 1) timed out',
        'SCHEDULED * * * * * (cron.tick:audit.prune, pass 1) failed: logged an error',
      ],
    )
    assert.deepEqual(warmUpProblems(null), [
      'the Worker started no warm-up (performance.warmUp is false)',
    ])
  })
})
