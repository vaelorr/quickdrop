import { useEffect } from 'react'

export function useTransferWakeLock(active: boolean) {
  useEffect(() => {
    if (!active || !navigator.wakeLock) return
    let lock: WakeLockSentinel | undefined
    let pending = false
    let stopped = false

    async function acquire() {
      if (document.visibilityState !== 'visible' || pending || (lock && !lock.released)) return
      pending = true
      try {
        const next = await navigator.wakeLock.request('screen')
        // A short transfer can finish before the request resolves.
        if (stopped || document.hidden) await next.release()
        else lock = next
      } catch {
        // Power saving mode and browser policies may deny a screen lock.
      } finally {
        pending = false
      }
    }

    void acquire()
    // Browsers automatically release screen locks when the tab is hidden.
    document.addEventListener('visibilitychange', acquire)
    return () => {
      stopped = true
      document.removeEventListener('visibilitychange', acquire)
      void lock?.release().catch(() => {})
    }
  }, [active])
}
