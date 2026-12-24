const scopedUi = globalThis.scopedRegisterUi
const uiScope = scopedUi?.scope
const fixtureAccount = document.documentElement.dataset.fixtureScope
const registerAvailable = !!uiScope || !!fixtureAccount

const form = document.querySelector('#entry')
const editOnly = form.hasAttribute('data-edit-only')
const save = document.querySelector('#save')
const cancel = document.querySelector('#cancel')
const statusLine = document.querySelector('#status')
const table = document.querySelector('#entries')
const cancellationRehearsal = table.hasAttribute('data-cancellation-rehearsal')
const checkIntentRehearsal = table.hasAttribute('data-check-intent-rehearsal')
const monthlySkipRehearsal = table.hasAttribute('data-monthly-skip-rehearsal')
const summary = document.querySelector('#forecast')
const openingForm = document.querySelector('#opening-form')
const openingChoice = document.querySelector('#opening-choice')
const applyOpening = document.querySelector('#apply-opening')
const scopeNote = document.querySelector('#forecast-scope')
const openingStatus = document.querySelector('#opening-status')
const checkDetails = document.querySelector('#check-details')
const checkList = document.querySelector('#check-list')
const rangeForm = document.querySelector('#forecast-range')
const signedRange = rangeForm?.hasAttribute('data-signed-range')
const worksheetPanel = document.querySelector('#worksheet-preview')
const worksheetButton = worksheetPanel?.querySelector('button')
const worksheetStatus = worksheetPanel?.querySelector('output')
const worksheetRows = worksheetPanel?.querySelector('ul')
const worksheetTable = worksheetPanel?.querySelector('table')
const payoffPanel = document.querySelector('#card-payoff')
const payoffOptIn = payoffPanel?.querySelector('input')
const payoffOutput = payoffPanel?.querySelector('output')
const payoffRows = payoffPanel?.querySelector('ul')
let payoffGeneration = 0
function clearPayoff() {
  payoffGeneration++
  payoffRows?.replaceChildren()
  if (payoffOutput) payoffOutput.textContent = ''
}
if (payoffOptIn) {
  payoffOptIn.checked = false
  payoffOptIn.onchange = () => refresh().catch(() => clearForecast('Opening could not be checked. Apply opening again to retry.'))
}
function renderPayoff(value) {
  if (!value) {
    payoffOutput.textContent = 'Card payoff comparison unavailable for this approved cutoff.'
    return
  }
  const money = cents => formatExactUsdCents(BigInt(cents))
  const lines = [
    'Booked ' + value.bookedDate + ': ' + money(value.bookedDelta) + ' already included in checking; not deducted again.',
    'Approved checking at ' + value.cutoff + ': ' + money(value.opening) +
      ' · Separate card liability: ' + money(value.openingDebt),
    ...(value.planned ? ['Projected only ' + value.planned.date + ': ' + money(value.planned.delta) + ' from checking.'] : []),
    'Payment-only comparison at ' + value.through + ': checking ' + money(value.projectedCash) +
      ' · Separate projected card liability: ' + money(value.projectedDebt),
  ]
  for (const text of lines) {
    const row = document.createElement('li')
    row.textContent = text
    payoffRows.append(row)
  }
}
let rangeApplied = false
const purchasePanel = document.querySelector('#purchase-timing')
const purchaseForm = purchasePanel?.querySelector('form')
const purchaseFields = purchaseForm?.querySelector('fieldset')
const purchaseOutput = purchasePanel?.querySelector('output')
const purchaseResults = purchasePanel?.querySelector('table')
const defaultReserve = registerAvailable ? BigInt(uiScope?.reserveCents ?? purchasePanel?.dataset.reserve ?? '50000') : null
if (uiScope) {
  document.querySelector('h1').textContent = uiScope.displayLabel
  document.querySelector('#default-horizon').textContent = 'USD · Reserve ' + formatExactUsdCents(defaultReserve)
  if (uiScope.edit) {
    form.elements.amount.pattern = '-?[0-9]{1,17}(\\.[0-9]{1,2})?'
    form.elements.date.min = uiScope.edit.firstDay
    form.elements.date.max = uiScope.edit.lastDay
  }
}
let purchaseGeneration = 0
function clearPurchaseResults() {
  if (!purchasePanel) return
  purchaseOutput.textContent = ''
  purchaseResults.tBodies[0].replaceChildren()
  purchaseResults.hidden = true
}
function clearPurchaseTiming(resetInputs = false) {
  if (!purchasePanel) return
  purchaseGeneration++
  clearPurchaseResults()
  purchaseFields.disabled = true
  if (resetInputs) purchaseForm.reset()
}
purchaseForm?.addEventListener('input', clearPurchaseResults)
purchaseForm?.addEventListener('submit', event => {
  event.preventDefault()
  if (purchaseFields.disabled || !rangeApplied || !hasRange()) return
  clearPurchaseResults()
  const options = purchaseTimingInput(new FormData(purchaseForm), selected, params.get('end'))
  if (!options) {
    purchaseOutput.textContent = 'Enter two distinct dates after the close and within the forecast. Use positive dollar amounts with no more than two decimal places. An installment needs both an amount and a date on or after both purchase dates.'
    return
  }
  refresh(false, options).catch(() => clearForecast('Opening could not be checked. Apply opening again to retry.'))
})
function clearWorksheet() {
  if (!worksheetPanel) return
  worksheetButton.disabled = true
  worksheetPanel.querySelector('h2').textContent = 'Fictional worksheet'
  worksheetStatus.textContent = ''
  worksheetRows.replaceChildren()
  worksheetTable.tBodies[0].replaceChildren()
  worksheetTable.hidden = true
}
function invalidateWorksheet() {
  clearPurchaseTiming(true)
  clearPayoff()
  if (monthlySkipRehearsal) for (const button of table.querySelectorAll('[data-monthly-occurrence] button')) {
    button.disabled = true
  }
  rangeApplied = false
  clearWorksheet()
}
rangeForm?.addEventListener('input', invalidateWorksheet)
openingChoice.addEventListener('change', invalidateWorksheet)
if (worksheetButton) worksheetButton.onclick = () => {
  if (!rangeApplied || worksheetButton.disabled) return
  refresh(true).catch(() => clearForecast('Opening could not be checked. Apply opening again to retry.'))
}
const savedCloseChoice = document.querySelector('#saved-close-picker select')
const savedCloseStatus = document.querySelector('#saved-close-picker [role="status"]')
if (savedCloseChoice) {
  savedCloseChoice.onchange = () => {
    invalidateWorksheet()
    if (savedCloseChoice.value) rangeForm.elements.close.value = savedCloseChoice.value
  }
  rangeForm.elements.close.addEventListener('input', () => syncSavedClose())
}
function syncSavedClose() {
  const date = rangeForm.elements.close.value
  savedCloseChoice.value = Array.from(savedCloseChoice.options).some(option => option.value === date) ? date : ''
}
async function refreshSavedCloses() {
  if (!savedCloseChoice) return
  savedCloseChoice.replaceChildren(new Option('Choose a saved close', ''))
  try {
    const response = await fetch('/saved-statement-closes')
    if (!response.ok) throw new Error()
    const closes = scopedUi ? await scopedUi.read(response) : await response.json()
    if (scopedUi && (!Array.isArray(closes) || !closes.every(close => close &&
        scopedUi.cents(close.balance) && scopedUi.forecastRange(uiScope, close.date,
          nextCalendarDay(close.date))))) throw new Error('Saved statement closes unavailable.')
    for (const {date, balance} of closes) {
      savedCloseChoice.add(new Option(date + ' · ' + formatExactUsdCents(BigInt(balance)), date))
    }
    syncSavedClose()
    savedCloseStatus.textContent = closes.length ? '' : 'No usable approved statement closes.'
  } catch {
    savedCloseChoice.replaceChildren(new Option('Choose a saved close', ''))
    savedCloseStatus.textContent = 'Saved statement closes are unavailable.'
  }
}
let params = new URL(location.href).searchParams
let selected = params.get('statement') ?? ''
const hasRange = () => params.has('end')
const signedRangeRequested = () => signedRange && params.size > 0
const nextCalendarDay = date => {
  const time = Date.parse(date)
  return Number.isFinite(time) ? new Date(time + 86400000).toISOString().slice(0,10) : ''
}

