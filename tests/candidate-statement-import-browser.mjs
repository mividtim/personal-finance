import assert from 'node:assert/strict'
import {execFileSync, spawn} from 'node:child_process'
import {createHash, generateKeyPairSync, randomBytes, sign, X509Certificate} from 'node:crypto'
import {once} from 'node:events'
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {request} from 'node:http'
import {createServer} from 'node:https'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {chromium} from 'playwright'

const port = process.env.SCHEDULE_DB_PORT
assert.ok(/^[1-9][0-9]{0,4}$/.test(port ?? ''), 'Disposable PostgreSQL port required')
const user = 'easywind_candidate_import'
const password = randomBytes(24).toString('hex')
const psql = (input, role = 'postgres') => execFileSync('psql', ['-XAtw', '-v', 'ON_ERROR_STOP=1',
  '-h', '127.0.0.1', '-p', port, '-U', role, '-d', 'easywind_synthetic'], {
  input, encoding:'utf8', env:{PATH:process.env.PATH,
    PGPASSWORD:role === user ? password : 'disposable-ci-only'}, stdio:['pipe','pipe','ignore']
}).trim()
const account = 'fictional-checking'
const scope = {account, firstClose:'2033-12-31', lastDay:'2035-12-31'}
const capability = 'public.candidate_forecast_snapshot(text,date,date,date,date)'
const importFunction = 'public.candidate_stage_csv_period(text,date,date,numeric,numeric,jsonb)'
const grantImport = () => psql(`GRANT EXECUTE ON FUNCTION ${importFunction} TO ${user};`)
psql(`
  CREATE ROLE ${user} LOGIN PASSWORD '${password}';
  INSERT INTO accounts(id,currency) VALUES ('fictional-checking','USD'), ('unrelated-checking','USD');
  INSERT INTO checkpoints(account,through_day,balance) VALUES
    ('fictional-checking','2034-02-26',237500), ('unrelated-checking','2034-02-26',33333);
  INSERT INTO scheduled_entries(account,id,effective,position,description,delta) VALUES
    ('fictional-checking','demo-bank-fee','2034-04-01',1,'Fictional bank fee',-11);
` + readFileSync('tests/restricted-pg18-role.sql','utf8').replace(/\bpostgres\b/g,user))
for (const file of ['tests/scoped-register-rls.sql', 'db/optional/candidate-scope.sql',
  'db/optional/candidate-forecast-read.sql', 'db/optional/candidate-statement-import.sql']) psql(readFileSync(file,'utf8'))
// The loopback rehearsal supports a single login. Activate only one DBA
// capability at a time on that login. The packaged handler uses separate logins.
psql(`INSERT INTO easywind_scope.capability (login_role, capability, account, first_day, last_day)
  VALUES ('${user}', 'forecast', '${account}', '${scope.firstClose}', '${scope.lastDay}');`)
const activateForecast = () => psql(`UPDATE easywind_scope.capability SET
  capability = 'forecast', first_day = '${scope.firstClose}', last_day = '${scope.lastDay}'
  WHERE login_role = '${user}'::regrole;`)
const activateImport = () => psql(`UPDATE easywind_scope.capability SET
  capability = 'import', first_day = '2034-01-01', last_day = '2034-12-31'
  WHERE login_role = '${user}'::regrole;`)
psql(`GRANT EXECUTE ON FUNCTION ${capability} TO ${user};`)
const logProfile = {
  log_statement:'none', log_duration:'off', log_min_duration_statement:'-1',
  log_min_duration_sample:'-1', log_transaction_sample_rate:'0',
  log_parameter_max_length:'0', log_parameter_max_length_on_error:'0',
  log_error_verbosity:'terse', log_min_messages:'error', log_min_error_statement:'panic'
}
psql(Object.entries(logProfile).map(([name,value]) =>
  `ALTER ROLE ${user} IN DATABASE easywind_synthetic SET ${name} = '${value}';`).join('\n'))
const snapshot = () => psql(`SELECT json_build_array(
  (SELECT json_agg(w ORDER BY account,workbook,sheet,source_row) FROM workbook_entries w),
  (SELECT json_agg(c ORDER BY account,through_day) FROM checkpoints c),
  (SELECT json_agg(p ORDER BY account,period_end) FROM statement_close_provenance p),
  (SELECT json_agg(b ORDER BY account,batch_key) FROM csv_period_batches b),
  (SELECT json_agg(s ORDER BY account,id) FROM scheduled_entries s));`)
