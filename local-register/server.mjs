import { createPublicKey } from 'node:crypto'
import { candidateOwnerDiagnostics } from './owner-diagnostics.mjs'
import { accessOwnerResult, verifyAccessOwner } from '../src/auth/access-owner.mjs'
import { createServer } from 'node:http'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { readFile } from 'node:fs/promises'
import { candidateOwnerConfig } from './candidate-owner.mjs'
import { calendarDay, candidateConfig } from './candidate-config.mjs'
import { createStatementImport, importCapability } from './candidate-statement-import.mjs'
import { worksheetPreview } from './worksheet-preview.mjs'
import { cardPayoffSummary } from './card-payoff-summary.mjs'
import { rehearsal } from './statement-rehearsal.mjs'

const exec = promisify(execFile)
const dbPort = process.env.SCHEDULE_DB_PORT || '5432'
const port = Number(process.env.SCHEDULE_APP_PORT || '4173')
if (!/^\d{1,5}$/.test(dbPort) || Number(dbPort) < 1 || Number(dbPort) > 65535 ||
    !Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid local port')
// Offline, generated-fixture trust only; never source configuration from HTTP.
function ownerConfig(env) {
  const mode = env.SCHEDULE_GATEWAY_OWNER
  const raw = env.SCHEDULE_GATEWAY_CONFIG
  if (mode === undefined && raw === undefined) return null
  try {
    if (mode !== '1' || !raw || raw.length > 32768) throw new Error()
    const {issuer, audience, ownerSubject, kid, pem} = JSON.parse(raw)
    const validText = value => typeof value === 'string' && value.length > 0 && !/\s/.test(value)
    if (![issuer, audience, ownerSubject, kid].every(validText) ||
        new URL(issuer).origin !== issuer || !issuer.startsWith('https://') ||
        typeof pem !== 'string' ||
        !/^-----BEGIN PUBLIC KEY-----\n[A-Za-z0-9+/=\n]+\n-----END PUBLIC KEY-----\n?$/.test(pem)) throw new Error()
    const key = createPublicKey(pem)
    if (key.asymmetricKeyType !== 'rsa' || !(key.asymmetricKeyDetails?.modulusLength >= 2048)) throw new Error()
    return {issuer, audience, ownerSubject, publicKeys:new Map([[kid,key]])}
  } catch {
    throw new Error('Invalid synthetic gateway owner configuration.')
  }
}
const candidate = candidateConfig(process.env)
const candidateOwner = candidate ? candidateOwnerConfig(process.env) : null
const ownerDiagnostic = candidateOwnerDiagnostics(candidate, process.env.SCHEDULE_OWNER_DIAGNOSTICS)
const owner = candidate ? null : ownerConfig(process.env)
if (candidateOwner && !(await candidateOwner())) throw new Error('Invalid synthetic candidate trust bundle.')
const cedarWorksheetRehearsal = !candidate && !owner && process.env.SCHEDULE_STATEMENT_REHEARSAL === '1'
const cancellationRehearsal = !candidate && !owner && process.env.SCHEDULE_CANCELLATION_REHEARSAL === '1'
const checkIntentRehearsal = !candidate && !owner && process.env.SCHEDULE_CHECK_INTENT_REHEARSAL === '1'
const monthlyRehearsal = !candidate && !owner && process.env.SCHEDULE_MONTHLY_REHEARSAL === '1'
const monthlyCreate = monthlyRehearsal && process.env.SCHEDULE_MONTHLY_CREATE_REHEARSAL === '1'
const monthlySkip = monthlyRehearsal && process.env.SCHEDULE_MONTHLY_SKIP_REHEARSAL === '1'
const cardPayoffRehearsal = !candidate && !owner && process.env.SCHEDULE_CARD_PAYOFF_REHEARSAL === '1'
const purchaseTimingRehearsal = !candidate && !owner && process.env.SCHEDULE_PURCHASE_TIMING_REHEARSAL === '1'
// Only the disposable local rehearsal can supply a different reserve.
const purchaseTimingReserve = purchaseTimingRehearsal ?
  (process.env.SCHEDULE_PURCHASE_TIMING_RESERVE_CENTS ?? '50000') : '50000'
if (!/^\d{1,18}$/.test(purchaseTimingReserve)) throw new Error('Invalid fictional forecast reserve.')
const monthlyLimit = 256
const account = 'fictional-checking'
const candidateForecast = candidate?.forecast
const maxForecastDays = 366
const db = candidate ?? {host:'127.0.0.1', port:dbPort, user:'postgres',
  database:'easywind_synthetic', password:'disposable-ci-only'}
const origin = () => 'http://127.0.0.1:' + server.address().port
const assets = new Map([
  ['/', ['register.html', 'text/html']],
  ['/statement-rehearsal.js', ['statement-rehearsal.js', 'text/javascript']],
  ['/register.js', ['register.js', 'text/javascript']],
  ['/exact-usd.js', ['../web/exact-usd.js', 'text/javascript']],
])
if (purchaseTimingRehearsal) assets.set('/purchase-timing.js', ['purchase-timing.js', 'text/javascript'])
const importPage = '/statement-import'
const importScript = '/candidate-statement-import.js'
if (candidate?.statementImport) {
  assets.set(importPage, ['candidate-statement-import.html', 'text/html'])
  assets.set(importScript, ['candidate-statement-import.js', 'text/javascript'])
}

// Fixed local, synthetic database. psql quotes all values as SQL literals;
// -f - enables variable interpolation, unlike a SQL command passed via -c.
// Only opt-in disposable rehearsal connections use these session settings.
const rehearsalLogOptions = [
  'log_statement=none', 'log_duration=off', 'log_min_duration_statement=-1',
  'log_min_duration_sample=-1', 'log_transaction_sample_rate=0',
  'log_min_error_statement=panic', 'log_min_messages=panic',
  'log_parameter_max_length=0', 'log_parameter_max_length_on_error=0'
].map(option => '-c ' + option).join(' ')
// Require DBA-provisioned defaults on the exact connection before it can
// execute a bound candidate write. Do not grant runtime SET privileges.
const candidateLogSafe = (importing = false) => `SELECT
  current_setting('log_statement') = 'none'
  AND NOT current_setting('log_duration')::boolean
  AND current_setting('log_min_duration_statement') = '-1'
  AND current_setting('log_min_duration_sample') = '-1'
  AND current_setting('log_transaction_sample_rate')::numeric = 0
  AND current_setting('log_parameter_max_length') = '0'
  AND current_setting('log_parameter_max_length_on_error') = '0'
  AND current_setting('log_error_verbosity') = 'terse'
  AND current_setting('log_min_messages') = 'error'
  ${importing ? "AND current_setting('log_min_error_statement') = 'panic'" : ''}
  AS candidate_log_safe`
async function candidateWrite(edit, data) {
  const statement = edit
    ? "SELECT 'saved' FROM public.edit_scheduled_entry($1, $2, $3, $4, $5, $6)"
    : 'SELECT public.candidate_scheduled_create($1, $2, $3, $4, $5)'
  const bind = edit ? ':account :id :date :position :description :delta'
    : ':id :date :position :description :delta'
  return candidateSql(statement, bind, data)
}
async function candidateSql(statement, bind, data = {}, {readOnly = false, encodedInput} = {}) {
  // The import payload is base64 from Buffer, passed on stdin rather than argv.
  const input = encodedInput ? '\\set payload ' + encodedInput + '\n\\set VERBOSITY sqlstate\n' : ''
  const result = await sql(input + candidateLogSafe(Boolean(encodedInput)) + String.raw` \gset
\if :candidate_log_safe
` + (readOnly ? String.raw`\set QUIET on
\set VERBOSITY sqlstate
BEGIN READ ONLY;
` : '') + statement + ' ' + String.raw`\bind ` + bind + String.raw`
\g
` + (readOnly ? 'COMMIT;\n' : '') + String.raw`
\endif
`, data)
  if (!result.trim()) throw new Error('Candidate operation did not execute.')
  return result
}
const statementImport = candidate?.statementImport ? await createStatementImport(
  (statement, encodedInput) => candidateSql(statement, ':payload', {}, {encodedInput})
) : null
async function sql(query, params = {}, privateRehearsal = false) {
  const args = ['-XAt', '-w', '-v', 'ON_ERROR_STOP=1', '-h', db.host,
    '-p', db.port, '-U', db.user, '-d', db.database, '-f', '-']
  for (const [key, value] of Object.entries({account, ...params})) args.push('-v', key + '=' + value)
  const result = exec('psql', args, {
    timeout: 5000, env: {PATH: process.env.PATH, PGPASSWORD: db.password,
      ...(candidate ? {PGCONNECT_TIMEOUT:'3', PGOPTIONS:'-c search_path=pg_catalog,public'} : {}),
      ...(privateRehearsal ? {PGOPTIONS:rehearsalLogOptions} : {})}
  })
  result.child.stdin.on('error', () => {})
  result.child.stdin.end(query)
  return (await result).stdout
}
const entryQuery = `SELECT coalesce(json_agg(json_build_object(
  'id', id, 'date', to_char(effective, 'YYYY-MM-DD'), 'position', position::text,
  'description', description, 'delta', delta::text${cancellationRehearsal ? `,
  'cancelled', cancelled, 'tracking', EXISTS (SELECT 1 FROM check_intent AS i
    WHERE i.account = e.account AND i.check_id = e.id)` : ''}${checkIntentRehearsal ? `,
  ${cancellationRehearsal ? '' : "'cancelled', cancelled, "}'expectedClearing', (SELECT to_char(i.assumed_on, 'YYYY-MM-DD') FROM check_intent AS i
    WHERE i.account = e.account AND i.check_id = e.id)` : ''})
  ORDER BY effective, position, id COLLATE "C"), '[]'::json)
  FROM ${cancellationRehearsal || checkIntentRehearsal ? `
  (SELECT * FROM scheduled_entries WHERE account = :'account') AS e` : `read_scheduled_entries(:'account')`}`
// The edit precheck shares the guarded bound path: it must not put even the
// account literal in statement logs if a role setting drifts after startup.
const payoffReadDb = {
  async query(statement, [checking, transfer, cutoff]) {
    const result = await sql(
      "BEGIN READ ONLY;\nSELECT coalesce(jsonb_agg(to_jsonb(r)), '[]') FROM (" +
      statement + String.raw`) r \bind :checking :transfer :cutoff
\g
COMMIT;
`, {checking, transfer, cutoff}, true)
    const [begin, rows, commit] = result.trim().split('\n')
    if (begin !== 'BEGIN' || commit !== 'COMMIT') throw new Error()
    return {rows:JSON.parse(rows)}
  }
}

const read = () => candidate ?
  candidateSql(entryQuery.replace(":'account'", '$1') +
    " WHERE effective BETWEEN DATE '2034-01-01' AND DATE '2034-12-31'", ':account') :
  sql(entryQuery + ';')
const readRegister = statement => sql(`SELECT json_build_object(
  'entries', (${entryQuery} WHERE effective <= DATE '2034-12-31' ${candidate ? "AND effective >= DATE '2034-01-01'" : ''}),
  'checks', (SELECT coalesce(json_agg(json_build_object(
    'id', check_id, 'assumed', to_char(assumed_on, 'YYYY-MM-DD'),
    'posted', to_char(posted_on, 'YYYY-MM-DD'), 'source', posting_key,
    'state', check_state, 'date', to_char(forecast_on, 'YYYY-MM-DD'),
    'delta', forecast_delta::text
  ) ORDER BY coalesce(posted_on, assumed_on), check_id COLLATE "C", posting_key COLLATE "C"), '[]'::json)
  FROM read_statement_closes(:'account') AS c
  CROSS JOIN LATERAL read_check_cutoff(:'account', c.period_end, DATE '2034-12-31')
  WHERE to_char(c.period_end, 'YYYY-MM-DD') = :'statement' AND NOT c.needs_review
    AND c.period_end BETWEEN DATE '2033-12-31' AND DATE '2034-12-31'),
  'closes', (SELECT coalesce(json_agg(json_build_object(
    'date', to_char(period_end, 'YYYY-MM-DD'),
    'balance', CASE WHEN NOT needs_review THEN approved_balance::text END
  ) ORDER BY period_end), '[]'::json) FROM read_statement_closes(:'account')
  WHERE period_end BETWEEN DATE '2033-12-31' AND DATE '2034-12-31'));`, {statement})

const readEligibleCloses = () => sql(`
  SELECT coalesce(json_agg(json_build_object(
    'date', to_char(period_end, 'YYYY-MM-DD'), 'balance', approved_balance::text
  ) ORDER BY period_end DESC), '[]'::json)
  FROM (
    SELECT period_end, approved_balance FROM read_statement_closes(:'account')
    WHERE NOT needs_review AND period_end < DATE '9999-12-31'
    ORDER BY period_end DESC LIMIT 24
  ) AS eligible;`)

async function readCandidateForecast(statement = null, end = null) {
  const scope = candidateForecast
  const range = statement !== null
  const query = 'SELECT public.candidate_forecast_snapshot($1, $2, $3, ' +
    (range ? '$4, $5)' : 'NULL, NULL)')
  const result = JSON.parse(await candidateSql(query,
    ':account :firstClose :lastDay' + (range ? ' :statement :end' : ''),
    {...scope, ...(range ? {statement, end} : {})}, {readOnly:true}))
  if (result.scope?.version !== 1 || result.scope.maxProjectedDays !== maxForecastDays ||
      result.scope.account !== scope.account || result.scope.firstClose !== scope.firstClose ||
      result.scope.lastDay !== scope.lastDay) throw new Error('Candidate forecast scope mismatch.')
  if (!range) {
    if (!Array.isArray(result.closes)) throw new Error('Candidate forecast picker unavailable.')
    return result.closes
  }
  if (result.opening !== statement || result.ending !== end || !/^-?\d+$/.test(result.openingBalance ?? '') ||
      typeof result.needsReview !== 'boolean' || !Array.isArray(result.scheduled) || !Array.isArray(result.checks)) {
    throw new Error('Candidate forecast snapshot unavailable.')
  }
  return {entries:result.scheduled, checks:result.checks, needsReview:result.needsReview,
    closes:[{date:result.opening, balance:result.openingBalance}]}
}

const readRange = (statement, end) => sql(`
  WITH bounds AS (SELECT $1::text AS account, $2::date AS opening, $3::date AS ending),
  selected_close AS (
    SELECT c.* FROM bounds b CROSS JOIN LATERAL read_statement_closes(b.account) c
    WHERE c.period_end = b.opening
  ),
  checks AS (
    SELECT k.* FROM bounds b JOIN selected_close c ON NOT c.needs_review
    CROSS JOIN LATERAL read_check_cutoff(b.account, b.opening, b.ending) k
  )
  ${monthlyRehearsal ? `, monthly AS (
    SELECT m.* FROM bounds b JOIN selected_close c ON NOT c.needs_review
    CROSS JOIN LATERAL public.read_monthly_checking_debits(b.account, b.opening + 1, b.ending) m
    LIMIT ${monthlyLimit + 1}
  )${monthlySkip ? `, active_monthly AS (
    SELECT a.* FROM bounds b JOIN selected_close c ON NOT c.needs_review
    CROSS JOIN LATERAL public.read_active_monthly_checking_debits(b.account, b.opening + 1, b.ending) a
    WHERE (SELECT count(*) FROM monthly) <= ${monthlyLimit}
  )` : ''}` : ''}
  SELECT json_build_object(
    ${monthlyRehearsal ? `'monthly', (SELECT CASE WHEN count(*) <= ${monthlyLimit}
      THEN coalesce(json_agg(json_build_object(
        'id', occurrence_id, 'date', to_char(effective, 'YYYY-MM-DD'), 'delta', delta::text
        ${monthlySkip ? ", 'skipped', NOT EXISTS (SELECT FROM active_monthly a WHERE a.occurrence_id = monthly.occurrence_id)" : ''}
      ) ORDER BY effective, (occurrence_id->>2) COLLATE "C"), '[]'::json)
      END FROM monthly),` : ''}
    'entries', (${entryQuery.replace(":'account'", '$1')}
      WHERE effective <= $3::date),
    'checks', (SELECT coalesce(json_agg(json_build_object(
      'id', check_id, 'assumed', to_char(assumed_on, 'YYYY-MM-DD'),
      'posted', to_char(posted_on, 'YYYY-MM-DD'), 'source', posting_key,
      'state', check_state, 'date', to_char(forecast_on, 'YYYY-MM-DD'), 'delta', forecast_delta::text
    ) ORDER BY coalesce(posted_on, assumed_on), check_id COLLATE "C", posting_key COLLATE "C"), '[]'::json) FROM checks),
    'closes', (SELECT coalesce(json_agg(json_build_object(
      'date', to_char(period_end, 'YYYY-MM-DD'),
      'balance', CASE WHEN NOT needs_review THEN approved_balance::text END
    )), '[]'::json) FROM selected_close))
` + String.raw`\bind :account :statement :end
\g
`, {statement, end}, monthlyRehearsal)

async function body(req) {
  let raw = ''
  req.setEncoding('utf8')
  for await (const chunk of req) {
    raw += chunk
    if (raw.length > 2048) return null
  }
  try { return JSON.parse(raw) } catch { return null }
}

function valid(v, edit) {
  if (!v || Object.keys(v).sort().join(',') !==
      'date,delta,description,id,position') return false
  return typeof v.date === 'string' && /^2034-\d{2}-\d{2}$/.test(v.date) &&
    Number.isFinite(Date.parse(v.date)) && new Date(v.date).toISOString().slice(0,10) === v.date &&
    typeof v.description === 'string' && v.description.trim().length > 0 &&
    v.description.length <= 60 && !v.description.includes('\0') &&
    typeof v.position === 'string' && /^\d{1,6}$/.test(v.position) &&
    typeof v.delta === 'string' && /^-?\d{1,9}$/.test(v.delta) &&
    typeof v.id === 'string' && (edit ? /^[a-z0-9-]{1,64}$/ :
      /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/).test(v.id)
}

// Monthly bill identities are deliberately disjoint from manual create UUIDs.
function monthlyBill(data, save) {
  if (!data || Object.keys(data).sort().join(',') !== (save ? 'delta,end,id,start' : 'delta,end,start') ||
      !['start','end','delta'].every(key => typeof data[key] === 'string') ||
      (save && (typeof data.id !== 'string' || !/^bill-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(data.id))) ||
      !/^-[1-9]\d{0,18}$/.test(data.delta) || BigInt(data.delta) < -9223372036854775808n) return null
  const span = (calendarDay(data.end) - calendarDay(data.start)) / 86400000
  if (!Number.isInteger(span) || span < 0 || span > 366) return null
  const [year, month, day] = data.end.split('-').map(Number)
  const original = Number(data.start.slice(8))
  const daysIn = (y,m) => m === 2 ? (y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0) ? 29 : 28) :
    [4,6,9,11].includes(m) ? 30 : 31
  const previous = day < Math.min(original, daysIn(year, month))
  const y = year - (previous && month === 1 ? 1 : 0)
  const m = previous ? (month === 1 ? 12 : month - 1) : month
  const pad = (n,width) => String(n).padStart(width,'0')
  return {first:data.start, last:pad(y,4)+'-'+pad(m,2)+'-'+pad(Math.min(original, daysIn(y,m)),2), delta:data.delta}
}

