import { slugify } from '@nilpress/core/shared'
import { t } from '../lib/i18n'
import { nfc } from '../lib/text'
import { Button, Field, Icon } from '../ui'
import { hintOf, labelOf, useComposing } from './common'
import type { WidgetProps } from './registry'

/**
 * The slug: follows its source field while the entry has no stored slug (FieldRenderer does the
 * following). Typing sets the raw text; it is sanitized on blur and on compositionend only.
 */
export function SlugWidget(props: WidgetProps) {
  const { field, value, onChange, error, disabled, ctx } = props
  const text = typeof value === 'string' ? value : ''
  const edit = (raw: string) => {
    ctx.markManual(field.name)
    onChange(nfc(raw))
  }
  const clean = (raw: string) => {
    const slug = slugify(nfc(raw))
    // Tabbing through an untouched slug must not stop it following its source.
    if (slug === text && raw === text) return
    ctx.markManual(field.name)
    if (slug !== text) onChange(slug)
  }
  const { shown, handlers } = useComposing(text, edit, clean)
  return (
    <Field
      label={labelOf(field)}
      required={field.required}
      note={t('slug.note')}
      hint={hintOf(field) ?? t('slug.hint')}
      error={error}
    >
      {({ id, describedBy, invalid }) => (
        <div class="affix">
          {ctx.slugPrefix !== undefined && <span class="affix__pre">{ctx.slugPrefix}</span>}
          <input
            class="input input--mono"
            id={id}
            value={shown}
            spellcheck={false}
            autocomplete="off"
            disabled={disabled}
            aria-invalid={invalid ? 'true' : undefined}
            aria-describedby={describedBy}
            {...handlers}
            onBlur={(e) => clean(e.currentTarget.value)}
          />
          {field.from !== undefined && (
            <Button
              title={t('slug.regenerate_title')}
              disabled={disabled}
              onClick={() => ctx.regenerate(field.name)}
            >
              <Icon name="refresh" />
              <span class="hide-sm">{t('slug.regenerate')}</span>
            </Button>
          )}
        </div>
      )}
    </Field>
  )
}
