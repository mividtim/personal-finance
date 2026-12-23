import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {once} from 'node:events'
import {readFile} from 'node:fs/promises'
import {createServer} from 'node:http'
import {release} from 'node:os'
import {chromium} from 'playwright'
import {renderFavicon} from '../src/favicon.ts'

const web = new URL('../web/', import.meta.url)
const template = await readFile(new URL('index.html', web), 'utf8')
const local = '/icons/easy-wind-local-v1.svg'
const preview = '/icons/easy-wind-preview-v1.svg'
const production = '/icons/easy-wind-production-v1.svg'
let blockedBrowserRequests = 0
let document = template

const server = createServer(async (request, response) => {
  const path = request.url
  if (path === '/') {
    response.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'}).end(document)
  } else if (/^\/(?:[a-z-]+\.js|icons\/[a-z0-9-]+\.svg)$/.test(path)) {
    try {
      const body = await readFile(new URL(path.slice(1), web))
      if (path.endsWith('.svg')) {
        response.writeHead(200, {
          'Content-Type': 'image/svg+xml',
          'Cache-Control': 'public, max-age=31536000, immutable'
        }).end(body, () => server.emit('favicon', path))
      } else {
        response.writeHead(200, {'Content-Type': 'text/javascript'}).end(body)
      }
    } catch {
      response.writeHead(404).end()
    }
  } else {
    if (!path.startsWith('/')) blockedBrowserRequests++
    response.writeHead(404).end()
  }
})
server.on('connect', (_request, socket) => {
  blockedBrowserRequests++
  socket.destroy()
})

async function checkIcon(page, html, expectedHref, expectedColor, expectedWake, label) {
  document = html
  // The browser's own favicon request must arrive before explicitly decoding the image.
  const nativeFavicon = once(server, 'favicon', {signal: AbortSignal.timeout(10_000)})
  const [requestedPath] = await Promise.all([
    nativeFavicon.then(([path]) => path),
    page.goto(origin)
  ])

  await page.getByRole('heading', {name: 'Checking', exact: true}).waitFor()
  const link = page.locator('head link[rel="icon"]')
  assert.equal(await link.count(), 1)
  assert.equal(await link.getAttribute('type'), 'image/svg+xml')
  assert.equal(await link.getAttribute('href'), expectedHref)
  const url = new URL(expectedHref, origin)
  assert.equal(requestedPath, url.pathname)

  const {color, wake, sailPixels} = await page.evaluate(async (iconUrl) => {
    const image = new Image(16, 16)
    image.src = iconUrl
    await image.decode()
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 16
    const context = canvas.getContext('2d')
    context.drawImage(image, 0, 0, 16, 16)
    const {data} = context.getImageData(0, 0, 16, 16)
    const light = (x, y) => {
      const i = (y * 16 + x) * 4
      return Math.min(data[i], data[i + 1], data[i + 2], data[i + 3]) > 210
    }
    return {
      color: Array.from(context.getImageData(2, 7, 1, 1).data),
      wake: Array.from({length: 5}, (_, i) => Number(light(8, 10 + i))).join(''),
      sailPixels: Array.from({length: 160}, (_, i) => light(i % 16, Math.floor(i / 16)))
        .filter(Boolean).length
    }
  }, url.href)
  assert.deepEqual(color, expectedColor)
  assert.equal(wake, expectedWake)
  assert.ok(sailPixels >= 15, 'the shared sail must remain visible at 16×16')
  console.log('PER-118 favicon', JSON.stringify({
    label, nativeRequest: requestedPath, status: 200, size: '16×16', color, wake, sailPixels
  }))
}

await once(server.listen(0, '127.0.0.1'), 'listening')
const origin = `http://127.0.0.1:${server.address().port}`
const externalAppRequests = []
let browser
try {
  browser = await chromium.launch({
    channel: 'chromium',
    args: [`--proxy-server=${origin}`, '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']
  })
  console.log('PER-118 environment', JSON.stringify({
    sha: execFileSync('git', ['rev-parse', 'HEAD'], {encoding: 'utf8'}).trim(),
    os: process.platform, release: release(), node: process.version, chromium: browser.version(),
    command: 'node tests/favicon-browser.mjs'
  }))

  async function newPage() {
    const page = await browser.newPage({serviceWorkers: 'block'})
    page.on('request', request => {
      const url = new URL(request.url())
      if (url.origin !== origin) externalAppRequests.push(url.origin)
    })
    return page
  }

  const slate = [69, 85, 109, 255]
  const page = await newPage()
  for (const [faviconUrl, color, wake] of [
    [local, slate, '10101'],
    [preview, [139, 84, 13, 255], '01010'],
    [production, [17, 63, 56, 255], '01100']
  ]) {
    await checkIcon(page, renderFavicon(template, {faviconUrl}), faviconUrl, color, wake, 'supplied URL')
  }
  await page.close()

  for (const [label, html] of [
    ['static main app', template],
    ['missing config', renderFavicon(template)],
    ['external URL refused', renderFavicon(template, {faviconUrl: 'https://assets.invalid' + preview})],
    ['unbundled path refused', renderFavicon(template, {faviconUrl: '/icons/unbundled.svg'})],
    ['markup refused', renderFavicon(template, {faviconUrl: preview + '"><link rel="icon">'})]
  ]) {
    const page = await newPage()
    await checkIcon(page, html, local.slice(1), slate, '10101', label)
    await page.close()
  }
  assert.deepEqual(externalAppRequests, [])
  console.log('PER-118 network', JSON.stringify({
    externalAppRequests, blockedBrowserRequests, forwardedRequests: 0
  }))
} finally {
  try {
    await browser?.close()
  } finally {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  }
}
