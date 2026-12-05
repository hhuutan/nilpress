#!/usr/bin/env node
/**
 * The hottest functions of a V8 CPU profile, by self time, with their file and line.
 *
 *   node scripts/budgets/profile-top.mjs cpu-proxy.cpuprofile [--top 25]
 *
 * Reads a `.cpuprofile` (what `node --cpu-prof` and `cpu-proxy.mjs --profile` write). Each
 * sample's time is the gap to the next sample, charged to the function on top of the stack;
 * the functions are grouped by name, file and line across call paths.
 */
import { readFile } from 'node:fs/promises'
import { relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)))

/**
 * @typedef {{ functionName: string, url: string, lineNumber: number, columnNumber: number }} CallFrame
 * @typedef {{ nodes: { id: number, callFrame: CallFrame }[], startTime: number, endTime: number,
 *   samples: number[], timeDeltas: number[] }} CpuProfile
 * @typedef {{ name: string, where: string, selfMs: number, share: number }} HotFunction
 */

/** `url:line` of a call frame (line from 1), the path relative to the repository when inside. */
function whereOf({ url, lineNumber }) {
  if (url === '') return ''
  const path = url.startsWith('file://') ? fileURLToPath(url) : url
  const shown = path.startsWith(`${root}/`) ? relative(root, path) : path
  return lineNumber >= 0 ? `${shown}:${lineNumber + 1}` : shown
}

/**
 * The `top` functions of `profile` by self time, hottest first.
 * @param {CpuProfile} profile
 * @param {number} top
 * @returns {{ totalMs: number, functions: HotFunction[] }}
 */
export function topBySelfTime(profile, top) {
  const frames = new Map(profile.nodes.map((n) => [n.id, n.callFrame]))
  /** @type {Map<string, HotFunction>} */
  const byFunction = new Map()
  const { samples, timeDeltas } = profile
  let totalUs = 0
  for (let i = 0; i < samples.length; i++) {
    // timeDeltas[i] is the gap before sample i, so sample i lasts until sample i + 1.
    const us = i + 1 < samples.length ? timeDeltas[i + 1] : 0
    const frame = frames.get(samples[i])
    if (frame === undefined || us <= 0) continue
    totalUs += us
    const name = frame.functionName === '' ? '(anonymous)' : frame.functionName
    const where = whereOf(frame)
    const key = `${name}\n${where}`
    const hot = byFunction.get(key) ?? { name, where, selfMs: 0, share: 0 }
    hot.selfMs += us / 1000
    byFunction.set(key, hot)
  }
  const functions = [...byFunction.values()]
    .sort((a, b) => b.selfMs - a.selfMs)
    .slice(0, top)
    .map((f) => ({ ...f, share: totalUs === 0 ? 0 : f.selfMs / (totalUs / 1000) }))
  return { totalMs: totalUs / 1000, functions }
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { top: { type: 'string', default: '25' } },
  })
  const top = Number(values.top)
  if (positionals.length !== 1 || !Number.isInteger(top) || top < 1) {
    console.error('usage: node scripts/budgets/profile-top.mjs <file.cpuprofile> [--top 25]')
    process.exitCode = 2
    return
  }
  const profile = JSON.parse(await readFile(resolve(positionals[0]), 'utf8'))
  const { totalMs, functions } = topBySelfTime(profile, top)
  console.log(`${totalMs.toFixed(1)} ms sampled; top ${functions.length} by self time`)
  console.log(`${'self ms'.padStart(9)}  ${'share'.padStart(6)}  function  (file:line)`)
  for (const f of functions) {
    const share = `${(f.share * 100).toFixed(1)}%`
    console.log(
      `${f.selfMs.toFixed(1).padStart(9)}  ${share.padStart(6)}  ${f.name}${f.where === '' ? '' : `  (${f.where})`}`,
    )
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main()
}