function eligibleScopedEdit(date) {
  return !!uiScope.edit && scopedUi.inBounds(date, uiScope.edit.firstDay, uiScope.edit.lastDay)
}

function scopedState(state, ranged) {
  const first = ranged ? nextCalendarDay(selected) : uiScope.register.firstDay
  const last = ranged ? params.get('end') : uiScope.register.lastDay
  const effectDay = value => scopedUi.inBounds(value, first, last)
  const validClose = close => close && close.date === selected &&
    (close.balance === null || scopedUi.cents(close.balance))
  if (!state || !Array.isArray(state.entries) || !Array.isArray(state.closes) || !Array.isArray(state.checks) ||
      typeof state.needsReview !== 'boolean' ||
      !state.entries.every(entry => entry && effectDay(entry.date) && scopedUi.cents(entry.delta) &&
        scopedUi.cents(entry.position) && typeof entry.id === 'string' && typeof entry.description === 'string') ||
      !state.checks.every(check => check && (check.date === null || effectDay(check.date)) &&
        (check.delta === null || scopedUi.cents(check.delta))) ||
      state.worksheet !== undefined || state.monthly !== undefined || state.cardPayoff !== undefined ||
      (ranged ? state.range?.statement !== selected || state.range?.end !== last ||
        state.closes.length > 1 || !state.closes.every(validClose) : state.range !== undefined || state.closes.length > 0)) {
    throw new Error('Register response outside the account scope.')
  }
  return state
}
rangeForm?.addEventListener('input', () => {
  if (signedRangeRequested()) clearForecast('Apply the date range to check the forecast.')
})
if (rangeForm && hasRange()) {
  rangeForm.elements.close.value = selected
  rangeForm.elements.end.value = params.get('end')
}
const lockOpening = locked => {
  locked = locked || !!scopedEditRetry || scopedEditStale
  openingChoice.disabled = applyOpening.disabled = locked
  if (payoffOptIn) payoffOptIn.disabled = locked
  if (rangeForm) for (const control of rangeForm.elements) {
    if (control !== savedCloseChoice) control.disabled = locked
  }
  if (savedCloseChoice) savedCloseChoice.disabled = locked || savedCloseChoice.options.length < 2
}
function clearForecast(message) {
  clearPurchaseTiming()
  clearPayoff()
  clearWorksheet()
  openingStatus.textContent = message
  summary.textContent = ''
  checkDetails.hidden = true
  checkList.replaceChildren()
  scopeNote.hidden = true
  scopeNote.textContent = ''
  for (const row of [...table.rows]) {
    if (row.dataset.monthlyOccurrence) row.remove()
    else row.cells[4].textContent = '—'
  }
}
openingForm.onsubmit = event => {
  event.preventDefault()
  invalidateWorksheet()
  selected = openingChoice.value
  if (rangeForm) rangeForm.reset()
  applyForecast(new URLSearchParams(selected ? {statement: selected} : {}))
}
if (rangeForm) rangeForm.onsubmit = event => {
  event.preventDefault()
  clearPurchaseTiming(true)
  rangeApplied = true
  selected = rangeForm.elements.close.value
  applyForecast(new URLSearchParams({statement:selected, end:rangeForm.elements.end.value}))
}
function applyForecast(next) {
  if (scopedEditRetry || scopedEditStale) return
  params = next
  const url = new URL(location.href)
  url.search = params
  history.replaceState(null, '', url)
  refresh().catch(() => clearForecast('Opening could not be checked. Apply opening again to retry.'))
}
let editing = null
let changingRehearsal = false
const pendingKey = 'scheduled-create:' + fixtureAccount
let scopedEditRetry = null
let scopedEditStale = false
let pending = null
const fields = Array.from(form.querySelectorAll('input'))
function lockPending() {
  for (const field of fields) field.disabled = !!pending
  if (pending) {
    save.textContent = 'Retry same save'
    statusLine.textContent = 'Save not confirmed. Retry the same save before entering another entry.'
  }
}
try {
  pending = editOnly || !fixtureAccount ? null : JSON.parse(sessionStorage.getItem(pendingKey))
  if (pending) {
    for (const name of ['date', 'position', 'description']) form.elements[name].value = pending[name]
    form.elements.amount.value = formatExactUsdCents(pending.delta).replace(/[$,]/g, '')
    lockPending()
  }
} catch {
  statusLine.textContent = 'Cannot recover a pending save in this tab. No new entry will be sent without retry storage.'
}
function reset() {
  if (editOnly) form.hidden = true
  editing = null
  form.reset()
  cancel.hidden = true
  save.textContent = 'Save new entry'
}
cancel.onclick = () => { if (!scopedEditRetry) { reset(); statusLine.textContent = '' } }

