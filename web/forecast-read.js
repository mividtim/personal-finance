// Load after ledger.js as a classic browser script, or import from Node.
const registerProjection = typeof module === 'undefined' ? project : require('./ledger.js')

/**
 * Read a forecast for one supplied register snapshot. Opening is the balance
 * before all entries. Each entry supplies a date and a signed amount in cents.
 * Through is an inclusive YYYY-MM-DD horizon. Same-day entries keep input order.
 * Supply already-expanded occurrences and an explicit nonnegative reserve.
 *
 * Minimum includes opening and each in-horizon balance. Margin is minimum
 * minus reserve. Negative minimum means Overdraft, a nonnegative minimum
 * below reserve means Below reserve, and meeting reserve means On target.
 */
function readForecast({opening, entries, through, reserve}) {
  function date(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      throw RangeError('Expected a YYYY-MM-DD date')
    }
    const instant = new Date(value + 'T00:00:00Z')
    if (!Number.isFinite(instant.getTime()) || instant.toISOString().slice(0, 10) !== value) {
      throw RangeError('Invalid calendar date')
    }
    return value
  }

  function cents(value) {
    if (!Number.isSafeInteger(value)) throw RangeError('Expected safe integer cents')
    return value === 0 ? 0 : value
  }

  date(through)
  opening = cents(opening)
  reserve = cents(reserve)
  if (reserve < 0) throw RangeError('Reserve must be nonnegative')
  if (!Array.isArray(entries)) throw TypeError('Expected register entries')
  const movements = Array.from(entries, entry => ({date: date(entry.date), amount: cents(entry.amount)}))
  const {rows, minimum, margin, status} = registerProjection(opening, movements, through, reserve)
  return {through, opening, reserve, rows, minimum, margin: cents(margin), status}
}

if (typeof module !== 'undefined') module.exports = {readForecast}
