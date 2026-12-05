import JSZip from 'jszip'
import { collapseTrackedItem } from './letter-tracking'
import { findFigureBand, type LineGeom } from './figure-region'
import { findRunningHeadPages, type PageTopLine } from './running-head'

interface ConvertOptions {
  title?: string
  author?: string
}

interface Chapter {
  pageNum: number
  title: string // first heading on page, or "Page N" fallback
  html: string
  figures?: { id: string; jpeg: Buffer }[]
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

// Remove characters pdfjs can't map to Unicode (shown as □ in e-readers)
function cleanStr(str: string): string {
  return str
    .replace(/[-]/g, '')              // Unicode PUA (font-specific ornaments/bullets)
    .replace(/[​‌‍﻿]/g, '')   // Zero-width chars (render as □ in some readers)
    .replace(/�/g, '')                       // Unicode replacement character
    .replace(/[─-➿]/g, '')               // Box Drawing, Geometric Shapes, Dingbats (render as □)
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '') // stray control chars
    .replace(/[￾￿]/g, '')               // U+FFFE/U+FFFF Unicode noncharacters
}

// Collapse letter-spaced text: "D I DA C H E" -> "DIDACHE"
// Works word-by-word: a "word" is a run of 2+ short groups (avg length <= 2.5).
// Consecutive single-char groups plus a final short group -> one collapsed word.
// This avoids joining separate words like "THE TWO WAYS" -> "THETWOWAYS".
function collapseLetterSpacing(text: string): string {
  // Handle truly letter-spaced text: "D I DA C H E" -> "DIDACHE"
  let result = text.replace(/\b[A-Za-z]{1,4}(?: [A-Za-z]{1,4}){2,}\b/g, (match) => {
    const parts = match.split(' ')
    const singles = parts.filter(p => p.length === 1).length
    const avgLen = parts.reduce((s, p) => s + p.length, 0) / parts.length
    const singleRatio = singles / parts.length
    if (avgLen <= 2.0 && singleRatio >= 0.6) return match.replace(/ /g, '')
    return match
  })
  // Handle ligature-broken all-caps words: "IN TRODUCTION" → "INTRODUCTION".
  // Some PDF fonts encode a prefix glyph ("IN", "EX", "CO"…) as one text item;
  // pdfjs gaps it from the rest of the word creating a false word break.
  // Only collapse when the first token is a known prefix AND the combined result
  // is long enough (≥10 chars) to be unambiguously a single word.
  const LIGATURE_PREFIX = /^(IN|EX|DE|UN|DIS|COM|PRO|RE|CO|PRE|CON|AN|TRANS|INTER|INTRA|SUPER|ANTI)$/
  // 2-part break: "IN TRODUCTION" → "INTRODUCTION"
  result = result.replace(/\b([A-Z]{2,5}) ([A-Z]{4,})\b/g, (match, a: string, b: string) => {
    if (LIGATURE_PREFIX.test(a) && (a.length + b.length) >= 10) return a + b
    return match
  })
  // 3-part break: "CON TEN TS" → "CONTENTS", "AN TIQUIT Y" → "ANTIQUITY"
  result = result.replace(/\b([A-Z]{2,5}) ([A-Z]{2,6}) ([A-Z]{1,4})\b/g, (match, a: string, b: string, c: string) => {
    if (LIGATURE_PREFIX.test(a) && (a.length + b.length + c.length) >= 8) return a + b + c
    return match
  })
  // Suffix break: "ASCEN T" → "ASCENT" — 4-5 char root + single consonant suffix
  result = result.replace(/\b([A-Z]{4,5}) ([B-DF-HJ-NP-TV-Z])\b/g, (match, a: string, b: string) => {
    return a + b  // e.g. ASCEN+T, EFFEC+T, CONCE+T
  })
  return result
}

// Strip page numbers that pdfjs merges onto lines.
// "7the two ways" -> "the two ways", bare "4" -> ""
function stripPageNumber(text: string): string {
  text = text.replace(/^\d{1,3}(?=[a-z])/, '')
  if (/^\d{1,3}$/.test(text.trim())) return ''
  return text
}

