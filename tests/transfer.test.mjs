import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHash, randomBytes } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { preview } from 'vite'
import { chromium } from 'playwright-core'
import jsQR from 'jsqr'
import { PNG } from 'pngjs'
import JSZip from 'jszip'

async function settlePairing(page) {
  await page.locator('.session').evaluate(async panel => {
    await new Promise(resolve => requestAnimationFrame(resolve))
    await Promise.all(panel.getAnimations({ subtree: true }).map(a => a.finished))
  })
}

async function scan(page) {
  await settlePairing(page)
  const png = PNG.sync.read(await page.locator('.qr svg').screenshot())
  const result = jsQR(new Uint8ClampedArray(png.data), png.width, png.height)
  assert.ok(result, 'Pairing QR must decode')
  assert.equal(result.data, await page.getByLabel('Pairing link').inputValue())
  return result.data
}

// Relay PeerJS signaling locally during tests. All data still traverses a
// real browser RTCPeerConnection. QUICKDROP_CLOUD=1 exercises cloud signaling.
async function localSignaling(context) {
  const sockets = new Map()
  await context.routeWebSocket(/\/peerjs\?/, socket => {
    const id = new URL(socket.url()).searchParams.get('id')
    sockets.set(id, socket)
    socket.onClose(() => sockets.delete(id))
    socket.onMessage(text => {
      const message = JSON.parse(text)
      sockets.get(message.dst)?.send(JSON.stringify({ ...message, src: id }))
    })
    socket.send(JSON.stringify({ type: 'OPEN' }))
  })
}

const row = (page, name) => page.locator('li').filter({ hasText: name }).first()
const button = (page, name, label) => row(page, name).getByRole('button', { name: label, exact: true })
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

async function verifyRecovery(host, phone, t) {
  for (const page of [host, phone]) {
    await page.getByRole('button', { name: 'Clear history' }).click()
    // Inject failures on the actual data channel, below the app's hashing layer.
    await page.evaluate(() => {
      const send = RTCDataChannel.prototype.send
      const fault = window.fault = { frames: 0, cutAt: 0, corrupt: false, dropReceipt: false }
      RTCDataChannel.prototype.send = function (payload) {
        if (fault.dropReceipt) {
          const text = typeof payload === 'string' ? payload : new TextDecoder().decode(payload)
          if (text.includes('result') && text.includes('complete')) {
            fault.dropReceipt = false
            this.close()
            return
          }
        }
        if (payload instanceof ArrayBuffer && payload.byteLength > 10_000) {
          if (++fault.frames === fault.cutAt) setTimeout(() => this.close(), 0)
          if (fault.corrupt) {
            fault.corrupt = false
            payload = payload.slice(0)
            new Uint8Array(payload)[8000] ^= 1
          }
        }
        return send.call(this, payload)
      }
    })
  }
  const name = 'resume.bin'
  const data = randomBytes(16 * 1024 * 1024 + 123)
  const file = { name, mimeType: 'application/octet-stream', buffer: data }
  const queued = 'queued.txt'
  await host.locator('input[type=file]').setInputFiles([
    file, { name: queued, mimeType: 'text/plain', buffer: Buffer.from('next') },
  ])
  await button(host, name, 'Pause').dispatchEvent('click')
  await row(phone, name).getByText('Paused').waitFor()
  await button(host, queued, 'Cancel').click()
  await button(host, queued, 'Retry').click()
  await row(host, queued).getByText('Queued', { exact: true }).waitFor()
  assert.equal(await phone.evaluate(() => document.documentElement.scrollWidth), 390)
  const cutAt = await host.evaluate(() => window.fault.cutAt = window.fault.frames + 256)
  await button(phone, name, 'Resume').click()
  const reconnecting = page => page.locator('.connectionStrip').getByText('Reconnecting…').waitFor()
  await Promise.all([host, phone].map(reconnecting))
  for (const page of [host, phone]) {
    await row(page, name).getByText('SHA-256 verified').click()
    assert.equal(await row(page, name).locator('code').innerText(), sha256(data))
    assert.equal(await page.getByText(name, { exact: true }).count(), 1)
  }
  const frames = await host.evaluate(() => window.fault.frames)
  assert.ok(frames >= 1024 && frames < 1024 + cutAt / 2, 'Resume should only resend unreceived chunks')
  await button(phone, queued, 'Save').waitFor()
  const saved = phone.waitForEvent('download')
  await button(phone, name, 'Save').click()
  assert.deepEqual(await readFile(await (await saved).path()), data)
  t.diagnostic('Reconnected at frame ' + cutAt + ' and verified 16 MiB + 123 bytes in ' + frames + ' full frames')

  const downloads = []
  host.on('download', download => downloads.push(download))
  const reverse = 'reverse.bin'
  await phone.locator('input[type=file]').setInputFiles({ ...file, name: reverse })
  await button(host, reverse, 'Pause').dispatchEvent('click')
  await row(phone, reverse).getByText('Paused').waitFor()
  await button(host, reverse, 'Cancel').click()
  await row(phone, reverse).getByText('Cancelled').waitFor()
  await phone.evaluate(() => { window.fault.corrupt = true })
  await button(phone, reverse, 'Retry').click()
  for (const page of [host, phone]) await row(page, reverse).getByText('SHA-256 mismatch').waitFor()
  assert.equal(await button(host, reverse, 'Save').count(), 0)
  assert.equal(downloads.length, 0)
  // Drop the final acknowledgement. The sender should recover its receipt
  // without triggering a second download on the receiving device.
  await host.evaluate(() => { window.fault.dropReceipt = true })
  const retried = host.waitForEvent('download')
  await button(phone, reverse, 'Retry').click()
  await Promise.all([host, phone].map(reconnecting))
  assert.equal(sha256(await readFile(await (await retried).path())), sha256(data))
  await row(phone, reverse).getByText('SHA-256 verified').waitFor()
  assert.equal(downloads.length, 1)
  t.diagnostic('Rejected a one-bit change, retried in reverse and recovered a lost receipt without a duplicate download')
}

