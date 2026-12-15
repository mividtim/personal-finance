function calendarDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw RangeError('Expected a YYYY-MM-DD date')
  }
  const date = new Date(value + 'T00:00:00Z')
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw RangeError('Invalid calendar date')
  }
  return date
}

function checkAmount(amount) {
  if (!Number.isSafeInteger(amount)) throw RangeError('Expected integer minor units')
}

/**
 * Expand one monthly schedule {id, start, amount, category?} over inclusive YYYY-MM-DD
 * bounds. The first possible occurrence is start. Each month uses its original
 * day or the month's last day if shorter, then returns to the original day.
 * Give each schedule a unique, persistent string id. Each output id combines
 * that id and the scheduled date, independently of the requested window.
 * overrides maps occurrence dates to replacement signed integer amounts for
 * this schedule. Only matching occurrences produce rows.
 */
function expandMonthly(schedule, from, through, overrides = {}) {
  const start = calendarDate(schedule.start)
  const lower = calendarDate(from)
  const upper = calendarDate(through)
  if (typeof schedule.id !== 'string' || !schedule.id.length) throw TypeError('Expected schedule id')
  checkAmount(schedule.amount)
  if (lower > upper) throw RangeError('Reversed forecast bounds')

  const cursor = new Date(Math.max(start, lower))
  cursor.setUTCDate(1)
  const rows = []
  while (cursor <= upper) {
    const lastDay = new Date(cursor)
    lastDay.setUTCMonth(cursor.getUTCMonth() + 1, 0)
    const day = Math.min(start.getUTCDate(), lastDay.getUTCDate())
    const date = cursor.toISOString().slice(0, 8) + String(day).padStart(2, '0')
    if (date >= schedule.start && date >= from && date <= through) {
      const amount = Object.hasOwn(overrides, date) ? overrides[date] : schedule.amount
      checkAmount(amount)
      const row = {id: schedule.id + '/' + date, date, amount, scheduled: true}
      if (Object.hasOwn(schedule, 'category')) row.category = schedule.category
      rows.push(row)
    }
    cursor.setUTCMonth(cursor.getUTCMonth() + 1)
  }
  return rows
}

if (typeof module !== 'undefined') module.exports = {expandMonthly}
else globalThis.expandMonthly = expandMonthly
