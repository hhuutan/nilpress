import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  FREE_D1_DAILY as CORE_D1_DAILY,
  ENDPOINT_CLASSES,
  FREE_CONTRACT,
} from '../../core/src/system/contract.ts'
import {
  analyzeTail,
  CONTRACT_LIMITS,
  contractViolations,
  FREE_D1_DAILY,
  REQUEST_CLASS_IDS,
  type SuiteReport,
} from '../src/bench.ts'
import { FIXTURES } from './helpers/project.ts'

const tail = () => readFile(join(FIXTURES, 'tail-free.json'), 'utf8')
const tailFirst = () => readFile(join(FIXTURES, 'tail-first.json'), 'utf8')
const classOf = (r: SuiteReport, cls: string) => r.classes.find((c) => c.cls === cls)

/** One tail event of `cls` on a fresh isolate, as wrangler writes it. */
function event(cls: string, cpuTime: number, n = 1): string {
  return JSON.stringify(
    {
      outcome: 'ok',
      cpuTime,
      exceptions: [],
      logs: [
        {
          message: [
            `nilpress-bench {"version":"0.0.0","class":"${cls}","isolate":"00ff00ff","n":${n}}`,
          ],
        },
      ],
      event: {
        request: {
          url: 'https://www.example.com/services?page=2',
          method: 'GET',
          headers: { 'x-nilpress-bench': cls },
        },
      },
    },
    null,
    2,
  )
}

/** One cron tick of `job`, on the isolate `5c5c5c5c`. */
function tick(job: string, cpuTime: number, n: number): string {
  return JSON.stringify({
    outcome: 'ok',
    cpuTime,
    exceptions: [],
    logs: [
      {
        message: [`nilpress-cron {"version":"0.0.0","job":"${job}","isolate":"5c5c5c5c","n":${n}}`],
      },
    ],
    event: { cron: '* * * * *', scheduledTime: 0 },
  })
}

/** Three cron ticks within the contract: the minimum a run must measure. */
const ticks = () => [1, 2, 3].map((n) => tick('idle', 2, n)).join('\n')

/**
 * One request of `cls` with a full marker (`n`, `classN`), on `isolate`, with its suite id when
 * `id` is given.
 */
function sample(
  cls: string,
  cpuTime: number,
  o: { n?: number; classN?: number; isolate?: string; id?: string } = {},
): string {
  const { n = 1, classN = 1, isolate = '00ff00ff', id } = o
  const marker = { version: '0.0.0', class: cls, isolate, n, classN }
  return JSON.stringify({
    outcome: 'ok',
    cpuTime,
    exceptions: [],
    logs: [{ message: [`nilpress-bench ${JSON.stringify(marker)}`] }],
    event: {
      request: {
        url: 'https://www.example.com/',
        method: 'GET',
        headers: {
          'x-nilpress-bench': cls,
          ...(id === undefined ? {} : { 'x-nilpress-bench-id': id }),
        },
      },
    },
  })
}

/** `count` requests of `cls`, each on a fresh isolate's first request, at `cpuTime`. */
const samples = (cls: string, count: number, cpuTime: number) =>
  Array.from({ length: count }, () => sample(cls, cpuTime))

const run = (...parts: (string | string[])[]) => [...parts.flat(), ticks()].join('\n')

