// Server-only PostgreSQL adapter.
import {isIP} from 'node:net'
import {checkServerIdentity} from 'node:tls'
import pg from 'pg'
import {candidateForecastResult, validForecastRange} from '../../local-register/candidate-forecast.mjs'

const account = 'fictional-checking'
const yearStart = '2034-01-01'
const yearEnd = '2034-12-31'
const earliestClose = '2033-12-31'
const unavailable = () => new Error('Register database unavailable.')
const invalidRequest = () => new Error('Invalid register database request.')
export class ForecastRangeRefused extends Error {}
export class StatementPeriodRefused extends Error {
  constructor(result) {
    super('Register database unavailable.')
    this.result = result
  }
}
const readOnly = 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'
const scopedRead = 'BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY'

const transactionSettings = `
  SET LOCAL search_path = pg_catalog, public;
  SET LOCAL statement_timeout = '2000ms';
  SET LOCAL lock_timeout = '1000ms';
  SET LOCAL idle_in_transaction_session_timeout = '3000ms';
  SET LOCAL transaction_timeout = '4000ms';
`

// Check the actual backend after BEGIN, including when a transaction pooler
// selects it. Logging defaults belong to the operator and the restricted role.
const backendAllowed = `
  SELECT r.rolcanlogin AND NOT
    (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls)
    AND session_user = current_user
    AND current_database()::text = $2
    AND NOT EXISTS (SELECT FROM pg_auth_members WHERE member = r.oid)
    AND NOT EXISTS (SELECT FROM pg_database WHERE datname = current_database() AND datdba = r.oid)
    AND NOT EXISTS (SELECT FROM pg_namespace WHERE nspowner = r.oid)
    AND NOT EXISTS (SELECT FROM pg_class WHERE relowner = r.oid)
    AND NOT EXISTS (SELECT FROM pg_proc WHERE proowner = r.oid)
    AND NOT has_schema_privilege(current_user, 'public', 'CREATE')
    AND NOT has_database_privilege(current_user, current_database(), 'CREATE,TEMP')
    AND current_setting('log_statement') = 'none'
    AND NOT current_setting('log_duration')::boolean
    AND current_setting('log_min_duration_statement') = '-1'
    AND current_setting('log_min_duration_sample') = '-1'
    AND current_setting('log_transaction_sample_rate')::numeric = 0
    AND current_setting('log_parameter_max_length') = '0'
    AND current_setting('log_parameter_max_length_on_error') = '0'
    AND current_setting('log_error_verbosity') = 'terse'
    AND current_setting('log_min_messages') = 'error'
    AND current_setting('log_min_error_statement') = 'panic' AS allowed
  FROM pg_roles AS r WHERE rolname = current_user AND rolname::text = $1
`

