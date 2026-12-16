import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { release } from 'node:os'
import test from 'node:test'
import { checks, payrollCheckingForecast, renderPayrollSample } from './fixtures/payroll-sample.mjs'

test('PER-52 static payroll sample matches the projected pay events byte for byte', async () => {
  const page = await readFile(new URL('../web/payroll-sample.html', import.meta.url))
  assert.deepEqual(page, Buffer.from(renderPayrollSample()))
  const amounts = checks.map(check => ({
    date: check.date, requested: check.requestedContributionCents,
    deduction: check.contributionCents, yearToDate: check.ytdContributionCents,
    net: check.netCents, deposits: check.deposits
  }))
  assert.deepEqual(amounts, [
    { date: '2040-12-14', requested: 200, deduction: 200, yearToDate: 200, net: 651, deposits: [434, 217] },
    { date: '2040-12-21', requested: 200, deduction: 75, yearToDate: 275, net: 776, deposits: [517, 259] }
  ])
  for (const { net, deposits } of amounts) assert.equal(deposits[0] + deposits[1], net)
  console.log('PER-52 Node parity', JSON.stringify({
    sha: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    platform: process.platform, release: release(), node: process.version,
    bytes: page.length, amounts
  }))
})

test('PER-54 forecasts only dated checking deposits, in exact cents', () => {
  const { opening, minimum, closing, checkingTotal, rows, payroll } = payrollCheckingForecast()
  assert.deepEqual({ opening, minimum, closing, checkingTotal }, {
    opening: 1000, minimum: 400, closing: 1151, checkingTotal: 951
  })
  assert.deepEqual(rows, [
    { date: '2040-12-13', amount: -600, balance: 400 },
    { date: '2040-12-14', amount: 434, balance: 834 },
    { date: '2040-12-18', amount: -200, balance: 634 },
    { date: '2040-12-21', amount: 517, balance: 1151 }
  ])
  assert.deepEqual(payroll, [
    { date: '2040-12-14', checking: 434, reserve: 217, contribution: 200, otherDeduction: 51, withholding: 101 },
    { date: '2040-12-21', checking: 517, reserve: 259, contribution: 75, otherDeduction: 51, withholding: 101 }
  ])
  console.log('PER-54 Node', JSON.stringify({
    sha: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    platform: process.platform, release: release(), node: process.version,
    opening, minimum, closing, checkingTotal, rows, payroll
  }))
})
