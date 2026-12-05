import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { anchorsOf, checkLinks, codeBlocks, linksOf } from '../docs-check.mjs'

const scratch = mkdtempSync(join(tmpdir(), 'nilpress-docs-check-'))
after(() => rmSync(scratch, { recursive: true, force: true }))

describe('anchorsOf', () => {
  test('makes GitHub-style anchors and numbers duplicates', () => {
    const md = "# Title\n## The free plan's `limit`\n## Same\n## Same\n```\n# not a heading\n```\n"
    assert.deepEqual([...anchorsOf(md)], ['title', 'the-free-plans-limit', 'same', 'same-1'])
  })
})

describe('linksOf', () => {
  test('ignores code spans and fenced blocks', () => {
    const md = 'See [a](a.md) and `[b](b.md)`.\n```\n[c](c.md)\n```\n[d](d.md#x)\n'
    assert.deepEqual(linksOf(md), [
      { target: 'a.md', line: 1 },
      { target: 'd.md#x', line: 5 },
    ])
  })
})

describe('codeBlocks', () => {
  test('finds ts and tsx blocks and honours the skip marker', () => {
    const md =
      '```ts\nconst a = 1\n```\n\n<!-- docs-check: skip -->\n\n```tsx\nconst b = 2\n```\n```sh\nls\n```\n'
    const blocks = codeBlocks(md)
    assert.equal(blocks.length, 2)
    assert.deepEqual(
      blocks.map((b) => [b.lang, b.skip]),
      [
        ['ts', false],
        ['tsx', true],
      ],
    )
  })
})

describe('checkLinks', () => {
  test('reports a missing file and a missing anchor, not external links', () => {
    mkdirSync(join(scratch, 'docs'), { recursive: true })
    writeFileSync(join(scratch, 'docs', 'b.md'), '# Real heading\n')
    const a = join(scratch, 'docs', 'a.md')
    writeFileSync(
      a,
      '[ok](b.md#real-heading) [no file](nope.md) [no anchor](b.md#nope) [web](https://example.com)\n',
    )
    const problems = checkLinks(a, scratch)
    assert.equal(problems.length, 2)
    assert.match(problems[0], /nope\.md/)
    assert.match(problems[1], /#nope/)
  })
})

describe('checkLinks on repository URLs', () => {
  test('resolves a blob/main URL like a relative link', () => {
    mkdirSync(join(scratch, 'repo', 'docs'), { recursive: true })
    mkdirSync(join(scratch, 'repo', 'packages', 'x'), { recursive: true })
    writeFileSync(join(scratch, 'repo', 'docs', 'cli.md'), '# CLI\n\n## Migrations\n')
    const base = 'https://github.com/hhuutan/nilpress/blob/main'
    const bad = join(scratch, 'repo', 'packages', 'x', 'README.md')
    writeFileSync(bad, `[x](${base}/docs/cli.md#nope) [y](${base}/docs/gone.md)\n`)
    const problems = checkLinks(bad, join(scratch, 'repo'))
    assert.equal(problems.length, 2)
    assert.match(problems[0], /#nope/)
    assert.match(problems[1], /gone\.md/)
    const good = join(scratch, 'repo', 'packages', 'x', 'GOOD.md')
    writeFileSync(good, `[x](${base}/docs/cli.md#migrations)\n`)
    assert.deepEqual(checkLinks(good, join(scratch, 'repo')), [])
  })
})