const readEntries = `
  SELECT id, to_char(effective, 'YYYY-MM-DD') AS date,
    position::text, description, delta::text
  FROM public.read_scheduled_entries($1)
  WHERE effective BETWEEN $2::date AND $3::date
  ORDER BY effective, position, id COLLATE "C"
`
const readCloses = `
  SELECT to_char(period_end, 'YYYY-MM-DD') AS date,
    CASE WHEN NOT needs_review THEN approved_balance::text END AS balance
  FROM public.read_statement_closes($1)
  WHERE period_end BETWEEN $2::date AND $3::date
  ORDER BY period_end
`
const readChecks = `
  SELECT check_id AS id, to_char(assumed_on, 'YYYY-MM-DD') AS assumed,
    to_char(posted_on, 'YYYY-MM-DD') AS posted, posting_key AS source, check_state AS state,
    to_char(forecast_on, 'YYYY-MM-DD') AS date, forecast_delta::text AS delta
  FROM public.read_statement_closes($1) AS c
  CROSS JOIN LATERAL public.read_check_cutoff($1, c.period_end, $3::date)
  WHERE c.period_end = $2::date AND NOT c.needs_review
  ORDER BY coalesce(posted_on, assumed_on), check_id COLLATE "C", posting_key COLLATE "C"
`
const lockEntry = `
  SELECT 1 FROM public.scheduled_entries
  WHERE account = $1 AND id = $2 AND effective BETWEEN $3::date AND $4::date
  FOR UPDATE
`
const editEntry = 'SELECT public.edit_scheduled_entry($1, $2, $3::date, $4::bigint, $5, $6::bigint)'
const scopedEdit = 'SELECT public.candidate_edit_scheduled_entry($1, $2::date, $3::bigint, $4, $5::bigint)'
const boundedEntries = `
  SELECT CASE WHEN octet_length(id) + octet_length(description) <= 1024 THEN id END AS id,
    to_char(effective, 'YYYY-MM-DD') AS date, position::text,
    CASE WHEN octet_length(id) + octet_length(description) <= 1024 THEN description END AS description, delta::text
  FROM public.read_scheduled_entries($1)
  WHERE NOT cancelled AND effective BETWEEN $2::date AND $3::date
  ORDER BY effective, position, id COLLATE "C"
  LIMIT 401
`
const forecastSnapshot = `
  SELECT public.candidate_forecast_snapshot($1::text, $2::date, $3::date, $4::date, $5::date) AS snapshot
`
const stagePeriod = `
  SELECT public.candidate_stage_csv_period($1, $2::date, $3::date, $4::numeric, $5::numeric, $6::jsonb) AS status
`

function settings(env, login, databaseCa) {
  const {host, port, database, user, password, ca} = login ? {...login, ca: databaseCa} : {
    host: env.SCHEDULE_POSTGRES_HOST,
    port: env.SCHEDULE_POSTGRES_PORT,
    database: env.SCHEDULE_POSTGRES_DATABASE,
    user: env.SCHEDULE_POSTGRES_USER,
    password: env.SCHEDULE_POSTGRES_PASSWORD,
    ca: env.SCHEDULE_POSTGRES_CA,
  }
  const dnsName = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i
  if (!host || host.length > 253 || !(isIP(host) || dnsName.test(host)) ||
      !/^[1-9][0-9]{0,4}$/.test(port ?? '') || Number(port) > 65535 ||
      !/^[a-z][a-z0-9_]{0,62}$/.test(database ?? '') ||
      !(login ? /^[a-z][a-z0-9_]{0,62}$/ : /^easywind_candidate_[a-z0-9_]{1,32}$/).test(user ?? '') ||
      !password || password.length > 1024 || password.includes('\0') ||
      (ca !== undefined && !ca.trim()) ||
      process.env.PGOPTIONS || process.env.PGREPLICATION || process.env.PGBINARY) {
    throw unavailable()
  }
  return {
    host, port: Number(port), database, user, password,
    ssl: {
      rejectUnauthorized: true,
      minVersion: 'TLSv1.2',
      checkServerIdentity: (_name, certificate) => checkServerIdentity(host, certificate),
      ...(ca === undefined ? {} : {ca})
    },
    sslnegotiation: 'postgres',
    client_encoding: 'UTF8',
    application_name: 'register-postgres',
    max: 2,
    connectionTimeoutMillis: 3000,
    query_timeout: 4500,
    idleTimeoutMillis: 1000,
    allowExitOnIdle: true
  }
}

function validDay(value, firstDay, lastDay = yearEnd) {
  if (typeof value !== 'string' || !/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(value) ||
      value < firstDay || value > lastDay) return false
  const time = Date.parse(value)
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value
}

function bigintValue(value) {
  return typeof value === 'string' && /^(?:0|-?[1-9]\d{0,18})$/.test(value) &&
    BigInt(value) >= -9223372036854775808n && BigInt(value) <= 9223372036854775807n
}

