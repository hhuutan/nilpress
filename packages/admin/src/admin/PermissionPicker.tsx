import type { AdminCollection } from '@nilpress/core/shared'
import type { VNode } from 'preact'
import { useState } from 'preact/hooks'
import { label, t } from '../lib/i18n'
import { grammarError, holds, toggle } from '../lib/permissions'
import { schema } from '../lib/session'
import { Icon } from '../ui'

const ACTIONS = ['read', 'create', 'update', 'delete', 'publish'] as const
type Action = (typeof ACTIONS)[number]

const MEDIA = [
  ['media.read', 'roles.media.read'],
  ['media.upload', 'roles.media.upload'],
  ['media.update', 'roles.media.update'],
  ['media.delete', 'roles.media.delete'],
] as const
const SITE = [
  ['settings.manage', 'roles.site.settings'],
  ['users.manage', 'roles.site.users'],
  ['roles.manage', 'roles.site.roles'],
  ['audit.view', 'roles.site.audit'],
] as const

type Cell = { permission: string } | { na: string }

/** What a collection's cell for `action` is: a checkbox, or a dash with the reason. */
function cellOf(col: AdminCollection, action: Action): Cell {
  const permission = col.access[action]
  if (permission === 'public') return { na: t('roles.public_cell') }
  if (col.singleton && (action === 'create' || action === 'delete')) {
    return { na: t('roles.not_applicable') }
  }
  if (action === 'publish' && !col.drafts) return { na: t('roles.no_drafts') }
  return { permission }
}

function Check(props: {
  permission: string
  text: string
  value: string[]
  known: string[]
  disabled: boolean
  onChange: (next: string[]) => void
}): VNode {
  return (
    <label class="check">
      <input
        type="checkbox"
        checked={holds(props.value, props.permission)}
        disabled={props.disabled}
        onChange={(e) =>
          props.onChange(
            toggle(
              props.value,
              props.permission,
              (e.target as HTMLInputElement).checked,
              props.known,
            ),
          )
        }
      />
      <span>{props.text}</span>
    </label>
  )
}

/**
 * The permission picker: content as a matrix, other areas as checklists, and the resulting list
 * as chips under Advanced. A box is ticked when core's `can()` says the role holds it, so a
 * wildcard chip ticks what it grants and `*.read` never ticks a three-segment form permission.
 */
