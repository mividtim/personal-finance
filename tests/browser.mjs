import {chromium} from 'playwright'
import assert from 'node:assert/strict'
const browser = await chromium.launch()
try {
  const page = await browser.newPage()
  await page.goto(new URL('../web/index.html',import.meta.url).href)
  const low = () => page.locator('section strong').first().innerText()
  assert.equal(await low(),'$1,325.00')
  await page.fill('#memo','Sample repair')
  await page.fill('#amount','-500')
  await page.click('button')
  assert.equal(await low(),'$825.00')
  await page.getByLabel('Sample repair status').selectOption('Scheduled')
  await page.fill('#end',await page.inputValue('#day'))
  await page.locator('#end').dispatchEvent('change')
  assert.equal(await low(),'$2,400.00')
  assert.equal(await page.getByLabel('Sample repair status').inputValue(),'Scheduled')
  async function add(memo, amount) {
    await page.fill('#memo', memo)
    await page.fill('#amount', amount)
    await page.click('button')
  }
  await add('Refund', '500')
  await add('Another repair', '-500')
  assert.deepEqual(await page.locator('tbody mark').allTextContents(), ['$2,400.00','$2,400.00'])
  await add('Large expense', '-2400.01')
  assert.equal(await low(), '-$0.01')
  assert.equal(await page.locator('section mark').innerText(), 'Overdraft')
  const shortfall = page.locator('section > div:visible').filter({hasText: 'Reserve shortfall'})
  assert.deepEqual((await shortfall.innerText()).trim().split(/\s*\n\s*/), ['Reserve shortfall', '$1,000.01'])
  assert.deepEqual(await page.locator('tbody mark').allTextContents(), ['-$0.01'])
} finally { await browser.close() }
