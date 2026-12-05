/**
 * Type-checked with the admin's browser tsconfig (DOM, no Workers types): every export of
 * `@nilpress/core/shared` must compile here, so the shared entry never reaches a module that
 * names `D1Database` or another Workers global. Never bundled.
 */

import type {
  AdminBootstrap,
  AdminCollection,
  AdminDashboard,
  AdminField,
  AdminFieldKind,
  AdminForm,
  AdminSchema,
  Block,
  DashboardSubmission,
  EntryDocument,
  EntrySummary,
  FieldError,
  FieldKind,
  Inline,
  Labels,
  LocaleDates,
  LocaleStatus,
  Mark,
  Principal,
  RichTextDoc,
  User,
} from '@nilpress/core/shared'
import * as shared from '@nilpress/core/shared'

export type SharedTypes = [
  AdminBootstrap,
  AdminCollection,
  AdminDashboard,
  AdminField,
  AdminFieldKind,
  AdminForm,
  AdminSchema,
  Block,
  DashboardSubmission,
  EntryDocument,
  EntrySummary,
  FieldError,
  FieldKind,
  Inline,
  Labels,
  LocaleDates,
  LocaleStatus,
  Mark,
  Principal,
  RichTextDoc,
  User,
]

export const sharedValues = [
  shared.can,
  shared.foldText,
  shared.RICHTEXT_MAX_DEPTH,
  shared.RICHTEXT_MAX_NODES,
  shared.RICHTEXT_MAX_TEXT,
  shared.richTextToPlainText,
  shared.safeHref,
  shared.slugify,
  shared.summarize,
] as const
