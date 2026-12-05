import { handleUpload, type HandleUploadBody } from '@vercel/blob/client'
import { NextResponse } from 'next/server'
import { getStorage, MAX_UPLOAD_BYTES, StorageLimitError } from '@/lib/storage'

// GET — lets the client discover which upload path is available
export async function GET() {
  return NextResponse.json({ mode: getStorage()?.mode ?? null })
}

export async function POST(request: Request): Promise<NextResponse> {
  const storage = getStorage()

  if (!storage) {
    return NextResponse.json(
      { error: 'Blob Storage is not configured on this deployment.' },
      { status: 503 }
    )
  }

  if (storage.mode === 'disk') {
    const fileName = new URL(request.url).searchParams.get('fileName') ?? ''
    if (!fileName.toLowerCase().endsWith('.pdf')) {
      return NextResponse.json({ error: 'Only PDF files are allowed' }, { status: 400 })
    }
    if (!request.body) {
      return NextResponse.json({ error: 'No file provided' }, { status: 400 })
    }
    try {
      const ref = await storage.write(request.body)
      return NextResponse.json({ ref })
    } catch (error) {
      if (error instanceof StorageLimitError) {
        const limitMb = Math.round(MAX_UPLOAD_BYTES / (1024 * 1024))
        return NextResponse.json(
          { error: `File exceeds the ${limitMb} MB upload limit.` },
          { status: 413 }
        )
      }
      return NextResponse.json({ error: (error as Error).message }, { status: 500 })
    }
  }

  const body = (await request.json()) as HandleUploadBody

  try {
    const jsonResponse = await handleUpload({
      body,
      request,
      onBeforeGenerateToken: async (pathname: string) => {
        if (!pathname.toLowerCase().endsWith('.pdf')) {
          throw new Error('Only PDF files are allowed')
        }
        return {
          allowedContentTypes: ['application/pdf'],
          maximumSizeInBytes: MAX_UPLOAD_BYTES,
        }
      },
      onUploadCompleted: async ({ blob }) => {
        console.log('Upload completed:', blob.url)
      },
    })

    return NextResponse.json(jsonResponse)
  } catch (error) {
    return NextResponse.json({ error: (error as Error).message }, { status: 400 })
  }
}
