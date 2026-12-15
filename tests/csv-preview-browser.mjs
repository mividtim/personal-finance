import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { release } from 'node:os'
import { chromium } from 'playwright'

const browser = await chromium.launch()
try {
  const context = await browser.newContext({ acceptDownloads: true })
  await context.addInitScript(() => {
    window.csvPreviewEffects = []
    function watch(target, key) {
      const original = target[key]
      target[key] = function (...args) {
        window.csvPreviewEffects.push(key)
        return Reflect.apply(original, this, args)
      }
    }
    watch(window, 'fetch')
    watch(XMLHttpRequest.prototype, 'send')
    watch(Navigator.prototype, 'sendBeacon')
    for (const method of ['setItem', 'removeItem', 'clear']) watch(Storage.prototype, method)
    for (const method of ['open', 'deleteDatabase']) watch(IDBFactory.prototype, method)
    if (window.CacheStorage) {
      for (const method of ['open', 'delete']) watch(CacheStorage.prototype, method)
    }
  })
  const page = await context.newPage()
  const pageErrors = []
  page.on('pageerror', error => pageErrors.push(error.message))
  page.on('dialog', async dialog => {
    pageErrors.push('Unexpected dialog')
    await dialog.dismiss()
  })
  const url = new URL('../web/csv-preview.html', import.meta.url).href
  await page.goto(url)
  const requests = []
  const navigations = []
  context.on('request', request => request.url().startsWith('blob:') || requests.push(request.url()))
  page.on('framenavigated', frame => navigations.push(frame.url()))
  await page.getByRole('heading', { name: 'Fictional CSV preview' }).waitFor()
  console.log('PER-42 Chromium environment', JSON.stringify({
    sha: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    os: process.platform, release: release(), node: process.version, chromium: browser.version(),
    command: 'npm run verify', entry: 'web/csv-preview.html (file URL)'
  }))

  const status = page.getByRole('status')
  const file = page.getByLabel('Choose a fictional CSV file')
  const sampleButton = page.getByRole('button', { name: 'Preview fictional sample' })
  const table = () => page.locator('tbody tr').evaluateAll(rows =>
    rows.map(row => [...row.cells].map(cell => cell.textContent)))
  const errors = () => page.locator('#errors li').allTextContents()
  const select = buffer => file.setInputFiles({
    name: 'fictional-register.csv', mimeType: 'text/csv', buffer: Buffer.from(buffer)
  })
  const expectStatus = message => page.getByText(message, { exact: true }).waitFor()
  const header = 'date,account,description,amount'
  const sampleRows = [
    ['2', '2034-01-03', 'Orchard Checking', 'Demo deposit', '12500'],
    ['3', '2034-01-04', 'Orchard Checking', 'Pie, "pear"', '-1234'],
    ['4', '2034-01-05', 'Orchard Savings', 'Demo adjustment', '0']
  ]
  await sampleButton.click()
  await expectStatus('3 valid, 0 invalid.')
  assert.deepEqual(await table(), sampleRows)
  const downloadReady = page.waitForEvent('download')
  await page.getByRole('link', { name: 'Download fictional CSV' }).click()
  const download = await downloadReady
  assert.equal(download.suggestedFilename(), 'fictional-register.csv')
  const chunks = []
  for await (const chunk of await download.createReadStream()) chunks.push(chunk)
  const sampleFile = Buffer.concat(chunks)
  for (let repeat = 0; repeat < 2; repeat += 1) {
    await select(sampleFile)
    await expectStatus('3 valid, 0 invalid.')
    assert.deepEqual(await table(), sampleRows)
    assert.equal(await file.inputValue(), '')
  }
  console.log('PER-42 sample, download and repeated file selection', JSON.stringify(await table()))

  const markup = '<img src="https://example.invalid/probe" onerror="alert(1)">'
  const formula = '=HYPERLINK("https://example.invalid")'
  await select([
    header,
    '2034-02-30,Demo,Invalid date,1.00',
    '2034-02-28,Demo,Invalid amount,1e3',
    '2034-02-28,Demo,Too few',
    '2034-02-28,Demo,"bad"suffix,1.00',
    '2034-02-28,Demo,"line 1\nline 2",+90071992547409.91',
    '2034-02-28,Demo,"' + markup.replaceAll('"', '""') + '",-0.01',
    '2034-02-28,Demo,"' + formula.replaceAll('"', '""') + '",-0.00',
    '2034-02-28,Demo,' + 'x'.repeat(513) + ',1.00',
    '2034-02-28,Demo,Overflow,90071992547409.92',
    '2034-02-28,Demo,"unclosed'
  ].join('\r\n'))
  await expectStatus('3 valid, 7 invalid.')
  assert.deepEqual(await errors(), [
    'Record 2: Use a valid calendar date in YYYY-MM-DD format.',
    'Record 3: Use a signed or unsigned amount with exactly two decimal places.',
    'Record 4: Expected exactly four cells.',
    'Record 5: Invalid CSV quoting.',
    'Record 9: A cell exceeds 512 UTF-16 code units.',
    'Record 10: Amount is outside the supported cents range.',
    'Record 11: Unclosed quoted cell.'
  ])
  assert.deepEqual(await table(), [
    ['6', '2034-02-28', 'Demo', 'line 1\nline 2', '9007199254740991'],
    ['7', '2034-02-28', 'Demo', markup, '-1'],
    ['8', '2034-02-28', 'Demo', formula, '0']
  ])
  assert.equal(await page.locator('tbody img, tbody a, tbody script').count(), 0)
  console.log('PER-42 malformed rows and literal text', JSON.stringify({
    errors: await errors(), validCents: (await table()).map(row => row.at(-1))
  }))

  const valid = '\n2034-02-28,Demo,Generated,1.00'
  const fourHundred = header + valid.repeat(400)
  for (const [contents, expected] of [
    ['date,description,account,amount' + valid, 'Record 1: expected the exact header date,account,description,amount.'],
    [Buffer.alloc(65537, 97), 'File exceeds the 64 KiB limit.'],
    [Buffer.from([255]), 'Could not read this file as UTF-8 text.'],
    [fourHundred + valid, 'File exceeds the 400-data-record limit.']
  ]) {
    await select(contents)
    await expectStatus(expected)
    assert.deepEqual(await table(), [])
    assert.deepEqual(await errors(), [])
    console.log('PER-42 refusal', await status.innerText())
  }
  await select(fourHundred)
  await expectStatus('400 valid, 0 invalid.')
  assert.equal((await table()).length, 400)
  console.log('PER-42 record limit accepted', await status.innerText())

  assert.equal(page.url(), url)
  assert.equal(context.pages().length, 1)
  assert.deepEqual(pageErrors, [])
  assert.deepEqual(requests, [])
  assert.deepEqual(navigations, [])
  assert.deepEqual(await context.cookies(), [])
  const effects = await page.evaluate(() => ({
    calls: window.csvPreviewEffects,
    localKeys: localStorage.length,
    sessionKeys: sessionStorage.length
  }))
  assert.deepEqual(effects, { calls: [], localKeys: 0, sessionKeys: 0 })
  console.log('PER-42 after-load effects', JSON.stringify({ requests, navigations, ...effects }))
  await page.reload()
  await expectStatus('Choose a file or preview the sample.')
  assert.deepEqual(await table(), [])
  console.log('PER-42 reload', await status.innerText())
} finally {
  await browser.close()
}
