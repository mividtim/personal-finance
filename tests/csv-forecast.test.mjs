import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { createContext, runInContext } from 'node:vm'

const context = createContext({})
for (const file of ['ledger.js', 'csv-forecast.js']) {
  runInContext(readFileSync(new URL('../web/' + file, import.meta.url), 'utf8'), context)
}
const { csvForecastOpening, csvForecast } = context

test('split plan excludes the year-10000 entry from a supported horizon', () => {
  const match = { discrepancy: 0n, calculated: 107n }
  const close = day => csvForecastOpening([[2, day, 'Demo Checking']], 'Demo Checking', { ...match, end: day })
  const forecast = csvForecast(close('9999-12-17'), 'alternate')
  assert.equal(forecast.anchor, '9999-12-18')
  assert.equal(forecast.through, '9999-12-31')
  assert.equal(Array.from(forecast.rows, row => row.date).join(','),
    '9999-12-18,9999-12-20,9999-12-24,9999-12-31')
  assert.equal(forecast.ignored[1].date, '+010000-01-01')
  assert.equal(forecast.ignored[1].amount, -4321)
  assert.equal(forecast.minimum, -48698)
  assert.equal(forecast.ending, 31312)
  assert.equal(close('9999-12-18').error, 'Forecast horizon exceeds the supported calendar range.')
})
