const reconcileCsv = (() => {
  const maxCents = BigInt(Number.MAX_SAFE_INTEGER)

  function parseBalance(value) {
    if (value.length > 512 || !/^[+-]?\d+\.\d{2}$/.test(value) || value.trim() !== value) return null
    const cents = BigInt(value.replace('.', ''))
    return cents < -maxCents || cents > maxCents ? null : cents
  }

  function validDate(value) {
    return /^\d{4}-\d{2}-\d{2}$/.test(value) && !value.startsWith('0000') &&
      Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value
  }

  return ({ rows = [], errors = [] }, account, opening, expected, start, end) => {
    if (errors.length) return { message: 'Reconciliation requires a CSV with no invalid rows.' }
    if (!rows.length) return { message: 'Preview a CSV with valid rows to reconcile.' }
    const matchingRows = rows.filter(row => row[2] === account)
    if (!account || !matchingRows.length) return { message: 'Choose an account from the CSV.' }
    if (!start || !end) return { message: 'Enter both statement dates.' }
    if (!validDate(start) || !validDate(end)) return { message: 'Enter valid statement dates in years 0001 through 9999.' }
    if (start > end) return { message: 'Statement start must be on or before statement end.' }
    const included = matchingRows.filter(row => row[1] >= start && row[1] <= end)
    const evidence = { account, start, end, included: included.length, excluded: rows.length - included.length }
    if (!included.length) return { ...evidence, message: 'No rows for this account in the statement period.' }
    const openingCents = parseBalance(opening)
    const expectedCents = parseBalance(expected)
    if (openingCents === null || expectedCents === null) {
      return { ...evidence, message: 'Enter both balances with exactly two decimal places and within the supported cents range.' }
    }
    const calculated = included.reduce((balance, row) => balance + BigInt(row[4]), openingCents)
    return { ...evidence, calculated, discrepancy: calculated - expectedCents }
  }
})()
