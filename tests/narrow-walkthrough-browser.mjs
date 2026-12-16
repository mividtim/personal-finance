import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chromium } from 'playwright'

const viewport = { width: 390, height: 844 }
const browser = await chromium.launch()
try {
  const page = await browser.newPage({ viewport, offline: true, serviceWorkers: 'block' })
  const errors = []
  const widths = []
  page.on('pageerror', error => errors.push(error.message))
  const home = new URL('../web/index.html', import.meta.url).href
  const heading = name => page.getByRole('heading', { name, exact: true })
  const button = name => page.getByRole('button', { name, exact: true })
  const link = name => page.getByRole('link', { name, exact: true })
  const label = name => page.getByLabel(name, { exact: true })
  const press = key => page.keyboard.press(key)

  async function focused(control) {
    assert.equal(await control.evaluate(el => el === document.activeElement), true,
      'Expected keyboard focus on ' + control)
  }

  async function tabTo(control) {
    await control.waitFor({ state: 'visible' })
    for (let i = 0; i < 40; i++) {
      if (await control.evaluate(el => el === document.activeElement)) return
      await press('Tab')
    }
    await focused(control)
  }

  async function read(selector) {
    const element = page.locator(selector)
    assert.equal(await element.isVisible(), true, selector)
    return element.innerText()
  }

  async function checkWidth(stage) {
    const dimensions = await page.evaluate(() => ({
      viewport: [innerWidth, innerHeight],
      client: document.documentElement.clientWidth,
      document: document.documentElement.scrollWidth,
      horizontalOffset: scrollX
    }))
    if (dimensions.document > dimensions.client) {
      const protrusions = await page.evaluate(() => [...document.querySelectorAll('body *')]
        .filter(el => {
          for (let ancestor = el.parentElement; ancestor && ancestor !== document.body; ancestor = ancestor.parentElement) {
            if (getComputedStyle(ancestor).overflowX !== 'visible') return false
          }
          return el.getBoundingClientRect().right + scrollX > document.documentElement.clientWidth
        })
        .map(el => [el.tagName, el.id, el.textContent.trim().slice(0, 35),
          Math.round(el.getBoundingClientRect().right + scrollX)]).slice(0, 12))
      console.log('PER-57 protrusions', stage, JSON.stringify(protrusions))
    }
    widths.push([stage, dimensions])
    console.log('PER-57 page width', stage, JSON.stringify(dimensions))
  }

  async function cells(rows) {
    return rows.evaluateAll(items => items.map(row => [...row.cells].map(cell => cell.innerText)))
  }

  await page.goto(home)
  console.log('PER-57 environment', JSON.stringify({
    sha: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    chromium: browser.version(), node: process.version, platform: process.platform, viewport
  }))
  await heading('Checking').waitFor()
  await heading('Start with sample data').waitFor()
  await checkWidth('home')
  await tabTo(link('Open the offline CSV preview'))
  await press('Enter')
  await heading('Fictional CSV preview').waitFor()
  await heading('Reconciliation').waitFor()
  await heading('Isolated fictional forecast').waitFor()
  await tabTo(button('Preview single-account walkthrough sample'))
  await press('Enter')
  assert.equal(await read('#recognized-layout'), 'Register layout recognized.')
  const account = label('CSV account')
  await tabTo(account)
  await press('ArrowDown')
  assert.equal(await account.inputValue(), 'Cedar Checking')
  await press('Tab')
  await focused(label('Statement start'))
  assert.equal(await label('Statement start').inputValue(), '2034-02-27')
  await press('Tab')
  await focused(label('Statement end'))
  assert.equal(await label('Statement end').inputValue(), '2034-03-01')
  await press('Tab')
  await focused(label('Opening balance'))
  await page.keyboard.type('2375.00')
  await press('Tab')
  await focused(label('Expected closing balance'))
  await page.keyboard.type('2550.00')
  const reconciliation = {
    status: await read('#reconciliation-result'),
    calculatedCents: await read('#calculated'),
    discrepancyCents: await read('#discrepancy')
  }
  assert.deepEqual(reconciliation, { status: 'Balances match.', calculatedCents: '255000', discrepancyCents: '0' })
  await checkWidth('Cedar reconciliation')

  const plan = label('Bundled fictional plan')
  const run = button('Run isolated forecast')
  const clear = button('Clear isolated forecast')
  const projections = page.getByRole('region', { name: 'Projected balances', exact: true })
  await press('Tab')
  await focused(plan)
  assert.equal(await plan.inputValue(), '')
  await press('ArrowDown')
  for (const [choice, opening, low, ending, rent] of [
    ['original', '$2,550.00', '$975.00', '$3,156.00', ['2034-03-02', 'Generated rent', '-$1,450.00', '$1,100.00']],
    ['alternate', '$2,550.00', '$2,061.95', '$2,862.05', ['2034-03-08', 'Generated rent', '-$1,600.75', '$2,061.95']]
  ]) {
    assert.equal(await plan.inputValue(), choice)
    await press('Tab')
    await focused(run)
    await press('Enter')
    await focused(clear)
    const observed = {
      reconciliation,
      source: await read('#csv-forecast-source'),
      window: await read('#csv-forecast-window'),
      opening: await read('#csv-forecast-opening'),
      low: await read('#csv-forecast-low'),
      ending: await read('#csv-forecast-ending'),
      rows: await cells(projections.locator('tbody tr'))
    }
    assert.match(observed.source, /Cedar Checking · Close on 2034-03-01$/)
    assert.match(observed.window, /^Includes 2034-03-02 through 2034-03-15/)
    assert.equal(observed.opening, 'Forecast opening · ' + opening)
    assert.equal(observed.low, 'Forecast low · ' + low)
    assert.equal(observed.ending, 'Forecast ending · ' + ending)
    assert.deepEqual(observed.rows.find(row => row[1] === 'Generated rent'), rent)
    assert.equal(observed.rows.at(-1)[3], ending)
    console.log('PER-57 Cedar', choice, JSON.stringify(observed))
    await press('Shift+Tab')
    await focused(projections)
    const tableWidth = await projections.evaluate(el => ({
      visible: el.clientWidth, content: el.scrollWidth
    }))
    if (tableWidth.content > tableWidth.visible) {
      await press('ArrowRight')
      await page.waitForFunction(() => document.activeElement.scrollLeft > 0)
    }
    console.log('PER-57 Cedar projection table width', JSON.stringify(tableWidth))
    await checkWidth('Cedar ' + choice + ' after projection check')
    await press('Tab')
    await focused(clear)
    await press('Enter')
    await focused(run)
    assert.equal(await projections.isVisible(), false)
    assert.equal(await page.locator('#csv-forecast-rows tr').count(), 0)
    assert.equal(await read('#csv-forecast-status'), 'Isolated forecast cleared.')
    if (choice === 'original') {
      await press('Shift+Tab')
      await focused(plan)
      await press('ArrowDown')
    }
  }
  await tabTo(link('Return to the bundled demo'))
  await press('Enter')
  await heading('Checking').waitFor()
  assert.equal(page.url(), home)
  await tabTo(link('Open the offline CSV preview'))
  await press('Enter')
  await heading('Fictional CSV preview').waitFor()
  assert.equal(await read('#result'), 'Choose a file or preview the sample.')
  assert.equal(await label('Bundled fictional plan').isDisabled(), true)
  await tabTo(link('Return to the bundled demo'))
  await press('Enter')
  await heading('Checking').waitFor()
  console.log('PER-57 Cedar cleared, returned, and reopened with a fresh preview')

  await tabTo(link('Preview a synthetic workbook'))
  await press('Enter')
  assert.equal(page.url(), home + '#workbook-preview')
  await heading('Workbook preview').waitFor()
  await heading('Fictional restaurant scenario').waitFor()
  const fixture = label('Synthetic fixture')
  await tabTo(fixture)
  await press('ArrowDown')
  assert.equal(await fixture.inputValue(), 'full-year')
  const workbook = {
    opening: await read('#opening'),
    closing: await read('#closing'),
    expected: await read('#expected'),
    discrepancy: await read('#discrepancy')
  }
  assert.deepEqual(workbook, {
    opening: '$3,895.00', closing: '$4,150.00', expected: '$4,150.00', discrepancy: '$0.00'
  })
  assert.equal(await read('#opening-source'), 'Forecast opening source · Default checking fixture')
  await press('Tab')
  await focused(button('Load workbook opening'))
  await press('Enter')
  await focused(button('Load workbook opening'))
  assert.equal(await read('#workbook-load-status'), 'Workbook opening loaded for 2033-01-01.')
  assert.match(await read('#opening-source'), /Maple workbook/)
  await press('Tab')
  const target = label('Cumulative improvement target ($)')
  await focused(target)
  await press('Control+a')
  await page.keyboard.type('3000')
  assert.equal(await target.inputValue(), '3000')
  const result = await read('#restaurant-result')
  assert.match(result, /^Baseline end balance \$7,689\.96\. Scenario end balance \$11,079\.97\. Cumulative savings \$3,390\.01\./)
  assert.match(result, /First reaches \$3,000\.00 on 2033-11-18\.$/)
  const monthEnds = await cells(page.getByRole('table', { name: 'Maple cash path by month' }).locator('tbody tr'))
  assert.equal(monthEnds.length, 12)
  assert.deepEqual(monthEnds.at(-1), ['2033-12-31', '$7,689.96', '$11,079.97'])
  console.log('PER-57 Maple', JSON.stringify({ workbook, result, monthEnds, risk: await read('#restaurant-cash-risk') }))
  await checkWidth('Maple loaded')
  const cashPath = label('Maple monthly cash path')
  await press('Tab')
  await focused(cashPath)
  for (let i = 0; i < 3; i++) await press('ArrowRight')
  await page.waitForFunction(() => {
    const scroller = document.activeElement
    const lastValue = scroller.querySelector('tbody tr:last-child td:last-child')
    return scroller.scrollLeft > 0 &&
      lastValue?.getBoundingClientRect().right <= scroller.getBoundingClientRect().right + 1
  })
  console.log('PER-57 Maple cash path scrolled by keyboard', await cashPath.evaluate(el => el.scrollLeft))
  await checkWidth('Maple after keyboard cash-path scroll')
  const breakdown = page.locator('#restaurant-breakdown summary')
  await tabTo(breakdown)
  await press('Enter')
  const debitTable = label('Restaurant savings breakdown')
  await press('Tab')
  await focused(debitTable)
  await press('ArrowRight')
  await page.waitForFunction(() =>
    document.activeElement.getAttribute('aria-label') === 'Restaurant savings breakdown' &&
    document.activeElement.scrollLeft > 0)
  await checkWidth('Maple after keyboard table scroll')
  await page.reload()
  await heading('Checking').waitFor()
  assert.equal(await read('#opening-source'), 'Forecast opening source · Default checking fixture')
  assert.equal(await fixture.inputValue(), 'forecast')
  assert.equal(await target.inputValue(), '10000')
  assert.equal(await page.locator('#full-year-cash-path').isVisible(), false)
  await checkWidth('Maple reloaded')
  console.log('PER-57 Maple reload restored default fixture and target')

  assert.deepEqual(errors, [])
  for (const [stage, width] of widths) {
    assert.deepEqual(width, { viewport: [390, 844], client: 390, document: 390, horizontalOffset: 0 }, stage)
  }
} finally {
  await browser.close()
}
