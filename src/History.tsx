import { ArrowDownLeft, ArrowLeftRight, ArrowUpRight, Check, Copy, Download, File, Inbox, Trash2, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { Received } from './archive'
import { save, type Item } from './transfers'

export function Toggle({ label, value, change }: { label: string; value: boolean; change: (value: boolean) => void }) {
  return <button type="button" role="switch" aria-checked={value} onClick={() => change(!value)}
    className="toggle flex items-center gap-2.5">{label}<span /></button>
}

export function CopyButton({ text, label, notify }: { text: string; label: string; notify: (text: string) => void }) {
  const [copied, setCopied] = useState(false)
  async function copy() {
    try {
      await navigator.clipboard.writeText(text)
    } catch {
      const area = document.createElement('textarea')
      area.value = text
      area.style.cssText = 'position:fixed;opacity:0;top:0'
      document.body.append(area)
      area.select()
      let ok = false
      try { ok = document.execCommand('copy') } catch { /* Clipboard unavailable */ }
      area.remove()
      if (!ok) return notify('Select the text and copy it manually.')
    }
    setCopied(true)
    setTimeout(() => setCopied(false), 1800)
  }
  return <button type="button" className="copy inline-flex items-center justify-center gap-2" onClick={copy}
    title={label} aria-label={copied ? 'Copied' : label}>
    {copied ? <Check size={16}/> : <Copy size={16}/>}<span>{copied ? 'Copied' : label}</span>
  </button>
}

function size(n: number) {
  if (n < 1000) return n.toLocaleString() + (n === 1 ? ' byte' : ' bytes')
  const i = n >= 1e9 ? 3 : n >= 1e6 ? 2 : 1
  return (n / 1000 ** i).toFixed(2) + ' ' + ['B', 'KB', 'MB', 'GB'][i]
}

function eta(seconds: number) {
  if (!Number.isFinite(seconds)) return 'Estimating…'
  if (seconds < 60) return Math.ceil(seconds) + 's left'
  return Math.floor(seconds / 60) + 'm ' + Math.ceil(seconds % 60) + 's left'
}

function LinkedText({ content }: { content: string }) {
  return <p dir="auto" className="whitespace-pre-wrap wrap-anywhere">{content.split(/(https?:\/\/[^\s<>"']+)/gi).map((part, i) => {
    if (i % 2 === 0) return part
    const link = part.replace(/[.,!;?]+$/, '')
    if (!URL.canParse(link)) return part
    return <span key={i}><a href={link} target="_blank" rel="noopener noreferrer">{link}</a>{part.slice(link.length)}</span>
  })}</p>
}

function Thumbnail({ url, name }: { url: string; name: string }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [broken, setBroken] = useState(false)
  const [preview, setPreview] = useState(false)
  if (broken) return <div className="rowIcon"><File/></div>
  return <>
    <button className="thumbnail" aria-label={'Preview ' + name} onClick={() => {
      setPreview(true)
      dialog.current?.showModal()
    }}>
      <img alt="" src={url} loading="lazy" onError={() => setBroken(true)} className="size-12 rounded-lg object-cover"/>
    </button>
    <dialog ref={dialog} className="panel lightbox" aria-label={'Preview of ' + name}
      onClose={() => setPreview(false)} onClick={e => { if (e.target === dialog.current) dialog.current.close() }}>
      <div>
        {preview && <img src={url} alt={name}/>}
        <div className="flex items-center gap-3 p-4">
          <bdi className="min-w-0 flex-1 truncate">{name}</bdi>
          <button className="primary" onClick={() => save(url, name)}><Download size={16}/>Download</button>
          <button className="p-2" aria-label="Close preview" onClick={() => dialog.current?.close()}><X size={19}/></button>
        </div>
      </div>
    </dialog>
  </>
}

function SaveAll({ files, notify }: { files: Received[]; notify: (text: string) => void }) {
  const [busy, setBusy] = useState(false)
  const job = useRef<AbortController | null>(null)
  useEffect(() => () => job.current?.abort(), [])
  async function download() {
    if (job.current) return
    // JSZip writes classic ZIP records with 32-bit offsets.
    const total = files.reduce((sum, file) => sum + file.size + 256 + file.name.length * 16, 22)
    if (files.length >= 65535 || total >= 2 ** 32) return notify('Too large for one ZIP. Save files individually.')
    const controller = new AbortController()
    job.current = controller
    setBusy(true)
    try {
      const { archive } = await import('./archive')
      const blob = await archive(files, controller.signal)
      if (controller.signal.aborted) return
      const url = URL.createObjectURL(blob)
      save(url, 'QuickDrop.zip')
      setTimeout(() => URL.revokeObjectURL(url), 60_000)
    } catch {
      if (!controller.signal.aborted) notify('Could not create the ZIP. Save files individually.')
    } finally {
      job.current = null
      setBusy(false)
    }
  }
  return <button className="secondary saveAll" disabled={busy} onClick={download}>
    <Download size={16}/>{busy ? 'Preparing…' : 'Save all (.zip)'}
  </button>
}

function Row({ item, notify }: { item: Item; notify: (text: string) => void }) {
  const out = item.direction === 'outgoing'
  const file = item.type === 'file' ? item : null
  const pct = file && file.size ? Math.floor(file.bytes / file.size * 100) : 0
  const state = !file || file.status === 'complete' ? out ? 'Sent' : 'Received'
    : file.status === 'active' ? out ? 'Sending' : 'Receiving'
    : file.status === 'queued' ? 'Queued' : 'Failed'
  return <li className="row flex items-start gap-3">
    {file?.image && file.url ? <Thumbnail name={file.name} url={file.url}/> :
      <div className="rowIcon">{file ? <File/> : out ? <ArrowUpRight/> : <ArrowDownLeft/>}</div>}
    <div className="flex-1 min-w-0">
      <div className="meta flex flex-wrap items-center gap-x-2">
        <span className={state === 'Failed' ? 'text-rose-400' : 'text-mint'}>{state}</span>
        {item.type === 'text' ? new Date(item.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
          : <span>{size(item.size)}{item.size >= 1000 && ' (' + item.size.toLocaleString() + ' bytes)'}</span>}
      </div>
      {item.type === 'text' ? <LinkedText content={item.content}/> : <bdi className="wrap-anywhere">{item.name}</bdi>}
      {file?.status === 'active' && <>
        <progress className="block w-full my-2" value={pct} max={100} aria-label="Transfer progress"/>
        <div className="meta flex gap-3 flex-wrap tabular-nums"><span className="text-mint">{pct}%</span><span>{(file.speed / 1e6).toFixed(2)} MB/s</span>
          {eta((file.size - file.bytes) / file.speed)}</div>
      </>}
    </div>
    {item.type === 'text' ? <CopyButton text={item.content} label="Copy" notify={notify}/> :
      item.url && <button className="secondary" onClick={() => save(item.url!, item.name)}><Download size={16}/>Save</button>}
  </li>
}

export default function History({ items, auto, setAuto, clear, notify }: {
  items: Item[]; auto: boolean; setAuto: (value: boolean) => void; clear: () => void; notify: (text: string) => void
}) {
  const received = items.filter((item): item is Received =>
    item.type === 'file' && item.direction === 'incoming' && item.status === 'complete' && !!item.url
  ).reverse()
  return <section className="panel history">
    <div className="flex flex-wrap items-center gap-4">
      <h2 className="mr-auto"><ArrowLeftRight/>Transfers</h2>
      {received.length >= 2 && <SaveAll files={received} notify={notify}/>}
      <div className="flex items-center gap-4">
        <Toggle label="Auto-download" value={auto} change={setAuto}/>
        {items.some(i => i.type === 'text' || i.status === 'complete' || i.status === 'failed') &&
          <button title="Clear history" aria-label="Clear history" onClick={clear}><Trash2 size={17}/></button>}
      </div>
    </div>
    {items.length ? <ul aria-live="polite" aria-relevant="additions">{items.map(item => <Row item={item} key={item.key} notify={notify}/>)}</ul> :
      <div className="empty flex items-center justify-center gap-2.5"><Inbox size={20}/>No transfers yet</div>}
  </section>
}
