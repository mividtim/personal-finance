// One invented movement per calendar day before the verified opening balance.
const register = $('#register')
const historyBody = $('#history')
const jump = $('#jump')
const today = date(0)
const firstDay = '2010-01-01'
const dayMs = 86400000
const dayNumber = iso => Date.parse(iso + 'T00:00:00Z') / dayMs
const first = dayNumber(firstDay)
const count = Math.max(0, dayNumber(today) - first)
const rowHeight = 40
const overscan = 4

function spacer() {
  const row = historyBody.insertRow()
  row.className = 'spacer'
  row.setAttribute('aria-hidden', 'true')
  row.insertCell().colSpan = 5
  return row
}
const before = spacer()
const after = spacer()

function historyRow(index) {
  const serial = first + index
  const iso = new Date(serial * dayMs).toISOString().slice(0, 10)
  const credit = serial % 2 === 0
  const lastCredit = (first + count - 1) % 2 === 0
  const balance = 290000 + (Number(credit) - Number(lastCredit)) * 1200
  const row = document.createElement('tr')
  row.dataset.id = 'history-' + iso
  for (const value of [iso, credit ? 'Sample credit' : 'Sample purchase',
    'Reconciled', money(credit ? 1200 : -1200), money(balance)]) {
    row.insertCell().textContent = value
  }
  return row
}

const mounted = new Map()
function windowHistory() {
  const offset = register.getBoundingClientRect().top + register.clientTop
    - historyBody.getBoundingClientRect().top
  const start = Math.max(0, Math.min(count, Math.floor(offset / rowHeight) - overscan))
  const stop = Math.min(count, Math.max(start,
    Math.ceil((offset + register.clientHeight) / rowHeight) + overscan))
  before.cells[0].style.height = start * rowHeight + 'px'
  after.cells[0].style.height = (count - stop) * rowHeight + 'px'
  for (const [index, row] of mounted) {
    if (index < start || index >= stop) {
      row.remove()
      mounted.delete(index)
    }
  }
  let next = after
  for (let index = stop - 1; index >= start; index--) {
    let row = mounted.get(index)
    if (!row) {
      row = historyRow(index)
      historyBody.insertBefore(row, next)
      mounted.set(index, row)
    }
    next = row
  }
}

function goToDate(iso) {
  const index = Math.min(count, Math.max(0, dayNumber(iso) - first))
  const origin = historyBody.getBoundingClientRect().top
    - register.getBoundingClientRect().top - register.clientTop + register.scrollTop
  register.scrollTop = origin + index * rowHeight
  windowHistory()
}

jump.min = firstDay
jump.max = jump.value = today
jump.addEventListener('change', () => {
  if (jump.value && jump.reportValidity()) goToDate(jump.value)
})
$('#today').addEventListener('click', event => {
  event.preventDefault()
  jump.value = today
  goToDate(today)
})
register.addEventListener('scroll', windowHistory)
new ResizeObserver(windowHistory).observe(register)
windowHistory()
goToDate(today)
