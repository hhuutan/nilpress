import { expect, it } from 'vitest'
import { foldText, slugify } from '../src/util/text'

it('folds Vietnamese text', () => {
  expect(foldText('Cải Tạo Nhà Bếp ĐÈN LED')).toBe('cai tao nha bep den led')
  expect(foldText('  a \t b\n c  ')).toBe('a b c')
})

it('collapses each whitespace run, of one character or more, to one space', () => {
  // A lone tab, newline or no-break space becomes a space too; a lone space stays.
  const cases: [string, string][] = [
    ['a\tb', 'a b'],
    ['a\nb', 'a b'],
    ['a\u00a0b', 'a b'],
    ['a\u2003b', 'a b'],
    ['a b', 'a b'],
    ['a  b', 'a b'],
    ['a \n\t b', 'a b'],
    ['a\n b\t\tc d', 'a b c d'],
    ['\na\n', 'a'],
  ]
  for (const [input, folded] of cases) {
    expect(foldText(input)).toBe(folded)
  }
})

it('slugifies', () => {
  expect(slugify('Đèn LED Phố Châu')).toBe('den-led-pho-chau')
  expect(slugify('  Hello,  World!! ')).toBe('hello-world')
  expect(slugify('---')).toBe('')
  expect(slugify('a'.repeat(300)).length).toBe(200)
  expect(slugify(`${'a'.repeat(199)} b`)).toBe('a'.repeat(199))
})
