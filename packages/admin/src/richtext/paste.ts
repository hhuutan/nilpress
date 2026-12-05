/**
 * Clean-up of pasted content before ProseMirror parses it through the schema (`schema.ts`).
 * The schema does the rest: unknown elements are unwrapped to their text, `<script>` and
 * `<style>` are ignored, `h1` becomes a heading and `h5`/`h6` the smallest one, images from
 * outside the media library are dropped, unsafe links lose their mark and Google Docs' `<b
 * style="font-weight:normal">` wrapper adds no bold.
 */

/** A Word list paragraph: `class="MsoListParagraph…"` or an `mso-list: l<n> level<m>` style. */
function wordListLevel(el: Element): number | null {
  if (el.tagName !== 'P') return null
  const style = el.getAttribute('style') ?? ''
  const isItem =
    /\bMsoListParagraph/.test(el.getAttribute('class') ?? '') || /mso-list:\s*l\d/i.test(style)
  if (!isItem) return null
  const level = /level(\d+)/i.exec(style)?.[1]
  return level === undefined ? 1 : Math.max(1, Number(level))
}

/**
 * Removes Word's list marker (the bullet or number it draws itself) from a list paragraph and
 * tells whether it was a number or a letter (`1.`, `a)`, `iv.`).
 */
function takeMarker(p: Element): boolean {
  let marker = ''
  // The marker sits between `<![if !supportLists]>` and `<![endif]>` (bogus comments in HTML).
  let inMarker = false
  for (const node of [...p.childNodes]) {
    if (node.nodeType === 8) {
      const data = (node as Comment).data
      if (/if\s+!supportLists/i.test(data)) inMarker = true
      else if (/endif/i.test(data)) inMarker = false
      node.remove()
      continue
    }
    if (inMarker) {
      marker += node.textContent ?? ''
      node.remove()
    }
  }
  for (const ignored of p.querySelectorAll('[style*="mso-list"]')) {
    if (!/mso-list:\s*ignore/i.test(ignored.getAttribute('style') ?? '')) continue
    marker += ignored.textContent ?? ''
    ignored.remove()
  }
  return /^[0-9a-z]{1,5}[.)]$/i.test(marker.replace(/\s| /g, ''))
}

/** Rebuilds Word's flat list paragraphs (`p.MsoListParagraph…`) as nested `ul`/`ol` lists. */
function wordLists(root: ParentNode): void {
  const doc = (root as Node).ownerDocument ?? document
  for (const parent of [root, ...root.querySelectorAll('*')]) {
    let stack: { level: number; list: Element }[] = []
    for (const node of [...parent.childNodes]) {
      // Whitespace between the paragraphs of one list keeps the list going.
      if (node.nodeType === 3 && (node.textContent ?? '').trim() === '') continue
      if (node.nodeType === 8) continue
      const level = node.nodeType === 1 ? wordListLevel(node as Element) : null
      if (level === null) {
        stack = []
        continue
      }
      const p = node as Element
      const ordered = takeMarker(p)
      while (stack.length > 0 && (stack[stack.length - 1] as { level: number }).level > level) {
        stack.pop()
      }
      let top = stack[stack.length - 1]
      if (top === undefined || top.level < level) {
        const list = doc.createElement(ordered ? 'ol' : 'ul')
        const lastItem = top?.list.lastElementChild
        if (lastItem !== null && lastItem !== undefined) lastItem.append(list)
        else p.before(list)
        top = { level, list }
        stack.push(top)
      }
      const li = doc.createElement('li')
      const para = doc.createElement('p')
      para.append(...p.childNodes)
      li.append(para)
      top.list.append(li)
      p.remove()
    }
  }
}

/** Pasted HTML, cleaned: Word lists rebuilt (and Word's stylesheet dropped), text in NFC. */
export function transformPastedHTML(html: string): string {
  if (!/mso-list|MsoListParagraph/i.test(html)) return html.normalize('NFC')
  const template = document.createElement('template')
  template.innerHTML = html
  // Word's stylesheet only defines its page and list styles, which the lists replace.
  for (const style of template.content.querySelectorAll('style')) style.remove()
  wordLists(template.content)
  return template.innerHTML.normalize('NFC')
}

/** Pasted plain text, in NFC. */
export function transformPastedText(text: string): string {
  return text.normalize('NFC')
}
