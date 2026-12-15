import assert from 'node:assert/strict'
import {fileURLToPath} from 'node:url'
import {chromium} from 'playwright'

const browser = await chromium.launch({args: ['--enable-blink-features=WebMCP,WebMCPTesting']})
try {
  const page = await browser.newPage()
  // Playwright serves the real static page at a secure loopback origin in memory.
  const origin = 'http://127.0.0.1'
  const assets = new Set(['index.html', 'ledger.js', 'recurrence.js', 'app.js', 'history.js',
    'forecast-read.js', 'forecast-webmcp.js'])
  const requests = []
  await page.route('**/*', async route => {
    const url = new URL(route.request().url())
    requests.push(url.href)
    const name = url.pathname.slice(1)
    if (url.origin !== origin || !assets.has(name)) return route.abort()
    await route.fulfill({path: fileURLToPath(new URL('../web/' + name, import.meta.url))})
  })
  await page.goto(origin + '/index.html')
  const api = await page.evaluate(() => ({
    registration: typeof document.modelContext?.registerTool === 'function' ? 'document' :
      typeof navigator.modelContext?.registerTool === 'function' ? 'navigator' : null,
    discovery: typeof navigator.modelContextTesting?.listTools,
    invocation: typeof navigator.modelContextTesting?.executeTool
  }))
  console.log('Native WebMCP', browser.version(), api)
  assert.ok(api.registration, 'Native WebMCP registerTool unavailable')
  assert.equal(api.discovery, 'function', 'Native modelContextTesting.listTools unavailable')
  assert.equal(api.invocation, 'function', 'Native modelContextTesting.executeTool unavailable')
  const names = await page.evaluate(() => navigator.modelContextTesting.listTools().map(tool => tool.name))
  assert.deepEqual(names, ['read_forecast'])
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
  console.log('Native discovery', names, 'two results matched PER-25', expected,
    'invalid input and unknown write rejected, register unchanged, zero invocation requests')
} finally {
  await browser.close()
}
