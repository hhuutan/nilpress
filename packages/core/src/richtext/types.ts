export type Mark = 'bold' | 'italic' | 'code'

export type Inline =
  | { type: 'text'; text: string; marks?: Mark[]; href?: string }
  | { type: 'break' }

export type Block =
  | { type: 'paragraph'; content: Inline[] }
  | { type: 'heading'; level: 2 | 3 | 4; content: Inline[] }
  | { type: 'list'; ordered: boolean; items: Block[][] }
  | { type: 'blockquote'; content: Block[] }
  | { type: 'image'; mediaId: string; alt?: string }
  | { type: 'hr' }

export type RichTextDoc = { type: 'doc'; content: Block[] }
