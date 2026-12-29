import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'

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
type Result = { type: 'result'; id: string; status: 'complete' | 'failed' | 'cancelled'; digest?: string }
type Packet = Message | Result | (Header & { paused: boolean })
  | { type: 'sync'; sending: string | null }
  | { type: 'accept'; id: string; offset: number }
  | { type: 'pause' | 'requestPause'; id: string; paused: boolean }
  | { type: 'abort'; id: string; failed: boolean }
  | { type: 'end'; id: string; digest: string }

export type Action = 'pause' | 'resume' | 'cancel' | 'retry'
type Status = 'queued' | 'active' | 'paused' | 'waiting' | 'verifying' | Result['status']
export type Item = { key: string; direction: Direction } & (Message | {
  type: 'file'
  name: string
  size: number
  status: Status
  bytes: number
  speed: number
  url?: string
  image?: boolean
  digest?: string
  error?: string
  retryable?: boolean
})

export function finished(item: Item) {
  return item.type === 'text' || ['complete', 'failed', 'cancelled'].includes(item.status)
}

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

type Update = (item: Item) => void
class Progress {
  bytes = 0
  paused = false
  hash = sha256.create()
  private last = performance.now()
  private lastBytes = 0
  private speed = 0
  constructor(public header: Header, public direction: Direction, private update: Update) {}

  get key() { return this.direction + this.header.id }

  report(status: Status, result?: { digest?: string; url?: string; error?: string; retryable?: boolean }) {
    const { name, size, mime } = this.header
    this.update({
      type: 'file', key: this.key, name, size, bytes: this.bytes,
      direction: this.direction, status, speed: this.speed, ...result,
      image: /^image\/(png|jpeg|webp|gif|avif|bmp|heic|heif)$/i.test(mime),
    })
  }

  progress(reset = false) {
    const now = performance.now()
    const elapsed = now - this.last
    if (!reset && elapsed < 100) return
    if (reset) this.speed = 0
    else {
      const rate = (this.bytes - this.lastBytes) * 1000 / elapsed
      const weight = this.speed ? 1 - Math.exp(-elapsed / 600) : 1
      this.speed += weight * (rate - this.speed)
    }
    this.lastBytes = this.bytes
    this.last = now
    this.report(this.paused ? 'paused' : 'active')
  }
}

class Outgoing extends Progress {
  accepted = false
  awaitingReceipt = false
  hashed = 0
  digest?: string
  constructor(public file: File, update: Update) {
    super({ type: 'file', id: uid(), name: file.name, size: file.size, mime: file.type }, 'outgoing', update)
  }
}

// Group incoming bytes in immutable Blob parts, without ever reading the
// entire file into an ArrayBuffer for either hashing or downloading.
class Incoming extends Progress {
  private parts: Blob[] = []
  private batch: ArrayBuffer[] = []

  append(chunk: ArrayBuffer) {
    if (chunk.byteLength !== Math.min(CHUNK, this.header.size - this.bytes) || !chunk.byteLength)
      return false
    this.hash.update(new Uint8Array(chunk))
    this.batch.push(chunk)
    this.bytes += chunk.byteLength
    if (this.bytes % BATCH === 0 || this.bytes === this.header.size) {
      this.parts.push(new Blob(this.batch))
      this.batch = []
    }
    this.progress()
    return true
  }

  finish(expected: string) {
    const digest = bytesToHex(this.hash.digest())
    if (this.bytes !== this.header.size || digest !== expected) return
    const blob = new Blob(this.parts, { type: this.header.mime })
    if (blob.size !== this.header.size) return
    return { digest, url: URL.createObjectURL(blob) }
  }
}

// One reliable, ordered binary stream in each direction. The receiver owns
// the resume offset. Only the sender starts a new stream or retries a file.
export class Transfers {
  private conn?: Transport
  private incoming?: Incoming
  private queue: Outgoing[] = []
  private retryable = new Map<string, File>()
  private lastResult?: Result
  private generation = 0
  private deadline?: ReturnType<typeof setTimeout>

  constructor(
    private update: Update,
    private received: (url: string, name: string) => void,
    private fail: () => void,
  ) {}

  connect(conn: Transport) {
    this.conn = conn
    conn.dataChannel.bufferedAmountLowThreshold = HIGH_WATER / 2
    this.send({ type: 'sync', sending: this.queue[0]?.header.id ?? null })
    this.offer()
  }

  suspend() {
    this.conn = undefined
    this.generation++
    clearTimeout(this.deadline)
    this.incoming?.report('waiting')
    this.queue[0]?.report('waiting')
  }

  stop() {
    this.suspend()
    this.incoming?.report('cancelled')
    this.incoming = undefined
    for (const entry of this.queue) entry.report('cancelled')
    this.queue = []
    this.clearHistory()
  }

