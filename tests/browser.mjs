import {chromium} from 'playwright'
import assert from 'node:assert/strict'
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
} finally { await browser.close() }
