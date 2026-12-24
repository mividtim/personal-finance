import assert from 'node:assert/strict'
import {createHash, generateKeyPairSync, randomBytes, randomUUID, X509Certificate} from 'node:crypto'
import {once} from 'node:events'
import {createServer} from 'node:https'
import {fileURLToPath} from 'node:url'
import {chromium} from 'playwright'
import pg from 'pg'

export const openingOperator = 'easywind_opening_operator'
const openingCall = 'SELECT public.candidate_record_first_opening($1::numeric) AS receipt'
const openingFunction = 'public.candidate_record_first_opening(numeric)'
const scopedFunctions = [
  'public.read_scheduled_entries(text)',
  'public.candidate_edit_scheduled_entry(text,date,bigint,text,bigint)',
  'public.candidate_forecast_snapshot(text,date,date,date,date)',
  'public.candidate_stage_csv_period(text,date,date,numeric,numeric,jsonb)',
]
const random = () => randomBytes(20).toString('hex')
const previewPath = '/statement-import/preview'
const confirmPath = '/statement-import/confirm'
const closesPath = '/saved-statement-closes'

export async function rehearseFirstOpening({
  admin, database, db, roles, certificate, key, authority, origin, stageFile, icon,
  source, command, loginSettings, dataSnapshot, assertion, header, pass, install, boot, stop, restart,
}) {
  const expected = JSON.parse(command('python3', [fileURLToPath(new URL('./first-opening-source.py', import.meta.url))],
    source('tests/fixtures/fictional-first-opening.json')))
  const {statement, csvLabel, openingDay, openingCents, closingCents, rows, endingCents} = expected
  const scheduled = {id: 'next-locker-fee', position: '1', ...expected.scheduled}
  const forecastEnd = scheduled.date
  const account = 'alder-' + random()
  const otherAccount = 'other-' + random()
  const passwords = new Map([...roles, openingOperator].map(role => [role, random()]))
  const [reader, editor, forecaster, importer] = roles
  const scopeRows = [
    [reader, 'register-read', statement.start, forecastEnd],
    [editor, 'schedule', forecastEnd, forecastEnd],
    [forecaster, 'forecast', openingDay, forecastEnd],
    [importer, 'import', statement.start, statement.end],
    [openingOperator, 'opening', openingDay, openingDay],
  ]
  const connect = role => new pg.Client({
    connectionString: db(role, passwords.get(role)), ssl: {ca: certificate, rejectUnauthorized: true},
  })
  for (const file of [
    'db/001.sql', 'db/002-scheduled-entries.sql', 'db/003-scheduled-create-receipts.sql', 'db/004-statement-close.sql',
    'db/005-check-cutoff.sql', 'db/006-csv-period.sql', 'db/007-scheduled-cancellation.sql',
    'db/008-monthly-checking.sql', 'db/009-monthly-occurrence-skip.sql', 'tests/scoped-register-rls.sql',
    'db/optional/candidate-scope.sql', 'db/optional/candidate-first-opening.sql', 'db/optional/candidate-schedule-edit.sql',
    'db/optional/candidate-forecast-read.sql', 'db/optional/candidate-statement-import.sql',
    'db/optional/candidate-ledger-incarnation.sql',
  ]) admin(source(file))

  admin(`
    REVOKE ALL ON DATABASE ${database} FROM PUBLIC;
    REVOKE ALL ON SCHEMA public FROM PUBLIC;
    REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC;
    INSERT INTO public.accounts (id,currency) VALUES ('${account}','USD'), ('${otherAccount}','USD');
    ${scopeRows.map(([role, capability, firstDay, lastDay]) => `
      CREATE ROLE ${role} LOGIN NOINHERIT PASSWORD '${passwords.get(role)}';
      GRANT CONNECT ON DATABASE ${database} TO ${role};
      GRANT USAGE ON SCHEMA public TO ${role};
      ${loginSettings.map(setting => `ALTER ROLE ${role} IN DATABASE ${database} SET ${setting};`).join('\n')}
      INSERT INTO easywind_scope.capability (login_role,capability,account,first_day,last_day)
        VALUES ('${role}','${capability}','${account}','${firstDay}','${lastDay}');
    `).join('\n')}
    GRANT USAGE ON SCHEMA easywind_scope TO ${roles.join(',')};
    GRANT EXECUTE ON FUNCTION easywind_scope.for_session(text) TO ${roles.join(',')};
    GRANT EXECUTE ON FUNCTION easywind_scope.allows(text,text,date),
      easywind_scope.has_policy(regclass,name,"char",text,text) TO ${reader};
    ${roles.map((role, index) => `GRANT EXECUTE ON FUNCTION ${scopedFunctions[index]} TO ${role};`).join('\n')}
    GRANT SELECT ON public.scheduled_entries TO ${reader};
    CREATE POLICY candidate_register_read ON public.scheduled_entries FOR SELECT TO ${reader}
      USING (easywind_scope.allows('register-read', account, effective));
    GRANT EXECUTE ON FUNCTION ${openingFunction} TO ${openingOperator};
  `)
  const incarnation = admin(`INSERT INTO easywind_scope.ledger_binding (account,database_oid)
    SELECT '${account}', oid FROM pg_database WHERE datname = current_database() RETURNING incarnation;`)
  const snapshot = () => dataSnapshot() + admin(`
    SELECT row_to_json(b)::text || ':' || b.xmin FROM easywind_scope.ledger_binding b ORDER BY 1;
    SELECT row_to_json(c)::text || ':' || c.xmin FROM easywind_scope.capability c ORDER BY 1;
  `)
  const readRows = sql => JSON.parse(admin(sql))
  const openingRows = () => readRows(`SELECT coalesce(json_agg(json_build_array(account,through_day,balance::text,needs_review)
    ORDER BY through_day), '[]') FROM public.checkpoints;`)
  const counts = () => readRows(`SELECT json_build_array(
    (SELECT count(*) FROM public.workbook_entries),
    (SELECT count(*) FROM public.statement_close_provenance),
    (SELECT count(*) FROM public.csv_period_batches));`)
  const initial = snapshot()
  assert.deepEqual(openingRows(), [])
  assert.deepEqual(counts(), [0, 0, 0])
  assert.equal(admin(`SELECT bool_and(NOT rolsuper AND NOT rolbypassrls AND NOT rolcreaterole
    AND NOT EXISTS (SELECT FROM pg_auth_members WHERE member = r.oid)
    AND NOT has_table_privilege(rolname,'easywind_scope.ledger_binding','SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN')
    AND NOT has_any_column_privilege(rolname,'easywind_scope.ledger_binding','SELECT, INSERT, UPDATE, REFERENCES'))
    FROM pg_roles r WHERE rolname IN (${[...roles, openingOperator].map(role => "'" + role + "'").join(',')});`), 't')

  for (const role of [...roles, openingOperator]) {
    const client = connect(role)
    await client.connect()
    try {
      const result = await client.query(`SELECT session_user AS login, ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()`)
      assert.deepEqual(result.rows, [{login: role, ssl: true}])
      await assert.rejects(client.query('INSERT INTO public.checkpoints DEFAULT VALUES'), {code: '42501'})
      await assert.rejects(client.query('UPDATE easywind_scope.ledger_binding SET incarnation = gen_random_uuid()'), {code: '42501'})
      if (role !== openingOperator) {
        await assert.rejects(client.query(openingCall, ['0']), {code: '42501'})
      } else {
        assert.equal(admin(`SELECT bool_and(NOT has_function_privilege('${openingOperator}', fn, 'EXECUTE'))
          FROM unnest(ARRAY[${scopedFunctions.map(fn => "'" + fn + "'").join(',')}]) AS t(fn);`), 't')
      }
    } finally {
      await client.end()
    }
  }
  assert.equal(snapshot(), initial)
  pass('Fresh PostgreSQL ' + admin('SHOW server_version;') + ' has zero checkpoints, postings, provenance and receipts. Four runtime logins and the operator use verified TLS. Runtime opening and ledger registry writes are denied.')

  const signing = generateKeyPairSync('rsa', {modulusLength: 2048})
  const kid = 'alder-fixture'
  const audience = 'alder-ceremony'
  const subject = 'alder-owner-' + random()
  const jwks = createServer({key, cert: certificate}, (req, res) => {
    if (req.url !== '/cdn-cgi/access/certs') return res.writeHead(404).end()
    res.writeHead(200, {'Content-Type': 'application/json'})
    res.end(JSON.stringify({keys: [{...signing.publicKey.export({format: 'jwk'}), kid, alg: 'RS256', use: 'sig'}]}))
  }).listen(0, '127.0.0.1')
  await once(jwks, 'listening')
  const issuer = 'https://127.0.0.1:' + jwks.address().port
  const token = assertion(subject, {kid, signingIssuer: issuer, signingAudience: audience, signingKey: signing.privateKey})
  const register = {firstDay: statement.start, lastDay: forecastEnd}
  const edit = {firstDay: forecastEnd, lastDay: forecastEnd}
  const forecast = {firstClose: openingDay, lastDay: forecastEnd, maxDays: 4}
  const statementImport = {firstDay: statement.start, lastDay: statement.end, maxDays: 3, csvLabel}
  const displayLabel = 'Fictional Alder Checking'
  const config = {
    schemaVersion: 3, target: stageFile, database: {connectionUrl: db(reader, passwords.get(reader))},
    auth: {mode: 'signed-owner', ownerSubject: subject}, assets: {faviconUrl: icon}, features: {forecastRead: true},
    hostedProfile: {account, accountId: 'fictional-alder', displayLabel, currency: 'USD', reserveCents: '0',
      ledgerIncarnation: incarnation, register, edit, databaseCa: certificate,
      editConnectionUrl: db(editor, passwords.get(editor)),
      forecast: {...forecast, connectionUrl: db(forecaster, passwords.get(forecaster))},
      statementImport: {...statementImport, connectionUrl: db(importer, passwords.get(importer))},
      access: {origin, host: new URL(origin).host, issuer, audience, issuerCa: certificate}},
  }
  assert.ok(!JSON.stringify(config).includes(passwords.get(openingOperator)))

  let browser
  try {
    install(config)
    await boot()
    const pin = createHash('sha256').update(new X509Certificate(certificate).publicKey.export({
      format: 'der', type: 'spki',
    })).digest('base64')
    browser = await chromium.launch({
      ...(process.env.HOSTED_TEST_CHROMIUM ?
        {executablePath: process.env.HOSTED_TEST_CHROMIUM} : {channel: 'chromium'}),
      args: ['--no-proxy-server', '--host-resolver-rules=MAP ' + authority + ' 127.0.0.1, MAP * ~NOTFOUND',
        '--ignore-certificate-errors-spki-list=' + pin],
    })
    pass('Chromium ' + browser.version() + ' · Node ' + process.version + ' · Python Decimal oracle checked the prior-day advice against the completed statement')
    async function newContext() {
      const context = await browser.newContext({extraHTTPHeaders: {[header]: token}, serviceWorkers: 'block'})
      context.setDefaultTimeout(10_000)
      return context
    }
    const context = await newContext()
    const page = await context.newPage()
    assert.equal((await page.goto(origin + '/')).status(), 200)
    assert.equal(await page.evaluate(() => isSecureContext), true)
    const projection = JSON.parse(await page.locator('html').getAttribute('data-public-scope'))
    assert.equal(projection.ledgerIncarnation, incarnation)
    assert.equal(projection.displayLabel, displayLabel)
    const scope = encodeURIComponent(JSON.stringify(projection))
    const http = (path, data, context = scope, tab = page) => tab.evaluate(async ({path, data, context}) => {
      const response = await fetch(path, data === undefined ? undefined : {
        method: 'POST', headers: {'Content-Type': 'application/json', 'X-Register-Scope': context},
        body: JSON.stringify(data),
      })
      return {status: response.status, body: await response.json()}
    }, {path, data, context})
    const expectData = (result, data) => assert.deepEqual(result, {status: 200, body: {scope: projection, data}})
    const empty = {entries: [], closes: [], checks: [], needsReview: false}
    expectData(await http('/register-state'), empty)
    expectData(await http(closesPath), [])
    assert.equal((await http('/first-opening')).status, 404)
    await page.getByText('No approved opening selected. No forecast shown.', {exact: true}).waitFor()
    await page.getByText('No usable approved statement closes.', {exact: true}).waitFor()
    await page.getByText('No scheduled entries in this range.', {exact: true}).waitFor()
    assert.equal(await page.locator('#forecast').textContent(), '')
    assert.equal(await page.locator('#opening-form').isVisible(), false)
    assert.equal(snapshot(), initial)

    await page.getByRole('link', {name: 'Import a statement', exact: true}).click()
    const waitImport = message => page.getByText(message, {exact: true}).waitFor()
    for (const [name, value] of Object.entries(statement)) {
      await page.locator('#statement [name=' + name + ']').fill(value)
    }
    const previewButton = page.getByRole('button', {name: 'Preview statement'})
    const confirmButton = page.locator('#confirm')
    async function clickReceipt(button, path) {
      const pending = page.waitForResponse(response => response.url() === origin + path)
      await button.click()
      return pending
    }
    async function preview() {
      const result = await clickReceipt(previewButton, previewPath)
      const body = await result.json()
      assert.equal(result.status(), 200)
      assert.deepEqual(body.scope, projection)
      assert.equal(body.data.end, statement.end)
      assert.equal(body.data.calculated, closingCents)
      assert.deepEqual(body.data.rows, rows)
      assert.match(body.data.preview, /^[a-f0-9]{64}$/)
      await waitImport('3 rows reconcile to $1,275.56. Nothing saved.')
      assert.deepEqual(await page.locator('#import-rows tbody tr').allTextContents(), [
        '2046-03-01Refund at Alder Market$98.45', '2046-03-02Transit ticket-$25.99', '2046-03-03Locker rental-$0.97',
      ])
      return body.data.preview
    }
    assert.equal(await confirmButton.isDisabled(), true)
    await preview()
    assert.equal(snapshot(), initial)
    assert.equal((await clickReceipt(confirmButton, confirmPath)).status(), 422)
    await waitImport('Statement was refused. Preview it again before confirming.')
    assert.equal(await confirmButton.isDisabled(), true)
    assert.equal(snapshot(), initial)
    pass('Signed Chromium shows the empty ledger, forecasts nothing, and receives 422 for confirmation before the opening. Preview and refusal leave the database unchanged.')

    // The existing SQL takes only cents. The DBA witness is checked separately
    // from the operator connection and is under exclusive fixture control.
    const witnessed = [account, 'USD', openingDay, openingDay, incarnation]
    async function recordOpening(target, amount) {
      const bound = readRows(`SELECT json_build_array(s.account,s.currency,s.first_day,s.last_day,b.incarnation)
        FROM easywind_scope.capability s JOIN easywind_scope.ledger_binding b USING (account,currency)
        JOIN pg_database d ON d.oid = b.database_oid AND d.datname = current_database()
        WHERE s.login_role = '${openingOperator}'::regrole AND s.capability = 'opening';`)
      if (JSON.stringify(bound) !== JSON.stringify(target)) throw new Error('Opening witness scope mismatch')
      const client = connect(openingOperator)
      await client.connect()
      try {
        const {rows: [preflight]} = await client.query(`SELECT session_user AS login, ssl,
          current_setting('transaction_isolation') = 'read committed' AS isolation,
          ${loginSettings.map(setting => {
            const [name, value] = setting.split(' = ')
            const predicate = /^-?\d+$/.test(value)
              ? `current_setting('${name}')::numeric = ${value}`
              : `current_setting('${name}') = '${value}'`
            return predicate
          }).join(' AND ')} AS logging
          FROM pg_stat_ssl WHERE pid = pg_backend_pid()`)
        assert.deepEqual(preflight, {login: openingOperator, ssl: true, isolation: true, logging: true})
        return (await client.query(openingCall, [amount])).rows[0].receipt
      } finally {
        await client.end()
      }
    }
    for (const invalid of [
      [otherAccount, ...witnessed.slice(1)],
      [account, 'USD', statement.start, statement.start, incarnation],
      [account, 'USD', openingDay, openingDay, randomUUID()],
    ]) {
      await assert.rejects(recordOpening(invalid, openingCents), /Opening witness scope mismatch/)
      assert.equal(snapshot(), initial)
    }
    await assert.rejects(recordOpening(witnessed, openingCents + '.1'), {code: '22023'})
    assert.equal(snapshot(), initial)
    assert.equal(await recordOpening(witnessed, openingCents), 'accepted')
    const opened = snapshot()
    assert.deepEqual(openingRows(), [[account, openingDay, openingCents, false]])
    assert.deepEqual(counts(), [0, 0, 0])
    assert.equal(await recordOpening(witnessed, openingCents), 'replayed')
    await assert.rejects(recordOpening(witnessed, '120408'), {code: '23505'})
    assert.equal(snapshot(), opened)
    expectData(await http(closesPath), [])
    expectData(await http('/register-state'), empty)
    assert.equal((await http('/register-state?statement=' + openingDay + '&end=' + forecastEnd)).status, 400)
    assert.equal(snapshot(), opened)
    pass('DBA witness rejects wrong account, day and ledger UUID. Dedicated operator binds ' + openingCents +
      ' cents for ' + openingDay + ' and receives accepted, then replayed. Fractional and conflicting openings leave the snapshot unchanged. No approved close, statement provenance or early forecast.')

    admin(`SELECT public.create_scheduled_entry('${account}', '${scheduled.id}', '${scheduled.date}',
      ${scheduled.position}, '${scheduled.description}', ${scheduled.delta});`)
    const beforeImport = snapshot()
    const reviewed = {...statement, preview: await preview()}
    assert.equal(snapshot(), beforeImport)
    const duplicateRow = statement.csv.trimEnd().split('\n').at(-1)
    for (const [data, status] of [
      [{...statement, opening: '1204.071'}, 400],
      [{...statement, csv: statement.csv.replace(csvLabel, 'Other Checking')}, 400],
      [{...statement, start: openingDay}, 400],
      [{...statement, csv: statement.csv + duplicateRow + '\n'}, 400],
      [{...statement, closing: '1275.57'}, 422],
    ]) {
      assert.equal((await http(previewPath, data)).status, status)
      assert.equal(snapshot(), beforeImport)
    }
    assert.equal((await http(confirmPath, reviewed,
      encodeURIComponent(JSON.stringify({...projection, ledgerIncarnation: randomUUID()})))).status, 409)
    assert.equal(snapshot(), beforeImport)
    const saved = await clickReceipt(confirmButton, confirmPath)
    expectData({status: saved.status(), body: await saved.json()}, {result: 'accepted', end: statement.end})
    await waitImport('Statement postings and close saved.')
    assert.deepEqual(saved.request().postDataJSON(), reviewed)
    const savedHref = await page.locator('#saved-forecast').getAttribute('href')
    assert.equal(savedHref, '/?statement=' + statement.end + '&end=' + forecastEnd)
    const approved = [{date: statement.end, balance: closingCents}]
    expectData(await http(closesPath), approved)
    assert.deepEqual(openingRows(), [[account, openingDay, openingCents, false], [account, statement.end, closingCents, false]])
    assert.deepEqual(counts(), [rows.length, 1, 1])
    assert.deepEqual(readRows(`SELECT json_agg(json_build_object('date',effective,'description',description,'delta',delta::text)
      ORDER BY source_row) FROM public.workbook_entries WHERE account = '${account}';`), rows)
    assert.deepEqual(readRows(`SELECT json_agg(json_build_array(account,period_start,period_end,approved_balance::text))
      FROM public.statement_close_provenance;`), [[account, statement.start, statement.end, closingCents]])
    assert.deepEqual(readRows(`SELECT json_agg(json_build_array(batch_key,opening::text,closing::text))
      FROM public.csv_period_batches WHERE account = '${account}';`), [[statement.batch, openingCents, closingCents]])
    const afterImport = snapshot()
    expectData(await http(confirmPath, reviewed), {result: 'replayed', end: statement.end})
    const overlap = {...statement, batch: 'alder-duplicate-period'}
    const change = {...statement, csv: statement.csv.replace('Transit ticket', 'Changed transit ticket')}
    for (const conflict of [overlap, change]) {
      const result = await http(previewPath, conflict)
      assert.equal(result.status, 200)
      assert.equal((await http(confirmPath, {...conflict, preview: result.body.data.preview})).status, 409)
      assert.equal(snapshot(), afterImport)
    }
    await assert.rejects(recordOpening(witnessed, openingCents), {code: '23505'})
    assert.equal(snapshot(), afterImport)
    pass('Preview leaves rows unchanged. First completed statement accepts signed cents ' +
      rows.map(row => row.delta).join(', ') + ' and close ' + closingCents +
      '. One provenance row and one receipt. Exact replay, invalid data, stale scope, overlap and changed batch contents leave rows unchanged.')

    await context.close()
    await stop()
    const wrongBinding = randomUUID()
    install({...config, hostedProfile: {...config.hostedProfile, ledgerIncarnation: wrongBinding}})
    await boot()
    const mismatched = await newContext()
    const mismatchedPage = await mismatched.newPage()
    assert.equal((await mismatchedPage.goto(origin + '/')).status(), 200)
    const mismatchedProjection = JSON.parse(await mismatchedPage.locator('html').getAttribute('data-public-scope'))
    assert.deepEqual(mismatchedProjection, {...projection, ledgerIncarnation: wrongBinding})
    const mismatchedScope = encodeURIComponent(JSON.stringify(mismatchedProjection))
    assert.equal((await http(confirmPath, reviewed, mismatchedScope, mismatchedPage)).status, 503)
    assert.equal((await http(closesPath, undefined, mismatchedScope, mismatchedPage)).status, 503)
    assert.equal(snapshot(), afterImport)
    await mismatched.close()
    await stop()
    pass('With a mismatched configured UUID even the freshly signed matching page precondition receives 503 for confirm and forecast reads. The DBA binding and ledger stay unchanged.')
    await restart()
    install(config)
    await boot()
    const fresh = await newContext()
    const forecastPage = await fresh.newPage()
    assert.equal((await forecastPage.goto(origin + savedHref)).status(), 200)
    const ending = '$' + expected.endingDollars
    await forecastPage.getByText('Ending ' + ending + ' · Low ' + ending + ' · On target', {exact: true}).waitFor()
    assert.match(await forecastPage.locator('#opening-status').textContent(), /Opening \$1,275\.56.*Forecast starts 2046-03-04/)
    await forecastPage.getByRole('row').filter({hasText: scheduled.description}).waitFor()
    assert.match(await forecastPage.locator('#entries').textContent(), /Future locker fee-\$0\.11/)
    const range = await forecastPage.evaluate(async ({statement, end}) =>
      (await fetch('/register-state?' + new URLSearchParams({statement, end}))).json(), {statement: statement.end, end: forecastEnd})
    assert.deepEqual(range, {scope: projection, data: {
      entries: [scheduled], closes: approved, checks: [], needsReview: false, range: {statement: statement.end, end: forecastEnd},
    }})
    assert.equal(snapshot(), afterImport)
    await fresh.close()
    pass('Restarted PostgreSQL and packaged Node with fresh Chromium recover close ' + closingCents + ', scheduled ' + scheduled.delta +
      ' and forecast ending/low ' + endingCents + ' cents without any database changes.')
    return [...passwords.values(), token, subject, account, otherAccount, incarnation, wrongBinding,
      statement.batch, ...rows.map(row => row.description), scheduled.description]
  } finally {
    await browser?.close()
    await stop()
    await new Promise(resolve => jwks.close(resolve))
  }
}
