import assert from 'node:assert/strict'
import {spawn, spawnSync} from 'node:child_process'
import {createHash, generateKeyPairSync, randomBytes, sign, X509Certificate} from 'node:crypto'
import {once} from 'node:events'
import {readFileSync, writeFileSync} from 'node:fs'
import {createServer as createHttpsServer} from 'node:https'
import {createServer as createTcpServer} from 'node:net'
import {join, resolve} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {chromium} from 'playwright'

const scratch = process.env.FIXTURE_RELEASE_SCRATCH
const tools = resolve(process.env.FIXTURE_RELEASE_TOOLS)
const scope = JSON.parse(process.env.FIXTURE_HOSTED_SCOPE)
const passwords = JSON.parse(process.env.FIXTURE_HOSTED_PASSWORDS)
delete process.env.FIXTURE_HOSTED_SCOPE
delete process.env.FIXTURE_HOSTED_PASSWORDS
const verifiedCopy = process.env.FIXTURE_RELEASE_COPY
const output = verifiedCopy ?? join(scratch, 'packaged')
const cert = join(scratch, 'server.crt')
const key = join(scratch, 'server.key')
const certificate = readFileSync(cert, 'utf8')

function command(program, args, input, cwd) {
  const result = spawnSync(program, args, {input, cwd, encoding: 'utf8', timeout: 120_000})
  if (result.status !== 0) throw new Error(program + ' failed')
  return result.stdout
}

const listening = async server => {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return server.address().port
}
const close = server => new Promise(resolve => server.close(resolve))
const pass = detail => console.log('PASS ' + detail)
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url')
const dates = operation => {
  const [firstDay, lastDay] = scope.windows[operation]
  return {firstDay, lastDay}
}
const connection = role => 'postgresql://' + role + ':' + passwords[role] + '@127.0.0.1:' +
  process.env.MIGRATION_PORT + '/' + process.env.MIGRATION_DATABASE