  clearHistory() { this.retryable.clear() }

  private send(data: Packet | ArrayBuffer) {
    const link = this.conn
    if (!link) return false
    try {
      if (!link.open || link.dataChannel.readyState !== 'open') throw new Error('Closed')
      const sent = link.send(data)
      if (sent) void sent.catch(() => { if (this.conn === link) this.fail() })
      return true
    } catch {
      this.fail()
      return false
    }
  }

  sendText(content: string) {
    const message: Message = { type: 'text', content, timestamp: Date.now() }
    if (this.send(message)) this.update({ ...message, direction: 'outgoing', key: uid() })
  }

  sendFiles(files: File[]) {
    const idle = !this.queue.length
    for (const file of files) {
      const entry = new Outgoing(file, this.update)
      this.queue.push(entry)
      entry.report('queued')
    }
    if (idle) this.offer()
  }

  act(key: string, action: Action) {
    if (action === 'retry') {
      const file = this.retryable.get(key)
      if (file && this.conn) {
        this.retryable.delete(key)
        this.sendFiles([file])
        return true
      }
      return false
    }
    const receiver = this.incoming
    if (receiver?.key === key) {
      const id = receiver.header.id
      if (action === 'cancel') {
        receiver.report('cancelled')
        this.reply({ type: 'result', id, status: 'cancelled' })
      } else {
        this.send({ type: 'requestPause', id, paused: action === 'pause' })
      }
      return
    }
    const sender = this.queue.find(entry => entry.key === key)
    if (!sender) return
    if (action === 'cancel') this.abort(sender, false)
    else if (sender === this.queue[0]) this.pause(sender, action === 'pause')
  }

  private pause(entry: Outgoing, paused: boolean) {
    if (entry.awaitingReceipt || entry.paused === paused || !this.conn) return
    entry.paused = paused
    this.generation++
    entry.progress(true)
    this.send({ type: 'pause', id: entry.header.id, paused })
    if (entry.accepted && !paused) void this.pump(entry)
  }

  private abort(entry: Outgoing, failed: boolean) {
    const active = this.queue[0] === entry
    if (active) this.send({ type: 'abort', id: entry.header.id, failed })
    this.remove(entry, failed ? 'failed' : 'cancelled', failed ? 'Could not read file' : undefined)
  }

  private remove(entry: Outgoing, status: Result['status'], error?: string) {
    const index = this.queue.indexOf(entry)
    if (index < 0) return
    this.queue.splice(index, 1)
    if (status !== 'complete') this.retryable.set(entry.key, entry.file)
    entry.report(status, { error, retryable: status !== 'complete', digest: status === 'complete' ? entry.digest : undefined })
    if (index === 0) {
      this.generation++
      clearTimeout(this.deadline)
      this.offer()
    }
  }

  private offer() {
    const entry = this.queue[0]
    if (!entry || !this.conn) return
    entry.accepted = false
    entry.awaitingReceipt = false
    entry.progress(true)
    this.deadline = setTimeout(this.fail, 60_000)
    this.send({ ...entry.header, paused: entry.paused })
  }

  private async pump(entry: Outgoing) {
    const generation = ++this.generation
    const channel = this.conn?.dataChannel
    if (!channel) return
    while (entry.bytes < entry.file.size) {
      const start = performance.now()
      while (channel.bufferedAmount >= HIGH_WATER) {
        if (performance.now() - start > 60_000) return this.fail()
        await waitForRoom(channel)
        if (generation !== this.generation) return
      }
      let chunk: ArrayBuffer
      try {
        chunk = await entry.file.slice(entry.bytes, entry.bytes + CHUNK).arrayBuffer()
      } catch {
        if (generation === this.generation) this.abort(entry, true)
        return
      }
      // A click or disconnection can invalidate a slice while it is being read.
      if (generation !== this.generation) return
      if (chunk.byteLength !== Math.min(CHUNK, entry.file.size - entry.bytes)) return this.abort(entry, true)
      if (!this.send(chunk) || generation !== this.generation) return
      entry.bytes += chunk.byteLength
      // After a reconnect, the receiver may need a suffix the sender already
      // hashed. Only feed new bytes of the immutable File into SHA-256.
      if (entry.bytes > entry.hashed) {
        entry.hash.update(new Uint8Array(chunk))
        entry.hashed = entry.bytes
      }
      entry.progress()
    }
    entry.digest ??= bytesToHex(entry.hash.digest())
    entry.awaitingReceipt = true
    entry.report('verifying')
    this.deadline = setTimeout(this.fail, 60_000)
    this.send({ type: 'end', id: entry.header.id, digest: entry.digest })
  }

