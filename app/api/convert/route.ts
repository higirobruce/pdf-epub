import { NextResponse } from 'next/server'
import { convertPdfToEpub } from '@/lib/pdf-to-epub'
import { getStorage, StorageReadError } from '@/lib/storage'

export const maxDuration = 60

async function respond(epubBuffer: Buffer, outName: string) {
  // Slice to the exact bytes: Buffer.buffer can be a larger shared pool
  const body = epubBuffer.buffer.slice(
    epubBuffer.byteOffset,
    epubBuffer.byteOffset + epubBuffer.byteLength
  ) as ArrayBuffer
  return new Response(body, {
    headers: {
      'Content-Type': 'application/epub+zip',
      'Content-Disposition': `attachment; filename="${outName}"`,
      'Content-Length': String(epubBuffer.byteLength),
    },
  })
}

export async function POST(request: Request) {
  const contentType = request.headers.get('content-type') ?? ''

  // ── Direct upload (no Blob Storage required, works up to ~4 MB) ──
  if (contentType.includes('multipart/form-data')) {
    const form = await request.formData()
    const file = form.get('file')
    if (!file || typeof file === 'string') {
      return NextResponse.json({ error: 'No file provided' }, { status: 400 })
    }
    const title = (form.get('title') as string | null) ?? undefined
    const author = (form.get('author') as string | null) ?? undefined
    const fileName = (form.get('fileName') as string | null) ?? 'converted.pdf'

    const pdfBuffer = Buffer.from(await file.arrayBuffer())

    try {
      const epubBuffer = await convertPdfToEpub(pdfBuffer, { title, author })
      const outName = fileName.replace(/\.pdf$/i, '') + '.epub'
      return respond(epubBuffer, outName)
    } catch (error) {
      return NextResponse.json(
        { error: 'Conversion failed: ' + (error as Error).message },
        { status: 500 }
      )
    }
  }

  // ── Stored upload (large files: Vercel Blob in production, local disk in dev) ──
  const { storageRef, fileName, title, author } = (await request.json()) as {
    storageRef: string
    fileName?: string
    title?: string
    author?: string
  }

  if (!storageRef) {
    return NextResponse.json({ error: 'No storage reference provided' }, { status: 400 })
  }

  const storage = getStorage()
  if (!storage) {
    return NextResponse.json({ error: 'Storage is not configured on this deployment.' }, { status: 503 })
  }

  let pdfBuffer: Buffer
  try {
    pdfBuffer = await storage.read(storageRef)
  } catch (error) {
    if (error instanceof StorageReadError) {
      return NextResponse.json({ error: 'Failed to retrieve uploaded file' }, { status: 500 })
    }
    // Anything else still reaches the user described, rather than as a
    // bodiless 500 the client can only render as a bare "Conversion failed".
    return NextResponse.json(
      { error: 'Conversion failed: ' + (error as Error).message },
      { status: 500 }
    )
  }

  try {
    const epubBuffer = await convertPdfToEpub(pdfBuffer, { title, author })
    storage.remove(storageRef).catch(() => {})
    const outName = (fileName ?? 'converted').replace(/\.pdf$/i, '') + '.epub'
    return respond(epubBuffer, outName)
  } catch (error) {
    storage.remove(storageRef).catch(() => {})
    return NextResponse.json(
      { error: 'Conversion failed: ' + (error as Error).message },
      { status: 500 }
    )
  }
}
