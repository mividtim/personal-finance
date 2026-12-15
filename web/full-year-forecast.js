const fullYearThrough = '2033-12-31'

function fullYearForecastEntries() {
  return [
    ['rent', '01', 'Rent', -170000],
    ['insurance', '03', 'Insurance and household bills', -69500],
    ['pay-first', '05', 'Paycheck', 235000],
    ['groceries', '08', 'Groceries and household supplies', -73000],
    ['transport', '10', 'Transportation', -42000],
    ['utilities', '12', 'Utilities', -17500],
    ['phone', '14', 'Phone and internet', -12000],
    ['dining', '18', 'Restaurant budget', -56000],
    ['pay-second', '20', 'Paycheck', 235000]
  ].map(([id, day, memo, amount]) => ({
    id, start: '2033-01-' + day, memo, amount, monthly: true, until: fullYearThrough,
    states: new Map(),
    ...(id === 'dining'
      ? {category: 'restaurant', overrides: {'2033-07-18': -70001, '2033-11-18': -48003}}
      : {overrides: {}})
  }))
}

if (typeof module !== 'undefined') module.exports = {fullYearThrough, fullYearForecastEntries}
