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
  const forecast = await context.newPage()
  const forecastUrl = new URL('../web/index.html', import.meta.url).href
  await forecast.goto(forecastUrl)
  const forecastLow = forecast.locator('section strong').first()
  await forecastLow.waitFor()
  await forecast.getByRole('button', { name: 'Add entry' }).waitFor()
  const forecastBefore = await forecastLow.innerText()
  assert.equal(forecastBefore, '$1,325.00')
  const forecastRows = () => forecast.locator('#forecast').innerText()
  const rowsBefore = await forecastRows()
  const requests = []
  const navigations = []
  context.on('request', request => request.url().startsWith('blob:') || requests.push(request.url()))
  page.on('framenavigated', frame => navigations.push(frame.url()))
  await page.getByRole('heading', { name: 'Fictional CSV preview' }).waitFor()
  console.log('CSV preview Chromium environment', JSON.stringify({
    sha: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    os: process.platform, release: release(), node: process.version, chromium: browser.version(),
    command: 'npm run verify', entry: page.url()
  }))

  const status = page.getByRole('status', { name: 'Preview status' })
  const file = page.getByLabel('Choose a fictional CSV file')
  const sampleButton = page.getByRole('button', { name: 'Preview fictional sample' })
  const table = () => page.locator('.table-scroll tbody').first().locator('tr').evaluateAll(rows =>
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

  const report = page.locator('#reconciliation-report')
  const account = page.getByLabel('CSV account')
  const start = page.getByLabel('Statement start')
  const end = page.getByLabel('Statement end')
  async function period(first, last) {
    await start.fill(first)
    await end.fill(last)
  }
  const opening = page.getByLabel('Opening balance')
  const expected = page.getByLabel('Expected closing balance')
  const generated = [
    header,
    '2034-02-28,Demo Checking,Generated credit,0.10',
    '2034-02-28,Demo Checking,Generated debit,-0.03',
    '2034-02-28,Demo Savings,Unrelated credit,10.00'
  ].join('\n')
  for (const [fileContents, csvStatus, expectedBalance, difference] of [
    [generated, '3 valid, 0 invalid.', '1.07', '0'],
    [generated + '\n2034-03-01,Demo Checking,Generated credit,0.05', '4 valid, 0 invalid.', '1.07', '+5']
  ]) {
    await select(fileContents)
    await expectStatus(csvStatus)
    assert.equal(await report.isVisible(), false)
    assert.equal(await opening.inputValue(), '')
    assert.equal(await expected.inputValue(), '')
    await account.selectOption('Demo Checking')
    await period('2034-02-28', '2034-03-01')
    await opening.fill('1.00')
    await expected.fill(expectedBalance)
    await expectStatus(difference === '0' ? 'Balances match.' : 'Balances differ.')
    const values = await report.locator('dd').allTextContents()
    assert.deepEqual(values, [difference === '0' ? '107' : '112', difference])
    console.log('PER-44 reconciliation (closing and discrepancy in cents)', JSON.stringify(values))
  }
  await account.selectOption('Demo Savings')
  assert.equal(await report.isVisible(), false)
  assert.equal(await opening.inputValue(), '')
  assert.equal(await expected.inputValue(), '')
  await select(generated + '\n2034-02-30,Demo Savings,Invalid date,0.01')
  await expectStatus('3 valid, 1 invalid.')
  await expectStatus('Reconciliation requires a CSV with no invalid rows.')
  assert.equal(await account.isDisabled(), true)
  assert.equal(await report.isVisible(), false)
  console.log('PER-44 invalid unrelated row blocked reconciliation')
  assert.equal(await forecastLow.innerText(), forecastBefore)
  assert.equal(await forecastRows(), rowsBefore)
  console.log('PER-44 live forecast unchanged', JSON.stringify({ url: forecast.url(), low: await forecastLow.innerText() }))

  const valid = '\n2034-02-28,Demo,Generated,1.00'
  const fourHundred = header + valid.repeat(400)
  for (const [contents, expected] of [
    ['date,description,account,amount' + valid, 'Record 1: expected the exact register or cashbook header.'],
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
  assert.deepEqual(await page.locator('#duplicate-records li').allTextContents(), [
    'Records ' + Array.from({ length: 400 }, (_, index) => index + 2).join(', ')
  ])
  console.log('PER-42 record limit accepted', await status.innerText())

  const isolated = page.locator('#csv-forecast')
  const plan = page.getByLabel('Bundled fictional plan', { exact: true })
  const run = page.getByRole('button', { name: 'Run isolated forecast' })
  const clear = page.getByRole('button', { name: 'Clear isolated forecast' })
  const projected = page.locator('#csv-forecast-rows tr')
  const single = [
    header,
    '2034-03-01,Demo Checking,Late synthetic debit,-0.03',
    '2034-02-28,Demo Checking,Earlier synthetic credit,+0.10'
  ].join('\n')
  async function checkpoints(initial, closing, first = '2034-02-28', last = '2034-03-01') {
    await account.selectOption('Demo Checking')
    await period(first, last)
    await opening.fill(initial)
    await expected.fill(closing)
  }
  async function noForecast() {
    await isolated.waitFor({ state: 'hidden' })
    assert.equal(await projected.count(), 0)
  }
  async function chooseOriginal() {
    assert.equal(await plan.inputValue(), '')
    assert.equal(await run.isVisible(), false)
    await plan.selectOption('original')
  }
  async function loadMatch() {
    await select(single)
    await expectStatus('2 valid, 0 invalid.')
    await checkpoints('1.00', '1.07')
    await expectStatus('Balances match.')
    await chooseOriginal()
    await noForecast()
    await run.click()
    await isolated.waitFor()
  }

  await loadMatch()
  const projection = await projected.evaluateAll(rows => rows.map(row =>
    [...row.cells].map(cell => cell.textContent)))
  assert.deepEqual(projection, [
    ['2034-03-01', 'Reconciled opening', '—', '$1.07'],
    ['2034-03-02', 'Generated rent', '-$1,450.00', '-$1,448.93'],
    ['2034-03-05', 'Generated electricity', '-$125.00', '-$1,573.93'],
    ['2034-03-07', 'Generated paycheck', '$2,250.00', '$676.07'],
    ['2034-03-13', 'Generated internet', '-$69.00', '$607.07']
  ])
  assert.match(await isolated.innerText(), /Demo Checking.*2034-03-01[\s\S]*2034-03-15/)
  await expectStatus('Forecast low · -$1,573.93')
  console.log('PER-45 opt-in from calculated close', JSON.stringify({
    source: await page.locator('#csv-forecast-source').innerText(), projection
  }))
  async function verifyPlan(label, opening, low, ending, ignored) {
    const source = await page.locator('#csv-forecast-source').innerText()
    const window = await page.locator('#csv-forecast-window').innerText()
    assert.ok(source.startsWith('Bundled fictional plan: ' + label))
    assert.equal(window, 'Includes 2034-03-02 through 2034-03-15 (both dates included). Earlier and later plan dates are ignored.')
    await expectStatus('Sample only. The scheduled pay and bills are fictional.')
    await expectStatus('Forecast opening · ' + opening)
    await expectStatus('Forecast low · ' + low)
    await expectStatus('Forecast ending · ' + ending)
    assert.deepEqual(await page.locator('#csv-forecast-ignored-entries li').allTextContents(), ignored)
    return { source, window, opening, low, ending, ignored }
  }
  const originalPlan = await verifyPlan('Original rent and paycheck', '$1.07', '-$1,573.93', '$607.07', [])
  await expectStatus('No plan entries outside the horizon.')
  console.log('PER-56 original plan', JSON.stringify({ ...originalPlan, projection }))

  await plan.selectOption('alternate')
  await noForecast()
  await run.click()
  await isolated.waitFor()
  const alternateProjection = await projected.evaluateAll(rows => rows.map(row =>
    [...row.cells].map(cell => cell.textContent)))
  // In cents: 107 - 8755 = -8648; + 120025 = 111377; - 160075 = -48698; + 80010 = 31312.
  assert.deepEqual(alternateProjection, [
    ['2034-03-01', 'Reconciled opening', '—', '$1.07'],
    ['2034-03-02', 'Generated utility bill', '-$87.55', '-$86.48'],
    ['2034-03-04', 'Generated first paycheck', '$1,200.25', '$1,113.77'],
    ['2034-03-08', 'Generated rent', '-$1,600.75', '-$486.98'],
    ['2034-03-15', 'Generated second paycheck', '$800.10', '$313.12']
  ])
  const alternatePlan = await verifyPlan('Split pay and bills', '$1.07', '-$486.98', '$313.12', [
    '2034-03-01 · Generated bill before the anchor · -$25.01',
    '2034-03-16 · Generated bill after the horizon · -$43.21'
  ])
  assert.deepEqual(await table(), [
    ['2', '2034-03-01', 'Demo Checking', 'Late synthetic debit', '-3'],
    ['3', '2034-02-28', 'Demo Checking', 'Earlier synthetic credit', '10']
  ])
  assert.equal(await forecastRows(), rowsBefore)
  console.log('PER-56 alternate plan', JSON.stringify({ ...alternatePlan, projection: alternateProjection }))

  await select(single + '\n2034-03-02,Demo Checking,Outside period,50.00')
  await checkpoints('1.00', '1.07')
  const statementEvidence = page.locator('#statement-evidence')
  assert.equal(await statementEvidence.innerText(),
    'Demo Checking · 2034-02-28 through 2034-03-01 (inclusive) · 2 included, 1 excluded (outside account or period).')
  const boundaries = await statementEvidence.innerText()
  assert.equal(await page.locator('#calculated').innerText(), '107')
  assert.equal((await table()).length, 3)

  await select(single)
  await checkpoints('1.00', '1.07', '2034-02-28', '2034-03-03')
  await chooseOriginal()
  await run.click()
  await isolated.waitFor()
  const afterPosting = await page.locator('#csv-forecast-window').innerText()
  assert.match(afterPosting, /Includes 2034-03-04 through 2034-03-17/)
  await end.fill('2034-03-04')
  await noForecast()
  assert.equal(await report.isVisible(), false)
  assert.equal(await opening.inputValue(), '')
  assert.equal(await expected.inputValue(), '')
  const refusals = []
  for (const [first, last, message] of [
    ['', '2034-03-01', 'Enter both statement dates.'],
    ['10000-02-28', '10000-03-01', 'Enter valid statement dates in years 0001 through 9999.'],
    ['2034-03-02', '2034-03-01', 'Statement start must be on or before statement end.'],
    ['2034-03-04', '2034-03-05', 'No rows for this account in the statement period.']
  ]) {
    await period(first, last)
    await opening.fill('1.00')
    await expected.fill('1.07')
    await expectStatus(message)
    assert.equal(await report.isVisible(), false)
    assert.equal(await plan.isDisabled(), true)
    assert.equal(await run.isVisible(), false)
    await noForecast()
    refusals.push(message)
  }
  assert.match(await statementEvidence.innerText(), /0 included, 2 excluded/)
  console.log('PER-59 statement period', JSON.stringify({ boundaries, afterPosting, refusals }))

  const advisory = page.getByRole('region', { name: 'Possible duplicate rows' })
  const duplicateRecords = page.locator('#duplicate-records li')
  const repeated = [
    header,
    '2034-03-01,Demo Checking,Late synthetic debit,-0.03',
    '2034-02-28,Demo Checking,Earlier synthetic credit,+0.05',
    '2034-02-28,Demo Checking,Earlier synthetic credit,0.05'
  ].join('\n')

  await select(repeated)
  await expectStatus('3 valid, 0 invalid.')
  await advisory.waitFor()
  assert.deepEqual(await duplicateRecords.allTextContents(), ['Records 3, 4'])
  assert.deepEqual(await table(), [
    ['2', '2034-03-01', 'Demo Checking', 'Late synthetic debit', '-3'],
    ['3', '2034-02-28', 'Demo Checking', 'Earlier synthetic credit', '5'],
    ['4', '2034-02-28', 'Demo Checking', 'Earlier synthetic credit', '5']
  ])
  await noForecast()
  await checkpoints('1.00', '1.07')
  await expectStatus('Balances match.')
  const repeatedClose = await report.locator('dd').allTextContents()
  assert.deepEqual(repeatedClose, ['107', '0'])
  await chooseOriginal()
  await run.click()
  await isolated.waitFor()
  assert.deepEqual(await projected.evaluateAll(rows => rows.map(row =>
    [...row.cells].map(cell => cell.textContent))), projection)
  await expectStatus('Forecast low · -$1,573.93')
  console.log('PER-47 advisory preserves rows, matching close and isolated projection', JSON.stringify({
    records: await duplicateRecords.allTextContents(), reconciliation: repeatedClose, projection
  }))

  await select([
    header,
    '2034-02-28,Demo Checking,Generated credit,0.05',
    '2034-02-28,Demo Savings,Generated credit,0.05',
    '2034-02-28,Demo Checking,Other generated credit,0.05',
    '2034-03-01,Demo Checking,Generated credit,0.05',
    '2034-02-28,Demo Checking,Generated credit,-0.05'
  ].join('\n'))
  await expectStatus('5 valid, 0 invalid.')
  assert.equal(await advisory.isVisible(), false)
  assert.equal(await duplicateRecords.count(), 0)
  await noForecast()

  await select(repeated + '\n2034-02-30,Demo Checking,Invalid date,0.05'.repeat(2))
  await expectStatus('3 valid, 2 invalid.')
  assert.deepEqual(await duplicateRecords.allTextContents(), ['Records 3, 4'])
  await expectStatus('Reconciliation requires a CSV with no invalid rows.')
  assert.equal(await account.isDisabled(), true)
  assert.equal(await run.isVisible(), false)
  await sampleButton.click()
  await expectStatus('3 valid, 0 invalid.')
  assert.equal(await advisory.isVisible(), false)
  assert.equal(await duplicateRecords.count(), 0)
  console.log('PER-47 near matches excluded, invalid rows still refuse reconciliation and replacement clears advisory')

  await loadMatch()
  await clear.click()
  await noForecast()
  await expectStatus('Isolated forecast cleared.')
  await run.click()
  await isolated.waitFor()
  await expected.fill('1.08')
  await expectStatus('Balances differ.')
  await noForecast()
  assert.equal(await run.isVisible(), false)
  await expected.fill('1.07')
  await chooseOriginal()
  await noForecast()
  await run.click()
  await opening.fill('')
  await noForecast()
  assert.equal(await run.isVisible(), false)
  await opening.fill('90071992547409.92')
  await noForecast()
  assert.equal(await run.isVisible(), false)
  await opening.fill('1.00')
  await chooseOriginal()
  await run.click()
  await account.selectOption('')
  await noForecast()
  assert.equal(await plan.inputValue(), '')
  assert.equal(await plan.isDisabled(), true)
  assert.equal(await run.isVisible(), false)
  console.log('PER-45 clear and checkpoint or account changes discard the projection')

  for (const [contents, message] of [
    [generated, '3 valid, 0 invalid.'],
    [single + '\n2034-02-30,Demo Checking,Bad date,0.01', '2 valid, 1 invalid.'],
    [Buffer.alloc(65537, 97), 'File exceeds the 64 KiB limit.'],
    [Buffer.from([255]), 'Could not read this file as UTF-8 text.']
  ]) {
    await loadMatch()
    await select(contents)
    await expectStatus(message)
    await noForecast()
    assert.equal(await run.isVisible(), false)
    assert.equal(await plan.inputValue(), '')
    assert.equal(await plan.isDisabled(), true)
    console.log('PER-45 replacement cleared active projection', JSON.stringify(message))
  }
  await select(generated)
  await expectStatus('3 valid, 0 invalid.')
  await checkpoints('1.00', '1.07')
  await expectStatus('Balances match.')
  await expectStatus('Forecast requires a single-account CSV.')
  assert.equal(await run.isVisible(), false)

  await select(header + '\n2034-03-01,Demo Checking,Zero,0.00')
  await expectStatus('1 valid, 0 invalid.')
  await checkpoints('90071992547409.91', '90071992547409.91')
  await chooseOriginal()
  await run.click()
  await expectStatus('Projected balances exceed the exact cents range.')
  await noForecast()
  await select(header + '\n9999-12-17,Demo Checking,Zero,0.00')
  await expectStatus('1 valid, 0 invalid.')
  await checkpoints('1.07', '1.07', '9999-12-17', '9999-12-17')
  await plan.selectOption('alternate')
  await run.click()
  await isolated.waitFor()
  const cutoffRows = await projected.evaluateAll(rows => rows.map(row =>
    [...row.cells].map(cell => cell.textContent)))
  assert.deepEqual(cutoffRows.map(row => row[0]), [
    '9999-12-17', '9999-12-18', '9999-12-20', '9999-12-24', '9999-12-31'
  ])
  const cutoffWindow = 'Includes 9999-12-18 through 9999-12-31 (both dates included). Earlier and later plan dates are ignored.'
  await expectStatus(cutoffWindow)
  await expectStatus('Forecast low · -$486.98')
  await expectStatus('Forecast ending · $313.12')
  const cutoffIgnored = await page.locator('#csv-forecast-ignored-entries li').allTextContents()
  assert.deepEqual(cutoffIgnored, [
    '9999-12-17 · Generated bill before the anchor · -$25.01',
    '+010000-01-01 · Generated bill after the horizon · -$43.21'
  ])
  console.log('PER-56 calendar cutoff', JSON.stringify({ cutoffWindow, cutoffRows, cutoffIgnored }))

  await select(header + '\n9999-12-18,Demo Checking,Zero,0.00')
  await expectStatus('1 valid, 0 invalid.')
  await checkpoints('0.00', '0.00', '9999-12-18', '9999-12-18')
  await expectStatus('Forecast horizon exceeds the supported calendar range.')
  assert.equal(await run.isVisible(), false)
  await noForecast()
  assert.equal(await plan.isDisabled(), true)
  console.log('PER-56 calendar cutoff negative control', JSON.stringify({
    close: '9999-12-18', refusal: await page.locator('#csv-forecast-status').innerText()
  }))
  await loadMatch()
  assert.equal(await forecastLow.innerText(), forecastBefore)
  assert.equal(await forecastRows(), rowsBefore)
  console.log('PER-45 mixed account and unsafe paths refused, separate register unchanged')


  const walkthrough = page.getByRole('button', { name: 'Preview single-account walkthrough sample' })
  const sampleCheckpoint = page.locator('#walkthrough-checkpoint')
  await walkthrough.waitFor()
  await sampleCheckpoint.waitFor()
  const balances = await sampleCheckpoint.locator('strong').allTextContents()
  assert.deepEqual(balances, ['2375.00', '2550.00'])
  await walkthrough.click()
  await expectStatus('3 valid, 0 invalid.')
  const walkthroughRows = await table()
  assert.deepEqual(walkthroughRows, [
    ['2', '2034-02-27', 'Cedar Checking', 'Demo reimbursement', '32500'],
    ['3', '2034-02-28', 'Cedar Checking', 'Demo groceries', '-10550'],
    ['4', '2034-03-01', 'Cedar Checking', 'Demo transit pass', '-4450']
  ])
  assert.equal(await advisory.isVisible(), false)
  assert.equal(await account.inputValue(), '')
  assert.equal(await opening.inputValue(), '')
  assert.equal(await expected.inputValue(), '')
  assert.equal(await report.isVisible(), false)
  assert.equal(await run.isVisible(), false)
  await noForecast()

  await account.selectOption('Cedar Checking')
  await opening.fill(balances[0])
  assert.equal(await run.isVisible(), false)
  await expected.fill(balances[1])
  await expectStatus('Balances match.')
  const walkthroughClose = await report.locator('dd').allTextContents()
  assert.deepEqual(walkthroughClose, ['255000', '0'])
  await chooseOriginal()
  await noForecast()
  await run.click()
  await isolated.waitFor()
  const walkthroughProjection = await projected.evaluateAll(rows => rows.map(row =>
    [...row.cells].map(cell => cell.textContent)))
  assert.deepEqual(walkthroughProjection, [
    ['2034-03-01', 'Reconciled opening', '—', '$2,550.00'],
    ['2034-03-02', 'Generated rent', '-$1,450.00', '$1,100.00'],
    ['2034-03-05', 'Generated electricity', '-$125.00', '$975.00'],
    ['2034-03-07', 'Generated paycheck', '$2,250.00', '$3,225.00'],
    ['2034-03-13', 'Generated internet', '-$69.00', '$3,156.00']
  ])
  await expectStatus('Forecast low · $975.00')
  console.log('PER-48 visible sample and checkpoint, manual reconciliation and explicit forecast', JSON.stringify({
    checkpoint: await sampleCheckpoint.innerText(), rows: walkthroughRows, reconciliation: walkthroughClose,
    source: await page.locator('#csv-forecast-source').innerText(), projection: walkthroughProjection
  }))

  await sampleButton.click()
  assert.deepEqual(await table(), sampleRows)
  assert.equal(await opening.inputValue(), '')
  assert.equal(await expected.inputValue(), '')
  assert.equal(await report.isVisible(), false)
  await noForecast()
  await account.selectOption('Orchard Checking')
  await opening.fill('2000.00')
  await expected.fill('2112.66')
  await expectStatus('Balances match.')
  await expectStatus('Forecast requires a single-account CSV.')
  assert.equal(await run.isVisible(), false)
  await walkthrough.click()
  assert.deepEqual(await table(), walkthroughRows)
  assert.equal(await account.inputValue(), '')
  assert.equal(await opening.inputValue(), '')
  assert.equal(await expected.inputValue(), '')
  assert.equal(await report.isVisible(), false)
  await noForecast()
  await select(sampleFile)
  await page.getByRole('cell', { name: 'Orchard Savings', exact: true }).waitFor()
  assert.deepEqual(await table(), sampleRows)
  assert.equal(await file.inputValue(), '')
  assert.equal(await run.isVisible(), false)
  await noForecast()
  assert.equal(await forecastLow.innerText(), forecastBefore)
  assert.equal(await forecastRows(), rowsBefore)
  console.log('PER-48 switching samples and selecting the original download reset the checkpoint and projection', JSON.stringify({
    mixedRows: await table(), refusal: 'Forecast requires a single-account CSV.', defaultLow: await forecastLow.innerText()
  }))

  const cashbook = page.getByRole('button', { name: 'Preview cashbook walkthrough sample' })
  const layout = page.locator('#recognized-layout')
  const cashbookHeader = 'date,description,account,money out,money in'
  async function reconcileCedar(sample, label) {
    await sample.click()
    await expectStatus('3 valid, 0 invalid.')
    assert.equal(await layout.innerText(), label)
    assert.deepEqual(await table(), walkthroughRows)
    assert.equal(await account.inputValue(), '')
    assert.equal(await report.isVisible(), false)
    assert.equal(await run.isVisible(), false)
    await noForecast()
    await account.selectOption('Cedar Checking')
    await opening.fill('2375.00')
    await expected.fill('2550.00')
    await expectStatus('Balances match.')
    const close = await report.locator('dd').allTextContents()
    assert.deepEqual(close, ['255000', '0'])
    return close
  }
  const registerClose = await reconcileCedar(walkthrough, 'Register layout recognized.')
  const cashbookClose = await reconcileCedar(cashbook, 'Cashbook layout recognized.')
  await chooseOriginal()
  await run.click()
  await isolated.waitFor()
  const cashbookProjection = await projected.evaluateAll(rows => rows.map(row =>
    [...row.cells].map(cell => cell.textContent)))
  assert.deepEqual(cashbookProjection, walkthroughProjection)
  console.log('PER-49 equivalent Cedar layouts', JSON.stringify({
    rows: await table(), registerClose, cashbookClose, projection: cashbookProjection
  }))

  async function assertRefused() {
    assert.equal(await page.locator('#checkpoint').evaluate(fieldset => fieldset.disabled), true)
    assert.equal(await opening.inputValue(), '')
    assert.equal(await expected.inputValue(), '')
    assert.equal(await report.isVisible(), false)
    assert.equal(await run.isVisible(), false)
    await noForecast()
    assert.equal(await forecastLow.innerText(), forecastBefore)
    assert.equal(await forecastRows(), rowsBefore)
  }
  await select([
    cashbookHeader,
    '02/28/2034,Zero,Cedar Checking,0,',
    '02/28/2034,Zero,Cedar Checking,,0.00',
    '02/28/2034,Both,Cedar Checking,0,1',
    '02/28/2034,Neither,Cedar Checking,,',
    '02/28/2034,Overflow,Cedar Checking,,90071992547409.92',
    '02/30/2034,Bad date,Cedar Checking,1,'
  ].join('\n'))
  await expectStatus('2 valid, 4 invalid.')
  assert.equal(await layout.innerText(), 'Cashbook layout recognized.')
  assert.deepEqual(await table(), [2, 3].map(record =>
    [String(record), '2034-02-28', 'Cedar Checking', 'Zero', '0']))
  assert.deepEqual(await errors(), [
    'Record 4: Fill exactly one of money out or money in.',
    'Record 5: Fill exactly one of money out or money in.',
    'Record 6: Amount is outside the supported cents range.',
    'Record 7: Use a valid calendar date in MM/DD/YYYY format.'
  ])
  const duplicate = await page.locator('#duplicate-records li').allTextContents()
  assert.deepEqual(duplicate, ['Records 2, 3'])
  await assertRefused()
  console.log('PER-49 invalid cashbook and duplicate advisory', JSON.stringify({
    rows: await table(), errors: await errors(), duplicate,
    checkpointDisabled: await page.locator('#checkpoint').evaluate(fieldset => fieldset.disabled),
    isolatedVisible: await isolated.isVisible(), defaultLow: await forecastLow.innerText()
  }))

  await select(cashbookHeader.replace('money out,money in', 'money in,money out') +
    '\n02/28/2034,Unrecognized,Cedar Checking,1,')
  const headerError = 'Record 1: expected the exact register or cashbook header.'
  await expectStatus(headerError)
  assert.equal(await layout.isVisible(), false)
  assert.equal(await advisory.isVisible(), false)
  assert.deepEqual(await table(), [])
  await assertRefused()
  console.log('PER-49 unrecognized header', JSON.stringify({
    status: await status.innerText(), rows: await table(), defaultLow: await forecastLow.innerText()
  }))

  assert.equal(page.url(), url)
  assert.equal(context.pages().length, 2)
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
  console.log('PER-44 after-load effects', JSON.stringify({ requests, navigations, ...effects }))
  await page.reload()
  assert.equal(await plan.inputValue(), '')
  assert.equal(await plan.isDisabled(), true)
  await expectStatus('Choose a file or preview the sample.')
  assert.deepEqual(await table(), [])
  assert.equal(await report.isVisible(), false)
  assert.equal(await expected.inputValue(), '')
  await noForecast()
  await loadMatch()
  await page.getByRole('link', { name: 'Return to the bundled demo' }).click()
  await page.waitForURL(forecastUrl)
  assert.equal(await page.locator('section strong').first().innerText(), forecastBefore)
  assert.equal(await page.locator('#forecast').innerText(), rowsBefore)
  console.log('PER-45 reload clears the forecast and return opens the unchanged bundled demo')
} finally {
  await browser.close()
}
