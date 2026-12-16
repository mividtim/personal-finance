import {chromium} from 'playwright'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {release} from 'node:os'
import {checkForecastSnapshots} from './forecast-snapshot-browser.mjs'
import {checkSyncReplay} from './sync-replay-browser.mjs'
import {checkPayrollSample} from './payroll-sample-browser.mjs'
import {checkCardUtilizationSample} from './card-utilization-sample-browser.mjs'
const browser = await chromium.launch()
try {
  const context = await browser.newContext({offline: true, serviceWorkers: 'block'})
  const externalRequests = []
  await context.route(/^(?!file:)/, async route => {
    externalRequests.push(route.request().url())
    await route.abort()
  })
  const page = await context.newPage()
  await page.goto(new URL('../web/index.html',import.meta.url).href)
  console.log('Environment', process.env.GITHUB_SHA, process.platform, process.version, 'Chromium', browser.version())
  const home = page.url()
  const startingPaths = page.getByRole('navigation', {name: 'Start with sample data'})
  const guidance = await startingPaths.innerText()
  assert.match(guidance, /fictional data only/i)
  assert.match(guidance, /browser memory without uploading files/i)
  assert.match(guidance, /reload to restore the default checking demo/i)
  assert.match(guidance, /clear isolated forecast.*reload the preview to clear the CSV/is)

  await startingPaths.getByRole('link', {name: 'Preview a synthetic workbook'}).click()
  assert.equal(page.url(), home + '#workbook-preview')
  await page.getByRole('heading', {name: 'Workbook preview'}).waitFor()
  await page.getByRole('button', {name: 'Load workbook opening'}).waitFor()
  const workbook = page.url()
  await page.goBack()
  assert.equal(page.url(), home)

  await startingPaths.getByRole('link', {name: 'Open the offline CSV preview'}).click()
  await page.getByRole('heading', {name: 'Fictional CSV preview'}).waitFor()
  await page.getByRole('button', {name: 'Preview fictional sample'}).click()
  assert.match(await page.getByRole('status', {name: 'Preview status'}).innerText(), /valid, 0 invalid/)
  const csv = page.url()
  assert.equal(csv, new URL('csv-preview.html', home).href)
  await page.getByRole('link', {name: 'Return to the bundled demo'}).click()
  await startingPaths.waitFor()
  assert.equal(page.url(), home)
  console.log('PER-46 demo navigation', JSON.stringify({
    sha: execFileSync('git', ['rev-parse', 'HEAD'], {encoding:'utf8'}).trim(),
    os: process.platform, release: release(), node: process.version, chromium: browser.version(),
    command: 'npm run verify', home, workbook, csv, returnedHome: page.url(),
    syntheticSamplePreviewed: true, guidance: guidance.replace(/\s+/g, ' ')
  }))

  const examples = page.getByRole('navigation', {name: 'Examples', exact: true})
  assert.match(await examples.innerText(), /optional offline demos with fictional data/i)
  assert.match(await examples.innerText(), /no accounts or services are connected/i)
  assert.equal(await startingPaths.getByRole('link').count(), 2)
  assert.equal(await examples.getByRole('link').count(), 3)
  const visited = []
  for (const [name, href] of [
    ['Fictional payroll split', 'payroll-sample.html'],
    ['Fictional card utilization', 'card-utilization-sample.html'],
    ['Synthetic bank replay', 'sync-replay.html']
  ]) {
    const link = examples.getByRole('link', {name, exact: true})
    assert.equal(await link.getAttribute('href'), href)
    const destination = new URL(href, home).href
    await link.click()
    await page.waitForURL(destination, {waitUntil: 'load'})
    const heading = page.getByRole('heading', {level: 1, name, exact: true})
    await heading.waitFor()
    assert.equal(context.pages().length, 1)
    visited.push({href, url: page.url(), heading: await heading.innerText()})
    await page.goBack()
    await examples.waitFor()
    assert.equal(page.url(), home)
  }
  assert.deepEqual(externalRequests, [])
  console.log('PER-55 offline example navigation', JSON.stringify({
    sha: execFileSync('git', ['rev-parse', 'HEAD'], {encoding: 'utf8'}).trim(),
    os: process.platform, release: release(), node: process.version, chromium: browser.version(),
    command: 'npm run verify', offline: true, home, workbook, csv, returnedHome: page.url(),
    sameTab: true, visited, externalRequests
  }))

  const low = () => page.locator('section strong').first().innerText()
  assert.equal(await low(),'$1,325.00')
  console.log('Initial forecast low', await low())
  await page.fill('#memo','Sample repair')
  await page.fill('#amount','-500')
  await page.getByRole('button', {name:'Add entry'}).click()
  assert.equal(await low(),'$825.00')
  console.log('After -500 repair', await low())
  await page.getByLabel('Sample repair status').selectOption('Scheduled')
  await page.fill('#end',await page.inputValue('#day'))
  await page.locator('#end').dispatchEvent('change')
  assert.equal(await low(),'$2,400.00')
  assert.equal(await page.getByLabel('Sample repair status').inputValue(),'Scheduled')
  console.log('Through today', await low(), await page.getByLabel('Sample repair status').inputValue())
  async function add(memo, amount) {
    await page.fill('#memo', memo)
    await page.fill('#amount', amount)
    await page.getByRole('button', {name:'Add entry'}).click()
  }
  await add('Refund', '500')
  await add('Another repair', '-500')
  assert.deepEqual(await page.locator('tbody mark').allTextContents(), ['$2,400.00','$2,400.00'])
  console.log('Tied lows', await page.locator('tbody mark').allTextContents())
  await add('Large expense', '-2400.01')
  assert.equal(await low(), '-$0.01')
  assert.equal(await page.locator('section mark').innerText(), 'Overdraft')
  const shortfall = page.locator('section > div:visible').filter({hasText: 'Reserve shortfall'})
  assert.deepEqual((await shortfall.innerText()).trim().split(/\s*\n\s*/), ['Reserve shortfall', '$1,000.01'])
  assert.deepEqual(await page.locator('tbody mark').allTextContents(), ['-$0.01'])
  console.log('Overdraft', await low(), await shortfall.innerText())

  // Freeze only the calendar date. Scrolling and animation frames use real time.
  const counts = []
  for (const year of [2016, 2040]) {
    await page.clock.setFixedTime(new Date(Date.UTC(year, 5, 1, 12)))
    await page.reload()
    const register = page.locator('#register')
    const rows = page.locator('#history tr[data-id]')
    const firstVisible = () => register.evaluate(el => {
      const top = el.getBoundingClientRect().top + el.clientTop
      const row = [...el.querySelectorAll('tr[data-id]')].find(row =>
        row.getBoundingClientRect().bottom > top + 1)
      return row?.dataset.id
    })
    async function jumpTo(iso) {
      await page.getByLabel('Jump to date').fill(iso)
      assert.equal(await firstVisible(), 'history-' + iso)
    }
    async function checkOpening() {
      const visible = await page.locator('#forecast tr').first().evaluate(row => {
        const viewport = row.closest('article').getBoundingClientRect()
        const rect = row.getBoundingClientRect()
        return rect.top >= viewport.top - 1 && rect.bottom <= viewport.bottom + 1
      })
      assert.equal(visible, true)
    }
    await checkOpening()
    await jumpTo('2014-12-30')
    const anchor = await rows.filter({hasText:'2015-01-03'}).elementHandle()
    const position = () => anchor.evaluate(row => {
      if (!row.isConnected) throw Error('Visible anchor was replaced')
      return row.getBoundingClientRect().top - row.closest('article').getBoundingClientRect().top
    })
    await register.hover()
    const initial = await position()
    const initialWindow = await rows.first().getAttribute('data-id')
    for (const [delta, expected] of [[120, '2015-01-02'], [-120, '2014-12-30']]) {
      const oldWindow = await rows.first().getAttribute('data-id')
      await page.mouse.wheel(0, delta)
      await page.waitForFunction(id => document.querySelector('#history tr[data-id]').dataset.id !== id, oldWindow)
      assert.equal(await firstVisible(), 'history-' + expected)
      const offset = await position()
      assert.ok(Math.abs(offset - (delta > 0 ? initial - delta : initial)) <= 1)
      console.log('Wheel', delta, 'first visible', expected, 'anchor 2015-01-03 offset', offset)
    }
    assert.equal(await rows.first().getAttribute('data-id'), initialWindow)
    const rendered = await register.locator('tr').count()
    assert.ok(rendered <= 27, 'All register rows including header, spacers and forecast: ' + rendered)
    counts.push(rendered)
    const fixtureDays = (Date.UTC(year, 5, 1) - Date.UTC(2010, 0, 1)) / 86400000
    console.log('Synthetic daily rows', fixtureDays, 'mounted table rows', rendered)
    await jumpTo('2010-01-01')
    assert.equal(await anchor.evaluate(row => row.isConnected), false)
    await jumpTo('2015-01-03')
    assert.equal(await rows.filter({hasText:'2015-01-03'}).getAttribute('data-id'), 'history-2015-01-03')
    const target = rows.filter({has: page.getByRole('cell', {name:'2015-01-03', exact:true})})
    const select = target.getByRole('button')
    await select.click()
    const selectedNode = await target.elementHandle()
    const order = () => rows.evaluateAll(items => items.map(item => item.dataset.id))
    const snapshot = await order()
    const original = await target.allTextContents()
    const offsetOf = handle => handle.evaluate(row => {
      if (!row.isConnected) throw Error('Anchor was replaced')
      return row.getBoundingClientRect().top - row.closest('article').getBoundingClientRect().top
    })
    const selectedOffset = await offsetOf(selectedNode)
    const undoButton = page.getByRole('button', {name:'Undo', exact:true})
    await page.locator('#history-memo').fill('Edited synthetic memo')
    await page.getByRole('button', {name:'Save description'}).click()
    assert.equal(await select.textContent(), 'Edited synthetic memo')
    assert.equal(await firstVisible(), 'history-2015-01-03')
    assert.equal(await offsetOf(selectedNode), selectedOffset)
    assert.equal(await select.getAttribute('aria-pressed'), 'true')
    await jumpTo('2015-01-05')
    const neighbor = await rows.filter({hasText:'2015-01-05'}).elementHandle()
    const neighborOffset = await offsetOf(neighbor)
    await undoButton.click()
    assert.equal(await offsetOf(neighbor), neighborOffset)
    assert.deepEqual(await target.allTextContents(), original)
    assert.equal(await undoButton.isDisabled(), true)
    await jumpTo('2015-01-03')
    assert.deepEqual(await order(), snapshot)
    console.log('Edit undo restored', original, 'adjacent anchor 2015-01-05 offset', neighborOffset)

    await page.getByRole('button', {name:'Move down'}).click()
    assert.equal(await firstVisible(), 'history-2015-01-03')
    assert.equal(await offsetOf(selectedNode), selectedOffset)
    assert.equal(await target.evaluate(row => row.previousElementSibling.dataset.id), 'history-2015-01-04')
    assert.equal(await select.getAttribute('aria-pressed'), 'true')
    await jumpTo('2015-01-05')
    await undoButton.click()
    assert.equal(await offsetOf(neighbor), neighborOffset)
    assert.equal(await firstVisible(), 'history-2015-01-05')
    await jumpTo('2015-01-03')
    assert.deepEqual(await order(), snapshot)
    assert.deepEqual(await target.allTextContents(), original)
    assert.equal(await select.getAttribute('aria-pressed'), 'true')
    assert.equal(await undoButton.isDisabled(), true)
    console.log('Move down and undo restored order', snapshot.join(','), 'selected 2015-01-03 offset', selectedOffset)
    await page.getByRole('link', {name:'Today'}).click()
    await checkOpening()
    console.log('Jumped to earliest date, returned to 2015-01-03 by stable ID, then to opening', await page.inputValue('#jump'))
  }
  assert.equal(counts[0], counts[1])

  // Fixed June 1, 2040. The four one-off fixtures finish at $3,506.
  await page.getByLabel('Date', {exact:true}).fill('2040-07-01')
  await page.getByLabel('Repeat monthly').check()
  await add('Sample dues', '-1500')
  async function change(selector, value) {
    const input = page.locator(selector)
    await input.fill(value)
    await input.press('Tab')
  }
  await change('#end', '2040-08-01')
  const dues = page.locator('#forecast tr[data-occurrence]')
  const balances = () => dues.locator('td:last-child').allTextContents()
  assert.equal(await dues.count(), 2)
  assert.deepEqual(await balances(), ['$2,006.00', '$506.00'])
  assert.equal(await low(), '$506.00')
  await dues.first().getByRole('combobox').selectOption('Scheduled')
  await change('#end', '2040-07-31')
  assert.equal(await dues.count(), 1)
  await change('#end', '2040-08-01')
  assert.equal(await dues.first().getByRole('combobox').inputValue(), 'Scheduled')
  assert.equal(await dues.last().getByRole('combobox').inputValue(), 'Expected')
  assert.deepEqual(await balances(), ['$2,006.00', '$506.00'])
  console.log('July scheduled and August expected, rows', await dues.count(), 'balances', await balances())

  await change('[aria-label="Sample dues amount for 2040-08-01"]', '-1650')
  assert.equal(await dues.count(), 2)
  assert.deepEqual(await balances(), ['$2,006.00', '$356.00'])
  const summary = () => page.locator('section').innerText()
  assert.equal(await low(), '$356.00')
  assert.match(await summary(), /Reserve shortfall\s*\$644\.00/)
  assert.equal(await page.locator('section mark').innerText(), 'Below reserve')
  console.log('August override, rows', await dues.count(), 'balances', await balances(), await summary())
  await change('#reserve', '300')
  assert.equal(await low(), '$356.00')
  assert.match(await summary(), /Safe to spend\s*\$56\.00/)
  assert.equal(await page.locator('section mark').innerText(), 'On target')
  console.log('Reserve $300', await summary())
  const previousSummary = await summary()
  const previousBalances = await balances()
  for (const selector of ['#day', '#end']) {
    const input = page.locator(selector)
    assert.equal(await input.getAttribute('min'), '2040-06-01')
    assert.equal(await input.getAttribute('max'), '9999-12-31')
    await input.evaluate(control => { control.value = '9999-12-31' })
    assert.equal(await input.evaluate(control => control.validity.valid), true)
    await input.evaluate(control => { control.value = '10000-01-01' })
    assert.equal(await input.evaluate(control => control.validity.rangeOverflow), true)
    await input.dispatchEvent('change')
    await page.getByLabel('Repeat monthly').check()
    await add('Rejected dues', '-10')
    assert.equal(await page.inputValue('#memo'), 'Rejected dues')
    assert.equal(await page.getByLabel('Repeat monthly').isChecked(), true)
    assert.equal(await summary(), previousSummary)
    assert.deepEqual(await balances(), previousBalances)
    await change(selector, selector === '#day' ? '2040-07-01' : '2040-08-01')
  }
  await change('#reserve', '301')
  assert.match(await summary(), /Safe to spend\s*\$55\.00/)
  assert.deepEqual(await balances(), previousBalances)
  console.log('Date and horizon accept 9999-12-31 and reject year 10000 while preserving the forecast')
  await checkForecastSnapshots(page)

  const baseline = () => page.evaluate(() => ({
    summary: document.querySelector('section').innerText,
    register: document.querySelector('#register').innerHTML,
    controls: [...document.querySelectorAll('#end, #reserve, #register input, #register select')]
      .map(control => control.value)
  }))
  const beforeScenario = await baseline()
  const result = page.locator('#restaurant-result')
  const horizon = page.getByLabel('Scenario through')
  const scenarioTarget = page.getByLabel('Cumulative improvement target ($)')
  assert.equal(await scenarioTarget.inputValue(), '10000')
  assert.equal(await horizon.inputValue(), '2033-08-02')
  assert.equal(await result.isVisible(), true)
  assert.equal(await result.innerText(), '$500.00 less per month. First reaches $10,000.00 on 2033-08-02.')
  console.log('Restaurant scenario through', await horizon.inputValue(), await result.innerText())
  await horizon.fill('2033-08-01')
  assert.equal(await result.innerText(), '$500.00 less per month. Target not reached through 2033-08-01 ($9,500.00 cumulative improvement).')
  console.log('Restaurant scenario through', await horizon.inputValue(), await result.innerText())
  await horizon.fill('2033-08-02')
  assert.equal(await result.innerText(), '$500.00 less per month. First reaches $10,000.00 on 2033-08-02.')
  const editedResult = '$500.00 less per month. First reaches $9,500.00 on 2033-07-02.'
  await scenarioTarget.fill('9500')
  assert.equal(await result.innerText(), editedResult)
  console.log('Restaurant edited target', await scenarioTarget.inputValue(), await result.innerText())

  for (const value of ['', '0', '-1', 'abc', '9500.001', '90071992547409.92']) {
    await scenarioTarget.fill(value)
    assert.match(await result.innerText(), /^Enter a target .* up to two decimal places\.$/)
    assert.deepEqual(await baseline(), beforeScenario)
    console.log('Restaurant invalid target', JSON.stringify(value), await result.innerText())
  }
  await scenarioTarget.fill('9500')
  assert.equal(await result.innerText(), editedResult)
  console.log('Restaurant target recovery', await result.innerText())

  await horizon.fill('')
  assert.equal(await result.innerText(), 'Enter a scenario date through 9999-12-31.')
  console.log('Restaurant blank horizon', await result.innerText())
  await horizon.evaluate(control => { control.value = '10000-01-01' })
  await horizon.dispatchEvent('input')
  assert.equal(await result.innerText(), 'Enter a scenario date through 9999-12-31.')
  assert.deepEqual(await baseline(), beforeScenario)
  console.log('Restaurant out-of-range horizon', await horizon.inputValue(), await result.innerText())
  await horizon.fill('2033-08-02')
  assert.equal(await result.innerText(), editedResult)
  console.log('Restaurant horizon recovery', await result.innerText())

  await scenarioTarget.fill('10000')
  assert.equal(await result.innerText(), '$500.00 less per month. First reaches $10,000.00 on 2033-08-02.')
  assert.deepEqual(await baseline(), beforeScenario)
  console.log('Restaurant default restored. Register, forecast summary and baseline controls unchanged.', await result.innerText())
  if (process.env.GITHUB_ACTIONS === 'true') {
    console.log('Restaurant browser evidence', execFileSync('git', ['rev-parse', 'HEAD'], {encoding:'utf8'}).trim(),
      process.platform, release(), process.version, 'Chromium', browser.version(), 'npm run verify', page.url())
  }
  await checkSyncReplay(browser)
  await checkPayrollSample(browser)
  await checkCardUtilizationSample(browser)
} finally { await browser.close() }

if (process.env.GITHUB_ACTIONS === 'true') await import('./webmcp-browser.mjs')
