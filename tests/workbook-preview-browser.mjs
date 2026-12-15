import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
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
  const comparison = 'Baseline end balance $3,356.06. Scenario end balance $3,606.06. Cumulative savings $250.00. Monthly improvement (other months $0.00) · 2033-01 $100.00, 2033-02 $150.00.'
  assert.equal(await restaurantResult.innerText(), comparison + ' Target not reached through 2033-02-28.')
  console.log('Lantern default target', await restaurantPeriod.innerText(), await restaurantResult.innerText())
  await scenarioTarget.fill('250')
  assert.equal(await restaurantResult.innerText(), comparison + ' First reaches $250.00 on 2033-02-08.')
  assert.deepEqual(await snapshot(), loaded)
  console.log('Lantern edited target, baseline unchanged', await restaurantResult.innerText())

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
  await page.reload()
  assert.deepEqual(await snapshot(), initial)
  assert.equal(await restaurantResult.innerText(), standalone)
  console.log('Reload restored the default opening and forecast')
  assert.deepEqual(errors, [])
} finally {
  await browser.close()
}
