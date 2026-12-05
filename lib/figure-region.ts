// A page that carries a map, chart or diagram is not prose. Its text is placed
// in two dimensions, so grouping by Y produces dozens of one-glyph "lines", and
// the artwork itself — coastlines, rules, shading — often extracts as stray
// characters. Rendering that region as an image is the only honest conversion.
//
// The page may be mixed: the sample book's map page carries a real paragraph
// below the figure, so the band is found and replaced, not the whole page.

export interface LineGeom {
  y: number
  text: string
  x0: number
  x1: number
}

export interface FigureBand {
  top: number
  bottom: number
}

/** A line carrying no word: artwork that extracted as characters. */
export function isJunkLine(text: string): boolean {
  return !/[A-Za-z]{3,}/.test(text)
}

// A line spanning this much of the page is a prose line, not a label.
const WIDE_FRACTION = 0.5
// Below this many junk lines the page is prose with stray marks, not a figure.
const MIN_JUNK_LINES = 8
// A figure worth extracting occupies a real part of the page.
const MIN_BAND_FRACTION = 0.15
// Endnote pages are full of short lines and stray superscripts, but prose runs
// through them. Wide lines inside the candidate band disqualify it.
const MAX_WIDE_IN_BAND = 0.1

export function findFigureBand(
  lines: LineGeom[],
  pageWidth: number,
  pageHeight: number
): FigureBand | null {
  const junk = lines.filter((l) => isJunkLine(l.text))
  if (junk.length < MIN_JUNK_LINES) return null

  const top = Math.max(...junk.map((l) => l.y))
  const bottom = Math.min(...junk.map((l) => l.y))
  if (top - bottom < pageHeight * MIN_BAND_FRACTION) return null

  const inBand = lines.filter((l) => l.y >= bottom && l.y <= top)
  const wide = inBand.filter((l) => l.x1 - l.x0 > pageWidth * WIDE_FRACTION)
  if (wide.length / inBand.length > MAX_WIDE_IN_BAND) return null

  return { top, bottom }
}