function validEdit(data, scope) {
  return data && Object.keys(data).sort().join(',') === 'date,delta,description,id,position' &&
    typeof data.id === 'string' && /^[a-z0-9-]{1,64}$/.test(data.id) &&
    validDay(data.date, scope?.firstDay ?? yearStart, scope?.lastDay ?? yearEnd) &&
    (scope ? bigintValue(data.position) : typeof data.position === 'string' && /^\d{1,6}$/.test(data.position)) &&
    typeof data.description === 'string' && data.description.trim().length > 0 &&
    data.description.length <= 60 && !data.description.includes('\0') &&
    (scope ? bigintValue(data.delta) : typeof data.delta === 'string' && /^-?\d{1,9}$/.test(data.delta))
}

function stagingParameters(data, scope) {
  if (!data || Object.keys(data).sort().join(',') !== 'batch,endDay,normalizedRows,startDay,statedClose,statedOpen') {
    throw invalidRequest()
  }
  const {batch, startDay, endDay, statedOpen, statedClose, normalizedRows} = data
  const {firstDay = yearStart, lastDay = yearEnd, account: scopedAccount = account} = scope ?? {}
  const cents = value => typeof value === 'string' && value.length <= 20 && /^(0|-?[1-9][0-9]{0,18})$/.test(value)
  if (typeof batch !== 'string' || batch.length > 64 || !/^[a-z0-9][a-z0-9_-]*$/.test(batch) ||
      !validDay(startDay, firstDay, lastDay) || !validDay(endDay, firstDay, lastDay) ||
      (scope && (endDay < startDay || Date.parse(endDay) - Date.parse(startDay) >= scope.maxDays * 86400000)) ||
      !cents(statedOpen) || !cents(statedClose) ||
      !Array.isArray(normalizedRows) || normalizedRows.length < 1 || normalizedRows.length > 400) {
    throw invalidRequest()
  }

  // Copy only bounded primitive values into the JSONB parameter. SQL owns
  // reconciliation, period and replay rules, and the transaction's writes.
  const rows = []
  for (const row of normalizedRows) {
    if (!Array.isArray(row) || row.length !== 5) throw invalidRequest()
    const [record, day, rowAccount, description, delta] = row
    if (!Number.isInteger(record) || record < 2 || record > 2147483647 ||
        !validDay(day, firstDay, lastDay) || rowAccount !== scopedAccount ||
        typeof description !== 'string' || description.length > 1024 ||
        description.includes('\0') || !description.isWellFormed() || !cents(delta)) {
      throw invalidRequest()
    }
    rows.push([record, day, rowAccount, description, delta])
  }
  const json = JSON.stringify(rows)
  if (Buffer.byteLength(json) > 262144) throw invalidRequest()
  return [batch, startDay, endDay, statedOpen, statedClose, json]
}