async function refresh(compare = false, purchaseOptions = null) {
  clearPurchaseTiming()
  clearPayoff()
  clearWorksheet()
  let worksheetApplicable = false
  lockOpening(true)
  save.disabled = true
  // Clear verified figures before attempting to revalidate the database snapshot.
  if (selected || hasRange()) clearForecast('Checking statement close…')
  const readOnly = signedRangeRequested()
  const forecastReserve = uiScope || !readOnly ? defaultReserve : 100000n
  const editable = !readOnly && (!uiScope || !!uiScope.edit)
  if (uiScope) table.replaceChildren()
  if (readOnly) form.hidden = true
  const recheckPurchase = purchaseGeneration
  let purchaseApplicable = false
  try {
    const generation = payoffGeneration
    const requestedPayoff = !!payoffOptIn?.checked && hasRange() &&
      rangeForm.elements.close.value === selected && rangeForm.elements.end.value === params.get('end')
    const query = new URLSearchParams(params)
    if (!signedRange) query.delete('cardPayoff') // URL alone never opts in.
    if (requestedPayoff) query.set('cardPayoff', '1')
    if (compare) query.set('worksheet', 'auto')
    if (uiScope && params.size && (params.size !== 2 || !readOnly ||
        !scopedUi.forecastRange(uiScope, selected, query.get('end')))) {
      clearForecast('Approved forecast range unavailable. Choose a saved close and an eligible end date. No forecast shown.')
      return
    }
    const response = await fetch('/register-state?' + query)
    if ((hasRange() || readOnly) && response.status === 400) {
      clearForecast(readOnly ? 'Approved forecast range unavailable. Choose a saved close and an eligible end date. No forecast shown.' :
        'Enter a valid statement close and a later end date, up to 366 projected days. No forecast shown.')
      save.disabled = readOnly
      return
    }
    if (!response.ok) throw new Error('Read failed')
    const {entries, closes, checks, needsReview, worksheet, monthly, cardPayoff} = scopedUi ?
      scopedState(await scopedUi.read(response), readOnly) : await response.json()
    openingChoice.replaceChildren(...(uiScope ? [] : [new Option('Fictional sample balance ($1,000.00)', '')]))
    for (const close of closes) {
      openingChoice.add(new Option(close.date + (close.balance === null ? ' (needs review)' : ''), close.date))
    }
    const checkpoint = closes.find(close => close.date === selected)
    if (selected && !checkpoint) openingChoice.add(new Option('Unavailable statement close', selected))
    openingChoice.value = selected
    const valid = selected ? checkpoint && checkpoint.balance !== null : !uiScope
    const opening = valid ? (selected ? BigInt(checkpoint.balance) : 100000n) : null
    const tracked = new Map(checks.filter(check => check.id !== null).map(check => [check.id, check]))
    const review = needsReview || checks.some(check => ['unresolved-posting', 'assumption-needs-review'].includes(check.state))
    const descriptions = new Map(entries.map(entry => [entry.id, entry.description]))
    const checkLabels = {
      outstanding: 'Outstanding',
      posted: 'Matched and posted',
      'posted-in-close': 'Matched and posted in statement close',
      'assumption-needs-review': 'Needs review: clearing assumption on or before close',
      'unresolved-posting': 'Needs review: unmatched check posting',
    }
    checkList.replaceChildren(...checks.map(check => {
      const item = document.createElement('li')
      const assumed = check.assumed ?? (check.state === 'outstanding' ? check.date : null)
      const posted = check.posted ?? (check.state === 'posted' ? check.date : null)
      item.textContent = [
        check.id === null ? (!uiScope && check.source ? 'Ledger posting ' + check.source : 'Unmatched posting') :
          descriptions.get(check.id) ?? check.id,
        checkLabels[check.state],
        assumed && 'Estimated clearing ' + assumed,
        posted && 'Posted ' + posted,
      ].filter(Boolean).join(' · ')
      return item
    }))
    checkDetails.hidden = checks.length === 0

    // The selected close already includes same-day postings. Replace tracked
    // schedule effects, never stack them with inferred clearing or posted data.
    // Where a check has no intraday order, apply its debit before scheduled
    // effects on the same day so the running low is not overstated.
    const sourceRank = entry => entry.sourceId?.[0] === 'monthly-checking' ? 1 : 0
    // The signed snapshot excludes tracked checks from its scheduled rows.
    const checkEffects = readOnly ? checks.filter(check => check.date !== null && check.delta !== null)
      .map(check => ({id:check.id, description:check.id, date:check.date, delta:check.delta, position:'0'})) : []
    const display = entries.map(entry => {
      const check = tracked.get(entry.id)
      const sourceId = [check ? 'tracked-check' : 'manual-scheduled', entry.id]
      return {...entry, sourceId, ...(check?.date ? {date:check.date, delta:check.delta} : {})}
    }).concat(checkEffects, (monthly ?? []).map(({id, date, delta, skipped}) => ({
      sourceId:id, date, delta, skipped, description:'Monthly debit: ' + id[2],
    }))).sort((a, b) => {
      if (a.date !== b.date) return a.date < b.date ? -1 : 1
      const checkOrder = Number(!!tracked.get(b.id)?.date) - Number(!!tracked.get(a.id)?.date)
      if (checkOrder) return checkOrder
      // Checks, then monthly debits, then manually positioned rows. Stable ties
      // retain each query's C-collated source ID order.
      const bySource = sourceRank(b) - sourceRank(a)
      if (bySource) return bySource
      if (sourceRank(a)) return 0
      const order = BigInt(a.position) - BigInt(b.position)
      // Sort is stable; ties keep the database's explicit ID order.
      return order < 0n ? -1 : order > 0n ? 1 : 0
    })
    const effects = display.filter(entry => {
      const check = tracked.get(entry.id)
      return !entry.cancelled && !entry.skipped && valid && !review && monthly !== null && (check ? check.delta !== null : !selected || entry.date > selected)
    })
    const {balance, minimum, running} = projectEffects(opening, effects)
    const rows = display.map(entry => {
      const check = tracked.get(entry.id)
      const included = running.has(entry)
      const row = document.createElement('tr')
      if (monthly !== undefined) row.dataset.sourceId = JSON.stringify(entry.sourceId)
      const recurrence = sourceRank(entry) === 1
      for (const value of [entry.date, recurrence || check?.date ? '—' : entry.position,
        check ? entry.description + ' (' + checkLabels[check.state] + ')' :
          entry.description + (entry.cancelled ? ' (Cancelled)' : entry.skipped ? ' (Skipped)' : ''),
        formatExactUsdCents(entry.delta), included ? formatExactUsdCents(running.get(entry)) : '—']) {
        row.insertCell().textContent = value
      }
      if (recurrence) {
        row.dataset.monthlyOccurrence = 'true'
        const action = row.insertCell()
        if (monthlySkipRehearsal && typeof entry.skipped === 'boolean') {
          row.dataset.monthlySkipped = String(entry.skipped)
          const button = document.createElement('button')
          button.type = 'button'
          button.textContent = entry.skipped ? 'Restore month' : 'Skip month'
          button.setAttribute('aria-label', button.textContent + ': ' + entry.description + ' on ' + entry.date)
          button.onclick = () => changeMonthlyOccurrence(entry)
          action.append(button)
        } else action.textContent = 'Read only'
        return row
      }
      if (!editable || (uiScope && !eligibleScopedEdit(entry.date))) {
        row.insertCell().textContent = 'Read only'
        return row
      }
      const edit = document.createElement('button')
      edit.textContent = 'Edit'
      edit.setAttribute('aria-label', 'Edit ' + entry.description)
      edit.onclick = () => {
        if (save.disabled || pending || scopedEditRetry || changingRehearsal) return
        editing = entry.id
        form.elements.date.value = entry.date
        form.elements.position.value = entry.position
        form.elements.description.value = entry.description
        form.elements.amount.value = formatExactUsdCents(entry.delta).replace(/[$,]/g, '')
        cancel.hidden = false
        save.textContent = 'Save changes'
        statusLine.textContent = ''
        if (editOnly) form.hidden = false
        form.elements.date.focus()
      }
      const action = row.insertCell()
      if (!check && !entry.expectedClearing && !entry.cancelled) action.append(edit)
      if (cancellationRehearsal && !entry.tracking && !entry.expectedClearing && !check && BigInt(entry.delta) < 0n) {
        const change = document.createElement('button')
        change.textContent = entry.cancelled ? 'Restore payment' : 'Cancel payment'
        change.setAttribute('aria-label', change.textContent + ': ' + entry.description)
        change.onclick = () => changeCancellation(entry, !entry.cancelled)
        action.append(change)
      }
      if (checkIntentRehearsal && selected && valid && !entry.cancelled &&
          !entry.expectedClearing && !check && BigInt(entry.delta) < 0n) {
        const track = document.createElement('button')
        track.textContent = 'Track outstanding check'
        track.setAttribute('aria-label', track.textContent + ': ' + entry.description)
        track.onclick = () => {
          if (save.disabled || pending || editing || changingRehearsal) return
          const intent = document.createElement('form')
          const date = document.createElement('input')
          date.type = 'date'
          date.required = true
          date.min = entry.date
          date.max = '9999-12-31'
          date.setAttribute('aria-label', 'Expected clearing date')
          const submit = document.createElement('button')
          submit.textContent = 'Save outstanding check'
          const dismiss = document.createElement('button')
          dismiss.type = 'button'
          dismiss.textContent = 'Dismiss'
          dismiss.onclick = () => { intent.replaceWith(track); track.focus() }
          intent.append(date, submit, dismiss)
          intent.onsubmit = event => {
            event.preventDefault()
            trackOutstandingCheck(entry, date.value)
          }
          track.replaceWith(intent)
          statusLine.textContent = ''
          date.focus()
        }
        action.append(track)
      }
      if (checkIntentRehearsal && selected && valid && !entry.cancelled &&
          ['outstanding','assumption-needs-review'].includes(check?.state)) {
        const reviewMatch = document.createElement('button')
        reviewMatch.textContent = 'Review posted match: ' + entry.description
        reviewMatch.onclick = () => reviewPostedMatch(entry.id, reviewMatch)
        action.append(reviewMatch)
      }
      return row
    })
    table.replaceChildren(...rows)
    if (uiScope) statusLine.textContent = rows.length ? '' : 'No scheduled entries in this range.'
    if (!valid) {
      clearForecast(uiScope && !selected ? 'No approved opening selected. No forecast shown.' : checkpoint ? 'Statement close needs review. No forecast shown.' :
        'Statement close unavailable for this checking account. No forecast shown.')
    } else {
      const nextDay = selected ? new Date(Date.parse(selected) + 86400000).toISOString().slice(0,10) : ''
      openingStatus.textContent = selected ?
        'Verified statement close ' + selected + ' · Opening ' + formatExactUsdCents(opening) +
          ' · Forecast starts ' + nextDay + (hasRange() ? ' · Ends ' + params.get('end') : '') :
        'Fictional sample opening $1,000.00 (not a verified statement close)'
      const status = minimum < 0n ? 'Overdraft' : minimum < forecastReserve ? 'Below reserve' : 'On target'
      const omitted = selected ? entries.filter(entry => !entry.cancelled && !tracked.has(entry.id) && entry.date <= selected).length : 0
      const limitedScope = checks.length ? 'Tracked checks plus future scheduled items only.' : 'Future scheduled items only.'
      scopeNote.textContent = selected ? (readOnly ? 'Read-only forecast. ' : '') + limitedScope +
        (Array.isArray(monthly) ? ' Includes saved monthly debits.' : '') + ' This is not verified spendable cash.' +
        (omitted ? ' Scheduled entries on or before the close not included: ' + omitted +
          '. They may still be outstanding.' : '') : ''
      scopeNote.hidden = !selected
      summary.textContent = monthly === null ?
        'Projection withheld: too many saved monthly debits. Apply a shorter range.' : review ? 'Projection withheld: review tracked checks before relying on projected balances.' :
        'Ending ' + formatExactUsdCents(balance) +
        ' · Low ' + formatExactUsdCents(minimum) + ' · ' + status
    }
    if (payoffOptIn?.checked) {
      if (requestedPayoff && generation === payoffGeneration && valid && !review && monthly !== null) {
        renderPayoff(cardPayoff)
      } else if (!requestedPayoff || !valid || review || monthly === null) {
        payoffOutput.textContent = 'Apply an eligible approved date range to compare the card payoff.'
      }
    }
    if (worksheetPanel) {
      worksheetPanel.hidden = !hasRange()
      worksheetApplicable = !!(rangeApplied && hasRange() && valid && !review && monthly !== null)
      if (compare && worksheet && worksheetApplicable) {
        renderWorksheet(worksheet, opening, {balance, minimum}, entries, effects)
      }
    }
    if (purchasePanel && recheckPurchase === purchaseGeneration) {
      purchaseApplicable = !!(rangeApplied && hasRange() && selected && valid && !review && monthly !== null)
      if (purchaseOptions && purchaseApplicable) {
        renderPurchaseTiming(purchaseResults, purchaseOptions, opening, selected, effects, forecastReserve, projectEffects)
      } else if (purchaseOptions) {
        purchaseOutput.textContent = 'A usable approved close and forecast are required. No comparison shown.'
      }
    }
    if (!uiScope) document.querySelector('#default-horizon').textContent = (hasRange() ? 'Custom forecast range' : '2034 forecast') +
      ' · Reserve ' + formatExactUsdCents(forecastReserve)
    save.disabled = !editable || scopedEditStale
    return entries
  } catch (error) {
    if (!uiScope) throw error
    table.replaceChildren()
    statusLine.textContent = ''
    clearForecast('Register unavailable for this account scope.')
  } finally {
    await refreshSavedCloses()
    lockOpening(false)
    if (worksheetButton) worksheetButton.disabled = !(worksheetApplicable && rangeApplied)
    if (purchaseFields && recheckPurchase === purchaseGeneration) purchaseFields.disabled = !purchaseApplicable
  }
}

