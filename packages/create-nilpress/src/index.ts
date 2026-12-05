#!/usr/bin/env node
import { main } from './create.ts'

process.exitCode = await main(process.argv.slice(2), {
  cwd: process.cwd(),
  env: process.env,
  isTTY: process.stdin.isTTY === true && process.stdout.isTTY === true,
  stdout: process.stdout,
  stderr: process.stderr,
})
