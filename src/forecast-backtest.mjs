function monthIndex(month) {
  if (typeof month !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || month.length !== 7) {
    throw new RangeError('month must be YYYY-MM')
  }
  return Number(month.slice(0, 4)) * 12 + Number(month.slice(5)) - 1
}

// Walk forward one observed month at a time. A gap restarts the 12-month
// warm-up for both models. Missing months are never filled or scored.
export function backtestMonthlySpend(history) {
  let prior = []
  let previousMonth = -Infinity
  const scores = []
  let seasonalTotal = 0
  let rollingTotal = 0

  for (const { month, cents } of history) {
    const index = monthIndex(month)
    if (index <= previousMonth) throw new RangeError('months must strictly increase')
    if (!Number.isSafeInteger(cents) || cents < 0) throw new RangeError('expected nonnegative integer cents')
    if (index !== previousMonth + 1) prior = []

    if (prior.length === 12) {
      const seasonalCents = prior[0]
      const rollingCents = prior.slice(-3).sort((a, b) => a - b)[1]
      const seasonalAbsoluteError = Math.abs(cents - seasonalCents)
      const rollingAbsoluteError = Math.abs(cents - rollingCents)
      seasonalTotal += seasonalAbsoluteError
      rollingTotal += rollingAbsoluteError
      if (!Number.isSafeInteger(seasonalTotal) || !Number.isSafeInteger(rollingTotal)) {
        throw new RangeError('total absolute error exceeds safe integer cents')
      }
      scores.push({ month, actualCents: cents, seasonalCents, rollingCents, seasonalAbsoluteError, rollingAbsoluteError })
      prior.shift()
    }
    prior.push(cents)
    previousMonth = index
  }

  return {
    scores,
    seasonalMaeCents: scores.length ? seasonalTotal / scores.length : null,
    rollingMaeCents: scores.length ? rollingTotal / scores.length : null
  }
}
