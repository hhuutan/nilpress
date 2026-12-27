export type FieldKind =
  | 'text'
  | 'textarea'
  | 'richText'
  | 'number'
  | 'boolean'
  | 'date'
  | 'datetime'
  | 'select'
  | 'slug'
  | 'image'
  | 'images'
  | 'file'
  | 'relation'
  | 'json'
  | 'color'
  | 'group'

export interface FieldCommon {
  required?: boolean
  localized?: boolean
  searchable?: boolean
  /**
   * Anonymous API clients may filter on this field with a fast, indexed read. Only on shared,
   * top-level scalar fields of a collection (not a singleton). It costs about one more row
   * written per save.
   */
  filterable?: boolean
  label?: string | Record<string, string>
  /** Help text shown by the admin next to the field. */
  help?: string | Record<string, string>
  /** Theme options only: the value used while none is saved. Ignored elsewhere. */
  default?: unknown
}

export type TextField = FieldCommon & {
  kind: 'text'
  maxLength?: number
  /** A non-empty value must match. Reported as the `pattern` error code. */
  pattern?: RegExp
  /** How the admin edits the value: `'phone'` (set by `phone()`) asks for a phone keyboard. */
  format?: 'phone'
}
export type TextareaField = FieldCommon & { kind: 'textarea'; maxLength?: number }
export type RichTextField = FieldCommon & { kind: 'richText' }
export type NumberField = FieldCommon & {
  kind: 'number'
  integer?: boolean
  min?: number
  max?: number
}
export type BooleanField = FieldCommon & { kind: 'boolean' }
export type DateField = FieldCommon & { kind: 'date' }
export type DatetimeField = FieldCommon & { kind: 'datetime' }
export type SelectField = FieldCommon & {
  kind: 'select'
  options: readonly string[]
  /** Admin labels of the options, by value (a string, or locale → label); else the value. */
  optionLabels?: Record<string, string | Record<string, string>>
}
export type SlugField = FieldCommon & { kind: 'slug'; from?: string }
export type ImageField = FieldCommon & { kind: 'image' }
export type ImagesField = FieldCommon & { kind: 'images'; max?: number }
export type FileField = FieldCommon & { kind: 'file' }
export type RelationField = FieldCommon & { kind: 'relation'; to: string; many?: boolean }
export type JsonField = FieldCommon & { kind: 'json' }
/** A `#rrggbb` colour, stored lower-cased. */
export type ColorField = FieldCommon & { kind: 'color' }
export type GroupField = FieldCommon & { kind: 'group'; fields: Record<string, FieldDef> }

export type FieldDef =
  | TextField
  | TextareaField
  | RichTextField
  | NumberField
  | BooleanField
  | DateField
  | DatetimeField
  | SelectField
  | SlugField
  | ImageField
  | ImagesField
  | FileField
  | RelationField
  | JsonField
  | ColorField
  | GroupField

export interface FieldError {
  path: string
  code:
    | 'required'
    | 'type'
    | 'enum'
    | 'pattern'
    | 'max_length'
    | 'range'
    | 'unknown_field'
    | 'unknown_locale'
    | 'too_many'
    /** A rich text value is over `limits.richTextBytes` (its JSON, in one locale). */
    | 'too_large'
    /** A string holds U+0000 (NUL), which no text field accepts. */
    | 'invalid_character'
    /** Refused by an `entry.beforeSave` hook. */
    | 'rejected'
}
