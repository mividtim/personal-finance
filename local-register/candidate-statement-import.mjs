import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { Script, createContext } from 'node:vm'
import { calendarDay } from './candidate-config.mjs'

const maxBodyBytes = 256 * 1024
const maxRowsBytes = 240 * 1024
const firstDay = '2034-01-01'
const lastDay = '2034-12-31'
const account = 'fictional-checking'
const invalid = {error:'Enter a valid, reconciled fictional checking statement.'}
const cents = value => typeof value === 'string' && value === value.trim() && /^-?\d{1,12}\.\d{2}$/.test(value) ?
  BigInt(value.replace('.', '')) : null

export const importCapability = 'public.candidate_stage_csv_period(text,date,date,numeric,numeric,jsonb)'
const statement = `WITH payload AS (
  SELECT convert_from(decode($1, 'base64'), 'UTF8')::jsonb AS data
)
SELECT public.candidate_stage_csv_period(data->>'batch', (data->>'start')::date,
  (data->>'end')::date, (data->>'opening')::numeric, (data->>'closing')::numeric, data->'rows')
FROM payload`

async function importBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req.iterator({destroyOnReturn:false})) {
    size += chunk.length
    if (size > maxBodyBytes) {
      req.resume()
      return null
    }
    chunks.push(chunk)
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(Buffer.concat(chunks)))
  } catch {
    return null
  }
}

export async function createStatementImport(runBoundImport) {
  const parser = await readFile(new URL('../web/csv-parser.js', import.meta.url), 'utf8')
  const parse = new Script(parser + '\npreviewCsv(csv)')

  return async (req, send, confirm) => {
    const data = await importBody(req)
    const fields = confirm ? 'batch,closing,csv,end,opening,preview,start' : 'batch,closing,csv,end,opening,start'
    if (!data || Object.keys(data).sort().join(',') !== fields) return send(400, invalid)
    const {batch, start, end, csv} = data
    const opening = cents(data.opening), closing = cents(data.closing)
    if (typeof start !== 'string' || typeof end !== 'string') return send(400, invalid)
    const span = (calendarDay(end) - calendarDay(start)) / 86400000
    if (typeof batch !== 'string' || batch !== batch.trim() || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(batch) ||
        !Number.isInteger(span) ||
        start < firstDay || end > lastDay || span < 0 || span > 61 ||
        opening === null || closing === null || typeof csv !== 'string' ||
        !csv.isWellFormed() || csv.includes('\0')) return send(400, invalid)

    const {rows, errors} = parse.runInContext(createContext({csv}), {timeout:1000})
    if (!rows?.length || errors.length || rows.some(([,day,acct,description]) =>
      day < start || day > end || acct !== account || /[\x00-\x1f\x7f]/.test(description))) {
      return send(400, invalid)
    }
    const distinct = new Set(rows.map(([,day,,description,delta]) => JSON.stringify([day,description,delta])))
    // Leave space for the whitespace PostgreSQL adds when rendering jsonb.
    if (distinct.size !== rows.length || Buffer.byteLength(JSON.stringify(rows)) > maxRowsBytes) {
      return send(400, invalid)
    }
    const calculated = rows.reduce((total,row) => total + BigInt(row[4]), opening)
    if (calculated !== closing) return send(422, invalid)
    const payload = JSON.stringify({batch,start,end,opening:String(opening),closing:String(closing),rows})
    // Bind confirmation to the reviewed statement. Authorization comes from
    // the signed owner and exact origin checks, independent of this digest.
    const preview = createHash('sha256').update(payload).digest('hex')
    if (!confirm) {
      return send(200, {preview, end, calculated:String(calculated),
        rows:rows.map(([,date,,description,delta]) => ({date,description,delta}))})
    }
    if (data.preview !== preview) return send(400, {error:'Preview this statement again before confirming.'})
    try {
      const result = (await runBoundImport(statement, Buffer.from(payload).toString('base64'))).trim()
      if (result === 'accepted' || result === 'replayed') return send(200, {result, end})
    } catch (error) {
      const sqlstate = /(?:^|: )ERROR:[ \t]+([0-9A-Z]{5})[ \t]*\r?$/m.exec(error.stderr ?? '')?.[1]
      if (sqlstate === '23505') {
        return send(409, {error:'The statement period or reference is already in use.'})
      }
      if (sqlstate === '22023') return send(422, invalid)
    }
    return send(503, {error:'Statement import could not be confirmed. Retry the same statement.'})
  }
}
