import type {
  BooleanField,
  ColorField,
  DateField,
  DatetimeField,
  FieldCommon,
  FieldDef,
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
} from './types'

type Opts<T> = Omit<T, 'kind'>

export const text = (o: Opts<TextField> = {}): TextField => ({ ...o, kind: 'text' })
export const textarea = (o: Opts<TextareaField> = {}): TextareaField => ({
  ...o,
  kind: 'textarea',
})
export const richText = (o: Opts<RichTextField> = {}): RichTextField => ({
  ...o,
  kind: 'richText',
})
export const number = (o: Opts<NumberField> = {}): NumberField => ({ ...o, kind: 'number' })
export const boolean = (o: Opts<BooleanField> = {}): BooleanField => ({ ...o, kind: 'boolean' })
export const date = (o: Opts<DateField> = {}): DateField => ({ ...o, kind: 'date' })
export const datetime = (o: Opts<DatetimeField> = {}): DatetimeField => ({
  ...o,
  kind: 'datetime',
})
export const select = (
  options: readonly string[],
  o: Omit<Opts<SelectField>, 'options'> = {},
): SelectField => ({
  ...o,
  options,
  kind: 'select',
})
export const slug = (o: Opts<SlugField> = {}): SlugField => ({ ...o, kind: 'slug' })
export const image = (o: Opts<ImageField> = {}): ImageField => ({ ...o, kind: 'image' })
export const images = (o: Opts<ImagesField> = {}): ImagesField => ({ ...o, kind: 'images' })
export const file = (o: Opts<FileField> = {}): FileField => ({ ...o, kind: 'file' })
export const relation = (to: string, o: Omit<Opts<RelationField>, 'to'> = {}): RelationField => ({
  ...o,
  to,
  kind: 'relation',
})
export const json = (o: Opts<JsonField> = {}): JsonField => ({ ...o, kind: 'json' })
export const color = (o: Opts<ColorField> = {}): ColorField => ({ ...o, kind: 'color' })
export const group = (
  fields: Record<string, FieldDef>,
  o: Omit<Opts<GroupField>, 'fields'> = {},
): GroupField => ({ ...o, fields, kind: 'group' })

export type { FieldCommon }