test('pair with PIN, transfer files and text, recover, and regenerate link', { timeout: 360_000 }, async t => {
  const server = await preview({ preview: { host: '127.0.0.1', port: 0, open: false } })
  t.after(() => server.close())
  const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || 'chrome' })
  t.after(() => browser.close())
  const context = await browser.newContext({ acceptDownloads: true })
  await context.addInitScript(() => {
    window.transferStats = { requested: 0, acquired: 0, released: 0, speed: false }
    if (navigator.wakeLock) {
      const request = navigator.wakeLock.request.bind(navigator.wakeLock)
      navigator.wakeLock.request = async type => {
        if (type === 'screen') window.transferStats.requested++
        const lock = await request(type)
        window.transferStats.acquired++
        lock.addEventListener('release', () => window.transferStats.released++)
        return lock
      }
    }
    const observer = new MutationObserver(() => {
      for (const bar of document.querySelectorAll('progress')) {
        const text = bar.nextElementSibling.textContent
        if (bar.value > 0 && bar.value < 100 && text.includes(bar.value + '%') && /[1-9].* MB\/s/.test(text)) {
          window.transferStats.speed = true
          observer.disconnect()
        }
      }
    })
    observer.observe(document, { childList: true, subtree: true, characterData: true })
  })
  const live = process.env.QUICKDROP_LIVE
  const host = await context.newPage()
  const phone = await context.newPage()
  const fallback = process.env.QUICKDROP_FALLBACK
  if (fallback) {
    const route = /\/peerjs\?/
    for (const [role, page] of [['host', host], ['guest', phone]]) {
      await page.routeWebSocket(route, socket => {
        if (fallback === role || fallback === 'both') return socket.close()
        socket.onMessage(text => {
          const message = JSON.parse(text)
          if (message.type === 'OFFER') socket.send(JSON.stringify({ type: 'EXPIRE', src: message.dst }))
        })
        socket.send(JSON.stringify({ type: 'OPEN' }))
      })
    }
  } else if (!live && !process.env.QUICKDROP_CLOUD) await localSignaling(context)
  const errors = []
  for (const page of [host, phone]) {
    page.on('pageerror', e => errors.push(e))
    page.on('console', m => { if (m.type() === 'error') console.error(m.text()) })
    page.setDefaultTimeout(40_000)
  }
  await phone.setViewportSize({ width: 390, height: 844 })
  await host.goto(live ? 'https://vaelorr.github.io/quickdrop/' : server.resolvedUrls.local[0])
  const wait = (page, text) => page.getByText(text, { exact: true }).first().waitFor()
  const click = (page, text) => page.getByText(text, { exact: true }).first().click()
  const connected = 'Connected (Encrypted P2P)'
  await wait(host, 'Waiting for peer')
  for (const width of [1440, 1024, 810, 390, 320]) {
    await host.setViewportSize({ width, height: 900 })
    await host.evaluate(() => document.fonts.ready)
    if (process.env.SNAPSHOTS) await host.screenshot({ path: 'test-results/' + width + '.png', fullPage: true })
    assert.equal(await host.evaluate(() => document.documentElement.scrollWidth), width)
  }
  await host.setViewportSize({ width: 1280, height: 900 })
  const link = await scan(host)
  await click(host, 'Require PIN')
  await host.getByLabel('4-digit PIN').fill('0056')
  await click(host, 'Set PIN')
  await phone.goto(link)
  const enter = async digits => {
    await phone.locator('main').getByLabel('4-digit PIN').fill(digits)
    await click(phone, 'Connect')
  }
  await enter('1111')
  await wait(phone, 'Incorrect PIN. Try again.')
  await enter('0056')
  await Promise.all([host, phone].map(page => wait(page, connected)))
  for (const page of [host, phone]) {
    await settlePairing(page)
    assert.ok((await page.locator('.session').boundingBox()).height < 80)
    if (process.env.SNAPSHOTS) await page.screenshot({ path: 'test-results/paired-' + page.viewportSize().width + '.png', fullPage: true })
    await click(page, 'Show QR')
    assert.equal(await scan(page), link)
    await click(page, 'Hide QR')
    await settlePairing(page)
    const card = await page.locator('.sendPanel').boundingBox()
    const bar = await page.locator('.composer').boundingBox()
    assert.equal(card.width, bar.width)
    assert.ok(bar.y > card.y + card.height && bar.height < 80)
  }
  await click(phone, 'Auto-download')
  const drag = await host.evaluateHandle(() => {
    const data = new DataTransfer()
    data.items.add(new File(['dropped on header'], 'drop.txt'))
    return data
  })
  const header = host.locator('header')
  await header.dispatchEvent('dragenter', { dataTransfer: drag })
  await header.dispatchEvent('dragover', { dataTransfer: drag })
  assert.deepEqual(await host.locator('.dragOverlay').boundingBox(), { x: 0, y: 0, ...host.viewportSize() })
  await header.dispatchEvent('drop', { dataTransfer: drag })
  await host.locator('.dragOverlay').waitFor({ state: 'detached' })
  await wait(phone, 'drop.txt')
  assert.equal(await phone.getByText('Save all (.zip)').count(), 0)
  assert.equal(await phone.getByText('drop.txt').count(), 1)
  await drag.dispose()
  const data = randomBytes(8 * 1024 * 1024 + 109)
  const reverse = randomBytes(16 * 1024)
  const name = 'sample.HEIC'
  const downloaded = host.waitForEvent('download')
  await Promise.all([
    host.locator('input[type=file]').setInputFiles([
      { name, mimeType: 'application/octet-stream', buffer: data },
      { name: 'empty.zip', mimeType: 'application/zip', buffer: Buffer.alloc(0) },
      { name: 'drop.txt', mimeType: 'text/plain', buffer: Buffer.from('second copy') }
    ]),
    phone.locator('input[type=file]').setInputFiles({ name: 'original.MOV', mimeType: 'video/quicktime', buffer: reverse }),
  ])
  const text = 'Hello 👋 https://example.org/test'
  await phone.locator('textarea').fill(text)
  await phone.locator('textarea').press('Enter')
  await host.getByRole('link', { name: 'https://example.org/test' }).waitFor()
  assert.deepEqual(await readFile(await (await downloaded).path()), reverse)
  await wait(phone, 'empty.zip')
  assert.equal(await row(phone, 'empty.zip').locator('code').textContent(), sha256(Buffer.alloc(0)))
  const manual = phone.waitForEvent('download')
  await phone.locator('li').filter({ hasText: name }).getByText('Save').click()
  assert.deepEqual(await readFile(await (await manual).path()), data)
  await wait(host, 'Sent')
  await phone.locator('li').filter({ hasText: 'drop.txt' }).getByText('Save', { exact: true }).nth(1).waitFor()
  await phone.getByText('Received', { exact: true }).nth(3).waitFor()
  assert.equal(await phone.evaluate(() => document.documentElement.scrollWidth), 390)
  assert.equal(await host.getByText('Save all (.zip)').count(), 0)
  const archiveDownload = phone.waitForEvent('download')
  await click(phone, 'Save all (.zip)')
  const archive = await JSZip.loadAsync(await readFile(await (await archiveDownload).path()), { checkCRC32: true })
  assert.equal(Object.keys(archive.files).length, 4)
  assert.equal(await archive.file('drop.txt').async('string'), 'dropped on header')
  assert.equal(await archive.file('drop (2).txt').async('string'), 'second copy')
  assert.equal(await archive.file('empty.zip').async('string'), '')
  assert.deepEqual(await archive.file(name).async('nodebuffer'), data)
  for (const page of [host, phone]) {
    await page.waitForFunction(() => window.transferStats.acquired === window.transferStats.released)
    const stats = await page.evaluate(() => window.transferStats)
    t.diagnostic(JSON.stringify(stats))
    assert.ok(stats.speed)
    assert.ok(stats.requested > 0)
    assert.equal(stats.acquired, stats.released)
  }
  if (process.env.QUICKDROP_LARGE) {
    await host.locator('input[type=file]').evaluate(input => {
      const block = new Uint8Array(1024 * 1024)
      for (let i = 0; i < block.length; i++) block[i] = i % 251
      const blob = new Blob([block])
      const files = new DataTransfer()
      files.items.add(new File(Array(512).fill(blob), 'large.bin'))
      input.files = files.files
      input.dispatchEvent(new Event('change', { bubbles: true }))
    })
    const save = phone.locator('li').filter({ hasText: 'large.bin' }).getByText('Save')
    await save.waitFor({ timeout: 240_000 })
    const event = phone.waitForEvent('download')
    await save.click()
    let offset = 0
    for await (const chunk of createReadStream(await (await event).path())) {
      for (const byte of chunk) {
        if (byte !== (offset % 1048576) % 251) assert.fail('Mismatch at byte ' + offset)
        offset++
      }
    }
    assert.equal(offset, 512 * 1048576)
    t.diagnostic('Verified ' + offset + ' bytes')
  }
  await verifyRecovery(host, phone, t)
  await click(host, 'Disconnect')
  await click(host, 'New session')
  await wait(host, 'Waiting for peer')
  await wait(phone, 'Disconnected')
  const fresh = await scan(host)
  assert.notEqual(fresh, link)
  await wait(host, 'No transfers yet')
  await phone.goto(fresh)
  await Promise.all([host, phone].map(page => wait(page, connected)))
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  await host.locator('textarea').fill('Keep my draft')
  await host.locator('textarea').evaluate((field, base64) => {
    const bytes = Uint8Array.from(atob(base64), c => c.charCodeAt(0))
    const clipboardData = new DataTransfer()
    clipboardData.items.add(new File([bytes], 'clip.png', { type: 'image/png' }))
    field.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }))
  }, png)
  const thumb = phone.locator('li').filter({ hasText: 'clip.png' }).locator('img')
  await thumb.waitFor()
  await thumb.evaluate(img => img.decode())
  assert.equal(await thumb.evaluate(img => img.naturalWidth), 1)
  assert.equal(await host.locator('textarea').inputValue(), 'Keep my draft')
  await thumb.click()
  const lightbox = phone.getByRole('dialog', { name: 'Preview of clip.png' })
  await lightbox.locator('img').evaluate(img => img.decode())
  const imageDownload = phone.waitForEvent('download')
  await lightbox.getByText('Download').click()
  assert.deepEqual(await readFile(await (await imageDownload).path()), Buffer.from(png, 'base64'))
  await phone.keyboard.press('Escape')
  await lightbox.waitFor({ state: 'hidden' })
  await host.bringToFront()
  await context.grantPermissions(['clipboard-write'], { origin: new URL(host.url()).origin })
  await host.evaluate(async base64 => {
    const blob = new Blob([Uint8Array.from(atob(base64), c => c.charCodeAt(0))], { type: 'image/png' })
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })])
  }, png)
  await host.getByRole('button', { name: 'Show QR' }).focus()
  await host.keyboard.press(process.platform === 'darwin' ? 'Meta+v' : 'Control+v')
  await phone.locator('.thumbnail').nth(1).waitFor()
  assert.equal(await phone.locator('.thumbnail').count(), 2)
  await wait(phone, 'Save all (.zip)')
  await phone.getByRole('button', { name: 'Clear history' }).click()
  await wait(phone, 'No transfers yet')
  assert.equal(await phone.getByText('Save all (.zip)').count(), 0)
  assert.deepEqual(errors, [])
})
