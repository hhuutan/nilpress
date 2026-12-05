import { describe, expect, it, vi } from 'vitest'
import { decodeField } from '../src/content/rows'
import { richText } from '../src/fields/builders'
import { expandMediaInHtml } from '../src/media/html'
import { collectMediaIds } from '../src/media/usage'
import { richTextToHtml, richTextToPlainText } from '../src/richtext/render'
import type { RichTextDoc } from '../src/richtext/types'
import { validateRichText } from '../src/richtext/validate'
import type { MediaRef } from '../src/site/theme'

const doc = {
  type: 'doc',
  content: [
    { type: 'heading', level: 2, content: [{ type: 'text', text: 'A & B' }] },
    {
      type: 'paragraph',
      content: [
        { type: 'text', text: 'go', marks: ['bold'], href: 'https://x.test/?a=1&b=2' },
        { type: 'text', text: 'bad', href: 'javascript:alert(1)' },
        { type: 'break' },
        { type: 'text', text: '<script>' },
      ],
    },
    {
      type: 'list',
      ordered: false,
      items: [[{ type: 'paragraph', content: [{ type: 'text', text: 'i' }] }]],
    },
    { type: 'image', mediaId: 'abc123def456', alt: 'x"y' },
  ],
} as const satisfies RichTextDoc
const wrap = (...content: unknown[]) => ({ type: 'doc', content })
const p = (...content: unknown[]) => ({ type: 'paragraph', content })
const t = (text: string) => ({ type: 'text', text })

describe('richTextToHtml', () => {
  it('renders and escapes', () => {
    expect(richTextToHtml(doc as RichTextDoc)).toBe(
      '<h2>A &amp; B</h2><p><a href="https://x.test/?a=1&amp;b=2"><strong>go</strong></a>bad<br>&lt;script&gt;</p><ul><li><p>i</p></li></ul><img data-np-media="abc123def456" alt="x&quot;y">',
    )
  })
  it('nests marks strong > em > code and renders other blocks', () => {
    const d = wrap(
      p({ type: 'text', text: 'x', marks: ['code', 'italic', 'bold'] }),
      { type: 'blockquote', content: [p(t('q'))] },
      { type: 'list', ordered: true, items: [[p(t('1'))], [p(t('2'))]] },
      { type: 'hr' },
      { type: 'image', mediaId: 'abc123def456' },
    ) as RichTextDoc
    expect(richTextToHtml(d)).toBe(
      '<p><strong><em><code>x</code></em></strong></p><blockquote><p>q</p></blockquote><ol><li><p>1</p></li><li><p>2</p></li></ol><hr><img data-np-media="abc123def456" alt="">',
    )
  })
  it('allows safe hrefs only and escapes quotes', () => {
    const link = (href: string) =>
      richTextToHtml(wrap(p({ type: 'text', text: 'a', href })) as RichTextDoc)
    expect(link('mailto:a@b.test')).toBe('<p><a href="mailto:a@b.test">a</a></p>')
    expect(link('tel:+1')).toBe('<p><a href="tel:+1">a</a></p>')
    expect(link('/x')).toBe('<p><a href="/x">a</a></p>')
    expect(link('//evil.test')).toBe('<p>a</p>')
    expect(link('data:text/html,x')).toBe('<p>a</p>')
    expect(link('/about?a=1')).toBe('<p><a href="/about?a=1">a</a></p>')
    expect(link('https://x.test/')).toBe('<p><a href="https://x.test/">a</a></p>')
    for (const bad of [
      '/\\evil.test',
      '/\t/evil.test',
      '/\n/evil.test',
      ' javascript:x',
      'JaVaScRiPt:x',
      '\u0001javascript:x',
    ]) {
      expect(link(bad)).toBe('<p>a</p>')
    }
    expect(link('/a"b\'c')).toBe('<p><a href="/a&quot;b&#39;c">a</a></p>')
  })
})

describe('expandMediaInHtml', () => {
  const ID = 'abc123def456'
  const ref: MediaRef = {
    url: '/media/abc123def456/w960.webp',
    width: 960,
    height: 480,
    alt: 'A "ref" <alt>',
    variants: [
      { width: 480, url: '/media/abc123def456/w480.webp' },
      { width: 960, url: '/media/abc123def456/w960.webp' },
    ],
  }
  const refs = new Map([[ID, ref]])
  const placeholder = (alt = '') => `<img data-np-media="${ID}" alt="${alt}">`

  it('expands a placeholder into a sized, lazy image with srcset', () => {
    expect(expandMediaInHtml(`<p>x</p>${placeholder()}`, refs)).toBe(
      '<p>x</p><img src="/media/abc123def456/w960.webp" ' +
        'srcset="/media/abc123def456/w480.webp 480w, /media/abc123def456/w960.webp 960w" ' +
        'sizes="100vw" width="960" height="480" alt="A &quot;ref&quot; &lt;alt&gt;" loading="lazy">',
    )
    expect(expandMediaInHtml(placeholder(), refs, { sizes: '50vw' })).toContain('sizes="50vw"')
  })

  it('keeps the escaped placeholder alt verbatim, else escapes the media alt once', () => {
    const html = richTextToHtml(wrap({ type: 'image', mediaId: ID, alt: 'a & "b"' }) as RichTextDoc)
    expect(expandMediaInHtml(html, refs)).toContain('alt="a &amp; &quot;b&quot;"')
    const evil = new Map([[ID, { ...ref, alt: '"><script>alert(1)</script>' }]])
    const out = expandMediaInHtml(placeholder(), evil)
    expect(out).toContain('alt="&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;"')
    expect(out).not.toContain('<script>')
  })

  it('escapes every URL', () => {
    const odd = new Map([[ID, { ...ref, url: '/m/a"b.webp', variants: [] }]])
    expect(expandMediaInHtml(placeholder(), odd)).toContain('src="/m/a&quot;b.webp"')
  })

  it('drops unknown ids and leaves non-matching tags alone', () => {
    expect(expandMediaInHtml(`<p>a</p><img data-np-media="zzzzzzzzzzzz" alt="x">`, refs)).toBe(
      '<p>a</p>',
    )
    const upper = '<img data-np-media="ABC123DEF456" alt="">'
    expect(expandMediaInHtml(upper, refs)).toBe(upper)
    const other = '<img src="/x.png" alt="">'
    expect(expandMediaInHtml(other, refs)).toBe(other)
  })

  it('expands 1000 placeholders', () => {
    const html = Array.from({ length: 1000 }, () => placeholder('x')).join('<br>')
    const out = expandMediaInHtml(html, refs)
    expect(out).not.toContain('data-np-media')
    expect(out.match(/<img /g)).toHaveLength(1000)
  })
})

