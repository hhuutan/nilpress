#!/usr/bin/env node
// A stand-in for wrangler in the CLI tests (NILPRESS_WRANGLER_BIN). It never talks to Cloudflare.
//
// - FAKE_WRANGLER_LOG: a file; every call appends one JSON line
//   `{ argv, cwd, env, stdin, file? }` (`file` = `{ mode, text }` of the `--file` argument) (`env` keeps CI and the CLOUDFLARE_* / WRANGLER_* variables).
// - FAKE_WRANGLER_RESPONSES: a JSON file with an array of
//   `{ argv: string[], stdout?: string, stderr?: string, code?: number }`; the first entry whose
//   `argv` is a prefix of the call's arguments answers it. Without a match: exit 0, no output,
//   except for these two commands:
//   - `deploy` prints `Worker Startup Time: <FAKE_STARTUP_MS, default 12> ms` and a version id;
//   - `tail` writes the events of FAKE_TAIL_FILE (if set), then runs until SIGTERM. Once its
//     events are written and SIGTERM is handled, it POSTs to FAKE_TAIL_READY_URL (if set): a
//     signal sent before then would kill it before it logs its call or writes its events.
// Every log line also has the fake's `pid` and the `time` it started (ms, sub-ms precision).
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, readFileSync, statSync } from 'node:fs'

const argv = process.argv.slice(2)
const time = performance.timeOrigin + performance.now()

let stdin = ''
try {
  stdin = readFileSync(0, 'utf8')
} catch {
  stdin = ''
}

const env = {}
for (const [key, value] of Object.entries(process.env)) {
  if (key === 'CI' || key.startsWith('CLOUDFLARE_') || key.startsWith('WRANGLER_')) env[key] = value
}

const log = process.env.FAKE_WRANGLER_LOG
// For `--file <path>` calls, the file as it was when wrangler ran: its mode and text.
let file
const fileIndex = argv.indexOf('--file')
if (fileIndex >= 0 && existsSync(argv[fileIndex + 1])) {
  const path = argv[fileIndex + 1]
  file = { mode: statSync(path).mode & 0o777, text: readFileSync(path, 'utf8') }
}

if (log) {
  const line = { argv, cwd: process.cwd(), env, stdin, file, pid: process.pid, time }
  appendFileSync(log, `${JSON.stringify(line)}\n`)
}

const responsesFile = process.env.FAKE_WRANGLER_RESPONSES
const responses =
  responsesFile && existsSync(responsesFile) ? JSON.parse(readFileSync(responsesFile, 'utf8')) : []
const isPrefix = (prefix) => prefix.every((arg, i) => argv[i] === arg)
const response = responses.find((r) => isPrefix(r.argv ?? [])) ?? defaultResponse()

function defaultResponse() {
  if (argv[0] === 'deploy') {
    const startup = process.env.FAKE_STARTUP_MS ?? '12'
    return {
      stdout: `Total Upload: 412.00 KiB / gzip: 96.00 KiB\nWorker Startup Time: ${startup} ms\nUploaded example-co (3.21 sec)\nCurrent Version ID: ${randomUUID()}\n`,
    }
  }
  return {}
}

if (argv[0] === 'tail' && !responses.some((r) => isPrefix(r.argv ?? []))) {
  const events = process.env.FAKE_TAIL_FILE
  if (events) process.stdout.write(readFileSync(events, 'utf8'))
  // Like wrangler tail: runs until it is stopped.
  process.on('SIGTERM', () => process.exit(0))
  setInterval(() => {}, 60_000)
  const ready = process.env.FAKE_TAIL_READY_URL
  if (ready) {
    // A failed signal leaves the test waiting on it: say why, then go on like a tail.
    fetch(ready, { method: 'POST' }).catch((e) => process.stderr.write(`fake tail: ${e}\n`))
  }
}

if (response.stdout) process.stdout.write(response.stdout)
if (response.stderr) process.stderr.write(response.stderr)
process.exitCode = response.code ?? 0
