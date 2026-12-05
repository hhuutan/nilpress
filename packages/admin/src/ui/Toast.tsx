import { signal } from '@preact/signals'
import type { VNode } from 'preact'
import { t } from '../lib/i18n'
import { Button } from './Button'
import { Icon } from './Icon'

export type ToastItem = {
  id: number
  kind: 'success' | 'error'
  message: string
  action?: { label: string; run: () => void }
}

const SUCCESS_MS = 5000
const items = signal<ToastItem[]>([])
let nextId = 1

/** Shows a toast. Success toasts go away after a few seconds; errors stay until dismissed. */
export function showToast(toast: Omit<ToastItem, 'id'>): number {
  const id = nextId++
  items.value = [...items.value, { ...toast, id }]
  if (toast.kind === 'success') setTimeout(() => dismissToast(id), SUCCESS_MS)
  return id
}

/** Removes every toast (a signed-out screen, tests). */
export function clearToasts(): void {
  items.value = []
}

export function dismissToast(id: number): void {
  items.value = items.value.filter((i) => i.id !== id)
}

/**
 * The toast region: one per app. Success toasts go in a polite live region that stays mounted;
 * an error toast is its own `role="alert"`, so it is announced assertively when it appears.
 */
export function Toast(): VNode {
  const all = items.value
  return (
    <div class="toasts">
      <div class="toasts__group" role="status" aria-live="polite">
        {all.filter((i) => i.kind !== 'error').map((item) => row(item))}
      </div>
      {all.filter((i) => i.kind === 'error').map((item) => row(item))}
    </div>
  )
}

function row(item: ToastItem): VNode {
  return (
    <div
      key={item.id}
      class={`toast${item.kind === 'error' ? ' toast--error' : ''}`}
      role={item.kind === 'error' ? 'alert' : undefined}
    >
      <Icon name={item.kind === 'error' ? 'alert' : 'check'} />
      <span>{item.message}</span>
      {item.action !== undefined && (
        <Button
          onClick={() => {
            item.action?.run()
            dismissToast(item.id)
          }}
        >
          {item.action.label}
        </Button>
      )}
      <Button icon aria-label={t('action.dismiss')} onClick={() => dismissToast(item.id)}>
        <Icon name="x" />
      </Button>
    </div>
  )
}