export function PermissionPicker(props: {
  value: string[]
  onChange: (next: string[]) => void
  disabled?: boolean
}): VNode {
  const { value, onChange } = props
  const disabled = props.disabled === true
  const loaded = schema.value
  const known = loaded?.permissions ?? []
  const collections = (loaded?.collections ?? []).filter((c) => c.builtin === null)
  const forms = loaded?.forms ?? []
  const [draft, setDraft] = useState('')
  const [draftError, setDraftError] = useState<string | null>(null)

  const shown = new Set<string>([...MEDIA, ...SITE].map(([p]) => p))
  for (const c of loaded?.collections ?? []) for (const a of Object.values(c.access)) shown.add(a)
  for (const f of forms) for (const a of Object.values(f.access)) shown.add(a)
  const plugins = known.filter((p) => !shown.has(p))

  const check = (permission: string, text: string) => (
    <Check
      key={permission}
      permission={permission}
      text={text}
      value={value}
      known={known}
      disabled={disabled}
      onChange={onChange}
    />
  )

  const commit = () => {
    const parts = draft
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean)
    if (parts.length === 0) {
      setDraftError(null)
      return
    }
    const bad = parts.find((p) => grammarError(p) !== null)
    if (bad !== undefined) {
      setDraftError(
        t(grammarError(bad) === 'max_length' ? 'roles.perm_long' : 'roles.perm_pattern'),
      )
      return
    }
    onChange([...value, ...parts.filter((p, i) => !value.includes(p) && parts.indexOf(p) === i)])
    setDraft('')
    setDraftError(null)
  }

  return (
    <>
      {collections.length > 0 && (
        <div class="perm-group">
          <h3 class="block-title">{t('roles.group_content')}</h3>
          <div class="perm-wrap">
            <table class="perm-table">
              <thead>
                <tr>
                  <th scope="col">{t('roles.collection')}</th>
                  {ACTIONS.map((a) => (
                    <th scope="col" key={a}>
                      {t(`roles.action.${a}`)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {collections.map((col) => (
                  <tr key={col.name}>
                    <th scope="row">{label(col.label)}</th>
                    {ACTIONS.map((a) => {
                      const cell = cellOf(col, a)
                      if ('na' in cell) {
                        return (
                          <td class="na" title={cell.na} key={a}>
                            —
                          </td>
                        )
                      }
                      return (
                        <td key={a}>
                          <label class="lbl">
                            <input
                              type="checkbox"
                              aria-label={t('roles.cell', {
                                name: label(col.label),
                                action: t(`roles.action.${a}`).toLocaleLowerCase(),
                              })}
                              checked={holds(value, cell.permission)}
                              disabled={disabled}
                              onChange={(e) =>
                                onChange(
                                  toggle(
                                    value,
                                    cell.permission,
                                    (e.target as HTMLInputElement).checked,
                                    known,
                                  ),
                                )
                              }
                            />
                          </label>
                        </td>
                      )
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <div class="perm-group">
        <h3 class="block-title">{t('roles.group_media')}</h3>
        <div class="perm-list">{MEDIA.map(([p, key]) => check(p, t(key)))}</div>
      </div>

      {forms.length > 0 && (
        <div class="perm-group">
          <h3 class="block-title">{t('roles.group_forms')}</h3>
          <div class="perm-list">
            {forms.flatMap((form) =>
              (['read', 'update', 'delete'] as const).map((a) =>
                check(form.access[a], t(`roles.form.${a}`, { name: label(form.label) })),
              ),
            )}
          </div>
        </div>
      )}

      <div class="perm-group">
        <h3 class="block-title">{t('roles.group_site')}</h3>
        <div class="perm-list">{SITE.map(([p, key]) => check(p, t(key)))}</div>
      </div>

      {plugins.length > 0 && (
        <div class="perm-group">
          <h3 class="block-title">{t('roles.group_plugins')}</h3>
          <div class="perm-list">{plugins.map((p) => check(p, p))}</div>
        </div>
      )}

      <div class="perm-group">
        <details class="disclose" open>
          <summary>
            {t('roles.advanced')} <span class="muted">{t('roles.advanced_sub')}</span>
            <Icon name="chevron-down" />
          </summary>
          <div class="disclose__body">
            <p class="hint">{t('roles.advanced_hint')}</p>
            {/* biome-ignore lint/a11y/useSemanticElements: a fieldset would break the chip layout */}
            <div class="chip-input" role="group" aria-label={t('roles.advanced_label')}>
              {value.map((p) => (
                <span class="tag tag--quiet mono" key={p}>
                  {p}
                  {!disabled && (
                    <button
                      type="button"
                      aria-label={t('roles.remove_perm', { permission: p })}
                      onClick={() => onChange(value.filter((x) => x !== p))}
                    >
                      <Icon name="x" small />
                    </button>
                  )}
                </span>
              ))}
              {!disabled && (
                <input
                  aria-label={t('roles.add_label')}
                  placeholder={t('roles.add_placeholder')}
                  value={draft}
                  aria-invalid={draftError !== null}
                  aria-describedby={draftError === null ? undefined : 'perm-err'}
                  onInput={(e) => setDraft((e.target as HTMLInputElement).value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ',') {
                      e.preventDefault()
                      commit()
                    }
                  }}
                  onBlur={commit}
                />
              )}
            </div>
            {draftError !== null && (
              <p class="err" id="perm-err">
                <Icon name="alert" small />
                <span>{draftError}</span>
              </p>
            )}
          </div>
        </details>
      </div>
    </>
  )
}
