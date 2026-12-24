/** @typedef {{firstDay: string, lastDay: string}} DateBounds */
/** @typedef {{firstClose: string, lastDay: string, maxDays: number}} ForecastBounds */
/** @typedef {DateBounds & {maxDays: number, csvLabel: string}} ImportBounds */
/**
 * @typedef {object} PublicRegisterScope
 * @property {1} version
 * @property {string} ledgerIncarnation Opaque nonsecret ID of the provisioned ledger
 * @property {string} accountId Opaque public identifier, independent of CSV labels
 * @property {string} displayLabel
 * @property {'USD'} currency
 * @property {string} reserveCents Canonical, nonnegative integer cents
 * @property {DateBounds} register
 * @property {DateBounds | null} edit
 * @property {ForecastBounds | null} forecast
 * @property {ImportBounds | null} statementImport
 * @property {'approved-closes' | 'unavailable'} opening
 */

const dayMs = 86400000
const text = (value, limit) => typeof value === 'string' && value.length <= limit &&
  value.trim() === value && value.length > 0 && value.isWellFormed() && !/[\x00-\x1f\x7f]/.test(value)
const keys = (value, expected) => !!value && typeof value === 'object' &&
  Object.keys(value).sort().join(',') === expected

export function day(value) {
  if (typeof value !== 'string' || !/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(value)) return NaN
  const time = Date.parse(value)
  return Number.isFinite(time) && new Date(time).toISOString().slice(0,10) === value ? time : NaN
}

export function inBounds(value, first, last) {
  return Number.isFinite(day(value)) && value >= first && value <= last
}

export function cents(value) {
  if (typeof value !== 'string' || !/^(?:0|-?[1-9]\d{0,18})$/.test(value)) return false
  const exact = BigInt(value)
  return exact >= -9223372036854775808n && exact <= 9223372036854775807n
}

function bounds(first, last) {
  return Number.isFinite(day(first)) && Number.isFinite(day(last)) && first <= last
}

function dayLimit(value, max) {
  return Number.isInteger(value) && value >= 1 && value <= max
}

/** @param {unknown} value @returns {PublicRegisterScope | null} */
export function publicRegisterScope(value) {
  if (!keys(value, 'accountId,currency,displayLabel,edit,forecast,ledgerIncarnation,opening,register,reserveCents,statementImport,version')) return null
  const {version, ledgerIncarnation, accountId, displayLabel, currency, reserveCents, register, edit, forecast,
    statementImport, opening} = value
  if (version !== 1 || !text(accountId, 128) || !text(displayLabel, 128) || currency !== 'USD' ||
      typeof ledgerIncarnation !== 'string' || ledgerIncarnation.length !== 36 ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(ledgerIncarnation) ||
      !cents(reserveCents) || BigInt(reserveCents) < 0n ||
      !keys(register, 'firstDay,lastDay') || !bounds(register.firstDay, register.lastDay)) return null
  if (edit !== null && (!keys(edit, 'firstDay,lastDay') || !bounds(edit.firstDay, edit.lastDay) ||
      !inBounds(edit.firstDay, register.firstDay, register.lastDay) ||
      !inBounds(edit.lastDay, register.firstDay, register.lastDay))) return null
  if (forecast !== null && (!keys(forecast, 'firstClose,lastDay,maxDays') ||
      !bounds(forecast.firstClose, forecast.lastDay) || forecast.firstClose === forecast.lastDay ||
      !dayLimit(forecast.maxDays, 366))) return null
  if (opening !== 'unavailable' && (opening !== 'approved-closes' || !forecast)) return null
  if (statementImport !== null && (!keys(statementImport, 'csvLabel,firstDay,lastDay,maxDays') ||
      !bounds(statementImport.firstDay, statementImport.lastDay) ||
      !dayLimit(statementImport.maxDays, 62) || !text(statementImport.csvLabel, 128))) return null
  return {
    version, ledgerIncarnation, accountId, displayLabel, currency, reserveCents, opening,
    register:{firstDay:register.firstDay, lastDay:register.lastDay},
    edit:edit && {firstDay:edit.firstDay, lastDay:edit.lastDay},
    forecast:forecast && {firstClose:forecast.firstClose, lastDay:forecast.lastDay, maxDays:forecast.maxDays},
    statementImport:statementImport && {
      firstDay:statementImport.firstDay, lastDay:statementImport.lastDay,
      maxDays:statementImport.maxDays, csvLabel:statementImport.csvLabel,
    },
  }
}

export const registerScopeHeader = 'X-Register-Scope'

export function publicScopeRequestContext(projection) {
  const scope = publicRegisterScope(projection)
  return scope ? encodeURIComponent(JSON.stringify(scope)) : null
}

export function forecastRange(scope, close, end) {
  const days = (day(end) - day(close)) / dayMs
  return scope.opening === 'approved-closes' && scope.forecast &&
    close >= scope.forecast.firstClose && end <= scope.forecast.lastDay &&
    Number.isInteger(days) && days >= 1 && days <= scope.forecast.maxDays
}

function importRange(scope, start, end) {
  const days = (day(end) - day(start)) / dayMs + 1
  return inBounds(start, scope.firstDay, scope.lastDay) && inBounds(end, scope.firstDay, scope.lastDay) &&
    days >= 1 && days <= scope.maxDays
}

class StaleRegisterScopeError extends Error {
  constructor() {
    super('Account scope changed. Reload this page and check what was saved before trying again.')
  }
}

if (typeof document !== 'undefined') {
  const page = document.documentElement.dataset.scopePage
  let scope
  try {
    scope = publicRegisterScope(JSON.parse(document.documentElement.dataset.publicScope))
  } catch {
    scope = null
  }
  if (!scope || (page === 'import' && !scope.statementImport)) {
    document.querySelector('#opening-status, #import-status').textContent = 'Account scope unavailable.'
  } else {
    // The server supplies this envelope from the request's trusted scope.
    // The write header is a precondition to compare with server-owned scope.
    const scopeIdentity = JSON.stringify(scope)
    const read = async (response, {write = false} = {}) => {
      const envelope = await response.json()
      const responseScope = publicRegisterScope(envelope?.scope)
      if (!responseScope || !Object.hasOwn(envelope, 'data')) {
        throw new Error('Account scope could not be confirmed.')
      }
      if (JSON.stringify(responseScope) !== scopeIdentity) {
        if (write && response.status === 409) throw new StaleRegisterScopeError()
        throw new Error('Account scope could not be confirmed.')
      }
      return envelope.data
    }
    const write = (path, method, data) => fetch(path, {
      method, headers:{'Content-Type':'application/json', [registerScopeHeader]:encodeURIComponent(scopeIdentity)},
      body:JSON.stringify(data),
    })
    globalThis.scopedRegisterUi = {scope, read, write, forecastRange, importRange, inBounds, cents, StaleRegisterScopeError}
    if (page === 'register') await import('/register.js')
    if (page === 'import') await import('/candidate-statement-import.js')
  }
}
