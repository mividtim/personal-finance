import assert from 'node:assert/strict'
import {execFileSync, spawn, spawnSync} from 'node:child_process'
import {generateKeyPairSync, randomBytes, sign} from 'node:crypto'
import {once} from 'node:events'
import {mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs'
import {request} from 'node:http'
import {createServer} from 'node:https'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {chromium} from 'playwright'

const port = process.env.SCHEDULE_DB_PORT
const user = 'easywind_candidate_ci'
const container = process.env.CANDIDATE_POSTGRES_CONTAINER
if (!container) throw new Error('Disposable candidate PostgreSQL container required for log check.')
const dbLogs = () => {
  const logs = spawnSync('docker',['logs',container],{encoding:'utf8',maxBuffer:4*1024*1024})
  if (logs.status !== 0) throw new Error('Could not read disposable PostgreSQL logs.')
  return logs.stdout + logs.stderr
}
const settings = {
  log_statement:'none', log_duration:'off', log_min_duration_statement:'-1',
  log_min_duration_sample:'-1', log_transaction_sample_rate:'0',
  log_parameter_max_length:'0', log_parameter_max_length_on_error:'0',
  log_error_verbosity:'terse', log_min_messages:'error'
}
const setupLogProfile = () => psql(Object.entries(settings).map(([name,value]) =>
  `ALTER ROLE ${user} IN DATABASE easywind_synthetic SET ${name} = '${value}';`).join('\n'))
const password = randomBytes(24).toString('hex')
const psql = input => execFileSync('psql', ['-XAtw','-v','ON_ERROR_STOP=1',
  '-h','127.0.0.1','-p',port,'-U','postgres','-d','easywind_synthetic'], {
  input,encoding:'utf8',env:{PATH:process.env.PATH,PGPASSWORD:'disposable-ci-only'},
  stdio:['pipe','pipe','ignore']
})
psql(`CREATE ROLE ${user} LOGIN PASSWORD '${password}';
  SELECT create_scheduled_entry('fictional-checking','candidate-edit','2034-01-16',5,'Candidate seed',-125);
  SELECT create_scheduled_entry('fictional-checking','outside-horizon','2035-01-01',5,'Outside horizon',-500);
  ` + readFileSync('tests/restricted-pg18-role.sql','utf8').replace(/\bpostgres\b/g,user)
  .replace("USING (account = 'fictional-checking');",
    "USING (account = 'fictional-checking' AND effective BETWEEN DATE '2034-01-01' AND DATE '2034-12-31');"))
setupLogProfile()
const committedDescription = "CI committed quote ' slash \\ b819df19"
const retryDescription = 'CI replayed write 8af2bc1f'
const refusalDescription = 'CI scheduled write refusal f230dc972'
const refusalCreate = 'CI scheduled create refusal bc902df51'
const conflictDescription = 'CI conflicting retry payload e628f4c0'
const refusalAmount = '-86502147'
const refusalId = '6dfdbe8c-8a63-4d67-91fe-5bb99031a783'
psql(`ALTER TABLE scheduled_entries ADD CONSTRAINT candidate_ci_refusal CHECK (delta <> ${refusalAmount});`)
const directDescription = 'CI direct refusal 3b922480'
const directId = '5ab9b9de-e592-478e-bf65-da9bdd82508e'
const directAmount = '-75209638'
const directDate = '2034-09-07'
const forbiddenDate = '2035-10-29'
const expectDirectDenial = (query, state) => {
  const result = spawnSync('psql',['-XAtw','-v','ON_ERROR_STOP=1','-v','VERBOSITY=sqlstate',
    '-h','127.0.0.1','-p',port,'-U',user,'-d','easywind_synthetic',
    '-v','account=fictional-checking','-v','id='+directId,'-v','description='+directDescription,
    '-v','delta='+directAmount,'-v','date='+directDate,'-v','forbiddenDate='+forbiddenDate,
    '-v','position=749358'], {
    input:query,encoding:'utf8',env:{PATH:process.env.PATH,PGPASSWORD:password}
  })
  assert.ok(result.status === 3 && new RegExp('ERROR:\\s+'+state+'\\b').test(result.stderr),
    'Dedicated role did not return the expected generic SQLSTATE.')
}
const current = () => psql("SELECT delta FROM scheduled_entries WHERE id='candidate-edit';").trim()
const keys = generateKeyPairSync('rsa',{modulusLength:2048})
const cfg = {issuer:'https://fixture-access.example',audience:'candidate',ownerSubject:'owner',
  kid:'ci',pem:keys.publicKey.export({type:'spki',format:'pem'})}
const now = Math.floor(Date.now()/1000)
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url')
const token = (subject, kid = cfg.kid, signer = keys, claims = {}, includeFormatMarker = true) => {
  const input = encode({alg:'RS256',kid,...(includeFormatMarker ? {typ:'JWT'} : {})})+'.'+encode({
    iss:cfg.issuer,aud:[cfg.audience],sub:subject,email:'owner@example.invalid',type:'app',
    iat:now,nbf:now,exp:now+600,...claims})
  return input+'.'+sign('sha256',Buffer.from(input),signer.privateKey).toString('base64url')
}
const owner = token('owner'), other = token('non-owner')
const header = 'cf-access-jwt-assertion', localHost = '127.0.0.1:4180'
const dir = mkdtempSync(join(tmpdir(),'candidate-test-'))
let browser, app, target, proxy, dropped = false, dropNext = false, output = '', proxyAssertion = owner
const privateCanaries = [password,owner,other,cfg.pem,cfg.pem.split('\n')[1],
  refusalDescription,refusalCreate,refusalAmount,refusalId,committedDescription,retryDescription,
  conflictDescription, 'fictional-checking',directDescription,directId,directAmount,
  directDate,forbiddenDate]
let candidateDbEvidence = ''
const bundlePath = join(dir,'trusted.json')
const material = (kid,pair,notBefore=now-60,notAfter=now+600) => ({kid,alg:'RS256',
  pem:pair.publicKey.export({type:'spki',format:'pem'}),notBefore,notAfter})
const previous = material('ci',keys)
const snapshot = (keys,issuedAt=now-60,expiresAt=now+600) => ({keys,issuedAt,expiresAt})
const install = raw => {
  const next = bundlePath+'.next'
  writeFileSync(next,typeof raw === 'string' ? raw : JSON.stringify(raw),{mode:0o600})
  renameSync(next,bundlePath)
}
const initial = snapshot([previous])
try {
  const cert = join(dir,'cert.pem'), key = join(dir,'key.pem')
  execFileSync('openssl',['req','-x509','-nodes','-newkey','rsa:2048','-days','1',
    '-subj','/CN=candidate.example.test','-keyout',key,'-out',cert],{stdio:'ignore'})
  proxy = createServer({key:readFileSync(key),cert:readFileSync(cert)}, (incoming,res) => {
    const forward = request(target+incoming.url,{method:incoming.method,
      headers:{...incoming.headers,host:localHost,[header]:proxyAssertion}}, upstream => {
      if (dropNext && incoming.method === 'POST' && incoming.url === '/scheduled' && upstream.statusCode === 200) {
        dropNext = false
        dropped = true
        upstream.resume()
        res.writeHead(503)
        res.end()
        return
      }
      res.writeHead(upstream.statusCode,upstream.headers)
      upstream.pipe(res)
    })
    forward.on('error',() => {res.writeHead(502);res.end()})
    incoming.pipe(forward)
  }).listen(0,'127.0.0.1')
  await once(proxy,'listening')
  const origin = 'https://candidate.example.test:'+proxy.address().port
  install(initial)
  const {issuer,audience,ownerSubject} = cfg
  const env = {PATH:process.env.PATH,SCHEDULE_APP_PORT:'0',SCHEDULE_GATEWAY_OWNER:'1',
    SCHEDULE_CANCELLATION_REHEARSAL:'1',
    SCHEDULE_CHECK_INTENT_REHEARSAL:'1',
    SCHEDULE_MONTHLY_REHEARSAL:'1',
    SCHEDULE_MONTHLY_CREATE_REHEARSAL:'1',
    SCHEDULE_MONTHLY_SKIP_REHEARSAL:'1',
    SCHEDULE_CARD_PAYOFF_REHEARSAL:'1',
    SCHEDULE_PURCHASE_TIMING_REHEARSAL:'1',
    SCHEDULE_PURCHASE_TIMING_RESERVE_CENTS:'200000',
    SCHEDULE_GATEWAY_CONFIG:JSON.stringify({issuer,audience,ownerSubject})}
  const candidate = Object.fromEntries(Object.entries({
    MODE:'synthetic',KEY_BUNDLE:bundlePath,DB_HOST:'127.0.0.1',DB_PORT:port,DB_NAME:'easywind_synthetic',DB_USER:user,
    DB_PASSWORD:password,LOCAL_HOST:localHost,WRITE_ORIGIN:origin
  }).map(([k,v])=>['SCHEDULE_CANDIDATE_'+k,v]))
  const cmd = ['local-register/candidate.mjs']
  const refuse = patch => {
    const childEnv = {...env,...candidate,...patch}
    for (const key in childEnv) if (childEnv[key] === undefined) delete childEnv[key]
    const result = spawnSync(process.execPath,cmd,{env:childEnv,encoding:'utf8',timeout:8000})
    assert.equal(result.status,1)
    assert.equal(result.stdout,'')
    output += result.stdout + result.stderr
  }
  for (const key of Object.keys(candidate).concat('SCHEDULE_GATEWAY_OWNER','SCHEDULE_GATEWAY_CONFIG')) {
    refuse({[key]:undefined})
  }
  refuse({SCHEDULE_GATEWAY_CONFIG:JSON.stringify(cfg)})
  const ownerEmail = 'owner@example.invalid'
  for (const matcher of [{ownerSubject,ownerEmail},{},{ownerEmail:''},{ownerEmail:' '+ownerEmail},
    {ownerEmail:['owner@example.invalid']},{ownerEmail:'*@example.invalid'}]) {
    refuse({SCHEDULE_GATEWAY_CONFIG:JSON.stringify({issuer,audience,...matcher})})
  }
  install('{bad startup bundle')
  refuse({})
  install(initial)
  refuse({SCHEDULE_STATEMENT_REHEARSAL:'1'})
  refuse({SCHEDULE_CANDIDATE_WRITE_ORIGIN:origin.replace('https:','http:')})
  refuse({SCHEDULE_CANDIDATE_DB_PASSWORD:'wrong-candidate-test-password'})
  psql(`ALTER ROLE ${user} CREATEROLE;`)
  refuse({})
  psql(`ALTER ROLE ${user} NOCREATEROLE;`)
  const create = {SCHEDULE_CANDIDATE_CREATE:'1'}
  refuse(create)
  refuse({SCHEDULE_CANDIDATE_CREATE:'yes'})
  const start = async (extra = {}) => {
    app = spawn(process.execPath,cmd,{env:{...env,...candidate,...extra},stdio:['ignore','pipe','pipe']})
    app.stderr.on('data',chunk=>{output+=chunk})
    app.stdout.on('data',chunk=>{output+=chunk})
    const [line] = await once(app.stdout,'data',{signal:AbortSignal.timeout(8000)})
    target = String(line).trim()
    assert.match(target,/^http:\/\/127\.0\.0\.1:\d+$/)
  }
  const stop = async () => {
    if (app && app.exitCode === null && app.signalCode === null) {
      const exited = once(app,'exit',{signal:AbortSignal.timeout(5000)})
      app.kill()
      await exited
    }
  }
  await start()
  const body = {id:'candidate-edit',description:'should not save',date:'2034-01-16',position:'5',delta:'-999'}
  const write = (headers={}, method='PUT', path='/scheduled', data=body) => new Promise((resolve,reject)=>{
    const req = request(target+path,{method,headers:{'Content-Type':'application/json',
      Host:localHost,Origin:origin,[header]:owner,...headers}},res=>{
      res.resume();res.on('end',()=>resolve(res.statusCode))
    })
    req.on('error',reject);req.end(method === 'GET' ? undefined : JSON.stringify(data))
  })
  assert.equal(await write({[header]:other}),403)
  assert.equal(await write({[header]:'', 'Cf-Access-Authenticated-User-Email':'owner@example.invalid'}),403)
  assert.equal(await write({Host:new URL(origin).host,'X-Forwarded-Host':localHost}),403)
  assert.equal(await write({Origin:target,'X-Forwarded-Origin':origin}),403)
  assert.equal(await write({},'POST'),405)
  assert.equal(await write({},'POST','/statement-rehearsal/commit'),404)
  assert.equal(await write({},'GET','/statement-rehearsal.js'),404)
  assert.equal(await write({},'GET','/saved-statement-closes'),404)
  assert.equal(await write({},'GET','/register-state?statement=2036-02-10&end=2036-02-11&cardPayoff=1'),404)
  assert.equal(await write({},'PUT','/scheduled',{...body,id:'outside-horizon'}),404)
  assert.equal(current(),'-125')
  // Exercise both diagnostic settings against the same disposable candidate.
  const bogus = 'opaque-request-canary-518a83'
  const queryCanary = 'query-canary-620ad2'
  const agentCanary = 'agent-canary-a94996'
  const forwardedCanary = 'forwarded-canary@example.invalid'
  privateCanaries.push(bogus, queryCanary, agentCanary, forwardedCanary, cfg.issuer, 'owner@example.invalid')
  const summary = () => output.split('\n').filter(line => line.startsWith('Candidate owner denial: '))
  browser = await chromium.launch({args:['--no-proxy-server',
    '--host-resolver-rules=MAP candidate.example.test 127.0.0.1']})
  const verifyDenials = async () => {
    const get = async (assertion, status) => {
      const response = await new Promise((resolve,reject) => {
        const req = request(target+'/?tag='+queryCanary,{headers:{
          Host:localHost, 'User-Agent':agentCanary, 'Cf-Access-Authenticated-User-Email':forwardedCanary,
          ...(assertion === undefined ? {} : {[header]:assertion})}},res => {
          let body = ''
          res.setEncoding('utf8').on('data',chunk => { body += chunk })
          res.on('end',() => resolve({status:res.statusCode,body}))
        })
        req.on('error',reject)
        req.end()
      })
      assert.equal(response.status,status)
      if (status === 403) assert.deepEqual(JSON.parse(response.body),{error:'Owner authorization required.'})
    }
    await get(undefined,403)
    await get(bogus,403)
    await get(other,403)
    await get(owner,200)
    install('{fixture trust bundle unavailable')
    try { await get(owner,403) } finally { install(initial) }
    await get(owner,200)
    const page = await browser.newPage({ignoreHTTPSErrors:true})
    try { assert.equal((await page.goto(origin)).status(),200) } finally { await page.close() }
  }
  await verifyDenials()
  await stop()
  assert.deepEqual(summary(),[])
  await start({SCHEDULE_OWNER_DIAGNOSTICS:'1'})
  await verifyDenials()
  await verifyDenials()
  await stop()
  assert.deepEqual(summary(),[
    'Candidate owner denial: assertion cardinality.',
    'Candidate owner denial: assertion verification.',
    'Candidate owner denial: owner mismatch.',
    'Candidate owner denial: trust unavailable.'
  ])
  console.log('Candidate owner diagnostics: default silent; enabled exactly one line per stage over two repetitions; identical owner and generic denial responses.')
  await start()
  const open = async () => {
    const page = await browser.newPage({ignoreHTTPSErrors:true})
    assert.equal((await page.goto(origin)).status(),200)
    return page
  }
  const page = await open()
  const row = page.locator('#entries tr').filter({hasText:'Candidate seed'})
  await row.getByRole('button',{name:'Edit'}).click()
  await page.locator('[name=description]').fill(committedDescription)
  await page.locator('[name=amount]').fill('-3.45')
  await page.getByRole('button',{name:/save/i}).click()
  await page.getByText('Saved to the database.',{exact:true}).waitFor()
  assert.equal(current(),'-345')
  const editLogsBefore = dbLogs()
  await page.getByText(committedDescription,{exact:true}).locator('..')
    .getByRole('button',{name:'Edit'}).click()
  await page.locator('[name=description]').fill(refusalDescription)
  await page.locator('[name=amount]').fill('-865021.47')
  await page.getByRole('button',{name:/save/i}).click()
  await page.getByText(/Save not confirmed/).waitFor()
  assert.equal(current(),'-345')
  candidateDbEvidence += dbLogs().slice(editLogsBefore.length)
  // A running app must refuse a newly opened write session if the role's
  // effective settings drift. A restart with that configuration also fails.
  psql(`ALTER ROLE ${user} IN DATABASE easywind_synthetic SET log_parameter_max_length_on_error = -1;`)
  assert.equal(await write({},'PUT','/scheduled',body),503)
  assert.equal(current(),'-345')
  await page.close()
  await stop()
  refuse({})
  setupLogProfile()
  await start()
  const reopened = await open()
  await reopened.getByText(committedDescription,{exact:true}).waitFor()
  assert.equal(await reopened.getByText('Outside horizon',{exact:true}).count(),0)
  assert.equal(await reopened.getByText('Other account only',{exact:true}).count(),0)
  assert.equal(await reopened.locator('#monthly-create').count(),0)
  assert.equal(await write({},'POST','/scheduled/monthly'),404)
  assert.equal(await write({},'POST','/scheduled/monthly/preview'),404)
  assert.equal(await reopened.locator('[data-monthly-skip-rehearsal]').count(),0)
  assert.equal(await write({},'PUT','/scheduled/monthly/occurrence'),404)
  console.log('Signed candidate denied skip/restore route and UI.')
  console.log('Signed candidate denied both monthly bill endpoints and omitted the form even with fixture flags enabled.')
  assert.equal(await reopened.locator('#statement-rehearsal').count(),0)
  assert.equal(await reopened.locator('[data-cancellation-rehearsal]').count(),0)
  assert.equal(await reopened.getByRole('button',{name:/^(Cancel|Restore) payment/}).count(),0)
  assert.equal(await write({},'PUT','/scheduled/cancellation',{id:'candidate-entry',cancelled:true}),404)
  assert.equal(await reopened.locator('[data-check-intent-rehearsal]').count(),0)
  assert.equal(await reopened.getByRole('button',{name:/Track outstanding check/}).count(),0)
  assert.equal(await write({},'PUT','/scheduled/check-intent',{id:'candidate-entry',expectedClearing:'2034-01-16'}),404)
  assert.equal(await reopened.getByRole('button',{name:/Review posted match/}).count(),0)
  assert.equal(await write({},'GET','/scheduled/check-match?id=candidate-entry'),404)
  assert.equal(await write({},'PUT','/scheduled/check-match',{id:'candidate-entry',workbook:'fixture',sheet:'fixture',row:1}),404)
  console.log('Signed-owner candidate: check match GET, PUT and controls denied with rehearsal flag enabled.')
  console.log('Signed-owner candidate: check intent endpoint and controls unavailable with the rehearsal flag on.')
  console.log('Signed-owner candidate: cancellation route and controls unavailable with the rehearsal flag on.')
  assert.equal(await reopened.locator('#worksheet-preview').count(),0)
  assert.equal(await reopened.locator('#card-payoff').count(),0)
  assert.equal(await reopened.locator('#purchase-timing,script[src="/purchase-timing.js"]').count(),0)
  assert.equal(await write({},'GET','/purchase-timing.js'),404)
  assert.doesNotMatch(await reopened.locator('#default-horizon').textContent(),/\$2,000\.00/)
  console.log('Signed candidate excluded fictional purchase comparison and its script even with rehearsal enabled.')
  assert.equal(await write({},'GET','/register-state?statement=2034-12-30&end=2035-01-02&worksheet=paper-harbor'),400)
  console.log('Signed candidate: fictional worksheet panel absent and worksheet range request refused.')
  assert.equal(await reopened.locator('#saved-close-picker').count(),0)
  await reopened.close()
  await stop()

  psql(readFileSync('tests/candidate-create-role.sql','utf8'))
  const directArgs = '($1,$2,$3,$4,$5,$6)'
  const bindDirect = String.raw` \bind :account :id :date :position :description :delta
\g
`
  for (const sql of [
    'INSERT INTO public.scheduled_entries VALUES '+directArgs+bindDirect,
    'DELETE FROM public.scheduled_entries;',
    'INSERT INTO public.scheduled_create_receipts VALUES ($1,$2,$3)' + String.raw` \bind :account :id '{}'
\g
`,
    'SELECT original FROM public.scheduled_create_receipts;',
    'SELECT * FROM public.workbook_entries;',
    'SELECT public.submit_scheduled_create'+directArgs+bindDirect
  ]) expectDirectDenial(sql,'42501')
  expectDirectDenial('SELECT public.candidate_scheduled_create($1,$2,$3,$4,$5)' + String.raw` \bind :id :forbiddenDate :position :description :delta
\g
`,'22023')
  await start(create)
  const created = {id:'00000000-0000-4000-8000-000000000001', description:conflictDescription,
    date:'2034-01-19',position:'10',delta:'-400'}
  assert.equal(await write({[header]:other},'POST','/scheduled',created),403)
  assert.equal(await write({[header]:''},'POST','/scheduled',created),403)
  assert.equal(await write({Origin:target},'POST','/scheduled',created),403)
  assert.equal(await write({},'POST','/scheduled',{...created,account:'other-checking'}),400)
  assert.equal(await write({},'POST','/statement-rehearsal/commit',created),404)
  const counts = () => psql(`SELECT
    (SELECT count(*) FROM scheduled_entries WHERE description='${retryDescription}'),
    (SELECT count(*) FROM scheduled_create_receipts WHERE account='fictional-checking'
      AND original->>'description'='${retryDescription}'),
    (SELECT count(*) FROM scheduled_entries WHERE id='${created.id}');`).trim()
  assert.equal(counts(),'0|0|0')
  const retryPage = await open()
  const driftLogsBefore = dbLogs()
  psql(`ALTER ROLE ${user} IN DATABASE easywind_synthetic SET log_statement = 'all';`)
  assert.equal(await write({},'POST','/scheduled',created),503)
  setupLogProfile()
  assert.ok(!dbLogs().slice(driftLogsBefore.length).includes('fictional-checking'),
    'Candidate account appeared under logging drift.')
  assert.equal(counts(),'0|0|0')
  const createLogsBefore = dbLogs()
  const refused = await retryPage.evaluate(async body => {
    const response = await fetch('/scheduled',{method:'POST',
      headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})
    return {status:response.status,...await response.json()}
  }, {...created,id:refusalId,description:refusalCreate,delta:refusalAmount})
  assert.deepEqual(refused,{status:503,error:'Database operation could not be confirmed.'})
  candidateDbEvidence += dbLogs().slice(createLogsBefore.length)
  assert.equal(psql(`SELECT
    (SELECT count(*) FROM scheduled_entries WHERE id='${refusalId}'),
    (SELECT count(*) FROM scheduled_create_receipts WHERE id='${refusalId}');`).trim(),'0|0')
  await retryPage.locator('[name=date]').fill('2034-01-19')
  await retryPage.locator('[name=description]').fill(retryDescription)
  await retryPage.locator('[name=amount]').fill('-4.00')
  dropNext = true
  await retryPage.getByRole('button',{name:'Save new entry'}).click()
  await retryPage.getByText(/Save not confirmed/).waitFor()
  assert.equal(dropped,true)
  assert.equal(await retryPage.locator('[name=amount]').isDisabled(),true)
  assert.equal(counts(),'1|1|0')
  const retryId = await retryPage.evaluate(() =>
    JSON.parse(sessionStorage.getItem('scheduled-create:fictional-checking')).id)
  await stop()
  await start(create)
  await retryPage.reload()
  await retryPage.getByRole('button',{name:'Retry same save'}).click()
  await retryPage.getByText('Saved to the database.',{exact:true}).waitFor()
  assert.equal(await retryPage.getByText(retryDescription,{exact:true}).count(),1)
  assert.equal(await retryPage.locator('[name=amount]').isEnabled(),true)
  assert.equal(await write({},'POST','/scheduled',{...created,id:retryId}),409)
  assert.equal(counts(),'1|1|0')
  const fresh = await open()
  await fresh.getByText(retryDescription,{exact:true}).waitFor()
  assert.equal(await fresh.locator('#statement-rehearsal').count(),0)
  assert.equal(await fresh.locator('#worksheet-preview').count(),0)
  const nextKeys = generateKeyPairSync('rsa',{modulusLength:2048})
  const next = material('next',nextKeys,now-50)
  const rotated = token('owner','next',nextKeys)
  privateCanaries.push(rotated,next.pem,next.pem.split('\n')[1])
  const get = (assertion,path='/') => write({[header]:assertion},'GET',path)
  assert.equal(await get(rotated),403)
  const overlap = snapshot([{...previous,notBefore:now-50},next],now-50)
  install(overlap)
  assert.equal(await get(owner),200)
  proxyAssertion = rotated
  const rotationPage = await open()
  await rotationPage.getByText(retryDescription,{exact:true}).waitFor()
  await rotationPage.close()
  for (const claims of [{iss:'https://different.example'},{aud:['different']},{sub:'different'}]) {
    assert.equal(await get(token('owner','next',nextKeys,claims)),403)
  }
  const assertDenied = async () => {
    for (const path of ['/','/register.js','/exact-usd.js','/register-state']) {
      assert.equal(await get(rotated,path),403)
    }
    assert.equal(await write({[header]:rotated}),403)
    assert.equal(await write({[header]:rotated},'POST','/scheduled',created),403)
    assert.equal(current(),'-345')
    assert.equal(counts(),'1|1|0')
  }
  const retirement = snapshot([{...next,notBefore:now-40}],now-40)
  install(retirement)
  assert.equal(await get(owner),403)
  assert.equal(await get(rotated),200)
  const freshSnapshot = (keys,expiresAt) => snapshot(keys,now-30,expiresAt)
  for (const bad of [
    overlap, // previously valid but superseded (rollback)
    {...retirement,expiresAt:now+599}, // conflicting contents at same issuedAt
    freshSnapshot([next],now-1), // expired bundle
    '{bad refresh LOG-CANARY', 'x'.repeat(8193),
    freshSnapshot([{...next,notBefore:now-30,alg:'PS256'}]),
    freshSnapshot([{...next,notBefore:now-30},{...next,notBefore:now-30}]),
    freshSnapshot([{...next,notBefore:now-30}],now+8*86400)
  ]) {
    install(bad)
    await assertDenied()
  }
  rmSync(bundlePath)
  await assertDenied()
  const timed = snapshot([{...next,notBefore:now-20,notAfter:now-1},
    {...previous,notBefore:now+300}],now-20)
  install(timed)
  assert.equal(await get(rotated),403)
  assert.equal(await get(owner),403)
  install(snapshot([{...next,notBefore:now-10}],now-10))
  assert.equal(await get(rotated),200)
  assert.equal(await get(owner),403)
  await stop()
  await start({...create,SCHEDULE_GATEWAY_CONFIG:JSON.stringify({issuer,audience,ownerEmail})})
  const emailOwner = token('synthetic-human','next',nextKeys)
  privateCanaries.push(emailOwner,ownerEmail,'synthetic-human','nonowner@example.invalid')
  assert.equal(await get(emailOwner),200)
  for (const claims of [{email:'nonowner@example.invalid'},{email:undefined},{email:'OWNER@example.invalid'},
    {aud:['different']},{iss:'https://different.example'},{type:'org'},{exp:now},{sub:undefined},
    {sub:' '},{sub:'\u0000'},{sub:'',email:undefined,nbf:undefined,common_name:'machine.access'},
    {common_name:'machine.access'}]) {
    const denied = token('synthetic-human','next',nextKeys,claims)
    privateCanaries.push(denied)
    assert.equal(await get(denied),403)
    assert.equal(await write({[header]:denied}),403)
  }
  assert.equal(await get(token('synthetic-human','next',keys)),403)
  assert.equal(await write({[header]:'','Cf-Access-Authenticated-User-Email':ownerEmail},'GET','/'),403)
  assert.equal(current(),'-345')
  const emailOwnerWithoutMarker = token('synthetic-human','next',nextKeys,{},false)
  privateCanaries.push(emailOwnerWithoutMarker)
  assert.equal(await get(emailOwnerWithoutMarker),200)
  const serviceWithoutMarker = token('synthetic-human','next',nextKeys,{common_name:'machine.access'},false)
  privateCanaries.push(serviceWithoutMarker)
  assert.equal(await get(serviceWithoutMarker),403)
  assert.equal(await write({[header]:serviceWithoutMarker}),403)
  assert.equal(current(),'-345')
  proxyAssertion = emailOwnerWithoutMarker
  const emailPage = await open()
  await emailPage.getByText(retryDescription,{exact:true}).waitFor()
  assert.ok(!emailPage.url().includes(ownerEmail))
  assert.ok(!(await emailPage.locator('body').innerText()).includes(ownerEmail))
  await emailPage.close()
  assert.ok((candidateDbEvidence.match(/ERROR:.*candidate_ci_refusal/g) ?? []).length >= 2,
    'Expected generic PostgreSQL refusal diagnostics for both writes.')
  assert.ok(!candidateDbEvidence.includes('fictional-checking'), 'Candidate account appeared in refusal logs.')
  assert.ok(output.includes('Candidate scheduled write could not be confirmed.'),
    'Expected generic application write refusal.')
  console.log('Candidate PostgreSQL and app diagnostics verified without scheduled-write or identity canaries.')
  console.log('Candidate signed-email owner allowed with or without JWT format marker; invalid identities refused by HTTP with prior state unchanged.')
  console.log('Candidate generated-key overlap, retirement, timed eligibility, invalid/stale/missing refresh, recovery and route protection verified.')
  console.log('Candidate HTTPS Chromium edit, restricted create, lost response, field lock, fresh-process replay, conflict, and direct-write denials verified.')
} finally {
  await browser?.close()
  if (app && app.exitCode === null && app.signalCode === null) app.kill()
  proxy?.close()
  rmSync(dir,{recursive:true,force:true})
  const databaseOutput = dbLogs()
  assert.ok([...privateCanaries,'LOG-CANARY'].every(value=>!output.includes(value)
    && !databaseOutput.includes(value)), 'Candidate canary appeared in captured logs.')
}
