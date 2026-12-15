// Classic browser script. Pass a PER-25 readForecast result and a dedicated host.
function renderForecastSnapshot(host, forecast) {
  const doc = host.ownerDocument
  function element(tag, text) {
    const node = doc.createElement(tag)
    if (text !== undefined) node.textContent = text
    return node
  }

  function dollars(cents, signed = false) {
    // Split integer digits so even the largest safe cent value stays exact.
    const digits = String(Math.abs(cents)).padStart(3, '0')
    const whole = BigInt(digits.slice(0, -2)).toLocaleString('en-US')
    const sign = cents < 0 ? '-' : signed && cents > 0 ? '+' : ''
    return sign + '$' + whole + '.' + digits.slice(-2)
  }

  const summary = element('dl')
  for (const [label, value] of [
    ['Minimum', dollars(forecast.minimum)],
    ['Reserve margin', dollars(forecast.margin, true)],
    ['Status', forecast.status]
  ]) {
    summary.append(element('dt', label), element('dd', value))
  }

  const table = element('table')
  table.createCaption().textContent = 'Balances through ' + forecast.through
  const header = table.createTHead().insertRow()
  for (const label of ['Date', 'Balance']) {
    const column = element('th', label)
    column.scope = 'col'
    header.append(column)
  }
  const body = table.createTBody()
  for (const row of forecast.rows) {
    body.insertRow().append(element('td', row.date), element('td', dollars(row.balance)))
  }
  host.replaceChildren(summary, table)
}
