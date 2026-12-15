(() => {
  const maxBytes = 64 * 1024
  const maxRows = 400
  const maxCell = 512
  const maxCents = BigInt(Number.MAX_SAFE_INTEGER)
  const header = ['date', 'account', 'description', 'amount']
  const sample = [
    header.join(','),
    '2034-01-03,Orchard Checking,Demo deposit,+125.00',
    '2034-01-04,Orchard Checking,"Pie, ""pear""",-12.34',
    '2034-01-05,Orchard Savings,Demo adjustment,0.00',
    ''
  ].join('\r\n')

  const walkthroughSample = [
    header.join(','),
    '2034-02-27,Cedar Checking,Demo reimbursement,+325.00',
    '2034-02-28,Cedar Checking,Demo groceries,-105.50',
    '2034-03-01,Cedar Checking,Demo transit pass,-44.50',
    ''
  ].join('\r\n')

  function readRecords(text) {
    const records = []
    let cells = []
    let value = ''
    let state = 'start'
    let error = ''

    function append(character) {
      if (value.length < maxCell) value += character
      else error ||= 'A cell exceeds 512 UTF-16 code units.'
    }

    function endCell() {
      if (cells.length < header.length) cells.push(value)
      else error ||= 'Expected exactly four cells.'
      value = ''
      state = 'start'
    }

    function endRecord() {
      endCell()
      records.push({ cells, error })
      cells = []
      error = ''
    }

    for (let index = 0; index < text.length; index += 1) {
      const character = text[index]
      if (state === 'quoted') {
        if (character === '"') {
          if (text[index + 1] === '"') {
            append('"')
            index += 1
          } else state = 'closed'
        } else append(character)
      } else if (character === '\r' || character === '\n') {
        if (character === '\r' && text[index + 1] === '\n') index += 1
        endRecord()
        if (records.length > maxRows + 1) break
      } else if (state !== 'invalid') {
        if (character === ',') endCell()
        else if (state === 'start' && character === '"') state = 'quoted'
        else if (state === 'closed' || character === '"') {
          error ||= 'Invalid CSV quoting.'
          state = 'invalid'
        } else {
          state = 'plain'
          append(character)
        }
      }
    }

    if (state === 'quoted') error ||= 'Unclosed quoted cell.'
    if (state !== 'start' || cells.length) endRecord()
    return records
  }

  function preview(text) {
    const [first, ...records] = readRecords(text)
    if (!first || first.error || header.some((name, index) => first.cells[index] !== name)) {
      return { message: 'Record 1: expected the exact header date,account,description,amount.' }
    }
    if (records.length > maxRows) return { message: 'File exceeds the 400-data-record limit.' }

    const rows = []
    const errors = []
    records.forEach(({ cells, error }, index) => {
      const record = index + 2
      const [date, account, description, amount] = cells
      if (!error && cells.length !== header.length) error = 'Expected exactly four cells.'
      if (!error && (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date.startsWith('0000') ||
          !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date)) {
        error = 'Use a valid calendar date in YYYY-MM-DD format.'
      }
      if (!error && (!account.trim() || !description.trim())) error = 'Account and description are required.'
      let cents
      if (!error) {
        if (!/^[+-]?\d+\.\d{2}$/.test(amount) || amount.trim() !== amount) {
          error = 'Use a signed or unsigned amount with exactly two decimal places.'
        } else {
          cents = BigInt(amount.replace('.', ''))
          if (cents < -maxCents || cents > maxCents) error = 'Amount is outside the supported cents range.'
        }
      }
      if (error) errors.push('Record ' + record + ': ' + error)
      else rows.push([record, date, account, description, cents.toString()])
    })
    return { message: rows.length + ' valid, ' + errors.length + ' invalid.', rows, errors }
  }

  function duplicateRecords(rows) {
    const groups = new Map()
    for (const [record, date, account, description, cents] of rows) {
      const key = JSON.stringify([date, account, description, cents])
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key).push(record)
    }
    return [...groups.values()].filter(records => records.length > 1)
  }

  const input = document.querySelector('#file')
  const sampleButton = document.querySelector('#sample')
  const walkthroughButton = document.querySelector('#walkthrough-sample')
  const download = document.querySelector('#download')
  const result = document.querySelector('#result')
  const errorList = document.querySelector('#errors')
  const duplicateAdvisory = document.querySelector('#duplicate-advisory')
  const duplicateList = document.querySelector('#duplicate-records')
  const tableBody = document.querySelector('.table-scroll tbody')
  const tableRegion = document.querySelector('.table-scroll')
  const checkpoint = document.querySelector('#checkpoint')
  const account = document.querySelector('#account')
  const opening = document.querySelector('#opening')
  const expected = document.querySelector('#expected')
  const reconciliationResult = document.querySelector('#reconciliation-result')
  const report = document.querySelector('#reconciliation-report')
  const calculated = document.querySelector('#calculated')
  const discrepancy = document.querySelector('#discrepancy')
  const runForecast = document.querySelector('#run-csv-forecast')
  const forecastStatus = document.querySelector('#csv-forecast-status')
  const forecastPanel = document.querySelector('#csv-forecast')
  const forecastSource = document.querySelector('#csv-forecast-source')
  const forecastLow = document.querySelector('#csv-forecast-low')
  const forecastRows = document.querySelector('#csv-forecast-rows')
  const clearForecast = document.querySelector('#clear-csv-forecast')
  let parsed = {}
  let selection = 0

  function resetForecast() {
    forecastPanel.hidden = true
    forecastSource.textContent = ''
    forecastLow.textContent = ''
    forecastRows.replaceChildren()
  }

  function renderReconciliation() {
    resetForecast()
    const outcome = reconcileCsv(parsed, account.value, opening.value, expected.value)
    report.hidden = Boolean(outcome.message)
    reconciliationResult.textContent = outcome.message ||
      (outcome.discrepancy === 0n ? 'Balances match.' : 'Balances differ.')
    calculated.textContent = outcome.calculated?.toString() ?? ''
    discrepancy.textContent = outcome.discrepancy === undefined ? '' :
      (outcome.discrepancy > 0n ? '+' : '') + outcome.discrepancy
    const { error } = csvForecastOpening(parsed.rows ?? [], account.value, outcome)
    runForecast.hidden = Boolean(error)
    forecastStatus.textContent = error || 'Reconciled closing is ready to use.'
  }

  runForecast.addEventListener('click', () => {
    const outcome = reconcileCsv(parsed, account.value, opening.value, expected.value)
    const candidate = csvForecastOpening(parsed.rows ?? [], account.value, outcome)
    const forecast = candidate.error ? candidate : csvForecast(candidate)
    resetForecast()
    if (forecast.error) {
      runForecast.hidden = true
      forecastStatus.textContent = forecast.error
      return
    }
    const { day, through, cents, rows, minimum } = forecast
    forecastSource.textContent = 'Source · Reconciled fictional CSV · ' + account.value +
      ' · Close on ' + day + ' · Horizon through ' + through
    forecastLow.textContent = 'Forecast low · ' + formatExactUsdCents(minimum)
    for (const { date, memo, amount, balance } of [
      { date: day, memo: 'Reconciled opening', balance: cents }, ...rows
    ]) {
      const row = forecastRows.insertRow()
      row.insertCell().textContent = date
      row.insertCell().textContent = memo
      row.insertCell().textContent = amount === undefined ? '—' : formatExactUsdCents(amount)
      row.insertCell().textContent = formatExactUsdCents(balance)
    }
    forecastPanel.hidden = false
    runForecast.hidden = true
    forecastStatus.textContent = 'Showing the isolated forecast.'
    clearForecast.focus()
  })

  document.querySelector('#return-to-demo').addEventListener('click', renderReconciliation)

  clearForecast.addEventListener('click', () => {
    renderReconciliation()
    forecastStatus.textContent = 'Isolated forecast cleared.'
    runForecast.focus()
  })

  account.addEventListener('change', () => {
    opening.value = ''
    expected.value = ''
    renderReconciliation()
  })
  opening.addEventListener('input', renderReconciliation)
  expected.addEventListener('input', renderReconciliation)

  function render({ message, rows = [], errors = [] }) {
    result.textContent = message
    errorList.replaceChildren(...errors.map(error => {
      const item = document.createElement('li')
      item.textContent = error
      return item
    }))
    errorList.hidden = errors.length === 0
    const duplicates = duplicateRecords(rows)
    duplicateList.replaceChildren(...duplicates.map(records => {
      const item = document.createElement('li')
      item.textContent = 'Records ' + records.join(', ')
      return item
    }))
    duplicateAdvisory.hidden = duplicates.length === 0
    tableBody.replaceChildren(...rows.map(row => {
      const tr = document.createElement('tr')
      for (const value of row) tr.insertCell().textContent = value
      return tr
    }))
    tableRegion.hidden = rows.length === 0
    parsed = { rows, errors }
    checkpoint.disabled = errors.length > 0 || rows.length === 0
    account.replaceChildren()
    account.add(new Option('Choose an account', ''))
    if (!checkpoint.disabled) {
      for (const name of new Set(rows.map(row => row[2]))) account.add(new Option(name, name))
    }
    opening.value = ''
    expected.value = ''
    renderReconciliation()
  }

  function showSample(text) {
    selection += 1
    render(preview(text))
  }

  sampleButton.addEventListener('click', () => showSample(sample))
  walkthroughButton.addEventListener('click', () => showSample(walkthroughSample))

  input.addEventListener('change', async () => {
    const file = input.files[0]
    input.value = ''
    if (!file) return
    const current = ++selection
    if (file.size > maxBytes) {
      render({ message: 'File exceeds the 64 KiB limit.' })
      return
    }
    render({ message: 'Reading fictional CSV…' })
    let text
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer())
    } catch {
      if (current === selection) render({ message: 'Could not read this file as UTF-8 text.' })
      return
    }
    if (current === selection) render(preview(text))
  })

  download.href = URL.createObjectURL(new Blob([sample], { type: 'text/csv;charset=utf-8' }))
  download.hidden = false
  input.disabled = false
  sampleButton.disabled = false
  walkthroughButton.disabled = false
})()
