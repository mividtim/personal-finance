const form = document.querySelector('#entry')
const save = document.querySelector('#save')
const cancel = document.querySelector('#cancel')
const statusLine = document.querySelector('#status')
const table = document.querySelector('#entries')
const summary = document.querySelector('#forecast')
const opening = 100000
let editing = null
const pendingKey = 'scheduled-create:fictional-checking'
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
  pending = JSON.parse(sessionStorage.getItem(pendingKey))
  if (pending) {
    for (const name of ['date', 'position', 'description']) form.elements[name].value = pending[name]
    form.elements.amount.value = formatExactUsdCents(pending.delta).replace(/[$,]/g, '')
    lockPending()
  }
} catch {
  statusLine.textContent = 'Cannot recover a pending save in this tab. No new entry will be sent without retry storage.'
}
function reset() {
  editing = null
  form.reset()
  cancel.hidden = true
  save.textContent = 'Save new entry'
}
cancel.onclick = () => { reset(); statusLine.textContent = '' }

async function refresh() {
  const response = await fetch('/scheduled')
  if (!response.ok) throw new Error('Read failed')
  const entries = await response.json()
  const forecast = project(opening, entries.map(entry => {
    const amount = Number(entry.delta)
    if (!Number.isSafeInteger(amount)) throw new Error('Unsafe cents')
    return {...entry, amount}
  }), '2034-12-31', 50000)
  const rows = forecast.rows.map(entry => {
    const row = document.createElement('tr')
    for (const value of [entry.date, entry.position, entry.description,
      formatExactUsdCents(entry.delta), formatExactUsdCents(entry.balance)]) {
      row.insertCell().textContent = value
    }
    const edit = document.createElement('button')
    edit.textContent = 'Edit'
    edit.setAttribute('aria-label', 'Edit ' + entry.description)
    edit.onclick = () => {
      if (save.disabled || pending) return
      editing = entry.id
      form.elements.date.value = entry.date
      form.elements.position.value = entry.position
      form.elements.description.value = entry.description
      form.elements.amount.value = formatExactUsdCents(entry.delta).replace(/[$,]/g, '')
      cancel.hidden = false
      save.textContent = 'Save changes'
      statusLine.textContent = ''
      form.elements.date.focus()
    }
    row.insertCell().append(edit)
    return row
  })
  table.replaceChildren(...rows)
  const close = forecast.rows.at(-1)?.balance ?? opening
  summary.textContent = 'Ending ' + formatExactUsdCents(close) +
    ' · Low ' + formatExactUsdCents(forecast.minimum) + ' · ' + forecast.status
  save.disabled = false
}

form.onsubmit = async event => {
  event.preventDefault()
  if (save.disabled) return
  let data = pending
  if (!data) {
    data = Object.fromEntries(new FormData(form))
    const [whole, fraction = ''] = data.amount.replace(/^-/, '').split('.')
    data.delta = ((data.amount.startsWith('-') ? -1n : 1n) *
      (BigInt(whole) * 100n + BigInt(fraction.padEnd(2,'0')))).toString()
    delete data.amount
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
  save.disabled = cancel.disabled = true
  statusLine.textContent = 'Saving…'
  try {
    const response = await fetch('/scheduled', {method: editing ? 'PUT' : 'POST',
      headers: {'Content-Type':'application/json'}, body: JSON.stringify(data)})
    if (pending && response.status === 400 &&
        (await response.json()).error === 'Invalid scheduled entry.') {
      sessionStorage.removeItem(pendingKey)
      pending = null
      lockPending()
      save.textContent = 'Save new entry'
      statusLine.textContent = 'Entry was not saved. Check the date, description, amount, and order.'
      save.disabled = cancel.disabled = false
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
      return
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
  } catch {
    if (pending) lockPending()
    else statusLine.textContent = 'Save not confirmed. Showing the last loaded entries; reopen the register to check.'
    save.disabled = cancel.disabled = false
    return
  }
  reset()
  try {
    await refresh()
    statusLine.textContent = 'Saved to the database.'
  } catch {
    statusLine.textContent = 'Saved, but the register could not reload. Reopen it to see the updated forecast.'
    table.replaceChildren()
    summary.textContent = ''
  } finally {
    cancel.disabled = false
  }
}
refresh().catch(() => { statusLine.textContent = 'Could not load saved entries. Reopen the register to retry.' })
