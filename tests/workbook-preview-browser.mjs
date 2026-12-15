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
  assert.deepEqual(errors, [])
} finally {
  await browser.close()
}