async function changeMonthlyOccurrence(entry) {
  if (save.disabled || pending || editing || changingRehearsal || !hasRange() ||
      rangeForm.elements.close.value !== selected || rangeForm.elements.end.value !== params.get('end')) return
  changingRehearsal = true
  save.disabled = true
  lockOpening(true)
  if (worksheetButton) worksheetButton.disabled = true
  const id = entry.sourceId
  const skipped = !entry.skipped
  statusLine.textContent = 'Checking monthly bill status…'
  clearForecast('Checking monthly bill status…')
  let confirmed = false
  try {
    const response = await fetch('/scheduled/monthly/occurrence', {method:'PUT',
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify({id, expected:entry.skipped, skipped, statement:selected, end:params.get('end')})})
    const result = await response.json()
    confirmed = response.ok && result.skipped === skipped &&
      JSON.stringify(result.id) === JSON.stringify(id)
  } catch {}
  try {
    await refresh()
    const updated = [...table.rows].find(row => row.dataset.sourceId === JSON.stringify(id))
    statusLine.textContent = confirmed && updated?.dataset.monthlySkipped === String(skipped)
      ? (skipped ? 'Bill month skipped.' : 'Bill month restored.')
      : 'Change not confirmed. Check the refreshed bill month before choosing another action.'
  } catch {
    clearForecast('Bill month status unavailable. Reopen the register to check.')
    statusLine.textContent = 'Change not confirmed. Reopen the register before choosing another action.'
  } finally {
    changingRehearsal = false
  }
}

