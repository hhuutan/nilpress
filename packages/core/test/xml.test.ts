import { describe, expect, it } from 'vitest'
import { xmlEscape } from '../src/util/xml'

describe('xmlEscape', () => {
  it('escapes markup and drops what XML cannot carry', () => {
    expect(xmlEscape(`a&b<c>d"e'f`)).toBe('a&amp;b&lt;c&gt;d&quot;e&apos;f')
    expect(xmlEscape('line\u000bbreak\u0000￾￿')).toBe('linebreak')
    expect(xmlEscape('tab\tnew\nline\r')).toBe('tab\tnew\nline\r')
    // A pair stays, a lone half goes.
    expect(xmlEscape('😀 \ud83d x \ude00')).toBe('😀  x ')
    expect(xmlEscape('<\u0001>')).toBe('&lt;&gt;')
  })

  it('returns a string with nothing to escape as it is', () => {
    const path = 'https://www.example.com/du-an/cải-tạo-bếp-1'
    expect(xmlEscape(path)).toBe(path)
    expect(xmlEscape('')).toBe('')
  })
})
