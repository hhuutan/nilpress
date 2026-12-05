import { effect } from '@preact/signals'
import type { Node as PMNode } from 'prosemirror-model'
import type { NodeView } from 'prosemirror-view'
import { t } from '../lib/i18n'
import type { MediaIndex, MediaItem } from '../media/mediaIndex'

/** What an image in the editor can ask of the editor: its tools act on the node at `pos`. */
export type ImageHost = {
  index: MediaIndex
  editable: () => boolean
  /** The content language being edited. */
  locale: () => string
  onAlt: (pos: number) => void
  onReplace: (pos: number) => void
  onRemove: (pos: number) => void
}

/** The variant to show in the editor: the smallest one at least 960px wide, else the largest. */
function previewOf(item: MediaItem): { url: string; width: number | null; height: number | null } {
  const sorted = [...item.variants].sort((a, b) => a.width - b.width)
  const v = sorted.find((x) => x.width >= 960) ?? sorted[sorted.length - 1]
  return v === undefined
    ? { url: item.url, width: item.width, height: item.height }
    : { url: v.url, width: v.width, height: v.height }
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (cls !== '') node.className = cls
  if (text !== undefined) node.textContent = text
  return node
}

function iconSvg(name: string): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('class', 'i')
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('focusable', 'false')
  const use = document.createElementNS(ns, 'use')
  use.setAttribute('href', `#i-${name}`)
  svg.append(use)
  return svg
}

/**
 * A block image in the editor: the photo from the media index, its alt text as a caption and,
 * when selected, the Alt text / Replace / Remove tools (screen 6).
 */
export class ImageView implements NodeView {
  dom: HTMLElement
  private node: PMNode
  private pic: HTMLElement
  private readonly caption: HTMLElement
  private readonly tools: HTMLElement
  private stop: () => void = () => {}

  constructor(
    node: PMNode,
    private readonly getPos: () => number | undefined,
    private readonly host: ImageHost,
  ) {
    this.node = node
    this.dom = el('figure', 'rt-img')
    this.dom.contentEditable = 'false'
    this.pic = el('span', 'rt-img__pic rt-img__pic--none')
    this.tools = el('div', 'rt-img__tools')
    this.tools.setAttribute('role', 'toolbar')
    this.tools.setAttribute('aria-label', t('rt.image_tools'))
    const button = (label: string, act: (pos: number) => void, icon?: string) => {
      const b = el('button', icon === undefined ? 'btn' : 'btn btn--icon')
      b.type = 'button'
      if (icon === undefined) b.textContent = label
      else {
        b.setAttribute('aria-label', label)
        b.append(iconSvg(icon))
      }
      // Keep the image selected (and its tools shown) while the button is pressed.
      b.addEventListener('mousedown', (e) => e.preventDefault())
      b.addEventListener('click', (e) => {
        e.preventDefault()
        const pos = this.getPos()
        if (pos !== undefined && this.host.editable()) act(pos)
      })
      return b
    }
    this.tools.append(
      button(t('rt.alt_text'), host.onAlt),
      button(t('rt.replace_image'), host.onReplace),
      button(t('rt.remove_image'), host.onRemove, 'trash'),
    )
    this.caption = el('figcaption', '')
    this.dom.append(this.pic, this.tools, this.caption)
    this.render()
  }

  private render(): void {
    this.stop()
    const id = this.node.attrs.mediaId as string
    this.host.index.ensure([id])
    this.stop = effect(() => {
      const item = this.host.index.items.value[id]
      const gone = this.host.index.missing.value.has(id)
      this.showPicture(item, gone)
      this.showCaption(item)
    })
  }

  /** The alt text of this copy of the image, else the photo's own (what the site shows). */
  private showCaption(item: MediaItem | undefined): void {
    const own = ((this.node.attrs.alt as string | null) ?? '').trim()
    const alt = own !== '' ? own : (item?.alt[this.host.locale()] ?? '').trim()
    this.caption.replaceChildren()
    if (alt === '') {
      this.caption.className = 'warn'
      this.caption.append(iconSvg('alert'), t('rt.no_alt'))
    } else {
      this.caption.className = ''
      this.caption.append(el('span', 'muted', t('rt.alt_caption')), ` ${alt}`)
    }
  }

  private showPicture(item: MediaItem | undefined, gone: boolean): void {
    if (item === undefined || item.kind !== 'image') {
      const pic = el('span', 'rt-img__pic rt-img__pic--none')
      pic.append(iconSvg('image'), el('span', '', t(gone ? 'media.unavailable' : 'common.loading')))
      this.pic.replaceWith(pic)
      this.pic = pic
      return
    }
    const preview = previewOf(item)
    const img = el('img', 'rt-img__pic')
    img.src = preview.url
    // The caption below carries the alt text.
    img.alt = ''
    img.decoding = 'async'
    if (preview.width !== null) img.width = preview.width
    if (preview.height !== null) img.height = preview.height
    this.pic.replaceWith(img)
    this.pic = img
  }

  update(node: PMNode): boolean {
    if (node.type !== this.node.type) return false
    this.node = node
    this.render()
    return true
  }

  selectNode(): void {
    this.dom.classList.add('is-selected')
  }

  deselectNode(): void {
    this.dom.classList.remove('is-selected')
  }

  /** The tools handle their own events. */
  stopEvent(event: Event): boolean {
    return event.target instanceof Node && this.tools.contains(event.target)
  }

  ignoreMutation(): boolean {
    return true
  }

  destroy(): void {
    this.stop()
  }
}
