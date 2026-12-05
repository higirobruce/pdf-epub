import JSZip from 'jszip'

interface ConvertOptions {
  title?: string
  author?: string
}

interface Chapter {
  pageNum: number
  title: string // first heading on page, or "Page N" fallback
  html: string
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
    .replace(/[-]/g, '') // Private Use Area — unmapped glyphs
    .replace(/�/g, '')           // Unicode replacement character
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '') // stray control chars
}

// Load once per module (cached across warm invocations in serverless)
// eslint-disable-next-line @typescript-eslint/no-require-imports
const pdfjsLib = require('pdfjs-dist') as typeof import('pdfjs-dist')
pdfjsLib.GlobalWorkerOptions.workerSrc = ''

interface LineInfo {
  y: number
  text: string
  fontSize: number // max font size seen on this line (from transform[3])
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

  for (let pageNum = 1; pageNum <= doc.numPages; pageNum++) {
    const page = await doc.getPage(pageNum)
    const content = await page.getTextContent()

    // Group text items into lines by rounded Y, tracking max font size per line
    const lineMap = new Map<number, { parts: string[]; maxFontSize: number }>()
    for (const item of content.items) {
      if (!('str' in item)) continue
      const s = cleanStr(item.str)
      if (!s) continue
      const y = Math.round(item.transform[5])
      const fontSize = Math.abs(item.transform[3]) // vertical scale ≈ font size
      if (!lineMap.has(y)) lineMap.set(y, { parts: [], maxFontSize: 0 })
      const entry = lineMap.get(y)!
      entry.parts.push(s)
      entry.maxFontSize = Math.max(entry.maxFontSize, fontSize)
    }
    if (lineMap.size === 0) continue

    // Build sorted (top→bottom) line list
    const lines: LineInfo[] = Array.from(lineMap.entries())
      .sort((a, b) => b[0] - a[0])
      .map(([y, { parts, maxFontSize }]) => ({ y, text: parts.join('').trim(), fontSize: maxFontSize }))
      .filter((l) => l.text.length > 0)

    if (lines.length === 0) continue

    // Find body font size: the size that accounts for the most text characters
    const sizeWeight = new Map<number, number>()
    for (const line of lines) {
      const size = Math.round(line.fontSize)
      sizeWeight.set(size, (sizeWeight.get(size) ?? 0) + line.text.length)
    }
    const bodyFontSize = [...sizeWeight.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 12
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
    const paragraphs: { text: string; isHeading: boolean }[] = []
    let current = { text: lines[0].text, isHeading: isHeadingLine(lines[0]) }

    for (let i = 1; i < lines.length; i++) {
      const line = lines[i]
      const gap = lines[i - 1].y - line.y
      const lineIsHeading = isHeadingLine(line)

      if (lineIsHeading || current.isHeading || gap > paraBreakThreshold) {
        if (current.text.trim()) paragraphs.push(current)
        current = { text: line.text, isHeading: lineIsHeading }
      } else if (current.text.endsWith('-')) {
        // De-hyphenate split words
        current.text = current.text.slice(0, -1) + line.text
      } else {
        current.text += ' ' + line.text
      }
    }
    if (current.text.trim()) paragraphs.push(current)

    // Build HTML and extract first heading as chapter title
    let chapterTitle = ''
    const htmlParts: string[] = []

    for (const para of paragraphs) {
      const text = para.text.trim()
      if (!text) continue
      const safe = escapeHtml(text)
      if (para.isHeading) {
        if (!chapterTitle) chapterTitle = text
        htmlParts.push(`<h2>${safe}</h2>`)
      } else {
        htmlParts.push(`<p>${safe}</p>`)
      }
    }

    if (htmlParts.length > 0) {
      chapters.push({
        pageNum,
        title: chapterTitle || `Page ${pageNum}`,
        html: htmlParts.join('\n'),
      })
    }
  }

  return { chapters, title: info['Title'] || '', author: info['Author'] || '' }
}

function buildEpubXml(id: string, title: string, author: string, chapterIds: string[]): string {
  const manifestItems = chapterIds
    .map((cid) => `    <item id="${cid}" href="chapters/${cid}.xhtml" media-type="application/xhtml+xml"/>`)
    .join('\n')

  const spineItems = chapterIds.map((cid) => `    <itemref idref="${cid}"/>`).join('\n')

  return `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" unique-identifier="bookid" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="bookid">${id}</dc:identifier>
    <dc:title>${escapeHtml(title)}</dc:title>
    <dc:creator>${escapeHtml(author)}</dc:creator>
    <dc:language>en</dc:language>
    <meta property="dcterms:modified">${new Date().toISOString().replace(/\.\d+Z$/, 'Z')}</meta>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
${manifestItems}
  </manifest>
  <spine toc="ncx">
    <itemref idref="nav"/>
${spineItems}
  </spine>
</package>`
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
  </style>
</head>
<body>
${html}
</body>
</html>`
}

export async function convertPdfToEpub(pdfBuffer: Buffer, options: ConvertOptions = {}): Promise<Buffer> {
  const { chapters, title: pdfTitle, author: pdfAuthor } = await extractChapters(pdfBuffer)

  if (chapters.length === 0) {
    throw new Error('No readable text found in this PDF')
  }

  const title = options.title || pdfTitle || 'Untitled'
  const author = options.author || pdfAuthor || 'Unknown'
  const bookId = `urn:uuid:${Date.now()}-${Math.random().toString(36).slice(2)}`

  const chapterIds = chapters.map((ch) => `page-${String(ch.pageNum).padStart(4, '0')}`)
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
  epubFolder.file('content.opf', buildEpubXml(bookId, title, author, chapterIds))
  epubFolder.file('nav.xhtml', buildNav(title, chapterIds, chapterTitles))
  epubFolder.file('toc.ncx', buildNcx(bookId, title, chapterIds, chapterTitles))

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