// Extract the largest JPEG image from raw PDF binary — used for cover art.
// PDFs embed JPEG streams as DCTDecode; we find the magic bytes 0xFF 0xD8 0xFF and
// the matching EOI marker 0xFF 0xD9 to extract each candidate, returning the largest.
async function extractCoverImage(pdfBuffer: Buffer): Promise<Buffer | null> {
  const SOI = Buffer.from([0xff, 0xd8, 0xff])
  const EOI = Buffer.from([0xff, 0xd9])
  let largest: Buffer | null = null

  let pos = 0
  while (pos < pdfBuffer.length - 3) {
    const start = pdfBuffer.indexOf(SOI, pos)
    if (start === -1) break

    // Search for the JPEG end marker
    let end = pdfBuffer.indexOf(EOI, start + 3)
    if (end === -1) break
    end += 2 // include the EOI bytes

    const candidate = pdfBuffer.slice(start, end)
    if (candidate.length > 10 * 1024 && (!largest || candidate.length > largest.length)) {
      largest = candidate
    }
    pos = start + 1
  }

  if (!largest) return null

  // Resize to max 1200×1800 to keep file size reasonable.
  // Dynamic require so a missing sharp binary never crashes the module load.
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const sharpFn = (require('sharp') as { default: (input: Buffer) => import('sharp').Sharp }).default
    const resized = await sharpFn(largest)
      .resize(1200, 1800, { fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 85 })
      .toBuffer()
    return resized
  } catch {
    return largest
  }
}

// Load once per module (cached across warm invocations in serverless)
// eslint-disable-next-line @typescript-eslint/no-require-imports
const pdfjsLib = require('pdfjs-dist') as typeof import('pdfjs-dist')
pdfjsLib.GlobalWorkerOptions.workerSrc = ''

interface LineInfo {
  y: number
  text: string
  fontSize: number // max font size seen on this line (from transform[3])
  x: number       // leftmost X on this line
  xEnd: number    // rightmost X on this line, for width-based figure detection
  fontName: string // PDF font resource name of first item on line
}

// Figures are rasterised with node-canvas. Dynamic require so a missing binary
// degrades to text-only output instead of crashing module load, the same way
// sharp is loaded.
async function renderFigure(
  page: import('pdfjs-dist').PDFPageProxy,
  band: { top: number; bottom: number }
): Promise<Buffer | null> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { createCanvas } = require('canvas') as { createCanvas: (w: number, h: number) => { getContext: (t: '2d') => CanvasRenderingContext2D; toBuffer: (m: 'image/png') => Buffer } }
    const scale = 2
    const viewport = page.getViewport({ scale })
    // Canvas dimensions must be integers; a viewport can be fractional, and a
    // crop computed from the fractional size overruns the rendered bitmap.
    const canvasWidth = Math.floor(viewport.width)
    const canvasHeight = Math.floor(viewport.height)
    const canvas = createCanvas(canvasWidth, canvasHeight)
    const ctx = canvas.getContext('2d')
    ctx.fillStyle = 'white'
    ctx.fillRect(0, 0, canvasWidth, canvasHeight)
    await page.render({ canvasContext: ctx as unknown as CanvasRenderingContext2D, viewport }).promise

    // PDF Y grows upward, canvas Y downward. Pad so labels at the edge survive.
    const pad = 12 * scale
    const clamp = (v: number) => Math.min(Math.max(Math.round(v), 0), canvasHeight)
    const yTop = clamp(viewport.convertToViewportPoint(0, band.top)[1] - pad)
    const yBottom = clamp(viewport.convertToViewportPoint(0, band.bottom)[1] + pad)
    const height = yBottom - yTop
    if (height < 40) return null

    // sharp is CJS; depending on how the bundler resolves it, the callable is
    // either the module itself or its .default.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const sharpMod = require('sharp') as { default?: (input: Buffer) => import('sharp').Sharp }
    const sharpFn = (sharpMod.default ?? sharpMod) as (input: Buffer) => import('sharp').Sharp
    return await sharpFn(canvas.toBuffer('image/png'))
      .extract({ left: 0, top: yTop, width: canvasWidth, height })
      .jpeg({ quality: 82 })
      .toBuffer()
  } catch (error) {
    // Figures are an enhancement: a missing native binary must degrade to
    // text-only output, not fail the conversion. Say so rather than vanish.
    console.warn('Figure rendering unavailable:', (error as Error).message)
    return null
  }
}

function figureHtml(id: string, pageNum: number): string {
  return `<figure class="page-figure"><img src="../images/${id}.jpg" alt="Figure from page ${pageNum}"/></figure>`
}

