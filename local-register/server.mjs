import { createServer } from 'node:http'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { readFile } from 'node:fs/promises'
import { rehearsal } from './statement-rehearsal.mjs'

const exec = promisify(execFile)
const dbPort = process.env.SCHEDULE_DB_PORT || '5432'
const port = Number(process.env.SCHEDULE_APP_PORT || '4173')
if (!/^\d{1,5}$/.test(dbPort) || Number(dbPort) < 1 || Number(dbPort) > 65535 ||
    !Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid local port')
const account = 'fictional-checking'
const origin = () => 'http://127.0.0.1:' + server.address().port
const assets = new Map([
  ['/', ['register.html', 'text/html']],
  ['/statement-rehearsal.js', ['statement-rehearsal.js', 'text/javascript']],
  ['/register.js', ['register.js', 'text/javascript']],
  ['/exact-usd.js', ['../web/exact-usd.js', 'text/javascript']],
])

// Fixed local, synthetic database. psql quotes all values as SQL literals;
// -f - enables variable interpolation, unlike a SQL command passed via -c.
// Only the opt-in, disposable import connection uses these session settings.
const rehearsalLogOptions = [
  'log_statement=none', 'log_duration=off', 'log_min_duration_statement=-1',
  'log_min_duration_sample=-1', 'log_transaction_sample_rate=0',
  'log_min_error_statement=panic', 'log_min_messages=panic',
  'log_parameter_max_length=0', 'log_parameter_max_length_on_error=0'
].map(option => '-c ' + option).join(' ')
async function sql(query, params = {}, privateRehearsal = false) {
  const args = ['-XAt', '-w', '-v', 'ON_ERROR_STOP=1', '-h', '127.0.0.1',
    '-p', dbPort, '-U', 'postgres', '-d', 'easywind_synthetic', '-f', '-']
  for (const [key, value] of Object.entries({account, ...params})) args.push('-v', key + '=' + value)
  const result = exec('psql', args, {
    timeout: 5000, env: {PATH: process.env.PATH, PGPASSWORD: 'disposable-ci-only',
      ...(privateRehearsal ? {PGOPTIONS:rehearsalLogOptions} : {})}
  })
  result.child.stdin.on('error', () => {})
  result.child.stdin.end(query)
  return (await result).stdout
}
const entryQuery = `SELECT coalesce(json_agg(json_build_object(
  'id', id, 'date', to_char(effective, 'YYYY-MM-DD'), 'position', position::text,
  'description', description, 'delta', delta::text)
  ORDER BY effective, position, id COLLATE "C"), '[]'::json)
  FROM read_scheduled_entries(:'account')`
const read = () => sql(entryQuery + ';')
const readRegister = statement => sql(`SELECT json_build_object(
  'entries', (${entryQuery} WHERE effective <= DATE '2034-12-31'),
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

const server = createServer(async (req, res) => {
  const send = (status, value, type = 'application/json') => {
    res.writeHead(status, {'Content-Type': type, 'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'; form-action 'self'"})
    res.end(type === 'application/json' ? JSON.stringify(value) : value)
  }
  try {
    if ('http://' + req.headers.host !== origin()) return send(403, {error:'Use the loopback URL.'})
    const assetPath = req.url.startsWith('/?') ? '/' : req.url
    if (req.method === 'GET' && assets.has(assetPath)) {
      const [file, mime] = assets.get(assetPath)
      return send(200, await readFile(new URL(file, import.meta.url)), mime + '; charset=utf-8')
    }
    if ((req.url === '/register-state' || req.url.startsWith('/register-state?')) && req.method === 'GET') {
      const requested = new URL(req.url, origin()).searchParams.get('statement') ?? ''
      const statement = /^\d{4}-\d{2}-\d{2}$/.test(requested) ? requested : ''
      return send(200, JSON.parse(await readRegister(statement)))
    }
    if (['/statement-rehearsal', '/statement-rehearsal/preview', '/statement-rehearsal/commit'].includes(req.url)) {
      return await rehearsal(req, send, sql, body, origin(), account)
    }
    if (req.url !== '/scheduled') return send(404, {error:'Not found.'})
    if (req.method === 'GET') return send(200, JSON.parse(await read()))
    if (!['POST', 'PUT'].includes(req.method)) return send(405, {error:'Method not allowed.'})
    if (req.headers.origin !== origin() || req.headers['content-type'] !== 'application/json') {
      return send(403, {error:'Use the local register to save.'})
    }
    const edit = req.method === 'PUT'
    const data = await body(req)
    if (!valid(data, edit)) return send(400, {error:'Invalid scheduled entry.'})
    const operation = edit ? 'edit_scheduled_entry' : 'submit_scheduled_create'
    const result = await sql(
      "SELECT " + operation + "(:'account', :'id', :'date', :'position', :'description', :'delta');", data)
    if (edit) return send(200, {saved:true})
    const receipt = JSON.parse(result)
    return receipt.conflict ? send(409, {error:'Create ID already used for a different entry.'}) :
      send(200, receipt)
  } catch {
    return send(503, {error:'Database operation could not be confirmed.'})
  }
})
server.listen(port, '127.0.0.1', () => console.log(origin()))
