import { useCallback, useEffect, useRef, useState } from 'react'
import Peer, { type DataConnection } from 'peerjs'
import { save, Transfers, uid, type Item, type Transport } from './transfers'

type Phase = 'Initializing' | 'Waiting for peer' | 'Connecting to peer...' |
  'Enter PIN' | 'Verifying PIN' | 'Connected (Encrypted P2P)' | 'Disconnected'
type Session = { target: string; id: string; secret: string }
const config = { iceServers: [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
] }
let cloudRetryAfter = 0

function session(): Session {
  const random = uid()
  const hash = location.hash.slice(1)
  const match = /^([\w-]+)\.([a-f0-9]{32})$/.exec(hash)
  const secret = hash ? match?.[2] ?? '' : (uid() + uid()).slice(0, 32)
  return { target: match?.[1] ?? hash, secret, id: 'qd-' + random.slice(0, 6) + '-' + random.slice(6, 12) }
}

export function useSession() {
  const [room, setRoom] = useState(session)
  const [phase, setPhase] = useState<Phase>('Initializing')
  const [reason, setReason] = useState('')
  const [items, setItems] = useState<Item[]>([])
  const [pin, setPin] = useState('')
  const [auto, setAuto] = useState(() => {
    try { return localStorage.getItem('quickdrop-auto') !== 'false' } catch { return true }
  })
  const autoRef = useRef(auto)
  const secret = useRef('')
  const urls = useRef(new Set<string>())
  const engine = useRef<Transfers | undefined>(undefined)
  const verify = useRef<(value: string) => void>(() => {})
  const shutdown = useRef<() => void>(() => {})

  const clear = useCallback(() => {
    for (const url of urls.current) URL.revokeObjectURL(url)
    urls.current.clear()
    setItems(list => list.filter(i => i.type === 'file' && (i.status === 'active' || i.status === 'queued')))
  }, [])

  const restart = useCallback((fresh: boolean, retry = false) => {
    shutdown.current()
    if (fresh) {
      history.replaceState(null, '', location.pathname + location.search)
      secret.current = ''
      setPin('')
      clear()
    }
    setReason('')
    setPhase('Initializing')
    setRoom(current => retry && !current.target ? { ...current } : session())
  }, [clear])

  useEffect(() => {
    const changed = () => restart(false)
    const away = (event: PageTransitionEvent) => {
      shutdown.current()
      if (!event.persisted) clear()
    }
    const back = (event: PageTransitionEvent) => { if (event.persisted) restart(false) }
    window.addEventListener('hashchange', changed)
    window.addEventListener('pagehide', away)
    window.addEventListener('pageshow', back)
    return () => {
      window.removeEventListener('hashchange', changed)
      window.removeEventListener('pagehide', away)
      window.removeEventListener('pageshow', back)
    }
  }, [clear, restart])

  useEffect(() => {
    const { id, target } = room
    const host = !target
    let stopped = false
    let connection: DataConnection | RTCDataChannel | undefined
    let ready = false
    let timer: number
    let peer: Peer | undefined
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
      engine.current?.stop()
      engine.current = undefined
      verify.current = () => {}
      connection?.close()
      peer?.destroy()
    }
    shutdown.current = stop
    const disconnect = (message = 'The other device left the session.') => {
      if (stopped) return
      stop()
      setReason(message)
      setPhase('Disconnected')
    }
    const timeout = (ms: number) => {
      clearTimeout(timer)
      timer = window.setTimeout(() => disconnect('Connection timed out.'), ms)
    }
    const update = (item: Item) => setItems(list => {
      const index = list.findIndex(i => i.key === item.key)
      if (index < 0) return [item, ...list]
      return list.map((old, j) => j === index ? item : old)
    })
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
      const conn: Transport = 'serialization' in link ? link : {
        dataChannel: link,
        get open() { return link.readyState === 'open' },
        send(data) {
          if (data instanceof ArrayBuffer) link.send(data)
          else link.send(JSON.stringify(data))
        },
      }
      setPhase('Connecting to peer...')
      timeout(30_000)
      let attempts = 0
      let stage: 'opening' | 'challenge' | 'pin' | 'answer' = 'opening'
      const control = (packet: object) => {
        void Promise.resolve(conn.send(packet)).catch(() => disconnect('Could not pair devices.'))
      }
      const paired = () => {
        clearTimeout(timer)
        ready = true
        engine.current = new Transfers(conn, update, (url, name) => {
          urls.current.add(url)
          if (autoRef.current) save(url, name)
        }, () => disconnect('Transfer interrupted. Please reconnect.'))
        setPhase('Connected (Encrypted P2P)')
      }
      const opened = () => {
        if (stopped || connection !== link) return
        stage = 'challenge'
        if (host) {
          control({ type: 'hello', pin: !!secret.current })
          if (secret.current) {
            setPhase('Verifying PIN')
            timeout(120_000)
          }
        }
      }
      const read = (raw: unknown) => {
        if (stopped || connection !== link) return
        try {
          if (ready) return engine.current?.read(raw)
          const packet = raw as { type: string; pin?: unknown }
          if (host && stage === 'challenge' && packet.type === 'join') {
            if (secret.current && packet.pin !== secret.current) {
              if (++attempts >= 3) return disconnect('Too many incorrect PIN attempts.')
              control({ type: 'retry-pin' })
              return
            }
            control({ type: 'ready' })
            return paired()
          }
          if (!host) {
            if (stage === 'answer' && packet.type === 'ready') {
              setReason('')
              return paired()
            }
            if ((stage === 'challenge' && packet.type === 'hello') ||
                (stage === 'answer' && packet.type === 'retry-pin')) {
              const answer = (value: string) => {
                stage = 'answer'
                setPhase('Connecting to peer...')
                timeout(30_000)
                control({ type: 'join', pin: value })
              }
              if (packet.type === 'hello' && !packet.pin) return answer('')
              stage = 'pin'
              timeout(120_000)
              setReason(packet.type === 'retry-pin' ? 'Incorrect PIN. Try again.' : '')
              setPhase('Enter PIN')
              verify.current = answer
              return
            }
          }
          disconnect('Unexpected pairing message.')
        } catch { disconnect('Invalid or incomplete transfer.') }
      }
      const closed = () => { if (connection === link) disconnect() }
      const failed = () => { if (connection === link) disconnect('Peer connection failed.') }
      if ('serialization' in link) {
        link.on('open', opened)
        link.on('data', read)
        link.on('close', closed)
        link.on('error', failed)
      } else {
        // A negotiated channel can open locally before the remote end exists.
        // Let the guest announce itself until the host's first reply.
        link.onmessage = ({ data }) => {
          if (host && data === 'start') {
            if (stage === 'opening' && conn.open) opened()
            return
          }
          clearInterval(probeTimer)
          try { read(typeof data === 'string' ? JSON.parse(data) : data) }
          catch { failed() }
        }
        link.onclose = closed
        link.onerror = failed
        if (!host) {
          const start = () => {
            opened()
            link.send('start')
            probeTimer = window.setInterval(() => {
              if (conn.open) link.send('start')
            }, 800)
          }
          if (conn.open) start()
          else link.onopen = start
        }
      }
    }

    if (target && !/^[\w-]{1,128}$/.test(target)) {
      disconnect('Invalid pairing link.')
      return stop
    }

    const discover = async () => {
      if (stopped || connection || discovering || !room.secret) return
      discovering = true
      const failed = () => {
        if (!peer?.open || connection instanceof RTCDataChannel) disconnect('Pairing unavailable. Check your network and retry.')
      }
      try {
        const backup = await import('./discovery')
        if (stopped || connection) return
        leave = backup.discover(target || id, room.secret, config, attach, failed)
        if (host) setPhase('Waiting for peer')
      } catch { failed() }
    }
    const fallback = (unavailable = false) => {
      if (stopped || ready || connection instanceof RTCDataChannel) return
      if (!room.secret || connection?.open) return disconnect('Pairing unavailable. Check the link and retry.')
      if (!unavailable) cloudRetryAfter = Date.now() + 60_000
      clearTimeout(timer)
      const old = peer
      peer = undefined
      connection = undefined
      old?.destroy()
      if (!host) {
        setPhase('Connecting to peer...')
        timeout(35_000)
      }
      void discover()
    }
    try {
      if (room.secret && Date.now() < cloudRetryAfter) {
        fallback(true)
        return stop
      }
      timer = window.setTimeout(() => fallback(), 8000)
      const cloud = new Peer(id, { config })
      peer = cloud
      peer.on('open', () => {
        if (stopped || connection || peer !== cloud) return
        clearTimeout(timer)
        if (host) {
          setPhase('Waiting for peer')
          // The guest alone may be rate limited. Listen on both paths.
          backupTimer = window.setTimeout(discover, 3000)
        } else attach(cloud.connect(target, { serialization: 'binary', reliable: true }))
      })
      peer.on('connection', conn => host ? attach(conn) : conn.close())
      peer.on('error', err => {
        if (stopped || ready || peer !== cloud) return
        if (err.type === 'unavailable-id') return restart(false)
        fallback(err.type === 'peer-unavailable')
      })
      // An established WebRTC session can outlive its signaling socket.
      peer.on('disconnected', () => { if (peer === cloud) fallback() })
      peer.on('close', () => { if (peer === cloud) fallback() })
    } catch { disconnect('WebRTC is unavailable in this browser.') }
    return stop
  }, [room, restart])

  return {
    host: !room.target, phase, reason, items, auto, pin, restart, clear, engine,
    link: `${location.origin}${location.pathname}#${room.target || room.id}${room.secret ? '.' + room.secret : ''}`,
    connected: phase === 'Connected (Encrypted P2P)',
    setPin(value: string) {
      if (room.target || (phase !== 'Waiting for peer' && phase !== 'Initializing')) return
      secret.current = value
      setPin(value)
    },
    verify: (value: string) => verify.current(value),
    setAuto(value: boolean) {
      autoRef.current = value
      setAuto(value)
      try { localStorage.setItem('quickdrop-auto', String(value)) } catch { /* Session-only preference */ }
    },
  }
}
