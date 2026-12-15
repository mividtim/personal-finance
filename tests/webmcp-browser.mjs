import assert from 'node:assert/strict'
import {execFileSync, spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {chromium} from 'playwright'

// Playwright serves the real static page at a secure loopback origin in memory.
const origin = 'http://127.0.0.1'
const assets = new Set(['index.html', 'ledger.js', 'recurrence.js', 'app.js', 'history.js',
  'forecast-read.js', 'forecast-webmcp.js', 'exact-usd.js', 'lantern-forecast.js',
  'workbook-preview-snapshots.js', 'workbook-preview.js', 'workbook-forecast-opening.js',
  'restaurant-scenario.js', 'full-year-forecast.js'])

async function openPage(browser, requests = []) {
  const page = await browser.newPage()
  await page.route('**/*', async route => {
    const url = new URL(route.request().url())
    requests.push(url.href)
    const name = url.pathname.slice(1)
    if (url.origin !== origin || !assets.has(name)) return route.abort()
    await route.fulfill({path: fileURLToPath(new URL('../web/' + name, import.meta.url))})
  })
  await page.goto(origin + '/index.html')
  return page
}

const flags = ['--enable-blink-features=WebMCP,WebMCPTesting']
const browser = await chromium.launch({args: flags})
try {
  const requests = []
  const page = await openPage(browser, requests)
  const api = await page.evaluate(() => ({
    registration: typeof document.modelContext?.registerTool === 'function' ? 'document' :
      typeof navigator.modelContext?.registerTool === 'function' ? 'navigator' : null,
    discovery: typeof navigator.modelContextTesting?.listTools,
    invocation: typeof navigator.modelContextTesting?.executeTool
  }))
  console.log('Native WebMCP', browser.version(), flags, api)
  assert.ok(api.registration, 'Native WebMCP registerTool unavailable')
  assert.equal(api.discovery, 'function', 'Native modelContextTesting.listTools unavailable')
  assert.equal(api.invocation, 'function', 'Native modelContextTesting.executeTool unavailable')
  const names = await page.evaluate(() => navigator.modelContextTesting.listTools().map(tool => tool.name))
  assert.deepEqual(names.sort(), ['read_forecast', 'read_sample_scenario'])
  const snapshot = {opening: 15000, reserve: 10000, through: '2032-02-29', entries: [
    {date: '2032-03-01', amount: -90000}, {date: '2032-02-29', amount: -5001},
    {date: '2032-02-29', amount: 6000}
  ]}
  const state = () => page.evaluate(() => ({
    register: document.querySelector('#register').innerHTML,
    summary: document.querySelector('section').textContent,
    inputs: [...document.querySelectorAll('input,select')].map(el => [el.value, el.checked])
  }))
  const before = await state()
  const count = requests.length
  const expected = await page.evaluate(input => readForecast(input), snapshot)
  const invoke = (name, input) => page.evaluate(async ([name, input]) =>
    navigator.modelContextTesting.executeTool(name, JSON.stringify(input)), [name, input])
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.deepEqual(JSON.parse(await invoke('read_forecast', snapshot)), expected)
  }
  assert.deepEqual([expected.minimum, expected.margin, expected.status], [9999, -1, 'Below reserve'])
  await assert.rejects(invoke('read_forecast', {...snapshot, reserve: -1}))
  await assert.rejects(invoke('write_forecast', snapshot))
  assert.deepEqual(await state(), before)
  assert.equal(requests.length, count)
  const name = 'read_sample_scenario'
  const args = {scenario: 'lantern-restaurant', through: '2033-02-28'}
  const targets = [25000, 1000000]
  const maple = {scenario: 'maple-restaurant', through: '2033-12-31', targetCents: 300000}
  const samples = [...targets.map(targetCents => ({...args, targetCents})), maple]
  const packets = [
    {id: 1, method: 'initialize', params: {
      protocolVersion: '2025-06-18', capabilities: {}, clientInfo: {name: 'webmcp-parity', version: '1'}
    }},
    {method: 'notifications/initialized'},
    ...samples.map((input, index) => ({id: index + 2, method: 'tools/call',
      params: {name, arguments: input}}))
  ]
  const stdio = spawnSync(process.execPath, [fileURLToPath(new URL('../mcp/forecast-stdio.mjs', import.meta.url))], {
    input: packets.map(packet => JSON.stringify({jsonrpc: '2.0', ...packet})).join('\n') + '\n',
    encoding: 'utf8', timeout: 10000
  })
  assert.ifError(stdio.error)
  assert.equal(stdio.status, 0, stdio.stderr)
  const responses = stdio.stdout.trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(responses.map(response => response.id), [1, 2, 3, 4])

  const stdioResult = index => {
    const {result} = responses[index + 1]
    assert.equal(result.isError, undefined)
    return JSON.parse(result.content[0].text)
  }

  for (const [index, targetCents] of targets.entries()) {
    const input = {...args, targetCents}
    const result = JSON.parse(await invoke(name, input))
    assert.deepEqual(result, stdioResult(index))
    assert.deepEqual(result, {
      ...input, openingDay: '2033-01-01', baselineEndCents: 335606, scenarioEndCents: 360606,
      cumulativeSavingsCents: 25000,
      monthlySavings: [{month: '2033-01', cents: 10000}, {month: '2033-02', cents: 15000}],
      firstTargetDate: index === 0 ? '2033-02-08' : null
    })
    console.log('Native Lantern result matched stdio', JSON.stringify(result))
  }
  for (const invalid of [
    {scenario: 'unsupported'}, {through: '2033-02-27'}, {targetCents: 0},
    {targetCents: 1.5}, {targetCents: Number.MAX_SAFE_INTEGER + 1}, {file: 'other'}
  ]) {
    await assert.rejects(invoke(name, {...args, targetCents: 25000, ...invalid}))
  }
  assert.deepEqual(await state(), before)
  assert.equal(requests.length, count)
  console.log('Native Lantern refused six invalid inputs, baseline unchanged, zero invocation requests',
    execFileSync('git', ['rev-parse', 'HEAD'], {encoding: 'utf8'}).trim())
  const mapleResult = JSON.parse(await invoke(name, maple))
  assert.deepEqual(mapleResult, stdioResult(2))
  assert.deepEqual(mapleResult, {
    ...maple, openingDay: '2033-01-01',
    baselineEndCents: 768996, scenarioEndCents: 1107997, cumulativeSavingsCents: 339001,
    firstTargetDate: '2033-11-18',
    baselineLow: {cents: 175500, date: '2033-01-03'},
    scenarioLow: {cents: 175500, date: '2033-01-03'},
    monthlySavings: [28000, 28000, 28000, 28000, 28000, 28000, 35000, 28000, 28000, 28000, 24001, 28000]
      .map((cents, index) => ({month: '2033-' + String(index + 1).padStart(2, '0'), cents}))
  })
  for (const invalid of [
    {...maple, through: args.through},
    {...maple, scenario: args.scenario},
    {...maple, through: '2033-12-30'},
    {...maple, scenario: 'full-year'},
    {...maple, file: 'other'}
  ]) {
    await assert.rejects(invoke(name, invalid))
  }
  assert.deepEqual(await state(), before)
  assert.equal(requests.length, count)

  await page.getByLabel('Synthetic fixture').selectOption('full-year')
  await page.getByRole('button', {name: 'Load workbook opening'}).click()
  assert.match(await page.locator('#opening-source').innerText(), /Maple workbook/)
  await page.locator('#restaurant-target').fill('3000')
  const usd = new Intl.NumberFormat('en-US', {style: 'currency', currency: 'USD'})
  const money = cents => usd.format(cents / 100)
  const monthly = mapleResult.monthlySavings.map(({month, cents}) => `${month} ${money(cents)}`).join(', ')
  assert.equal(await page.locator('#restaurant-result').innerText(),
    `Baseline end balance ${money(mapleResult.baselineEndCents)}. Scenario end balance ${money(mapleResult.scenarioEndCents)}. ` +
    `Cumulative savings ${money(mapleResult.cumulativeSavingsCents)}. Monthly improvement (other months $0.00) · ${monthly}. ` +
    `First reaches ${money(maple.targetCents)} on ${mapleResult.firstTargetDate}.`)
  const risk = await page.locator('#restaurant-cash-risk').innerText()
  assert.ok(risk.startsWith(`Baseline lowest cash ${money(mapleResult.baselineLow.cents)} on ${mapleResult.baselineLow.date},`))
  assert.ok(risk.includes(`Scenario lowest cash ${money(mapleResult.scenarioLow.cents)} on ${mapleResult.scenarioLow.date},`))
  assert.equal(await page.locator('#full-year-cash-path tbody tr').count(), 12)

  const mapleState = await state()
  const mapleRequests = requests.length
  const lanternResult = JSON.parse(await invoke(name, {...args, targetCents: 25000}))
  assert.deepEqual(lanternResult, stdioResult(0))
  assert.deepEqual(JSON.parse(await invoke(name, maple)), mapleResult)
  assert.deepEqual(await state(), mapleState)
  assert.equal(requests.length, mapleRequests)
  console.log('Native Maple result matched stdio and browser display', JSON.stringify(mapleResult))
  console.log('Native Maple refused invalid inputs, both fixtures kept parity with Maple loaded, baseline unchanged, zero invocation requests')
  console.log('Native discovery', names, 'two results matched PER-25', expected,
    'invalid input and unknown write rejected, register unchanged, zero invocation requests')
} finally {
  await browser.close()
}

const fallback = await chromium.launch({args: ['--disable-blink-features=WebMCP,WebMCPTesting']})
try {
  const page = await openPage(fallback)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.reload()
  assert.equal(await page.evaluate(() =>
    [document.modelContext, navigator.modelContext].some(context => typeof context?.registerTool === 'function')
  ), false)
  await page.locator('#fixture').selectOption('forecast')
  await page.locator('#load-workbook').click()
  assert.equal(await page.locator('#workbook-load-status').innerText(), 'Workbook opening loaded for 2033-01-01.')
  assert.deepEqual(errors, [])
  await page.locator('#fixture').selectOption('full-year')
  await page.locator('#load-workbook').click()
  assert.match(await page.locator('#opening-source').innerText(), /Maple workbook/)
  await page.locator('#restaurant-target').fill('3000')
  assert.match(await page.locator('#restaurant-result').innerText(), /First reaches \$3,000\.00 on 2033-11-18\./)
  assert.deepEqual(errors, [])
  console.log('Browser fallback loaded Lantern and Maple with native registration unavailable')
} finally {
  await fallback.close()
}
