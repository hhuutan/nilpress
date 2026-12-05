/**
 * A double-quoted SQL identifier, so field names that are SQL keywords (`order`, `group`, …)
 * stay usable. Names are validated by the config resolver; embedded quotes are doubled anyway.
 */
export const ident = (name: string): string => `"${name.replace(/"/g, '""')}"`

/** A comma-separated list of quoted identifiers. */
export const idents = (names: string[]): string => names.map(ident).join(', ')
