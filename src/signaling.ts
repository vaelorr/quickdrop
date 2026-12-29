import Peer, { type DataConnection } from 'peerjs'
import type { Transport } from './transfers'

const config = { iceServers: [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
] }
let cloudRetryAfter = 0

export type Room = { id: string; target: string; secret: string }
type Events = {
  waiting: () => void
  connecting: () => void
  open: (conn: Transport) => void
  message: (packet: unknown) => void
  lost: (reason: string) => void
  collision: () => void
}

// Own one connection attempt. Losing the signaling socket after the data
// channel opens must not interrupt a direct transfer.
export function openLink({ id, target, secret }: Room, events: Events) {
  const host = !target
  let stopped = false
  let opened = false
  let connection: DataConnection | RTCDataChannel | undefined
  let peer: Peer | undefined
  let timer: number
  let backupTimer: number
  let probeTimer: number
  let leave: (() => void) | undefined
  let discovering = false

  const stop = () => {
    if (stopped) return
    stopped = true
    clearTimeout(timer)
    clearTimeout(backupTimer)
    clearInterval(probeTimer)
    leave?.()
    connection?.close()
    peer?.destroy()
  }
  const lost = (reason = 'Peer connection failed.') => {
    if (stopped) return
    stop()
    events.lost(reason)
  }
  const attach = (link: DataConnection | RTCDataChannel) => {
    if (connection || stopped || ('serialization' in link && (link.serialization !== 'binary' || !link.reliable))) {
      link.close()
      return
    }
    connection = link
    clearTimeout(backupTimer)
    if ('serialization' in link) {
      leave?.()
      leave = undefined
    } else {
      peer?.destroy()
    }
    events.connecting()
    const conn: Transport = 'serialization' in link ? link : {
      dataChannel: link,
      get open() { return link.readyState === 'open' },
      send(data) {
        if (data instanceof ArrayBuffer) link.send(data)
        else link.send(JSON.stringify(data))
      },
    }
    const start = () => {
      if (stopped || connection !== link || opened) return
      opened = true
      events.open(conn)
    }
    const read = (raw: unknown) => {
      if (!stopped && connection === link) events.message(raw)
    }
    const closed = () => { if (connection === link) lost() }
    if ('serialization' in link) {
      link.on('open', start)
      link.on('data', read)
      link.on('close', closed)
      link.on('error', closed)
    } else {
      // A negotiated channel may open locally before its remote end exists.
      link.onmessage = ({ data }) => {
        if (host && data === 'start') {
          if (conn.open) start()
          return
        }
        clearInterval(probeTimer)
        try { read(typeof data === 'string' ? JSON.parse(data) : data) }
        catch { closed() }
      }
      link.onclose = closed
      link.onerror = closed
      if (!host) {
        const probe = () => {
          start()
          link.send('start')
          probeTimer = window.setInterval(() => {
            if (conn.open) link.send('start')
          }, 800)
        }
        if (conn.open) probe()
        else link.onopen = probe
      }
    }
  }

  const discover = async () => {
    if (stopped || connection || discovering || !secret) return
    discovering = true
    const failed = () => {
      if (!peer?.open || connection instanceof RTCDataChannel) lost('Pairing unavailable. Check your network and retry.')
    }
    try {
      const backup = await import('./discovery')
      if (stopped || connection) return
      leave = backup.discover(target || id, secret, config, attach, failed)
      if (host) events.waiting()
    } catch { failed() }
  }
  const fallback = (unavailable = false) => {
    if (stopped || opened || connection instanceof RTCDataChannel) return
    if (!secret) return lost('Pairing unavailable. Check the link and retry.')
    if (!unavailable) cloudRetryAfter = Date.now() + 60_000
    clearTimeout(timer)
    const old = peer
    peer = undefined
    connection = undefined
    old?.destroy()
    if (!host) events.connecting()
    void discover()
  }
  try {
    if (secret && Date.now() < cloudRetryAfter) {
      fallback(true)
      return stop
    }
    timer = window.setTimeout(() => fallback(), 8000)
    const cloud = new Peer(id, { config })
    peer = cloud
    cloud.on('open', () => {
      if (stopped || connection || peer !== cloud) return
      clearTimeout(timer)
      if (host) {
        events.waiting()
        // The guest alone may be rate limited. Listen on both paths.
        backupTimer = window.setTimeout(discover, 3000)
      } else attach(cloud.connect(target, { serialization: 'binary', reliable: true }))
    })
    cloud.on('connection', conn => host && peer === cloud ? attach(conn) : conn.close())
    cloud.on('error', err => {
      if (stopped || opened || peer !== cloud) return
      if (err.type === 'unavailable-id') return events.collision()
      fallback(err.type === 'peer-unavailable')
    })
    cloud.on('disconnected', () => { if (peer === cloud) fallback() })
    cloud.on('close', () => { if (peer === cloud) fallback() })
  } catch { lost('WebRTC is unavailable in this browser.') }
  return stop
}
