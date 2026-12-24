import assert from 'node:assert/strict'
import {spawn, spawnSync} from 'node:child_process'
import {createHash, generateKeyPairSync, randomBytes, sign, X509Certificate} from 'node:crypto'
import {once} from 'node:events'
import {readFileSync, readdirSync, realpathSync, mkdtempSync, rmSync, writeFileSync, statSync} from 'node:fs'
import {createServer as createHttpsServer, request} from 'node:https'
import {createServer} from 'node:net'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {chromium} from 'playwright'
import {openingOperator, rehearseFirstOpening} from './hosted-first-opening.mjs'
import pg from 'pg'
import {createRegisterPostgres} from '../src/server/register-postgres.mjs'

const image = 'postgres:18.7-bookworm@sha256:d010eedf02d9fddccef1645e12d6ea4154b2b412606e130bc2149740613fcbc0'
const database = 'easywind_synthetic'
const firstOpening = process.argv[3] === '--first-opening'
const reader = 'easywind_candidate_read'
const editor = 'easywind_candidate_edit'
const forecaster = 'easywind_candidate_forecast'
const importer = 'easywind_candidate_import'
const importCapability = 'public.candidate_stage_csv_period(text,date,date,numeric,numeric,jsonb)'
const capability = 'public.candidate_forecast_snapshot(text,date,date,date,date)'
const random = () => randomBytes(20).toString('hex')
const readPassword = random()
const editPassword = random()
const forecastPassword = random()
const importPassword = random()
const adminPassword = random()
const root = resolve(process.env.HOSTED_TEST_SCRATCH ?? tmpdir())
const dir = mkdtempSync(join(root, 'per-115-'))
const output = join(dir, 'output')
const tools = resolve(process.argv[2] ?? '')
const crt = join(dir, 'cert.pem')
const key = join(dir, 'key.pem')
const authority = 'register.fixture.invalid'
const issuer = 'https://access.fixture.invalid'
const audience = 'synthetic-register'
const subject = 'synthetic:owner'
const keys = generateKeyPairSync('rsa', {modulusLength: 2048})
const now = Math.floor(Date.now() / 1000)
const header = 'cf-access-jwt-assertion'
const icon = '/icons/easy-wind-preview-v1.svg'
const secretMemo = 'Synthetic edit ' + random()
const privatePosting = 'Raw posting ' + random()
const privateSource = 'private-source-' + random()
const statementMemo = 'Synthetic statement ' + random()
const otherMemo = 'Other account ' + random()
const profileRoles = ['register_read', 'schedule_edit', 'forecast_read', 'statement_import']
const profileLogins = [1, 2].flatMap(number => profileRoles.map(role => 'test_profile_' + number + '_' + role))
const profileDatabases = [database, 'easywind_synthetic_second']
const cloneDatabase = 'easywind_synthetic_clone'
const cloneEditor = 'test_clone_schedule_edit'
let stage = 'initialization', container, app, browser, origin, port, identity, keyServer
let appOutput = ''

function command(program, args, input, cwd) {
  const result = spawnSync(program, args, {input, cwd, encoding: 'utf8', timeout: 120_000})
  if (result.status !== 0) throw new Error(program + ' failed')
  return result.stdout.trim()
}
const docker = (args, input) => command('docker', args, input)
const admin = (sql, target = database) => docker(['exec', '-i', container, 'psql', '-XAtq', '-v', 'ON_ERROR_STOP=1',
  '-U', 'fixture_admin', '-d', target], sql)
const pass = detail => process.stdout.write('PASS ' + detail + '\n')
const source = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8')
const activityClosed = () => assert.equal(admin(`SELECT count(*) FROM pg_stat_activity
  WHERE usename IN ('${reader}', '${editor}', '${forecaster}', '${importer}');`), '0')
const dataSnapshot = target => admin([
  'accounts', 'checkpoints', 'transfers', 'workbook_entries', 'scheduled_entries', 'scheduled_create_receipts',
  'statement_close_provenance', 'check_intent', 'check_observation', 'csv_period_batches',
].map(table => `SELECT row_to_json(t)::text || ':' || t.xmin::text FROM public.${table} t ORDER BY 1;`).join('\n'), target)
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url')
async function freeLoopbackPort() {
  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const {port} = probe.address()
  await new Promise(resolve => probe.close(resolve))
  return port
}

function assertion(sub, {kid = 'fixture', signingIssuer = issuer, signingAudience = audience, signingKey = keys.privateKey} = {}) {
  const message = encode({alg: 'RS256', kid}) + '.' + encode({
    iss: signingIssuer, aud: [signingAudience], sub, email: 'owner@fixture.invalid', type: 'app', iat: now, nbf: now, exp: now + 900,
  })
  return message + '.' + sign('sha256', Buffer.from(message), signingKey).toString('base64url')
}
const owner = assertion(subject)

function call(path, {method = 'GET', headers = {}, data, authenticated = true} = {}) {
  return new Promise((resolve, reject) => {
    const req = request({
      host: '127.0.0.1', servername: authority, port, ca: readFileSync(crt), path, method,
      headers: {Host: new URL(origin).host, ...(authenticated ? {[header]: owner} : {}), ...headers},
      signal: AbortSignal.timeout(8000),
    }, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => resolve({status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString()}))
      res.on('error', reject)
    })
    req.on('error', reject)
    req.end(data)
  })
}

