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
// The signature of tracking, applied to one item's own string: a run of very
// short all-caps pieces, most of them a single letter. pdfjs keeps kerned
// pairs together, so a piece may be two or three letters and may sit anywhere
// in the run ("P R O LO G U E", "C H A P TER") — a pattern that only allowed
// a trailing run missed those.
//
// Restricted to all-caps because that is where tracking is actually used, and
// it keeps ordinary prose ("I am a b c") from ever matching. Three pieces
// minimum: a two-piece item is as likely to be an initialism ("J S").
const MAX_PIECE = 3
const MIN_PIECES = 3
const MIN_SINGLE_RATIO = 0.6

export function collapseTrackedItem(str: string): string {
  // A tracked heading often ends in punctuation ("E X I S T ?"), which is not
  // part of the word. Set it aside, collapse the word, put it back.
  const tail = /^(.*?)( [?!:;.,]+)$/.exec(str.trim())
  if (tail) {
    const collapsed = collapseTrackedItem(tail[1])
    return collapsed === tail[1] ? str : collapsed + tail[2]
  }

  const pieces = str.trim().split(' ')
  if (pieces.length < MIN_PIECES) return str
  if (!pieces.every((p) => p.length <= MAX_PIECE && /^[A-Z]+$/.test(p))) return str
  const singles = pieces.filter((p) => p.length === 1).length
  if (singles / pieces.length < MIN_SINGLE_RATIO) return str
  return pieces.join('')
}
