import { joinRoom } from '@trystero-p2p/nostr'

// The room secret lives in the URL fragment. It never goes to PeerJS.
// Relays carry discovery and encrypted negotiation, never application traffic.
export function discover(id: string, secret: string, rtcConfig: RTCConfiguration,
  accept: (channel: RTCDataChannel) => void, failed: () => void) {
  const room = joinRoom({
    appId: 'quickdrop-v1',
    password: secret,
    identity: 'none',
    maxUsers: 2,
    rtcConfig,
    relayConfig: {
      urls: ['wss://relay.nostr.net', 'wss://nos.lol', 'wss://relay.primal.net'],
      redundancy: 3,
    },
  }, id)
  let active = true
  let selected: string | undefined
  room.ready.catch(() => { if (active) failed() })
  room.onPeerJoin(({ peerId }) => {
    if (!active || selected) return
    const peer = room.getPeers()[peerId]
    if (!peer?.direct || !peer.connection) return
    selected = peerId
    // A separate negotiated channel leaves the library's control channel
    // untouched and exposes native bufferedAmount for file backpressure.
    try {
      const channel = peer.connection.createDataChannel('quickdrop', {
        negotiated: true, id: 100, ordered: true,
      })
      channel.binaryType = 'arraybuffer'
      accept(channel)
    } catch { failed() }
  })
  room.onPeerLeave(({ peerId }) => {
    if (active && selected === peerId) failed()
  })
  return () => {
    active = false
    void room.leave()
  }
}
