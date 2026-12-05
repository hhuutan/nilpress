import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, test } from 'node:test'
import { pathToFileURL } from 'node:url'
import {
  busyProfile,
  CLASSES,
  cleanUpOwned,
  firstRequestN,
  mapToSources,
  meanTop,
  ownDir,
  parseAfter,
  parseClasses,
  refuseSecretFiles,
  runOwned,
} from '../isolate-first.mjs'
import { topBySelfTime } from '../profile-top.mjs'

const frame = (functionName, url = '', lineNumber = -1, columnNumber = -1) => ({
  functionName,
  url,
  lineNumber,
  columnNumber,
})

describe('isolate-first', () => {
  test('counts only the time the isolate ran: no idle time, and no sample past twice the interval', () => {
    const profile = {
      nodes: [
        { id: 1, callFrame: frame('(root)') },
        { id: 2, callFrame: frame('(idle)') },
        { id: 3, callFrame: frame('render', 'worker.js', 3, 10) },
        { id: 4, callFrame: frame('fetch') },
        { id: 5, callFrame: frame('(garbage collector)') },
      ],
      startTime: 0,
      endTime: 20_000,
      // Sample i lasts until sample i + 1: 7 ms idle, then the sampler ticks every 0.1 ms but
      // once, a 3.5 ms gap in fetch in which it saw nothing (the isolate waited on D1): counted
      // as twice the interval, the most a sample of a running isolate lasts.
      samples: [2, 3, 4, 5, 3, 3],
      timeDeltas: [0, 7000, 100, 3500, 100, 100],
    }
    const busy = busyProfile(profile)
    const { totalMs, functions } = topBySelfTime(busy, 5)
    assert.equal(Number(totalMs.toFixed(3)), 0.5)
    assert.deepEqual(
      functions.map((f) => [f.name, Number(f.selfMs.toFixed(3))]),
      [
        ['render', 0.2],
        ['fetch', 0.2],
        ['(garbage collector)', 0.1],
      ],
    )
    // The input is left as it was.
    assert.deepEqual(profile.timeDeltas, [0, 7000, 100, 3500, 100, 100])
  })

  test("maps the bundle's call frames to their source file and line", async () => {
    const dir = await mkdtemp(join(tmpdir(), 'isolate-first-test-'))
    try {
      const bundle = join(dir, 'worker.js')
      // One mapping: bundle line 1, column 0 is line 5, column 2 of src/app.ts.
      await writeFile(
        `${bundle}.map`,
        JSON.stringify({
          version: 3,
          sources: ['../../src/app.ts'],
          names: [],
          mappings: 'AAIE',
        }),
      )
      const profile = {
        nodes: [
          { id: 1, callFrame: frame('(root)') },
          { id: 2, callFrame: frame('Xy', 'worker.js', 0, 4) },
          { id: 3, callFrame: frame('Response') },
        ],
        samples: [2, 3],
        timeDeltas: [0, 100],
      }
      const mapped = await mapToSources(profile, bundle)
      const app = pathToFileURL(resolve(dir, '../../src/app.ts')).href
      assert.deepEqual(mapped.nodes[1].callFrame, frame('Xy', app, 4, 2))
      assert.deepEqual(mapped.nodes[2].callFrame, frame('Response'))
      assert.equal(profile.nodes[1].callFrame.url, 'worker.js')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('averages the functions of several runs, hottest first', () => {
    const run = (render, gc) => [
      { name: 'render', where: 'a.ts:1', selfMs: render, share: 0 },
      { name: '(garbage collector)', where: '', selfMs: gc, share: 0 },
    ]
    const { totalMs, functions } = meanTop(
      [
        { totalMs: 3, functions: run(1, 2) },
        { totalMs: 5, functions: run(3, 0) },
      ],
      1,
    )
    assert.equal(totalMs, 4)
    assert.deepEqual(functions, [{ name: 'render', where: 'a.ts:1', selfMs: 2, share: 0.5 }])
  })

  test('takes the classes it knows how to send, and refuses others', () => {
    assert.deepEqual(parseClasses(['crawl.feed', 'media.complete']), [
      'crawl.feed',
      'media.complete',
    ])
    assert.throws(() => parseClasses(['page.search']), /page\.search/)
    assert.throws(() => parseClasses([]), /--class/)
    for (const cls of ['page.item', 'media.complete', 'crawl.feed', 'admin.save', 'auth.reauth']) {
      assert.ok(CLASSES.includes(cls), cls)
    }
    assert.deepEqual(parseClasses(['admin.publish', 'system.batch']), [
      'admin.publish',
      'system.batch',
    ])
  })

  test('takes one class to send first, other than the measured ones, or none', () => {
    assert.equal(parseAfter(undefined, ['admin.publish']), null)
    assert.equal(parseAfter('admin.read', ['admin.publish']), 'admin.read')
    assert.throws(() => parseAfter('page.search', ['admin.publish']), /--after page\.search/)
    // The measured class's first request must stay the first of its class on the isolate.
    assert.throws(() => parseAfter('admin.publish', ['admin.publish']), /--after admin\.publish/)
  })

  test("the first measured request is the isolate's first marked one, or its second after --after", () => {
    assert.equal(firstRequestN(null), 1)
    assert.equal(firstRequestN('admin.read'), 2)
  })

  test('refuses to start when the starter has a file wrangler dev loads secrets from', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'isolate-first-secrets-'))
    try {
      // An example is not loaded: it is no reason to refuse.
      await writeFile(join(dir, '.dev.vars.example'), 'NILPRESS_PURGE_TOKEN=\n')
      refuseSecretFiles(dir)
      for (const name of ['.dev.vars', '.env', '.env.local']) {
        await writeFile(join(dir, name), 'NILPRESS_PURGE_TOKEN=secret\n')
        assert.throws(() => refuseSecretFiles(dir), {
          message: new RegExp(`${name.replaceAll('.', '\\.')}.*wrangler dev loads`),
        })
        await rm(join(dir, name))
      }
      refuseSecretFiles(dir)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('stops the process groups and removes the directories it owns, and only those', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'isolate-first-owned-'))
    const kept = await mkdtemp(join(tmpdir(), 'isolate-first-kept-'))
    try {
      ownDir(dir)
      // A child in a group of its own that would never exit by itself.
      const child = runOwned(['-e', 'setInterval(() => {}, 1000)'])
      cleanUpOwned()
      const result = await child
      assert.notEqual(result.code, 0)
      assert.equal(existsSync(dir), false)
      assert.equal(existsSync(kept), true)
      // Cleaning up again finds nothing left to stop or remove.
      cleanUpOwned()
    } finally {
      await rm(dir, { recursive: true, force: true })
      await rm(kept, { recursive: true, force: true })
    }
  })
})
