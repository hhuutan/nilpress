import type { AdminField } from '@nilpress/core/shared'
import type { VNode } from 'preact'
import { useEffect, useRef } from 'preact/hooks'
import { contrastWithWhite, HEX } from '../fields/contrast'
import { t } from '../lib/i18n'
import type { Values } from './editorModel'

/** The first `color` option: the sample shows the site in it. */
export function sampleColorField(fields: readonly AdminField[]): AdminField | undefined {
  return fields.find((f) => f.kind === 'color')
}

function valueIn(field: AdminField, values: Values, locale: string): unknown {
  return field.localized ? values.locales[locale]?.[field.name] : values.data[field.name]
}

/**
 * A small sample of the site in the theme's first color: the site name, the current tab's first
 * localized text option and two buttons. The color is set through the CSSOM
 * (`--sample-accent`), never a `style` attribute; an invalid color keeps the last valid one.
 */
export function ThemeSample(props: {
  fields: readonly AdminField[]
  values: Values
  locale: string
  siteName: string
}): VNode | null {
  const color = sampleColorField(props.fields)
  const ref = useRef<HTMLDivElement>(null)
  const last = useRef<string | null>(null)
  const raw = color === undefined ? undefined : valueIn(color, props.values, props.locale)
  const typed = typeof raw === 'string' && raw !== '' ? raw.toLowerCase() : null
  const fallback = typeof color?.default === 'string' ? color.default.toLowerCase() : null
  const wanted = typed ?? fallback
  const valid = wanted !== null && HEX.test(wanted)
  if (valid) last.current = wanted
  const shown = last.current

  useEffect(() => {
    const el = ref.current
    if (el === null || shown === null) return
    el.style.setProperty('--sample-accent', shown)
    el.style.setProperty(
      '--sample-accent-ink',
      contrastWithWhite(shown) >= 4.5 ? '#ffffff' : '#111111',
    )
  }, [shown])

  if (color === undefined) return null
  const text = props.fields.find((f) => f.localized && (f.kind === 'text' || f.kind === 'textarea'))
  const heading = text === undefined ? null : valueIn(text, props.values, props.locale)
  return (
    <div class="rail-block">
      <h2 class="rail-title">{t('theme.sample')}</h2>
      <div class="sample" ref={ref} role="img" aria-label={t('theme.sample_label')}>
        <div class="sample__bar">
          <span class="logo-sample">
            <i />
            {props.siteName}
          </span>
        </div>
        <div class="sample__hero">
          {typeof heading === 'string' && heading !== '' && <h3 lang={props.locale}>{heading}</h3>}
          <span class="sample__btn">{t('theme.sample_button')}</span>
          <span class="sample__link">{t('theme.sample_link')}</span>
        </div>
      </div>
      {!valid && typed !== null && <p class="sample-note">{t('theme.sample_last_valid')}</p>}
    </div>
  )
}
