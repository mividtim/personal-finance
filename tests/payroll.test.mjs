import assert from 'node:assert/strict'
import test from 'node:test'
import { projectPayroll } from '../src/payroll.mjs'

// Invented weekly checks, deductions, withholding, cap and destination weights.
// These numbers are deliberately small to make every cent easy to audit.
const pay = Object.freeze({
  date: '2040-12-14', grossCents: 1003, deductionCents: 51,
  withholdingCents: 101, requestedContributionCents: 200
})
const schedule = Object.freeze(['2040-12-14', '2040-12-21', '2040-12-28', '2041-01-04']
  .map(date => Object.freeze({ ...pay, date })))
const weights = Object.freeze([2, 1])

test('weekly payroll clips 200 to 75, stops at the 275-cent cap and resets in January', () => {
  const checks = projectPayroll(schedule, 275, weights)
  assert.deepEqual(checks.map(c => c.contributionCents), [200, 75, 0, 200])
  assert.deepEqual(checks.map(c => c.ytdContributionCents), [200, 275, 275, 200])
  assert.deepEqual(checks.map(c => c.netCents), [651, 776, 851, 651])
  assert.deepEqual(checks.map(c => c.deposits), [[434, 217], [517, 259], [567, 284], [434, 217]])
  for (const [index, check] of checks.entries()) {
    const { date, grossCents, deductionCents, withholdingCents, requestedContributionCents } = check
    assert.deepEqual({ date, grossCents, deductionCents, withholdingCents, requestedContributionCents }, schedule[index])
    assert.equal(check.deposits.reduce((a, b) => a + b, 0), check.netCents)
  }
  assert.deepEqual(projectPayroll(schedule, 275, weights), checks)
})

test('equal remainders go to earlier destinations, including when deposits are zero', () => {
  const tiny = { ...pay, grossCents: 2, deductionCents: 0, withholdingCents: 0 }
  assert.deepEqual(projectPayroll([tiny], 0, [1, 1, 1])[0].deposits, [1, 1, 0])
  assert.deepEqual(projectPayroll([tiny], 2, [1, 1, 1])[0].deposits, [0, 0, 0])
})

test('weight products and totals can exceed the safe integer range', () => {
  const max = Number.MAX_SAFE_INTEGER
  const large = { ...pay, grossCents: max, deductionCents: 0, withholdingCents: 0 }
  assert.deepEqual(projectPayroll([large], 0, [max, max])[0].deposits, [2 ** 52, 2 ** 52 - 1])
})

test('rejects invalid dates, duplicate days and out-of-order schedules', () => {
  for (const date of ['2041-02-29', '2040-02-30', '2040-1-02', 'December 14', null]) {
    assert.throws(() => projectPayroll([{ ...pay, date }], 275, weights), RangeError)
  }
  assert.doesNotThrow(() => projectPayroll([{ ...pay, date: '2040-02-29' }], 275, weights))
  for (const rows of [[pay, pay], [schedule[1], pay]]) {
    assert.throws(() => projectPayroll(rows, 275, weights), /dates must increase/)
  }
})

test('rejects invalid money, weights, schedule and unaffordable checks', () => {
  for (const field of ['grossCents', 'deductionCents', 'withholdingCents', 'requestedContributionCents']) {
    for (const value of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, undefined]) {
      assert.throws(() => projectPayroll([{ ...pay, [field]: value }], 275, weights), RangeError)
    }
  }
  for (const split of [null, [], [0], [-1], [1.5], [Infinity], Array(2)]) {
    assert.throws(() => projectPayroll([pay], 275, split), /weight/)
  }
  assert.throws(() => projectPayroll([pay], -1, weights), /annualCapCents/)
  assert.throws(() => projectPayroll(null, 275, weights), /schedule/)
  assert.throws(() => projectPayroll([{ ...pay, grossCents: 351 }], 275, weights), /exceed gross/)
})
