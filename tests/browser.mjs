import {chromium} from 'playwright'
import assert from 'node:assert/strict'
import {execFileSync, spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {release} from 'node:os'
import {checkForecastSnapshots} from './forecast-snapshot-browser.mjs'
const browser = await chromium.launch()
try {
  const page = await browser.newPage()
  await page.goto(new URL('../web/index.html',import.meta.url).href)
  console.log('Environment', process.env.GITHUB_SHA, process.platform, process.version, 'Chromium', browser.version())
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
  await page.selectOption('#fixture', 'forecast')
  await page.getByRole('button', {name: 'Load workbook opening'}).click()
  assert.equal(await page.inputValue('#end'), '2033-02-28')
  const lanternBaseline = await baseline()
  assert.equal(await page.locator('#forecast tr').last().locator('td').last().innerText(), '$3,356.06')

  const args = {scenario: 'lantern-restaurant', through: '2033-02-28'}
  const call = (id, args) => ({id, method: 'tools/call', params: {
    name: 'read_sample_scenario', arguments: args
  }})
  const requests = [
    {id: 1, method: 'initialize', params: {
      protocolVersion: '2025-06-18', capabilities: {}, clientInfo: {name: 'lantern-parity-check', version: '1'}
    }},
    {method: 'notifications/initialized'},
    call(2, {...args, targetCents: 25000}),
    call(3, {...args, targetCents: 1000000}),
    call(4, {...args, scenario: 'unsupported', targetCents: 25000})
  ].map(request => JSON.stringify({jsonrpc: '2.0', ...request}))
  const stdio = spawnSync(process.execPath, [fileURLToPath(new URL('../mcp/forecast-stdio.mjs', import.meta.url))], {
    input: requests.join('\n') + '\n', encoding: 'utf8', timeout: 10000
  })
  assert.ifError(stdio.error)
  assert.equal(stdio.status, 0, stdio.stderr)
  assert.equal(stdio.stderr, '')
  const responses = stdio.stdout.trim().split('\n').map(line => JSON.parse(line))
  console.log('Lantern MCP requests', requests.join('\n'))
  console.log('Lantern MCP responses', stdio.stdout.trim())
  assert.deepEqual(responses.map(response => response.id), [1, 2, 3, 4])
  assert.equal(responses[0].result.protocolVersion, '2025-06-18')
  assert.deepEqual(responses[3].result, {isError: true, content: [
    {type: 'text', text: 'Unsupported sample scenario'}
  ]})

  const usd = new Intl.NumberFormat('en-US', {style: 'currency', currency: 'USD'})
  const money = cents => usd.format(cents / 100)
  for (const [index, targetCents, firstTargetDate] of [[1, 25000, '2033-02-08'], [2, 1000000, null]]) {
    const comparison = JSON.parse(responses[index].result.content[0].text)
    assert.deepEqual(comparison, {
      ...args, openingDay: '2033-01-01', targetCents,
      baselineEndCents: 335606, scenarioEndCents: 360606, cumulativeSavingsCents: 25000,
      monthlySavings: [{month: '2033-01', cents: 10000}, {month: '2033-02', cents: 15000}],
      firstTargetDate
    })
    await scenarioTarget.fill(String(targetCents / 100))
    const displayed = await result.innerText()
    const monthly = comparison.monthlySavings.map(({month, cents}) => month + ' ' + money(cents))
    const targetStatus = firstTargetDate
      ? `First reaches ${money(targetCents)} on ${firstTargetDate}.`
      : `Target not reached through ${comparison.through}.`
    assert.equal(displayed, `Baseline end balance ${money(comparison.baselineEndCents)}. Scenario end balance ${money(comparison.scenarioEndCents)}. Cumulative savings ${money(comparison.cumulativeSavingsCents)}. Monthly improvement (other months $0.00) · ${monthly.join(', ')}. ${targetStatus}`)
    assert.deepEqual(await baseline(), lanternBaseline)
    console.log('Lantern Chromium parity', displayed, 'Register, forecast summary and baseline controls unchanged.')
  }

  if (process.env.GITHUB_ACTIONS === 'true') {
    console.log('Restaurant browser evidence', execFileSync('git', ['rev-parse', 'HEAD'], {encoding:'utf8'}).trim(),
      process.platform, release(), process.version, 'Chromium', browser.version(), 'npm run verify', page.url())
  }
} finally { await browser.close() }

if (process.env.GITHUB_ACTIONS === 'true') await import('./webmcp-browser.mjs')
