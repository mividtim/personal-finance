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

// Positions and transaction IDs coincide until the user moves a transaction.
const atPosition = new Map()
const positions = new Map()
const descriptions = new Map()
const idAt = position => atPosition.get(position) ?? position
const positionOf = id => positions.get(id) ?? id
const isoFor = id => new Date((first + id) * dayMs).toISOString().slice(0, 10)
const description = id => descriptions.get(id) ?? ((first + id) % 2 === 0 ? 'Sample credit' : 'Sample purchase')
let selected = null
let undo = null

function historyRow(index) {
  const serial = first + index
  const iso = isoFor(index)
  const credit = serial % 2 === 0
  const lastCredit = (first + count - 1) % 2 === 0
  const balance = 290000 + (Number(credit) - Number(lastCredit)) * 1200
  const row = document.createElement('tr')
  row.dataset.id = 'history-' + iso
  for (const value of [iso, '',
    'Reconciled', money(credit ? 1200 : -1200), money(balance)]) {
    row.insertCell().textContent = value
  }
  const button = document.createElement('button')
  button.type = 'button'
  button.textContent = description(index)
  button.setAttribute('aria-pressed', String(selected === index))
  button.onclick = () => {
    selected = index
    refreshEditor()
    windowHistory()
  }
  row.cells[1].append(button)
  return row
}

const mounted = new Map()
function historyOffset() {
  return register.getBoundingClientRect().top + register.clientTop - historyBody.getBoundingClientRect().top
}
function windowHistory() {
  const offset = historyOffset()
  const start = Math.max(0, Math.min(count, Math.floor(offset / rowHeight) - overscan))
  const stop = Math.min(count, Math.max(start,
    Math.ceil((offset + register.clientHeight) / rowHeight) + overscan))
  before.cells[0].style.height = start * rowHeight + 'px'
  after.cells[0].style.height = (count - stop) * rowHeight + 'px'
  for (const [index, row] of mounted) {
    if (positionOf(index) < start || positionOf(index) >= stop) {
      row.remove()
      mounted.delete(index)
    }
  }
  let next = after
  for (let index = stop - 1; index >= start; index--) {
    const id = idAt(index)
    let row = mounted.get(id)
    if (!row) {
      row = historyRow(id)
      mounted.set(id, row)
    }
    const button = row.cells[1].firstChild
    if (button.textContent !== description(id)) button.textContent = description(id)
    button.setAttribute('aria-pressed', String(selected === id))
    if (row.nextSibling !== next) historyBody.insertBefore(row, next)
    next = row
  }
}

function goToDate(iso) {
  const index = Math.min(count, Math.max(0, dayNumber(iso) - first))
  const origin = historyBody.getBoundingClientRect().top
    - register.getBoundingClientRect().top - register.clientTop + register.scrollTop
  register.scrollTop = origin + positionOf(index) * rowHeight
  windowHistory()
}

const editor = $('#history-editor')
const memo = $('#history-memo')
function refreshEditor() {
  editor.hidden = false
  $('#selected-date').textContent = isoFor(selected)
  memo.value = description(selected)
  $('#earlier').disabled = positionOf(selected) === 0
  $('#later').disabled = positionOf(selected) === count - 1
  $('#undo-history').disabled = !undo
}

function swap(left, right) {
  const a = idAt(left), b = idAt(right)
  atPosition.set(left, b)
  atPosition.set(right, a)
  positions.set(a, right)
  positions.set(b, left)
}

function anchoredChange(change) {
  const top = Math.floor(historyOffset() / rowHeight)
  const anchor = idAt(top)
  change()
  register.scrollTop += (positionOf(anchor) - top) * rowHeight
  windowHistory()
  refreshEditor()
}

editor.onsubmit = event => {
  event.preventDefault()
  const id = selected
  const previous = description(id)
  const value = memo.value.trim()
  if (value === previous) return
  anchoredChange(() => {
    descriptions.set(id, value)
    undo = () => descriptions.set(id, previous)
  })
}

function move(delta) {
  const from = positionOf(selected)
  const to = from + delta
  if (to < 0 || to >= count) return
  anchoredChange(() => {
    swap(from, to)
    undo = () => swap(from, to)
  })
}
$('#earlier').onclick = () => move(-1)
$('#later').onclick = () => move(1)
$('#undo-history').onclick = () => anchoredChange(() => {
  undo()
  undo = null
})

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
