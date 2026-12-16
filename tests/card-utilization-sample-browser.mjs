import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { release } from 'node:os'

export async function checkCardUtilizationSample(browser) {
  const context = await browser.newContext({ offline: true, javaScriptEnabled: false })
  try {
    const page = await context.newPage()
    const view = new URL('../web/card-utilization-sample.html', import.meta.url).href
    const requests = []
    page.on('request', request => requests.push(request.method() + ' ' + request.url()))

    await page.goto(view)
    assert.equal(await page.getByRole('heading', { name: 'Fictional card utilization' }).isVisible(), true)
    const payment = await page.getByText(/Compare three invented cards/).innerText()
    assert.match(payment, /\$300 payment to Card A on 2040-06-10/)
    const cards = page.getByRole('region', { name: 'Card balances and limits' })
    assert.equal(await cards.getByRole('table').count(), 2)
    const headers = ['Card', 'Report date', 'Reported balance', 'Credit limit', 'Utilization']
    const expected = {
      'Without payment': [
        ['Card A', '2040-06-10', '$600', '$500', '120%'],
        ['Card B', '2040-06-20', '$300', '$1,000', '30%'],
        ['Card C', '2040-06-20', '$45', 'Unknown', 'Unavailable'],
        ['Known-limit total', '—', '$900', '$1,500', '60%']
      ],
      'With payment': [
        ['Card A', '2040-06-10', '$300', '$500', '60%'],
        ['Card B', '2040-06-20', '$300', '$1,000', '30%'],
        ['Card C', '2040-06-20', '$45', 'Unknown', 'Unavailable'],
        ['Known-limit total', '—', '$600', '$1,500', '40%']
      ]
    }
    const observed = {}
    for (const [label, expectedRows] of Object.entries(expected)) {
      const table = cards.getByRole('table', { name: label, exact: true })
      assert.equal(await table.isVisible(), true)
      assert.deepEqual(await table.getByRole('columnheader').allInnerTexts(), headers)
      const rows = []
      for (const row of await table.locator('tbody tr').all()) {
        rows.push([
          await row.getByRole('rowheader').innerText(),
          ...await row.getByRole('cell').allInnerTexts()
        ])
      }
      assert.deepEqual(rows, expectedRows)
      observed[label] = rows
    }
    const zeroLimit = await cards.getByText(/With Card C alone/).innerText()
    assert.equal(zeroLimit, 'With Card C alone, the known-limit total would be $0 and aggregate utilization would be unavailable.')

    const reserve = page.getByRole('complementary', { name: 'Cash reserve context' })
    assert.equal(await reserve.isVisible(), true)
    const reserveLabels = await reserve.locator('dt').allInnerTexts()
    const reserveAmounts = await reserve.locator('dd').allInnerTexts()
    assert.deepEqual(reserveLabels, ['Without payment', 'With payment'])
    assert.deepEqual(reserveAmounts, ['$275', '$275'])
    const reserveContext = await reserve.locator('p').innerText()
    assert.match(reserveContext, /contributes \$0 to the card limits and the payment/)

    assert.equal(await page.locator('script, form, input, textarea, select, button, [contenteditable], a[href]').count(), 0)
    assert.deepEqual(requests, ['GET ' + view])
    const storage = await context.storageState({ indexedDB: true })
    assert.deepEqual(storage, { cookies: [], origins: [] })
    console.log('PER-53 Chromium', JSON.stringify({
      sha: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
      platform: process.platform, release: release(), node: process.version, chromium: browser.version(),
      command: 'npm run verify', view, offline: true, javaScriptEnabled: false,
      payment, headers, observed, zeroLimit, reserveLabels, reserveAmounts, reserveContext, requests, storage
    }))
  } finally {
    await context.close()
  }
}
