const restaurantDebit = Object.freeze({
  id: 'fictional-restaurant',
  start: '2032-01-02',
  amount: -100000
})
const restaurantTarget = 1000000

const expandRestaurantDebits = typeof module !== 'undefined'
  ? require('./recurrence.js').expandMonthly
  : globalThis.expandMonthly

function restaurantScenario(through) {
  const monthlyReduction = -restaurantDebit.amount / 2
  const rows = through < restaurantDebit.start ? [] :
    expandRestaurantDebits(restaurantDebit, restaurantDebit.start, through)
  let improvement = 0
  let firstTargetDate = null
  for (const {date} of rows) {
    improvement += monthlyReduction
    if (firstTargetDate === null && improvement >= restaurantTarget) firstTargetDate = date
  }
  return {monthlyReduction, improvement, firstTargetDate}
}

if (typeof module !== 'undefined') {
  module.exports = {restaurantDebit, restaurantScenario}
} else {
  const horizon = document.querySelector('#restaurant-horizon')
  const result = document.querySelector('#restaurant-result')
  function renderRestaurantScenario() {
    if (!horizon.validity.valid) return
    const {monthlyReduction, improvement, firstTargetDate} = restaurantScenario(horizon.value)
    result.textContent = firstTargetDate
      ? `${money(monthlyReduction)} less per month. First reaches ${money(restaurantTarget)} on ${firstTargetDate}.`
      : `${money(monthlyReduction)} less per month. Target not reached through ${horizon.value} (${money(improvement)} cumulative improvement).`
  }
  horizon.addEventListener('input', renderRestaurantScenario)
  renderRestaurantScenario()
}
