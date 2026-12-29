import { useEffect, useRef, useState } from 'react'
import { QRCodeSVG } from 'qrcode.react'
import { MarkGithubIcon } from '@primer/octicons-react/MarkGithubIcon'
import {
  ArrowUpRight, Check, Clipboard, FileUp, Link2, LockKeyhole, MessageSquareText,
  Plus, QrCode, RefreshCw, Send, Unplug, X,
} from 'lucide-react'
import Devices from './Devices'
import Folder from './Folder'
import History, { CopyButton, Toggle } from './History'
import { useSession } from './useSession'
import { MAX_TEXT } from './transfers'
import { useTransferWakeLock } from './useTransferWakeLock'

function PinForm({ submit, label }: { submit: (pin: string) => void; label: string }) {
  const [value, setValue] = useState('')
  return <form className="flex gap-3 mt-4" onSubmit={event => {
    event.preventDefault()
    if (value.length === 4) submit(value)
  }}>
    <input className="pin" type="password" autoFocus inputMode="numeric" autoComplete="off" aria-label="4-digit PIN"
      maxLength={4} placeholder="0000" value={value} onChange={e => setValue(e.target.value.replace(/\D/g, ''))}/>
    <button className="primary" disabled={value.length !== 4}>{label}</button>
  </form>
}

