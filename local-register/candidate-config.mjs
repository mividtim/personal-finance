// Round-trip UTC dates to reject normalized inputs such as February 30.
export function calendarDay(value) {
  if (!/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(value ?? '')) return NaN
  const time = Date.parse(value)
  return Number.isFinite(time) && new Date(time).toISOString().slice(0,10) === value ? time : NaN
}

function forecastConfig(raw) {
  if (raw === undefined) return null
  if (raw.length > 256) throw new Error()
  const scope = JSON.parse(raw)
  if (!scope || Object.keys(scope).sort().join(',') !== 'account,firstClose,lastDay' ||
      scope.account !== 'fictional-checking' ||
      ![scope.firstClose, scope.lastDay].every(day => typeof day === 'string' && Number.isFinite(calendarDay(day))) ||
      scope.firstClose >= scope.lastDay) throw new Error()
  return scope
}

export function candidateConfig(env) {
  const prefix = 'SCHEDULE_CANDIDATE_'
  const value = key => env[prefix + key]
  if (!Object.keys(env).some(key => key.startsWith(prefix))) return null
  const create = value('CREATE')
  const host = value('DB_HOST'), port = value('DB_PORT'), user = value('DB_USER')
  const database = value('DB_NAME'), password = value('DB_PASSWORD')
  const localHost = value('LOCAL_HOST'), writeOrigin = value('WRITE_ORIGIN')
  const validPort = v => /^[1-9][0-9]{0,4}$/.test(v ?? '') && Number(v) <= 65535
  try {
    if ((create !== undefined && create !== '1') || value('MODE') !== 'synthetic' || env.SCHEDULE_GATEWAY_OWNER !== '1' ||
        env.SCHEDULE_STATEMENT_REHEARSAL !== undefined || env.SCHEDULE_DB_PORT !== undefined ||
        host !== '127.0.0.1' || !validPort(port) || !/^easywind_candidate_[a-z0-9_]{1,32}$/.test(user ?? '') ||
        database !== 'easywind_synthetic' || typeof password !== 'string' ||
        password.length < 16 || password.length > 256 || /[\x00-\x20\x7f]/.test(password) ||
        password === 'disposable-ci-only' || typeof localHost !== 'string' ||
        !/^127\.0\.0\.1(?::[1-9][0-9]{0,4})?$/.test(localHost) ||
        (localHost.includes(':') && !validPort(localHost.split(':')[1]))) throw new Error()
    const publicUrl = new URL(writeOrigin)
    if (publicUrl.origin !== writeOrigin || publicUrl.protocol !== 'https:' ||
        !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.[a-z][a-z0-9-]*[a-z0-9]$/.test(publicUrl.hostname) ||
        publicUrl.hostname.endsWith('.localhost')) throw new Error()
    const forecast = forecastConfig(value('FORECAST_READ'))
    const statementImport = value('STATEMENT_IMPORT')
    if (statementImport !== undefined && (statementImport !== '1' || !forecast)) throw new Error()
    return {host, port, user, database, password, localHost, writeOrigin, create:create === '1',
      forecast, statementImport:statementImport === '1'}
  } catch {
    throw new Error('Invalid synthetic candidate configuration.')
  }
}
