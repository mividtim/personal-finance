import {calendarDay} from './candidate-config.mjs'

export const maxForecastDays = 366

export function forecastRange(params, scope) {
  const statement = params.get('statement')
  const end = params.get('end')
  return params.size === 2 && params.has('statement') && params.has('end') &&
    validForecastRange(statement, end, scope) ? {statement, end} : null
}

export function validForecastRange(statement, end, scope) {
  const days = (calendarDay(end) - calendarDay(statement)) / 86400000
  return Number.isInteger(days) && days >= 1 && days <= maxForecastDays &&
    statement >= scope.firstClose && end <= scope.lastDay
}

export function candidateForecastResult(result, scope, statement, end) {
  const range = statement !== null
  if (result?.scope?.version !== 1 || result.scope.maxProjectedDays !== maxForecastDays ||
      result.scope.account !== scope.account || result.scope.firstClose !== scope.firstClose ||
      result.scope.lastDay !== scope.lastDay) throw new Error('Candidate forecast scope mismatch.')
  if (!range) {
    if (!Array.isArray(result.closes)) throw new Error('Candidate forecast picker unavailable.')
    return result.closes.map(({date, balance}) => ({date, balance}))
  }
  if (result.opening !== statement || result.ending !== end || !/^-?\d+$/.test(result.openingBalance ?? '') ||
      typeof result.needsReview !== 'boolean' || !Array.isArray(result.scheduled) || !Array.isArray(result.checks)) {
    throw new Error('Candidate forecast snapshot unavailable.')
  }
  return {
    entries: result.scheduled.map(({id, date, position, description, delta}) => ({id, date, position, description, delta})),
    checks: result.checks.map(({id, state, date, delta}) => ({id, state, date, delta})),
    needsReview: result.needsReview,
    closes: [{date: result.opening, balance: result.openingBalance}],
  }
}