export default function App() {
  const s = useSession()
  useTransferWakeLock(s.items.some(item => item.type === 'file' && item.status === 'active'))
  const [notice, setNotice] = useState('')
  const [message, setMessage] = useState('')
  const [pending, setPending] = useState<File[]>([])
  const [dragging, setDragging] = useState(false)
  const dragDepth = useRef(0)
  const [qrOpen, setQrOpen] = useState(false)
  const [modal, setModal] = useState<'pin' | 'end' | null>(null)
  const dialog = useRef<HTMLDialogElement>(null)
  const picker = useRef<HTMLInputElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const toastTimer = useRef<number>(undefined)
  const offline = s.phase === 'Disconnected'
  const waiting = s.host && (s.phase === 'Waiting for peer' || s.phase === 'Initializing')
  const showQR = s.host || s.connected
  const collapsed = s.reconnecting || (s.connected && !qrOpen)
  useEffect(() => { if (!s.connected) setQrOpen(false) }, [s.connected])
  const { engine } = s

  function notify(text: string) {
    setNotice(text)
    clearTimeout(toastTimer.current)
    toastTimer.current = window.setTimeout(() => setNotice(''), 3300)
  }

  function open(kind: 'pin' | 'end') {
    setModal(kind)
  }

  useEffect(() => {
    if (modal) dialog.current?.showModal()
  }, [modal])

  function fresh() {
    dialog.current?.close()
    setPending([])
    setMessage('')
    s.restart(true)
  }

  function files(selected: File[]) {
    if (!selected.length) return
    if (engine.current) engine.current.sendFiles(selected)
    else {
      setPending(list => [...list, ...selected])
      notify('Pair a device, then press Send files.')
    }
  }

  useEffect(() => {
    const paste = (event: ClipboardEvent) => {
      const data = event.clipboardData
      if (!data || (dialog.current?.open && !engine.current)) return
      // Some browsers only expose screenshots through DataTransferItem.
      // Prefer files so the same image isn't sent twice.
      const images = Array.from(data.files).filter(file => file.type.startsWith('image/'))
      if (!images.length) {
        for (const item of data.items) {
          if (item.kind !== 'file' || !item.type.startsWith('image/')) continue
          const file = item.getAsFile()
          if (file) images.push(file)
        }
      }
      if (images.length) {
        event.preventDefault()
        files(images)
      }
    }
    const reset = () => {
      dragDepth.current = 0
      setDragging(false)
    }
    const over = (event: DragEvent) => {
      if (!event.dataTransfer?.types.includes('Files')) return
      event.preventDefault()
      event.dataTransfer.dropEffect = dialog.current?.open ? 'none' : 'copy'
      if (dialog.current?.open) return
      if (event.type === 'dragenter') dragDepth.current++
      setDragging(true)
    }
    const leave = () => {
      if (--dragDepth.current <= 0) reset()
    }
    const drop = (event: DragEvent) => {
      reset()
      if (!event.dataTransfer?.files.length) return
      event.preventDefault()
      if (!dialog.current?.open) files(Array.from(event.dataTransfer.files))
    }
    window.addEventListener('paste', paste, true)
    window.addEventListener('dragenter', over)
    window.addEventListener('dragover', over)
    window.addEventListener('dragleave', leave)
    window.addEventListener('dragend', reset)
    window.addEventListener('drop', drop)
    return () => {
      window.removeEventListener('paste', paste, true)
      window.removeEventListener('dragenter', over)
      window.removeEventListener('dragover', over)
      window.removeEventListener('dragleave', leave)
      window.removeEventListener('dragend', reset)
      window.removeEventListener('drop', drop)
    }
  })

  useEffect(() => {
    if (!waiting && modal === 'pin') dialog.current?.close()
  }, [waiting, modal])

  async function pasteText() {
    input.current?.focus()
    try {
      const text = await navigator.clipboard.readText()
      if (!text) return notify('No text found on the clipboard.')
      setMessage(text)
    } catch { notify('Paste directly into the text box instead.') }
  }

  function send() {
    if (!message.trim()) return input.current?.focus()
    if (message.length > MAX_TEXT) return notify('Send up to 32,000 characters at a time.')
    if (!engine.current) return notify('Pair a device first to send text.')
    void engine.current.sendText(message)
    setMessage('')
  }

  return <>
    <header>
      <div className="shell flex items-center justify-between">
        <div className="brand flex items-center"><img src="./quickdrop.svg" alt=""/>QuickDrop</div>
        <nav className="flex items-center">
          <a href="https://github.com/vaelorr/quickdrop" target="_blank" rel="noopener noreferrer"
            aria-label="View on GitHub" className="github flex items-center gap-2">
            <MarkGithubIcon size={19}/><span>View on GitHub</span><ArrowUpRight size={14}/>
          </a>
          <button className="secondary" onClick={() => s.connected || s.items.length || pending.length || message || s.pin ? open('end') : fresh()}>
            {s.connected ? <Unplug size={16}/> : <RefreshCw size={15}/>}
            {s.connected ? 'Disconnect' : 'New session'}
          </button>
        </nav>
      </div>
    </header>
    <main className="shell">
      <section className="panel session">
        {s.reconnecting && <div className="connectionStrip">
          <h1 role="status"><RefreshCw size={16} className="motion-safe:animate-spin"/>Reconnecting…</h1>
        </div>}
        {s.connected && <div className="connectionStrip">
          <h1 role="status"><i/>Connected <span>(Encrypted P2P)</span></h1>
          <button className="secondary" aria-expanded={qrOpen} aria-controls="pair-details"
            onClick={() => setQrOpen(open => !open)}>
            <QrCode size={16}/>{qrOpen ? 'Hide QR' : 'Show QR'}
          </button>
        </div>}
        <div className="pairDrawer" id="pair-details" inert={collapsed}>
          <div className="overflow-hidden">
            <div className="pairing relative isolate overflow-hidden">
              <Devices/>
              {showQR && <div className="qr">
                <QRCodeSVG value={s.link} size={192} level="M" marginSize={2} title="Scan to pair with QuickDrop"/>
              </div>}
              <div className="pairInfo">
                <div className="pairHeading flex items-center flex-wrap">
                  {s.connected ? <h2>Session QR code</h2> : <>
                    <h1>{s.host ? 'Pair a device' : 'Join session'}</h1>
                    <span role="status" className={'status ' + (offline ? 'offline' : '')}>
                      <i/>{s.phase}
                    </span>
                  </>}
                </div>
                <p>{s.connected ? 'This session is limited to the two paired devices.' : s.reason ||
                  (s.phase === 'Verifying PIN' ? 'Waiting for the other device to enter your PIN.' :
                    s.host ? 'Scan the QR code or share the link below.' : s.phase === 'Enter PIN' ?
                    'Enter the 4-digit PIN from the other device.' : 'Keep both devices on this page while pairing.')}</p>
                {showQR && <>
                  <div className="linkField flex items-center">
                    <Link2 size={18}/>
                    <input aria-label="Pairing link" value={s.link} readOnly onFocus={e => e.target.select()}/>
                    <CopyButton label="Copy link" text={s.link} notify={notify}/>
                  </div>
                  {waiting && <div className="security flex items-center gap-2">
                    <LockKeyhole size={14}/><Toggle label="Require PIN" value={!!s.pin} change={v => v ? open('pin') : s.setPin('')}/>
                  </div>}
                </>}
                {offline ? <button className="primary mt-4" onClick={() => s.restart(false, true)}><RefreshCw size={16}/>Retry</button> :
                  s.phase === 'Enter PIN' && <PinForm submit={s.verify} label="Connect"/>}
              </div>
            </div>
          </div>
        </div>
      </section>

      <section className="panel sendPanel">
        <h2><FileUp/>Send files</h2>
        <input ref={picker} type="file" multiple hidden onChange={e => {
          files(Array.from(e.target.files || []))
          e.target.value = ''
        }}/>
        <div className="drop flex flex-col justify-center items-center text-center">
          <Folder/>
          {pending.length ? <>
            <strong className="truncate max-w-full">{pending.length === 1 ? pending[0].name : pending.length + ' files selected'}</strong>
            <p>{s.connected ? 'Ready to send' : 'Pair a device to send'}</p>
            <div className="flex items-center gap-2">
              <button className="primary" disabled={!s.connected} onClick={() => {
                if (engine.current) { engine.current.sendFiles(pending); setPending([]) }
              }}><Send size={16}/>Send files</button>
              <button className="secondary" aria-label="Remove selected files" onClick={() => setPending([])}><X size={16}/></button>
            </div>
          </> : <>
            <strong>Drag & drop files anywhere</strong>
            <p>or paste from clipboard</p>
            <button className="primary" onClick={() => picker.current?.click()}><Plus size={18}/>Browse files</button>
          </>}
        </div>
      </section>

      <section className="panel composer" aria-label="Send text">
        <MessageSquareText size={21}/>
        <textarea rows={1} wrap="off" ref={input} aria-label="Text or link" placeholder="Message or link" value={message}
          onChange={e => setMessage(e.target.value)} onKeyDown={e => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); send() }
          }}/>
        <button className="paste flex items-center gap-2" onClick={pasteText} aria-label="Paste"><Clipboard size={16}/><span>Paste</span></button>
        <button className="primary" onClick={send} title="Enter to send">
          <Send size={16}/>Send</button>
      </section>
      <History items={s.items} auto={s.auto} setAuto={s.setAuto} clear={s.clear}
        notify={notify} control={s.control} connected={s.connected}/>
      <footer className="py-1 text-center text-xs">
        <p className="text-zinc-500">Encrypted peer-to-peer · No cloud storage</p>
        <p className="mt-1.5 text-zinc-400">
          Built by <a href="https://github.com/vaelorr" target="_blank" rel="noopener noreferrer"
            className="hover:text-emerald-400 transition-colors">vaelor</a>
          {' · '}
          <a href="https://ko-fi.com/vaeilor" target="_blank" rel="noopener noreferrer"
            className="hover:text-emerald-400 transition-colors"><img
              src="./kofi.avif" alt="" width="16" height="16" className="mr-1 inline-block align-middle"/>Support on Ko-fi</a>
        </p>
      </footer>
    </main>
    {dragging && <div className="dragOverlay" role="status">
      <FileUp size={44}/>{s.connected ? 'Drop to send files' : 'Drop to add files'}
    </div>}
    <div className={'toast ' + (notice ? 'visible' : 'invisible')} role="status">{notice}</div>
    <dialog ref={dialog} className="panel" aria-label={modal === 'pin' ? 'Set PIN' : 'New session'} onClose={() => setModal(null)}
      onClick={e => { if (e.target === dialog.current) dialog.current.close() }}>
      {modal && <div className="p-6">
        <button className="absolute top-6 right-5" aria-label="Close" onClick={() => dialog.current?.close()}><X size={19}/></button>
        {modal === 'pin' ? <>
          <h2><LockKeyhole/>Require a PIN</h2>
          <p>Choose 4 digits and share them separately with the other device.</p>
          <PinForm submit={pin => { s.setPin(pin); dialog.current?.close() }} label="Set PIN"/>
        </> : <>
          <h2>Start a new session?</h2>
          <p>This disconnects the peer and clears transfers, drafts and the PIN. Save any files you need first.</p>
          <button className="primary mt-5" onClick={fresh}><Check size={16}/>New session</button>
        </>}
      </div>}
    </dialog>
  </>
}
