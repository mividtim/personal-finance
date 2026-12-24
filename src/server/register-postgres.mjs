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
const forecastSnapshot = `
  SELECT public.candidate_forecast_snapshot($1::text, $2::date, $3::date, $4::date, $5::date) AS snapshot
`
const stagePeriod = `
  SELECT public.candidate_stage_csv_period($1, $2::date, $3::date, $4::numeric, $5::numeric, $6::jsonb) AS status
`

function settings(env) {
  const host = env.SCHEDULE_POSTGRES_HOST
  const port = env.SCHEDULE_POSTGRES_PORT
  const database = env.SCHEDULE_POSTGRES_DATABASE
  const user = env.SCHEDULE_POSTGRES_USER
  const password = env.SCHEDULE_POSTGRES_PASSWORD
  const ca = env.SCHEDULE_POSTGRES_CA
  const dnsName = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i
  if (!host || host.length > 253 || !(isIP(host) || dnsName.test(host)) ||
      !/^[1-9][0-9]{0,4}$/.test(port ?? '') || Number(port) > 65535 ||
      !/^[a-z][a-z0-9_]{0,62}$/.test(database ?? '') ||
      !/^easywind_candidate_[a-z0-9_]{1,32}$/.test(user ?? '') ||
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

function validDay(value, firstDay) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
      value < firstDay || value > yearEnd) return false
  const time = Date.parse(value)
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value
}

function validEdit(data) {
  return data && Object.keys(data).sort().join(',') === 'date,delta,description,id,position' &&
    typeof data.id === 'string' && /^[a-z0-9-]{1,64}$/.test(data.id) &&
    validDay(data.date, yearStart) &&
    typeof data.position === 'string' && /^\d{1,6}$/.test(data.position) &&
    typeof data.description === 'string' && data.description.trim().length > 0 &&
    data.description.length <= 60 && !data.description.includes('\0') &&
    typeof data.delta === 'string' && /^-?\d{1,9}$/.test(data.delta)
}

function stagingParameters(data) {
  if (!data || Object.keys(data).sort().join(',') !== 'batch,endDay,normalizedRows,startDay,statedClose,statedOpen') {
    throw invalidRequest()
  }
  const {batch, startDay, endDay, statedOpen, statedClose, normalizedRows} = data
  const cents = value => typeof value === 'string' && value.length <= 20 && /^(0|-?[1-9][0-9]{0,18})$/.test(value)
  if (typeof batch !== 'string' || batch.length > 64 || !/^[a-z0-9][a-z0-9_-]*$/.test(batch) ||
      !validDay(startDay, yearStart) || !validDay(endDay, yearStart) ||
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
        !validDay(day, yearStart) || rowAccount !== account ||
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

export function createRegisterPostgres(env = process.env) {
  const config = settings(env)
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
  return {
    async readRegister(statement = null) {
      if (statement !== null && !validDay(statement, earliestClose)) throw invalidRequest()
      return transaction(readOnly, async client => {
        const entries = await client.query(readEntries, [account, yearStart, yearEnd])
        const closes = await client.query(readCloses, [account, earliestClose, yearEnd])
        const checks = statement === null ? [] : (await client.query(readChecks, [account, statement, yearEnd])).rows
        return {entries: entries.rows, closes: closes.rows, checks}
      })
    },
    async readCandidateForecast(scope, statement = null, end = null) {
      const ranged = statement !== null || end !== null
      if (scope.account !== account) throw invalidRequest()
      if (ranged && !validForecastRange(statement, end, scope)) throw new ForecastRangeRefused()
      return transaction(readOnly, async client => {
        const parameters = [scope.account, scope.firstClose, scope.lastDay, statement, end]
        const result = await client.query(forecastSnapshot, parameters).catch(error => {
          if (ranged && error.code === '22023') throw new ForecastRangeRefused()
          throw error
        })
        if (result.rowCount !== 1) throw unavailable()
        return candidateForecastResult(result.rows[0].snapshot, scope, statement, end)
      })
    },
    async editScheduledEntry(data) {
      if (!validEdit(data)) throw invalidRequest()
      const {id, date, position, description, delta} = data
      return transaction('BEGIN', async client => {
        const match = await client.query(lockEntry, [account, id, yearStart, yearEnd])
        if (match.rowCount !== 1) throw unavailable()
        await client.query(editEntry, [account, id, date, position, description, delta])
      })
    },
    async stageStatementPeriod(data) {
      const parameters = stagingParameters(data)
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
