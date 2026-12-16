import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { release } from 'node:os'

export async function checkPayrollSample(browser) {
  const context = await browser.newContext({ offline: true, javaScriptEnabled: false })
  try {
    const page = await context.newPage()
    const view = new URL('../web/payroll-sample.html', import.meta.url).href
    const requests = []
    page.on('request', request => requests.push(request.method() + ' ' + request.url()))
    await page.goto(view)
    assert.equal(await page.getByRole('heading', { name: 'Fictional payroll split' }).isVisible(), true)
    const disclosure = await page.getByText(/Generated payroll example/).innerText()
    assert.match(disclosure, /invented annual contribution cap of \$2\.75/)
    assert.match(disclosure, /All amounts are fictional.*no statutory or tax basis/)
    const regions = page.getByRole('region')
    assert.equal(await regions.count(), 2)
    const labels = [
      'Gross pay', 'Other deduction', 'Illustrative withholding', 'Requested contribution',
      'Current contribution deduction', 'Remaining annual allowance after this pay', 'Net pay',
      'Direct deposit to checking', 'Direct deposit to reserve'
    ]
    const fixtures = [
      ['2040-12-14', ['$10.03', '$0.51', '$1.01', '$2.00', '$2.00', '$0.75', '$6.51', '$4.34', '$2.17']],
      ['2040-12-21', ['$10.03', '$0.51', '$1.01', '$2.00', '$0.75', '$0.00', '$7.76', '$5.17', '$2.59']]
    ]
    const observed = []
    for (const [index, [date, expected]] of fixtures.entries()) {
      const region = regions.nth(index)
      assert.equal(await region.getByRole('heading', { name: date, exact: true }).isVisible(), true)
      assert.equal(await region.locator('time').getAttribute('datetime'), date)
      assert.deepEqual(await region.locator('dt').allInnerTexts(), labels)
      const amounts = await region.locator('dd').allInnerTexts()
      assert.deepEqual(amounts, expected)
      observed.push({ date, amounts: Object.fromEntries(labels.map((label, i) => [label, amounts[i]])) })
    }
    assert.equal(await page.locator('script, form, input, textarea, select, button, [contenteditable], a[href]').count(), 0)
    assert.deepEqual(requests, ['GET ' + view])
    assert.deepEqual(await context.storageState({ indexedDB: true }), { cookies: [], origins: [] })
    console.log('PER-52 Chromium', JSON.stringify({
      sha: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
      platform: process.platform, release: release(), node: process.version, chromium: browser.version(),
      view, offline: true, javaScriptEnabled: false, disclosure, observed, requests
    }))
    const toggle = page.getByText('Show the fictional checking forecast', { exact: true })
    const activity = page.getByRole('table', { name: 'Checking activity' })
    assert.equal(await activity.isVisible(), false)
    await toggle.focus()
    await toggle.press('Enter')
    assert.equal(await activity.isVisible(), true)
    const balances = await page.locator('.forecast-balances dd').allInnerTexts()
    assert.deepEqual(balances, ['$10.00', '$4.00', '$11.51'])
    const totals = await page.getByText(/in checking deposits through/).innerText()
    assert.match(totals, /\$9\.51 in checking deposits through 2040-12-21/)
    const tableRows = table => table.locator('tbody tr').evaluateAll(rows =>
      rows.map(row => Array.from(row.cells, cell => cell.innerText)))
    const activityRows = await tableRows(activity)
    assert.deepEqual(activityRows, [
      ['2040-12-13', 'Fictional expense', '-$6.00', '$4.00'],
      ['2040-12-14', 'Payroll deposit', '$4.34', '$8.34'],
      ['2040-12-18', 'Fictional expense', '-$2.00', '$6.34'],
      ['2040-12-21', 'Payroll deposit', '$5.17', '$11.51']
    ])
    const excludedTable = page.getByRole('table', { name: 'Payroll amounts outside checking' })
    const exclusions = await tableRows(excludedTable)
    assert.deepEqual(exclusions, [
      ['2040-12-14', '$2.17', '$2.00', '$0.51', '$1.01'],
      ['2040-12-21', '$2.59', '$0.75', '$0.51', '$1.01']
    ])
    await toggle.click()
    assert.equal(await activity.isVisible(), false)
    await toggle.click()
    await page.reload()
    assert.equal(await activity.isVisible(), false)
    assert.deepEqual(requests, ['GET ' + view, 'GET ' + view])
    const storage = await context.storageState({ indexedDB: true })
    assert.deepEqual(storage, { cookies: [], origins: [] })
    console.log('PER-54 Chromium', JSON.stringify({
      sha: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
      platform: process.platform, release: release(), node: process.version, chromium: browser.version(),
      offline: true, javaScriptEnabled: false, collapsedOnLoadAndReload: true,
      balances, totals, activityRows, exclusions, requests, storage
    }))
  } finally {
    await context.close()
  }
}
