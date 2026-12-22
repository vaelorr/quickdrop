import JSZip from 'jszip'
import type { Item } from './transfers'

export type Received = Extract<Item, { type: 'file' }> & { url: string }

function entryName(name: string, used: Set<string>) {
  const clean = name.replace(/[\\/:]/g, '_').replace(/[. ]+$/, '') || 'file'
  const dot = clean.lastIndexOf('.')
  const stem = dot > 0 ? clean.slice(0, dot) : clean
  const ext = clean.slice(stem.length)
  let candidate = clean
  for (let i = 2; used.has(candidate.toLowerCase()); i++) candidate = stem + ' (' + i + ')' + ext
  used.add(candidate.toLowerCase())
  return candidate
}

export async function archive(files: Received[], signal: AbortSignal) {
  const zip = new JSZip()
  const used = new Set<string>()
  for (const file of files) {
    // Only local object URLs created for completed transfers are read here.
    const response = await fetch(file.url, { signal })
    const bytes = await response.arrayBuffer()
    if (!response.ok || bytes.byteLength !== file.size) throw new Error('Incomplete file')
    zip.file(entryName(file.name, used), bytes)
  }
  // STORE preserves the original bytes. Assemble the output in Blob parts
  // to avoid allocating another contiguous buffer the size of the archive.
  return new Promise<Blob>((resolve, reject) => {
    const parts: Blob[] = []
    let batch: BlobPart[] = []
    let length = 0
    const stream = zip.generateInternalStream({ type: 'uint8array', streamFiles: true, compression: 'STORE' })
    stream.on('data', bytes => {
      if (signal.aborted) {
        stream.pause()
        reject(signal.reason)
        return
      }
      batch.push(bytes as Uint8Array<ArrayBuffer>)
      length += bytes.length
      if (length >= 1024 * 1024) {
        parts.push(new Blob(batch))
        batch = []
        length = 0
      }
    })
    stream.on('error', reject)
    stream.on('end', () => resolve(new Blob([...parts, ...batch], { type: 'application/zip' })))
    stream.resume()
  })
}
