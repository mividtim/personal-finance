import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto'
import { once } from 'node:events'
import { chromium } from 'playwright'

const dbPort = process.env.SCHEDULE_DB_PORT || '5432'
const env = {PATH:process.env.PATH, SCHEDULE_DB_PORT:dbPort, SCHEDULE_APP_PORT:'0',
  SCHEDULE_STATEMENT_REHEARSAL:'1', SCHEDULE_GATEWAY_OWNER:'1',
  SCHEDULE_MONTHLY_REHEARSAL:'1', SCHEDULE_MONTHLY_CREATE_REHEARSAL:'1', SCHEDULE_MONTHLY_SKIP_REHEARSAL:'1'}
const command = ['local-register/server.mjs']
const {publicKey, privateKey} = generateKeyPairSync('rsa', {modulusLength:2048})
const config = {issuer:'https://fictional-gateway.example', audience:'fictional-app',
  ownerSubject:'fictional-owner', kid:'fixture-key', pem:publicKey.export({type:'spki',format:'pem'})}
for (const bad of [undefined, 'not-json', JSON.stringify({...config,pem:''}),
  JSON.stringify({...config,issuer:'http://fictional-gateway.example'})]) {
  const result = spawnSync(process.execPath,command,{env:{...env,
    ...(bad === undefined ? {} : {SCHEDULE_GATEWAY_CONFIG:bad})},encoding:'utf8',timeout:5000})
  assert.equal(result.status,1)
  assert.equal(result.stdout,'')
  assert.ok(result.stderr.includes('Invalid synthetic gateway owner configuration.'))
  assert.ok(!result.stderr.includes(config.issuer))
}
const now = Math.floor(Date.now()/1000)
const b64 = obj => Buffer.from(JSON.stringify(obj)).toString('base64url')
function assertion(changes = {}) {
  const input = b64({typ:'JWT',alg:'RS256',kid:config.kid}) + '.' + b64({
    iss:config.issuer,aud:[config.audience],sub:config.ownerSubject,email:'fixture@example.invalid',
    type:'app',iat:now,nbf:now,exp:now+600,...changes})
  return input + '.' + sign('sha256', Buffer.from(input),privateKey).toString('base64url')
}
const owner = assertion()
const app = spawn(process.execPath,command,{env:{...env,SCHEDULE_GATEWAY_CONFIG:JSON.stringify(config)},
  stdio:['ignore','pipe','pipe']})
let stdout = '', stderr = '', browser
app.stdout.setEncoding('utf8').on('data', chunk => {stdout += chunk})
app.stderr.setEncoding('utf8').on('data', chunk => {stderr += chunk})
const id = randomUUID()
const draft = {id,date:'2034-03-05',position:'7',description:'Fictional gateway test purchase',delta:'-501'}
const saved = () => execFileSync('psql',['-XAtw','-v','ON_ERROR_STOP=1','-h','127.0.0.1',
  '-p',dbPort,'-U','postgres','-d','easywind_synthetic','-c',
  "SELECT delta FROM read_scheduled_entries('fictional-checking') WHERE id='" + id + "';"],
  {encoding:'utf8',env:{PATH:process.env.PATH,PGPASSWORD:'disposable-ci-only'}}).trim()
const invalid = 'invalid-fictional-assertion'
const denied = [undefined,invalid,assertion({sub:'fictional-non-owner'}),
  assertion({iss:'https://other-gateway.example'}),assertion({aud:['other-app']})]
try {
  const [line] = await once(app.stdout,'data',{signal:AbortSignal.timeout(5000)})
  const url = String(line).trim()
  assert.match(url,/^http:\/\/127\.0\.0\.1:\d+$/)
  const name = 'Cf-Access-Jwt-Assertion'
  const post = {method:'POST',body:JSON.stringify(draft)}
  const routes = [['/'],['/register.js'],['/exact-usd.js'],['/statement-rehearsal.js'],
    ['/scheduled'],['/register-state?statement=2034-03-01'],['/statement-rehearsal'],
    ['/scheduled',post],['/scheduled',{...post,method:'PUT'}],
    ['/statement-rehearsal/preview',post],['/statement-rehearsal/commit',post]]
  for (const token of denied) {
    const headers = {Origin:url,'Content-Type':'application/json',
      'Cf-Access-Authenticated-User-Email':'fixture@example.invalid', ...(token ? {[name]:token} : {})}
    for (const [path, options] of routes) {
      const response = await fetch(url+path,{...options,headers})
      assert.equal(response.status,403,path)
      assert.deepEqual(await response.json(),{error:'Owner authorization required.'})
    }
  }
  const noQueryToken = await fetch(url+'/?assertion='+encodeURIComponent(owner))
  assert.equal(noQueryToken.status,403)
  assert.deepEqual(await noQueryToken.json(),{error:'Owner authorization required.'})
  const duplicate = await fetch(url+'/scheduled',{headers:[[name,owner],[name,owner]]})
  assert.equal(duplicate.status,403)
  assert.equal(saved(),'')
  const request = (path,options,headers) => fetch(url+path,{...options,
    headers:{[name]:owner,'Content-Type':'application/json',...headers}})
  assert.equal((await request('/scheduled',post)).status,403)
  assert.equal((await request('/scheduled',{method:'DELETE'})).status,405)
  assert.equal((await request('/scheduled',{...post,body:JSON.stringify({...draft,account:'other-checking'})},
    {Origin:url})).status,400)
  assert.equal(saved(),'')
  browser = await chromium.launch()
  const page = await browser.newPage({extraHTTPHeaders:{[name]:owner}})
  assert.equal((await page.goto(url)).status(),200)
  assert.equal(await page.locator('#rehearsal-fixture').count(),0)
  assert.equal(await page.locator('#monthly-create').count(),0)
  for (const path of ['/scheduled/monthly','/scheduled/monthly/preview']) {
    assert.equal((await request(path,post,{Origin:url})).status,404)
  }
  assert.equal(await page.locator('[data-monthly-skip-rehearsal]').count(),0)
  assert.equal((await request('/scheduled/monthly/occurrence',{...post,method:'PUT'},{Origin:url})).status,404)
  console.log('Signed fixture owner denied skip/restore route and UI.')
  console.log('Signed fixture owner denied both monthly bill endpoints and omitted the form even with fixture flags enabled.')
  for (const [path,options] of routes.filter(([path]) => path.startsWith('/statement-rehearsal'))) {
    assert.equal((await request(path,options,{Origin:url})).status,404,path)
  }
  const state = await page.evaluate(async draft => {
    const read = async () => {
      const res = await fetch('/scheduled')
      if (!res.ok) throw new Error('Fixture read did not succeed')
      return (await res.json()).some(row => row.id === draft.id && row.delta === draft.delta)
    }
    const before = await read()
    const response = await fetch('/scheduled',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify(draft)})
    return {before,status:response.status,after:await read()}
  },draft)
  assert.deepEqual(state,{before:false,status:200,after:true})
  assert.equal(saved(),'-501')
  console.log('Synthetic owner HTML/read/create verified in Chromium and PostgreSQL; denied requests did not save.')
} finally {
  await browser?.close()
  if (app.exitCode === null && app.signalCode === null) {
    const exit = once(app,'exit',{signal:AbortSignal.timeout(5000)})
    app.kill()
    await exit
  }
  assert.ok([owner,...denied.filter(Boolean)].every(token =>
    !stdout.includes(token) && !stderr.includes(token)), 'Assertion leaked to server output')
}
