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

export function worksheetPreview(close, end) {
  if (close !== cutoff) return {cutoff, refusal:'The worksheet cutoff does not match the applied close.'}
  const result = previewPlannedChecking(scope, cutoff)
  if (!result.ok || !result.staged.length ||
      result.staged.some(entry => entry.date <= cutoff || entry.date > end)) {
    return {cutoff, refusal:'The worksheet must stage payments entirely within the applied date range.'}
  }
  return {cutoff, excluded:result.notStaged.length, staged:result.staged.map(entry => ({
    date:entry.date, description:entry.description, delta:entry.amountMinor.toString()
  }))}
}
