// All money values are integer cents. Callers supply fictional pay dates and
// amounts, including withholding, directly for each check.
function integer(value, name, minimum = 0) {
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new RangeError(name + ' must be a safe integer >= ' + minimum)
  }
}

function payYear(date) {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new RangeError('pay date must use YYYY-MM-DD')
  }
  const parsed = new Date(date + 'T00:00:00Z')
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    throw new RangeError('invalid calendar date')
  }
  return date.slice(0, 4)
}

// Floor each weighted share, then award leftover cents by descending
// fractional remainder. Earlier destinations win exact ties.
function splitDeposit(netCents, weights, totalWeight) {
  const shares = weights.map((weight, index) => {
    const product = BigInt(netCents) * BigInt(weight)
    return { index, cents: Number(product / totalWeight), remainder: product % totalWeight }
  })
  const deposits = shares.map(share => share.cents)
  const leftover = netCents - deposits.reduce((sum, cents) => sum + cents, 0)
  shares.sort((a, b) => {
    if (a.remainder === b.remainder) return a.index - b.index
    return a.remainder > b.remainder ? -1 : 1
  })
  for (let i = 0; i < leftover; i++) deposits[shares[i].index]++
  return deposits
}

// Project a complete synthetic schedule from zero opening contributions.
// Supply one check per date in chronological order. Deposit positions match
// splitWeights. Only the employee contribution counts toward annualCapCents.
export function projectPayroll(schedule, annualCapCents, splitWeights) {
  integer(annualCapCents, 'annualCapCents')
  if (!Array.isArray(schedule)) throw new TypeError('schedule must be an array')
  if (!Array.isArray(splitWeights) || !splitWeights.length) {
    throw new TypeError('supply at least one deposit weight')
  }
  let totalWeight = 0n
  for (const weight of splitWeights) {
    integer(weight, 'deposit weight', 1)
    totalWeight += BigInt(weight)
  }

  const checks = []
  let previousDate = ''
  let ytdContributionCents = 0
  for (const pay of schedule) {
    const { date, grossCents, deductionCents, withholdingCents, requestedContributionCents } = pay
    const year = payYear(date)
    if (date <= previousDate) throw new RangeError('pay dates must increase')
    if (year !== previousDate.slice(0, 4)) ytdContributionCents = 0
    previousDate = date

    integer(grossCents, 'grossCents')
    integer(deductionCents, 'deductionCents')
    integer(withholdingCents, 'withholdingCents')
    integer(requestedContributionCents, 'requestedContributionCents')
    const contributionCents = Math.min(requestedContributionCents, annualCapCents - ytdContributionCents)
    const netCents = grossCents - deductionCents - withholdingCents - contributionCents
    if (netCents < 0) throw new RangeError('payroll deductions exceed gross pay')
    ytdContributionCents += contributionCents
    checks.push({
      date, grossCents, deductionCents, withholdingCents, requestedContributionCents,
      contributionCents, ytdContributionCents, netCents,
      deposits: splitDeposit(netCents, splitWeights, totalWeight)
    })
  }
  return checks
}
