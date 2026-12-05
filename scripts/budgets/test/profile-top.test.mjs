import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { topBySelfTime } from '../profile-top.mjs'

const root = resolve(fileURLToPath(new URL('../../..', import.meta.url)))
const frame = (functionName, url, lineNumber) => ({
  functionName,
  url,
  lineNumber,
  columnNumber: 0,
})

describe('profile-top', () => {
  test('ranks functions by self time, grouped across call paths, with file and line', () => {
    const xmlTs = pathToFileURL(`${root}/packages/core/src/util/xml.ts`).href
    const profile = {
      nodes: [
        { id: 1, callFrame: frame('(root)', '', -1) },
        { id: 2, callFrame: frame('render', 'file:///elsewhere/render.js', 9) },
        { id: 3, callFrame: frame('xmlEscape', xmlTs, 23) },
        // The same function reached by another path.
        { id: 4, callFrame: frame('xmlEscape', xmlTs, 23) },
        { id: 5, callFrame: frame('', '', -1) },
      ],
      startTime: 0,
      endTime: 10_000,
      // Sample i lasts until sample i + 1: 2 ms in render, 3 + 4 ms in xmlEscape, 1 ms anonymous.
      samples: [2, 3, 4, 5, 2],
      timeDeltas: [0, 2000, 3000, 4000, 1000],
    }
    const { totalMs, functions } = topBySelfTime(profile, 2)
    assert.equal(totalMs, 10)
    assert.deepEqual(functions, [
      { name: 'xmlEscape', where: 'packages/core/src/util/xml.ts:24', selfMs: 7, share: 0.7 },
      { name: 'render', where: '/elsewhere/render.js:10', selfMs: 2, share: 0.2 },
    ])
  })
})