const totals = () => JSON.parse(psql(`SELECT json_build_array(
  (SELECT count(*) FROM postings WHERE account = 'fictional-checking'),
  (SELECT count(*) FROM checkpoints WHERE account = 'fictional-checking'),
  (SELECT count(*) FROM statement_close_provenance WHERE account = 'fictional-checking'),
  (SELECT count(*) FROM csv_period_batches WHERE account = 'fictional-checking'),
  (SELECT count(*) FROM postings WHERE account = 'unrelated-checking')
);`))
const initial = snapshot()

const keys = generateKeyPairSync('rsa',{modulusLength:2048})
const identity = {issuer:'https://statement-access.example',audience:'candidate-statement',ownerSubject:'owner'}
const now = Math.floor(Date.now()/1000)
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url')
function assertion(subject) {
  const data = encode({alg:'RS256',kid:'fixture'})+'.'+encode({
    iss:identity.issuer,aud:[identity.audience],sub:subject,email:'owner@example.invalid',type:'app',iat:now,nbf:now,exp:now+600})
  return data+'.'+sign('sha256',Buffer.from(data),keys.privateKey).toString('base64url')
}

const fixtureHost = 'statement.example.test'
const localHost = '127.0.0.1:4180'
const header = 'cf-access-jwt-assertion'
const owner = assertion('owner')
let forwardedHost = localHost
let forwardedAssertion = owner
let forwardedOrigin = null
let target, proxy, browser
let appErrors = ''
const apps = new Set()
const dir = mkdtempSync(join(process.env.CANDIDATE_SCRATCH_DIR ?? tmpdir(),'candidate-statement-rehearsal-'))
const bundle = join(dir,'trust.json')
writeFileSync(bundle, JSON.stringify({
  issuedAt:now-60,expiresAt:now+600,keys:[{kid:'fixture',alg:'RS256',notBefore:now-60,notAfter:now+600,
    pem:keys.publicKey.export({type:'spki',format:'pem'})}]
}), {mode:0o600})

async function start(origin, importMode, expectRejection = false, forecast = scope) {
  const env = {PATH:process.env.PATH,SCHEDULE_APP_PORT:'0',SCHEDULE_GATEWAY_OWNER:'1',
    SCHEDULE_GATEWAY_CONFIG:JSON.stringify(identity),SCHEDULE_CANDIDATE_KEY_BUNDLE:bundle,
    SCHEDULE_CANDIDATE_MODE:'synthetic',SCHEDULE_CANDIDATE_LOCAL_HOST:localHost,
    SCHEDULE_CANDIDATE_WRITE_ORIGIN:origin,SCHEDULE_CANDIDATE_DB_HOST:'127.0.0.1',
    SCHEDULE_CANDIDATE_DB_PORT:port,SCHEDULE_CANDIDATE_DB_USER:user,
    SCHEDULE_CANDIDATE_DB_NAME:'easywind_synthetic',SCHEDULE_CANDIDATE_DB_PASSWORD:password,
    SCHEDULE_CHECK_INTENT_REHEARSAL:'1',SCHEDULE_MONTHLY_REHEARSAL:'1',
    SCHEDULE_CANCELLATION_REHEARSAL:'1',SCHEDULE_CARD_PAYOFF_REHEARSAL:'1',
    SCHEDULE_PURCHASE_TIMING_REHEARSAL:'1'}
  if (forecast !== undefined) env.SCHEDULE_CANDIDATE_FORECAST_READ = JSON.stringify(forecast)
  if (importMode !== undefined) env.SCHEDULE_CANDIDATE_STATEMENT_IMPORT = importMode
  const app = spawn(process.execPath,['local-register/candidate.mjs'],{env,stdio:['ignore','pipe','pipe']})
  apps.add(app)
  app.stderr.on('data', data => {appErrors += data})
  app.once('exit', () => apps.delete(app))
  const startup = await Promise.race([
    once(app.stdout,'data').then(([data]) => ({target:data.toString().trim()})),
    once(app,'close').then(([code]) => ({code})),
  ])
  if (expectRejection) assert.equal(startup.code,1,'Bad candidate configuration started listening')
  else assert.match(startup.target ?? '', /^http:\/\/127\.0\.0\.1:\d+$/,'Candidate failed to start')
  return startup.target
}

