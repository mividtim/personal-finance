import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'

// The same public Cedar walkthrough rows used by the offline CSV demo.
// The statement balances come from the independent fictional statement,
// not from calculating the result we expect to match.
const fixture = Object.freeze({
  start: '2034-02-27', end: '2034-03-01',
  account: 'Cedar Checking', opening: '2375.00', closing: '2550.00'
})
const csv = [
  'date,account,description,amount',
  '2034-02-27,Cedar Checking,Demo reimbursement,+325.00',
  '2034-02-28,Cedar Checking,Demo groceries,-105.50',
  '2034-03-01,Cedar Checking,Demo transit pass,-44.50',
  ''
].join('\r\n')
const batch = 'cedar-walkthrough-v1'
const enabled = process.env.SCHEDULE_STATEMENT_REHEARSAL === '1'
let parsed
async function parseFixture() {
  if (!parsed) {
    const parser = await readFile(new URL('../web/csv-parser.js', import.meta.url), 'utf8')
    // Execute only the checked-in parser, passing the fixture as data.
    parsed = runInNewContext(parser + '\npreviewCsv(csv)', {csv}, {timeout:1000})
    if (parsed.errors.length || !parsed.rows.length ||
        parsed.rows.some(([,day,account]) => account !== fixture.account || day < fixture.start || day > fixture.end)) {
      parsed = null
      throw new Error('Invalid bundled rehearsal fixture')
    }
  }
  return parsed.rows
}

const cents = value => typeof value === 'string' && /^-?\d{1,12}\.\d{2}$/.test(value)
  ? BigInt(value.replace('.', '')) : null

export async function rehearsal(req, send, sql, body, origin, account) {
  if (!enabled) return send(404, {error:'Not found.'})
  // Opt-in is for the original disposable full-role app only. Restricted
  // restores must not gain a grant or switch to a stronger role.
  const available = await sql(`SELECT current_user = 'postgres' AND session_user = current_user
    AND (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AND
    coalesce(has_function_privilege(to_regprocedure(
      'public.stage_csv_period(text,text,date,date,numeric,numeric,jsonb)'), 'EXECUTE'), false)
    AND coalesce(has_table_privilege(to_regclass('public.csv_period_batches'), 'INSERT'), false);`)
  if (available.trim() !== 't') return send(404, {error:'Not found.'})
  const rows = await parseFixture()
  if (req.method === 'GET' && req.url === '/statement-rehearsal') return send(200, {fixture, rows})
  if (req.method !== 'POST') return send(405, {error:'Method not allowed.'})
  if (req.headers.origin !== origin || req.headers['content-type'] !== 'application/json') {
    return send(403, {error:'Use the local register to rehearse the import.'})
  }
  const input = await body(req)
  const opening = cents(input?.opening)
  const closing = cents(input?.closing)
  if (!input || Object.keys(input).sort().join(',') !== 'closing,opening' ||
      opening === null || closing === null) return send(400, {error:'Enter both statement balances in dollars and cents.'})
  const calculated = rows.reduce((sum,row) => sum + BigInt(row[4]), opening)
  const discrepancy = calculated - closing
  if (req.url === '/statement-rehearsal/preview') {
    return send(200, {calculated:String(calculated), discrepancy:String(discrepancy)})
  }
  if (req.url !== '/statement-rehearsal/commit') return send(404, {error:'Not found.'})
  if (discrepancy !== 0n) return send(422, {error:'Statement does not reconcile. Nothing was saved.'})
  const result = (await sql(`SELECT stage_csv_period(:'account', :'batch', :'start', :'end',
    :'opening', :'closing', :'rows');`, {
    batch, start:fixture.start, end:fixture.end, opening:String(opening), closing:String(closing),
    rows:JSON.stringify(rows.map(([record, day, , description, delta]) => [record, day, account, description, delta]))
  }, true)).trim()
  if (result !== 'accepted' && result !== 'replayed') throw new Error('Unexpected rehearsal receipt')
  return send(200, {result, end:fixture.end})
}
