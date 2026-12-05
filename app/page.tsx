'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { upload } from '@vercel/blob/client'
import {
  MAX_DIRECT_BYTES,
  isResolved,
  needsBackend,
  noticeFor,
  usesStoredUpload,
  type UploadModeState,
} from '@/lib/upload-mode'

type Phase = 'idle' | 'uploading' | 'converting' | 'done' | 'error'

// Blob mode runs on Vercel, where the function has a duration cap worth
// respecting. Disk mode runs locally, where the only limit is patience —
// but the abort still exists, because Reset is disabled while busy and a
// conversion with no ceiling would strand the UI until a page reload.
const BLOB_TIMEOUT_MS = 100_000
const DISK_TIMEOUT_MS = 600_000

// fetch() reports no upload progress, so the disk path uses XHR to keep the
// progress bar behaving the same as the Vercel Blob path.
function uploadToDisk(file: File, onProgress: (pct: number) => void): Promise<string> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('POST', `/api/upload?fileName=${encodeURIComponent(file.name)}`)
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(Math.round((e.loaded / e.total) * 100))
    }
    xhr.onload = () => {
      let payload: { ref?: string; error?: string } = {}
      try { payload = JSON.parse(xhr.responseText) } catch {}
      if (xhr.status >= 200 && xhr.status < 300 && payload.ref) resolve(payload.ref)
      else reject(new Error(payload.error || 'Upload failed'))
    }
    xhr.onerror = () => reject(new Error('Upload failed'))
    xhr.send(file)
  })
}

function FileIcon() {
  return (
    <svg className="w-10 h-10 text-slate-400" fill="none" viewBox="0 0 24 24" stroke="currentColor">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5}
        d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414A1 1 0 0119 9.414V19a2 2 0 01-2 2z" />
    </svg>
  )
}

function Spinner() {
  return (
    <svg className="animate-spin w-5 h-5" fill="none" viewBox="0 0 24 24">
      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
      <path className="opacity-75" fill="currentColor"
        d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
    </svg>
  )
}

