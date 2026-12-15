const restaurantDebit = Object.freeze({
  id: 'fictional-restaurant',
  start: '2032-01-02',
  amount: -100000
})
const restaurantTarget = 1000000

const expandRestaurantDebits = typeof module !== 'undefined'
  ? require('./recurrence.js').expandMonthly
  : globalThis.expandMonthly

function parseRestaurantTarget(value) {
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(value.trim())
  if (!match) return null
  const cents = Number(match[1] + (match[2] ?? '').padEnd(2, '0'))
  return Number.isSafeInteger(cents) && cents > 0 ? cents : null
}

function restaurantScenario(through, targetCents = restaurantTarget) {
  if (!Number.isSafeInteger(targetCents) || targetCents <= 0) {
    throw new RangeError('Restaurant target must be a positive safe integer in cents.')
  }
  const monthlyReduction = -restaurantDebit.amount / 2
  const rows = through < restaurantDebit.start ? [] :
    expandRestaurantDebits(restaurantDebit, restaurantDebit.start, through)
  let improvement = 0
  let firstTargetDate = null
  for (const {date} of rows) {
    improvement += monthlyReduction
    if (firstTargetDate === null && improvement >= targetCents) firstTargetDate = date
  }
  return {monthlyReduction, improvement, firstTargetDate}
}

if (typeof module !== 'undefined') {
  module.exports = {restaurantDebit, restaurantScenario, parseRestaurantTarget}
} else {
  const horizon = document.querySelector('#restaurant-horizon')
  const target = document.querySelector('#restaurant-target')
  const result = document.querySelector('#restaurant-result')
  function renderRestaurantScenario() {
    const targetCents = parseRestaurantTarget(target.value)
    const targetError = targetCents === null
      ? 'Enter a target from $0.01 to $90,071,992,547,409.91 using digits and up to two decimal places.'
      : ''
    target.setCustomValidity(targetError)
    const horizonError = horizon.validity.valid ? '' : 'Enter a scenario date through 9999-12-31.'
    if (targetError || horizonError) {
      result.textContent = [targetError, horizonError].filter(Boolean).join(' ')
      return
    }
    const {monthlyReduction, improvement, firstTargetDate} = restaurantScenario(horizon.value, targetCents)
    result.textContent = firstTargetDate
      ? `${money(monthlyReduction)} less per month. First reaches ${money(targetCents)} on ${firstTargetDate}.`
      : `${money(monthlyReduction)} less per month. Target not reached through ${horizon.value} (${money(improvement)} cumulative improvement).`
  }
  target.addEventListener('input', renderRestaurantScenario)
  horizon.addEventListener('input', renderRestaurantScenario)
  renderRestaurantScenario()
}
