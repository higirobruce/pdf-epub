import { describe, it, expect } from 'vitest'
import { findRunningHeadPages, normalizeHeadText } from './running-head'

const PAGE_H = 598

describe('normalizeHeadText', () => {
  it('strips the page number so the same head matches across pages', () => {
    expect(normalizeHeadText('2 THE JESUS MYSTERY')).toBe(normalizeHeadText('4 THE JESUS MYSTERY'))
  })
  it('strips a trailing roman page number too', () => {
    expect(normalizeHeadText('DID JESUS EVER EXIST ? I I'))
      .toBe(normalizeHeadText('DID JESUS EVER EXIST ? 9'))
  })
  // This book's text layer renders page 65 as "6 S" and 11 as "I I". The
  // normalised key has to survive that, or each damaged page looks like a
  // different head and none of them reaches the repeat threshold.
  it('strips a page number mangled into stray short tokens', () => {
    expect(normalizeHeadText('BIRTH AND CHILDHOOD 6 S'))
      .toBe(normalizeHeadText('BIRTH AND CHILDHOOD 67'))
  })

  it('keeps the words that identify the head', () => {
    expect(normalizeHeadText('8 THE JESUS MYSTERY')).toContain('JESUS MYSTERY')
  })
})

describe('findRunningHeadPages', () => {
  // Verso pages carry the book title, recto the chapter title, both in the top
  // margin. Chapter openers carry no running head: their topmost line is the
  // real title, set lower down the page.
  const tops = [
    ...Array.from({ length: 40 }, (_, i) => ({ pageNum: 9 + i * 2, y: 588 + (i % 6), text: `${i * 2} THE JESUS MYSTERY` })),
    ...Array.from({ length: 30 }, (_, i) => ({ pageNum: 14 + i * 2, y: 591 + (i % 5), text: `DID JESUS EVER EXIST ? ${i}` })),
    { pageNum: 6, y: 568, text: 'CHAPTER I' },
    { pageNum: 12, y: 563, text: 'CHAPTER 2' },
    { pageNum: 1, y: 520, text: 'THE JESUS MYSTERY' },
  ]

  it('marks the repeated book-title heads', () => {
    const heads = findRunningHeadPages(tops, PAGE_H)
    expect(heads.has(9)).toBe(true)
    expect(heads.has(11)).toBe(true)
  })

  it('marks the repeated chapter-title heads', () => {
    expect(findRunningHeadPages(tops, PAGE_H).has(14)).toBe(true)
  })

  // A short section's head recurs only a couple of times. Inside the margin
  // band that is still a head, not a title.
  it('marks a head from a section only two pages long', () => {
    const short = [
      ...tops,
      { pageNum: 8, y: 591, text: 'PROLOGUE 3' },
      { pageNum: 10, y: 595, text: 'PROLOGUE 5' },
    ]
    const heads = findRunningHeadPages(short, PAGE_H)
    expect(heads.has(8)).toBe(true)
    expect(heads.has(10)).toBe(true)
  })

  it('still leaves a head that appears only once', () => {
    const once = [...tops, { pageNum: 99, y: 592, text: 'A ONE OFF LINE 42' }]
    expect(findRunningHeadPages(once, PAGE_H).has(99)).toBe(false)
  })

  it('leaves a chapter opener alone — it sits below the margin band', () => {
    const heads = findRunningHeadPages(tops, PAGE_H)
    expect(heads.has(12)).toBe(false)
    expect(heads.has(6)).toBe(false)
  })

  it('leaves the title page alone even though its text matches the running head', () => {
    expect(findRunningHeadPages(tops, PAGE_H).has(1)).toBe(false)
  })

  it('marks nothing when the margin text genuinely differs page to page', () => {
    const words = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel',
                   'india', 'juliet', 'kilo', 'lima', 'mike', 'november', 'oscar', 'papa',
                   'quebec', 'romeo', 'sierra', 'tango']
    const unique = words.map((w, i) => ({ pageNum: i + 1, y: 590, text: `A page about ${w}` }))
    expect(findRunningHeadPages(unique, PAGE_H).size).toBe(0)
  })

  // Margin text differing only by its number is the same head, not 20 heads.
  it('treats margin text differing only by number as one repeated head', () => {
    const numbered = Array.from({ length: 20 }, (_, i) => ({ pageNum: i + 1, y: 590, text: `Section ${i} about something` }))
    expect(findRunningHeadPages(numbered, PAGE_H).size).toBe(20)
  })

  it('marks nothing for a document with too few pages to establish a band', () => {
    expect(findRunningHeadPages([{ pageNum: 1, y: 590, text: 'A' }], PAGE_H).size).toBe(0)
  })
})
