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
const initial = 'cedar-walkthrough-v1'
const next = 'cedar-followup-v1'
const fixtures = new Map([
  [initial, {fixture, csv, label:'Cedar statement 1: 2034-02-27 through 2034-03-01'}],
  [next, {
    fixture:Object.freeze({
      start:'2034-03-02', end:'2034-03-31', account:'Cedar Checking', opening:'2550.00', closing:'2800.01'
    }),
    csv:[
      'date,account,description,amount',
      '2034-03-02,Cedar Checking,Demo payroll,+400.00',
      '2034-03-15,Cedar Checking,Demo groceries,-125.01',
      '2034-03-31,Cedar Checking,Demo transit pass,-24.98',
      ''
    ].join('\r\n'),
    label:'Cedar statement 2: 2034-03-02 through 2034-03-31'
  }]
])
const enabled = process.env.SCHEDULE_STATEMENT_REHEARSAL === '1'
const parsed = new Map()
async function parseFixture(batch) {
  if (!parsed.has(batch)) {
    const {fixture, csv} = fixtures.get(batch)
    const parser = await readFile(new URL('../web/csv-parser.js', import.meta.url), 'utf8')
    // Execute only the checked-in parser, passing the fixture as data.
    const result = runInNewContext(parser + '\npreviewCsv(csv)', {csv}, {timeout:1000})
    if (result.errors.length || !result.rows.length ||
        result.rows.some(([,day,account]) => account !== fixture.account || day < fixture.start || day > fixture.end)) {
      throw new Error('Invalid bundled rehearsal fixture')
    }
    parsed.set(batch, result.rows)
  }
  return parsed.get(batch)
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
  if (req.method === 'GET' && req.url === '/statement-rehearsal') {
    const choices = await Promise.all(Array.from(fixtures, async ([id, {label, fixture}]) =>
      ({id, label, fixture, rows:await parseFixture(id)})))
    return send(200, {fixture:choices[0].fixture, rows:choices[0].rows, choices})
  }
  if (req.method !== 'POST') return send(405, {error:'Method not allowed.'})
  if (req.headers.origin !== origin || req.headers['content-type'] !== 'application/json') {
    return send(403, {error:'Use the local register to rehearse the import.'})
  }
  const input = await body(req)
  const opening = cents(input?.opening)
  const closing = cents(input?.closing)
  const keys = input && Object.keys(input).sort().join(',')
  if (!['closing,opening','closing,fixture,opening'].includes(keys) ||
      opening === null || closing === null) return send(400, {error:'Enter both statement balances in dollars and cents.'})
  const batch = keys === 'closing,opening' ? initial : input.fixture
  if (!fixtures.has(batch)) return send(400, {error:'Choose a bundled fictional statement.'})
  const {fixture} = fixtures.get(batch)
  const rows = await parseFixture(batch)
  if (batch === next) {
    const prior = opening === cents(fixture.opening) && await sql(`SELECT EXISTS (
      SELECT FROM read_statement_closes(:'account')
      WHERE period_end = :'prior' AND source = 'csv-period-v1'
        AND source_object = :'previous' AND approved_balance = :'opening'
        AND NOT needs_review
    );`, {prior:fixtures.get(initial).fixture.end, previous:initial, opening:String(opening)}, true)
    if (!prior || prior.trim() !== 't') return send(422, {
      error:'Opening must match the approved, valid first Cedar statement close. Nothing was saved.'
    })
  }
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
