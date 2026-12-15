import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { release } from 'node:os'
import { chromium } from 'playwright'

const browser = await chromium.launch()
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } })
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.goto(new URL('../web/workbook-preview.html', import.meta.url).href)
  console.log('Workbook preview environment', JSON.stringify({
    sha: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    os: process.platform, release: release(), node: process.version, chromium: browser.version(),
    command: 'npm run verify', url: page.url()
  }))
  await page.getByRole('heading', { name: 'Workbook preview' }).waitFor()
  const fixture = page.getByLabel('Synthetic fixture')
  const status = page.getByRole('status')
  const balanced = {
    fixture: 'balanced',
    status: 'Reconciled. The closing balance matches the expected next opening.',
    period: '2032',
    opening: '$90,071,992,547,409.93',
    closing: '$90,071,992,547,417.43',
    expected: '$90,071,992,547,417.43',
    discrepancy: '$0.00'
  }

  async function checkReport(expected) {
    const observed = { fixture: await fixture.inputValue(), status: await status.innerText() }
    assert.equal(await status.isVisible(), true)
    for (const field of ['period', 'opening', 'closing', 'expected', 'discrepancy']) {
      const value = page.locator(`#${field}`)
      assert.equal(await value.isVisible(), true)
      observed[field] = await value.innerText()
    }
    assert.deepEqual(observed, expected)
    console.log('Workbook preview observed', JSON.stringify(observed))
  }

  await checkReport(balanced)
  await fixture.selectOption('discrepant')
  await checkReport({
    ...balanced,
    fixture: 'discrepant',
    status: 'Not reconciled. The closing balance differs from the expected next opening.',
    expected: '$90,071,992,547,417.48',
    discrepancy: '-$0.05'
  })
  await fixture.selectOption('balanced')
  await checkReport(balanced)
  // Use the real root entry point, including a query that cannot supply a balance.
  await page.clock.setFixedTime(new Date('2030-06-01T12:00:00Z'))
  await page.goto(new URL('../web/index.html?opening=999999&fixture=forecast', import.meta.url).href)
  const source = page.locator('#opening-source')
  const loadStatus = page.locator('#workbook-load-status')
  const loadOpening = page.getByRole('button', {name: 'Load workbook opening'})
  const low = page.locator('section strong').first()
  const openingRow = page.locator('#forecast tr').first()
  const snapshot = () => page.evaluate(() => ({
    source: document.querySelector('#opening-source').innerText,
    summary: document.querySelector('section').innerText,
    rows: [...document.querySelectorAll('#forecast tr')].map(row => row.innerText),
    controls: [...document.querySelectorAll('#day, #end, #reserve, #forecast input, #forecast select')]
      .map(control => control.value)
  }))

  assert.equal(await source.innerText(), 'Forecast opening source · Default checking fixture')
  assert.equal(await openingRow.locator('td').last().innerText(), '$2,900.00')
  assert.equal(await low.innerText(), '$1,325.00')
  const restaurantResult = page.locator('#restaurant-result')
  const cashRisk = page.locator('#restaurant-cash-risk')
  assert.equal(await cashRisk.isVisible(), false)
  const restaurantPeriod = page.locator('#restaurant-forecast-period')
  const scenarioTarget = page.getByLabel('Cumulative improvement target ($)')
  const standalone = '$500.00 less per month. First reaches $10,000.00 on 2033-08-02.'
  assert.equal(await restaurantResult.innerText(), standalone)
  assert.equal(await restaurantPeriod.isVisible(), false)
  const initial = await snapshot()
  await page.getByRole('link', {name: 'Preview a synthetic workbook'}).click()
  assert.equal(new URL(page.url()).hash, '#workbook-preview')
  await page.getByRole('heading', {name: 'Workbook preview'}).waitFor()
  assert.deepEqual(await snapshot(), initial)
  console.log('Default opening with preview and query present', JSON.stringify(initial))

  async function refuse(expectedState) {
    for (const [name, reason] of [
      ['discrepant', 'The workbook is unreconciled.'],
      ['balanced', 'The workbook balance exceeds the exact cents range.']
    ]) {
      await fixture.selectOption(name)
      await loadOpening.click()
      assert.equal(await loadStatus.isVisible(), true)
      const message = await loadStatus.innerText()
      assert.equal(message, 'Forecast opening refused. ' + reason)
      const observed = await snapshot()
      assert.deepEqual(observed, expectedState)
      console.log('Refused workbook opening', name, message, JSON.stringify(observed))
    }
  }
  // Refusals must preserve an edited baseline as well as a workbook forecast.
  await page.getByLabel('Electricity status').selectOption('Scheduled')
  await refuse(await snapshot())
  await fixture.selectOption('forecast')
  assert.equal(await page.locator('#closing').innerText(), '$3,250.07')
  assert.equal(await page.locator('#expected').innerText(), '$3,250.07')
  await loadOpening.click()
  assert.equal(await loadStatus.innerText(), 'Workbook opening loaded for 2033-01-01.')
  assert.equal(await source.innerText(), 'Forecast opening source · Lantern workbook · reconstructed close on 2032-12-31')
  assert.deepEqual(await openingRow.locator('td').allTextContents(),
    ['2033-01-01', 'Opening balance', 'Reconciled', '—', '$3,250.07'])
  assert.equal(await low.innerText(), '$1,675.07')
  assert.equal(await page.inputValue('#day'), '2033-01-01')
  assert.equal(await page.inputValue('#end'), '2033-02-28')
  const loaded = await snapshot()
  console.log('Accepted workbook opening', JSON.stringify(loaded))
  assert.equal(await page.getByLabel('Scenario through').isVisible(), false)
  assert.match(await restaurantPeriod.innerText(), /Lantern workbook.*2033-01-01 through 2033-02-28/)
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
    const displayed = await restaurantResult.innerText()
    const monthly = comparison.monthlySavings.map(({month, cents}) => month + ' ' + money(cents))
    const targetStatus = firstTargetDate
      ? `First reaches ${money(targetCents)} on ${firstTargetDate}.`
      : `Target not reached through ${comparison.through}.`
    assert.equal(displayed, `Baseline end balance ${money(comparison.baselineEndCents)}. Scenario end balance ${money(comparison.scenarioEndCents)}. Cumulative savings ${money(comparison.cumulativeSavingsCents)}. Monthly improvement (other months $0.00) · ${monthly.join(', ')}. ${targetStatus}`)
    assert.deepEqual(await snapshot(), loaded)
    console.log('Lantern Chromium parity', displayed, 'Register, forecast summary and baseline controls unchanged.')
  }

  const forecastHorizon = page.getByLabel('Forecast through')
  await forecastHorizon.fill('2033-01-07')
  await forecastHorizon.dispatchEvent('change')
  assert.match(await restaurantPeriod.innerText(), /2033-01-01 through 2033-01-07/)
  assert.equal(await restaurantResult.innerText(), 'Baseline end balance $3,925.07. Scenario end balance $3,925.07. Cumulative savings $0.00. No eligible tagged fictional restaurant debits in this forecast period. Target not reached through 2033-01-07.')
  const shortened = await snapshot()
  await scenarioTarget.fill('1')
  assert.deepEqual(await snapshot(), shortened)
  console.log('Lantern shortened forecast, baseline unchanged on target edit', await restaurantResult.innerText())
  await forecastHorizon.fill('2033-02-28')
  await forecastHorizon.dispatchEvent('change')
  assert.deepEqual(await snapshot(), loaded)
  await refuse(loaded)

  const reserve = page.getByLabel('Cash reserve ($)')
  await reserve.fill('1800')
  await reserve.dispatchEvent('change')
  const breached = await snapshot()
  await scenarioTarget.fill('250')
  const earlyBreach = await cashRisk.innerText()
  const earlyEnding = await restaurantResult.innerText()
  assert.equal(earlyBreach, 'Baseline lowest cash $1,675.07 on 2033-01-05, reserve margin -$124.93. Scenario lowest cash $1,675.07 on 2033-01-05, reserve margin -$124.93.')
  assert.match(earlyEnding, /^Baseline end balance \$3,356\.06\. Scenario end balance \$3,606\.06\./)
  assert.deepEqual(await snapshot(), breached)
  console.log('Lantern Chromium unchanged early breach', earlyBreach, earlyEnding,
    'Register, forecast summary and baseline controls unchanged on target edit.')

  await reserve.fill('1200')
  await reserve.dispatchEvent('change')
  await page.getByLabel('Date', {exact: true}).fill('2033-02-09')
  await page.getByLabel('Description', {exact: true}).fill('Fictional repair')
  await page.locator('#amount').fill('-2300')
  await page.getByRole('button', {name: 'Add entry'}).click()
  const repairBaseline = await snapshot()
  await scenarioTarget.fill('10000')
  const improvedLow = await cashRisk.innerText()
  const repairEnding = await restaurantResult.innerText()
  assert.equal(improvedLow, 'Baseline lowest cash $1,056.06 on 2033-02-09, reserve margin -$143.94. Scenario lowest cash $1,306.06 on 2033-02-09, reserve margin $106.06.')
  assert.match(repairEnding, /^Baseline end balance \$1,056\.06\. Scenario end balance \$1,306\.06\./)
  assert.deepEqual(await snapshot(), repairBaseline)
  await scenarioTarget.fill('')
  assert.equal(await cashRisk.innerText(), improvedLow)
  assert.deepEqual(await snapshot(), repairBaseline)
  console.log('Lantern Chromium improved low after fictional repair', improvedLow, repairEnding,
    'Register, forecast summary and baseline controls unchanged on valid and invalid target edits.')

  await page.reload()
  assert.deepEqual(await snapshot(), initial)
  assert.equal(await restaurantResult.innerText(), standalone)
  assert.equal(await cashRisk.isVisible(), false)
  console.log('Reload restored the default opening and forecast')
  await fixture.selectOption('full-year')
  assert.deepEqual(await snapshot(), initial)
  assert.equal(await page.locator('#opening').innerText(), '$3,895.00')
  assert.equal(await page.locator('#closing').innerText(), '$4,150.00')
  assert.equal(await page.locator('#expected').innerText(), '$4,150.00')
  assert.equal(await page.locator('#discrepancy').innerText(), '$0.00')
  await loadOpening.click()
  assert.equal(await loadStatus.innerText(), 'Workbook opening loaded for 2033-01-01.')
  assert.match(await source.innerText(), /Maple workbook/)
  assert.deepEqual(await openingRow.locator('td').allTextContents(),
    ['2033-01-01', 'Opening balance', 'Reconciled', '—', '$4,150.00'])
  assert.equal(await forecastHorizon.inputValue(), '2033-12-31')
  assert.equal(await low.innerText(), '$1,755.00')
  assert.equal(await page.getByLabel('Paycheck status', {exact: true}).count(), 24)
  assert.equal(await page.getByLabel('Restaurant budget amount for 2033-07-18').inputValue(), '-700.01')
  assert.equal(await page.getByLabel('Restaurant budget amount for 2033-11-18').inputValue(), '-480.03')
  const path = page.locator('#full-year-cash-path')
  const monthRows = () => path.locator('tbody tr').evaluateAll(rows =>
    rows.map(row => [...row.cells].map(cell => cell.textContent)))
  assert.equal(await path.isVisible(), true)
  const monthEnds = await monthRows()
  assert.deepEqual(monthEnds, [
    ['2033-01-31', '$4,450.00', '$4,730.00'],
    ['2033-02-28', '$4,750.00', '$5,310.00'],
    ['2033-03-31', '$5,050.00', '$5,890.00'],
    ['2033-04-30', '$5,350.00', '$6,470.00'],
    ['2033-05-31', '$5,650.00', '$7,050.00'],
    ['2033-06-30', '$5,950.00', '$7,630.00'],
    ['2033-07-31', '$6,109.99', '$8,139.99'],
    ['2033-08-31', '$6,409.99', '$8,719.99'],
    ['2033-09-30', '$6,709.99', '$9,299.99'],
    ['2033-10-31', '$7,009.99', '$9,879.99'],
    ['2033-11-30', '$7,389.96', '$10,499.97'],
    ['2033-12-31', '$7,689.96', '$11,079.97']
  ])
  const maple = await snapshot()
  await scenarioTarget.fill('3000')
  const breakdown = page.locator('#restaurant-breakdown')
  const breakdownTable = page.locator('#restaurant-breakdown-table')
  const debitRows = () => breakdownTable.locator('tbody tr').evaluateAll(rows =>
    rows.map(row => [...row.cells].map(cell => cell.textContent)))
  assert.equal(await breakdownTable.isVisible(), false)
  await breakdown.locator('summary').click()
  assert.equal(await breakdownTable.isVisible(), true)
  const auditedDebits = await debitRows()
  assert.equal(auditedDebits.length, 12)
  assert.ok(auditedDebits.every(row => row[1] === 'Restaurant budget'))
  assert.deepEqual(auditedDebits[0],
    ['2033-01-18', 'Restaurant budget', 'None', '-$560.00', '-$280.00', '$280.00', '$280.00', ''])
  assert.deepEqual(auditedDebits[6],
    ['2033-07-18', 'Restaurant budget', 'Applied', '-$700.01', '-$350.01', '$350.00', '$2,030.00', ''])
  assert.deepEqual(auditedDebits.filter(row => row[7]), [
    ['2033-11-18', 'Restaurant budget', 'Applied', '-$480.03', '-$240.02', '$240.01', '$3,110.01', 'First reached']
  ])
  assert.deepEqual(auditedDebits.at(-1),
    ['2033-12-18', 'Restaurant budget', 'None', '-$560.00', '-$280.00', '$280.00', '$3,390.01', ''])
  await forecastHorizon.fill('2033-01-17')
  await forecastHorizon.dispatchEvent('change')
  const emptyBreakdown = await page.locator('#restaurant-breakdown-empty').innerText()
  assert.match(emptyBreakdown, /No eligible tagged fictional restaurant debits/)
  assert.equal(await breakdownTable.isVisible(), false)
  assert.equal((await debitRows()).length, 0)
  await forecastHorizon.fill('2033-12-31')
  await forecastHorizon.dispatchEvent('change')
  assert.deepEqual(await debitRows(), auditedDebits)
  console.log('PER-41 Chromium debit breakdown', JSON.stringify(auditedDebits), emptyBreakdown)
  const mapleResult = await restaurantResult.innerText()
  const mapleRisk = await cashRisk.innerText()
  assert.match(mapleResult, /^Baseline end balance \$7,689\.96\. Scenario end balance \$11,079\.97\. Cumulative savings \$3,390\.01\./)
  assert.match(mapleResult, /2033-07 \$350\.00.*2033-11 \$240\.01.*First reaches \$3,000\.00 on 2033-11-18\.$/)
  assert.equal(mapleRisk, 'Baseline lowest cash $1,755.00 on 2033-01-03, reserve margin $755.00. Scenario lowest cash $1,755.00 on 2033-01-03, reserve margin $755.00.')
  assert.deepEqual(await snapshot(), maple)
  await scenarioTarget.fill('3.001')
  assert.match(await restaurantResult.innerText(), /Enter a target/)
  assert.deepEqual(await snapshot(), maple)
  assert.deepEqual(await monthRows(), monthEnds)

  for (const selection of ['forecast', 'discrepant', 'full-year']) {
    await fixture.selectOption(selection)
    assert.deepEqual(await snapshot(), maple)
  }
  await fixture.selectOption('discrepant')
  await loadOpening.click()
  assert.match(await loadStatus.innerText(), /unreconciled/)
  assert.deepEqual(await snapshot(), maple)
  await fixture.evaluate(select => {
    select.value = 'unknown'
    select.dispatchEvent(new Event('change'))
  })
  await loadOpening.click()
  assert.equal(await loadStatus.innerText(), 'Choose a bundled workbook sample.')
  assert.deepEqual(await snapshot(), maple)
  await scenarioTarget.fill('3000')
  assert.equal(await restaurantResult.innerText(), mapleResult)
  assert.equal(await cashRisk.innerText(), mapleRisk)
  console.log('Maple Chromium 12-month cash path', JSON.stringify(monthEnds), mapleResult, mapleRisk,
    'Invalid target, refused opening, and preview toggles preserved the active baseline.')

  await fixture.selectOption('forecast')
  await loadOpening.click()
  assert.deepEqual(await snapshot(), loaded)
  assert.equal(await path.isVisible(), false)
  assert.equal(await breakdown.isVisible(), false)
  await fixture.selectOption('full-year')
  await loadOpening.click()
  assert.deepEqual(await snapshot(), maple)
  assert.deepEqual(await monthRows(), monthEnds)
  await page.reload()
  assert.deepEqual(await snapshot(), initial)
  assert.equal(await path.isVisible(), false)
  assert.equal(await restaurantResult.innerText(), standalone)
  console.log('Maple Chromium explicit Lantern and Maple loads restored their own baseline; reload restored default.')

  // Substitute only the synthetic entry source. Use the normal workbook load,
  // horizon, occurrence editor and what-if rendering with the reconciled opening.
  await page.evaluate(() => {
    lanternForecastEntries = () => [
      {date: '2033-12-30', memo: 'Fictional restaurant visit', amount: -301},
      {date: '2033-12-30', memo: 'Fictional restaurant refund', amount: 101, category: 'restaurant'},
      {monthly: true, id: 'recurring-dinner', start: '2033-12-31', memo: 'Recurring dinner',
        amount: -105, category: 'restaurant', overrides: {}, states: new Map()}
    ]
  })
  await fixture.selectOption('forecast')
  await loadOpening.click()
  assert.equal(await loadStatus.innerText(), 'Workbook opening loaded for 2033-01-01.')
  await reserve.fill('3250')
  await reserve.dispatchEvent('change')
  await forecastHorizon.fill('2033-12-30')
  await forecastHorizon.dispatchEvent('change')
  await scenarioTarget.fill('1.57')
  const noEligible = await restaurantResult.innerText()
  assert.equal(noEligible, 'Baseline end balance $3,248.07. Scenario end balance $3,248.07. Cumulative savings $0.00. No eligible tagged fictional restaurant debits in this forecast period. Target not reached through 2033-12-30.')
  console.log('Recurring Chromium ineligible description lookalike and tagged credit', noEligible)

  await forecastHorizon.fill('2034-02-28')
  await forecastHorizon.dispatchEvent('change')
  const januaryAmount = page.getByLabel('Recurring dinner amount for 2034-01-31')
  await januaryAmount.fill('-2.11')
  await januaryAmount.press('Tab')
  const amounts = await page.locator('#forecast input').evaluateAll(inputs =>
    inputs.map(input => [input.getAttribute('aria-label'), input.value]))
  assert.deepEqual(amounts, [
    ['Recurring dinner amount for 2033-12-31', '-1.05'],
    ['Recurring dinner amount for 2034-01-31', '-2.11'],
    ['Recurring dinner amount for 2034-02-28', '-1.05']
  ])
  const recurringRisk = await cashRisk.innerText()
  const recurringResult = await restaurantResult.innerText()
  assert.equal(recurringRisk, 'Baseline lowest cash $3,243.86 on 2034-02-28, reserve margin -$6.14. Scenario lowest cash $3,245.95 on 2034-02-28, reserve margin -$4.05.')
  assert.equal(recurringResult, 'Baseline end balance $3,243.86. Scenario end balance $3,245.95. Cumulative savings $2.09. Monthly improvement (other months $0.00) · 2033-12 $0.52, 2034-01 $1.05, 2034-02 $0.52. First reaches $1.57 on 2034-01-31.')
  const recurringBaseline = await snapshot()
  await scenarioTarget.fill('2.10')
  assert.match(await restaurantResult.innerText(), /Target not reached through 2034-02-28\.$/)
  await scenarioTarget.fill('1.57')
  assert.deepEqual(await snapshot(), recurringBaseline)
  console.log('Recurring Chromium year and month boundary with January override',
    JSON.stringify(amounts), recurringResult, recurringRisk, 'Baseline unchanged on target edits.')
  await refuse(recurringBaseline)
  assert.equal(await restaurantResult.innerText(), recurringResult)
  assert.equal(await cashRisk.innerText(), recurringRisk)
  console.log('Recurring Chromium refused openings preserved scenario', recurringResult, recurringRisk)

  const februaryAmount = page.getByLabel('Recurring dinner amount for 2034-02-28')
  await februaryAmount.fill('1.05')
  await februaryAmount.press('Tab')
  const creditResult = await restaurantResult.innerText()
  const creditRisk = await cashRisk.innerText()
  assert.equal(creditResult, 'Baseline end balance $3,245.96. Scenario end balance $3,247.53. Cumulative savings $1.57. Monthly improvement (other months $0.00) · 2033-12 $0.52, 2034-01 $1.05. First reaches $1.57 on 2034-01-31.')
  assert.equal(creditRisk, 'Baseline lowest cash $3,244.91 on 2034-01-31, reserve margin -$5.09. Scenario lowest cash $3,246.48 on 2034-01-31, reserve margin -$3.52.')
  console.log('Recurring Chromium excluded positive occurrence override', creditResult, creditRisk)
  assert.deepEqual(errors, [])
} finally {
  await browser.close()
}
