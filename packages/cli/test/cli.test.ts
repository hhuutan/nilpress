import { describe, expect, it } from 'vitest'
import { runCli } from './helpers/project.ts'

const COMMANDS = [
  'dev',
  'build',
  'migrate generate',
  'migrate apply',
  'user create',
  'user set-password',
  'reindex',
  'paths reconcile',
  'counters recount',
  'cache purge',
  'backup',
  'restore',
  'theme eject',
  'deploy',
  'doctor',
  'bench',
]

describe('nilpress', () => {
  it('lists the commands with --help', async () => {
    const res = await runCli(['--help'], { cwd: process.cwd() })
    expect(res.code).toBe(0)
    expect(res.stdout).toContain('Usage: nilpress <command> [options]')
    for (const command of COMMANDS) expect(res.stdout).toMatch(new RegExp(`^  ${command}\\s`, 'm'))
  })

  it('exits with 2 and the help on an unknown command', async () => {
    const res = await runCli(['frobnicate'], { cwd: process.cwd() })
    expect(res.code).toBe(2)
    expect(res.stderr).toContain('Unknown command "frobnicate"')
    expect(res.stderr).toContain('Usage: nilpress <command> [options]')
  })

  it('exits with 2 on an unknown subcommand or without a command', async () => {
    expect((await runCli(['migrate'], { cwd: process.cwd() })).code).toBe(2)
    expect((await runCli(['migrate', 'sideways'], { cwd: process.cwd() })).code).toBe(2)
    const none = await runCli([], { cwd: process.cwd() })
    expect(none.code).toBe(2)
    expect(none.stderr).toContain('Usage: nilpress')
  })

  it('shows the help for a command with --help', async () => {
    const res = await runCli(['doctor', '--help'], { cwd: process.cwd() })
    expect(res.code).toBe(0)
    expect(res.stdout).toContain('nilpress doctor')
  })
})