let browser, app, keys
let stage = 'packaged startup'
try {
  if (!verifiedCopy) command(process.execPath, ['hosted/build.mjs', join(tools, 'sops'), output])
  const entry = join(output, 'functions/index.func')
  const identityText = command(join(tools, 'age-keygen'), [])
  const identity = identityText.match(/^AGE-SECRET-KEY-1[A-Z0-9]{58}$/m)?.[0]
  const recipient = identityText.match(/^# public key: (age1[0-9a-z]{58})$/m)?.[1]
  assert.ok(identity && recipient)

  const signer = generateKeyPairSync('rsa', {modulusLength: 2048})
  const kid = 'release-fixture'
  const audience = 'release-fixture-audience'
  const ownerSubject = 'synthetic-release-owner'
  keys = createHttpsServer({cert: certificate, key: readFileSync(key)}, (request, response) => {
    if (request.url !== '/cdn-cgi/access/certs') return response.writeHead(404).end()
    response.writeHead(200, {'Content-Type': 'application/json'})
    return response.end(JSON.stringify({keys: [{...signer.publicKey.export({format: 'jwk'}), kid,
      alg: 'RS256', use: 'sig'}]}))
  })
  const issuer = 'https://127.0.0.1:' + await listening(keys)
  const probe = createTcpServer()
  const port = await listening(probe)
  await close(probe)
  const origin = 'https://127.0.0.1:' + port

  const releaseStage = process.env.FIXTURE_RELEASE_TARGET ?? 'preview'
  assert.ok(['preview', 'production'].includes(releaseStage))
  const displayLabel = 'Fictional release checking'
  const configuration = {
    schemaVersion: 3, target: releaseStage + '.sops.json',
    database: {connectionUrl: connection('easywind_register_reader')},
    auth: {mode: 'signed-owner', ownerSubject},
    assets: {faviconUrl: '/icons/easy-wind-' + releaseStage + '-v1.svg'},
    features: {forecastRead: true},
    hostedProfile: {
      account: scope.account, ledgerIncarnation: scope.incarnation, accountId: 'release-fixture',
      displayLabel, currency: 'USD', reserveCents: '5000', databaseCa: certificate,
      register: dates('register-read'), edit: dates('schedule'),
      editConnectionUrl: connection('easywind_schedule_editor'),
      forecast: {firstClose: scope.windows.forecast[0], lastDay: scope.windows.forecast[1],
        maxDays: 30, connectionUrl: connection('easywind_forecast_runtime')},
      statementImport: {...dates('import'), maxDays: 30, csvLabel: displayLabel,
        connectionUrl: connection('easywind_statement_runtime')},
      access: {origin, host: new URL(origin).host, issuer, audience, issuerCa: certificate},
    },
  }
  const encrypted = command(join(entry, 'release-config/bin/sops'),
    ['encrypt', '--age', recipient, '--input-type', 'json', '--output-type', 'json',
      '--filename-override', 'release.sops.json'], JSON.stringify(configuration), scratch)
  assert.ok(Object.values(passwords).every(password => !encrypted.includes(password)))
  writeFileSync(join(entry, 'config', releaseStage + '.sops.json'), encrypted)

  app = spawn(process.execPath, ['tests/hosted-entry-listener.mjs', output, cert, key, String(port)],
    {env: {RELEASE_STAGE: releaseStage, SOPS_AGE_KEY: identity}, stdio: ['ignore', 'pipe', 'pipe']})
  const ready = await Promise.race([
    once(app.stdout, 'data').then(([chunk]) => chunk.toString().trim()),
    once(app, 'close').then(([code]) => code),
    delay(10_000, 'timeout', {ref: false}),
  ])
  assert.equal(ready, 'ready')
  const spki = new X509Certificate(certificate).publicKey.export({type: 'spki', format: 'der'})
  browser = await chromium.launch({
    ...(process.env.HOSTED_TEST_CHROMIUM ? {executablePath: process.env.HOSTED_TEST_CHROMIUM} : {channel: 'chromium'}),
    args: ['--no-proxy-server', '--host-resolver-rules=EXCLUDE 127.0.0.1, MAP * ~NOTFOUND',
      '--ignore-certificate-errors-spki-list=' + createHash('sha256').update(spki).digest('base64')],
  })
  if (process.env.FIXTURE_CHROMIUM_VERSION) assert.equal(browser.version(), process.env.FIXTURE_CHROMIUM_VERSION)
  pass('Chromium ' + browser.version() + ' opened the packaged SOPS/HTTPS entry')
  stage = 'unsigned browser admission'
  const unsigned = await browser.newPage()
  const denied = await unsigned.goto(origin + '/')
  stage += ' (HTTP ' + denied.status() + ')'
  assert.equal(denied.status(), 403)
  await unsigned.close()

  const now = Math.floor(Date.now() / 1000)
  const assertion = subject => {
    const claim = encode({alg: 'RS256', kid}) + '.' + encode({
      iss: issuer, aud: [audience], sub: subject, email: 'fixture@example.invalid',
      type: 'app', iat: now, nbf: now, exp: now + 900,
    })
    return claim + '.' + sign('sha256', Buffer.from(claim), signer.privateKey).toString('base64url')
  }
  if (verifiedCopy) {
    stage = 'non-owner signed browser refusal'
    const other = await browser.newPage({extraHTTPHeaders: {'cf-access-jwt-assertion': assertion('synthetic-non-owner')}})
    assert.equal((await other.goto(origin + '/')).status(), 403)
    await other.close()
  }
  stage = 'signed browser admission'
  const page = await browser.newPage({extraHTTPHeaders: {'cf-access-jwt-assertion': assertion(ownerSubject)}})
  const admitted = await page.goto(origin + '/')
  stage += ' (HTTP ' + admitted.status() + ')'
  assert.equal(admitted.status(), 200)
  stage = 'signed browser profile'
  const profile = await page.evaluate(async () => {
    const response = await fetch('/register-profile')
    return {status: response.status, profile: await response.json()}
  })
  assert.equal(profile.status, 200)
  assert.equal(profile.profile.ledgerIncarnation, scope.incarnation)
  pass('Unsigned request refused; signed profile exposed the provisioned opaque incarnation')

  stage = 'signed browser register state'
  const state = await page.evaluate(async () => (await fetch('/register-state')).status)
  stage += ' (HTTP ' + state + ')'
  assert.equal(state, 200)
  stage = 'signed browser schedule edit'
  await page.getByRole('button', {name: 'Edit Synthetic bill', exact: true}).click()
  await page.locator('#entry [name=amount]').fill('-2.25')
  const edited = page.waitForResponse(response => new URL(response.url()).pathname === '/scheduled')
  await page.locator('#save').click()
  const editResponse = await edited
  stage += ' (HTTP ' + editResponse.status() + ')'
  assert.equal(editResponse.status(), 200)
  await page.getByText('Saved to the database.', {exact: true}).waitFor()
  pass('Signed packaged register saved the fictional -$2.25 schedule edit')

  stage = 'signed browser statement import'
  await page.getByRole('link', {name: 'Import a statement', exact: true}).click()
  await page.getByRole('heading', {name: 'Import a statement for ' + displayLabel}).waitFor()
  const date = scope.windows.import[0]
  const statement = {batch: 'release-fixture', start: date, end: date, opening: '100.00', closing: '99.97',
    csv: 'date,account,description,amount\n' + date + ',' + displayLabel + ',Synthetic posting ' + randomBytes(16).toString('hex') + ',-0.03'}
  for (const [name, value] of Object.entries(statement)) {
    await page.locator('#statement [name=' + name + ']').fill(value)
  }
  await page.getByRole('button', {name: 'Preview statement'}).click()
  await page.getByText('1 row reconciles to $99.97. Nothing saved.', {exact: true}).waitFor()
  const confirmed = page.waitForResponse(response => new URL(response.url()).pathname === '/statement-import/confirm')
  await page.locator('#confirm').click()
  const response = await confirmed
  assert.equal(response.status(), 200)
  assert.equal((await response.json()).data.result, 'accepted')
  pass('Signed packaged statement preview reconciled to $99.97 and confirm returned accepted')
} catch {
  // Browser errors can include request headers. Keep signed assertions out of transcripts.
  throw new Error('Packaged release rehearsal failed at ' + stage)
} finally {
  await browser?.close()
  if (app && app.exitCode === null) {
    const stopped = once(app, 'close')
    app.kill()
    if (await Promise.race([stopped, delay(3000, 'timeout', {ref: false})]) === 'timeout') {
      app.kill('SIGKILL')
      await stopped
    }
  }
  if (keys) await close(keys)
}
