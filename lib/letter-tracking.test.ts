import { describe, it, expect } from 'vitest'
import { collapseTrackedItem } from './letter-tracking'

describe('collapseTrackedItem', () => {
  // A letter-tracked display word arrives from pdfjs as ONE item whose string
  // carries the tracking as real spaces. Word boundaries arrive as SEPARATE
  // items, so collapsing here — before the line is joined — is what keeps
  // "THE JESUS MYSTERY" from becoming "THEJESUSMYSTERY".
  it.each([
    ['T H E', 'THE'],
    ['C H A P T E R', 'CHAPTER'],
    ['N O T E S', 'NOTES'],
    ['J E S U S', 'JESUS'],
    // pdfjs keeps a kerned pair together at the end of a tracked word
    ['M Y S T E RY', 'MYSTERY'],
  ])('collapses tracking in %s', (input, expected) => {
    expect(collapseTrackedItem(input)).toBe(expected)
  })

  it.each([
    ['The question whether he has ever existed'],
    [' '],
    ['4'],
    ['Jesus'],
    // Two letters is an initialism as often as it is tracking; leave it.
    ['J S'],
    // Already-broken word fragments are not tracking — no safe repair here.
    ['DID JE SU S EVER EXI ST ?'],
  ])('leaves %s untouched', (input) => {
    expect(collapseTrackedItem(input)).toBe(input)
  })
})
