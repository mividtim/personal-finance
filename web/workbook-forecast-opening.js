// The next opening independently asserts the reconstructed year-end close.
function workbookForecastOpening(snapshot) {
  const {account, year, closingMinor, nextOpeningMinor, discrepancyMinor} = snapshot
  if (discrepancyMinor !== '0' || closingMinor !== nextOpeningMinor) {
    return {error: 'Forecast opening refused. The workbook is unreconciled.'}
  }
  if (typeof closingMinor !== 'string' || !/^-?(0|[1-9][0-9]*)$/.test(closingMinor)
      || !Number.isInteger(year) || year < 1 || year >= 9999) {
    return {error: 'Forecast opening refused. The workbook boundary is invalid.'}
  }
  const cents = BigInt(closingMinor)
  if (cents < BigInt(Number.MIN_SAFE_INTEGER) || cents > BigInt(Number.MAX_SAFE_INTEGER)) {
    return {error: 'Forecast opening refused. The workbook balance exceeds the exact cents range.'}
  }
  const day = String(year + 1).padStart(4, '0') + '-01-01'
  return {day, cents: Number(cents), source: `${account} workbook · reconstructed close on ${year}-12-31`}
}

if (typeof module !== 'undefined') module.exports = {workbookForecastOpening}
