import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { confirm, hiddenInput, readStdin } from '../src/prompt.ts'

function tty() {
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    raw: false,
    setRawMode(mode: boolean) {
      stdin.raw = mode
      return stdin
    },
  })
  let out = ''
  const stderr = { write: (s: string) => (out += s) }
  return { stdin, stderr, output: () => out }
}

describe('prompts', () => {
  it('reads a hidden input without echoing it', async () => {
    const t = tty()
    const answer = hiddenInput('Password: ', { stdin: t.stdin, stderr: t.stderr })
    t.stdin.write('se')
    t.stdin.write('cx\u007fret\r')
    expect(await answer).toBe('secret')
    expect(t.output()).toContain('Password: ')
    expect(t.output()).not.toContain('se')
    expect(t.stdin.raw).toBe(false)
  })

  it('rejects a hidden input on Ctrl-C', async () => {
    const t = tty()
    const answer = hiddenInput('Password: ', { stdin: t.stdin, stderr: t.stderr })
    t.stdin.write('\u0003')
    await expect(answer).rejects.toThrow(/cancelled/)
  })

  it('answers no when the input ends without an answer', async () => {
    const t = tty()
    const answer = confirm('Go on?', { stdin: t.stdin, stderr: t.stderr })
    t.stdin.end()
    expect(await answer).toBe(false)
  })

  it('refuses to prompt without a terminal', async () => {
    const stdin = new PassThrough()
    const stderr = { write: () => true }
    await expect(hiddenInput('Password: ', { stdin, stderr })).rejects.toThrow(/terminal/)
    await expect(confirm('Continue?', { stdin, stderr })).rejects.toThrow(/terminal/)
  })

  it('confirms with y or yes', async () => {
    for (const [typed, expected] of [
      ['y\n', true],
      ['YES\n', true],
      ['n\n', false],
      ['\n', false],
    ] as const) {
      const t = tty()
      const answer = confirm('Continue?', { stdin: t.stdin, stderr: t.stderr })
      t.stdin.write(typed)
      expect(await answer).toBe(expected)
      expect(t.output()).toContain('Continue? [y/N] ')
    }
  })

  it('reads stdin to the end', async () => {
    const stdin = new PassThrough()
    const text = readStdin(stdin)
    stdin.write('pass')
    stdin.end('word\n')
    expect(await text).toBe('password\n')
  })
})
