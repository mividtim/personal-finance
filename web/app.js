const $ = selector => document.querySelector(selector)
const money = formatExactUsdCents
const now = new Date()
function date(offset, start = now) {
  return sampleForecastDate(offset, start)
}
function defaultHorizon(start) {
  const last = new Date(start)
  last.setMonth(last.getMonth() + 2, 0)
  return date(0, last)
}
const end = $('#end'), day = $('#day')
end.min = day.min = day.value = date(0)
end.value = defaultHorizon(now)
let entries = sampleForecastEntries(now)
let opening = 290000
let openingDay = date(0)
let through = end.value
let reserve = 100000
let nextSchedule = 1
let restaurantForecastSource = null
let loadedWorkbook = null

function forecastEntries(sourceEntries = entries, from = openingDay, until = through) {
  return sourceEntries.flatMap(entry => {
    if (!entry.monthly) return [{...entry, source: entry}]
    const last = entry.until && entry.until < until ? entry.until : until
    if (entry.until && from > last) return []
    return expandMonthly(entry, from, last, entry.overrides).map(row => ({
      ...row, memo: entry.memo, scheduled: entry.states.get(row.id) ?? false, entry
    }))
  })
}

function render() {
  const {rows,minimum,margin,status} = project(opening,forecastEntries(),through,reserve)
  document.body.dataset.risk = status
  $('section').innerHTML = '<div>Forecast low<strong>'+money(minimum)+'</strong></div><div>'+
    (margin<0?'Reserve shortfall':'Safe to spend')+'<strong>'+money(Math.abs(margin))+
    '</strong></div><mark>'+status+'</mark>'
  const body = $('#forecast')
  body.replaceChildren()
  for (const row of [{date:openingDay,memo:'Opening balance',balance:opening},...rows]) {
    const tr = body.insertRow()
    tr.insertCell().textContent = row.date
    tr.insertCell().textContent = row.memo
    const state = tr.insertCell()
    if (row.amount === undefined) state.textContent = 'Reconciled'
    else {
      const select = document.createElement('select')
      select.setAttribute('aria-label',row.memo+' status')
      select.add(new Option('Expected'))
      select.add(new Option('Scheduled'))
      select.selectedIndex = row.scheduled ? 1 : 0
      select.onchange = () => {
        const scheduled = !!select.selectedIndex
        if (row.entry) row.entry.states.set(row.id, scheduled)
        else row.source.scheduled = scheduled
      }
      state.append(select)
    }
    const change = tr.insertCell()
    if (row.entry) {
      tr.dataset.occurrence = row.id
      const input = $('#amount').cloneNode()
      input.removeAttribute('id')
      input.removeAttribute('placeholder')
      input.setAttribute('aria-label', row.memo + ' amount for ' + row.date)
      input.style.width = '100%'
      input.value = (row.amount / 100).toFixed(2)
      input.onchange = () => {
        if (!input.reportValidity()) return
        row.entry.overrides[row.date] = Math.round(input.valueAsNumber * 100)
        render()
      }
      change.append(input)
    } else change.textContent = row.amount === undefined ? '—' : money(row.amount)
    const cell = tr.insertCell()
    const value = document.createElement(row.balance === minimum?'mark':'span')
    value.textContent = money(row.balance)
    cell.append(value)
  }
  if (restaurantForecastSource) renderRestaurantScenario()
}
end.onchange = () => {
  if (!end.reportValidity()) return
  through = end.value
  render()
}
$('#reserve').onchange = event => {
  if (!event.target.reportValidity()) return
  reserve = Math.round(event.target.valueAsNumber * 100)
  render()
}
$('#entry-form').onsubmit = event => {
  event.preventDefault()
  if (!day.reportValidity() || !end.reportValidity()) return
  const entry = {date:day.value, memo:$('#memo').value.trim(), amount:Math.round($('#amount').valueAsNumber*100)}
  if ($('#monthly').checked) {
    Object.assign(entry, {monthly:true, id:'monthly-' + nextSchedule++, start:day.value,
      overrides:{}, states:new Map()})
    $('#monthly').checked = false
  }
  entries.push(entry)
  if (day.value > end.value) end.value = day.value
  through = end.value
  $('#memo').value = $('#amount').value = ''
  render()
  $('#memo').focus()
}
render()

const workbookFixture = $('#fixture')
const workbookLoadStatus = $('#workbook-load-status')
$('#load-workbook').onclick = () => {
  const selected = workbookFixture.value
  if (!Object.hasOwn(workbookPreviewSnapshots, selected)) {
    workbookLoadStatus.textContent = 'Choose a bundled workbook sample.'
    return
  }
  const candidate = workbookForecastOpening(workbookPreviewSnapshots[selected])
  if (candidate.error) {
    workbookLoadStatus.textContent = candidate.error
    return
  }

  const start = new Date(candidate.day + 'T12:00:00')
  const isLantern = selected === 'forecast'
  const isFullYear = selected === 'full-year'
  const nextEntries = isFullYear ? fullYearForecastEntries()
    : isLantern ? lanternForecastEntries(candidate.day) : sampleForecastEntries(start)
  const nextThrough = isFullYear ? fullYearThrough : defaultHorizon(start)
  try {
    const {margin} = project(candidate.cents, forecastEntries(nextEntries, candidate.day, nextThrough), nextThrough, reserve)
    if (!Number.isSafeInteger(margin)) throw RangeError('Invalid cents')
  } catch (error) {
    if (!(error instanceof RangeError)) throw error
    workbookLoadStatus.textContent = 'Forecast opening refused. Projected balances exceed the exact cents range.'
    return
  }

  opening = candidate.cents
  openingDay = candidate.day
  entries = nextEntries
  loadedWorkbook = selected
  restaurantForecastSource = isLantern || isFullYear ? candidate.source : null
  through = end.value = nextThrough
  end.min = day.min = day.value = openingDay
  $('#memo').value = $('#amount').value = ''
  $('#monthly').checked = false
  $('#history').hidden = $('#history-nav').hidden = $('#history-editor').hidden = true
  $('#opening-source').textContent = 'Forecast opening source · ' + candidate.source
  render()
  workbookLoadStatus.textContent = 'Workbook opening loaded for ' + openingDay + '.'
}
workbookFixture.addEventListener('change', () => { workbookLoadStatus.textContent = '' })
