/**
 * `@nilpress/core/shared`: the helpers and types the admin app shares with the server. It
 * imports nothing that imports `hono` or the site code, so a browser bundle can use it.
 */
export type {
  AdminBootstrap,
  AdminCollection,
  AdminField,
  AdminFieldKind,
  AdminForm,
  AdminSchema,
  Labels,
} from './admin/types'
export { CLIENT_KDF, checkPasswordPolicy, deriveClientKey } from './auth/client-kdf'
export { permissionIssue } from './auth/permission'
export { can, type Principal } from './auth/principal'
export type { User } from './auth/user'
export type {
  AdminDashboard,
  CollectionCounts,
  DashboardSubmission,
  EntryDocument,
  EntrySummary,
  LocaleDates,
  LocaleStatus,
} from './content/types'
export type { FieldError, FieldKind } from './fields/types'
export { safeHref } from './richtext/href'
export { richTextToPlainText } from './richtext/render'
export type { Block, Inline, Mark, RichTextDoc } from './richtext/types'
export { RICHTEXT_MAX_DEPTH, RICHTEXT_MAX_NODES, RICHTEXT_MAX_TEXT } from './richtext/validate'
export { summarize } from './util/summary'
export { foldText, slugify } from './util/text'
