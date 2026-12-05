import { describe, it, expect } from 'vitest'
import { findFigureBand, isJunkLine } from './figure-region'

const PAGE_W = 368
const PAGE_H = 598
const line = (y: number, text: string, x0 = 180, x1 = 220) => ({ y, text, x0, x1 })
const prose = (y: number) => line(y, 'The oldest surviving fragment of any part of the four', 60, 330)

describe('isJunkLine', () => {
  it.each(["-'", '/', ';I', "•'',_,", ',::;)', '((_', '9', "'.."])('treats %s as junk', (t) => {
    expect(isJunkLine(t)).toBe(true)
  })
  it.each(['GALILEE', 'Gischala', 'Sea of Galilee', 'oGerasa'])('treats %s as real text', (t) => {
    expect(isJunkLine(t)).toBe(false)
  })
})

describe('findFigureBand', () => {
  // Modelled on page 16 of the sample book: a running head above, a map's
  // scattered labels and line art in the middle, prose resuming below.
  const mapPage = [
    line(596, 'DID JESUS EVER EXIST ? I I', 223, 344),
    line(564, "-'"), line(555, '/'), line(541, 'J'), line(524, '/'),
    line(514, 'isicLm'), line(504, '/'), line(494, 'I'), line(488, 'l- --'),
    line(475, 'a;1)>re'), line(464, 'Gischala'), line(442, 'Capernau,,'),
    line(404, 'GALILEE'), line(368, 'SAMAR.!A1'), line(323, '/JULJAEA'),
    line(291, '('), line(280, "'"), line(264, 'I'), line(243, 'I'), line(235, 'J'),
    prose(112), prose(97), prose(83), prose(69),
  ]

  it('finds the band spanning the figure', () => {
    const band = findFigureBand(mapPage, PAGE_W, PAGE_H)
    expect(band).not.toBeNull()
    expect(band!.top).toBe(564)
    expect(band!.bottom).toBe(235)
  })

  it('excludes the running head above the figure', () => {
    expect(findFigureBand(mapPage, PAGE_W, PAGE_H)!.top).toBeLessThan(596)
  })

  it('excludes the prose below the figure', () => {
    expect(findFigureBand(mapPage, PAGE_W, PAGE_H)!.bottom).toBeGreaterThan(112)
  })

  it('returns null for an ordinary prose page', () => {
    const page = Array.from({ length: 30 }, (_, i) => prose(560 - i * 15))
    expect(findFigureBand(page, PAGE_W, PAGE_H)).toBeNull()
  })

  // Endnote pages are full of short lines and stray superscript numbers, but
  // real prose runs through them. Treating one as a figure would delete the notes.
  it('returns null for an endnotes page interleaved with wide prose', () => {
    const page = []
    for (let i = 0; i < 20; i++) {
      page.push(line(560 - i * 25, String(39 + i), 60, 68))
      page.push(prose(548 - i * 25))
    }
    expect(findFigureBand(page, PAGE_W, PAGE_H)).toBeNull()
  })

  it('returns null when there is too little junk to be a figure', () => {
    const page = [line(500, "'"), line(480, '/'), ...Array.from({ length: 20 }, (_, i) => prose(450 - i * 15))]
    expect(findFigureBand(page, PAGE_W, PAGE_H)).toBeNull()
  })
})