async function extractChapters(pdfBuffer: Buffer): Promise<{ chapters: Chapter[]; title: string; author: string }> {
  const doc = await pdfjsLib.getDocument({
    data: new Uint8Array(pdfBuffer),
    disableFontFace: true,  // skip font file fetches — speeds up serverless cold start
    useSystemFonts: false,
  }).promise

  const meta = await doc.getMetadata()
  const info = (meta.info || {}) as Record<string, string>

  const chapters: Chapter[] = []
  // Accumulate pages into logical chapters. A new chapter begins only when
  // the FIRST paragraph of a page is a heading. All other pages are appended
  // to the current chapter so a 700-page book doesn't produce 700 TOC entries.
  let accPageNum = 1
  let accTitle = ''
  let accHtml: string[] = []
  let pageFigures: { id: string; jpeg: Buffer }[] = []
  // Cross-page sentence joining: track the last body paragraph pushed so we can
  // extend it when the next page continues an incomplete sentence.
  let accLastBodyText = ''
  let accLastBodyIdx = -1
  let accLastWasBlockQuote = false

  // Terminal punctuation — a paragraph ending with one of these is "complete".
  const endsTerminally = (s: string) => /[.?!;:…]$/.test(s.trimEnd())

  const extracted: { pageNum: number; lines: LineInfo[]; figure: { id: string; jpeg: Buffer; above: boolean } | null }[] = []
  let pageHeightForHeads = 0

  for (let pageNum = 1; pageNum <= doc.numPages; pageNum++) {
    const page = await doc.getPage(pageNum)
    const content = await page.getTextContent()

    // Group text items into lines by rounded Y, keeping X position + width per item
    // so we can detect word-vs-character gaps (handles letter-spaced fonts correctly)
    type RawItem = { x: number; width: number; str: string; fontSize: number; fontName: string }
    const lineMap = new Map<number, RawItem[]>()
    for (const item of content.items) {
      if (!('str' in item)) continue
      const s = collapseTrackedItem(cleanStr(item.str))
      if (!s) continue
      const y = Math.round(item.transform[5])
      const x = item.transform[4]
      const fontSize = Math.abs(item.transform[3])
      const fontName = (item as { fontName?: string }).fontName ?? ''
      if (!lineMap.has(y)) lineMap.set(y, [])
      lineMap.get(y)!.push({ x, width: item.width, str: s, fontSize, fontName })
    }
    if (lineMap.size === 0) continue

    // Build sorted (top→bottom) line list, using X gaps to place word spaces
    let lines: LineInfo[] = Array.from(lineMap.entries())
      .sort((a, b) => b[0] - a[0])
      .map(([y, items]) => {
        items.sort((a, b) => a.x - b.x) // left-to-right reading order
        const maxFontSize = items.reduce((m, i) => Math.max(m, i.fontSize), 0)

        // Compute all inter-item gaps
        const gaps = items.slice(0, -1).map((it, i) => items[i + 1].x - (it.x + it.width))

        // A gap counts as a word space when it is at least 20% of the font em size.
        // Using a pure font-size ratio (no minGap offset) avoids spurious spaces in
        // letter-tracked display headings where tracking gaps can be ~10–15% of em.
        const wordThreshold = maxFontSize * 0.20

        let text = items[0].str
        for (let i = 1; i < items.length; i++) {
          text += gaps[i - 1] > wordThreshold ? ' ' + items[i].str : items[i].str
        }

        const last = items[items.length - 1]
        return { y, text: collapseLetterSpacing(stripPageNumber(text.trim())), fontSize: maxFontSize, x: items[0].x, xEnd: last.x + last.width, fontName: items[0].fontName }
      })
      .filter((l) => l.text.length > 0)

    if (lines.length === 0) {
      extracted.push({ pageNum, lines, figure: null })
      continue
    }

    // A map, chart or diagram is not prose: its labels sit in two dimensions
    // and its artwork extracts as stray characters. Replace that region with a
    // rendering of it, and keep whatever real text shares the page.
    const geom: LineGeom[] = lines.map((l) => ({ y: l.y, text: l.text, x0: l.x, x1: l.xEnd }))
    const pageViewport = page.getViewport({ scale: 1 })
    pageHeightForHeads = pageViewport.height
    const band = findFigureBand(geom, pageViewport.width, pageViewport.height)
    let pageFigure: { id: string; jpeg: Buffer; above: boolean } | null = null
    if (band) {
      const jpeg = await renderFigure(page, band)
      const kept = lines.filter((l) => l.y > band.top || l.y < band.bottom)
      if (jpeg && kept.length < lines.length) {
        const highestKept = kept.length ? Math.max(...kept.map((l) => l.y)) : -Infinity
        pageFigure = { id: `figure-${String(pageNum).padStart(4, '0')}`, jpeg, above: band.top > highestKept }
        lines = kept
      }
    }
    extracted.push({ pageNum, lines, figure: pageFigure })
  }

  // A running head can only be recognised by looking across the whole book:
  // it is the text that recurs in the top margin page after page. Strip it
  // before assembly, so it stops becoming a heading on every page.
  const tops: PageTopLine[] = extracted
    .filter((e) => e.lines.length > 0)
    .map((e) => {
      const top = e.lines.reduce((a, b) => (b.y > a.y ? b : a))
      return { pageNum: e.pageNum, y: top.y, text: top.text }
    })
  const runningHeadPages = findRunningHeadPages(tops, pageHeightForHeads)
  for (const e of extracted) {
    if (!runningHeadPages.has(e.pageNum) || e.lines.length === 0) continue
    const topY = Math.max(...e.lines.map((l) => l.y))
    e.lines = e.lines.filter((l) => l.y !== topY)
  }

  for (const { pageNum, lines, figure: pageFigure } of extracted) {
    if (lines.length === 0) {
      if (pageFigure) {
        accHtml.push(figureHtml(pageFigure.id, pageNum))
        pageFigures.push({ id: pageFigure.id, jpeg: pageFigure.jpeg })
      }
      continue
    }

    // Find body font size. Footnote/endnote pages skew a pure character-count
    // calculation toward the footnote size (e.g. 11pt instead of 14pt), making
    // all body text falsely look like headings.
    // Fix: if the second-most-common font size is between 100–150% of the
    // dominant one, the dominant is probably footnotes (smaller) and the second
    // is the real body. Ratios above 150% signal a true heading, not footnotes.
    const sizeCharWeight = new Map<number, number>()
    for (const line of lines) {
      const size = Math.round(line.fontSize)
      sizeCharWeight.set(size, (sizeCharWeight.get(size) ?? 0) + line.text.length)
    }
    const sortedSizes = [...sizeCharWeight.entries()].sort((a, b) => b[1] - a[1])
    const dominantSize = sortedSizes[0]?.[0] ?? 12
    const secondSize   = sortedSizes[1]?.[0] ?? dominantSize
    // Promote second size to body when it looks like the real body above footnotes
    const bodyFontSize = (secondSize > dominantSize && secondSize < dominantSize * 1.5)
      ? secondSize
      : dominantSize
    const headingFontThreshold = bodyFontSize * 1.25

    function isHeadingLine(line: LineInfo): boolean {
      // Significantly larger font than body text
      if (line.fontSize > headingFontThreshold && line.text.length < 150) return true
      // All-caps short line (heuristic for PDFs that don't embed font metrics)
      const t = line.text
      return t.length < 80 && t === t.toUpperCase() && /[A-Z]/.test(t) && !/^\d+$/.test(t)
    }

    // Use 25th-percentile gap as the typical line spacing (robust even when many
    // paragraph breaks inflate the median)
    const gaps = lines.slice(0, -1).map((l, i) => l.y - lines[i + 1].y)
    const sortedGaps = [...gaps].sort((a, b) => a - b)
    const p25 = sortedGaps[Math.max(0, Math.floor(sortedGaps.length * 0.25))] ?? 12
    const paraBreakThreshold = p25 * 1.5

    // Merge lines into logical paragraphs; headings always break
    const paragraphs: { text: string; isHeading: boolean; minX: number; fontName: string }[] = []
    let current = { text: lines[0].text, isHeading: isHeadingLine(lines[0]), minX: lines[0].x, fontName: lines[0].fontName }

    for (let i = 1; i < lines.length; i++) {
      const line = lines[i]
      const gap = lines[i - 1].y - line.y
      const lineIsHeading = isHeadingLine(line)

      if (lineIsHeading || current.isHeading || gap > paraBreakThreshold) {
        if (current.text.trim()) paragraphs.push(current)
        current = { text: line.text, isHeading: lineIsHeading, minX: line.x, fontName: line.fontName }
      } else if (current.text.endsWith('-')) {
        // De-hyphenate split words
        current.text = current.text.slice(0, -1) + line.text
        current.minX = Math.min(current.minX, line.x)
      } else {
        current.text += ' ' + line.text
        current.minX = Math.min(current.minX, line.x)
      }
    }
    if (current.text.trim()) paragraphs.push(current)

    // Drop-cap fix: a single uppercase letter flagged as a heading belongs with
    // the adjacent body paragraph that starts with a lowercase letter.
    // pdfjs can emit items in either order depending on the glyph's Y-position,
    // so we check both: drop cap before its text, and drop cap after its text.
    for (let i = 0; i < paragraphs.length - 1; i++) {
      const p = paragraphs[i]
      const q = paragraphs[i + 1]
      // Normal order: "O" (heading) then "nce upon…" (body)
      if (p.isHeading && p.text.length === 1 && /^[A-Z]$/.test(p.text) &&
          !q.isHeading && /^[a-z]/.test(q.text)) {
        paragraphs.splice(i, 2, { text: p.text + q.text, isHeading: false, minX: Math.min(p.minX, q.minX), fontName: q.fontName })
        i--
        continue
      }
      // Reverse order: "ne of the more…" (body) then "O" (heading) —
      // pdfjs places a large drop cap after the lines it sits beside.
      if (q.isHeading && q.text.length === 1 && /^[A-Z]$/.test(q.text) &&
          !p.isHeading && /^[a-z]/.test(p.text)) {
        paragraphs.splice(i, 2, { text: q.text + p.text, isHeading: false, minX: Math.min(p.minX, q.minX), fontName: p.fontName })
        i--
        continue
      }
    }

    // Block quote detection: paragraphs indented more than 1 font-size beyond
    // the page's body left margin. The body left margin = minimum minX across
    // non-heading body paragraphs, computed AFTER the drop-cap fix so the
    // merged paragraph (drop cap letter + continuation text) contributes its
    // true left margin value instead of the continuation-text-only indent.
    const bodyParaMinXValues = paragraphs
      .filter(p => !p.isHeading && p.text.length >= 10)
      .map(p => p.minX)
    const bodyLeftX = bodyParaMinXValues.length > 0 ? Math.min(...bodyParaMinXValues) : 0
    const blockQuoteXThreshold = bodyLeftX + bodyFontSize * 1.0

    // Dominant body font: used to detect epigraphs (a different font = likely italic/styled)
    const fontCharWeight = new Map<string, number>()
    for (const p of paragraphs) {
      if (p.isHeading || p.text.length < 10) continue
      fontCharWeight.set(p.fontName, (fontCharWeight.get(p.fontName) ?? 0) + p.text.length)
    }
    const bodyFontName = [...fontCharWeight.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? ''

    // Decide whether this page starts a new chapter.
    // It does when: its first paragraph is a heading AND we already have content.
    const pageStartsWithHeading = paragraphs.length > 0 && paragraphs[0].isHeading

    if (pageStartsWithHeading && accHtml.length > 0) {
      chapters.push({ pageNum: accPageNum, title: accTitle || `Page ${accPageNum}`, html: accHtml.join('\n'), figures: pageFigures })
      accHtml = []
      pageFigures = []
      accTitle = ''
      accPageNum = pageNum
      accLastBodyText = ''
      accLastBodyIdx = -1
      accLastWasBlockQuote = false
    } else if (accHtml.length === 0) {
      accPageNum = pageNum // first page of session
    }

    // Append this page's content to the accumulator.
    // First body paragraph of a continuation page is joined to the previous
    // accumulated paragraph when that paragraph ended without terminal punctuation.
    let isFirstBodyOfPage = !pageStartsWithHeading
    const pageHtmlStart = accHtml.length
    for (const para of paragraphs) {
      const text = para.text.trim()
      if (!text) continue
      const safe = escapeHtml(text)
      const isBlockQuote = !para.isHeading && para.minX > blockQuoteXThreshold
      if (para.isHeading) {
        // Attribution headings (reviewer/epigraph attributions) start with "—".
        // Render as a styled attribution paragraph rather than a chapter heading.
        const isAttribution = /^[—–‒-]/.test(text)
        if (isAttribution) {
          accHtml.push(`<p class="attribution">${safe}</p>`)
        } else {
          if (!accTitle) accTitle = text
          accHtml.push(`<h2>${safe}</h2>`)
        }
        accLastBodyText = ''
        accLastBodyIdx = -1
        accLastWasBlockQuote = false
        isFirstBodyOfPage = false
      } else if (isBlockQuote) {
        // A blockquote in a different font than the body is an epigraph (italic styled quote)
        const isEpigraph = bodyFontName !== '' && para.fontName !== bodyFontName
        const bqClass = isEpigraph ? ' class="epigraph"' : ''
        accHtml.push(`<blockquote${bqClass}><p>${safe}</p></blockquote>`)
        accLastBodyText = text
        accLastBodyIdx = accHtml.length - 1
        accLastWasBlockQuote = true
        isFirstBodyOfPage = false
      } else {
        // Cross-page sentence join: stitch continuation to the previous paragraph.
        // Skip when previous or current is a block quote to avoid mixing contexts.
        if (isFirstBodyOfPage && accLastBodyIdx >= 0 && !endsTerminally(accLastBodyText) && !accLastWasBlockQuote) {
          const joined = accLastBodyText.endsWith('-')
            ? accLastBodyText.slice(0, -1) + text          // de-hyphenate
            : accLastBodyText.trimEnd() + ' ' + text
          accHtml[accLastBodyIdx] = `<p>${escapeHtml(joined)}</p>`
          accLastBodyText = joined
        } else {
          accHtml.push(`<p>${safe}</p>`)
          accLastBodyText = text
          accLastBodyIdx = accHtml.length - 1
        }
        accLastWasBlockQuote = false
        isFirstBodyOfPage = false
      }
    }

    // Place the figure relative to the text that shares its page.
    if (pageFigure) {
      const block = figureHtml(pageFigure.id, pageNum)
      if (pageFigure.above) accHtml.splice(pageHtmlStart, 0, block)
      else accHtml.push(block)
      pageFigures.push({ id: pageFigure.id, jpeg: pageFigure.jpeg })
    }
  }

  // Flush any remaining accumulated content
  if (accHtml.length > 0) {
    chapters.push({ pageNum: accPageNum, title: accTitle || `Page ${accPageNum}`, html: accHtml.join('\n'), figures: pageFigures })
  }

  return { chapters, title: info['Title'] || '', author: info['Author'] || '' }
}

function buildEpubXml(id: string, title: string, author: string, chapterIds: string[], hasCover: boolean, figureIds: string[] = []): string {
  const figureManifest = figureIds
    .map((fid) => `\n    <item id="${fid}" href="images/${fid}.jpg" media-type="image/jpeg"/>`)
    .join('')
  const manifestItems = chapterIds
    .map((cid) => `    <item id="${cid}" href="chapters/${cid}.xhtml" media-type="application/xhtml+xml"/>`)
    .join('\n')

  const spineItems = chapterIds.map((cid) => `    <itemref idref="${cid}"/>`).join('\n')

  const coverManifest = hasCover
    ? `\n    <item id="cover-image" href="cover.jpg" media-type="image/jpeg" properties="cover-image"/>
    <item id="cover-page" href="cover.xhtml" media-type="application/xhtml+xml"/>`
    : ''

  const coverMeta = hasCover ? '\n    <meta name="cover" content="cover-image"/>' : ''
  const coverSpine = hasCover ? '\n    <itemref idref="cover-page" linear="yes"/>' : ''

  return `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" unique-identifier="bookid" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="bookid">${id}</dc:identifier>
    <dc:title>${escapeHtml(title)}</dc:title>
    <dc:creator>${escapeHtml(author)}</dc:creator>
    <dc:language>en</dc:language>
    <meta property="dcterms:modified">${new Date().toISOString().replace(/\.\d+Z$/, 'Z')}</meta>${coverMeta}
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>${coverManifest}${figureManifest}
${manifestItems}
  </manifest>
  <spine toc="ncx">${coverSpine}
    <itemref idref="nav"/>
${spineItems}
  </spine>
</package>`
}

function buildCoverXhtml(): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml">
<head>
  <title>Cover</title>
  <style>
    html, body { margin: 0; padding: 0; width: 100%; height: 100%; }
    img { width: 100%; height: 100%; object-fit: contain; display: block; }
  </style>
</head>
<body>
  <img src="../cover.jpg" alt="Cover"/>
</body>
</html>`
}

function buildNav(title: string, chapterIds: string[], chapterTitles: string[]): string {
  const navItems = chapterIds
    .map((cid, i) => `      <li><a href="chapters/${cid}.xhtml">${escapeHtml(chapterTitles[i] ?? `Page ${i + 1}`)}</a></li>`)
    .join('\n')

  return `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<head><title>${escapeHtml(title)}</title></head>
<body>
  <nav epub:type="toc">
    <h1>Table of Contents</h1>
    <ol>
${navItems}
    </ol>
  </nav>
</body>
</html>`
}

function buildNcx(id: string, title: string, chapterIds: string[], chapterTitles: string[]): string {
  const navPoints = chapterIds
    .map(
      (cid, i) => `  <navPoint id="np-${i + 1}" playOrder="${i + 1}">
    <navLabel><text>${escapeHtml(chapterTitles[i] ?? `Page ${i + 1}`)}</text></navLabel>
    <content src="chapters/${cid}.xhtml"/>
  </navPoint>`
    )
    .join('\n')

  return `<?xml version="1.0" encoding="UTF-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <head>
    <meta name="dtb:uid" content="${id}"/>
    <meta name="dtb:depth" content="1"/>
    <meta name="dtb:totalPageCount" content="0"/>
    <meta name="dtb:maxPageNumber" content="0"/>
  </head>
  <docTitle><text>${escapeHtml(title)}</text></docTitle>
  <navMap>
${navPoints}
  </navMap>
</ncx>`
}

function buildChapterXhtml(pageNum: number, html: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml">
<head>
  <title>Page ${pageNum}</title>
  <style>
    body { font-family: serif; line-height: 1.6; margin: 1em 2em; }
    h2 { font-size: 1.2em; font-weight: bold; margin: 1.5em 0 0.5em; }
    p { margin: 0.4em 0; }
    p.attribution { text-align: center; font-size: 0.9em; font-variant: small-caps; margin: 1.2em auto 0.3em; }
    blockquote { margin: 0.8em 2.5em; padding: 0; }
    blockquote p { margin: 0.3em 0; }
    blockquote.epigraph { font-style: italic; font-size: 0.95em; }
    figure.page-figure { margin: 1.2em 0; text-align: center; }
    figure.page-figure img { max-width: 100%; height: auto; }
  </style>
</head>
<body>
${html}
</body>
</html>`
}

