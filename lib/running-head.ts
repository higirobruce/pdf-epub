// A running head is page furniture: the book or chapter title repeated in the
// top margin of every page, with the page number beside it. Treated as content
// it becomes a heading on every page, which makes every page its own chapter
// and fills the table of contents with entries like "8 THE JESUS MYSTERY".
//
// Two things separate it from a real heading, and both are needed. Position: a
// running head sits in the top margin band, while a chapter opener carries no
// running head at all and its title is set lower down. Repetition: a running
// head recurs across the book, a chapter title appears once.

export interface PageTopLine {
  pageNum: number
  y: number
  text: string
}

/** Strip the page number so the same head matches across pages. */
export function normalizeHeadText(text: string): string {
  let out = text.toUpperCase().replace(/\d+/g, ' ').replace(/\s+/g, ' ').trim()
  // What is left of the page number is noise: a roman numeral, or the stray
  // one- and two-character fragments a damaged text layer leaves behind
  // ("65" read as "6 S", "11" as "I I"). Drop trailing short tokens until a
  // real word remains, so the same head normalises the same way on every page.
  let previous: string
  do {
    previous = out
    out = out.replace(/\s+[A-Z]{1,2}$/, '').trim()
  } while (out !== previous)
  return out
}

// Half-height of the top-margin band around the typical running-head position.
const BAND_TOLERANCE = 15
// Below this, there is no margin to establish.
const MIN_PAGES = 8
// A head must recur. Inside the margin band two is enough: a short section's
// head appears only a couple of times, while a chapter title appears once and
// is set below the band anyway.
const MIN_REPEATS = 2

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]
}

export function findRunningHeadPages(tops: PageTopLine[], pageHeight: number): Set<number> {
  const heads = new Set<number>()
  if (tops.length < MIN_PAGES) return heads

  // The band is where most pages put their topmost line. Pages with no running
  // head put theirs lower, and they are the minority, so the median lands in
  // the margin.
  const bandCentre = median(tops.map((t) => t.y))
  if (bandCentre < pageHeight * 0.5) return heads

  const inBand = tops.filter((t) => Math.abs(t.y - bandCentre) <= BAND_TOLERANCE)

  const counts = new Map<string, number>()
  for (const t of inBand) {
    const key = normalizeHeadText(t.text)
    if (!key) continue
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }

  for (const t of inBand) {
    const key = normalizeHeadText(t.text)
    if (key && (counts.get(key) ?? 0) >= MIN_REPEATS) heads.add(t.pageNum)
  }
  return heads
}