const server = createServer(async (req, res) => {
  const send = (status, value, type = 'application/json') => {
    res.writeHead(status, {'Content-Type': type, 'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'; form-action 'self'"})
    res.end(type === 'application/json' ? JSON.stringify(value) : value)
  }
  try {
    if (req.headersDistinct.host?.length !== 1 || req.headers.host !== (candidate?.localHost ?? new URL(origin()).host)) return send(403, {error:'Use the loopback URL.'})
    if (owner || candidateOwner) {
      // Node keeps every field separately here; require exactly one assertion.
      const assertions = req.headersDistinct['cf-access-jwt-assertion']
      const trusted = assertions?.length === 1 && candidateOwner ? await candidateOwner() : null
      const result = assertions?.length !== 1 ? 'assertion' : candidateOwner
        ? (trusted ? accessOwnerResult(assertions[0], trusted.config, trusted.now) : 'trust')
        : (verifyAccessOwner(assertions[0], owner) ? 'allow' : 'verification')
      if (result !== 'allow') {
        ownerDiagnostic?.(result)
        return send(403, {error:'Owner authorization required.'})
      }
    }
    const assetPath = req.url.startsWith('/?') ? '/' : req.url
    if (req.method === 'GET' && assets.has(assetPath) && !((candidate || owner) && assetPath === '/statement-rehearsal.js')) {
      const [file, mime] = assets.get(assetPath)
      let content = await readFile(new URL(file, import.meta.url), 'utf8')
      if (purchaseTimingRehearsal && assetPath === '/') {
        content = content.replace('<section id="worksheet-preview"', `<section id="purchase-timing" data-reserve="${purchaseTimingReserve}">
          <h2>Compare a fictional purchase</h2>
          <p>Apply a saved close and date range first. Purchases and the optional installment follow saved effects on the same day. Nothing is saved.</p>
          <form autocomplete="off" novalidate>
            <fieldset disabled>
              <legend>Two dates for the same purchase</legend>
              <p><label>First possible date <input name="first" type="date" required></label></p>
              <p><label>Second possible date <input name="second" type="date" required></label></p>
              <p><label>Purchase amount ($) <input name="amount" inputmode="decimal" maxlength="19" required></label></p>
              <p><label>Optional installment date <input name="installDate" type="date"></label></p>
              <p><label>Optional installment amount ($) <input name="installment" inputmode="decimal" maxlength="19"></label></p>
              <button>Compare purchase dates</button>
            </fieldset>
          </form>
          <p><output aria-live="polite"></output></p>
          <table aria-label="Purchase timing compared with saved forecast" hidden>
            <thead><tr><th scope="col">Scenario</th><th scope="col">Earliest low date</th><th scope="col">Lowest balance</th><th scope="col">Reserve margin</th><th scope="col">Ending balance</th></tr></thead>
            <tbody></tbody>
          </table>
        </section>
        <section id="worksheet-preview"`).replace('<script src="/register.js">', '<script src="/purchase-timing.js"></script><script src="/register.js">')
      }
      if (cardPayoffRehearsal && assetPath === '/') {
        content = content.replace('<section id="worksheet-preview"', `<section id="card-payoff">
          <h2>Fictional linked card payoff</h2>
          <label><input type="checkbox"> Compare this approved date range with the fictional card payoff</label>
          <p>Payment-only comparison from the checking close; not a change to the saved forecast.</p>
          <p><output aria-live="polite"></output></p>
          <ul></ul>
        </section>
        <section id="worksheet-preview"`)
      }
      if (monthlySkip && assetPath === '/') {
        content = content.replace('<tbody id="entries"', '<tbody id="entries" data-monthly-skip-rehearsal')
      }
      if (monthlyCreate && assetPath === '/') {
        content = content.replace('<form id="entry">', `<form id="monthly-create">
          <h2>Create a fictional monthly bill</h2>
          <p>Planned debit only. This does not send a payment or change posted history.</p>
          <fieldset>
            <p><label>First bill date <input name="start" type="date" required></label></p>
            <p><label>Repeat through <input name="end" type="date" required></label></p>
            <p><label>Debit in signed cents <input name="delta" type="text" maxlength="20" placeholder="-2301" required></label></p>
            <button type="submit">Preview monthly bill</button>
          </fieldset>
          <button type="button" data-monthly-save hidden>Save monthly bill</button>
          <p role="status"></p>
        </form>
        <form id="entry">`)
      }
      if (cancellationRehearsal && assetPath === '/') {
        content = content.replace('<tbody id="entries">', '<tbody id="entries" data-cancellation-rehearsal>')
      }
      if (checkIntentRehearsal && assetPath === '/') {
        content = content.replace('<tbody id="entries"', '<tbody id="entries" data-check-intent-rehearsal')
      }
      if ((candidate || owner) && assetPath === '/') {
        content = content.replace(/<section id="statement-rehearsal"[^>]*>[\s\S]*?<\/section>/, '')
          .replace('<script src="/statement-rehearsal.js"></script>', '')
      }
      if (candidate && assetPath === '/') {
        if (statementImport) content = content.replace('<h2>Scheduled entries and tracked check effects</h2>',
          '<p><a href="/statement-import">Import a fictional statement</a></p><h2>Scheduled entries and tracked check effects</h2>')
        content = content.replace('Local PostgreSQL test only.', candidate.create ?
            'Synthetic signed-owner scheduled-entry rehearsal.' : 'Synthetic signed-owner edit-only rehearsal.')
        if (candidateForecast) {
          content = content.replace('<form id="opening-form">', '<form id="opening-form" hidden>')
            .replace('<form id="forecast-range">', '<form id="forecast-range" data-signed-range>')
            .replace('<input name="close" type="date" disabled>',
              `<input name="close" type="date" min="${candidateForecast.firstClose}" max="${candidateForecast.lastDay}" disabled>`)
            .replace('<input name="end" type="date" disabled>',
              `<input name="end" type="date" min="${candidateForecast.firstClose}" max="${candidateForecast.lastDay}" disabled>`)
            .replace('  <button disabled>Apply date range</button>',
              '  <button disabled>Apply date range</button> <a href="/">Return to the 2034 register</a>')
        } else {
          content = content.replace(/<form id="forecast-range">[\s\S]*?<\/form>/, '')
        }
        if (!candidate.create) content = content.replace('<form id="entry">', '<form id="entry" data-edit-only hidden>')
      }
      if ((candidate || owner) && assetPath === '/') {
        content = content.replace(/<section id="worksheet-preview"[^>]*>[\s\S]*?<\/section>/, '')
        if (!candidateForecast) content = content.replace(/<p id="saved-close-picker">[\s\S]*?<\/p>/, '')
      }
      return send(200, content, mime + '; charset=utf-8')
    }
    if (req.url === '/saved-statement-closes') {
      if ((candidate || owner) && !candidateForecast) return send(404, {error:'Not found.'})
      if (req.method !== 'GET') return send(405, {error:'Method not allowed.'})
      if (candidateForecast) return send(200, await readCandidateForecast())
      return send(200, JSON.parse(await readEligibleCloses()))
    }
    if ((req.url === '/register-state' || req.url.startsWith('/register-state?')) && req.method === 'GET') {
      const params = new URL(req.url, origin()).searchParams
      const requested = params.get('statement') ?? ''
      if (params.has('cardPayoff') && !cardPayoffRehearsal) return send(404, {error:'Not found.'})
      if (candidateForecast && params.size) {
        const end = params.get('end')
        const days = (calendarDay(end) - calendarDay(requested)) / 86400000
        const refused = () => send(400, {error:'Invalid or unavailable forecast range.'})
        if (params.size !== 2 || params.getAll('statement').length !== 1 || params.getAll('end').length !== 1 ||
            !Number.isInteger(days) || days < 1 || days > maxForecastDays ||
            requested < candidateForecast.firstClose || end > candidateForecast.lastDay) return refused()
        try {
          return send(200, await readCandidateForecast(requested, end))
        } catch (error) {
          if (/\bERROR:\s+22023\b/.test(error.stderr ?? '')) return refused()
          throw error
        }
      }
      if (params.has('end')) {
        const end = params.get('end')
        const days = (calendarDay(end) - calendarDay(requested)) / 86400000
        if (candidate || params.getAll('statement').length !== 1 || params.getAll('end').length !== 1 ||
            !Number.isInteger(days) || days < 1 || days > maxForecastDays) {
          return send(400, {error:'Invalid or unavailable forecast range.'})
        }
        const worksheet = params.has('worksheet')
        if (worksheet && (owner || params.getAll('worksheet').length !== 1 ||
            !['auto', 'paper-harbor'].includes(params.get('worksheet')))) return send(400, {error:'Worksheet preview unavailable.'})
        const snapshot = JSON.parse(await readRange(requested, end))
        const appliedClose = snapshot.closes.find(close => close.date === requested && close.balance !== null)
        if (worksheet && appliedClose) {
          snapshot.worksheet = worksheetPreview(appliedClose, end,
            cedarWorksheetRehearsal && params.get('worksheet') === 'auto')
        }
        if (params.has('cardPayoff')) {
          if (params.getAll('cardPayoff').length !== 1 || params.get('cardPayoff') !== '1') {
            return send(400, {error:'Card payoff comparison unavailable.'})
          }
          snapshot.cardPayoff = appliedClose ?
            await cardPayoffSummary(payoffReadDb, requested, end, appliedClose.balance) : null
        }
        return send(200, snapshot)
      }
      if (params.has('cardPayoff')) return send(404, {error:'Not found.'})
      const statement = /^\d{4}-\d{2}-\d{2}$/.test(requested) ? requested : ''
      return send(200, JSON.parse(await readRegister(statement)))
    }
    if ([importPage, importPage + '/preview', importPage + '/confirm'].includes(req.url)) {
      if (!statementImport) return send(404, {error:'Not found.'})
      if (req.method !== 'POST' || req.url === importPage) return send(405, {error:'Method not allowed.'})
      if (req.headersDistinct.origin?.length !== 1 || req.headers.origin !== candidate.writeOrigin ||
          req.headersDistinct['content-type']?.length !== 1 || req.headers['content-type'] !== 'application/json') {
        return send(403, {error:'Use the signed register to import a statement.'})
      }
      return await statementImport(req, send, req.url === importPage + '/confirm')
    }
    if (['/statement-rehearsal', '/statement-rehearsal/preview', '/statement-rehearsal/commit'].includes(req.url)) {
      if (candidate || owner) return send(404, {error:'Not found.'})
      return await rehearsal(req, send, sql, body, origin(), account)
    }
    if (req.url === '/scheduled/check-intent') {
      if (!checkIntentRehearsal) return send(404, {error:'Not found.'})
      if (req.method !== 'PUT') return send(405, {error:'Method not allowed.'})
      if (req.headersDistinct.origin?.length !== 1 || req.headers.origin !== origin() ||
          req.headers['content-type'] !== 'application/json') return send(403, {error:'Use the local register to save.'})
      const data = await body(req)
      if (!data || Object.keys(data).sort().join(',') !== 'expectedClearing,id' ||
          typeof data.id !== 'string' || !/^[a-z0-9-]{1,64}$/.test(data.id) ||
          typeof data.expectedClearing !== 'string' || !Number.isFinite(calendarDay(data.expectedClearing))) {
        return send(400, {error:'Enter a valid expected clearing date.'})
      }
      // Lock the selected account's schedule row before checking eligibility.
      // The domain pins the stored identity, issuance date, and exact debit.
      const outcome = (await sql(`BEGIN;
        SELECT count(*) FROM (SELECT 1 FROM scheduled_entries
          WHERE account = :'account' AND id = :'id' FOR UPDATE) AS locked;
        WITH entry AS (
          SELECT delta, effective, cancelled FROM scheduled_entries
          WHERE account = :'account' AND id = :'id'
        )
        SELECT CASE
          WHEN NOT EXISTS (SELECT FROM entry) THEN 'missing'
          WHEN EXISTS (SELECT FROM entry WHERE delta >= 0 OR cancelled) THEN 'ineligible'
          WHEN EXISTS (SELECT FROM entry WHERE effective > :'expected'::date) THEN 'early'
          WHEN EXISTS (SELECT FROM check_intent WHERE account = :'account' AND check_id = :'id'
            AND assumed_on <> :'expected'::date) THEN 'conflict'
          ELSE record_check_intent(:'account', :'id', :'expected'::date)
        END;
        COMMIT;`, {id:data.id, expected:data.expectedClearing}, true)).trim().split('\n')
      const result = outcome.at(-2)
      if (outcome.at(-1) !== 'COMMIT') throw new Error()
      if (result === 'missing') return send(404, {error:'Scheduled entry not found in this checking account.'})
      if (result === 'ineligible') return send(409, {error:'Only active scheduled debits can be tracked as checks.'})
      if (result === 'early') return send(409, {error:'Expected clearing cannot be before issuance.'})
      if (result === 'conflict') return send(409, {error:'A different clearing date is already tracked.'})
      if (!['accepted','replayed'].includes(result)) throw new Error()
      return send(200, {expectedClearing:data.expectedClearing, result})
    }
    if (req.url === '/scheduled/check-match' || req.url.startsWith('/scheduled/check-match?')) {
      if (!checkIntentRehearsal) return send(404, {error:'Not found.'})
      if (!['GET','PUT'].includes(req.method)) return send(405, {error:'Method not allowed.'})
      const params = new URL(req.url, origin()).searchParams
      let data
      if (req.method === 'GET') {
        if ([...params.keys()].join(',') !== 'id') return send(400, {error:'Invalid check identity.'})
        data = {id:params.get('id')}
      } else {
        if (req.headersDistinct.origin?.length !== 1 || req.headers.origin !== origin() ||
            req.headers['content-type'] !== 'application/json') return send(403, {error:'Use the local register to save.'})
        if ([...params].length) return send(400, {error:'Invalid match request.'})
        data = await body(req)
      }
      if (!data || typeof data.id !== 'string' || !/^[a-z0-9-]{1,64}$/.test(data.id)) {
        return send(400, {error:'Invalid check identity.'})
      }
      const join = `FROM check_intent i JOIN check_observation o
        ON o.account = i.account AND o.delta = i.delta AND o.posted_on >= i.issued_on
        WHERE i.account = :'account' AND i.check_id = :'id'
          AND length(o.workbook) BETWEEN 1 AND 120 AND length(o.sheet) BETWEEN 1 AND 120
          AND o.workbook !~ '[[:cntrl:]]' AND o.sheet !~ '[[:cntrl:]]' AND o.source_row > 0`
      if (req.method === 'GET') {
        const rows = JSON.parse(await sql(`SELECT coalesce(json_agg(c), '[]'::json) FROM (
          SELECT o.workbook, o.sheet, o.source_row AS row, o.posted_on::text AS date, o.delta::text AS cents
          ${join} AND o.match_id IS NULL
          AND NOT EXISTS (SELECT FROM check_observation linked
            WHERE linked.account=i.account AND linked.match_id=i.check_id)
          ORDER BY o.posted_on, o.workbook COLLATE "C", o.sheet COLLATE "C", o.source_row LIMIT 21
        ) c`, {id:data.id}, true))
        return send(200, {choices:rows.length > 20 ? [] : rows, overflow:rows.length > 20})
      }
      const identity = [data.workbook,data.sheet]
      if (Object.keys(data).sort().join(',') !== 'id,row,sheet,workbook' ||
          !identity.every(value => typeof value === 'string' && [...value].length >= 1 &&
            [...value].length <= 120 && !/[\u0000-\u001f\u007f]/.test(value)) ||
          !Number.isInteger(data.row) || data.row < 1 || data.row > 2147483647) {
        return send(400, {error:'Invalid posting identity.'})
      }
      // The existing domain locks the observation and the unique constraint
      // prevents a second link for the check. Unexpected races fail closed.
      const result = (await sql(`SELECT CASE WHEN EXISTS (
        SELECT ${join} AND o.workbook=:'workbook' AND o.sheet=:'sheet' AND o.source_row=:'row'::integer
          AND (o.match_id=i.check_id OR (o.match_id IS NULL AND NOT EXISTS (
            SELECT FROM check_observation linked WHERE linked.account=i.account AND linked.match_id=i.check_id
          ) AND (SELECT count(*) FROM (SELECT ${join} AND o.match_id IS NULL LIMIT 21) bounded) <= 20))
        ) THEN confirm_check_match(:'account', :'workbook', :'sheet', :'row'::integer, :'id')
        ELSE 'unavailable' END`, data, true)).trim()
      if (!['accepted','replayed'].includes(result)) return send(409, {error:'Match not confirmed. Review the refreshed register.'})
      return send(200, {result})
    }
    if (req.url === '/scheduled/monthly/occurrence') {
      if (!monthlySkip) return send(404, {error:'Not found.'})
      if (req.method !== 'PUT') return send(405, {error:'Method not allowed.'})
      if (req.headersDistinct.origin?.length !== 1 || req.headers.origin !== origin() ||
          req.headers['content-type'] !== 'application/json') return send(403, {error:'Use the local register.'})
      let data
      try { data = await body(req) } catch { return send(400, {error:'Invalid monthly occurrence.'}) }
      if (!data || Object.keys(data).sort().join(',') !== 'end,expected,id,skipped,statement' ||
          !Array.isArray(data.id) || data.id.length !== 4 || data.id[0] !== 'monthly-checking' ||
          data.id[1] !== account || typeof data.id[2] !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(data.id[2]) ||
          typeof data.expected !== 'boolean' || typeof data.skipped !== 'boolean' || data.expected === data.skipped ||
          [data.statement, data.end, data.id[3]].some(day => typeof day !== 'string' || !Number.isFinite(calendarDay(day))) ||
          data.id[3] <= data.statement || data.id[3] > data.end ||
          (calendarDay(data.end) - calendarDay(data.statement)) / 86400000 > 366) {
        return send(400, {error:'Invalid monthly occurrence.'})
      }

      // Serialize fixture-route changes to this series before reading state.
      // The second statement gets a fresh READ COMMITTED snapshot after waiting.
      const result = (await sql(String.raw`BEGIN ISOLATION LEVEL READ COMMITTED;
        SELECT EXISTS (
          SELECT FROM public.monthly_checking_debits
          WHERE account = :'account' AND series_id = :'series' FOR UPDATE
        ) AS locked_series \gset
        SELECT CASE WHEN :'locked_series'::boolean AND EXISTS (
          SELECT FROM public.read_statement_closes(:'account')
          WHERE period_end = :'statement'::date AND NOT needs_review
        ) AND (SELECT count(*) FROM (
          SELECT FROM public.read_monthly_checking_debits(:'account', :'statement'::date + 1, :'end'::date)
          LIMIT ${monthlyLimit + 1}
        ) bounded) <= ${monthlyLimit} AND EXISTS (
          SELECT FROM public.read_monthly_checking_debits(:'account', :'day'::date, :'day'::date)
          WHERE occurrence_id = :'key'::jsonb
        ) AND coalesce((
          SELECT skipped FROM public.monthly_checking_occurrence_skips
          WHERE account = :'account' AND series_id = :'series' AND nominal_day = :'day'::date
        ), false) = :'expected'::boolean THEN
          public.set_monthly_checking_occurrence_skip(:'account', :'key'::jsonb, :'skipped'::boolean)
        ELSE 'conflict' END;
        COMMIT;`, {statement:data.statement, end:data.end, day:data.id[3], series:data.id[2],
          key:JSON.stringify(data.id), expected:data.expected, skipped:data.skipped}, true)).trim().split('\n')
      if (result.at(-1) !== 'COMMIT') throw new Error()
      if (result.at(-2) !== 'accepted') return send(409, {error:'Monthly occurrence changed or is unavailable.'})
      return send(200, {id:data.id, skipped:data.skipped})
    }
    if (req.url === '/scheduled/monthly' || req.url === '/scheduled/monthly/preview') {
      if (!monthlyCreate) return send(404, {error:'Not found.'})
      if (req.method !== 'POST') return send(405, {error:'Method not allowed.'})
      if (req.headersDistinct.origin?.length !== 1 || req.headers.origin !== origin() ||
          req.headers['content-type'] !== 'application/json') return send(403, {error:'Use the local register.'})
      let data
      try { data = await body(req) } catch { return send(400, {error:'Invalid monthly bill.'}) }
      const save = req.url === '/scheduled/monthly'
      const estimate = monthlyBill(data, save)
      if (!estimate) return send(400, {error:'Enter a negative debit in exact cents and an inclusive range up to 366 days.'})
      if (!save) return send(200, estimate)

      // Two READ COMMITTED statements: if a concurrent insert won the
      // uniqueness race, SELECT receives a fresh snapshot after that wait.
      // No updates, receipts table, new grants, or non-monthly writes.
      const result = (await sql(`BEGIN ISOLATION LEVEL READ COMMITTED;
        INSERT INTO public.monthly_checking_debits (account, series_id, starts_on, ends_on, delta)
        VALUES (:'account', :'id', :'start'::date, :'end'::date, :'delta'::bigint)
        ON CONFLICT (account, series_id) DO NOTHING;
        SELECT CASE WHEN starts_on = :'start'::date AND ends_on = :'end'::date AND delta = :'delta'::bigint
          THEN 'confirmed' ELSE 'conflict' END
        FROM public.monthly_checking_debits WHERE account = :'account' AND series_id = :'id';
        COMMIT;`, data, true)).trim().split('\n')
      if (result.at(-1) !== 'COMMIT') throw new Error()
      if (result.at(-2) === 'conflict') return send(409, {error:'Monthly bill ID already used with different values.'})
      if (result.at(-2) !== 'confirmed') throw new Error()
      return send(200, {id:data.id, ...estimate})
    }
    if (req.url === '/scheduled/cancellation') {
      if (!cancellationRehearsal) return send(404, {error:'Not found.'})
      if (req.method !== 'PUT') return send(405, {error:'Method not allowed.'})
      if (req.headersDistinct.origin?.length !== 1 || req.headers.origin !== origin() ||
          req.headers['content-type'] !== 'application/json') return send(403, {error:'Use the local register to save.'})
      const data = await body(req)
      if (!data || Object.keys(data).sort().join(',') !== 'cancelled,id' ||
          typeof data.id !== 'string' || !/^[a-z0-9-]{1,64}$/.test(data.id) ||
          typeof data.cancelled !== 'boolean') return send(400, {error:'Invalid cancellation request.'})
      // Serialize with schedule edits. The domain operation independently
      // guards check tracking, including a concurrent intent insertion.
      const outcome = (await sql(`BEGIN;
        WITH entry AS (
          SELECT delta, cancelled FROM scheduled_entries
          WHERE account = :'account' AND id = :'id' FOR UPDATE
        )
        SELECT CASE
          WHEN NOT EXISTS (SELECT FROM entry) THEN 'missing'
          WHEN EXISTS (SELECT FROM check_intent WHERE account = :'account' AND check_id = :'id') THEN 'tracked'
          WHEN :'desired'::boolean AND EXISTS (SELECT FROM entry WHERE delta >= 0) THEN 'not-payment'
          ELSE set_scheduled_cancellation(:'account', :'id', :'desired'::boolean)
        END;
        COMMIT;`, {id:data.id, desired:String(data.cancelled)}, true)).trim().split('\n')
      const result = outcome.at(-2)
      if (result === 'missing') return send(404, {error:'Scheduled entry not found in this checking account.'})
      if (result === 'tracked') return send(409, {error:'Tracked checks cannot be cancelled or restored here.'})
      if (result === 'not-payment') return send(409, {error:'Only scheduled payments can be cancelled here.'})
      if (outcome.at(-1) !== 'COMMIT' || !['accepted','replayed'].includes(result)) throw new Error()
      return send(200, {cancelled:data.cancelled})
    }
    if (req.url !== '/scheduled') return send(404, {error:'Not found.'})
    if (req.method === 'GET') return send(200, JSON.parse(await read()))
    if (!(candidate && !candidate.create ? ['PUT'] : ['POST', 'PUT']).includes(req.method)) return send(405, {error:'Method not allowed.'})
    if (req.headersDistinct.origin?.length !== 1 || req.headers.origin !== (candidate?.writeOrigin ?? origin()) || req.headers['content-type'] !== 'application/json') {
      return send(403, {error:'Use the local register to save.'})
    }
    const edit = req.method === 'PUT'
    const data = await body(req)
    if (!valid(data, edit)) return send(400, {error:'Invalid scheduled entry.'})
    if (candidate && edit && !JSON.parse(await read()).some(entry => entry.id === data.id)) {
      return send(404, {error:'Candidate entry not found.'})
    }
    const operation = edit ? 'edit_scheduled_entry' : 'submit_scheduled_create'
    let result
    try {
      result = candidate ? await candidateWrite(edit, data) :
        await sql("SELECT " + operation + "(:'account', :'id', :'date', :'position', :'description', :'delta');", data)
    } catch {
      if (candidate) console.error('Candidate scheduled write could not be confirmed.')
      return send(503, {error:'Database operation could not be confirmed.'})
    }
    if (edit) return send(200, {saved:true})
    const receipt = JSON.parse(result)
    return receipt.conflict ? send(409, {error:'Create ID already used for a different entry.'}) :
      send(200, receipt)
  } catch {
    return send(503, {error:'Database operation could not be confirmed.'})
  }
})
if (candidate) {
  try {
    const allowed = await sql(`SELECT r.rolcanlogin AND NOT
      (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls)
      AND current_user = session_user
      AND NOT EXISTS (SELECT 1 FROM pg_auth_members WHERE member = r.oid)
      AND NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = current_database() AND datdba = r.oid)
      AND NOT EXISTS (SELECT 1 FROM pg_class WHERE relowner = r.oid)
      AND NOT has_schema_privilege(current_user, 'public', 'CREATE')
      FROM pg_roles AS r WHERE rolname = current_user;`)
    if (allowed.trim() !== 't') throw new Error()
    if (candidate.create) {
      const capability = await sql(`SELECT has_function_privilege(current_user,
        'public.candidate_scheduled_create(text,date,bigint,text,bigint)', 'EXECUTE')
        AND NOT has_function_privilege(current_user,
          'public.submit_scheduled_create(text,text,date,bigint,text,bigint)', 'EXECUTE')
        AND NOT has_function_privilege(current_user,
          'public.create_scheduled_entry(text,text,date,bigint,text,bigint)', 'EXECUTE')
        AND NOT has_any_column_privilege(current_user, 'public.workbook_entries', 'SELECT,INSERT,UPDATE')
        AND NOT has_table_privilege(current_user, 'public.workbook_entries', 'DELETE')
        AND NOT has_any_column_privilege(current_user, 'public.scheduled_entries', 'INSERT')
        AND NOT has_table_privilege(current_user, 'public.scheduled_entries', 'DELETE')
        AND NOT has_any_column_privilege(current_user, 'public.scheduled_create_receipts', 'SELECT,INSERT,UPDATE')
        AND NOT has_table_privilege(current_user, 'public.scheduled_create_receipts', 'DELETE');`)
      if (capability.trim() !== 't') throw new Error()
    }
    if (statementImport) {
      const capability = await sql(`SELECT current_setting('server_version_num')::integer >= 180000
        AND has_function_privilege(current_user, '${importCapability}', 'EXECUTE')
        AND NOT has_function_privilege(current_user,
          'public.stage_csv_period(text,text,date,date,numeric,numeric,jsonb)', 'EXECUTE')
        AND NOT has_function_privilege(current_user,
          'public.approve_statement_close(text,date,date,text,text,numeric)', 'EXECUTE')
        AND NOT EXISTS (
          SELECT FROM unnest(ARRAY['public.transfers','public.workbook_entries','public.checkpoints',
            'public.statement_close_provenance','public.csv_period_batches']) AS tables(name)
          WHERE has_any_column_privilege(current_user, name, 'INSERT,UPDATE')
            OR has_table_privilege(current_user, name, 'DELETE,TRUNCATE,TRIGGER,MAINTAIN')
        )
        AND NOT EXISTS (
          SELECT FROM unnest(ARRAY['public.transfers','public.workbook_entries','public.postings',
            'public.csv_period_batches']) AS tables(name)
          WHERE has_any_column_privilege(current_user, name, 'SELECT')
        );`)
      if (capability.trim() !== 't') throw new Error()
    }
    if ((await sql(candidateLogSafe(Boolean(statementImport)) + ';')).trim() !== 't') throw new Error()
    if (candidateForecast) await readCandidateForecast()
    await readRegister('')
  } catch {
    throw new Error('Candidate database connection or role rejected.')
  }
}
server.listen(port, '127.0.0.1', () => console.log(origin()))
