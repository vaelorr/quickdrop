export interface Transport {
  readonly dataChannel: RTCDataChannel
  readonly open: boolean
  send(data: object): void | Promise<void>
}

const CHUNK = 16 * 1024
const HIGH_WATER = 256 * 1024
const BATCH = 1024 * 1024
export const MAX_TEXT = 32_000
export type Direction = 'incoming' | 'outgoing'
export type Message = { type: 'text'; content: string; timestamp: number }
type Header = { type: 'file'; id: string; name: string; size: number; mime: string }
type Control = Header | Message | { type: 'end' | 'saved' | 'abort'; id: string }
export type Item = { key: string; direction: Direction } & (Message | {
  type: 'file'
  name: string
  size: number
  status: 'queued' | 'active' | 'complete' | 'failed'
  bytes: number
  speed: number
  url?: string
  image?: boolean
})

export function save(url: string, name: string) {
  const a = document.createElement('a')
  a.href = url
  a.download = name
  document.body.append(a)
  a.click()
  a.remove()
}

export function uid() {
  return Array.from(crypto.getRandomValues(new Uint8Array(12)), n => n.toString(16).padStart(2, '0')).join('')
}

function waitForRoom(channel: RTCDataChannel) {
  return new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer)
      channel.removeEventListener('bufferedamountlow', finish)
      channel.removeEventListener('close', finish)
      resolve()
    }
    const timer = setTimeout(finish, 100)
    channel.addEventListener('bufferedamountlow', finish)
    channel.addEventListener('close', finish)
  })
}

class Progress {
  bytes = 0
  private last = performance.now()
  private lastBytes = 0
  private speed = 0
  constructor(public header: Header, public direction: Direction, private update: (item: Item) => void) {}

  report(status: Extract<Item, {type: 'file'}>['status'], url?: string) {
    const now = performance.now()
    const elapsed = now - this.last
    if (status === 'active' && this.bytes && elapsed < 100) return
    if (elapsed > 0 && this.bytes > this.lastBytes) {
      const rate = (this.bytes - this.lastBytes) * 1000 / elapsed
      const weight = this.lastBytes ? 1 - Math.exp(-elapsed / 600) : 1
      this.speed += weight * (rate - this.speed)
    }
    this.lastBytes = this.bytes
    this.last = now
    const { id, name, size, mime } = this.header
    this.update({
      type: 'file', key: this.direction + id, name, size, bytes: this.bytes,
      direction: this.direction, status, url, speed: this.speed,
      image: /^image\/(png|jpeg|webp|gif|avif|bmp|heic|heif)$/i.test(mime),
    })
  }
}

// Keep at most 1 MiB of received ArrayBuffers in JS. The final Blob references
// immutable Blob parts instead of copying a whole video into a contiguous array.
class Incoming extends Progress {
  parts: Blob[] = []
  batch: ArrayBuffer[] = []
  append(chunk: ArrayBuffer) {
    if (chunk.byteLength !== Math.min(CHUNK, this.header.size - this.bytes) || !chunk.byteLength)
      throw new Error('Unexpected chunk length')
    this.batch.push(chunk)
    this.bytes += chunk.byteLength
    if (this.bytes % BATCH === 0 || this.bytes === this.header.size) {
      this.parts.push(new Blob(this.batch))
      this.batch = []
    }
    this.report('active')
  }

  finish() {
    if (this.bytes !== this.header.size) throw new Error('Incomplete file')
    const blob = new Blob(this.parts, { type: this.header.mime })
    if (blob.size !== this.header.size) throw new Error('Invalid file size')
    return URL.createObjectURL(blob)
  }
}

// One ordered file stream in each direction. Text and receipts may interleave
// with chunks. Only the receiver can confirm a successful transfer.
export class Transfers {
  private incoming?: Incoming
  private queue: { file: File; progress: Progress }[] = []
  private receipt?: { id: string; resolve: () => void; reject: () => void }
  private stopped = false
  constructor(
    private conn: Transport,
    private update: (item: Item) => void,
    private received: (url: string, name: string) => void,
    private fail: () => void,
  ) {
    conn.dataChannel.bufferedAmountLowThreshold = HIGH_WATER / 2
  }

  private async write(data: Control | ArrayBuffer) {
    const channel = this.conn.dataChannel
    const start = performance.now()
    while (!this.stopped && channel?.bufferedAmount >= HIGH_WATER) {
      if (performance.now() - start > 60_000) throw new Error('Transfer stalled')
      await waitForRoom(channel)
    }
    if (this.stopped || !this.conn.open || channel?.readyState !== 'open') throw new Error('Closed')
    await this.conn.send(data)
  }