export function createRegisterPostgres(env = process.env, scope) {
  const config = settings(env, scope?.login, scope?.databaseCa)
  const pool = new pg.Pool(config)
  // Idle client failures are handled by pg-pool. Provider errors can contain
  // connection details, so do not forward them to the application logger.
  pool.on('connect', client => client.on('error', () => {}))
  pool.on('error', () => {})

  async function transaction(mode, run) {
    let client
    let committed = false
    try {
      client = await pool.connect()
      await client.query(mode)
      await client.query(transactionSettings)
      const gate = await client.query(backendAllowed, [config.user, config.database])
      if (gate.rows[0]?.allowed !== true) throw unavailable()
      if (scope) {
        const {capability, account, currency, firstDay, lastDay, ledgerIncarnation} = scope
        // The previous five-field gate refuses this shape, so an unupgraded database cannot serve v3.
        await client.query("SELECT set_config('easywind.expected_scope', $1, true)",
          [JSON.stringify([capability, account, currency, firstDay, lastDay, ledgerIncarnation])])
        const match = await client.query('SELECT (easywind_scope.for_session($1)).account IS NOT NULL AS allowed', [capability])
        if (match.rows[0]?.allowed !== true) throw unavailable()
      }
      const result = await run(client)
      committed = (await client.query('COMMIT')).command === 'COMMIT'
      if (!committed) throw unavailable()
      return result
    } catch (error) {
      if (error instanceof ForecastRangeRefused || error instanceof StatementPeriodRefused) throw error
      throw unavailable()
    } finally {
      // Destroy failed clients. Disconnect rolls back an open transaction,
      // including when a client-side timeout leaves the query in flight.
      client?.release(!committed)
    }
  }

  let closing
  function requireCapability(capability) {
    if (scope && scope.capability !== capability) throw unavailable()
  }

  return {
    async readRegister(statement = null) {
      requireCapability('register-read')
      if (scope) {
        if (statement !== null) throw invalidRequest()
        return transaction(readOnly, async client => {
          await client.query('SELECT account FROM public.scheduled_entries WHERE false')
          const gate = await client.query(`
            SELECT easywind_scope.has_policy('public.scheduled_entries', 'candidate_register_read', 'r',
              'easywind_scope.allows(''register-read''::text, account, effective)', NULL) AS allowed
          `)
          if (gate.rows[0]?.allowed !== true) throw unavailable()
          const entries = await client.query(boundedEntries, [scope.account, scope.firstDay, scope.lastDay])
          if (entries.rows.length > 400 || entries.rows.some(row => row.id === null) ||
              Buffer.byteLength(JSON.stringify(entries.rows)) > 262144) throw unavailable()
          return {entries: entries.rows, closes: [], checks: [], needsReview: false}
        })
      }
      if (statement !== null && !validDay(statement, earliestClose)) throw invalidRequest()
      return transaction(readOnly, async client => {
        const entries = await client.query(readEntries, [account, yearStart, yearEnd])
        const closes = await client.query(readCloses, [account, earliestClose, yearEnd])
        const checks = statement === null ? [] : (await client.query(readChecks, [account, statement, yearEnd])).rows
        return {entries: entries.rows, closes: closes.rows, checks}
      })
    },
    async readCandidateForecast(forecast, statement = null, end = null) {
      requireCapability('forecast')
      const ranged = statement !== null || end !== null
      if (scope ? forecast.account !== scope.account || forecast.firstClose !== scope.firstDay ||
          forecast.lastDay !== scope.lastDay : forecast.account !== account) throw invalidRequest()
      if (ranged && (!validForecastRange(statement, end, forecast) ||
          (scope && Date.parse(end) - Date.parse(statement) > scope.maxDays * 86400000))) {
        throw new ForecastRangeRefused()
      }
      return transaction(scopedRead, async client => {
        const parameters = [forecast.account, forecast.firstClose, forecast.lastDay, statement, end]
        const result = await client.query(forecastSnapshot, parameters).catch(error => {
          if (ranged && error.code === '22023') throw new ForecastRangeRefused()
          throw error
        })
        if (result.rowCount !== 1) throw unavailable()
        return candidateForecastResult(result.rows[0].snapshot, forecast, statement, end)
      })
    },
    async editScheduledEntry(data) {
      requireCapability('schedule')
      if (!validEdit(data, scope)) throw invalidRequest()
      const {id, date, position, description, delta} = data
      return transaction('BEGIN', async client => {
        if (scope) {
          await client.query(scopedEdit, [id, date, position, description, delta])
          return
        }
        const match = await client.query(lockEntry, [account, id, yearStart, yearEnd])
        if (match.rowCount !== 1) throw unavailable()
        await client.query(editEntry, [account, id, date, position, description, delta])
      })
    },
    async stageStatementPeriod(data) {
      requireCapability('import')
      const parameters = stagingParameters(data, scope)
      return transaction('BEGIN ISOLATION LEVEL READ COMMITTED', async client => {
        const result = await client.query(stagePeriod, parameters).catch(error => {
          // Preserve only the two refusals exposed by the scoped wrapper.
          if (error.code === '23505') throw new StatementPeriodRefused('conflict')
          if (error.code === '22023') throw new StatementPeriodRefused('rejected')
          throw error
        })
        const status = result.rows[0]?.status
        if (result.rowCount !== 1 || (status !== 'accepted' && status !== 'replayed')) throw unavailable()
        return status
      })
    },
    close() {
      closing ??= pool.end().catch(() => { throw unavailable() })
      return closing
    }
  }
}