async function checkBoot(stageFile, ageKey, expectSuccess = true) {
  const child = spawn(process.execPath, [new URL('./hosted-entry-listener.mjs', import.meta.url).pathname,
    output, crt, key, String(port)], {
    env: {RELEASE_STAGE: stageFile.split('.')[0], ...(ageKey ? {SOPS_AGE_KEY: ageKey} : {})},
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  app = child
  child.stdout.on('data', chunk => { appOutput += chunk })
  child.stderr.on('data', chunk => { appOutput += chunk })
  const outcome = await Promise.race([
    once(child.stdout, 'data').then(([data]) => data.toString().trim()),
    once(child, 'close').then(([code]) => code),
    delay(6000, 'timeout', {ref: false}),
  ])
  assert.equal(outcome, expectSuccess ? 'ready' : 1)
  if (!expectSuccess) app = undefined
}

async function stop() {
  if (!app) return
  const stopped = once(app, 'close')
  app.kill()
  if (await Promise.race([stopped, delay(3000, 'timeout', {ref: false})]) === 'timeout') {
    // Chromium may retain a speculative TLS connection to this disposable listener.
    app.kill('SIGKILL')
    await stopped
  }
  app = undefined
}

async function restartDatabase(pgPort) {
  docker(['restart', container])
  assert.equal(docker(['port', container, '5432/tcp']), '127.0.0.1:' + pgPort)
  for (let attempt = 0; ; attempt++) {
    try {
      if (admin("SELECT current_setting('ssl') = 'on' AND current_setting('listen_addresses') = '*';") === 't') return
    } catch {}
    if (attempt === 59) throw new Error('PostgreSQL fixture restart unavailable')
    await delay(250)
  }
}

const loginSettings = [
  'log_statement = none', 'log_duration = off', 'log_min_duration_statement = -1',
  'log_min_duration_sample = -1', 'log_transaction_sample_rate = 0',
  'log_parameter_max_length = 0', 'log_parameter_max_length_on_error = 0',
  'log_error_verbosity = terse', 'log_min_messages = error', 'log_min_error_statement = panic',
]
try {
  stage = 'identity-free build'
  command(process.execPath, ['hosted/build.mjs', join(tools, 'sops'), output])
  const fn = join(output, 'functions/index.func')
  const vc = JSON.parse(readFileSync(join(fn, '.vc-config.json')))
  assert.equal(vc.handler, 'hosted/entry.mjs')
  assert.equal(vc.runtime, 'nodejs24.x')
  assert.equal(vc.launcherType, 'Nodejs')
  assert.equal(vc.architecture, 'x86_64')
  assert.equal(vc.shouldAddHelpers, false)
  const packagedSops = join(fn, 'release-config/bin/sops')
  assert.ok(statSync(packagedSops).mode & 0o111)
  assert.equal(command(packagedSops, ['--version']).split('\n')[0], 'sops 3.12.2')
  for (const path of ['register-profile', 'register-state', 'saved-statement-closes', 'scheduled', 'register.js', 'exact-usd.js', icon.slice(1),
    'register-scope.mjs', 'register-csv-parser.js', 'statement-import', 'candidate-statement-import.js',
    'statement-import/preview', 'statement-import/confirm']) {
    assert.equal(realpathSync(join(output, 'functions', path + '.func')), fn)
  }
  const configDir = join(fn, 'config')
  const ciphertext = readdirSync(configDir).sort()
  assert.equal(ciphertext.length, 3)
  const stageFile = ciphertext[0]
  const generated = command(join(tools, 'age-keygen'), [])
  identity = generated.match(/^AGE-SECRET-KEY-1[A-Z0-9]{58}$/m)?.[0]
  const recipient = generated.match(/^# public key: (age1[0-9a-z]{58})$/m)?.[1]
  assert.ok(identity && recipient)
  pass('Build Output v3 Node entry, symlink routes, three ciphertexts and pinned executable SOPS')

  stage = 'isolated PostgreSQL 18 TLS fixture'
  command('openssl', ['req', '-new', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=' + authority, '-addext', 'subjectAltName=DNS:' + authority + ',IP:127.0.0.1',
    '-keyout', key, '-out', crt])
  const certificate = readFileSync(crt, 'utf8')
  // Docker can change an automatically assigned publish port on restart.
  const pgPort = String(await freeLoopbackPort())
  container = docker(['run', '--detach', '--publish', '127.0.0.1:' + pgPort + ':5432',
    '-e', 'POSTGRES_USER=fixture_admin', '-e', 'POSTGRES_DB=' + database,
    '-e', 'POSTGRES_PASSWORD=' + adminPassword, image])
  for (let attempt = 0; ; attempt++) {
    try {
      if (admin("SELECT current_setting('listen_addresses') = '*' AND current_setting('server_version_num')::int / 10000 = 18;") === 't') break
    } catch {}
    if (attempt === 59) throw new Error('PostgreSQL fixture unavailable')
    await delay(250)
  }
  const runtimeRoles = [reader, editor, forecaster, importer]
  const hba = (name, roles) => 'hostssl ' + name + ' ' + roles.join(',') + ' all scram-sha-256'
  const hostRules = firstOpening
    ? [hba(database, [...runtimeRoles, openingOperator])]
    : [hba(database, [...runtimeRoles, ...profileLogins.slice(0, 4)]),
        hba(profileDatabases[1], profileLogins.slice(4)), hba(cloneDatabase, [cloneEditor])]
  const hbaConfig = ['local all fixture_admin trust', ...hostRules, 'host all all all reject', ''].join('\n')
  for (const [name, contents] of [['server.key', readFileSync(key)], ['server.crt', certificate], ['pg_hba.conf', hbaConfig]]) {
    docker(['exec', '-i', '-u', 'postgres', container, 'sh', '-c',
      'umask 077; cat > "$PGDATA/' + name + '"'], contents)
  }
  admin("ALTER SYSTEM SET ssl = 'on'; SELECT pg_reload_conf();")
  for (let attempt = 0; admin('SHOW ssl;') !== 'on'; attempt++) {
    if (attempt === 59) throw new Error('PostgreSQL TLS unavailable')
    await delay(100)
  }
  port = await freeLoopbackPort()
  origin = 'https://' + authority + ':' + port
  const db = (role, password, target = database) =>
    'postgresql://' + role + ':' + password + '@127.0.0.1:' + pgPort + '/' + target
  if (firstOpening) {
    stage = 'first-opening ceremony'
    const markers = await rehearseFirstOpening({
      admin, database, db, roles: runtimeRoles, certificate, key: readFileSync(key), authority, origin, stageFile, icon,
      source, command, loginSettings, dataSnapshot, assertion, header, pass,
      install(document) {
        writeFileSync(join(configDir, stageFile), command(packagedSops, ['encrypt', '--age', recipient,
          '--input-type', 'json', '--output-type', 'json', '--filename-override', 'release.sops.json'],
        JSON.stringify(document), dir))
      },
      boot: () => checkBoot(stageFile, identity),
      stop,
      restart: () => restartDatabase(pgPort),
    })
    await stop()
    stage = 'first-opening Node and PostgreSQL log canaries'
    const logs = spawnSync('docker', ['logs', container], {encoding: 'utf8', timeout: 10_000})
    assert.equal(logs.status, 0)
    const captured = appOutput + logs.stdout + logs.stderr
    assert.ok([...markers, adminPassword, identity, 'csv-period-v1'].every(value => !captured.includes(value)))
    assert.doesNotMatch(captured, /SELECT public\.candidate_(?:stage_csv_period|record_first_opening)\(/i)
    pass('Actual Node stdout/stderr and PostgreSQL logs omit credential, assertion, statement row, receipt key and SQL canaries')
  } else {
    await rehearseHostedRegister({certificate, configDir, stageFile, packagedSops, recipient, fn, db, pgPort})
  }
} catch (error) {
  const location = error.stack?.match(/hosted-(?:register|first-opening)\.mjs:(\d+):\d+/)?.[1]
  process.stderr.write('FAIL ' + stage + ' (' + (error.code ?? error.name) +
    (location ? ', test line ' + location : '') + ')\n')
  process.exitCode = 1
} finally {
  await browser?.close()
  await stop()
  if (keyServer) await new Promise(resolve => keyServer.close(resolve))
  if (container) docker(['rm', '-f', '-v', container])
  rmSync(dir, {recursive: true, force: true})
}

async function rehearseHostedRegister({certificate, configDir, stageFile, packagedSops, recipient, fn, db, pgPort}) {
  for (const file of ['db/001.sql', 'db/002-scheduled-entries.sql', 'db/003-scheduled-create-receipts.sql',
    'db/004-statement-close.sql', 'db/005-check-cutoff.sql', 'db/006-csv-period.sql',
    'db/007-scheduled-cancellation.sql', 'local-register/fixtures.sql']) admin(source(file))
  admin(`
    SELECT create_scheduled_entry('fictional-checking','exact','2034-01-18',9007199254740994,
      'Exact fictional entry',9007199254740993);
    SELECT create_scheduled_entry('fictional-checking','edit-me','2034-02-08',2,'Fictional edit',-101);
    CREATE ROLE ${reader} LOGIN NOINHERIT PASSWORD '${readPassword}';
    CREATE ROLE ${editor} LOGIN NOINHERIT PASSWORD '${editPassword}';
    CREATE ROLE ${forecaster} LOGIN NOINHERIT PASSWORD '${forecastPassword}';
    CREATE ROLE ${importer} LOGIN NOINHERIT PASSWORD '${importPassword}';
  `)
  admin(source('tests/restricted-pg18-role.sql').replace(/\bpostgres\b/g, editor))
  admin(`
    GRANT CONNECT ON DATABASE ${database} TO ${reader},${forecaster},${importer};
    GRANT USAGE ON SCHEMA public TO ${reader},${forecaster},${importer};
    GRANT EXECUTE ON FUNCTION read_scheduled_entries(text),read_statement_closes(text),read_check_cutoff(text,date,date) TO ${reader};
    GRANT SELECT ON scheduled_entries,checkpoints,statement_close_provenance TO ${reader};
    ALTER POLICY fixture_schedule ON scheduled_entries TO ${reader},${editor};
    ALTER POLICY fixture_checkpoint ON checkpoints TO ${reader};
    ALTER POLICY fixture_close ON statement_close_provenance TO ${reader};
    REVOKE EXECUTE ON FUNCTION read_scheduled_entries(text),read_statement_closes(text),read_check_cutoff(text,date,date) FROM ${editor};
    REVOKE SELECT ON checkpoints,statement_close_provenance FROM ${editor};
    ${[reader, editor, forecaster, importer].flatMap(role => loginSettings.map(setting =>
      'ALTER ROLE ' + role + ' IN DATABASE ' + database + ' SET ' + setting + ';')).join('\n')}
  `)
  assert.equal(admin(`SELECT
    NOT has_function_privilege('${reader}', 'edit_scheduled_entry(text,text,date,bigint,text,bigint)', 'EXECUTE')
    AND NOT has_any_column_privilege('${reader}', 'scheduled_entries', 'UPDATE')
    AND NOT has_table_privilege('${editor}', 'workbook_entries', 'SELECT,INSERT,UPDATE,DELETE')
    AND NOT has_function_privilege('${editor}', 'create_scheduled_entry(text,text,date,bigint,text,bigint)', 'EXECUTE');`), 't')
  pass('PostgreSQL ' + admin('SHOW server_version;') + ' requires TLS and restricts the separate read and edit roles')

  stage = 'packaged SOPS cold boot'
  const config = {
    schemaVersion: 2, target: stageFile,
    database: {connectionUrl: db(reader, readPassword)},
    auth: {mode: 'signed-owner', ownerSubject: subject},
    assets: {faviconUrl: icon}, features: {forecastRead: false},
    fixtureHosting: {issuer, audience, origin, kid: 'fixture',
      publicKey: keys.publicKey.export({type: 'spki', format: 'pem'}), expiresAt: now + 900,
      editConnectionUrl: db(editor, editPassword), databaseCa: certificate},
  }
  function installFixture(document = config) {
    const encrypted = command(packagedSops, ['encrypt', '--age', recipient, '--input-type', 'json',
      '--output-type', 'json', '--filename-override', 'release.sops.json'], JSON.stringify(document), dir)
    assert.ok([readPassword, editPassword, forecastPassword, identity].every(value => !encrypted.includes(value)))
    writeFileSync(join(configDir, stageFile), encrypted)
  }
  installFixture()
  await checkBoot(stageFile, undefined, false)
  config.features.forecastRead = true
  installFixture()
  await checkBoot(stageFile, identity, false)
  config.features.forecastRead = false
  installFixture()
  await checkBoot(stageFile, identity)
  pass('Missing age identity and enabled forecast without its scoped connection stop startup, valid encrypted fixture boots')

  stage = 'native header admission and defaults'
  const snapshot = await call('/register-state?statement=2034-01-15')
  assert.equal(snapshot.status, 200)
  const state = JSON.parse(snapshot.body)
  assert.equal(state.entries[0].delta, '9007199254740993')
  assert.equal(state.entries[0].position, '9007199254740994')
  assert.equal(state.closes[0].balance, '-9007199254741001')
  assert.ok(!snapshot.body.includes('other-only'))
  const write = {
    method: 'PUT', headers: {Origin: origin, 'Content-Type': 'application/json'},
    data: JSON.stringify({id: 'edit-me', date: '2034-02-08', position: '2', delta: '-102', description: secretMemo}),
  }
  const forbidden = [
    call('/', {authenticated: false, headers: {'x-vercel-oidc-token': owner, 'x-forwarded-host': authority}}),
    call('/register-state', {headers: {[header]: assertion('synthetic:other')}}),
    call('/register-state', {headers: {[header]: [owner, owner]}}),
    call('/scheduled', {...write, headers: {...write.headers, Origin: 'https://other.fixture.invalid'}}),
    call('/scheduled', {...write, headers: {'Content-Type': 'application/json'}}),
    call('/scheduled', {...write, headers: {...write.headers, Host: 'generated.vercel.app', 'X-Forwarded-Host': authority}}),
    call(icon, {authenticated: false}),
  ]
  assert.ok((await Promise.all(forbidden)).every(r => r.status === 403 && r.headers['cache-control'] === 'no-store'))
  assert.equal((await call('/scheduled', {...write, method: 'POST'})).status, 405)
  assert.equal((await call('/scheduled', {...write, data: '{"id":'})).status, 400)
  assert.equal((await call('/scheduled', {...write, data: JSON.stringify({memo: 'x'.repeat(2048)})})).status, 400)
  assert.equal((await call('/statement-import/preview', {...write, method: 'POST'})).status, 404)
  assert.equal((await call('/saved-statement-closes')).status, 404)
  assert.equal((await call('/register-state?statement=2034-01-15&end=2034-02-09')).status, 400)
  assert.equal((await call('/scheduled', {...write, data: write.data.replace('edit-me', 'other-only')})).status, 503)
  assert.equal((await call('/register-state?statement=2034-01-15')).body, snapshot.body)
  pass('Exact strings 9007199254740993 cents and -9007199254741001 close, denied mutations leave rows unchanged')

  stage = 'Chromium edits through packaged HTTPS entry'
  const spki = new X509Certificate(certificate).publicKey.export({type: 'spki', format: 'der'})
  browser = await chromium.launch({
    ...(process.env.HOSTED_TEST_CHROMIUM ?
      {executablePath: process.env.HOSTED_TEST_CHROMIUM} : {channel: 'chromium'}),
    args: ['--no-proxy-server', '--host-resolver-rules=MAP ' + authority + ' 127.0.0.1, MAP * ~NOTFOUND',
      '--ignore-certificate-errors-spki-list=' + createHash('sha256').update(spki).digest('base64')],
  })
  pass('Chromium ' + browser.version() + ' started with fixture certificate pin')
  const page = await browser.newPage({extraHTTPHeaders: {[header]: owner}})
  stage = 'Chromium decodes the linked favicon through packaged HTTPS entry'
  const svgServed = once(app.stdout, 'data', {signal: AbortSignal.timeout(12_000)}).catch(() => [])
  {
    const navigation = await page.goto(origin + '/?statement=2034-01-15')
    assert.equal(navigation.status(), 200)
    assert.equal(await page.locator('link[rel=icon]').getAttribute('href'), icon)
    // Decode the page's favicon resource in Chromium even when a browser mode
    // omits its own tab-icon fetch.
    await page.evaluate(async () => {
      const image = new Image()
      image.src = document.querySelector('link[rel=icon]').href
      await image.decode()
    })
    const [served] = await svgServed
    assert.ok(served?.toString().includes('svg served'))
  }
  const svg = await call(icon)
  assert.equal(svg.status, 200)
  assert.match(svg.headers['content-type'], /^image\/svg\+xml/)
  assert.match(svg.body, /<svg\b/)
  stage = 'Chromium edits and recomputes the packaged register'
  await page.waitForFunction(() => document.querySelector('#forecast').textContent.startsWith('Ending -$1.09 ·'))
  assert.equal(await page.locator('#forecast-range, #saved-close-picker').count(), 0)
  await page.getByRole('button', {name: 'Edit Fictional edit'}).click()
  await page.locator('#entry input[name=description]').fill(secretMemo)
  await page.locator('#entry input[name=amount]').fill('-1.02')
  const saved = page.waitForResponse(r => r.url() === origin + '/scheduled' && r.request().method() === 'PUT')
  await page.locator('#save').click()
  assert.equal((await saved).status(), 200)
  await page.getByRole('button', {name: 'Edit ' + secretMemo}).waitFor()
  await page.waitForFunction(() => document.querySelector('#forecast').textContent.startsWith('Ending -$1.10 ·'))
  pass('Chromium ' + browser.version() + ' decodes the linked SVG, saves -102 cents and projects -110 cents')
  await page.close()

  stage = 'read saved edit and projection after restart before any replay'
  await stop()
  await checkBoot(stageFile, identity)
  const persisted = await call('/scheduled')
  assert.equal(persisted.status, 200)
  const persistedRows = JSON.parse(persisted.body)
  assert.equal(persistedRows.length, state.entries.length)
  const editedRows = persistedRows.filter(row => row.id === 'edit-me')
  assert.equal(editedRows.length, 1)
  assert.equal(editedRows[0].delta, '-102')
  assert.equal(editedRows[0].description, secretMemo)
  const restartedPage = await browser.newPage({extraHTTPHeaders: {[header]: owner}})
  assert.equal((await restartedPage.goto(origin + '/?statement=2034-01-15')).status(), 200)
  await restartedPage.getByRole('button', {name: 'Edit ' + secretMemo}).waitFor()
  await restartedPage.waitForFunction(() => document.querySelector('#forecast').textContent.startsWith('Ending -$1.10 ·'))
  pass('Before replay, a fresh process serves the saved -102 cents with unchanged row count and Chromium projects -110 cents')
  await restartedPage.close()

  stage = 'repeat edit and verify request teardown'
  assert.equal((await call('/scheduled', write)).status, 200)
  const replayed = await call('/scheduled')
  assert.equal(replayed.status, 200)
  assert.deepEqual(JSON.parse(replayed.body), persistedRows)
  assert.equal(admin("SELECT delta FROM scheduled_entries WHERE id = 'other-only';"), '-999999')
  activityClosed()
  pass('Identical PUT leaves exactly one edited row and all rows unchanged, connections close')

  stage = 'synthetic approved close and dedicated capability grants'
  admin(source('tests/scoped-register-rls.sql'))
  admin(source('db/optional/candidate-scope.sql'))
  admin(source('db/optional/candidate-forecast-read.sql'))
  admin(`
    INSERT INTO easywind_scope.capability (login_role, capability, account, first_day, last_day)
      VALUES ('${forecaster}', 'forecast', 'fictional-checking', '2033-12-31', '2035-12-31');
    INSERT INTO checkpoints (account, through_day, balance) VALUES
      ('fictional-checking','2034-11-30',120000), ('fictional-other','2034-11-30',33333);
    SELECT approve_statement_close('fictional-checking','2034-12-01','2034-12-31','fixture','dec',120000);
    SELECT approve_statement_close('fictional-other','2034-12-01','2034-12-31','fixture','other-dec',33333);
    SELECT create_scheduled_entry('fictional-checking','mailed-check','2034-12-29',1,'Mailed check',-25000);
    SELECT create_scheduled_entry('fictional-other','unrelated-credit','2035-01-05',1,'${otherMemo}',999999);
    SELECT record_check_intent('fictional-checking','mailed-check','2035-01-05');
    GRANT EXECUTE ON FUNCTION ${capability} TO ${forecaster};
  `)
  assert.equal(admin(`SELECT has_function_privilege('${forecaster}', '${capability}', 'EXECUTE')
    AND NOT has_function_privilege('${reader}', '${capability}', 'EXECUTE')
    AND NOT has_function_privilege('${editor}', '${capability}', 'EXECUTE')
    AND NOT EXISTS (SELECT FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r'
      AND has_any_column_privilege('${forecaster}', oid, 'SELECT,INSERT,UPDATE,REFERENCES'))
    AND NOT EXISTS (SELECT FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r'
      AND has_table_privilege('${forecaster}', oid, 'DELETE,TRUNCATE,TRIGGER'))
    AND NOT has_function_privilege('${forecaster}', 'edit_scheduled_entry(text,text,date,bigint,text,bigint)', 'EXECUTE');`), 't')
  const fixed = await call('/register-state')
  assert.equal(fixed.status, 200)
  const fixedPage = await browser.newPage({extraHTTPHeaders: {[header]: owner}})
  assert.equal((await fixedPage.goto(origin + '/')).status(), 200)
  await fixedPage.waitForFunction(() => document.querySelector('#forecast').textContent.startsWith('Ending '))
  const fixedSummary = await fixedPage.locator('#forecast').textContent()
  await fixedPage.close()
  const beforeRange = dataSnapshot()
  await stop()

  stage = 'packaged typed forecast configuration'
  const forecast = {connectionUrl: db(forecaster, forecastPassword),
    account: 'fictional-checking', firstClose: '2033-12-31', lastDay: '2035-12-31'}
  for (const bad of [
    forecast, // A connection alone cannot activate the feature.
    {...forecast, account: 'fictional-other'},
    {...forecast, connectionUrl: db(reader, readPassword)},
    {...forecast, connectionUrl: db(editor, editPassword)},
    {...forecast, connectionUrl: forecast.connectionUrl.replace('127.0.0.1', 'database.fixture.invalid')},
  ]) {
    config.features.forecastRead = bad !== forecast
    config.fixtureHosting.forecast = bad
    installFixture()
    await checkBoot(stageFile, identity, false)
  }
  config.features.forecastRead = true
  config.fixtureHosting.forecast = {...forecast, lastDay: '2035-12-30'}
  installFixture()
  await checkBoot(stageFile, identity)
  const approvedCloses = '/saved-statement-closes'
  const ranged = (end, close = '2034-12-31') => '/register-state?statement=' + close + '&end=' + end
  const unavailable = {error: 'Database operation could not be confirmed.'}
  const refused = {error: 'Invalid or unavailable forecast range.'}
  async function expectError(path, status, body, options) {
    const result = await call(path, options)
    assert.equal(result.status, status)
    assert.equal(result.headers['cache-control'], 'no-store')
    if (body) assert.deepEqual(JSON.parse(result.body), body)
  }
  await expectError(approvedCloses, 503, unavailable)
  await expectError(ranged('2035-01-05'), 400, refused)
  activityClosed()
  await stop()
  config.fixtureHosting.forecast = forecast
  installFixture()
  await checkBoot(stageFile, identity)
  pass('Invalid or reused login and foreign account rejected at boot. Mismatched date scope refused by PostgreSQL')

  stage = 'signed Chromium forecast through packaged HTTPS entry'
  const rangePage = await browser.newPage({extraHTTPHeaders: {[header]: owner}})
  const summary = rangePage.locator('#forecast')
  const picker = rangePage.getByRole('combobox', {name: 'Saved statement close'})
  async function applyRange(close, end, expected) {
    await picker.selectOption(close)
    await rangePage.getByLabel('Forecast end date').fill(end)
    await rangePage.getByRole('button', {name: 'Apply date range'}).click()
    await rangePage.waitForFunction(text => document.querySelector('#forecast').textContent === text, expected)
  }
  assert.equal((await rangePage.goto(origin + '/')).status(), 200)
  assert.equal(await rangePage.evaluate(() => location.protocol), 'https:')
  await rangePage.waitForFunction(text => document.querySelector('#forecast').textContent === text, fixedSummary)
  assert.equal((await call('/register-state')).body, fixed.body)
  assert.equal((await call(approvedCloses)).body,
    JSON.stringify([{date: '2034-12-31', balance: '120000'}, {date: '2034-01-15', balance: '-9007199254741001'}]))
  const low = 'Ending $950.00 · Low $950.00 · Below reserve'
  await applyRange('2034-12-31', '2035-01-05', low)
  assert.match(await rangePage.locator('#opening-status').textContent(), /Opening \$1,200\.00.*Forecast starts 2035-01-01/)
  assert.match(await rangePage.locator('#default-horizon').textContent(), /Reserve \$1,000\.00/)
  assert.match(await rangePage.locator('#check-list').textContent(), /mailed-check.*Outstanding.*2035-01-05/)
  assert.equal(await rangePage.getByRole('button', {name: /^Edit /}).count(), 0)
  assert.equal(await rangePage.locator('#entry').isVisible(), false)
  const rangeState = (date, state, amount, close = '2034-12-31', balance = '120000') => ({
    entries: [], checks: [{id: 'mailed-check', state, date, delta: amount}],
    needsReview: false, closes: [{date: close, balance}],
  })
  const outstanding = await call(ranged('2035-01-05'))
  assert.equal(outstanding.status, 200)
  assert.deepEqual(JSON.parse(outstanding.body), rangeState('2035-01-05', 'outstanding', '-25000'))
  pass('2034 fixture response and browser total unchanged across opt-in. Chromium shows approved 120000 less outstanding 25000 = low 95000, below reserve 100000')

  stage = 'invalid range, Host, identity, disabled import and runtime role drift'
  for (const query of [
    'end=2035-01-05', 'statement=2034-12-31', 'statement=&end=2035-01-05',
    'statement=2034-12-31&end=2034-12-31', 'statement=2034-12-31&end=2034-12-30',
    'statement=2034-12-31&end=2035-02-30', 'statement=2034-12-31&end=2035-01-05&end=2035-01-06',
    'statement=2034-12-31&statement=2034-12-31&end=2035-01-05',
    'statement=2034-12-31&end=2035-01-05&account=fictional-other',
    'statement=2034-12-30&end=2035-01-05', 'statement=2033-12-30&end=2034-01-02',
    'statement=2034-12-31&end=2036-01-01', 'statement=2033-12-31&end=2035-01-05',
  ]) await expectError('/register-state?' + query, 400, refused)
  for (const path of [approvedCloses, ranged('2035-01-05')]) {
    await expectError(path, 403, null, {authenticated: false})
    await expectError(path, 403, null, {headers: {[header]: assertion('synthetic:other')}})
    await expectError(path, 403, null, {headers: {Host: 'wrong.fixture.invalid', 'X-Forwarded-Host': new URL(origin).host}})
  }
  await expectError('/statement-import', 404, {error: 'Not found.'})
  await expectError('/candidate-statement-import.js', 404, {error: 'Not found.'})
  assert.equal(await rangePage.getByRole('link', {name: 'Import a fictional statement'}).count(), 0)
  for (const path of ['/statement-import/preview', '/statement-import/confirm']) {
    await expectError(path, 404, {error: 'Not found.'}, {...write, method: 'POST'})
  }
  for (const [disable, restore] of [
    [`REVOKE EXECUTE ON FUNCTION ${capability} FROM ${forecaster};`,
      `GRANT EXECUTE ON FUNCTION ${capability} TO ${forecaster};`],
    [`ALTER ROLE ${forecaster} IN DATABASE ${database} SET log_duration = on;`,
      `ALTER ROLE ${forecaster} IN DATABASE ${database} SET log_duration = off;`],
  ]) {
    admin(disable)
    await expectError(approvedCloses, 503, unavailable)
    await expectError(ranged('2035-01-05'), 503, unavailable)
    assert.equal((await call('/register-state')).body, fixed.body)
    activityClosed()
    admin(restore)
  }
  assert.equal(dataSnapshot(), beforeRange)
  pass('Invalid, unapproved, duplicate, oversized and cross-account requests refused. Wrong identity/Host and missing grant or unsafe role settings refused. Import disabled, no writes or leaked sessions')

  stage = 'matched posting and January close through Chromium'
  admin(`
    INSERT INTO workbook_entries (workbook, sheet, source_row, account, effective, description, delta)
      VALUES ('${privateSource}','posted',3,'fictional-checking','2035-01-08','${privatePosting}',-25000);
    SELECT record_check_observation('fictional-checking','${privateSource}','posted',3);
    SELECT confirm_check_match('fictional-checking','${privateSource}','posted',3,'mailed-check');
    SELECT approve_statement_close('fictional-checking','2035-01-01','2035-01-31','fixture','jan',95000);
  `)
  const afterMatch = dataSnapshot()
  await rangePage.reload()
  await rangePage.waitForFunction(() => document.querySelector('#forecast').textContent === 'Ending $1,200.00 · Low $1,200.00 · On target')
  await applyRange('2034-12-31', '2035-01-09', low)
  assert.deepEqual(await rangePage.locator('#entries tr').allTextContents(), [
    '2035-01-08—mailed-check (Matched and posted)-$250.00$950.00Read only',
  ])
  const matched = await call(ranged('2035-01-09'))
  assert.equal(matched.status, 200)
  assert.deepEqual(JSON.parse(matched.body), rangeState('2035-01-08', 'posted', '-25000'))
  await applyRange('2035-01-31', '2035-02-05', low)
  assert.equal(await rangePage.locator('#entries tr').count(), 0)
  const included = await call(ranged('2035-02-05', '2035-01-31'))
  assert.equal(included.status, 200)
  assert.deepEqual(JSON.parse(included.body), rangeState(null, 'posted-in-close', null, '2035-01-31', '95000'))
  await rangePage.reload()
  await rangePage.waitForFunction(text => document.querySelector('#forecast').textContent === text, low)
  assert.equal(await summary.textContent(), low)
  assert.equal(dataSnapshot(), afterMatch)
  activityClosed()
  pass('Jan 8 match replaces the Jan 5 estimate exactly once. Jan 31 approved 95000 stays 95000 in February after reload. Table rows and xmin unchanged, all sessions closed')

  stage = 'signed import configuration and execute-only TLS role'
  await rangePage.close()
  await stop()
  const importConnection = {connectionUrl: db(importer, importPassword)}
  for (const bad of [
    null, {connectionUrl: importConnection.connectionUrl, account: 'fictional-other'},
    ...[db(reader, readPassword), db(editor, editPassword), forecast.connectionUrl,
      importConnection.connectionUrl.replace('127.0.0.1', 'database.fixture.invalid'),
      importConnection.connectionUrl.replace(/:\d+\//, ':1/'),
    ].map(connectionUrl => ({connectionUrl})),
  ]) {
    config.fixtureHosting.statementImport = bad
    installFixture()
    await checkBoot(stageFile, identity, false)
  }
  config.features.forecastRead = false
  delete config.fixtureHosting.forecast
  config.fixtureHosting.statementImport = importConnection
  installFixture()
  await checkBoot(stageFile, identity, false)
  config.features.forecastRead = true
  config.fixtureHosting.forecast = forecast
  installFixture()

  admin(source('db/optional/candidate-statement-import.sql'))
  admin(`INSERT INTO easywind_scope.capability (login_role, capability, account, first_day, last_day)
    VALUES ('${importer}', 'import', 'fictional-checking', '2034-01-01', '2034-12-31');`)
  admin("INSERT INTO checkpoints (account,through_day,balance) VALUES ('fictional-checking','2034-02-26',237500);")
  admin("SELECT create_scheduled_entry('fictional-checking','demo-bank-fee','2034-04-01',1,'Fictional bank fee',-11);")
  const grant = 'GRANT EXECUTE ON FUNCTION ' + importCapability + ' TO ' + importer + ';'
  admin(grant)
  assert.equal(admin("SELECT proname FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND has_function_privilege('" +
    importer + "', oid, 'EXECUTE');"), 'candidate_stage_csv_period')
  for (const role of [reader, editor, forecaster, importer]) {
    assert.equal(admin("SELECT NOT has_any_column_privilege('" + role + "', 'public.workbook_entries', 'SELECT,INSERT,UPDATE,REFERENCES')" +
      " AND NOT has_table_privilege('" + role + "', 'public.postings', 'SELECT,INSERT,UPDATE,DELETE')" +
      " AND NOT has_function_privilege('" + role + "', 'public.stage_csv_period(text,text,date,date,numeric,numeric,jsonb)', 'EXECUTE')" +
      " AND NOT has_function_privilege('" + role + "', 'public.approve_statement_close(text,date,date,text,text,numeric)', 'EXECUTE')" +
      " AND has_function_privilege('" + role + "', '" + importCapability + "', 'EXECUTE') = " + (role === importer) + ';'), 't')
  }
  assert.equal(admin("SELECT NOT EXISTS (SELECT FROM pg_class WHERE relnamespace = 'public'::regnamespace" +
    " AND relkind IN ('r','v') AND (has_any_column_privilege('" + importer + "', oid, 'SELECT,INSERT,UPDATE,REFERENCES')" +
    " OR has_table_privilege('" + importer + "', oid, 'DELETE,TRUNCATE,TRIGGER,MAINTAIN')));"), 't')
  await checkBoot(stageFile, identity)
  pass('Import requires forecast and a fourth distinct restricted login on the same TLS endpoint. Only importer can execute staging, and no runtime role can read raw postings or execute native staging or approval')

  stage = 'read-only Chromium preview and native admission'
  const importPage = await browser.newPage({extraHTTPHeaders: {[header]: owner}})
  assert.equal((await importPage.goto(origin + '/')).status(), 200)
  await importPage.getByRole('link', {name: 'Import a fictional statement'}).click()
  await importPage.waitForURL(origin + '/statement-import')
  assert.equal(await importPage.evaluate(() => window.isSecureContext), true)
  const csv = rows => ['date,account,description,amount', ...rows].join('\r\n')
  const firstRows = [
    '2034-02-27,fictional-checking,"Cedar\'s ""demo"" reimbursement – ' + statementMemo + '",+325.00',
    '2034-02-28,fictional-checking,Demo groceries,-105.50',
    '2034-03-01,fictional-checking,Demo transit pass,-44.50',
  ]
  const first = {batch: 'hosted-cedar-first', start: '2034-02-27', end: '2034-03-01',
    opening: '2375.00', closing: '2550.00', csv: csv(firstRows)}
  const second = {batch: 'hosted-cedar-second', start: '2034-03-02', end: '2034-03-31',
    opening: '2550.00', closing: '2800.01', csv: csv([
      '2034-03-02,fictional-checking,Demo payroll,+400.00',
      '2034-03-15,fictional-checking,Demo groceries,-125.01',
      '2034-03-31,fictional-checking,Demo transit pass,-24.98',
    ])}
  const importPath = action => '/statement-import/' + action
  const upload = (data, headers) => ({method: 'POST',
    headers: {Origin: origin, 'Content-Type': 'application/json', ...headers}, data: JSON.stringify(data)})
  const sendImport = (action, data) => call(importPath(action), upload(data))
  async function reviewed(data) {
    const response = await sendImport('preview', data)
    assert.equal(response.status, 200)
    const {preview} = JSON.parse(response.body)
    assert.match(preview, /^[0-9a-f]{64}$/)
    return {...data, preview}
  }
  const confirm = importPage.getByRole('button', {name: 'Confirm statement import'})
  const previewButton = importPage.getByRole('button', {name: 'Preview statement'})
  const expectStatus = expected => importPage.waitForFunction(text =>
    document.querySelector('#import-status').textContent === text, expected, {timeout: 10_000})
  async function fillImport(data) {
    for (const [name, value] of Object.entries(data)) {
      await importPage.locator('#statement [name=' + name + ']').fill(value)
    }
  }
  const initialImport = dataSnapshot()
  assert.ok(await confirm.isDisabled())
  admin('ALTER ROLE ' + importer + ' IN DATABASE ' + database + ' SET log_min_error_statement = error;')
  await fillImport(first)
  await previewButton.click()
  await expectStatus('3 rows reconcile to $2,550.00. Nothing saved.')
  assert.deepEqual(await importPage.locator('#import-rows tbody tr').allTextContents(), [
    '2034-02-27Cedar\'s "demo" reimbursement – ' + statementMemo + '$325.00',
    '2034-02-28Demo groceries-$105.50', '2034-03-01Demo transit pass-$44.50',
  ])
  const firstReview = await reviewed(first)
  await expectError(importPath('confirm'), 503, null, upload(firstReview))
  assert.equal(dataSnapshot(), initialImport)
  activityClosed()
  admin('ALTER ROLE ' + importer + ' IN DATABASE ' + database + ' SET log_min_error_statement = panic;')
  for (const action of ['preview', 'confirm']) {
    for (const headers of [
      {Origin: ''}, {Origin: 'https://other.fixture.invalid'}, {Origin: [origin, origin]},
      {Host: 'other.fixture.invalid', 'X-Forwarded-Host': new URL(origin).host},
      {[header]: 'invalid'}, {[header]: owner.slice(0, -8) + 'invalidX'}, {[header]: [owner, owner]},
      {[header]: assertion('synthetic:other')}, {'Content-Type': 'text/plain'},
    ]) await expectError(importPath(action), 403, null, upload(firstReview, headers))
    await expectError(importPath(action), 403, null, {...upload(firstReview), authenticated: false})
    await expectError(importPath(action), 403, null, {method: 'POST', headers: {'Content-Type': 'application/json'}})
  }
  for (const path of ['/statement-import', '/candidate-statement-import.js']) {
    await expectError(path, 403, null, {authenticated: false})
  }
  assert.equal(dataSnapshot(), initialImport)
  pass('Secure Chromium preview renders three rows and 255000 cents even while the DB logging gate blocks confirm. Full row/xmin snapshot unchanged. Host, Origin, signature, identity and JSON refusals return 403')

  stage = 'statement input refusals and atomic rollback'
  for (const invalid of [
    {...first, opening: '2375.001'}, {...first, account: 'fictional-other'}, {...first, start: '2034-02-30'},
    {...first, start: '2033-12-31'}, {...first, end: '2034-02-28'}, {...first, end: '2034-05-01'},
    {...first, csv: csv(firstRows.map(row => row.replace('fictional-checking', 'fictional-other')))},
    {...first, csv: csv([...firstRows, '2034-03-01,fictional-other,Wrong account,+1.00'])},
    {...first, csv: csv([...firstRows, firstRows[0]])}, {...first, csv: 'x'.repeat(262145)},
  ]) await expectError(importPath('preview'), 400, null, upload(invalid))
  await expectError(importPath('preview'), 400, null, {...upload(first), data: '{"broken":'})
  await expectError(importPath('preview'), 422, null, upload({...first, closing: '2550.01'}))
  await expectError(importPath('confirm'), 400, null, upload(first))
  await expectError(importPath('confirm'), 400, null, upload({...firstReview, batch: 'changed-batch'}))
  const secondReview = await reviewed(second)
  await expectError(importPath('confirm'), 422, null, upload(secondReview))
  admin("CREATE FUNCTION fixture_reject_close() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN " +
    "RAISE EXCEPTION 'Synthetic forced failure'; END $$; CREATE TRIGGER fixture_reject_close BEFORE INSERT ON" +
    " statement_close_provenance FOR EACH ROW EXECUTE FUNCTION fixture_reject_close();")
  await expectError(importPath('confirm'), 503, null, upload(firstReview))
  assert.equal(dataSnapshot(), initialImport)
  activityClosed()
  admin('DROP TRIGGER fixture_reject_close ON statement_close_provenance; DROP FUNCTION fixture_reject_close();')
  pass('Invalid, mixed, duplicate, mismatched scope and stale confirmation refused. Missing prior close returns 422. Failure at close approval rolls back all rows and closes the session')

  stage = 'two statements and persisted managed forecast'
  const untouched = () => admin([
    'accounts', 'transfers', 'scheduled_entries', 'scheduled_create_receipts', 'check_intent', 'check_observation',
  ].map(table => 'SELECT row_to_json(t)::text || t.xmin::text FROM ' + table + ' t ORDER BY 1;').join('\n') + [
    'workbook_entries', 'checkpoints', 'statement_close_provenance', 'csv_period_batches',
  ].map((table, index) => "\nSELECT row_to_json(t)::text || t.xmin::text FROM " + table + " t WHERE account <> 'fictional-checking'" +
    " OR " + ['effective', 'through_day', 'period_end', 'period_end'][index] + " < '2034-02-27' ORDER BY 1;").join(''))
  const scopedBefore = untouched()
  await importPage.getByLabel('Statement reference').fill('changed')
  assert.ok(await confirm.isDisabled())
  await fillImport(first)
  await previewButton.click()
  await expectStatus('3 rows reconcile to $2,550.00. Nothing saved.')
  await confirm.click()
  await expectStatus('Statement postings and close saved.')
  activityClosed()
  const afterFirst = dataSnapshot()
  assert.deepEqual(JSON.parse((await sendImport('confirm', firstReview)).body), {result: 'replayed', end: first.end})
  for (const conflict of [{...first, batch: 'overlapping-period'}, {...first, csv: first.csv.replace('Demo groceries', 'Changed groceries')}]) {
    await expectError(importPath('confirm'), 409, null, upload(await reviewed(conflict)))
  }
  assert.equal(dataSnapshot(), afterFirst)
  await fillImport(second)
  await previewButton.click()
  await expectStatus('3 rows reconcile to $2,800.01. Nothing saved.')
  assert.equal(dataSnapshot(), afterFirst)
  const concurrent = await Promise.all([sendImport('confirm', secondReview), sendImport('confirm', secondReview)])
  assert.deepEqual(concurrent.map(response => response.status), [200, 200])
  assert.deepEqual(concurrent.map(response => JSON.parse(response.body).result).sort(), ['accepted', 'replayed'])
  assert.equal(admin("SELECT string_agg(period_end || '=' || approved_balance,',' ORDER BY period_end)" +
    " FROM statement_close_provenance WHERE account = 'fictional-checking' AND source = 'csv-period-v1';"),
  '2034-03-01=255000,2034-03-31=280001')
  assert.equal(admin("SELECT string_agg(delta::text,',' ORDER BY effective) FROM postings WHERE account = 'fictional-checking'" +
    " AND effective BETWEEN '2034-02-27' AND '2034-03-31';"), '32500,-10550,-4450,40000,-12501,-2498')
  assert.equal(admin("SELECT count(*) FROM csv_period_batches WHERE account = 'fictional-checking';"), '2')
  assert.equal(untouched(), scopedBefore)
  assert.equal(admin("SELECT count(*) FROM checkpoints WHERE account = 'fictional-checking' AND needs_review" +
    " AND through_day IN ('2034-12-31','2035-01-31');"), '2')
  pass('Explicit confirmation saves 255000 and 280001 cent closes, six exact postings and two receipts. Parallel confirm accepts once and replays once. Earlier and unrelated data preserved; native invalidation flags the later closes')
  stage = 'confirmed replay and follow saved-close link after restart'
  await confirm.click()
  await expectStatus('This statement was already saved.')
  const savedLink = importPage.getByRole('link', {name: 'Open the forecast from this saved close'})
  const savedHref = await savedLink.getAttribute('href')
  assert.equal(savedHref, '/?statement=2034-03-31&end=2034-04-01')
  const afterSecond = dataSnapshot()
  activityClosed()
  await importPage.close()

  stage = 'read-only forecast in a fresh process and Chromium context'
  await stop()
  await checkBoot(stageFile, identity)
  const freshPage = await browser.newPage({extraHTTPHeaders: {[header]: owner}})
  assert.equal((await freshPage.goto(origin + savedHref)).status(), 200)
  await freshPage.waitForFunction(() => document.querySelector('#forecast').textContent.startsWith('Ending $2,799.90 · Low $2,799.90'),
    undefined, {timeout: 10_000})
  assert.match(await freshPage.locator('#opening-status').textContent(), /Opening \$2,800\.01.*Forecast starts 2034-04-01/)
  await freshPage.close()
  const freshRange = await call(ranged('2034-04-01', second.end))
  assert.equal(freshRange.status, 200)
  assert.deepEqual(JSON.parse(freshRange.body), {entries: [
    {id: 'demo-bank-fee', date: '2034-04-01', delta: '-11', position: '1', description: 'Fictional bank fee'},
  ], checks: [], needsReview: false, closes: [{date: second.end, balance: '280001'}]})
  assert.deepEqual(JSON.parse((await sendImport('confirm', secondReview)).body), {result: 'replayed', end: second.end})
  admin('REVOKE EXECUTE ON FUNCTION ' + importCapability + ' FROM ' + importer + ';')
  await expectError(importPath('confirm'), 503, null, upload(secondReview))
  assert.equal(dataSnapshot(), afterSecond)
  activityClosed()
  pass('Fresh process forecasts 279990 cents after an 11-cent debit before any replay. Grant revocation refuses confirmation and all sessions close')

  stage = 'provisioned hosted profiles and pinned TLS key source'
  await stop()
  admin(source('db/optional/candidate-schedule-edit.sql'))
  admin(`CREATE DATABASE ${profileDatabases[1]} TEMPLATE ${database};
    REVOKE ALL ON DATABASE ${profileDatabases[1]} FROM PUBLIC;`)
  const rotated = generateKeyPairSync('rsa', {modulusLength: 2048})
  let signingKeys = keys
  let kid = 'profile-key'
  let keyReads = 0
  keyServer = createHttpsServer({key: readFileSync(key), cert: certificate}, (request, response) => {
    if (request.url !== '/cdn-cgi/access/certs') {
      response.writeHead(404).end()
      return
    }
    keyReads++
    response.writeHead(200, {'Content-Type': 'application/json', Age: '58'})
    response.end(JSON.stringify({keys: [{...signingKeys.publicKey.export({format: 'jwk'}), kid, alg: 'RS256', use: 'sig'}]}))
  }).listen(0, '127.0.0.1')
  await once(keyServer, 'listening')
  const signingIssuer = 'https://127.0.0.1:' + keyServer.address().port
  const ownerSubject = 'profile-owner-' + random()
  const profileSecrets = [ownerSubject]
  const profileIncarnations = []
  let firstIncarnation, firstProjection, oldTabs
  const outsideAccount = (account, target) => admin(['checkpoints', 'scheduled_entries', 'workbook_entries',
    'statement_close_provenance', 'csv_period_batches'].map(table =>
    `SELECT row_to_json(t)::text || ':' || t.xmin::text FROM public.${table} t WHERE account <> '${account}' ORDER BY 1;`
  ).join('\n'), target)
  for (const [index, target] of profileDatabases.entries()) {
    const run = sql => admin(sql, target)
    const year = '2041'
    const reserveCents = '9007199254740993'
    const [profileReader, profileEditor, profileForecaster, profileImporter] = profileLogins.slice(index * 4, index * 4 + 4)
    const roles = [profileReader, profileEditor, profileForecaster, profileImporter]
    const passwords = roles.map(() => random())
    const account = 'opaque-test-' + random()
    const memo = 'profile-memo-' + random()
    const batch = 'profile-batch-' + random()
    const ledgerIncarnation = run('SELECT gen_random_uuid();')
    profileIncarnations.push(ledgerIncarnation)
    profileSecrets.push(...passwords, account, memo, batch)
    const signingAudience = 'profile-audience'
    const register = {firstDay: year + '-02-05', lastDay: year + '-05-15'}
    const editBounds = {firstDay: year + '-02-11', lastDay: year + '-05-14'}
    const forecastBounds = {firstClose: year + '-02-01', lastDay: year + '-06-15', maxDays: 45}
    const importBounds = {firstDay: year + '-02-10', lastDay: year + '-05-31', maxDays: 30, csvLabel: 'Fixture CSV ' + year}
    const destinations = [
      ['register-read', register.firstDay, register.lastDay],
      ['schedule', editBounds.firstDay, editBounds.lastDay],
      ['forecast', forecastBounds.firstClose, forecastBounds.lastDay],
      ['import', importBounds.firstDay, importBounds.lastDay],
    ]
    const uri = index => db(roles[index], passwords[index], target)
    const displayLabel = 'Fixture ' + year + ' & "<checking>"'
    const configured = {
      schemaVersion: 3, target: stageFile, database: {connectionUrl: uri(0)},
      auth: {mode: 'signed-owner', ownerSubject}, assets: {faviconUrl: icon}, features: {forecastRead: true},
      hostedProfile: {account, ledgerIncarnation, accountId: 'test-' + year, displayLabel,
        currency: 'USD', reserveCents, register, edit: editBounds, databaseCa: certificate,
        editConnectionUrl: uri(1), forecast: {...forecastBounds, connectionUrl: uri(2)},
        statementImport: {...importBounds, connectionUrl: uri(3)},
        access: {origin, host: new URL(origin).host, issuer: signingIssuer, audience: signingAudience, issuerCa: certificate}},
    }
    for (const bad of [
      {reserveCents: 10000}, {currency: 'EUR'}, {editConnectionUrl: uri(0)},
      {ledgerIncarnation: undefined}, {ledgerIncarnation: ''}, {ledgerIncarnation: ledgerIncarnation + '\n'},
      {ledgerIncarnation: '00000000-0000-0000-0000-000000000000'},
      {register: {...register, firstDay: year + '-02-30'}}, {edit: {...editBounds, lastDay: year + '-05-16'}},
      {access: {...configured.hostedProfile.access, issuer: signingIssuer + '/keys'}},
      {access: {...configured.hostedProfile.access, host: 'forwarded.fixture.invalid'}},
    ]) {
      installFixture({...configured, hostedProfile: {...configured.hostedProfile, ...bad}})
      await checkBoot(stageFile, identity, false)
    }
    run(`
      INSERT INTO accounts (id, currency) VALUES ('${account}', 'USD');
      ${roles.map((role, i) => `
        CREATE ROLE ${role} LOGIN NOINHERIT PASSWORD '${passwords[i]}';
        GRANT CONNECT ON DATABASE ${target} TO ${role};
        GRANT USAGE ON SCHEMA public, easywind_scope TO ${role};
        GRANT EXECUTE ON FUNCTION easywind_scope.for_session(text) TO ${role};
        ${loginSettings.map(setting => `ALTER ROLE ${role} IN DATABASE ${target} SET ${setting};`).join('\n')}
        INSERT INTO easywind_scope.capability (login_role, capability, account, first_day, last_day)
          VALUES ('${role}', '${destinations[i][0]}', '${account}', '${destinations[i][1]}', '${destinations[i][2]}');
      `).join('\n')}
      GRANT EXECUTE ON FUNCTION public.read_scheduled_entries(text), easywind_scope.allows(text,text,date),
        easywind_scope.has_policy(regclass,name,"char",text,text) TO ${profileReader};
      GRANT SELECT ON public.scheduled_entries TO ${profileReader};
      CREATE POLICY candidate_register_read ON public.scheduled_entries FOR SELECT TO ${profileReader}
        USING (easywind_scope.allows('register-read', account, effective));
      GRANT EXECUTE ON FUNCTION public.candidate_edit_scheduled_entry(text,date,bigint,text,bigint) TO ${profileEditor};
      GRANT EXECUTE ON FUNCTION ${capability} TO ${profileForecaster};
      GRANT EXECUTE ON FUNCTION ${importCapability} TO ${profileImporter};
      SELECT create_scheduled_entry('fictional-other', 'other-${year}', '${year}-03-01', 1, '${otherMemo}', -106);
    `)
    const outsideBefore = outsideAccount(account, target)
    const otherTarget = profileDatabases[1 - index]
    const otherLedgerBefore = dataSnapshot(otherTarget)
    installFixture(configured)
    await checkBoot(stageFile, identity)
    const expectedProjection = {
      version: 1, ledgerIncarnation, accountId: 'test-' + year, displayLabel,
      currency: 'USD', reserveCents, opening: 'approved-closes',
      register, edit: editBounds, forecast: forecastBounds, statementImport: importBounds,
    }
    const scopeContext = encodeURIComponent(JSON.stringify(expectedProjection))
    const {ledgerIncarnation: _, ...unboundProjection} = expectedProjection
    const unboundContext = encodeURIComponent(JSON.stringify(unboundProjection))
    const token = () => assertion(ownerSubject, {kid, signingIssuer, signingAudience, signingKey: signingKeys.privateKey})
    const signed = (path, options = {}, proof = token()) => {
      const headers = {[header]: proof, ...(options.method ? {'X-Register-Scope': scopeContext} : {}), ...options.headers}
      if (headers['X-Register-Scope'] === undefined) delete headers['X-Register-Scope']
      return call(path, {...options, authenticated: false, headers})
    }
    const output = (result, status, expectedScope = expectedProjection) => {
      assert.equal(result.status, status)
      const body = JSON.parse(result.body)
      assert.ok(![...profileSecrets, target].some(value => result.body.includes(value) && value !== memo))
      if (body.scope) {
        assert.deepEqual(body.scope, expectedScope)
        return body.data
      }
      return body
    }
    const initialKeyReads = keyReads
    const profile = output(await signed('/register-profile'), 200)
    assert.equal(keyReads, initialKeyReads + 1)
    assert.deepEqual(profile, expectedProjection)
    if (index === 0) {
      firstIncarnation = ledgerIncarnation
      firstProjection = profile
    } else {
      assert.notEqual(ledgerIncarnation, firstIncarnation)
      assert.deepEqual(profile, {...firstProjection, ledgerIncarnation})
    }
    output(await signed('/register-state'), 503)
    await stop()
    // Installing the SQL alone creates no binding and cannot enable traffic.
    run(source('db/optional/candidate-ledger-incarnation.sql'))
    await checkBoot(stageFile, identity)
    output(await signed('/register-state'), 503)
    run(`
      INSERT INTO easywind_scope.ledger_binding (account, incarnation, database_oid)
      SELECT '${account}', '${ledgerIncarnation}', oid FROM pg_database WHERE datname = current_database();
    `)
    assert.equal(run(`SELECT bool_and(
        has_database_privilege(role, '${target}', 'CONNECT')
        AND NOT has_database_privilege(role, '${profileDatabases[1 - index]}', 'CONNECT')
        AND NOT has_table_privilege(role, 'easywind_scope.ledger_binding',
          'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
        AND NOT has_any_column_privilege(role, 'easywind_scope.ledger_binding', 'SELECT,INSERT,UPDATE,REFERENCES')
      ) FROM unnest(ARRAY[${roles.map(role => "'" + role + "'").join(',')}]) AS t(role);`), 't')
    await signed('/register-profile', {}, assertion(ownerSubject, {kid, signingIssuer,
      signingAudience: 'different-audience', signingKey: signingKeys.privateKey})).then(result => output(result, 403))
    await signed('/register-profile', {}, assertion(ownerSubject, {kid, signingIssuer: issuer,
      signingAudience, signingKey: signingKeys.privateKey})).then(result => output(result, 403))
    await signed('/register-profile', {}, assertion('other-owner', {kid, signingIssuer,
      signingAudience, signingKey: signingKeys.privateKey})).then(result => output(result, 403))
    await signed('/register-profile', {headers: {Host: 'wrong.fixture.invalid', 'X-Forwarded-Host': new URL(origin).host}})
      .then(result => output(result, 403))
    if (index === 0) {
      const previous = token()
      signingKeys = rotated
      kid = 'rotated-profile-key'
      await delay(2100)
      const beforeRotation = keyReads
      output(await signed('/register-profile'), 200)
      assert.equal(keyReads, beforeRotation + 1)
      output(await signed('/register-profile', {}, previous), 403)
    }

    stage = 'empty scoped Chromium register ' + year
    for (const [path, mime] of [
      ['/', 'text/html'], ['/index', 'text/html'], ['/statement-import', 'text/html'],
      ['/register.js', 'text/javascript'], ['/register-scope.mjs', 'text/javascript'],
      ['/register-csv-parser.js', 'text/javascript'], ['/candidate-statement-import.js', 'text/javascript'],
      ['/exact-usd.js', 'text/javascript'], [icon, 'image/svg+xml'],
    ]) {
      const response = await signed(path)
      assert.equal(response.status, 200)
      assert.equal(response.headers['content-type'], mime + '; charset=utf-8')
      assert.equal(response.headers['x-content-type-options'], 'nosniff')
      assert.ok([...profileSecrets, target, otherMemo, privateSource, privatePosting].every(value =>
        !response.body.includes(value)))
    }
    for (const path of ['/', '/statement-import', '/register-scope.mjs']) {
      assert.equal((await call(path, {authenticated: false})).status, 403)
    }
    assert.deepEqual(output(await signed('/register-state'), 200), {entries: [], closes: [], checks: [], needsReview: false})
    const context = await browser.newContext({extraHTTPHeaders: {[header]: token()}})
    const registerPage = await context.newPage()
    assert.equal((await registerPage.goto(origin + '/')).status(), 200)
    assert.equal(await registerPage.evaluate(() => window.isSecureContext), true)
    await registerPage.getByRole('heading', {name: displayLabel, exact: true}).waitFor()
    assert.deepEqual(JSON.parse(await registerPage.locator('html').getAttribute('data-public-scope')), expectedProjection)
    assert.equal(await registerPage.locator('#default-horizon').textContent(),
      'USD · Reserve $90,071,992,547,409.93')
    await registerPage.getByText('No approved opening selected. No forecast shown.', {exact: true}).waitFor()
    await registerPage.getByText('No scheduled entries in this range.', {exact: true}).waitFor()
    await registerPage.getByText('No usable approved statement closes.', {exact: true}).waitFor()
    assert.equal(await registerPage.locator('#opening-form').isVisible(), false)
    assert.doesNotMatch(await registerPage.locator('body').textContent(), /Fictional sample balance|2034 forecast/)
    assert.equal(await registerPage.locator('#forecast').textContent(), '')
    assert.deepEqual(output(await signed(approvedCloses), 200), [])
    pass(year + ' Chromium shows a literal scoped label and exact reserve, with an empty register and no approved opening or sample forecast')

    stage = 'native scoped admission and Chromium edit ' + year
    run(`
      SELECT create_scheduled_entry('${account}', 'profile-edit', '${year}-03-01', 1, '${memo}', 9007199254740993);
      SELECT create_scheduled_entry('${account}', 'before-scope', '${year}-02-04', 1, '${memo}', -105);
    `)
    const state = output(await signed('/register-state'), 200)
    assert.deepEqual(state, {
      entries: [{id: 'profile-edit', date: year + '-03-01', position: '1', description: memo, delta: '9007199254740993'}],
      closes: [], checks: [], needsReview: false,
    })
    output(await signed('/register-state?account=fictional-other'), 400)
    output(await signed(ranged(year + '-03-01', year + '-02-10')), 400)
    assert.deepEqual(output(await signed(approvedCloses), 200), [])
    const writeEdit = data => ({method: 'PUT', headers: {Origin: origin, 'Content-Type': 'application/json'},
      data: JSON.stringify(data)})
    const edit = {id: 'profile-edit', date: year + '-03-02', position: '2', description: memo, delta: '-9007199254740997'}
    for (const context of [undefined, unboundContext, [scopeContext, scopeContext]]) {
      const attempt = writeEdit(edit)
      output(await signed('/scheduled', {...attempt, headers: {...attempt.headers, 'X-Register-Scope': context}}), 409)
    }
    output(await signed('/scheduled', writeEdit({...edit, account: 'fictional-other'})), 400)
    output(await signed('/scheduled', writeEdit({...edit, date: year + '-05-16'})), 400)
    output(await signed('/scheduled', writeEdit({...edit, id: 'other-' + year})), 503)
    output(await signed('/scheduled', writeEdit({...edit, id: 'before-scope'})), 503)
    output(await signed('/scheduled', {...writeEdit(edit), headers: {...writeEdit(edit).headers, Origin: signingIssuer}}), 403)
    await registerPage.reload()
    await registerPage.getByRole('button', {name: 'Edit ' + memo}).click()
    await registerPage.locator('#entry input[name=date]').fill(edit.date)
    await registerPage.locator('#entry input[name=position]').fill(edit.position)
    await registerPage.locator('#entry input[name=amount]').fill('-90071992547409.97')
    const savedEdit = registerPage.waitForResponse(response => response.url().endsWith('/scheduled') &&
      response.request().method() === 'PUT')
    await registerPage.locator('#save').click()
    const editReceipt = await savedEdit
    assert.equal(editReceipt.status(), 200)
    assert.deepEqual(await editReceipt.json(), {scope: expectedProjection, data: {saved: true}})
    assert.equal(await editReceipt.request().headerValue('x-register-scope'), scopeContext)
    assert.deepEqual(output(await signed('/scheduled'), 200), [edit])

    run(`UPDATE easywind_scope.capability SET last_day = '${year}-05-13' WHERE login_role = '${profileEditor}'::regrole;`)
    output(await signed('/scheduled', writeEdit({...edit, delta: '42'})), 503)
    assert.deepEqual(output(await signed('/scheduled'), 200), [edit])
    run(`ALTER TABLE public.scheduled_entries DISABLE ROW LEVEL SECURITY;`)
    output(await signed('/scheduled'), 503)
    run(`ALTER TABLE public.scheduled_entries ENABLE ROW LEVEL SECURITY;`)
    run(`DROP POLICY candidate_register_read ON public.scheduled_entries;`)
    output(await signed('/register-state'), 503)
    run(`CREATE POLICY candidate_register_read ON public.scheduled_entries FOR SELECT TO ${profileReader}
      USING (easywind_scope.allows('register-read', account, effective));`)
    run(`UPDATE easywind_scope.capability SET last_day = '${editBounds.lastDay}' WHERE login_role = '${profileEditor}'::regrole;`)

    stage = 'scoped Chromium statement refusal and fixture checkpoint ' + year
    const statement = {batch, start: importBounds.firstDay, end: importBounds.firstDay,
      opening: '90071992547409.93', closing: '90071992547409.92',
      csv: csv([`${importBounds.firstDay},${importBounds.csvLabel},${memo},-0.01`])}
    for (const wrongLabel of [account, 'fictional-other']) {
      output(await signed(importPath('preview'), upload({...statement, csv: statement.csv.replace(importBounds.csvLabel, wrongLabel)})), 400)
    }
    output(await signed(importPath('preview'), upload({...statement, start: year + '-02-09'})), 400)
    const preview = output(await signed(importPath('preview'), upload(statement)), 200)
    assert.equal(preview.calculated, '9007199254740992')
    const request = upload({...statement, preview: preview.preview})
    await registerPage.getByRole('link', {name: 'Import a statement', exact: true}).click()
    const scopedImport = registerPage
    await scopedImport.getByRole('heading', {name: 'Import a statement for ' + displayLabel, exact: true}).waitFor()
    await scopedImport.getByText('Use this account label in the account column: ' + importBounds.csvLabel,
      {exact: false}).waitFor()
    const previewScoped = scopedImport.getByRole('button', {name: 'Preview statement'})
    const confirmScoped = scopedImport.locator('#confirm')
    const reviewedText = '1 row reconciles to $90,071,992,547,409.92. Nothing saved.'
    const waitImport = text => scopedImport.waitForFunction(expected =>
      document.querySelector('#import-status').textContent === expected, text, {timeout: 10_000})
    for (const [name, value] of Object.entries(statement)) {
      await scopedImport.locator('#statement [name=' + name + ']').fill(value)
    }
    const beforeRefusal = dataSnapshot(target)
    await previewScoped.click()
    await waitImport(reviewedText)
    const noCheckpoint = scopedImport.waitForResponse(response => response.url().endsWith(importPath('confirm')))
    await confirmScoped.click()
    const refusedReceipt = await noCheckpoint
    assert.equal(refusedReceipt.status(), 422)
    const reviewedPayload = refusedReceipt.request().postData()
    await waitImport('Statement was refused. Preview it again before confirming.')
    assert.equal(await confirmScoped.isDisabled(), true)
    assert.equal(dataSnapshot(target), beforeRefusal)
    assert.deepEqual(output(await signed(approvedCloses), 200), [])
    pass(year + ' Chromium preview reconciles 9007199254740992 cents; native confirm returns 422 with no prior-day checkpoint and no mutations')
    for (const action of ['preview', 'confirm']) {
      const attempt = action === 'preview' ? upload(statement) : request
      for (const context of [undefined, unboundContext, [scopeContext, scopeContext]]) {
        output(await signed(importPath(action), {...attempt, headers: {...attempt.headers, 'X-Register-Scope': context}}), 409)
      }
      output(await signed(importPath(action), {...attempt, headers: {...attempt.headers, Origin: signingIssuer}}), 403)
    }
    assert.equal(dataSnapshot(target), beforeRefusal)
    run(`
      SELECT create_scheduled_entry('${account}', 'prior-history', '${year}-01-15', 1, 'Synthetic old check', -101);
      SELECT record_check_intent('${account}', 'prior-history', '${year}-01-16');
      INSERT INTO workbook_entries (workbook, sheet, source_row, account, effective, description, delta)
        VALUES ('${privateSource}', 'profile-history', ${index + 8}, '${account}', '${year}-01-17', '${privatePosting}', -101);
      SELECT record_check_observation('${account}', '${privateSource}', 'profile-history', ${index + 8});
      SELECT confirm_check_match('${account}', '${privateSource}', 'profile-history', ${index + 8}, 'prior-history');
      INSERT INTO checkpoints (account, through_day, balance) VALUES ('${account}', '${year}-02-09', 9007199254740994);
    `)
    const wrongOpening = dataSnapshot(target)
    output(await signed(importPath('confirm'), request), 422)
    assert.equal(dataSnapshot(target), wrongOpening)
    run(`UPDATE checkpoints SET balance = 9007199254740993
      WHERE account = '${account}' AND through_day = '${year}-02-09';`)
    stage = 'ledger binding refusal through the packaged TLS entry'
    const beforeRefusals = profileDatabases.map(dataSnapshot)
    const deniedEdit = writeEdit({...edit, delta: '42'})
    const checkBindingRefusal = async (projection = expectedProjection) => {
      const exactWrite = attempt => ({...attempt, headers: {...attempt.headers,
        'X-Register-Scope': encodeURIComponent(JSON.stringify(projection))}})
      output(await signed('/register-state'), 503, projection)
      output(await signed(approvedCloses), 503, projection)
      output(await signed('/scheduled', exactWrite(deniedEdit)), 503, projection)
      output(await signed(importPath('confirm'), exactWrite(request)), 503, projection)
      assert.deepEqual(profileDatabases.map(dataSnapshot), beforeRefusals)
    }
    run(`DELETE FROM easywind_scope.ledger_binding WHERE account = '${account}';`)
    await checkBindingRefusal()
    run(`INSERT INTO easywind_scope.ledger_binding (account, incarnation, database_oid)
      SELECT '${account}', '${ledgerIncarnation}', oid FROM pg_database WHERE datname = current_database();`)
    await stop()
    const wrongIncarnation = index === 0 ? run('SELECT gen_random_uuid();') : firstIncarnation
    installFixture({...configured, hostedProfile: {...configured.hostedProfile, ledgerIncarnation: wrongIncarnation}})
    await checkBoot(stageFile, identity)
    const wrongProjection = {...expectedProjection, ledgerIncarnation: wrongIncarnation}
    assert.deepEqual(output(await signed('/register-profile'), 200), wrongProjection)
    await checkBindingRefusal(wrongProjection)
    await stop()
    installFixture(configured)
    await checkBoot(stageFile, identity)
    pass(index === 0
      ? 'Missing schema, missing DBA row and a wrong UUID fail closed. Scoped reads and both writes verify the binding in the database'
      : 'Two private databases and accounts have identical visible details. Reusing the first UUID on the second denies reads, edits and confirms with both row/xmin snapshots unchanged')

    stage = 'ledger registry permissions of the restricted TLS login'
    const restricted = new pg.Client({connectionString: uri(1), ssl: {ca: certificate, rejectUnauthorized: true}})
    await restricted.connect()
    try {
      const {rows} = await restricted.query(`SELECT ssl, (easywind_scope.for_session('schedule')).account IS NULL AS refused
        FROM pg_stat_ssl WHERE pid = pg_backend_pid()`)
      assert.deepEqual(rows, [{ssl: true, refused: true}])
      for (const sql of [
        'SELECT * FROM easywind_scope.ledger_binding',
        'INSERT INTO easywind_scope.ledger_binding DEFAULT VALUES',
        'UPDATE easywind_scope.ledger_binding SET incarnation = gen_random_uuid()',
        'DELETE FROM easywind_scope.ledger_binding',
        'TRUNCATE easywind_scope.ledger_binding',
      ]) await assert.rejects(restricted.query(sql), {code: '42501'})
    } finally {
      await restricted.end()
    }
    pass('Disjoint database grants, TLS verified, runtime registry enumeration, creation, rotation and deletion denied')

    if (oldTabs) {
      stage = 'stale Chromium writes after private ledger switch'
      const changed = 'Account scope changed. Reload this page and check what was saved before trying again.'
      const beforeStaleWrites = profileDatabases.map(dataSnapshot)
      const oldEdit = oldTabs.editPage.waitForResponse(response =>
        response.url() === origin + '/scheduled' && response.request().method() === 'PUT')
      await oldTabs.editPage.locator('#save').click()
      const editRefusal = await oldEdit
      assert.equal(editRefusal.status(), 409)
      assert.equal(await editRefusal.request().headerValue('x-register-scope'), oldTabs.scopeContext)
      assert.equal(editRefusal.request().postDataJSON().id, edit.id)
      assert.equal(editRefusal.request().postDataJSON().delta, '-107')
      assert.deepEqual((await editRefusal.json()).scope, expectedProjection)
      await oldTabs.editPage.getByText(changed, {exact: true}).waitFor()
      assert.equal(await oldTabs.editPage.locator('#save').isDisabled(), true)

      const oldConfirm = oldTabs.importPage.waitForResponse(response => response.url() === origin + importPath('confirm'))
      await oldTabs.confirm.click()
      const confirmRefusal = await oldConfirm
      assert.equal(confirmRefusal.status(), 409)
      assert.equal(await confirmRefusal.request().headerValue('x-register-scope'), oldTabs.scopeContext)
      assert.equal(confirmRefusal.request().postData(), oldTabs.payload)
      assert.deepEqual((await confirmRefusal.json()).scope, expectedProjection)
      await oldTabs.waitImport(changed)
      assert.equal(await oldTabs.confirm.isDisabled(), true)
      assert.equal(await oldTabs.preview.isDisabled(), true)
      assert.deepEqual(profileDatabases.map(dataSnapshot), beforeStaleWrites)
      await oldTabs.context.close()
      pass('Same owner, host and visible projection across two private databases and accounts. Old Chromium edit and exact pending confirm both return 409, disable writes and ask for reload and recheck. Both ledger row and xmin snapshots are unchanged')
    }

    await previewScoped.click()
    await waitImport(reviewedText)

    stage = 'exact concurrent scoped confirmation and lost acknowledgement ' + year
    const confirmationURL = origin + importPath('confirm')
    let confirmation
    await scopedImport.route(confirmationURL, async route => {
      try {
        const data = route.request().postData()
        const headers = await route.request().allHeaders()
        confirmation = {data, scope: headers['x-register-scope'], results: await Promise.all(
          [1, 2].map(() => call(importPath('confirm'), {method: 'POST', data, authenticated: false,
            headers: {[header]: headers[header], Origin: headers.origin, 'Content-Type': headers['content-type'],
              'X-Register-Scope': headers['x-register-scope']}})))}
      } finally {
        // Drop the acknowledgement only after both native requests finish.
        await route.abort()
      }
    }, {times: 1})
    await confirmScoped.click()
    await waitImport('Statement import could not be confirmed. Retry the same statement.')
    assert.equal(confirmation.data, reviewedPayload)
    assert.equal(confirmation.scope, scopeContext)
    assert.deepEqual(confirmation.results.map(result => output(result, 200).result).sort(), ['accepted', 'replayed'])
    assert.equal(await confirmScoped.textContent(), 'Retry same statement import')
    assert.equal(await previewScoped.isDisabled(), true)
    assert.equal(await scopedImport.locator('#statement [name=csv]').evaluate(field => field.readOnly), true)
    const closes = output(await signed(approvedCloses), 200)
    assert.deepEqual(closes, [{date: statement.end, balance: '9007199254740992'}])
    const afterSave = dataSnapshot(target)
    const altered = {...statement, closing: '90071992547409.91', csv: statement.csv.replace('-0.01', '-0.02')}
    const alteredPreview = output(await signed(importPath('preview'), upload(altered)), 200)
    output(await signed(importPath('confirm'), upload({...altered, preview: alteredPreview.preview})), 409)
    assert.equal(dataSnapshot(target), afterSave)

    stage = 'restart and scoped UI retry ' + year
    await stop()
    await checkBoot(stageFile, identity)
    if (index === 0) {
      const editPage = await context.newPage()
      assert.equal((await editPage.goto(origin + '/')).status(), 200)
      await editPage.getByRole('button', {name: 'Edit ' + memo}).click()
      await editPage.locator('#entry input[name=amount]').fill('-1.07')
      oldTabs = {context, editPage, importPage: scopedImport, confirm: confirmScoped, preview: previewScoped,
        waitImport, payload: confirmation.data, scopeContext}
    } else {
      const retryResponse = scopedImport.waitForResponse(response => response.url() === confirmationURL)
      await confirmScoped.click()
      const receipt = await retryResponse
      assert.equal(receipt.status(), 200)
      assert.equal(receipt.request().postData(), confirmation.data)
      assert.equal(await receipt.request().headerValue('x-register-scope'), scopeContext)
      await waitImport('This statement was already saved.')
      pass(year + ' Chromium reuses the exact pending confirmation after restart and displays the native replay receipt')
    }
    assert.equal(dataSnapshot(target), afterSave)
    assert.equal(outsideAccount(account, target), outsideBefore)
    assert.equal(dataSnapshot(otherTarget), otherLedgerBefore)
    pass(year + ' fresh Chromium edit and import stay on their authorized ledger. Concurrent exact confirms accept and replay once, changed confirmation is refused, and other account and database rows stay untouched')

    stage = 'persisted scoped Chromium forecast ' + year
    const end = year + '-03-10'
    const range = output(await signed(ranged(end, statement.end)), 200)
    assert.deepEqual(range, {entries: [edit], closes, checks: [], needsReview: false, range: {statement: statement.end, end}})
    const forecastPage = await context.newPage()
    assert.equal((await forecastPage.goto(origin + '/')).status(), 200)
    await forecastPage.getByRole('button', {name: 'Edit ' + memo}).waitFor()
    await forecastPage.getByRole('combobox', {name: 'Saved statement close'}).selectOption(statement.end)
    await forecastPage.getByLabel('Forecast end date').fill(end)
    await forecastPage.getByRole('button', {name: 'Apply date range'}).click()
    await forecastPage.getByText('Ending -$0.05 · Low -$0.05 · Overdraft', {exact: true}).waitFor()
    assert.match(await forecastPage.locator('#opening-status').textContent(),
      /Opening \$90,071,992,547,409\.92/)
    assert.equal(await forecastPage.getByRole('button', {name: /^Edit /}).count(), 0)
    assert.ok([otherMemo, privatePosting, privateSource, ...profileSecrets.filter(value => value !== memo)]
      .every(value => !JSON.stringify(range).includes(value)))
    await forecastPage.close()
    if (index === 1) await context.close()
    pass(year + ' restarted Chromium shows the saved 9007199254740992-cent close and exact -5-cent read-only forecast after the persisted edit')
    output(await signed(ranged(year + '-04-01', statement.end)), 400)
    run(`
      INSERT INTO scheduled_entries(account,id,effective,position,description,delta)
      SELECT '${account}', 'volume-' || n, '${year}-03-05', n, 'synthetic volume', 1 FROM generate_series(1, 401) n;
    `)
    output(await signed(ranged(end, statement.end)), 503)
    run(`DELETE FROM scheduled_entries WHERE account = '${account}' AND id LIKE 'volume-%';`)

    if (index === 1) {
      stage = 'same target PostgreSQL restart'
      await stop()
      await restartDatabase(pgPort)
      await checkBoot(stageFile, identity)
      const afterRestart = dataSnapshot(target)
      assert.deepEqual(output(await signed('/scheduled'), 200), [edit])
      assert.deepEqual(output(await signed(approvedCloses), 200), closes)
      assert.deepEqual(output(await signed(importPath('confirm'), request), 200), {result: 'replayed', end: statement.end})
      assert.equal(dataSnapshot(target), afterRestart)
      pass('Same database and application restart retain the binding, persisted edit and exact close. The import receipt replays without changes')

      stage = 'isolated database clone binding and explicit reprovisioning'
      const clonePassword = random()
      profileSecrets.push(clonePassword)
      run(`REVOKE CONNECT ON DATABASE ${target} FROM ${roles.join(',')};`)
      admin(`CREATE DATABASE ${cloneDatabase} TEMPLATE ${target};
        REVOKE ALL ON DATABASE ${cloneDatabase} FROM PUBLIC;
        CREATE ROLE ${cloneEditor} LOGIN NOINHERIT PASSWORD '${clonePassword}';
        GRANT CONNECT ON DATABASE ${cloneDatabase} TO ${cloneEditor};
        ${loginSettings.map(setting => `ALTER ROLE ${cloneEditor} IN DATABASE ${cloneDatabase} SET ${setting};`).join('\n')}`)
      const clone = sql => admin(sql, cloneDatabase)
      assert.equal(clone(`SELECT incarnation = '${ledgerIncarnation}'
        AND database_oid <> (SELECT oid FROM pg_database WHERE datname = current_database())
        FROM easywind_scope.ledger_binding;`), 't')
      assert.equal(clone(`SELECT NOT has_database_privilege('${profileEditor}', current_database(), 'CONNECT')
        AND NOT has_database_privilege('${cloneEditor}', '${target}', 'CONNECT');`), 't')
      clone(`GRANT USAGE ON SCHEMA public, easywind_scope TO ${cloneEditor};
        GRANT EXECUTE ON FUNCTION easywind_scope.for_session(text),
          public.candidate_edit_scheduled_entry(text,date,bigint,text,bigint) TO ${cloneEditor};
        INSERT INTO easywind_scope.capability (login_role, capability, account, first_day, last_day)
          VALUES ('${cloneEditor}', 'schedule', '${account}', '${editBounds.firstDay}', '${editBounds.lastDay}');`)
      const cloneWrite = async expected => {
        const adapter = createRegisterPostgres(undefined, {
          login: {host: '127.0.0.1', port: pgPort, database: cloneDatabase, user: cloneEditor, password: clonePassword},
          databaseCa: certificate, capability: 'schedule', account, currency: 'USD', ...editBounds,
          ledgerIncarnation: expected,
        })
        try {
          await adapter.editScheduledEntry({...edit, delta: '42'})
        } finally {
          await adapter.close()
        }
      }
      const cloneBefore = dataSnapshot(cloneDatabase)
      await assert.rejects(cloneWrite(ledgerIncarnation), {message: 'Register database unavailable.'})
      assert.equal(dataSnapshot(cloneDatabase), cloneBefore)
      const freshIncarnation = clone(`UPDATE easywind_scope.ledger_binding SET incarnation = DEFAULT,
        database_oid = (SELECT oid FROM pg_database WHERE datname = current_database())
        WHERE account = '${account}' RETURNING incarnation;`)
      assert.notEqual(freshIncarnation, ledgerIncarnation)
      assert.notEqual(freshIncarnation, firstIncarnation)
      await assert.rejects(cloneWrite(ledgerIncarnation), {message: 'Register database unavailable.'})
      assert.equal(dataSnapshot(cloneDatabase), cloneBefore)
      await cloneWrite(freshIncarnation)
      assert.equal(clone(`SELECT delta FROM scheduled_entries WHERE account = '${account}' AND id = 'profile-edit';`), '42')
      assert.equal(dataSnapshot(target), afterRestart)
      run(`GRANT CONNECT ON DATABASE ${target} TO ${roles.join(',')};`)
      pass('A same-cluster template copy carries the old UUID but fails at its new catalog OID. Dedicated credentials, explicit DBA reprovisioning and the fresh UUID allow only the clone edit')
    }

    stage = 'date and account restrictions after ledger verification'
    run(`UPDATE easywind_scope.capability SET account = 'fictional-other' WHERE login_role = '${profileImporter}'::regrole;
      UPDATE easywind_scope.capability SET last_day = '${year}-06-14' WHERE login_role = '${profileForecaster}'::regrole;`)
    output(await signed(importPath('confirm'), request), 503)
    output(await signed(approvedCloses), 503)
    assert.equal(admin(`SELECT count(*) FROM pg_stat_activity WHERE usename LIKE 'test_profile_%';`), '0')
    run(`DROP POLICY candidate_register_read ON public.scheduled_entries;`)
    await stop()
  }
  pass('Two non-2034 encrypted profiles returned needsReview=false and empty closes for the unranged register over HTTPS and PostgreSQL TLS')
  pass('Separate TLS roles verified exact cents, scope and RLS refusal, signed admission and rotated HTTPS keys, no early closing balance, and import replay')

  stage = 'raw response, artifact and log canaries'
  const privateBytes = [privatePosting, privateSource, otherMemo, 'unrelated-credit']
  assert.ok(privateBytes.every(value => ![outstanding, matched, included].some(response => response.body.includes(value))))
  const forbiddenBytes = [readPassword, editPassword, forecastPassword, importPassword, adminPassword, identity, owner,
    secretMemo, statementMemo, first.batch, second.batch, ...privateBytes, ...profileSecrets, ...profileIncarnations]
  const dbLogs = spawnSync('docker', ['logs', container], {encoding: 'utf8', timeout: 10_000})
  assert.equal(dbLogs.status, 0)
  const logs = appOutput + dbLogs.stdout + dbLogs.stderr
  stage = 'Node and PostgreSQL log canaries'
  assert.ok([...forbiddenBytes, 'csv-period-v1'].every(value => !logs.includes(value)))
  assert.doesNotMatch(logs, /SELECT public\.candidate_stage_csv_period\(/)
  stage = 'package artifact canaries'
  for (const entry of readdirSync(fn, {recursive: true, withFileTypes: true})) {
    if (entry.isFile()) {
      const bytes = readFileSync(join(entry.parentPath, entry.name))
      assert.ok(forbiddenBytes.every(value => !bytes.includes(value)))
    }
  }
  pass('Raw posting, source and unrelated-account values absent from ranged responses, canaries absent from Node/PostgreSQL logs and the artifact')
}
