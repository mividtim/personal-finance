import assert from 'node:assert/strict'
import test from 'node:test'
import { backtestMonthlySpend } from '../src/forecast-backtest.mjs'

// Invented cents from October 2040. Each December peaks at 220.
// November 2041 includes a separate one-time purchase of 150.
const history = Object.freeze([
  140, 100, 220, 100, 100, 100, 100, 100, 100, 100, 100, 100,
  100, 250, 220, 100, 100
].map((cents, offset) => {
  const index = 9 + offset
  const month = String(index % 12 + 1).padStart(2, '0')
  return Object.freeze({ month: `${2040 + Math.floor(index / 12)}-${month}`, cents })
}))

test('five held-out months compare last year with the rolling three-month median in cents', () => {
  const original = structuredClone(history)
  const result = backtestMonthlySpend(history)
  const expected = [
    ['2041-10', 100, 140, 100, 40, 0],
    ['2041-11', 250, 100, 100, 150, 150],
    ['2041-12', 220, 220, 100, 0, 120],
    ['2042-01', 100, 100, 220, 0, 120],
    ['2042-02', 100, 100, 220, 0, 120]
  ].map(([month, actualCents, seasonalCents, rollingCents, seasonalAbsoluteError, rollingAbsoluteError]) =>
    ({ month, actualCents, seasonalCents, rollingCents, seasonalAbsoluteError, rollingAbsoluteError }))
  assert.deepEqual(result, { scores: expected, seasonalMaeCents: 38, rollingMaeCents: 102 })
  assert.deepEqual(backtestMonthlySpend(history), result)
  assert.deepEqual(history, original)
})

test('changing the target and every later observation preserves both target predictions', () => {
  const { scores } = backtestMonthlySpend(history)
  for (const target of scores) {
    const changed = history.map(row => row.month < target.month ? row : { ...row, cents: row.cents + 999 })
    const score = backtestMonthlySpend(changed).scores.find(row => row.month === target.month)
    assert.equal(score.seasonalCents, target.seasonalCents)
    assert.equal(score.rollingCents, target.rollingCents)
    assert.equal(score.actualCents, target.actualCents + 999)
  }
})

test('a missing period resets warm-up until twelve consecutive observations are available again', () => {
  const empty = { scores: [], seasonalMaeCents: null, rollingMaeCents: null }
  assert.deepEqual(backtestMonthlySpend(history.slice(0, 12)), empty)
  const withGap = history.filter(row => row.month !== '2041-01')
  assert.deepEqual(backtestMonthlySpend(withGap).scores.map(row => row.month), ['2042-02'])
})

test('rejects ambiguous periods, out-of-order history and invalid amounts', () => {
  const first = history[0]
  for (const month of ['2041-00', '2041-13', '2041-2']) {
    assert.throws(() => backtestMonthlySpend([{ ...first, month }]), /YYYY-MM/)
  }
  for (const rows of [[first, first], [history[1], first]]) {
    assert.throws(() => backtestMonthlySpend(rows), /strictly increase/)
  }
  for (const cents of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => backtestMonthlySpend([{ ...first, cents }]), /integer cents/)
  }
})
