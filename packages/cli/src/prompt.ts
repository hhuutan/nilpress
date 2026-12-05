import { createInterface } from 'node:readline'

/** A readable stdin; a TTY one has `isTTY` and `setRawMode`. */
export type PromptInput = NodeJS.ReadableStream & {
  isTTY?: boolean
  setRawMode?: (mode: boolean) => unknown
}

export interface PromptIo {
  stdin: PromptInput
  /** Prompts go to stderr, so stdout stays clean for output. */
  stderr: { write(chunk: string): unknown }
}

export class PromptError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PromptError'
  }
}

function requireTty(io: PromptIo, what: string): void {
  if (!io.stdin.isTTY) {
    throw new PromptError(`Cannot ask for ${what}: stdin is not a terminal.`)
  }
}

/** Asks a yes/no question; only `y` or `yes` (any case) is a yes. Needs a terminal. */
export async function confirm(question: string, io: PromptIo): Promise<boolean> {
  requireTty(io, 'confirmation')
  return /^y(es)?$/i.test(await askLine(`${question} [y/N] `, io))
}

/** Asks for one line of visible input (trimmed). Needs a terminal; end of input is `''`. */
export async function askLine(prompt: string, io: PromptIo): Promise<string> {
  requireTty(io, 'an answer')
  io.stderr.write(prompt)
  const rl = createInterface({ input: io.stdin, terminal: false })
  try {
    // Ctrl-D (end of input) without an answer is an empty answer, not a hang.
    const line = await new Promise<string>((done) => {
      rl.once('line', done)
      rl.once('close', () => done(''))
    })
    return line.trim()
  } finally {
    rl.close()
  }
}

/** Reads a line without echoing it (passwords). Needs a terminal; Ctrl-C cancels. */
export async function hiddenInput(prompt: string, io: PromptIo): Promise<string> {
  requireTty(io, 'a hidden input')
  const input = io.stdin
  const setRawMode = input.setRawMode
  if (typeof setRawMode !== 'function') {
    throw new PromptError('Cannot ask for a hidden input: stdin is not a terminal.')
  }
  io.stderr.write(prompt)
  return new Promise((done, fail) => {
    let value = ''
    const finish = () => {
      input.removeListener('data', onData)
      setRawMode.call(input, false)
      input.pause()
      io.stderr.write('\n')
    }
    const onData = (chunk: Buffer | string) => {
      const text = String(chunk)
      // Escape sequences (arrow keys, …) are not part of a password.
      if (text.startsWith('\u001b')) return
      for (const ch of text) {
        if (ch === '\r' || ch === '\n') {
          finish()
          done(value)
          return
        }
        if (ch === '\u0003' || (ch === '\u0004' && value === '')) {
          finish()
          fail(new PromptError('Input cancelled.'))
          return
        }
        if (ch === '\u007f' || ch === '\b') value = [...value].slice(0, -1).join('')
        else if (ch >= ' ') value += ch
      }
    }
    setRawMode.call(input, true)
    input.setEncoding('utf8')
    input.on('data', onData)
    input.resume()
  })
}

/** Reads stdin to its end (`--password-stdin`). The text is returned as is. */
export async function readStdin(stdin: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}
