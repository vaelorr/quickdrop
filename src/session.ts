import { hmac } from '@noble/hashes/hmac.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js'
import { openLink, type Room } from './signaling'
import { Transfers, uid, type Item, type Transport } from './transfers'

export type Phase = 'Initializing' | 'Waiting for peer' | 'Connecting to peer...' |
  'Enter PIN' | 'Verifying PIN' | 'Connected (Encrypted P2P)' | 'Reconnecting…' | 'Disconnected'

type Events = {
  status: (phase: Phase, reason?: string) => void
  pin: () => string
  update: (item: Item) => void
  received: (url: string, name: string) => void
  collision: () => void
}

const PROTOCOL = 2
const MAX_RETRIES = 5
const VERSION_ERROR = 'Refresh QuickDrop on both devices to use the same version.'

// Only the original encrypted connection carries the ticket. Neither the QR
// link nor the public signaling ID is enough to resume a previous transfer.
function proof(ticket: string, purpose: string) {
  return bytesToHex(hmac(sha256, utf8ToBytes(ticket), utf8ToBytes(purpose)))
}

export function startSession(room: Room, events: Events) {
  const host = !room.target
  let ticket = ''
  let rendezvous = 'first'
  let retries = 0
  let ended = false
  let connected = false
  let serial = 0
  let timer: number
  let heartbeat: number
  let closeLink: (() => void) | undefined
  let link: Transport | undefined
  let verify: ((value: string) => void) | undefined
  const transfers = new Transfers(events.update, events.received, () => lost('Transfer interrupted.'))

  function detach(graceful = false) {
    serial++
    clearTimeout(timer)
    clearInterval(heartbeat)
    verify = undefined
    const close = closeLink
    closeLink = undefined
    const previous = link
    link = undefined
    connected = false
    if (graceful && previous?.open && close) {
      // Allow a deliberate disconnect to reach the other end before teardown.
      try { void Promise.resolve(previous.send({ type: 'bye' })).catch(() => {}) } catch { /* already closed */ }
      window.setTimeout(close, 300)
    } else close?.()
  }

  function end(reason?: string) {
    if (ended) return
    ended = true
    detach(!reason)
    transfers.stop()
    if (reason) events.status('Disconnected', reason)
  }

  function lost(reason: string) {
    if (ended) return
    if (!ticket) return end(reason)
    detach()
    transfers.suspend()
    if (retries >= MAX_RETRIES) {
      events.status('Disconnected', 'Could not reconnect. Choose Retry on both devices to keep your transfers.')
      return
    }
    events.status('Reconnecting…')
    // Let the host register its signaling ID before the guest dials it.
    const delay = Math.min(8000, 1000 * 2 ** retries++) + (host ? 0 : 500)
    timer = window.setTimeout(attempt, delay)
  }

  function attempt() {
    if (ended) return
    const current = ++serial
    const reconnecting = !!ticket
    // A reused room can replay stale offers from the previous connection.
    // Normally use the last authenticated host challenge. If the handshake
    // itself was interrupted, both peers converge on a shared recovery room.
    const roomKey = retries <= 2 ? rendezvous : 'recovery'
    const privateId = reconnecting ? 'qd-' + proof(ticket, 'peer:' + roomKey).slice(0, 32) : ''
    const address = reconnecting ? {
      id: host ? privateId : 'qd-' + uid(),
      target: host ? '' : privateId,
      secret: proof(ticket, 'discovery'),
    } : room
    let attempts = 0
    let stage: 'opening' | 'challenge' | 'pin' | 'answer' = 'opening'
    const nonce = uid()
    let hostNonce = nonce
    let lastSeen = performance.now()

    const timeout = (ms: number) => {
      clearTimeout(timer)
      timer = window.setTimeout(() => lost('Connection timed out.'), ms)
    }
    const fail = () => { if (serial === current) lost('Could not pair devices.') }
    const send = (packet: object) => {
      if (serial !== current || !link?.open) return fail()
      try { void Promise.resolve(link.send(packet)).catch(fail) }
      catch { fail() }
    }
    const paired = () => {
      if (!link || serial !== current) return
      clearTimeout(timer)
      connected = true
      if (reconnecting) rendezvous = hostNonce
      retries = 0
      lastSeen = performance.now()
      heartbeat = window.setInterval(() => {
        if (performance.now() - lastSeen > 30_000) lost('Connection timed out.')
        else send({ type: 'heartbeat' })
      }, 5000)
      events.status('Connected (Encrypted P2P)')
      transfers.connect(link)
    }
    const read = (raw: unknown) => {
      if (current !== serial) return
      lastSeen = performance.now()
      const packet = raw as { type: string; version?: number; pin?: unknown; ticket?: string; nonce?: string; proof?: string }
      if (packet?.type === 'bye') return end('The other device left the session.')
      if (connected) {
        if (packet?.type === 'heartbeat') return
        try { transfers.read(raw) }
        catch { end('Invalid transfer message.') }
        return
      }
      if (packet?.version !== PROTOCOL) return reconnecting ? fail() : end(VERSION_ERROR)
      if (reconnecting) {
        // Bind both responses to fresh challenges, without resending a PIN.
        if (!host && stage === 'challenge' && packet.type === 'resume' &&
            typeof packet.nonce === 'string' && /^[a-f0-9]{24}$/.test(packet.nonce)) {
          stage = 'answer'
          hostNonce = packet.nonce
          expected = proof(ticket, 'host:' + packet.nonce + nonce)
          return send({ type: 'rejoin', version: PROTOCOL, nonce, proof: proof(ticket, 'guest:' + packet.nonce + nonce) })
        }
        if (host && stage === 'challenge' && packet.type === 'rejoin' &&
            typeof packet.nonce === 'string' && /^[a-f0-9]{24}$/.test(packet.nonce) &&
            packet.proof === proof(ticket, 'guest:' + nonce + packet.nonce)) {
          send({ type: 'resumed', version: PROTOCOL, proof: proof(ticket, 'host:' + nonce + packet.nonce) })
          return paired()
        }
        if (!host && stage === 'answer' && packet.type === 'resumed' && packet.proof === expected) return paired()
        return fail()
      }
      if (host && stage === 'challenge' && packet.type === 'join') {
        if (events.pin() && packet.pin !== events.pin()) {
          if (++attempts >= 3) return end('Too many incorrect PIN attempts.')
          return send({ type: 'retry-pin', version: PROTOCOL })
        }
        ticket = uid() + uid()
        send({ type: 'ready', version: PROTOCOL, ticket })
        return paired()
      }
      if (!host && stage === 'answer' && packet.type === 'ready' &&
          typeof packet.ticket === 'string' && /^[a-f0-9]{48}$/.test(packet.ticket)) {
        ticket = packet.ticket
        return paired()
      }
      if (!host && ((stage === 'challenge' && packet.type === 'hello') ||
          (stage === 'answer' && packet.type === 'retry-pin'))) {
        const answer = (value: string) => {
          stage = 'answer'
          verify = undefined
          events.status('Connecting to peer...')
          timeout(30_000)
          send({ type: 'join', pin: value, version: PROTOCOL })
        }
        if (packet.type === 'hello' && !packet.pin) return answer('')
        stage = 'pin'
        timeout(120_000)
        events.status('Enter PIN', packet.type === 'retry-pin' ? 'Incorrect PIN. Try again.' : '')
        verify = answer
        return
      }
      end('Unexpected pairing message.')
    }
    let expected = ''
    timeout(reconnecting ? 22_000 : 40_000)
    closeLink = openLink(address, {
      waiting() {
        if (!reconnecting) {
          clearTimeout(timer)
          events.status('Waiting for peer')
        }
      },
      connecting() {
        if (!reconnecting) {
          events.status('Connecting to peer...')
          timeout(35_000)
        }
      },
      open(transport) {
        link = transport
        stage = 'challenge'
        if (!host) return
        if (reconnecting) return send({ type: 'resume', version: PROTOCOL, nonce })
        send({ type: 'hello', version: PROTOCOL, pin: !!events.pin() })
        if (events.pin()) {
          events.status('Verifying PIN')
          timeout(120_000)
        }
      },
      message: read,
      lost,
      collision: reconnecting ? fail : events.collision,
    })
  }

  if (room.target && !/^[\w-]{1,128}$/.test(room.target)) end('Invalid pairing link.')
  else attempt()

  return {
    transfers,
    verify: (value: string) => verify?.(value),
    retry() {
      if (ended || connected || !ticket) return false
      detach()
      retries = 0
      events.status('Reconnecting…')
      attempt()
      return true
    },
    close: () => end(),
  }
}
