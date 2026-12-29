import { useCallback, useEffect, useRef, useState } from 'react'
import { startSession, type Phase } from './session'
import type { Room } from './signaling'
import { finished, save, uid, type Item, type Transfers, type Action } from './transfers'

function session(): Room {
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
  const sessionRef = useRef<ReturnType<typeof startSession> | undefined>(undefined)
  const engine = useRef<Transfers | undefined>(undefined)

  const clear = useCallback(() => {
    for (const url of urls.current) URL.revokeObjectURL(url)
    urls.current.clear()
    sessionRef.current?.transfers.clearHistory()
    setItems(list => list.filter(i => !finished(i)))
  }, [])

  const restart = useCallback((fresh: boolean, retry = false) => {
    if (retry && sessionRef.current?.retry()) return
    sessionRef.current?.close()
    engine.current = undefined
    setItems(list => list.map(item => item.type === 'file' && item.retryable ? { ...item, retryable: false } : item))
    if (fresh) {
      history.replaceState(null, '', location.pathname + location.search)
      secret.current = ''
      setPin('')
      clear()
    }
    setReason('')
    setPhase('Initializing')
    setRoom(previous => retry && !previous.target ? { ...previous } : session())
  }, [clear])

  useEffect(() => {
    const changed = () => restart(false)
    const away = (event: PageTransitionEvent) => {
      sessionRef.current?.close()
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
    const active = startSession(room, {
      status(next, detail = '') {
        engine.current = next === 'Connected (Encrypted P2P)' ? sessionRef.current?.transfers : undefined
        setReason(detail)
        setPhase(next)
      },
      pin: () => secret.current,
      collision: () => restart(false),
      update: item => setItems(list => {
        const index = list.findIndex(i => i.key === item.key)
        if (index < 0) return [item, ...list]
        return list.map((old, j) => j === index ? item : old)
      }),
      received(url, name) {
        urls.current.add(url)
        if (autoRef.current) save(url, name)
      },
    })
    sessionRef.current = active
    return () => {
      active.close()
      sessionRef.current = undefined
      engine.current = undefined
    }
  }, [room, restart])

  return {
    host: !room.target, phase, reason, items, auto, pin, restart, clear, engine,
    link: `${location.origin}${location.pathname}#${room.target || room.id}${room.secret ? '.' + room.secret : ''}`,
    connected: phase === 'Connected (Encrypted P2P)',
    reconnecting: phase === 'Reconnecting…',
    control(key: string, action: Action) {
      if (sessionRef.current?.transfers.act(key, action) && action === 'retry') {
        setItems(list => list.filter(item => item.key !== key))
      }
    },
    setPin(value: string) {
      if (room.target || (phase !== 'Waiting for peer' && phase !== 'Initializing')) return
      secret.current = value
      setPin(value)
    },
    verify: (value: string) => sessionRef.current?.verify(value),
    setAuto(value: boolean) {
      autoRef.current = value
      setAuto(value)
      try { localStorage.setItem('quickdrop-auto', String(value)) } catch { /* Session-only preference */ }
    },
  }
}
