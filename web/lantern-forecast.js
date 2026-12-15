function sampleForecastDate(offset, start) {
  const d = new Date(start)
  d.setHours(12, 0, 0, 0)
  d.setDate(d.getDate() + offset)
  return d.toLocaleDateString('sv-SE')
}


function sampleForecastEntries(start) {
  return [
    {date:sampleForecastDate(1, start),memo:'Rent',amount:-145000,scheduled:true},
    {date:sampleForecastDate(4, start),memo:'Electricity',amount:-12500},
    {date:sampleForecastDate(6, start),memo:'Paycheck',amount:225000},
    {date:sampleForecastDate(12, start),memo:'Internet',amount:-6900}
  ]
}

// Fictional projected entries associated with the reconciled Lantern preview.
const lanternRestaurantEntries = [
  {date:'2033-01-08', memo:'Fictional restaurant visit', amount:-20001, category:'restaurant'},
  {date:'2033-02-08', memo:'Fictional restaurant visit', amount:-30000, category:'restaurant'}
]

function lanternForecastEntries(openingDay) {
  const start = new Date(openingDay + 'T12:00:00')
  return [...sampleForecastEntries(start), ...lanternRestaurantEntries.map(entry => ({...entry}))]
}

if (typeof module !== 'undefined') module.exports = {lanternForecastEntries}
