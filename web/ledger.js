// Integer cents. Input order breaks ties on a given day.
function project(opening, entries, through, reserve = 100000) {
  let balance = opening, minimum = opening
  const rows = entries.filter(e => e.date <= through)
    .sort((a,b) => a.date.localeCompare(b.date))
    .map(e => {
      balance += e.amount
      if (!Number.isSafeInteger(balance)) throw RangeError('Invalid cents')
      minimum = Math.min(balance, minimum)
      return {...e, balance}
    })
  const status = minimum < 0 ? 'Overdraft' : minimum < reserve ? 'Below reserve' : 'On target'
  return {rows, minimum, margin: minimum - reserve, status}
}
if (typeof module !== 'undefined') module.exports = project
