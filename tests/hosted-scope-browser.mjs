import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {mkdtempSync, readFileSync, rmSync} from 'node:fs'
import {createServer} from 'node:https'
import {join, resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {chromium} from 'playwright'

const artifact = resolve(process.argv[2] ?? '.')
const artifactModule = path => import(pathToFileURL(join(artifact, path)).href)
const {assets, statementImportAssets} = await artifactModule('hosted/assets.mjs')
const {registerScopeHeader, publicScopeRequestContext} = await artifactModule('local-register/register-scope.mjs')
const {scopedRegisterHtml, scopedStatementImportHtml} = await artifactModule('local-register/signed-register-html.mjs')
const file = path => readFileSync(join(artifact, path))
const register = file('local-register/register.html').toString()
const statement = file('local-register/candidate-statement-import.html').toString()
const scriptAssets = new Map([...assets, ...statementImportAssets])
scriptAssets.delete('/statement-import')

function profile(year, displayLabel, csvLabel, opening, reserveCents) {
  return {
    version:1, ledgerIncarnation:randomUUID(), accountId:randomUUID(), displayLabel, currency:'USD', reserveCents, opening,
    register:{firstDay:`${year}-01-01`,lastDay:`${year}-12-31`},
    edit:{firstDay:`${year}-04-01`,lastDay:`${year}-04-30`},
    forecast:{firstClose:`${year}-03-31`,lastDay:`${year}-05-01`,maxDays:7},
    statementImport:{firstDay:`${year}-04-01`,lastDay:`${year}-04-30`,maxDays:3,csvLabel},
  }
}
const alpha = profile(2044, '<img src="https://external.invalid/fixture"> & Alpha', 'Alpha, "CSV" <checking>',
  'approved-closes', '9007199254740993')
const beta = profile(2048, 'Beta & <checking>', 'Beta <CSV>', 'unavailable', '527')
const date = '2044-04-02', close = '2044-03-31', end = '2044-04-02'
const row = {id:'entry', date, position:'12', description:'<Synthetic row>', delta:'-2'}
const empty = {entries:[], closes:[], checks:[], needsReview:false}
const opening = '9007199254740993'
const previewToken = 'a'.repeat(64)
let active = alpha, returned = alpha, importPreview, badRange = false, loseConfirm = false, loseSave = false
let malformedSave = false
let storedRow = row
const requests = []
const incoming = []
const unexpected = []
let staleWrites = 0
const scratch = mkdtempSync(join(resolve(process.env.HOSTED_TEST_SCRATCH ?? '.'), 'scoped-ui-'))
let browser, server

try {
  const key = join(scratch,'key.pem'), cert = join(scratch,'cert.pem')
  execFileSync('openssl', ['req','-x509','-nodes','-newkey','rsa:2048','-days','1',
    '-subj','/CN=ui.fixture.invalid','-addext','subjectAltName=DNS:ui.fixture.invalid','-keyout',key,'-out',cert], {stdio:'ignore'})
  server = createServer({key:readFileSync(key),cert:readFileSync(cert)}, async (req, res) => {
    const url = new URL(req.url, 'https://localhost')
    const send = (type, body, status = 200) => {
      res.writeHead(status, {'Content-Type':type,'Cache-Control':'no-store'})
      res.end(body)
    }
    const json = (data, status, scope = returned) => send('application/json', JSON.stringify({scope,data}), status)
    if (url.pathname === '/') return send('text/html', scopedRegisterHtml(register, active))
    if (url.pathname === '/statement-import') return send('text/html', scopedStatementImportHtml(statement, active))
    const asset = scriptAssets.get(url.pathname)
    if (asset) return send(asset[1], file(asset[0]))
    if (url.pathname === '/favicon.ico') return send('text/plain', '', 404)
    requests.push(url.pathname + url.search)
    if (url.pathname === '/register-state') {
      if (!url.search) return json(active === alpha ? {...empty, entries:[storedRow]} : empty)
      const statement = url.searchParams.get('statement'), end = url.searchParams.get('end')
      return json({...empty, entries:[storedRow], closes:[{date:statement,balance:opening}],
        range:{statement,end:badRange ? '2044-04-04' : end}})
    }
    if (url.pathname === '/saved-statement-closes') {
      return json(active === alpha ? [{date:close,balance:opening}] : [])
    }
    if (['/statement-import/preview','/statement-import/confirm','/scheduled'].includes(url.pathname)) {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const data = JSON.parse(Buffer.concat(chunks))
      const precondition = req.headers[registerScopeHeader.toLowerCase()]
      if (precondition !== publicScopeRequestContext(active)) {
        staleWrites++
        return json(null, 409, active)
      }
      incoming.push({path:url.pathname,data})
      if (url.pathname === '/statement-import/preview') return json(importPreview)
      if (url.pathname === '/statement-import/confirm') {
        if (loseConfirm) return json({result:'accepted',end:data.end}, 200, beta)
        return json({result:'replayed',end:data.end})
      }
      if (malformedSave) return send('application/json', JSON.stringify({scope:beta}), 409)
      if (loseSave) return json(null, 503)
      storedRow = data
      return json({saved:true})
    }
    unexpected.push(url.pathname)
    return send('text/plain', '', 404)
  }).listen(0,'127.0.0.1')
  await once(server,'listening')
  const origin = 'https://ui.fixture.invalid:' + server.address().port
  browser = await chromium.launch({
    ...(process.env.HOSTED_TEST_CHROMIUM ?
      {executablePath:process.env.HOSTED_TEST_CHROMIUM} : {channel:'chromium'}),
    args:['--no-proxy-server','--host-resolver-rules=MAP ui.fixture.invalid 127.0.0.1, MAP * ~NOTFOUND'],
  })
  const context = await browser.newContext({ignoreHTTPSErrors:true,serviceWorkers:'block'})
  await context.route('**/*', route => {
    if (new URL(route.request().url()).origin === origin) return route.continue()
    unexpected.push(route.request().url())
    return route.abort()
  })
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  const loc = selector => page.locator(selector)
  const text = (selector, value) => page.waitForFunction(({selector,value}) =>
    document.querySelector(selector)?.textContent === value, {selector,value}, {timeout:8000})
  const navigate = path => page.goto(origin + path)
  const rangePath = '/?statement=' + close + '&end=' + end
  const staleMessage = 'Account scope changed. Reload this page and check what was saved before trying again.'
  const pass = message => console.log('PASS ' + message)

  console.log('Chromium ' + browser.version() + ' · Node ' + process.version)
  await navigate('/')
  assert.equal(await page.evaluate(() => window.isSecureContext), true)
  await text('h1', alpha.displayLabel)
  await text('#default-horizon', 'USD · Reserve $90,071,992,547,409.93')
  await text('#opening-status', 'No approved opening selected. No forecast shown.')
  assert.equal(await loc('#forecast').textContent(), '')
  assert.equal(await loc('h1 img, #opening-choice option').count(), 0)
  assert.equal(await loc('#entries tr').count(), 1)
  await navigate(rangePath)
  await text('#forecast', 'Ending $90,071,992,547,409.91 · Low $90,071,992,547,409.91 · Below reserve')
  assert.equal(await loc('#entries tr td').last().textContent(), 'Read only')
  assert.equal(await loc('[name=close]').getAttribute('min'), close)
  assert.equal(await loc('[name=end]').getAttribute('max'), alpha.forecast.lastDay)
  const beforeRange = requests.filter(path => path.startsWith('/register-state')).length
  await navigate('/?statement=' + close + '&end=2044-04-12')
  await text('#opening-status', 'Approved forecast range unavailable. Choose a saved close and an eligible end date. No forecast shown.')
  assert.equal(requests.filter(path => path.startsWith('/register-state')).length, beforeRange)
  assert.equal(await loc('#forecast').textContent(), '')
  badRange = true
  await navigate(rangePath)
  await text('#opening-status', 'Register unavailable for this account scope.')
  assert.equal(await loc('#entries tr').count(), 0)
  badRange = false
  for (const scope of [beta, {...alpha, forecast:{...alpha.forecast,maxDays:6}}, null]) {
    returned = scope
    await navigate('/')
    await text('#opening-status', 'Register unavailable for this account scope.')
    assert.equal(await loc('#entries tr').count(), 0)
  }
  pass('Literal account label, exact reserve and low above 2^53 cents, date bounds, read-only forecast, and account, window or range mismatch refusals')

  returned = alpha
  await navigate('/')
  await page.getByRole('button',{name:'Edit <Synthetic row>'}).click()
  assert.equal(await loc('#entry [name=date]').getAttribute('min'), alpha.edit.firstDay)
  await loc('#entry [name=amount]').fill('-0.03')
  loseSave = true
  await loc('#save').click()
  await text('#status','Save could not be confirmed. Retry the same entry.')
  assert.equal(await loc('#entry [name=amount]').isDisabled(), true)
  loseSave = false
  malformedSave = true
  const malformed = page.waitForResponse(response =>
    response.url().endsWith('/scheduled') && response.status() === 409)
  await page.getByRole('button',{name:'Retry same save'}).click()
  await malformed
  await text('#status','Save could not be confirmed. Retry the same entry.')
  malformedSave = false
  await page.getByRole('button',{name:'Retry same save'}).click()
  await text('#status','Saved to the database.')
  const edits = incoming.filter(request => request.path === '/scheduled')
  assert.equal(edits.length, 3)
  assert.deepEqual(edits[0],edits[1])
  assert.deepEqual(edits[1],edits[2])
  assert.deepEqual(edits[2].data, {...row,delta:'-3'})
  await page.getByRole('button',{name:'Edit <Synthetic row>'}).click()
  await loc('#entry [name=amount]').fill('-0.04')
  loseSave = true
  await loc('#save').click()
  await text('#status','Save could not be confirmed. Retry the same entry.')
  active = returned = {...alpha, edit:{...alpha.edit,firstDay:'2044-04-02'}}
  await page.getByRole('button',{name:'Retry same save'}).click()
  await text('#status',staleMessage)
  assert.equal(staleWrites,1)
  assert.equal(await loc('#save').isDisabled(),true)
  assert.equal(await loc('#cancel').isDisabled(),true)
  assert.equal(await loc('#entry [name=amount]').isDisabled(),true)
  assert.equal(await page.getByRole('button',{name:'Edit <Synthetic row>'}).count(),0)
  assert.equal(incoming.filter(request => request.path === '/scheduled').length,4)
  active = returned = alpha
  loseSave = false
  storedRow = row
  pass('Edit retries the identical payload after 503 or malformed 409, then disables controls and prompts reload on a valid stale-scope 409')

  const csv = label => 'date,account,description,amount\n' + date + ',"' +
    label.replaceAll('"','""') + '",<Synthetic import>,+0.01'
  const statementFields = {batch:'fixture',start:'2044-04-01',end:date,
    opening:'90071992547409.93',closing:'90071992547409.94',csv:csv(alpha.statementImport.csvLabel)}
  importPreview = {preview:previewToken, end:date, calculated:'9007199254740994',
    rows:[{date,description:'<Synthetic import>',delta:'1'}]}
  await navigate('/statement-import')
  await text('h1','Import a statement for ' + alpha.displayLabel)
  assert.equal(await loc('[name=start]').getAttribute('min'), alpha.statementImport.firstDay)
  for (const [name,value] of Object.entries({...statementFields, csv:csv(beta.statementImport.csvLabel)})) {
    await loc('[name=' + name + ']').fill(value)
  }
  await loc('#preview').click()
  await text('#import-status','Use the displayed CSV account label and dates within the statement period.')
  assert.equal(incoming.filter(request => request.path.startsWith('/statement-import')).length,0)
  await loc('[name=csv]').fill(statementFields.csv)
  await loc('[name=end]').fill('2044-04-08')
  await loc('#preview').click()
  await text('#import-status','Choose a statement period within this account’s date and length limits.')
  await loc('[name=end]').fill(date)
  returned = null
  await loc('#preview').click()
  await text('#import-status','Account scope could not be confirmed.')
  assert.equal(await loc('#confirm').isDisabled(), true)
  returned = alpha
  await loc('#preview').click()
  await text('#import-status','1 row reconciles to $90,071,992,547,409.94. Nothing saved.')
  assert.equal(await loc('#import-rows td').nth(1).textContent(),'<Synthetic import>')
  assert.deepEqual(incoming.at(-1).data,statementFields)
  loseConfirm = true
  await loc('#confirm').click()
  await text('#import-status','Statement import could not be confirmed. Retry the same statement.')
  assert.equal(await loc('[name=csv]').getAttribute('readonly'), '')
  assert.equal(await loc('#preview').isDisabled(), true)
  assert.equal(await loc('#saved-forecast').isVisible(), false)
  loseConfirm = false
  await page.getByRole('button',{name:'Retry same statement import'}).click()
  await text('#import-status','This statement was already saved.')
  assert.deepEqual(incoming.at(-1),incoming.at(-2))
  assert.deepEqual(incoming.at(-1).data,{...statementFields,preview:previewToken})
  assert.equal(await loc('#saved-forecast').getAttribute('href'),'/?statement=2044-04-02&end=2044-04-03')
  // Leave a fresh uncertain confirmation in the same browser context.
  await loc('#preview').click()
  await text('#import-status','1 row reconciles to $90,071,992,547,409.94. Nothing saved.')
  loseConfirm = true
  await loc('#confirm').click()
  await text('#import-status','Statement import could not be confirmed. Retry the same statement.')
  const count = incoming.length
  const revised = {...alpha, statementImport:{...alpha.statementImport,firstDay:'2044-04-02'}}
  active = returned = revised
  const refused = page.waitForResponse(response =>
    response.url().endsWith('/statement-import/confirm') && response.status() === 409)
  await page.getByRole('button',{name:'Retry same statement import'}).click()
  await refused
  await text('#import-status',staleMessage)
  assert.equal(staleWrites,2)
  assert.equal(await loc('#confirm').isDisabled(),true)
  assert.equal(await loc('#preview').isDisabled(),true)
  assert.equal(await loc('[name=csv]').getAttribute('readonly'),'')
  assert.equal(await loc('#saved-forecast').isVisible(), false)
  for (const projection of [revised, beta]) {
    active = returned = projection
    await navigate('/statement-import')
    await text('h1','Import a statement for ' + projection.displayLabel)
    assert.equal(await loc('#confirm').isDisabled(), true)
    assert.equal(await loc('[name=csv]').inputValue(), '')
  }
  assert.equal(incoming.length,count)
  assert.deepEqual(await page.evaluate(() => Object.keys(sessionStorage)), [])
  pass('Import retries the identical payload after a mismatched 2xx, then disables review and confirm and prompts reload on a valid stale-scope 409')

  const betaDay = '2048-04-30'
  const betaCsv = `date,account,description,amount
${betaDay},${beta.statementImport.csvLabel},Second fixture,+1.00`
  importPreview = {preview:previewToken,end:betaDay,calculated:'101',rows:[
    {date:betaDay,description:'Second fixture',delta:'100'},
  ]}
  loseConfirm = false
  for (const [name,value] of Object.entries({batch:'beta',start:betaDay,end:betaDay,
    opening:'0.01',closing:'1.01',csv:betaCsv})) await loc('[name=' + name + ']').fill(value)
  await loc('#preview').click()
  await text('#import-status','1 row reconciles to $1.01. Nothing saved.')
  await loc('#confirm').click()
  await text('#import-status','This statement was already saved.')
  assert.equal(await loc('#saved-forecast').isVisible(), false)

  await navigate('/')
  await text('#default-horizon','USD · Reserve $5.27')
  await text('#status','No scheduled entries in this range.')
  await text('#opening-status','No approved opening selected. No forecast shown.')
  assert.equal(await loc('#forecast-range, #saved-close-picker').count(),0)
  const used = requests.length
  for (const projection of [undefined, {...beta,ledgerIncarnation:undefined}, {...beta,ledgerIncarnation:'fixture-only'},
    {...beta,reserveCents:527}, {...beta,privateConnection:'fixture-only'}]) {
    active = projection
    await navigate('/')
    await text('#opening-status','Account scope unavailable.')
    await navigate('/statement-import')
    await text('#import-status','Account scope unavailable.')
    assert.equal(await loc('#statement').isVisible(), false)
    assert.equal(await loc('#confirm').isDisabled(), true)
  }
  assert.equal(requests.length,used)
  assert.deepEqual(unexpected, [])
  assert.deepEqual(errors, [])
  pass('The second profile previews and replays its own period, has no approved forecast link or opening controls, and shows an empty register with its own reserve. Missing and malformed projections issue no data or external requests')
} finally {
  await browser?.close()
  if (server) await new Promise(resolve => server.close(resolve))
  rmSync(scratch,{recursive:true,force:true})
}