  async sendText(content: string) {
    const message: Message = { type: 'text', content, timestamp: Date.now() }
    try {
      await this.write(message)
      if (!this.stopped) this.update({ ...message, direction: 'outgoing', key: uid() })
    } catch { if (!this.stopped) this.fail() }
  }

  sendFiles(files: File[]) {
    const idle = !this.queue.length
    for (const file of files) {
      const header: Header = { type: 'file', id: uid(), name: file.name, size: file.size, mime: file.type }
      const progress = new Progress(header, 'outgoing', this.update)
      this.queue.push({ file, progress })
      progress.report('queued')
    }
    if (idle) void this.pump()
  }

  private async pump() {
    while (!this.stopped && this.queue.length) {
      const { file, progress } = this.queue[0]
      const { id } = progress.header
      try {
        progress.report('active')
        await this.write(progress.header)
        while (progress.bytes < file.size) {
          const chunk = await file.slice(progress.bytes, progress.bytes + CHUNK).arrayBuffer()
          if (!chunk.byteLength) throw new Error('File unavailable')
          await this.write(chunk)
          progress.bytes += chunk.byteLength
          progress.report('active')
        }
        await this.write({ type: 'end', id })
        await new Promise<void>((resolve, reject) => {
          const timeout = setTimeout(reject, 60_000)
          this.receipt = {
            id, resolve: () => { clearTimeout(timeout); resolve() },
            reject: () => { clearTimeout(timeout); reject() },
          }
        })
        if (!this.stopped) progress.report('complete')
      } catch {
        if (this.stopped) return
        progress.report('failed')
        if (this.receipt) return this.fail()
        try { await this.write({ type: 'abort', id }) }
        catch { if (!this.stopped) this.fail(); return }
      } finally {
        this.receipt = undefined
      }
      this.queue.shift()
    }
  }

  read(raw: unknown) {
    if (this.stopped) return
    // PeerJS returns a Uint8Array for reassembled frames above its internal
    // MTU, and a plain ArrayBuffer for smaller frames (often the last slice).
    if (this.incoming && raw instanceof Uint8Array && raw.buffer instanceof ArrayBuffer) {
      const bytes = raw.byteOffset === 0 && raw.byteLength === raw.buffer.byteLength
        ? raw.buffer : raw.slice().buffer
      return this.incoming.append(bytes)
    }
    if (raw instanceof ArrayBuffer && this.incoming) return this.incoming.append(raw)
    if (!raw || typeof raw !== 'object') throw new Error('Unexpected data')
    const data = raw as Control
    switch (data.type) {
      case 'text':
        if (typeof data.content !== 'string' || !data.content.trim() ||
          data.content.length > MAX_TEXT || !Number.isFinite(data.timestamp)) break
        return this.update({ key: uid(), direction: 'incoming', type: 'text',
          content: data.content, timestamp: data.timestamp })
      case 'file':
        if (this.incoming || typeof data.id !== 'string' || !/^[a-f0-9]{24}$/.test(data.id) ||
          typeof data.name !== 'string' || !data.name || data.name.length > 1024 ||
          typeof data.mime !== 'string' || data.mime.length > 255 ||
          !Number.isSafeInteger(data.size) || data.size < 0) break
        this.incoming = new Incoming({ ...data, name: data.name.replace(/[\\/\u0000-\u001f\u202a-\u202e]/g, '_') }, 'incoming', this.update)
        return this.incoming.report('active')
      case 'abort':
        if (!this.incoming || this.incoming.header.id !== data.id) break
        this.incoming.report('failed')
        this.incoming = undefined
        return
      case 'end': {
        if (!this.incoming || this.incoming.header.id !== data.id) break
        const url = this.incoming.finish()
        this.incoming.report('complete', url)
        this.received(url, this.incoming.header.name)
        this.incoming = undefined
        void this.write({ type: 'saved', id: data.id }).catch(() => { if (!this.stopped) this.fail() })
        return
      }
      case 'saved':
        if (this.receipt && this.receipt.id === data.id) return this.receipt.resolve()
    }
    throw new Error('Invalid transfer message')
  }

  stop() {
    this.stopped = true
    this.receipt?.reject()
    this.incoming?.report('failed')
    this.incoming = undefined
    for (const entry of this.queue) entry.progress.report('failed')
    this.queue = []
  }
}
