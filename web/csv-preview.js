(() => {
  const maxBytes = 64 * 1024
  const sample = [
    registerHeader,
    '2034-01-03,Orchard Checking,Demo deposit,+125.00',
    '2034-01-04,Orchard Checking,"Pie, ""pear""",-12.34',
    '2034-01-05,Orchard Savings,Demo adjustment,0.00',
    ''
  ].join('\r\n')

  const walkthroughSample = [
    registerHeader,
    '2034-02-27,Cedar Checking,Demo reimbursement,+325.00',
    '2034-02-28,Cedar Checking,Demo groceries,-105.50',
    '2034-03-01,Cedar Checking,Demo transit pass,-44.50',
    ''
  ].join('\r\n')

  const cashbookSample = [
    cashbookHeader,
    '02/27/2034,Demo reimbursement,Cedar Checking,,325',
    '02/28/2034,Demo groceries,Cedar Checking,105.50,',
    '03/01/2034,Demo transit pass,Cedar Checking,44.5,',
    ''
  ].join('\r\n')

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
  const cashbookButton = document.querySelector('#cashbook-sample')
  const layoutLabel = document.querySelector('#recognized-layout')
  const download = document.querySelector('#download')
  const result = document.querySelector('#result')
  const errorList = document.querySelector('#errors')
  const duplicateAdvisory = document.querySelector('#duplicate-advisory')
  const duplicateList = document.querySelector('#duplicate-records')
  const tableBody = document.querySelector('.table-scroll tbody')
  const tableRegion = document.querySelector('.table-scroll')
  const checkpoint = document.querySelector('#checkpoint')
  const account = document.querySelector('#account')
  const start = document.querySelector('#statement-start')
  const end = document.querySelector('#statement-end')
  const evidence = document.querySelector('#statement-evidence')
  const opening = document.querySelector('#opening')
  const expected = document.querySelector('#expected')
  const reconciliationResult = document.querySelector('#reconciliation-result')
  const report = document.querySelector('#reconciliation-report')
  const calculated = document.querySelector('#calculated')
  const discrepancy = document.querySelector('#discrepancy')
  const planChoice = document.querySelector('#csv-forecast-plan')
  planChoice.add(new Option('Choose a plan', ''))
  for (const [value, plan] of csvForecastPlans) planChoice.add(new Option(plan.label, value))
  const runForecast = document.querySelector('#run-csv-forecast')
  const forecastStatus = document.querySelector('#csv-forecast-status')
  const forecastPanel = document.querySelector('#csv-forecast')
  const forecastSource = document.querySelector('#csv-forecast-source')
  const forecastWindow = document.querySelector('#csv-forecast-window')
  const forecastOpening = document.querySelector('#csv-forecast-opening')
  const forecastEnding = document.querySelector('#csv-forecast-ending')
  const forecastIgnored = document.querySelector('#csv-forecast-ignored')
  const ignoredEntries = document.querySelector('#csv-forecast-ignored-entries')
  const forecastLow = document.querySelector('#csv-forecast-low')
  const forecastRows = document.querySelector('#csv-forecast-rows')
  const clearForecast = document.querySelector('#clear-csv-forecast')
  let parsed = {}
  let selection = 0

  function resetForecast() {
    forecastPanel.hidden = true
    for (const field of [forecastSource, forecastWindow, forecastOpening, forecastLow, forecastEnding, forecastIgnored]) {
      field.textContent = ''
    }
    ignoredEntries.replaceChildren()
    forecastRows.replaceChildren()
  }

  function renderReconciliation() {
    planChoice.value = ''
    renderForecastControls()
  }

  function renderForecastControls() {
    resetForecast()
    const outcome = reconcileCsv(parsed, account.value, opening.value, expected.value, start.value, end.value)
    evidence.hidden = outcome.included === undefined
    evidence.textContent = evidence.hidden ? '' : outcome.account + ' · ' +
      outcome.start + ' through ' + outcome.end + ' (inclusive) · ' +
      outcome.included + ' included, ' + outcome.excluded + ' excluded (outside account or period).'
    report.hidden = Boolean(outcome.message)
    reconciliationResult.textContent = outcome.message ||
      (outcome.discrepancy === 0n ? 'Balances match.' : 'Balances differ.')
    calculated.textContent = outcome.calculated?.toString() ?? ''
    discrepancy.textContent = outcome.discrepancy === undefined ? '' :
      (outcome.discrepancy > 0n ? '+' : '') + outcome.discrepancy
    const { error } = csvForecastOpening(parsed.rows ?? [], account.value, outcome)
    planChoice.disabled = Boolean(error)
    runForecast.hidden = Boolean(error) || !csvForecastPlans.has(planChoice.value)
    forecastStatus.textContent = error || 'Reconciled closing is ready to use. Choose a bundled fictional plan.'
  }

  planChoice.addEventListener('change', renderForecastControls)

  runForecast.addEventListener('click', () => {
    const outcome = reconcileCsv(parsed, account.value, opening.value, expected.value, start.value, end.value)
    const candidate = csvForecastOpening(parsed.rows ?? [], account.value, outcome)
    const forecast = candidate.error ? candidate : csvForecast(candidate, planChoice.value)
    resetForecast()
    if (forecast.error) {
      runForecast.hidden = true
      forecastStatus.textContent = forecast.error
      return
    }
    const { day, anchor, through, cents, plan, rows, minimum, ending, ignored } = forecast
    forecastSource.textContent = plan + ' · Reconciled fictional CSV · ' + account.value + ' · Close on ' + day
    forecastWindow.textContent = 'Includes ' + anchor + ' through ' + through +
      ' (both dates included). Earlier and later plan dates are ignored.'
    forecastOpening.textContent = 'Forecast opening · ' + formatExactUsdCents(cents)
    forecastLow.textContent = 'Forecast low · ' + formatExactUsdCents(minimum)
    forecastEnding.textContent = 'Forecast ending · ' + formatExactUsdCents(ending)
    forecastIgnored.textContent = ignored.length ? 'Ignored plan entries' : 'No plan entries outside the horizon.'
    for (const { date, memo, amount } of ignored) {
      const item = document.createElement('li')
      item.textContent = date + ' · ' + memo + ' · ' + formatExactUsdCents(amount)
      ignoredEntries.append(item)
    }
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
    renderForecastControls()
    forecastStatus.textContent = 'Isolated forecast cleared.'
    runForecast.focus()
  })

  function clearCheckpointBalances() {
    opening.value = ''
    expected.value = ''
    renderReconciliation()
  }
  account.addEventListener('change', clearCheckpointBalances)
  start.addEventListener('input', clearCheckpointBalances)
  end.addEventListener('input', clearCheckpointBalances)
  opening.addEventListener('input', renderReconciliation)
  expected.addEventListener('input', renderReconciliation)

  function render({ message, layout, rows = [], errors = [] }, [startDate, endDate] = ['', '']) {
    layoutLabel.textContent = layout ? layout + ' layout recognized.' : ''
    layoutLabel.hidden = !layout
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
    start.value = startDate
    end.value = endDate
    clearCheckpointBalances()
  }

  function showSample(text, period) {
    selection += 1
    render(previewCsv(text), period)
  }

  sampleButton.addEventListener('click', () => showSample(sample, ['2034-01-03', '2034-01-05']))
  const walkthroughPeriod = ['2034-02-27', '2034-03-01']
  walkthroughButton.addEventListener('click', () => showSample(walkthroughSample, walkthroughPeriod))

  cashbookButton.addEventListener('click', () => showSample(cashbookSample, walkthroughPeriod))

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
    if (current === selection) render(previewCsv(text))
  })

  download.href = URL.createObjectURL(new Blob([sample], { type: 'text/csv;charset=utf-8' }))
  download.hidden = false
  input.disabled = false
  sampleButton.disabled = false
  walkthroughButton.disabled = false
  cashbookButton.disabled = false
})()
