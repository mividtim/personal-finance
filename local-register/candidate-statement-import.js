const form = document.querySelector('#statement')
const confirmImport = document.querySelector('#confirm')
const previewButton = document.querySelector('#preview')
const statusOutput = document.querySelector('#import-status')
const table = document.querySelector('#import-rows')
const rows = table.tBodies[0]
const forecast = document.querySelector('#saved-forecast')
const scopedUi = globalThis.scopedRegisterUi
const scope = scopedUi?.scope
const importBounds = scope?.statementImport
let preview, busy = false, confirmUncertain = false, scopeStale = false

if (importBounds) {
  document.querySelector('h1').textContent = 'Import a statement for ' + scope.displayLabel
  document.querySelector('#import-scope').textContent =
    importBounds.firstDay + ' through ' + importBounds.lastDay + ' · USD · Up to ' + importBounds.maxDays + ' days'
  document.querySelector('#csv-help').append(' Use this account label in the account column: ' + importBounds.csvLabel)
  for (const field of [form.elements.start, form.elements.end]) {
    field.min = importBounds.firstDay
    field.max = importBounds.lastDay
  }
  form.hidden = false
  previewButton.disabled = false
}

function validateStatement(data) {
  if (!scopedUi.importRange(importBounds, data.start, data.end)) {
    throw new Error('Choose a statement period within this account’s date and length limits.')
  }
  const parsed = previewCsv(data.csv)
  if (parsed.layout !== 'Register' || !parsed.rows?.length || parsed.errors.length ||
      parsed.rows.some(([,date,label]) => label !== importBounds.csvLabel || date < data.start || date > data.end)) {
    throw new Error('Use the displayed CSV account label and dates within the statement period.')
  }
  const minorUnits = amount => {
    if (!/^-?\d{1,17}\.\d{2}$/.test(amount)) return null
    const value = BigInt(amount.replace('.', '')).toString()
    return scopedUi.cents(value) ? value : null
  }
  const opening = minorUnits(data.opening), closing = minorUnits(data.closing)
  const deltas = parsed.rows.map(([,date,,description,delta]) => ({date,description,delta}))
  if (opening === null || closing === null ||
      deltas.reduce((total, row) => total + BigInt(row.delta), BigInt(opening)) !== BigInt(closing)) {
    throw new Error('Enter exact opening and closing amounts that reconcile to the statement rows.')
  }
  return {deltas, closing}
}

function resetPreview() {
  preview = null
  confirmImport.disabled = true
  rows.replaceChildren()
  table.hidden = true
  forecast.hidden = true
  statusOutput.textContent = ''
}

async function sendStatement(endpoint, data) {
  const path = '/statement-import/' + endpoint
  const response = scope ? await scopedUi.write(path, 'POST', data) : await fetch(path, {
    method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(data)
  })
  if (scope) {
    const data = await scopedUi.read(response, {write:true})
    if (response.ok) return data
    if (endpoint === 'confirm' && [400, 409, 422].includes(response.status)) {
      resetPreview()
      confirmUncertain = false
      throw new Error('Statement was refused. Preview it again before confirming.')
    }
    throw new Error(endpoint === 'confirm' ? 'Statement import could not be confirmed. Retry the same statement.' :
      'Statement preview is unavailable for this account scope.')
  }
  const result = await response.json()
  if (!response.ok) throw new Error(result.error)
  return result
}

function showImportError(error) {
  if (scopedUi && error instanceof scopedUi.StaleRegisterScopeError) {
    scopeStale = true
    confirmUncertain = false
    resetPreview()
    confirmImport.textContent = 'Confirm statement import'
  }
  statusOutput.textContent = error.message
}

function setBusy(value) {
  busy = value
  previewButton.disabled = busy || confirmUncertain || scopeStale
  confirmImport.disabled = busy || !preview || scopeStale
  for (const field of form.querySelectorAll('input, textarea')) field.readOnly = busy || confirmUncertain || scopeStale
}

form.addEventListener('input', () => { if (!confirmUncertain && !scopeStale) resetPreview() })
form.addEventListener('submit', async event => {
  event.preventDefault()
  if (busy || confirmUncertain || scopeStale || (!scope && !document.documentElement.dataset.fixtureScope)) return
  resetPreview()
  const data = Object.fromEntries(new FormData(form))
  setBusy(true)
  try {
    const expected = scope && validateStatement(data)
    const result = await sendStatement('preview', data)
    if (expected && (!result || result.end !== data.end || result.calculated !== expected.closing ||
        !/^[0-9a-f]{64}$/.test(result.preview ?? '') || !Array.isArray(result.rows) ||
        result.rows.length !== expected.deltas.length || !expected.deltas.every((row, index) => {
          const reviewed = result.rows[index]
          return reviewed && row.date === reviewed.date && row.description === reviewed.description && row.delta === reviewed.delta
        }))) throw new Error('Reviewed statement did not match the selected account and period.')
    for (const {date,description,delta} of result.rows) {
      const row = rows.insertRow()
      for (const text of [date,description,formatExactUsdCents(delta)]) row.insertCell().textContent = text
    }
    table.hidden = false
    preview = {...data, preview:result.preview}
    statusOutput.textContent = `${result.rows.length} ${scope && result.rows.length === 1 ? 'row reconciles' : 'rows reconcile'} to ${formatExactUsdCents(result.calculated)}. Nothing saved.`
  } catch (error) {
    showImportError(error)
  } finally {
    setBusy(false)
  }
})

confirmImport.addEventListener('click', async () => {
  if (busy || !preview || scopeStale) return
  setBusy(true)
  try {
    const result = await sendStatement('confirm', preview)
    if (scope && (!result || result.end !== preview.end || !['accepted','replayed'].includes(result.result))) {
      throw new Error('Statement import could not be confirmed. Retry the same statement.')
    }
    preview = null
    confirmUncertain = false
    confirmImport.textContent = 'Confirm statement import'
    statusOutput.textContent = result.result === 'replayed' ?
      'This statement was already saved.' : 'Statement postings and close saved.'
    const nextDay = new Date(Date.parse(result.end) + 86400000).toISOString().slice(0,10)
    if (!scope || scopedUi.forecastRange(scope, result.end, nextDay)) {
      forecast.href = '/?' + new URLSearchParams({statement:result.end, end:nextDay})
      forecast.hidden = false
    }
  } catch (error) {
    if (scopedUi && error instanceof scopedUi.StaleRegisterScopeError) {
      showImportError(error)
    } else if (scope && preview) {
      confirmUncertain = true
      confirmImport.textContent = 'Retry same statement import'
      statusOutput.textContent = 'Statement import could not be confirmed. Retry the same statement.'
    } else {
      confirmImport.textContent = 'Confirm statement import'
      statusOutput.textContent = error.message
    }
  } finally {
    setBusy(false)
  }
})
