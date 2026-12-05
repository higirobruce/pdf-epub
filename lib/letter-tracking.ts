// Letter-tracked display type ("T H E  J E S U S  M Y S T E R Y") reaches us
// from pdfjs as one text item per word, with the tracking encoded as real
// spaces inside the item's own string, and the word boundaries carried as
// separate items between them.
//
// Joining the line first and collapsing afterwards cannot work: once joined,
// the space between two letters and the space between two words are the same
// character, and no later heuristic can tell them apart. Collapsing per item,
// before the join, keeps the boundaries that pdfjs already gave us.
//
// An item qualifies only if its whole string is single letters separated by
// single spaces. Three letters minimum, because a two-letter item is as
// likely to be an initialism ("J S") as tracking.
const TRACKED = /^[A-Za-z](?: [A-Za-z]){2,}[A-Za-z]*$/

export function collapseTrackedItem(str: string): string {
  if (!TRACKED.test(str)) return str
  return str.replace(/(?<=[A-Za-z]) (?=[A-Za-z])/g, '')
}