  private receive(header: Header & { paused: boolean }) {
    const { id, name, size, mime, paused } = header
    if (typeof id !== 'string' || !/^[a-f0-9]{24}$/.test(id) ||
      typeof name !== 'string' || !name || name.length > 1024 ||
      typeof mime !== 'string' || mime.length > 255 ||
      !Number.isSafeInteger(size) || size < 0 || typeof paused !== 'boolean') throw new Error('Invalid file')
    // The final receipt may have been lost. Never download the file twice.
    if (this.lastResult?.id === id) return void this.send(this.lastResult)
    this.lastResult = undefined
    const safeName = name.replace(/[\\/\u0000-\u001f\u202a-\u202e]/g, '_')
    this.incoming ??= new Incoming({ type: 'file', id, name: safeName, size, mime }, 'incoming', this.update)
    const file = this.incoming
    if (file.header.id !== id || file.header.size !== size || file.header.name !== safeName || file.header.mime !== mime)
      throw new Error('Mismatched file')
    file.paused = paused
    file.progress(true)
    this.send({ type: 'accept', id, offset: file.bytes })
  }

  private reply(result: Result) {
    this.incoming = undefined
    this.lastResult = result
    this.send(result)
  }

  private reject(file: Incoming) {
    file.report('failed', { error: 'SHA-256 mismatch' })
    this.reply({ type: 'result', id: file.header.id, status: 'failed' })
  }

  read(raw: unknown) {
    if (!this.conn) return
    // PeerJS reassembles full-size frames into typed arrays.
    if (raw instanceof Uint8Array && raw.buffer instanceof ArrayBuffer) {
      raw = raw.byteOffset === 0 && raw.byteLength === raw.buffer.byteLength ? raw.buffer : raw.slice().buffer
    }
    if (raw instanceof ArrayBuffer) {
      if (this.incoming) {
        if (!this.incoming.append(raw)) this.reject(this.incoming)
        return
      }
      // After cancellation or early rejection the channel may still contain
      // buffered chunks from this file, up to the next ordered header.
      if (this.lastResult && this.lastResult.status !== 'complete') return
      throw new Error('Unexpected chunk')
    }
    if (!raw || typeof raw !== 'object') throw new Error('Unexpected data')
    const data = raw as Packet
    const sender = this.queue[0]
    const file = this.incoming
    switch (data.type) {
      case 'text':
        if (typeof data.content !== 'string' || !data.content.trim() ||
          data.content.length > MAX_TEXT || !Number.isFinite(data.timestamp)) break
        return this.update({ key: uid(), direction: 'incoming', type: 'text',
          content: data.content, timestamp: data.timestamp })
      case 'sync':
        if (file && file.header.id !== data.sending) {
          file.report('cancelled')
          this.incoming = undefined
        }
        return
      case 'file':
        return this.receive(data)
      case 'accept':
        if (!sender || sender.header.id !== data.id) return
        if (sender.accepted || !Number.isSafeInteger(data.offset) || data.offset < 0 ||
          data.offset > sender.hashed || (data.offset !== sender.file.size && data.offset % CHUNK)) break
        clearTimeout(this.deadline)
        sender.accepted = true
        sender.bytes = data.offset
        sender.progress(true)
        if (!sender.paused) void this.pump(sender)
        return
      case 'requestPause':
        if (sender?.header.id === data.id && typeof data.paused === 'boolean') this.pause(sender, data.paused)
        return
      case 'pause':
        if (file?.header.id === data.id && typeof data.paused === 'boolean') {
          file.paused = data.paused
          file.progress(true)
        }
        return
      case 'abort':
        if (file?.header.id !== data.id) return
        file.report(data.failed ? 'failed' : 'cancelled', data.failed ? { error: 'Sender could not read file' } : undefined)
        this.incoming = undefined
        return
      case 'end': {
        if (!file && this.lastResult?.id === data.id) return
        if (!file || file.header.id !== data.id) break
        const result = file.finish(data.digest)
        if (!result) return this.reject(file)
        file.report('complete', result)
        this.received(result.url, file.header.name)
        return this.reply({ type: 'result', id: data.id, status: 'complete', digest: result.digest })
      }
      case 'result':
        if (!sender || sender.header.id !== data.id) return
        if (data.status === 'cancelled') return this.remove(sender, 'cancelled')
        if (data.status === 'failed' || (data.status === 'complete' && sender.digest !== data.digest))
          return this.remove(sender, 'failed', 'SHA-256 mismatch')
        if (data.status === 'complete' && sender.digest) return this.remove(sender, 'complete')
        break
    }
    throw new Error('Invalid transfer message')
  }
}