try {
  const cert = join(dir,'cert.pem'), key = join(dir,'key.pem')
  execFileSync('openssl',['req','-x509','-nodes','-newkey','rsa:2048','-days','1',
    '-subj','/CN='+fixtureHost,'-addext','subjectAltName=DNS:'+fixtureHost,'-keyout',key,'-out',cert],{stdio:'ignore'})
  const certificate = readFileSync(cert)
  const pin = createHash('sha256').update(new X509Certificate(certificate).publicKey.export({
    type:'spki',format:'der'})).digest('base64')
  proxy = createServer({key:readFileSync(key),cert:certificate}, (incoming,res) => {
    const headers = {...incoming.headers,host:forwardedHost}
    delete headers[header]
    if (forwardedAssertion !== undefined) headers[header] = forwardedAssertion
    if (forwardedOrigin !== null) {
      delete headers.origin
      if (forwardedOrigin !== undefined) headers.origin = forwardedOrigin
    }
    const forward = request(target+incoming.url,{method:incoming.method,headers}, upstream => {
      res.writeHead(upstream.statusCode,upstream.headers)
      upstream.pipe(res)
    })
    forward.on('error', () => {res.writeHead(502);res.end()})
    incoming.pipe(forward)
  }).listen(0,'127.0.0.1')
  await once(proxy,'listening')
  const origin = 'https://'+fixtureHost+':'+proxy.address().port
  await start(origin,'1',true) // The restricted login initially has no import grant.
  grantImport()
  await start(origin,'true',true)
  await start(origin,'1',true,null)
  target = await start(origin,undefined)
  browser = await chromium.launch({executablePath:process.env.CANDIDATE_CHROMIUM_PATH,args:[
    '--no-proxy-server','--host-resolver-rules=MAP '+fixtureHost+' 127.0.0.1',
    '--ignore-certificate-errors-spki-list='+pin]})
  console.log('Chromium '+browser.version()+' · Node '+process.version+' · PostgreSQL '+psql('SHOW server_version;'))
  const page = await browser.newPage()
  const http = (path, options) => page.evaluate(async ({path, options}) => {
    const response = await fetch(path,options)
    return {status:response.status,body:response.headers.get('content-type').startsWith('application/json') ?
      await response.json() : null}
  },{path, options})
  const endpoint = '/statement-import'
  const call = (action, data) => http(endpoint+'/'+action, {
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)
  })
  const firstRows = [
    '2034-02-27,fictional-checking,"Cedar\'s ""demo"" reimbursement – PER111-log-sentinel",+325.00',
    '2034-02-28,fictional-checking,Demo groceries,-105.50',
    '2034-03-01,fictional-checking,Demo transit pass,-44.50'
  ]
  const csv = rows => ['date,account,description,amount',...rows].join('\r\n')
  const first = {batch:'cedar-first',start:'2034-02-27',end:'2034-03-01',
    opening:'2375.00',closing:'2550.00',csv:csv(firstRows)}
  const second = {batch:'cedar-second',start:'2034-03-02',end:'2034-03-31',
    opening:'2550.00',closing:'2800.01',csv:csv([
      '2034-03-02,fictional-checking,Demo payroll,+400.00',
      '2034-03-15,fictional-checking,Demo groceries,-125.01',
      '2034-03-31,fictional-checking,Demo transit pass,-24.98'
    ])}
  assert.equal((await page.goto(origin+'/')).status(),200)
  assert.equal(await page.getByRole('link',{name:'Import a fictional statement'}).count(),0)
  assert.equal((await http(endpoint)).status,404)
  assert.equal((await call('preview',first)).status,404)
  assert.equal((await call('confirm',first)).status,404)
  assert.equal((await http('/candidate-statement-import.js')).status,404)
  assert.equal(snapshot(),initial)

  target = await start(origin,'1')
  activateImport()
  await page.reload()
  await page.getByRole('link',{name:'Import a fictional statement'}).click()
  await page.waitForURL(origin+endpoint)
  assert.equal(await page.evaluate(() => window.isSecureContext),true)
  assert.equal((await http('/statement-rehearsal')).status,404)
  assert.equal((await http('/statement-rehearsal.js')).status,404)

  const fill = async data => {
    for (const [field,label] of Object.entries({batch:'Statement reference',start:'Period start',end:'Period end',
      opening:'Statement opening ($)',closing:'Statement closing ($)',csv:'Fictional CSV'})) {
      await page.getByLabel(label,{exact:true}).fill(data[field])
    }
  }
  const confirm = page.getByRole('button',{name:'Confirm statement import'})
  const expectStatus = expected => page.waitForFunction(expected =>
    document.querySelector('#import-status').textContent === expected,expected)
  const preview = page.getByRole('button',{name:'Preview statement'})
  assert.ok(await confirm.isDisabled())
  await fill(first)
  await preview.click()
  await expectStatus('3 rows reconcile to $2,550.00. Nothing saved.')
  assert.deepEqual(await page.locator('#import-rows tbody tr').allTextContents(),[
    '2034-02-27Cedar\'s "demo" reimbursement – PER111-log-sentinel$325.00',
    '2034-02-28Demo groceries-$105.50',
    '2034-03-01Demo transit pass-$44.50'])
  assert.deepEqual(totals(),[0,1,0,0,0])
  assert.equal(snapshot(),initial)
  const firstReview = (await call('preview',first)).body.preview
  assert.match(firstReview,/^[0-9a-f]{64}$/)
  const firstConfirm = {...first,preview:firstReview}

  // A logging-unsafe database makes every otherwise-valid confirmation fail.
  // The HTTP boundary still returns 403 for identity, Host and Origin refusals.
  psql(`ALTER ROLE ${user} IN DATABASE easywind_synthetic SET log_min_error_statement = 'error';`)
  assert.equal((await call('confirm',firstConfirm)).status,503)
  for (const value of [undefined,'invalid',assertion('non-owner'),[owner,owner]]) {
    forwardedAssertion = value
    assert.equal((await http(endpoint)).status,403)
    assert.equal((await call('preview',first)).status,403)
    assert.equal((await call('confirm',firstConfirm)).status,403)
  }
  forwardedAssertion = owner
  forwardedHost = 'wrong.example.test'
  assert.equal((await call('preview',first)).status,403)
  assert.equal((await call('confirm',firstConfirm)).status,403)
  forwardedHost = localHost
  for (const action of ['preview','confirm']) {
    const settings = {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(firstConfirm)}
    for (const originHeader of [undefined,'https://unrelated.example.test',[origin,origin]]) {
      forwardedOrigin = originHeader
      assert.equal((await http(endpoint+'/'+action,settings)).status,403)
    }
  }
  forwardedOrigin = null
  psql(`ALTER ROLE ${user} IN DATABASE easywind_synthetic SET log_min_error_statement = 'panic';`)
  assert.equal(snapshot(),initial)
  console.log('Default routes return 404. Signed non-owner, absent, malformed and duplicate assertions and wrong Host or absent, mismatched or duplicate Origin return 403. Unsafe logging refuses confirmation; preview leaves the full database snapshot unchanged.')

  for (const invalid of [
    {...first,opening:'2375.001'}, {...first,closing:2550}, {...first,batch:'UPPER'},
    {...first,start:'2034-02-30'}, {...first,start:{toString:'invalid'}}, {...first,start:'2033-12-31'},
    {...first,end:'2034-05-01'}, {...first,end:'2034-02-28'}, {...first,account},
    {...first,csv:csv([...firstRows,firstRows[0]])},
    {...first,csv:csv([...firstRows,'2034-03-01,unrelated-checking,Other account,+1.00'])},
    {...first,csv:csv([...firstRows,'2034-03-01,fictional-checking,Invalid cents,+1.001'])},
    {...first,csv:csv(['2034-03-01,fictional-checking,"unclosed'])},
    {...first,csv:csv(Array.from({length:401}, (_,i) => '2034-03-01,fictional-checking,Row '+i+',+1.00'))},
    {...first,csv:'x'.repeat(262145)}
  ]) assert.equal((await call('preview',invalid)).status,400)
  assert.equal((await http(endpoint+'/preview',{
    method:'POST',headers:{'Content-Type':'application/json'},body:'{"broken":'
  })).status,400)
  assert.equal((await call('preview',{...first,closing:'2550.01'})).status,422)
  assert.equal((await call('confirm',first)).status,400)
  assert.equal((await call('confirm',{...firstConfirm,batch:'different-reference'})).status,400)
  const secondConfirm = {...second, preview:(await call('preview',second)).body.preview}
  assert.equal((await call('confirm',secondConfirm)).status,422) // No prior-day close.
  assert.equal(snapshot(),initial)

  psql(`CREATE FUNCTION fixture_reject_close() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'Synthetic forced failure'; END $$;
    CREATE TRIGGER fixture_reject_close BEFORE INSERT ON statement_close_provenance
    FOR EACH ROW EXECUTE FUNCTION fixture_reject_close();`)
  assert.equal((await call('confirm',firstConfirm)).status,503)
  assert.equal(snapshot(),initial)
  psql('DROP TRIGGER fixture_reject_close ON statement_close_provenance; DROP FUNCTION fixture_reject_close();')
  console.log('Invalid, oversized, mixed, duplicate and out-of-scope payloads, changed preview and missing prior close were refused. Injected approval failure after posting insert rolled back the entire statement.')

  await page.getByLabel('Statement reference').fill('edited')
  assert.ok(await confirm.isDisabled())
  await fill(first)
  await preview.click()
  await confirm.click()
  await expectStatus('Statement postings and close saved.')
  const afterFirst = snapshot()
  assert.deepEqual(totals(),[3,2,1,1,0])
  assert.deepEqual((await call('confirm',firstConfirm)).body,{result:'replayed',end:'2034-03-01'})
  const changed = {...first,csv:csv(firstRows.map(row => row.replace('Demo groceries','Changed groceries')))}
  assert.equal((await call('confirm',{...changed,preview:(await call('preview',changed)).body.preview})).status,409)
  const overlap = {...first,batch:'duplicate-period'}
  assert.equal((await call('confirm',{...overlap,preview:(await call('preview',overlap)).body.preview})).status,409)
  assert.equal(snapshot(),afterFirst)
  activateForecast()
  assert.deepEqual((await http('/saved-statement-closes')).body,[{date:'2034-03-01',balance:'255000'}])
  activateImport()
  console.log('First period: opening 237500 plus 32500 minus 10550 minus 4450 = 255000 cents. Observed 3 postings, 2 checkpoints including the seed, 1 provenance row and 1 receipt. Retry and conflicts leave all rows unchanged.')

  await fill(second)
  await preview.click()
  await expectStatus('3 rows reconcile to $2,800.01. Nothing saved.')
  assert.equal(snapshot(),afterFirst)
  const concurrent = await Promise.all([call('confirm',secondConfirm),call('confirm',secondConfirm)])
  assert.deepEqual(concurrent.map(result => result.status),[200,200])
  assert.deepEqual(concurrent.map(result => result.body.result).sort(),['accepted','replayed'])
  assert.deepEqual(totals(),[6,3,2,2,0])
  assert.equal(psql("SELECT string_agg(period_end || '=' || approved_balance,',' ORDER BY period_end) FROM statement_close_provenance;"),
    '2034-03-01=255000,2034-03-31=280001')
  await confirm.click()
  await expectStatus('This statement was already saved.')
  const savedLink = await page.getByRole('link',{name:'Open the forecast from this saved close'}).getAttribute('href')
  const afterSecond = snapshot()

  const previousApp = [...apps].at(-1)
  previousApp.kill()
  await once(previousApp,'close')
  activateForecast()
  target = await start(origin,'1')
  activateImport()
  assert.deepEqual((await call('confirm',secondConfirm)).body,{result:'replayed',end:'2034-03-31'})
  activateForecast()
  assert.equal((await page.goto(origin+savedLink)).status(),200)
  await page.getByText('Ending $2,799.90 · Low $2,799.90',{exact:false}).waitFor()
  assert.match(await page.locator('#opening-status').textContent(), /Opening \$2,800\.01.*Forecast starts 2034-04-01/)
  assert.deepEqual((await http('/saved-statement-closes')).body,[
    {date:'2034-03-31',balance:'280001'},{date:'2034-03-01',balance:'255000'}
  ])
  assert.equal(snapshot(),afterSecond)
  console.log('Second period: 255000 + 40000 - 12501 - 2498 = 280001 cents. Concurrent confirmation produced one accepted result and one replay, for 6 postings, 3 checkpoints, 2 provenance rows and 2 receipts. A stopped and freshly started app replayed from DB and forecast 279990 cents after an 11-cent debit.')

  for (const command of [
    'SELECT * FROM csv_period_batches;', 'SELECT * FROM workbook_entries;',
    'UPDATE checkpoints SET needs_review = true;',
    "SELECT stage_csv_period('fictional-checking',NULL,NULL,NULL,NULL,NULL,NULL);",
    'SELECT approve_statement_close(NULL,NULL,NULL,NULL,NULL,NULL);'
  ]) assert.throws(() => psql(command,user))
  activateImport()
  psql(`REVOKE EXECUTE ON FUNCTION ${importFunction} FROM ${user};`)
  assert.equal((await call('confirm',secondConfirm)).status,503)
  assert.equal(snapshot(),afterSecond)
  assert.doesNotMatch(appErrors,/PER111-log-sentinel|cedar-first|cedar-second|BEGIN PUBLIC KEY/)
  console.log('Verified execute-only import access, runtime grant revocation, and absence of statement data from application stderr.')
} finally {
  if (browser) await browser.close()
  if (proxy) await new Promise(resolve => proxy.close(resolve))
  for (const app of apps) app.kill()
  rmSync(dir,{recursive:true,force:true})
}
