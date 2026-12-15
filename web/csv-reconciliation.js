const reconcileCsv = (() => {
  const maxCents = BigInt(Number.MAX_SAFE_INTEGER)

  function parseBalance(value) {
    if (value.length > 512 || !/^[+-]?\d+\.\d{2}$/.test(value) || value.trim() !== value) return null
    const cents = BigInt(value.replace('.', ''))
    return cents < -maxCents || cents > maxCents ? null : cents
  }

  return ({ rows = [], errors = [] }, account, opening, expected) => {
    if (errors.length) return { message: 'Reconciliation requires a CSV with no invalid rows.' }
    if (!rows.length) return { message: 'Preview a CSV with valid rows to reconcile.' }
    const matchingRows = rows.filter(row => row[2] === account)
    if (!account || !matchingRows.length) return { message: 'Choose an account from the CSV.' }
    const openingCents = parseBalance(opening)
    const expectedCents = parseBalance(expected)
    if (openingCents === null || expectedCents === null) {
      return { message: 'Enter both balances with exactly two decimal places and within the supported cents range.' }
    }
    const calculated = matchingRows.reduce((balance, row) => balance + BigInt(row[4]), openingCents)
    return { calculated, discrepancy: calculated - expectedCents }
  }
})()