async function changeCancellation(entry, cancelled) {
  if (save.disabled || pending || editing || changingRehearsal) return
  changingRehearsal = true
  save.disabled = true
  lockOpening(true)
  if (worksheetButton) worksheetButton.disabled = true
  statusLine.textContent = 'Checking payment status…'
  let confirmed = false
  let refused
  try {
    const response = await fetch('/scheduled/cancellation', {method:'PUT',
      headers:{'Content-Type':'application/json'}, body:JSON.stringify({id:entry.id, cancelled})})
    const result = await response.json()
    confirmed = response.ok && result.cancelled === cancelled
    if (response.status === 409 || response.status === 404) refused = result.error
  } catch {}
  try {
    const snapshot = await refresh()
    const updated = snapshot?.find(row => row.id === entry.id)
    statusLine.textContent = confirmed && updated?.cancelled === cancelled
      ? (cancelled ? 'Payment cancelled.' : 'Payment restored.')
      : refused ?? 'Change not confirmed. Check the refreshed payment status before trying again.'
  } catch {
    table.replaceChildren()
    clearForecast('Payment status is unavailable. Reopen the register to check.')
    statusLine.textContent = 'Change not confirmed in the register. Reopen it before trying again.'
  } finally {
    changingRehearsal = false
  }
}