function CheckIcon() {
  return (
    <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
    </svg>
  )
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function triggerDownload(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = name
  document.body.appendChild(a)
  a.click()
  a.remove()
  URL.revokeObjectURL(url)
}

export default function Home() {
  const [file, setFile] = useState<File | null>(null)
  const [title, setTitle] = useState('')
  const [author, setAuthor] = useState('')
  const [phase, setPhase] = useState<Phase>('idle')
  const [progress, setProgress] = useState(0)
  const [error, setError] = useState('')
  const [isDragging, setIsDragging] = useState(false)
  const [mode, setMode] = useState<UploadModeState>('loading')
  const inputRef = useRef<HTMLInputElement>(null)

  // Check once on mount which upload backend this deployment has
  useEffect(() => {
    fetch('/api/upload')
      .then((r) => r.json())
      .then((d) => setMode((d.mode as UploadModeState) ?? null))
      .catch(() => setMode(null))
  }, [])

  const selectFile = useCallback((f: File) => {
    if (f.type !== 'application/pdf') {
      setError('Please select a PDF file.')
      return
    }
    setFile(f)
    setPhase('idle')
    setError('')
  }, [])

  const onDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault()
      setIsDragging(false)
      const f = e.dataTransfer.files[0]
      if (f) selectFile(f)
    },
    [selectFile]
  )

  const onConvert = async () => {
    if (!file) return

    setPhase('uploading')
    setProgress(0)
    setError('')

    const outName = file.name.replace(/\.pdf$/i, '') + '.epub'
    const controller = new AbortController()
    const timeoutMs = mode === 'disk' ? DISK_TIMEOUT_MS : BLOB_TIMEOUT_MS
    const timeout = setTimeout(() => controller.abort(), timeoutMs)

    async function convertFetch(res: Response) {
      if (!res.ok) {
        let msg = 'Conversion failed'
        try { const d = await res.json(); msg = d.error || msg } catch {}
        throw new Error(msg)
      }
      return res.blob()
    }

    try {
      // ── Large file path: store first, then convert from the reference ──
      if (usesStoredUpload(mode, file.size)) {
        const storageRef =
          mode === 'blob'
            ? (
                await upload(file.name, file, {
                  access: 'public',
                  handleUploadUrl: '/api/upload',
                  onUploadProgress: ({ percentage }) => setProgress(Math.round(percentage)),
                })
              ).url
            : await uploadToDisk(file, setProgress)

        setPhase('converting')

        const res = await fetch('/api/convert', {
          method: 'POST',
          signal: controller.signal,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            storageRef,
            fileName: file.name,
            title: title.trim() || undefined,
            author: author.trim() || undefined,
          }),
        })

        triggerDownload(await convertFetch(res), outName)
        setPhase('done')
        return
      }

      // ── Direct upload path (≤ 4 MB, or no stored-upload backend at all) ──
      if (needsBackend(mode, file.size)) {
        throw new Error(
          `File is ${formatSize(file.size)}. Files over 4 MB require Vercel Blob Storage — ` +
          'add it in your Vercel project under Storage → Blob.'
        )
      }

      setProgress(50)
      const form = new FormData()
      form.append('file', file)
      form.append('fileName', file.name)
      if (title.trim()) form.append('title', title.trim())
      if (author.trim()) form.append('author', author.trim())

      setPhase('converting')

      const res = await fetch('/api/convert', {
        method: 'POST',
        signal: controller.signal,
        body: form,
      })

      triggerDownload(await convertFetch(res), outName)
      setPhase('done')
    } catch (e) {
      const msg = (e as Error).message
      setError(
        msg.includes('abort') || msg.includes('signal')
          ? mode === 'disk'
            ? 'Conversion took longer than 10 minutes and was stopped. Try a smaller PDF.'
            : 'Conversion timed out. Try a smaller PDF or check your Vercel plan limits.'
          : msg
      )
      setPhase('error')
    } finally {
      clearTimeout(timeout)
    }
  }

  const reset = () => {
    setFile(null)
    setPhase('idle')
    setError('')
    setProgress(0)
    setTitle('')
    setAuthor('')
  }

  const busy = phase === 'uploading' || phase === 'converting'
  const notice = noticeFor(mode)
  const needsBlob = file !== null && needsBackend(mode, file.size)

  return (
    <main className="min-h-screen bg-gradient-to-br from-slate-100 to-blue-50 flex items-center justify-center px-4 py-12">
      <div className="w-full max-w-md">
        <div className="mb-8 text-center">
          <h1 className="text-3xl font-bold text-slate-800 tracking-tight">PDF → EPUB</h1>
          <p className="mt-2 text-slate-500 text-sm">
            Convert PDF files to readable EPUB e-books
          </p>
          {notice === 'four-mb-limit' && (
            <p className="mt-2 text-xs text-amber-600 bg-amber-50 border border-amber-200 rounded-lg px-3 py-1.5">
              Direct upload mode — files up to 4 MB supported
            </p>
          )}
          {notice === 'local-disk' && (
            <p className="mt-2 text-xs text-slate-500 bg-slate-100 border border-slate-200 rounded-lg px-3 py-1.5">
              Local disk storage — no size limit
            </p>
          )}
        </div>

        <div className="bg-white rounded-2xl shadow-md border border-slate-200 p-6 space-y-5">
          {/* Drop zone */}
          <div
            onDrop={onDrop}
            onDragOver={(e) => { e.preventDefault(); setIsDragging(true) }}
            onDragLeave={() => setIsDragging(false)}
            onClick={() => !busy && inputRef.current?.click()}
            className={[
              'relative flex flex-col items-center justify-center gap-3',
              'rounded-xl border-2 border-dashed py-10 px-4 cursor-pointer',
              'transition-colors duration-150',
              busy ? 'pointer-events-none opacity-60' : '',
              isDragging ? 'border-blue-500 bg-blue-50'
                : file ? 'border-green-400 bg-green-50'
                : 'border-slate-300 bg-slate-50 hover:border-blue-400 hover:bg-blue-50',
            ].join(' ')}
          >
            <input
              ref={inputRef}
              type="file"
              accept="application/pdf,.pdf"
              className="hidden"
              onChange={(e) => e.target.files?.[0] && selectFile(e.target.files[0])}
            />
            <FileIcon />
            {file ? (
              <div className="text-center">
                <p className="font-medium text-slate-700 text-sm break-all">{file.name}</p>
                <p className="text-xs text-slate-400 mt-1">{formatSize(file.size)}</p>
              </div>
            ) : (
              <div className="text-center">
                <p className="text-slate-600 text-sm font-medium">Drag & drop your PDF here</p>
                <p className="text-slate-400 text-xs mt-1">or click to browse</p>
              </div>
            )}
          </div>

          {/* Large-file warning */}
          {needsBlob && (
            <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
              This file is over 4 MB. Add Vercel Blob Storage to your project to convert large files.
            </p>
          )}

          {/* Optional metadata */}
          <div className="space-y-3">
            <input
              type="text"
              placeholder="Book title (optional)"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              disabled={busy}
              className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm
                text-slate-700 placeholder:text-slate-400 focus:outline-none
                focus:ring-2 focus:ring-blue-300 disabled:opacity-50"
            />
            <input
              type="text"
              placeholder="Author (optional)"
              value={author}
              onChange={(e) => setAuthor(e.target.value)}
              disabled={busy}
              className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm
                text-slate-700 placeholder:text-slate-400 focus:outline-none
                focus:ring-2 focus:ring-blue-300 disabled:opacity-50"
            />
          </div>

          {/* Progress */}
          {busy && (
            <div className="space-y-1">
              <div className="flex justify-between text-xs text-slate-500">
                <span>{phase === 'uploading' ? 'Uploading…' : 'Converting…'}</span>
                {phase === 'uploading' && <span>{progress}%</span>}
              </div>
              <div className="h-1.5 w-full bg-slate-100 rounded-full overflow-hidden">
                {phase === 'uploading' ? (
                  <div className="h-full bg-blue-500 transition-all duration-200" style={{ width: `${progress}%` }} />
                ) : (
                  <div className="h-full bg-blue-500 animate-pulse w-full" />
                )}
              </div>
            </div>
          )}

          {/* Success */}
          {phase === 'done' && (
            <div className="flex items-center gap-2 rounded-lg bg-green-50 border border-green-200 px-3 py-2.5 text-sm text-green-700">
              <CheckIcon />
              <span>EPUB downloaded successfully!</span>
            </div>
          )}

          {/* Error */}
          {phase === 'error' && error && (
            <div className="rounded-lg bg-red-50 border border-red-200 px-3 py-2.5 text-sm text-red-700">
              {error}
            </div>
          )}

          {/* Actions */}
          <div className="flex gap-3">
            <button
              onClick={onConvert}
              disabled={!file || busy || needsBlob || !isResolved(mode)}
              className="flex-1 flex items-center justify-center gap-2 rounded-lg
                bg-blue-600 hover:bg-blue-700 disabled:bg-blue-300 disabled:cursor-not-allowed
                text-white font-medium text-sm py-2.5 transition-colors duration-150"
            >
              {busy && <Spinner />}
              {phase === 'uploading' ? 'Uploading…' : phase === 'converting' ? 'Converting…' : 'Convert to EPUB'}
            </button>

            {(file || phase === 'done' || phase === 'error') && (
              <button
                onClick={reset}
                disabled={busy}
                className="px-4 rounded-lg border border-slate-200 text-slate-600 text-sm
                  hover:bg-slate-50 disabled:opacity-40 transition-colors duration-150"
              >
                Reset
              </button>
            )}
          </div>
        </div>

        <p className="mt-6 text-center text-xs text-slate-400">
          Files are deleted from storage immediately after conversion.
        </p>
      </div>
    </main>
  )
}
