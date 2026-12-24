const form = document.querySelector('#statement')
const confirmImport = document.querySelector('#confirm')
const previewButton = document.querySelector('#preview')
const statusOutput = document.querySelector('#import-status')
const table = document.querySelector('#import-rows')
const rows = table.tBodies[0]
const forecast = document.querySelector('#saved-forecast')
let preview, busy = false

function resetPreview() {
  preview = null
  confirmImport.disabled = true
  rows.replaceChildren()
  table.hidden = true
  forecast.hidden = true
  statusOutput.textContent = ''
}

async function sendStatement(endpoint, data) {
  const response = await fetch('/statement-import/' + endpoint, {
    method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(data)
  })
  const result = await response.json()
  if (!response.ok) throw new Error(result.error)
  return result
}

function setBusy(value) {
  busy = value
  previewButton.disabled = busy
  confirmImport.disabled = busy || !preview
  for (const field of form.querySelectorAll('input, textarea')) field.readOnly = busy
}

form.addEventListener('input', resetPreview)
form.addEventListener('submit', async event => {
  event.preventDefault()
  if (busy) return
  resetPreview()
  const data = Object.fromEntries(new FormData(form))
  setBusy(true)
  try {
    const result = await sendStatement('preview', data)
    for (const {date,description,delta} of result.rows) {
      const row = rows.insertRow()
      for (const text of [date,description,formatExactUsdCents(delta)]) row.insertCell().textContent = text
    }
    table.hidden = false
    preview = {...data, preview:result.preview}
    statusOutput.textContent = `${result.rows.length} rows reconcile to ${formatExactUsdCents(result.calculated)}. Nothing saved.`
  } catch (error) {
    statusOutput.textContent = error.message
  } finally {
    setBusy(false)
  }
})

confirmImport.addEventListener('click', async () => {
  if (busy || !preview) return
  setBusy(true)
  try {
    const result = await sendStatement('confirm', preview)
    preview = null
    statusOutput.textContent = result.result === 'replayed' ?
      'This statement was already saved.' : 'Statement postings and close saved.'
    const nextDay = new Date(Date.parse(result.end) + 86400000).toISOString().slice(0,10)
    forecast.href = '/?' + new URLSearchParams({statement:result.end, end:nextDay})
    forecast.hidden = false
  } catch (error) {
    statusOutput.textContent = error.message
  } finally {
    setBusy(false)
  }
})
