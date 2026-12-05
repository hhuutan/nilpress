function channel(v: number): number {
  const c = v / 255
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
}

/** WCAG contrast ratio of white text on a `#rrggbb` color. */
export function contrastWithWhite(hex: string): number {
  const n = Number.parseInt(hex.slice(1), 16)
  const l =
    0.2126 * channel((n >> 16) & 255) + 0.7152 * channel((n >> 8) & 255) + 0.0722 * channel(n & 255)
  return 1.05 / (l + 0.05)
}

export const HEX = /^#[0-9a-fA-F]{6}$/