export async function convertPdfToEpub(pdfBuffer: Buffer, options: ConvertOptions = {}): Promise<Buffer> {
  const [{ chapters, title: pdfTitle, author: pdfAuthor }, coverImage] = await Promise.all([
    extractChapters(pdfBuffer),
    extractCoverImage(pdfBuffer),
  ])

  if (chapters.length === 0) {
    throw new Error('No readable text found in this PDF')
  }

  const title = options.title || pdfTitle || 'Untitled'
  const author = options.author || pdfAuthor || 'Unknown'
  const bookId = `urn:uuid:${Date.now()}-${Math.random().toString(36).slice(2)}`
  const hasCover = coverImage !== null

  const chapterIds = chapters.map((ch) => `page-${String(ch.pageNum).padStart(4, '0')}`)
  const figures = chapters.flatMap((ch) => ch.figures ?? [])
  const chapterTitles = chapters.map((ch) => ch.title)

  const zip = new JSZip()

  // mimetype must be first and uncompressed
  zip.file('mimetype', 'application/epub+zip', { compression: 'STORE' })

  zip.file(
    'META-INF/container.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="EPUB/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`
  )

  const epubFolder = zip.folder('EPUB')!
  epubFolder.file('content.opf', buildEpubXml(bookId, title, author, chapterIds, hasCover, figures.map((f) => f.id)))
  epubFolder.file('nav.xhtml', buildNav(title, chapterIds, chapterTitles))
  epubFolder.file('toc.ncx', buildNcx(bookId, title, chapterIds, chapterTitles))

  if (hasCover && coverImage) {
    epubFolder.file('cover.jpg', coverImage)
    epubFolder.file('cover.xhtml', buildCoverXhtml())
  }

  if (figures.length > 0) {
    const imagesFolder = epubFolder.folder('images')!
    for (const fig of figures) imagesFolder.file(`${fig.id}.jpg`, fig.jpeg)
  }

  const chaptersFolder = epubFolder.folder('chapters')!
  for (let i = 0; i < chapters.length; i++) {
    chaptersFolder.file(
      `${chapterIds[i]}.xhtml`,
      buildChapterXhtml(chapters[i].pageNum, chapters[i].html)
    )
  }

  const buffer = await zip.generateAsync({
    type: 'nodebuffer',
    mimeType: 'application/epub+zip',
  })

  return buffer
}
