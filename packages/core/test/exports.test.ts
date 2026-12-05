import { describe, expect, expectTypeOf, it } from 'vitest'
import type {
  AttachmentsField,
  BeforeSaveEvent,
  DomainEvent,
  FormFieldDef,
  HookContext,
  MediaFile,
  MediaItem,
  Plugin,
  PluginDef,
  ThemeOption,
} from '../src/index'
import * as core from '../src/index'

// Type-only usage: this fails to typecheck when one of the types stops being exported.
type ExportedTypes = [
  AttachmentsField,
  BeforeSaveEvent,
  DomainEvent,
  FormFieldDef,
  HookContext,
  MediaFile,
  MediaItem,
  Plugin,
  PluginDef,
  ThemeOption,
]

describe('public exports', () => {
  it('exports the types', () => {
    expectTypeOf<ExportedTypes>().not.toBeAny()
  })

  it('exports the plugin, form, media, audit and schema API', () => {
    const names = [
      'definePlugin',
      'HookRejection',
      'HookBus',
      'requirePermission',
      'color',
      'defineForm',
      'phone',
      'attachments',
      'MediaStore',
      'toMediaRef',
      'toMediaItem',
      'expandMediaInHtml',
      'sniffType',
      'SubmissionStore',
      'toCsv',
      'FORMS_CLIENT_SOURCE',
      'AuditStore',
      'pruneAuditLog',
      'allTablesFor',
      'ddlFor',
    ]
    for (const name of names) expect(core, name).toHaveProperty(name)
    for (const name of names) expect((core as Record<string, unknown>)[name], name).toBeDefined()
  })
})
