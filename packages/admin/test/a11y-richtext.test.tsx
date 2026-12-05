import { cleanup, render, screen, waitFor } from '@testing-library/preact'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RichTextField } from '../src/fields'
import { setLocale } from '../src/lib/i18n'

// The editor chunk can not be fetched (a flaky network).
vi.mock('../src/richtext/Editor', () => {
  throw new Error('chunk failed')
})

afterEach(() => cleanup())

describe('RichTextField failed load', () => {
  it('stops claiming to be busy, offers a retry and keeps the alert', async () => {
    await setLocale('en')
    render(
      <RichTextField
        field={{
          name: 'story',
          kind: 'richText',
          label: 'Story',
          help: null,
          required: false,
          localized: false,
          constraints: {},
        }}
        value={undefined}
        onChange={() => undefined}
        error={null}
        disabled={false}
        locale="en"
        ctx={{} as never}
      />,
    )
    expect(document.querySelector('.rt[aria-busy="true"]')).not.toBeNull()
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('Try again')
    await waitFor(() => expect(document.querySelector('[aria-busy="true"]')).toBeNull())
  })
})
