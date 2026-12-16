// Synthetic CLI harness: node --test tests/planned-checking-preview.test.mjs
import assert from 'node:assert/strict'
import test from 'node:test'
import { previewPlannedChecking } from '../src/planned-checking-preview.ts'

const sheet = 'Paper Harbor Schedule'
const account = 'Paper Harbor Checking'
const cutoff = '2034-03-01'
const scope = (...rows) => Object.freeze({
  layout: 'paper-harbor-schedule-v1', sheet, rows: Object.freeze(rows.map(Object.freeze))
})
const row = (date, description, amount, marker, name = account) => [date, name, description, amount, marker]
const source = row => ({ sheet, row })

test('planned checking: exact cents, inclusive cutoff, explicit markers, same-day source order, readonly replay', () => {
  const input = scope(
    row('2034-03-03', 'Paper buoy', '-0.01', 'planned'),
    row('2034-03-02', 'Toy dock', '-90071992547409.93', 'planned'),
    row(cutoff, 'Toy rope', '-8.00', 'planned'),
    row('2034-03-02', 'Model repair', '3.5', 'planned'),
    row('2034-02-28', 'Paper oar', '-5', 'planned'),
    row('2034-03-02', 'Toy spool', '-4', 'posted'),
    row('2034-03-02', 'Undecided craft', '-6', 'ambiguous'),
    row('2034-03-02', 'Unmarked sketch', '-2', ''),
    row('2034-02-27', 'Posted sketch', '-17', 'posted')
  )
  const before = structuredClone(input)
  const expected = {
    ok: true,
    staged: [
      { date: '2034-03-02', amountMinor: -9007199254740993n, account, description: 'Toy dock', source: source(3) },
      { date: '2034-03-02', amountMinor: 350n, account, description: 'Model repair', source: source(5) },
      { date: '2034-03-03', amountMinor: -1n, account, description: 'Paper buoy', source: source(2) }
    ],
    notStaged: [
      { source: source(10), reason: 'posted' },
      { source: source(6), reason: 'completed-period' },
      { source: source(4), reason: 'completed-period' },
      { source: source(7), reason: 'posted' },
      { source: source(8), reason: 'ambiguous' },
      { source: source(9), reason: 'ambiguous' }
    ]
  }
  const result = previewPlannedChecking(input, cutoff)
  assert.deepEqual(result, expected)
  result.staged[0].source.row = 999
  assert.deepEqual(previewPlannedChecking(input, cutoff), expected)
  assert.deepEqual(input, before)
})

test('planned checking: duplicate normalized transactions refuse entire batch, even with conflicting markers', () => {
  const result = previewPlannedChecking(scope(
    row('2034-03-02', 'Toy invoice', '-9.5', 'planned'),
    row('2034-03-02', ' Toy invoice ', '-9.50', 'posted'),
    row('2034-03-03', 'Paper buoy', '-1', 'planned')
  ), cutoff)
  assert.deepEqual(result, {
    ok: false, staged: [],
    diagnostics: [{ row: 3, field: 'duplicate', message: 'Review the duplicate transaction on row 2.' }]
  })
})

test('planned checking: malformed fields and foreign scope refuse without echoing source values', () => {
  const result = previewPlannedChecking(scope(
    row('2034-02-30', 'DESCRIPTION_CANARY', 'AMOUNT_CANARY', 'MARKER_CANARY'),
    row('2034-03-04', 'DESCRIPTION_CANARY', '-10', 'planned', 'ACCOUNT_CANARY'),
    ['INCOMPLETE_CANARY'],
    row('2034-03-04', 'valid but must not leak', '-1', 'planned')
  ), cutoff)
  assert.equal(result.ok, false)
  assert.deepEqual(result.staged, [])
  assert.deepEqual(result.diagnostics.map(({row, field}) => [row, field]),
    [[2, 'amount'], [2, 'date'], [2, 'marker'], [3, 'account'], [4, 'columns']])
  assert.doesNotMatch(JSON.stringify(result), /CANARY|valid but must not leak/)
  for (const badScope of [null, { ...scope(), sheet: 'SHEET_CANARY' },
    { ...scope(), layout: 'LAYOUT_CANARY' }, { ...scope(), rows: 'ROWS_CANARY' }]) {
    const refusal = previewPlannedChecking(badScope, cutoff)
    assert.equal(refusal.ok, false)
    assert.deepEqual(refusal.staged, [])
    assert.equal(refusal.diagnostics[0].field, 'scope')
    assert.doesNotMatch(JSON.stringify(refusal), /CANARY/)
  }
  for (const invalidCutoff of [null, '2034-02-29', '2034-03-01\n', '0000-03-01', 'CUTOFF_CANARY']) {
    const refusal = previewPlannedChecking(scope(), invalidCutoff)
    assert.equal(refusal.ok, false)
    assert.equal(refusal.diagnostics[0].field, 'completedThrough')
    assert.doesNotMatch(JSON.stringify(refusal), /CANARY/)
  }
})