async function trackOutstandingCheck(entry, expectedClearing) {
  if (save.disabled || pending || editing || changingRehearsal) return
  changingRehearsal = true
  save.disabled = true
  lockOpening(true)
  if (worksheetButton) worksheetButton.disabled = true
  statusLine.textContent = 'Checking outstanding check status…'
  let confirmed = false
  let refused
  try {
    const response = await fetch('/scheduled/check-intent', {method:'PUT',
      headers:{'Content-Type':'application/json'}, body:JSON.stringify({id:entry.id, expectedClearing})})
    const result = await response.json()
    confirmed = response.ok && result.expectedClearing === expectedClearing &&
      ['accepted','replayed'].includes(result.result)
    if ([400,404,409].includes(response.status)) refused = result.error
  } catch {}
  try {
    const snapshot = await refresh()
    const updated = snapshot?.find(row => row.id === entry.id)
    statusLine.textContent = confirmed && updated?.expectedClearing === expectedClearing
      ? 'Outstanding check tracked. This does not mark it cleared.'
      : refused ?? 'Check not confirmed. Check the refreshed register before trying again.'
  } catch {
    table.replaceChildren()
    clearForecast('Check status is unavailable. Reopen the register to check.')
    statusLine.textContent = 'Check not confirmed in the register. Reopen it before trying again.'
  } finally {
    changingRehearsal = false
  }
}