describe('collectMediaIds', () => {
  it('reads the ids of a stored rich text from its HTML, without parsing its doc', () => {
    const nested = wrap(
      { type: 'image', mediaId: 'aaaaaaaaaaaa' },
      { type: 'blockquote', content: [{ type: 'image', mediaId: 'bbbbbbbbbbbb', alt: 'b' }] },
      { type: 'list', ordered: true, items: [[{ type: 'image', mediaId: 'cccccccccccc' }]] },
    ) as RichTextDoc
    const fields = { body: richText() }
    const fromDoc = new Set<string>()
    collectMediaIds(fields, { body: { doc: nested } }, fromDoc)
    expect([...fromDoc]).toEqual(['aaaaaaaaaaaa', 'bbbbbbbbbbbb', 'cccccccccccc'])

    const stored = decodeField('body', fields.body, {
      body: JSON.stringify(nested),
      body__html: richTextToHtml(nested),
    })
    const parse = vi.spyOn(JSON, 'parse')
    try {
      const fromHtml = new Set<string>()
      collectMediaIds(fields, { body: stored }, fromHtml)
      expect(fromHtml).toEqual(fromDoc)
      expect(parse).not.toHaveBeenCalled()
    } finally {
      parse.mockRestore()
    }
  })
})

describe('richTextToPlainText', () => {
  it('flattens', () => {
    expect(richTextToPlainText(doc as RichTextDoc)).toBe('A & B\ngobad\n<script>\ni')
  })
})

describe('validateRichText', () => {
  it('accepts a valid doc', () => {
    expect(validateRichText(doc)).toBe(true)
    expect(validateRichText({ type: 'doc', content: [] })).toBe(true)
  })
  it('rejects bad shapes', () => {
    expect(validateRichText(null)).toBe(false)
    expect(validateRichText('x')).toBe(false)
    expect(validateRichText({ type: 'doc' })).toBe(false)
    expect(validateRichText(wrap({ type: 'heading', level: 1, content: [] }))).toBe(false)
    expect(validateRichText(wrap({ type: 'heading', level: 5, content: [] }))).toBe(false)
    expect(validateRichText(wrap({ type: 'heading', level: 3, content: [] }))).toBe(true)
    expect(validateRichText(wrap({ type: 'script' }))).toBe(false)
    expect(validateRichText(wrap(p({ type: 'text', text: 1 })))).toBe(false)
    expect(validateRichText(wrap(p({ type: 'text', text: 'a', marks: ['underline'] })))).toBe(false)
    expect(validateRichText(wrap(p({ type: 'text', text: 'a', href: 5 })))).toBe(false)
    expect(validateRichText(wrap(p({ type: 'em' })))).toBe(false)
    expect(validateRichText(wrap({ type: 'list', ordered: 'no', items: [] }))).toBe(false)
    expect(validateRichText(wrap({ type: 'list', ordered: true, items: [p()] }))).toBe(false)
    expect(validateRichText(wrap({ type: 'list', ordered: true, items: [[{ type: 'x' }]] }))).toBe(
      false,
    )
    expect(validateRichText(wrap({ type: 'image', mediaId: 'short' }))).toBe(false)
    expect(validateRichText(wrap({ type: 'image', mediaId: 'abc123def456', alt: 3 }))).toBe(false)
    expect(validateRichText(wrap({ type: 'image', mediaId: 'abc123def456', alt: 'ok' }))).toBe(true)
  })
  it('enforces depth, node count and text size', () => {
    const nest = (n: number): unknown =>
      n === 0 ? p(t('x')) : { type: 'blockquote', content: [nest(n - 1)] }
    expect(validateRichText(wrap(nest(6)))).toBe(true)
    expect(validateRichText(wrap(nest(9)))).toBe(false)
    expect(validateRichText(wrap(...Array.from({ length: 2000 }, () => ({ type: 'hr' }))))).toBe(
      true,
    )
    expect(validateRichText(wrap(...Array.from({ length: 2001 }, () => ({ type: 'hr' }))))).toBe(
      false,
    )
    expect(validateRichText(wrap(p(t('a'.repeat(200000)))))).toBe(true)
    expect(validateRichText(wrap(p(t('a'.repeat(200001)))))).toBe(false)
    expect(validateRichText(wrap(p(t('a'.repeat(100000)), t('a'.repeat(100001)))))).toBe(false)
  })
})