describe('analyzeTail', () => {
  it('reads pretty-printed events', async () => {
    const r = analyzeTail(await tail())
    const names = r.classes.map((c) => c.cls)
    expect(names).toContain('admin.publish')
    expect(names).toContain('cron.tick:purge.flush')
    expect(names).toContain('cron.tick:current')
    // The class from the log when the header is missing, and the legacy kind without a marker.
    expect(classOf(r, 'page.static')?.count).toBe(1)
    expect(classOf(r, 'GET /about')?.count).toBe(1)
  })

  it('flags a killed waitUntil whose outcome is ok', async () => {
    const r = analyzeTail(await tail())
    expect(classOf(r, 'admin.publish')).toMatchObject({ killed: 1, exceeded: 0 })
    expect(r.violations).toContain('admin.publish: 1 killed (outcome ok)')
    expect(classOf(r, 'admin.save')).toMatchObject({ killed: 1, exceeded: 1 })
    expect(r.violations).toContain('admin.save: 1 exceededCpu')
  })

  it('splits first and repeat runs per class on one isolate', async () => {
    const r = analyzeTail(await tailFirst())
    const publish = classOf(r, 'admin.publish')
    // The isolate served page.static first, so admin.publish is not its first request.
    expect(publish?.cold).toBeNull()
    expect(publish?.first).toEqual({ n: 1, p50: 19, p90: 19, p99: 19, max: 19 })
    expect(publish?.repeat).toEqual({ n: 1, p50: 2, p90: 2, p99: 2, max: 2 })
    expect(publish?.warm).toEqual({ n: 2, p50: 2, p90: 19, p99: 19, max: 19 })
    expect(classOf(r, 'page.static')?.first).toEqual({ n: 1, p50: 3, p90: 3, p99: 3, max: 3 })
    // A cron job is its own class: its first run on the isolate counts as first.
    expect(classOf(r, 'cron.tick:purge.flush')?.first).toEqual({
      n: 1,
      p50: 3,
      p90: 3,
      p99: 3,
      max: 3,
    })
  })

  it('lists every marked event in tail order', async () => {
    const r = analyzeTail(await tailFirst())
    expect(r.events).toHaveLength(4)
    expect(r.events[0]).toEqual({
      isolate: 'd4c3b2a1',
      n: 1,
      classN: 1,
      cls: 'page.static',
      cpuMs: 3,
      wallMs: 23,
      outcome: 'ok',
      excluded: false,
      bypassed: false,
    })
    expect(r.events.map((e) => [e.cls, e.n, e.classN])).toEqual([
      ['page.static', 1, 1],
      ['admin.publish', 2, 1],
      ['admin.publish', 3, 2],
      ['cron.tick:purge.flush', 1, 1],
    ])
  })

  it('an old marker without classN counts only in cold/warm and warns once', async () => {
    const warn = vi.fn()
    const r = analyzeTail(await tail(), { warn })
    expect(classOf(r, 'page.item')).toMatchObject({ first: null, repeat: null })
    expect(classOf(r, 'page.item')?.cold).toEqual({ n: 1, p50: 4, p90: 4, p99: 4, max: 4 })
    expect(r.events).toEqual([])
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('splits cold and warm by n', async () => {
    const item = classOf(analyzeTail(await tail()), 'page.item')
    expect(item?.cold).toEqual({ n: 1, p50: 4, p90: 4, p99: 4, max: 4 })
    expect(item?.warm).toEqual({ n: 1, p50: 1, p90: 1, p99: 1, max: 1 })
    expect(item?.all).toEqual({ n: 2, p50: 1, p90: 4, p99: 4, max: 4 })
    // Only warm samples: no fresh-isolate sample. Cron classes need none.
    const r = analyzeTail(await tail())
    expect(classOf(r, 'crawl.sitemap')?.cold).toBeNull()
    expect(r.violations).toContain('crawl.sitemap: no fresh-isolate sample')
    const unsampled = r.violations.filter((v) => v.endsWith('no fresh-isolate sample'))
    expect(unsampled.filter((v) => v.startsWith('cron.tick'))).toEqual([])
  })

  it('sums overage per isolate', async () => {
    const r = analyzeTail(await tail())
    expect(r.isolates.find((i) => i.isolate === '9a8b7c6d')).toEqual({
      isolate: '9a8b7c6d',
      events: 3,
      overageMs: 7,
    })
    expect(r.violations).toContain('isolate 9a8b7c6d: 7.0 ms of overage over 3 events')
    expect(r.isolates.find((i) => i.isolate === 'a1b2c3d4')?.overageMs).toBe(0)
  })

  it('p90 over 7 is a violation, 7 is not', () => {
    const at7 = analyzeTail(`${event('page.list', 7)}\n${ticks()}`)
    expect(at7.violations).toEqual([])
    // One sample is its class's p90 and the pooled p99 too.
    const over = analyzeTail(`${event('page.list', 7.5)}\n${ticks()}`)
    expect(over.violations).toEqual([
      'page.list: p90 7.5 ms > 7 ms',
      'pooled: p99 7.5 ms > 7 ms over 1 request sample',
    ])
    // Over 7 ms means more than 7: a sample at 7 is not counted.
    expect(at7.pooledOver7).toBe(0)
    expect(over.pooledOver7).toBe(1)
  })

  it('a class passes on p90 although one sample of 40 is 8 ms', () => {
    // 100 request samples in all, so that the 8 ms one is above the pooled p99 too.
    const r = analyzeTail(
      run(samples('page.list', 39, 3), sample('page.list', 8), samples('api.read', 60, 3)),
    )
    expect(classOf(r, 'page.list')?.all).toEqual({ n: 40, p50: 3, p90: 3, p99: 8, max: 8 })
    expect(r.pooled).toEqual({ n: 100, p50: 3, p90: 3, p99: 3, max: 8 })
    expect(r.violations).toEqual([])
  })

  it('one heavy class fails the gate even when the pooled p99 passes', () => {
    // 30 of page.item's 40 samples at 8 ms are 30 of 3,040 pooled ones: under 1%.
    const r = analyzeTail(
      run(
        samples('page.item', 30, 8),
        samples('page.item', 10, 3),
        samples('page.list', 1_500, 3),
        samples('api.read', 1_500, 3),
      ),
    )
    expect(classOf(r, 'page.item')?.all?.p90).toBe(8)
    expect(r.pooled).toMatchObject({ n: 3_040, p99: 3 })
    expect(r.violations).toEqual(['page.item: p90 8 ms > 7 ms'])
  })

  it('the pooled p99 fails when the tail is spread across classes', () => {
    // 3 of each class's 40 samples at 8 ms: each class's p90 is 3 ms; 30 of 400 pooled ones.
    const classes = REQUEST_CLASS_IDS.slice(0, 10)
    const r = analyzeTail(run(...classes.map((c) => [...samples(c, 3, 8), ...samples(c, 37, 3)])))
    for (const c of classes) expect(classOf(r, c)?.all?.p90).toBe(3)
    expect(r.pooled).toMatchObject({ n: 400, p99: 8 })
    expect(r.violations).toEqual(['pooled: p99 8 ms > 7 ms over 400 request samples'])
    // The count of the pooled samples over 7 ms, which a gate records.
    expect(r.pooledOver7).toBe(30)
  })

  it('a sample over 10 ms fails its class whatever the percentiles', () => {
    const r = analyzeTail(
      run(
        samples('page.list', 39, 2),
        sample('page.list', 10.5, { isolate: '0b0b0b0b' }),
        samples('api.read', 100, 2),
      ),
    )
    expect(classOf(r, 'page.list')?.all).toMatchObject({ p90: 2, max: 10.5 })
    expect(r.pooled?.p99).toBe(2)
    expect(r.violations).toEqual([
      'page.list: max 10.5 ms > 10 ms',
      'isolate 0b0b0b0b: 0.5 ms of overage over 1 event',
    ])
  })

  it('a bypassed repeat counts in repeat but not in all or pooled', () => {
    // The suite's second send of page.item rendered past the cache with its token (id 2): a cost
    // no visitor pays. Id 3 was both bypassed and left out, and id 4 reached an isolate that had
    // not run page.item before (not a repeat): neither counts anywhere.
    const r = analyzeTail(
      run(
        sample('page.item', 3, { id: '1' }),
        sample('page.item', 9, { n: 2, classN: 2, id: '2' }),
        sample('page.item', 20, { n: 3, classN: 3, id: '3' }),
        sample('page.item', 6, { isolate: '0c0c0c0c', id: '4' }),
      ),
      { bypassed: new Set(['2', '3', '4']), exclude: new Set(['3']) },
    )
    const item = classOf(r, 'page.item')
    expect(item).toMatchObject({ count: 1, warm: null })
    expect(item?.all).toEqual({ n: 1, p50: 3, p90: 3, p99: 3, max: 3 })
    expect(item?.repeat).toEqual({ n: 1, p50: 9, p90: 9, p99: 9, max: 9 })
    expect(r.pooled).toEqual({ n: 1, p50: 3, p90: 3, p99: 3, max: 3 })
    // The bypassed 9 and 20 ms sends are no pooled sample, so none is over 7 ms.
    expect(r.pooledOver7).toBe(0)
    expect(r.events.map((e) => [e.cpuMs, e.excluded, e.bypassed])).toEqual([
      [3, false, false],
      [9, false, true],
      [20, true, true],
      [6, false, true],
    ])
    // Its kills and its isolate's overage still count: the account paid them.
    expect(r.violations).toEqual(['isolate 00ff00ff: 10.0 ms of overage over 3 events'])
    // Id 4 is counted as a bypassed send no stat judges; id 3, left out, is not.
    expect(r.unjudgedBypassed).toBe(1)
  })

  it('cron ticks stay out of the pooled p99 and keep their own limits', () => {
    const slow = [1, 2, 3].map((n) => tick('purge.flush', 8, n)).join('\n')
    const r = analyzeTail(`${sample('page.list', 3)}\n${slow}`)
    expect(r.pooled).toEqual({ n: 1, p50: 3, p90: 3, p99: 3, max: 3 })
    expect(r.pooledOver7).toBe(0)
    expect(r.violations).toEqual(['cron.tick:purge.flush: p90 8 ms > 7 ms'])
    // A tick over 10 ms fails its job whatever its p90 (2 ms over 11 ticks).
    const fast = Array.from({ length: 10 }, (_, n) => tick('idle', 2, n + 2))
    const over = analyzeTail([sample('page.list', 3), tick('idle', 10.5, 1), ...fast].join('\n'))
    expect(classOf(over, 'cron.tick:idle')?.all?.p90).toBe(2)
    expect(over.violations).toEqual([
      'cron.tick:idle: max 10.5 ms > 10 ms',
      'isolate 5c5c5c5c: 0.5 ms of overage over 11 events',
    ])
  })

  it('a cron job passes on p90 although one tick of 35 is 8 ms', () => {
    const ticks35 = Array.from({ length: 35 }, (_, i) => tick('deliveries', i === 0 ? 8 : 3, i + 1))
    const r = analyzeTail([sample('page.list', 3), ...ticks35].join('\n'))
    expect(classOf(r, 'cron.tick:deliveries')?.all).toEqual({
      n: 35,
      p50: 3,
      p90: 3,
      p99: 8,
      max: 8,
    })
    expect(r.violations).toEqual([])
  })

  it('leaves out excluded requests', async () => {
    const r = analyzeTail(await tail(), { exclude: new Set(['1-2']) })
    expect(classOf(r, 'page.item')?.warm).toBeNull()
    expect(classOf(r, 'page.item')?.rowsRead).toEqual({ n: 1, p50: 89, max: 89 })
    // The run's total keeps them: they spent the account's quota too.
    expect(r.rows).toEqual({ invocations: 3, read: 974, written: 9 })
  })

  it('counts excluded requests in the kills and the overage, not in the stats', async () => {
    // 2-1: admin.publish killed (outcome ok); 2-2: admin.save exceededCpu at 11 ms; 3-2: api.read
    // at 15 ms on an isolate with overage.
    const r = analyzeTail(await tail(), { exclude: new Set(['2-1', '2-2', '3-2']) })
    expect(classOf(r, 'admin.publish')).toMatchObject({ count: 0, all: null, killed: 1 })
    expect(classOf(r, 'admin.save')).toMatchObject({ count: 0, all: null, exceeded: 1, killed: 1 })
    expect(classOf(r, 'api.read')?.all).toEqual({ n: 1, p50: 12, p90: 12, p99: 12, max: 12 })
    expect(r.isolates.find((i) => i.isolate === '9a8b7c6d')).toEqual({
      isolate: '9a8b7c6d',
      events: 3,
      overageMs: 7,
    })
    expect(r.violations).toEqual(
      expect.arrayContaining([
        'admin.publish: 1 killed (outcome ok)',
        'admin.save: 1 exceededCpu',
        'isolate 9a8b7c6d: 7.0 ms of overage over 3 events',
      ]),
    )
  })

  it('the report takes the version from the markers', () => {
    const r = analyzeTail(run(event('page.list', 2)).replaceAll('0.0.0', '0.3.1'))
    expect(r.workerVersions).toEqual(['0.3.1'])
    expect(r.nilpressVersion).toBe('0.3.1')
    expect(r.violations).toEqual([])
    // Markers of an older Worker carry no version: no version, and a violation.
    const old = analyzeTail(run(event('page.list', 2)).replace(/\\"version\\":\\"0\.0\.0\\",/g, ''))
    expect(old.workerVersions).toEqual([])
    expect(old.nilpressVersion).toBeNull()
    expect(old.violations).toEqual(['worker version: none recorded'])
  })

  it('two versions in one run are a violation', () => {
    const second = event('page.list', 2, 2).replaceAll('0.0.0', '0.3.2')
    const r = analyzeTail(`${run(event('page.list', 2))}\n${second}`)
    expect(r.workerVersions).toEqual(['0.0.0', '0.3.2'])
    expect(r.nilpressVersion).toBeNull()
    expect(r.violations).toEqual(['worker version: 0.0.0, 0.3.2'])
  })

  it('needs at least 3 cron ticks', async () => {
    // The fixture has 2: purge.flush and current.
    expect(analyzeTail(await tail()).violations).toContain(
      'cron.tick: 2 ticks measured, at least 3 needed',
    )
    expect(analyzeTail(event('page.list', 2)).violations).toEqual([
      'cron.tick: 0 ticks measured, at least 3 needed',
    ])
    const one = analyzeTail(`${event('page.list', 2)}\n${tick('idle', 2, 1)}`)
    expect(one.violations).toEqual(['cron.tick: 1 tick measured, at least 3 needed'])
    // Ticks of any job count, with or without a marker.
    const mixed = [tick('idle', 2, 1), tick('purge.flush', 3, 2)].join('\n')
    const unmarked = JSON.stringify({ outcome: 'ok', cpuTime: 1, event: { cron: '* * * * *' } })
    expect(analyzeTail(`${event('page.list', 2)}\n${mixed}\n${unmarked}`).violations).toEqual([])
  })

  it('sums the D1 rows per class and for the run', async () => {
    const r = analyzeTail(await tail())
    expect(classOf(r, 'page.item')?.rowsRead).toEqual({ n: 2, p50: 81, max: 89 })
    expect(classOf(r, 'cron.tick:purge.flush')?.rowsRead).toEqual({ n: 1, p50: 804, max: 804 })
    // No rows line (an older core, or an invocation stopped before its end): no sample.
    expect(classOf(r, 'page.static')?.rowsRead).toBeNull()
    expect(r.rows).toEqual({ invocations: 3, read: 974, written: 9 })
  })

  it('checks the startup times', () => {
    const r: SuiteReport = {
      ...analyzeTail(`${event('page.list', 2)}\n${ticks()}`),
      startupMs: [120, 412],
    }
    expect(contractViolations(r)).toEqual(['startup 412 ms > 300 ms'])
  })

  it("keeps the CLI's copy of the contract in step with core's", () => {
    expect(CONTRACT_LIMITS).toEqual({
      cpuLimitMs: FREE_CONTRACT.cpuLimitMs,
      p99TargetMs: FREE_CONTRACT.p99TargetMs,
      startupMaxMs: FREE_CONTRACT.startupMaxMs,
    })
    expect([...REQUEST_CLASS_IDS]).toEqual(
      ENDPOINT_CLASSES.filter((c) => c.kind === 'request').map((c) => c.id),
    )
    expect(FREE_D1_DAILY).toEqual(CORE_D1_DAILY)
  })
})
