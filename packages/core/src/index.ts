export const VERSION = '0.1.0-beta.1'

export {
  adminHeaders,
  adminHeadersFile,
} from './admin/shell'
export type {
  AdminBootstrap,
  AdminCollection,
  AdminField,
  AdminFieldKind,
  AdminForm,
  AdminSchema,
  Labels,
} from './admin/types'
export type { StartSession } from './api/auth-routes'
export { csrfGuard } from './api/csrf'
export { ApiError, type ApiErrorCode, errorResponse } from './api/errors'
export { requirePermission } from './api/permissions'
export { type CreateAppOptions, createApp, type NilpressAppEnv, type NilpressEnv } from './app'
export { type AuditEntry, AuditStore, pruneAuditLog } from './audit/audit'
export {
  buildCreateUserStatements,
  buildSetPasswordStatements,
  cleanupExpired,
} from './auth/bootstrap'
export { CLIENT_KDF, checkPasswordPolicy, deriveClientKey } from './auth/client-kdf'
export type { AuthConfig } from './auth/config'
export { ChallengeStore, type Passkey, PasskeyStore } from './auth/passkeys'
export { type Credential, checkVerifier, makeVerifier } from './auth/password'
export { permissionIssue } from './auth/permission'
export { ANONYMOUS, can, type Principal } from './auth/principal'
export type { AuthProvider } from './auth/provider'
export { createPrincipalResolver } from './auth/resolver'
export { BUILTIN_ROLES, type Role, RoleStore } from './auth/roles'
export { systemSchema } from './auth/schema'
export { SESSION_COOKIE, SessionStore } from './auth/sessions'
export { ipKey, LoginThrottle, type ThrottleOptions, type ThrottleState } from './auth/throttle'
export { type ApiToken, TokenStore } from './auth/tokens'
export { type User, UserStore } from './auth/users'
export { WebAuthnError } from './auth/webauthn/verify'
export {
  type AccessAction,
  type CollectionDef,
  type CollectionInput,
  defineCollection,
  defineConfig,
  defineSingleton,
  type NilpressConfigInput,
  type RoutePath,
} from './content/define'
export { ContentRepo, type ContentRepoOptions } from './content/repo'
export type { ViewRef } from './content/repo-read'
export {
  ConfigError,
  type ResolvedCollection,
  type ResolvedConfig,
  resolveConfig,
} from './content/resolve'
export {
  type AdminDashboard,
  type CollectionCounts,
  type ContentEvent,
  type DashboardSubmission,
  type EntryDocument,
  type EntryInput,
  type EntrySummary,
  type EntryView,
  type ListQuery,
  type LocaleDates,
  type LocaleStatus,
  RepoError,
  type RepoErrorCode,
  type SummaryQuery,
} from './content/types'
export { HookBus } from './events/bus'
export type { BeforeSaveEvent, DomainEvent, HookContext } from './events/types'
export {
  boolean,
  color,
  date,
  datetime,
  file,
  group,
  image,
  images,
  json,
  number,
  relation,
  richText,
  select,
  slug,
  text,
  textarea,
} from './fields/builders'
export type {
  BooleanField,
  ColorField,
  DateField,
  DatetimeField,
  FieldCommon,
  FieldDef,
  FieldError,
  FieldKind,
  FileField,
  GroupField,
  ImageField,
  ImagesField,
  JsonField,
  NumberField,
  RelationField,
  RichTextField,
  SelectField,
  SlugField,
  TextareaField,
  TextField,
} from './fields/types'
export type { StoredAttachment } from './forms/attachments'
export { FORMS_CLIENT_SOURCE } from './forms/client-script'
export { toCsv } from './forms/csv'
export {
  type AttachmentsField,
  attachments,
  defineForm,
  type FormAction,
  type FormDef,
  type FormFieldDef,
  type FormInput,
  phone,
  type ResolvedForm,
} from './forms/define'
export { type Submission, type SubmissionQuery, SubmissionStore } from './forms/store'
export { expandMediaInHtml } from './media/html'
export type { MediaFile } from './media/resolver'
export { sniffType } from './media/sniff'
export { type MediaItem, MediaStore, toMediaItem, toMediaRef } from './media/store'
export { definePlugin, HookRejection, type Plugin, type PluginDef } from './plugins/define'
export { safeHref } from './richtext/href'
export { richTextToHtml, richTextToPlainText } from './richtext/render'
export type { Block, Inline, Mark, RichTextDoc } from './richtext/types'
export {
  RICHTEXT_MAX_DEPTH,
  RICHTEXT_MAX_NODES,
  RICHTEXT_MAX_TEXT,
  validateRichText,
} from './richtext/validate'
export { type CleanupTarget, cleanupStatements } from './schema/cleanup'
export { ddlFor } from './schema/ddl'
export { diffSnapshots, type MigrationPlan, renderMigration } from './schema/diff'
export {
  allTablesFor,
  type ColumnSpec,
  type IndexSpec,
  schemaFor,
  type TableSpec,
} from './schema/model'
export {
  type FieldMove,
  planRenames,
  type RenamePlan,
  type Renames,
  UPGRADE_PROBLEM,
} from './schema/renames'
export {
  type SchemaSnapshot,
  type SchemaSnapshotV1,
  type SnapshotCollection,
  type SnapshotTable,
  snapshotFor,
  toSnapshot,
  upgradeSnapshot,
} from './schema/snapshot'

export { cacheKey, type KeptParams } from './site/cache'
export type { CacheConfigInput, SiteConfigInput } from './site/config'
export { extendTheme, type ThemeOverrides } from './site/extend-theme'
export { jsonLd } from './site/jsonld'
export { DataLoader } from './site/loader'
export { PathIndex } from './site/paths'
export {
  cloudflarePurgeClient,
  type PurgeClient,
  type PurgeFailure,
  type PurgeResult,
  PurgeService,
} from './site/purge'
export { type Redirect, type RedirectCode, RedirectStore } from './site/redirects'
export { buildRouteTable, matchRoute, type RouteDef, type RouteMatch, urlFor } from './site/router'
export type { SeoInput } from './site/seo'
export { SITE_SINGLETON } from './site/settings'
export {
  defineTheme,
  type FormRenderInfo,
  FREE_FALLBACK_LIST_MAX_PAGE,
  FREE_LIST_MAX_PAGE,
  type HeadState,
  type ImgOptions,
  type MediaRef,
  type RenderContext,
  type Theme,
  type ThemeData,
  type ThemeDef,
  type ThemeRoute,
} from './site/theme'
export type { ThemeOption } from './site/theme-options'
export {
  BENCH_BYPASS_HEADER,
  BENCH_HEADER,
  benchMarker,
  ENDPOINT_CLASSES,
  type EndpointClass,
  type EndpointClassId,
  FREE_CONTRACT,
  FREE_D1_DAILY,
} from './system/contract'
export {
  AUX_DATABASE_MISSING,
  type Databases,
  databasesFor,
  isAuxTable,
  type TableDb,
} from './system/databases'
export { PLATFORM_LIMITS, type PlatformLimits } from './system/limits'
export { createScheduledHandler } from './system/scheduled'
export {
  DEFAULT_WARM_UP_PASSES,
  type WarmUpReport,
  type WarmUpStep,
} from './system/warm-up'
export { createWorker, warmUpOf } from './system/worker'

export { summarize } from './util/summary'
export { foldText, slugify } from './util/text'
