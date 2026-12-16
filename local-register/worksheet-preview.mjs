import { previewPlannedChecking } from '../src/planned-checking-preview.ts'

const cutoff = '2034-12-30'
const account = 'Paper Harbor Checking'
const scope = {
  layout: 'paper-harbor-schedule-v1', sheet: 'Paper Harbor Schedule',
  rows: [
    ['2034-12-30', account, 'Completed toy order', '-3.00', 'planned'],
    ['2034-12-31', account, '<Paper dock>', '-50.03', 'planned'],
    ['2034-12-31', account, 'Posted craft supplies', '-9.00', 'posted'],
    ['2035-01-01', account, 'Model sale', '25.04', 'planned'],
    ['2035-01-02', account, 'Unconfirmed toy order', '-2.00', 'ambiguous'],
  ],
}

const cedar = {
  cutoff: '2034-03-01',
  balance: '255000',
  scope: {
    layout: 'cedar-worksheet-v1', sheet: 'Cedar Worksheet',
    rows: [
      ['2034-03-01', 'Cedar Checking', 'Completed Cedar order', '-4.00', 'planned'],
      ['2034-03-02', 'Cedar Checking', 'Cedar planned supplies', '-12.34', 'planned'],
      ['2034-03-02', 'Cedar Checking', 'Cedar posted materials', '-7.89', 'posted'],
      ['2034-03-03', 'Cedar Checking', 'Cedar planned refund', '+5.67', 'planned'],
      ['2034-03-03', 'Cedar Checking', 'Unconfirmed Cedar order', '-2.10', 'ambiguous'],
    ],
  },
}

export function worksheetPreview(close, end, allowCedar = false) {
  const fixture = allowCedar && close.date === cedar.cutoff && close.balance === cedar.balance
    ? cedar : close.date === cutoff ? {cutoff, scope} : null
  if (!fixture) return {cutoff, refusal:'The worksheet cutoff does not match the applied close.'}
  return previewFixture(fixture, end)
}

function previewFixture({cutoff, scope}, end) {
  const name = scope.sheet
  const result = previewPlannedChecking(scope, cutoff)
  if (!result.ok || !result.staged.length ||
      result.staged.some(entry => entry.date <= cutoff || entry.date > end)) {
    return {cutoff, name, refusal:'The worksheet must stage payments entirely within the applied date range.'}
  }
  return {cutoff, name, excluded:result.notStaged.length, staged:result.staged.map(entry => ({
    date:entry.date, description:entry.description, delta:entry.amountMinor.toString()
  }))}
}
