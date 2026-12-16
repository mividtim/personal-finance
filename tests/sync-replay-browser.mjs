import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { release } from 'node:os'

export async function checkSyncReplay(browser) {
  const context = await browser.newContext()
  const page = await context.newPage()
  const view = new URL('../web/sync-replay.html', import.meta.url).href
  const script = new URL('../web/sync-replay.js', import.meta.url).href
  const requests = new Set()
  const errors = []
  page.on('request', request => requests.add(request.method() + ' ' + request.url()))
  page.on('pageerror', error => errors.push(error.message))
  try {
    await page.goto(view)
    assert.equal(await page.getByText('Offline fixture · No bank connection').count(), 1)

    const card = page.getByRole('region', { name: 'Café card hold and settlement' })
    const market = page.getByRole('region', { name: 'Market posting needs review' })
    const cardCash = await card.locator('.cash').innerText()
    const marketCash = await market.locator('.cash').innerText()
    assert.equal(cardCash, 'Counted cash movement: −$23.50 USD')
    assert.equal(marketCash, 'Counted cash movement: $0.00 USD')
    const cardRows = await card.locator('details tbody tr').allTextContents()
    assert.equal(cardRows.length, 4)
    assert.match(cardRows[0], /cedar-hold · pending.*fictional-card-feed.*−\$20\.00 USD/)
    assert.match(cardRows[1], /cedar-posted · posted.*−\$23\.50 USD/)
    assert.deepEqual(cardRows.slice(2), cardRows.slice(0, 2))
    assert.equal(await card.getByRole('region', { name: 'Finalized posting amounts' }).locator('tbody tr').count(), 1)
    assert.match(await card.getByText(/explicitly linked/).innerText(), /cedar-hold.*cedar-posted/)
    const marketReview = await market.locator('.review').innerText()
    assert.match(marketReview, /market-posted.*ambiguous-fallback.*market-hold-1, market-hold-2/)
    assert.equal(await market.getByRole('region', { name: 'Finalized posting amounts' }).count(), 0)
    assert.equal(await market.locator('article').nth(2).locator('tbody tr').count(), 2)
    const stress = page.locator('#precision-stress')
    assert.equal(await stress.getAttribute('open'), null)
    await stress.getByText('Large-precision stress fixture', { exact: true }).click()
    const linked = page.getByRole('region', { name: 'Linked pending replacement' })
    const ambiguous = page.getByRole('region', { name: 'Ambiguous fallback match' })
    await linked.waitFor()
    await ambiguous.waitFor()
    const linkedCash = await linked.locator('.cash').innerText()
    const ambiguousCash = await ambiguous.locator('.cash').innerText()
    assert.equal(linkedCash, 'Counted cash movement: -9007199254740995 XTS (minor units)')
    assert.equal(ambiguousCash, 'Counted cash movement: 0 XTS, 0 QZZ (minor units)')

    const posting = linked.getByRole('region', { name: 'Finalized posting amounts' })
    assert.equal(await posting.getByRole('row').count(), 2)
    const finalizedRow = await posting.getByRole('row').nth(1).getByRole('cell').allTextContents()
    assert.deepEqual(finalizedRow, [
      'bloom · posted', 'Cloud thimble final', 'reed-moon', 'moss-pocket',
      '-9007199254740995 XTS', '-9007199254740995 XTS'
    ])
    const replacement = await linked.getByText('Posting bloom replaced pending hold', { exact: false }).innerText()
    assert.equal(replacement, 'Posting bloom replaced pending hold twig (observed -9007199254740993 XTS minor units).')
    assert.equal(await ambiguous.getByRole('region', { name: 'Finalized posting amounts' }).count(), 0)
    assert.equal(await ambiguous.getByText('No finalized postings.').count(), 1)
    const review = await ambiguous.locator('.review').innerText()
    assert.equal(review, 'bloom · ambiguous-fallback · Candidate holds: twig, frond, seed · Excluded from counted cash.')
    const reviewRow = await ambiguous.getByRole('row', { name: /bloom · posted/ }).innerText()
    assert.match(reviewRow, /-9007199254740993 XTS/)
    assert.equal(await ambiguous.locator('article').nth(2).getByRole('row').count(), 9)

    await linked.locator('summary').click()
    assert.equal(await linked.locator('details').getByRole('row').count(), 7)
    await ambiguous.locator('summary').click()
    assert.equal(await ambiguous.locator('details').getByRole('row').count(), 19)
    assert.equal(await page.locator('form, input, textarea, select, button, [contenteditable], a[href]').count(), 0)
    await page.reload()
    assert.equal(await page.locator('#precision-stress[open], #precision-stress details[open]').count(), 0)

    assert.deepEqual(requests, new Set(['GET ' + view, 'GET ' + script]))
    const normalRequests = [...requests]
    const denied = await page.evaluate(() => new Promise(resolve => {
      document.addEventListener('securitypolicyviolation', event => resolve(event.violatedDirective), { once: true })
      fetch('./sync-replay.js').catch(() => {})
    }))
    assert.equal(denied, 'connect-src')
    assert.deepEqual(await context.storageState({ indexedDB: true }), { cookies: [], origins: [] })
    assert.deepEqual(errors, [])
    console.log('PER-51 Chromium', JSON.stringify({
      sha: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
      platform: process.platform, release: release(), node: process.version, chromium: browser.version(),
      view, cardCash, marketCash, cardRows, marketReview, linkedCash, ambiguousCash, finalizedRow, replacement, review, reviewRow,
      deliveries: [6, 18], ambiguousPending: 8, denied, requests: normalRequests
    }))
  } finally {
    await context.close()
  }
}