// Same ordered, exact-cents running projection for both views.
function projectEffects(opening, effects, openingDate = null) {
  let balance = opening, minimum = opening, lowDate = openingDate
  const running = new Map()
  for (const effect of effects) {
    balance += BigInt(effect.delta)
    if (balance < minimum) {
      minimum = balance
      lowDate = effect.date
    }
    running.set(effect, balance)
  }
  return {balance, minimum, running, lowDate}
}
function renderWorksheet(worksheet, opening, saved, entries, effects) {
  if (worksheet.name) worksheetPanel.querySelector('h2').textContent = 'Fictional ' + worksheet.name
  const prefix = 'Worksheet cutoff ' + worksheet.cutoff + ' · '
  if (worksheet.refusal) {
    worksheetStatus.textContent = prefix + worksheet.refusal
    return
  }
  const {staged, excluded} = worksheet
  const counts = staged.length + ' staged · ' + excluded + ' excluded'
  const key = entry => JSON.stringify([entry.date, entry.description.trim(), BigInt(entry.delta).toString()])
  const savedKeys = new Set([...entries.filter(entry => !entry.cancelled), ...effects.filter(effect => effect.sourceId?.[0] !== 'monthly-checking')].map(key))
  if (staged.some(entry => savedKeys.has(key(entry)))) {
    worksheetStatus.textContent = prefix + counts + ' · Comparison withheld: potential duplicate of a saved scheduled entry.'
    return
  }
  worksheetStatus.textContent = prefix + counts
  for (const entry of staged) {
    const item = document.createElement('li')
    item.textContent = entry.date + ' · ' + entry.description + ' · ' + formatExactUsdCents(entry.delta)
    worksheetRows.append(item)
  }
  const projection = projectEffects(opening, [...effects, ...staged].sort((a, b) =>
    a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
  for (const [metric, label] of [['balance', 'Ending'], ['minimum', 'Lowest']]) {
    const row = worksheetTable.tBodies[0].insertRow()
    const heading = document.createElement('th')
    heading.scope = 'row'
    heading.textContent = label
    row.append(heading)
    row.insertCell().textContent = formatExactUsdCents(saved[metric])
    row.insertCell().textContent = formatExactUsdCents(projection[metric])
  }
  worksheetTable.hidden = false
}

form.onsubmit = async event => {
  event.preventDefault()
  if (!registerAvailable || signedRangeRequested() || scopedEditStale) return
  if (save.disabled || changingRehearsal || (editOnly && !editing)) return
  let data = pending ?? scopedEditRetry
  if (!data) {
    data = Object.fromEntries(new FormData(form))
    const [whole, fraction = ''] = data.amount.replace(/^-/, '').split('.')
    data.delta = ((data.amount.startsWith('-') ? -1n : 1n) *
      (BigInt(whole) * 100n + BigInt(fraction.padEnd(2,'0')))).toString()
    delete data.amount
    if (uiScope && (!eligibleScopedEdit(data.date) || !scopedUi.cents(data.delta))) {
      statusLine.textContent = 'Enter an eligible date and exact amount.'
      return
    }
    if (editing) data.id = editing
    else {
      try {
        data.id = crypto.randomUUID()
        sessionStorage.setItem(pendingKey, JSON.stringify(data))
      } catch {
        statusLine.textContent = 'Cannot keep a retry in this tab. No entry was sent.'
        return
      }
      pending = data
      lockPending()
    }
  }
  if (uiScope) {
    scopedEditRetry = data
    for (const field of fields) field.disabled = true
  }
  save.disabled = cancel.disabled = true
  lockOpening(true)
  statusLine.textContent = 'Saving…'
  if (selected) clearForecast('Checking statement close after save…')
  try {
    const response = uiScope ? await scopedUi.write('/scheduled', 'PUT', data) :
      await fetch('/scheduled', {method: editing ? 'PUT' : 'POST',
        headers: {'Content-Type':'application/json'}, body: JSON.stringify(data)})
    if (pending && response.status === 400 &&
        (await response.json()).error === 'Invalid scheduled entry.') {
      sessionStorage.removeItem(pendingKey)
      pending = null
      lockPending()
      save.textContent = 'Save new entry'
      statusLine.textContent = 'Entry was not saved. Check the date, description, amount, and order.'
      save.disabled = cancel.disabled = false
      lockOpening(false)
      if (selected) clearForecast('Apply opening to recheck the statement close.')
      return
    }
    if (pending && response.status === 409 &&
        (await response.json()).error === 'Create ID already used for a different entry.') {
      sessionStorage.removeItem(pendingKey)
      pending = null
      lockPending()
      reset()
      statusLine.textContent = 'Create ID conflicted with an existing entry. This save did not change it.'
      save.disabled = cancel.disabled = false
      lockOpening(false)
      if (selected) clearForecast('Apply opening to recheck the statement close.')
      return
    }
    if (uiScope) {
      const receipt = await scopedUi.read(response, {write:true})
      if (response.ok && receipt?.saved !== true) throw new Error('Unconfirmed receipt')
      if (!response.ok && ![400, 409, 422].includes(response.status)) throw new Error('Save failed')
      scopedEditRetry = null
      for (const field of fields) field.disabled = false
      if (!response.ok) {
        statusLine.textContent = 'Entry was refused. Check the date, description, amount, and order.'
        save.disabled = cancel.disabled = false
        lockOpening(false)
        return
      }
    }
    if (!response.ok) throw new Error('Save failed')
    if (pending) {
      const {entry} = await response.json()
      if (!entry || entry.id !== pending.id || entry.date !== pending.date ||
          entry.description !== pending.description || entry.delta !== pending.delta ||
          entry.position !== BigInt(pending.position).toString()) throw new Error('Unconfirmed receipt')
      sessionStorage.removeItem(pendingKey)
      pending = null
      lockPending()
    }
  } catch (error) {
    if (scopedUi && error instanceof scopedUi.StaleRegisterScopeError) {
      scopedEditStale = true
      scopedEditRetry = null
      save.textContent = 'Save changes'
      table.replaceChildren()
      clearForecast('')
      statusLine.textContent = error.message
      return
    }
    if (scopedEditRetry) {
      save.textContent = 'Retry same save'
      statusLine.textContent = 'Save could not be confirmed. Retry the same entry.'
      save.disabled = false
      return
    }
    if (pending) lockPending()
    else statusLine.textContent = 'Save not confirmed. Showing the last loaded entries; reopen the register to check.'
    save.disabled = cancel.disabled = false
    lockOpening(false)
    if (selected) clearForecast('Apply opening to recheck the statement close.')
    return
  }
  reset()
  try {
    await refresh()
    statusLine.textContent = 'Saved to the database.'
  } catch {
    statusLine.textContent = 'Saved, but the register could not reload. Reopen it to see the updated forecast.'
    table.replaceChildren()
    clearForecast('Opening could not be checked. Apply opening again to retry.')
  } finally {
    cancel.disabled = false
  }
}
if (registerAvailable) refresh().catch(() => clearForecast('Could not load the register. Apply opening again to retry.'))

async function reviewPostedMatch(id, button) {
  if (save.disabled || pending || editing || changingRehearsal) return
  button.disabled = true
  try {
    const response = await fetch('/scheduled/check-match?' + new URLSearchParams({id}))
    if (!response.ok) throw new Error()
    const {choices, overflow} = await response.json()
    if (!button.isConnected) return
    if (!choices.length) {
      statusLine.textContent = overflow ? 'Too many eligible postings. Nothing was matched.' : 'No eligible posted matches.'
      return
    }
    const picker = document.createElement('form')
    const guidance = document.createElement('p')
    guidance.textContent = choices.length > 1 ?
      'Multiple eligible postings. Verify the source identity; nothing was selected.' :
      'Verify the posted source identity before confirming.'
    const selection = document.createElement('select')
    selection.setAttribute('aria-label', 'Existing posted transaction')
    selection.required = true
    selection.add(new Option('Choose a posting', ''))
    choices.forEach(({workbook, sheet, row, date, cents}, index) => {
      selection.add(new Option([date, formatExactUsdCents(cents), workbook, sheet, 'row ' + row].join(' / '), String(index)))
    })
    const submit = document.createElement('button')
    submit.textContent = 'Confirm posted match'
    const dismiss = document.createElement('button')
    dismiss.type = 'button'
    dismiss.textContent = 'Dismiss'
    dismiss.onclick = () => { picker.replaceWith(button); button.focus() }
    picker.append(guidance, selection, submit, dismiss)
    picker.onsubmit = async event => {
      event.preventDefault()
      if (!picker.isConnected || !selection.value || save.disabled || pending || editing || changingRehearsal) return
      const {workbook, sheet, row} = choices[Number(selection.value)]
      changingRehearsal = true
      submit.disabled = dismiss.disabled = selection.disabled = true
      let confirmed = false
      try {
        const result = await fetch('/scheduled/check-match', {method:'PUT',
          headers:{'Content-Type':'application/json'}, body:JSON.stringify({id, workbook, sheet, row})})
        if (result.ok) confirmed = ['accepted','replayed'].includes((await result.json()).result)
      } catch { /* Response may have been lost after commit. */ }
      try {
        await refresh()
      } catch {
        clearForecast('Register could not be refreshed. Reload before retrying.')
        confirmed = false
      } finally {
        changingRehearsal = false
        statusLine.textContent = confirmed ? 'Posted match confirmed.' :
          'Match not confirmed. Review the register before retrying.'
        if (picker.isConnected) {
          picker.replaceWith(button)
          button.focus()
        }
      }
    }
    button.replaceWith(picker)
    selection.focus()
  } catch {
    statusLine.textContent = 'Posted matches could not be loaded.'
  } finally {
    button.disabled = false
  }
}

const monthlyForm = document.querySelector('#monthly-create')
if (monthlyForm) {
  const monthlyKey = 'monthly-create:' + fixtureAccount
  const inputs = monthlyForm.querySelector('fieldset')
  const button = monthlyForm.querySelector('[data-monthly-save]')
  const message = monthlyForm.querySelector('[role="status"]')
  let preview = null
  let pendingBill = null
  let storageAvailable = true
  const submit = (url, data) => fetch(url, {
    method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(data)
  })
  const unconfirmed = () => {
    inputs.disabled = true
    button.hidden = false
    button.textContent = 'Retry same monthly save'
    message.textContent = 'Monthly save not confirmed. Retry the same save before entering another bill.'
  }
  try {
    pendingBill = JSON.parse(sessionStorage.getItem(monthlyKey))
    if (pendingBill) {
      for (const name of ['start','end','delta']) monthlyForm.elements[name].value = pendingBill[name]
      unconfirmed()
    }
  } catch {
    storageAvailable = false
    message.textContent = 'Retry storage is unavailable. No monthly bill will be sent.'
  }
  monthlyForm.addEventListener('input', () => {
    preview = null
    button.hidden = true
    message.textContent = ''
  })
  monthlyForm.addEventListener('submit', async event => {
    event.preventDefault()
    if (pendingBill || inputs.disabled || !storageAvailable) return
    preview = null
    button.hidden = true
    const data = Object.fromEntries(new FormData(monthlyForm))
    inputs.disabled = true
    try {
      const response = await submit('/scheduled/monthly/preview', data)
      const result = await response.json()
      if (!response.ok) {
        message.textContent = response.status === 400 ? result.error : 'Monthly preview unavailable.'
        return
      }
      preview = data
      message.textContent = 'Estimate: ' + formatExactUsdCents(result.delta) + ' per month. First ' +
        result.first + '; last ' + result.last + '. Not saved.'
      button.hidden = false
    } catch {
      message.textContent = 'Monthly preview unavailable.'
    } finally {
      inputs.disabled = false
    }
  })
  button.addEventListener('click', async () => {
    if ((!preview && !pendingBill) || button.disabled || !storageAvailable) return
    button.disabled = true
    inputs.disabled = true
    try {
      if (!pendingBill) {
        const next = {...preview, id:'bill-' + crypto.randomUUID()}
        try {
          sessionStorage.setItem(monthlyKey, JSON.stringify(next))
        } catch {
          message.textContent = 'Retry storage is unavailable. No monthly bill was sent.'
          return
        }
        pendingBill = next
      }
      const response = await submit('/scheduled/monthly', pendingBill)
      const result = await response.json()
      if (response.status === 400 || response.status === 409) {
        sessionStorage.removeItem(monthlyKey)
        pendingBill = null
        message.textContent = result.error
      } else if (response.ok && result.id === pendingBill.id) {
        sessionStorage.removeItem(monthlyKey)
        pendingBill = null
        monthlyForm.reset()
        message.textContent = 'Monthly bill saved.'
        try { await refresh() } catch {
          message.textContent = 'Monthly bill saved. Reload to check the updated forecast.'
        }
      } else unconfirmed()
    } catch {
      if (pendingBill) unconfirmed()
      else message.textContent = 'Monthly bill could not be sent.'
    } finally {
      preview = null
      button.disabled = false
      if (!pendingBill) {
        inputs.disabled = false
        button.hidden = true
        button.textContent = 'Save monthly bill'
      }
    }
  })
}
