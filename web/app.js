const $ = selector => document.querySelector(selector)
const money = cents => (cents/100).toLocaleString('en-US',{style:'currency',currency:'USD'})
const now = new Date()
function date(offset) {
  const d = new Date(now.getFullYear(),now.getMonth(),now.getDate()+offset,12)
  return d.toLocaleDateString('sv-SE')
}
const end = $('#end'), day = $('#day')
end.min = day.min = day.value = date(0)
end.value = date(new Date(now.getFullYear(),now.getMonth()+2,0).getDate()
  + new Date(now.getFullYear(),now.getMonth()+1,0).getDate() - now.getDate())
const entries = [
  {date:date(1),memo:'Rent',amount:-145000,scheduled:true},
  {date:date(4),memo:'Electricity',amount:-12500},
  {date:date(6),memo:'Paycheck',amount:225000},
  {date:date(12),memo:'Internet',amount:-6900}
]
function render() {
  const opening = 290000
  const {rows,minimum,margin,status} = project(opening,entries.map((e,index)=>({...e,index})),end.value)
  document.body.dataset.risk = status
  $('section').innerHTML = '<div>Forecast low<strong>'+money(minimum)+'</strong></div><div>'+
    (margin<0?'Reserve shortfall':'Safe to spend')+'<strong>'+money(Math.abs(margin))+
    '</strong></div><mark>'+status+'</mark>'
  const body = $('#forecast')
  body.replaceChildren()
  for (const row of [{date:date(0),memo:'Opening balance',balance:opening},...rows]) {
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
      select.onchange = () => entries[row.index].scheduled = !!select.selectedIndex
      state.append(select)
    }
    tr.insertCell().textContent = row.amount === undefined ? '—' : money(row.amount)
    const cell = tr.insertCell()
    const value = document.createElement(row.balance === minimum?'mark':'span')
    value.textContent = money(row.balance)
    cell.append(value)
  }
}
end.onchange = () => { if(end.reportValidity()) render() }
$('form').onsubmit = event => {
  event.preventDefault()
  entries.push({date:day.value,memo:$('#memo').value.trim(),amount:Math.round($('#amount').valueAsNumber*100)})
  if(day.value>end.value || !end.validity.valid) end.value = day.value
  $('#memo').value = $('#amount').value = ''
  render()
  $('#memo').focus()
}
render()
