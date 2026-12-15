import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import test from 'node:test'
import {runInNewContext} from 'node:vm'

const scripts = ['workbook-preview-snapshots.js', 'workbook-forecast-opening.js']
  .map(file => readFileSync(new URL('../web/' + file, import.meta.url), 'utf8'))
const {workbookForecastOpening, workbookPreviewSnapshots} = runInNewContext(
  scripts.join('\n') + '\n;({workbookForecastOpening, workbookPreviewSnapshots})'
)

test('the reviewed close supplies the next day opening in exact cents', () => {
  const snapshot = workbookPreviewSnapshots.forecast
  assert.deepEqual({...workbookForecastOpening(snapshot)}, {
    cents: 325007, day: '2033-01-01',
    source: 'Lantern workbook · reconstructed close on 2032-12-31'
  })
  assert.match(workbookForecastOpening({...snapshot, nextOpeningMinor: '325012'}).error, /unreconciled/)
  assert.match(workbookForecastOpening({...snapshot, discrepancyMinor: '-5'}).error, /unreconciled/)
  assert.match(workbookForecastOpening(workbookPreviewSnapshots.discrepant).error, /unreconciled/)
  assert.match(workbookForecastOpening(workbookPreviewSnapshots.balanced).error, /exact cents range/)
})

test('opening conversion checks both safe integer limits before conversion', () => {
  const snapshot = workbookPreviewSnapshots.forecast
  for (const sign of [1n, -1n]) {
    const limit = sign * BigInt(Number.MAX_SAFE_INTEGER)
    const at = value => workbookForecastOpening({
      ...snapshot, closingMinor: String(value), nextOpeningMinor: String(value)
    })
    assert.equal(at(limit).cents, Number(limit))
    assert.match(at(limit + sign).error, /exact cents range/)
    assert.match(at(limit + 2n * sign).error, /exact cents range/)
  }
})
