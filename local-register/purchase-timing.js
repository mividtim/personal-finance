// Local fictional comparison only. Inputs and hypothetical movements never leave the tab.
function purchaseTimingInput(fields, close, end) {
  const date = value => {
    if (!/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(value ?? '')) return false
    const ms = Date.parse(value + 'T00:00:00Z')
    return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value &&
      value > close && value <= end
  }
  const cents = value => {
    if (!/^\d{1,16}(\.\d{1,2})?$/.test(value ?? '')) return null
    const [whole, fraction = ''] = value.split('.')
    const amount = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'))
    return amount > 0n ? amount : null
  }
  const [earlier, later] = [fields.get('first'), fields.get('second')].sort()
  const purchase = cents(fields.get('amount'))
  if (!date(earlier) || !date(later) || earlier === later || purchase === null) return null
  const installDate = fields.get('installDate')
  const installAmount = fields.get('installment')
  if (!installDate && !installAmount) return {earlier, later, purchase, installment: null}
  const installment = cents(installAmount)
  if (!date(installDate) || installDate < later || installment === null) return null
  return {earlier, later, purchase, installment: {date: installDate, delta: -installment}}
}

function renderPurchaseTiming(table, options, opening, close, effects, reserve, projectEffects) {
  const scenario = date => {
    const ordered = [...effects, {date, delta: -options.purchase}]
    if (options.installment) ordered.push(options.installment)
    // Stable ties keep saved effects first on the same calendar day.
    ordered.sort((a, b) => a.date === b.date ? 0 : a.date < b.date ? -1 : 1)
    return projectEffects(opening, ordered, close)
  }
  const money = formatExactUsdCents
  const rows = [
    ['Baseline', projectEffects(opening, effects, close)],
    ['Earlier purchase · ' + options.earlier, scenario(options.earlier)],
    ['Later purchase · ' + options.later, scenario(options.later)],
  ]
  for (const [label, {balance, minimum, lowDate}] of rows) {
    const row = table.tBodies[0].insertRow()
    const heading = document.createElement('th')
    heading.scope = 'row'
    heading.textContent = label
    row.append(heading)
    const margin = minimum - reserve
    for (const value of [lowDate, money(minimum), (margin > 0n ? '+' : '') + money(margin), money(balance)]) {
      row.insertCell().textContent = value
    }
  }
  table.hidden = false
}
