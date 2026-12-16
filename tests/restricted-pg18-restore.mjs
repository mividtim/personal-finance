import assert from 'node:assert/strict';
import {spawn, spawnSync, execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {closeSync,mkdtempSync,openSync,readFileSync,rmSync,statSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {chromium} from 'playwright';

// PER-66 safe target checks, adapted for PostgreSQL 18 and the fixture app's database.
const source = process.env.REHEARSAL_SOURCE;
const target = process.env.REHEARSAL_TARGET;
const sourceDb = 'rehearsal_source';
const targetDb = 'easywind_synthetic';
let stage = 'GitHub-hosted fixtures only';
let temp;

function requireTrue(condition) {
  if (!condition) throw new Error('rehearsal assertion failed');
}

function invoke(program, args, input, stdout = 'pipe') {
  const result = spawnSync(program, args, { input, encoding: 'utf8',
    stdio: ['pipe', stdout, 'ignore'] });
  requireTrue(result.status === 0);
  return result.stdout?.trim();
}

function run(container, ...args) {
  return invoke('docker', ['exec', '-i', container, ...args]);
}

function sql(container, database, input) {
  return invoke('docker', ['exec', '-i', container, 'psql', '-XAtq',
    '-v', 'ON_ERROR_STOP=1', '-U', 'fixture_admin', '-d', database], input);
}

function identity(container, database, role) {
  requireTrue(run(container, 'printenv', 'REHEARSAL_ROLE') === role);
  requireTrue(run(container, 'printenv', 'POSTGRES_DB') === database);
  const [name, system, version] = sql(container, database, `
    SELECT current_database(), system_identifier::text, current_setting('server_version_num')
    FROM pg_control_system();`).split('|');
  requireTrue(name === database && /^\d+$/.test(system) && version === '180001');
  return system;
}

function schema(container, database) {
  // A fixed alphanumeric key makes schema-only output reproducible without
  // removing SQL lines, comments, ownership, ACLs, or any object definitions.
  return run(container, 'pg_dump', '-U', 'fixture_admin', '-d', database,
    '--schema-only', '--restrict-key=FictionalRehearsalSchema');
}

function eligibleTarget(container, database, sourceSystem, pristineSchema) {
  if (container !== target || container === source || database !== targetDb) return false;
  if (identity(container, database, 'target') === sourceSystem) return false;
  return sql(container, database, `
    SELECT NOT EXISTS (SELECT FROM pg_class WHERE relnamespace = 'public'::regnamespace)
      AND NOT EXISTS (SELECT FROM pg_namespace WHERE nspname NOT IN
        ('pg_catalog', 'information_schema', 'pg_toast', 'public'));`) === 't' &&
    schema(container, database) === pristineSchema;
}

function restoreArchive(container, database, sourceSystem, pristineSchema, archive) {
  if (!eligibleTarget(container, database, sourceSystem, pristineSchema)) return false;
  const input = openSync(archive, 'r');
  try {
    const restore = spawnSync('docker', ['exec', '-i', container, 'pg_restore', '-U', 'fixture_admin',
      '-d', database, '--no-owner', '--no-acl', '--single-transaction', '--exit-on-error'],
    { stdio: [input, 'ignore', 'ignore'] });
    requireTrue(restore.status === 0);
  } finally {
    closeSync(input);
  }
  return true;
}


let app, browser;
const roleSql = query => execFileSync('psql',['-XAtw','-v','ON_ERROR_STOP=1','-h','127.0.0.1',
  '-p','55468','-U','postgres','-d',targetDb,'-c',query], {
    encoding:'utf8', env:{PATH:process.env.PATH,PGPASSWORD:'disposable-ci-only'}
  }).trim();
try {
  requireTrue(process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_ENVIRONMENT === 'github-hosted' &&
    process.argv.length === 2 && /^[a-f0-9]{64}$/.test(source ?? '') &&
    /^[a-f0-9]{64}$/.test(target ?? '') && source !== target);
  stage = 'separate PostgreSQL 18.1 clusters and pristine schema';
  const system = identity(source,sourceDb,'source');
  const pristine = schema(source,'template1');
  requireTrue(pristine.length > 0 && schema(source,sourceDb) === pristine);
  requireTrue(!eligibleTarget(source,targetDb,system,pristine));
  requireTrue(!eligibleTarget(target,sourceDb,system,pristine));
  requireTrue(eligibleTarget(target,targetDb,system,pristine));
  stage = 'seed source and provision target login independently';
  for (const file of ['db/001.sql','db/002-scheduled-entries.sql','db/003-scheduled-create-receipts.sql',
    'db/004-statement-close.sql','db/005-check-cutoff.sql','db/006-csv-period.sql','local-register/fixtures.sql']) sql(source,sourceDb,readFileSync(file,'utf8'));
  sql(source,sourceDb,"SELECT create_scheduled_entry('fictional-checking','restored','2034-01-16',1,'Restored fixture',-100)");
  sql(source,sourceDb,`
    INSERT INTO checkpoints (account, through_day, balance)
      VALUES ('fictional-checking','2034-05-31',100000), ('fictional-other','2034-05-31',39000);
    SELECT approve_statement_close('fictional-checking','2034-06-01','2034-06-30','fixture','restricted-june',100000);
    SELECT approve_statement_close('fictional-other','2034-06-01','2034-06-30','fixture','restricted-other-june',39000);
    SELECT create_scheduled_entry('fictional-checking','restricted-mailed','2034-06-29',1,'Restricted fixture check',-12500);
    SELECT create_scheduled_entry('fictional-other','other-secret-check','2034-06-29',1,'Other account fixture check',-6000);
    SELECT record_check_intent('fictional-checking','restricted-mailed','2034-07-03');
    SELECT record_check_intent('fictional-other','other-secret-check','2034-07-04');
  `);
  sql(target,targetDb,"CREATE ROLE postgres LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT PASSWORD 'disposable-ci-only'");
  stage = 'private archive and guarded restore';
  process.umask(0o077);
  temp = mkdtempSync(join(tmpdir(),'restricted-pg18-'));
  requireTrue((statSync(temp).mode & 0o777) === 0o700);
  const archive = join(temp,'fixture.dump');
  const fd = openSync(archive,'wx',0o600);
  try {
    invoke('docker',['exec',source,'pg_dump','-U','fixture_admin','-d',sourceDb,'--format=custom','--no-owner','--no-acl'],undefined,fd);
  } finally { closeSync(fd); }
  requireTrue((statSync(archive).mode & 0o777) === 0o600 && statSync(archive).size > 0);
  sql(target,targetDb,"CREATE FUNCTION public.guard_probe() RETURNS integer LANGUAGE sql AS 'SELECT 17'");
  requireTrue(!restoreArchive(target,targetDb,system,pristine,archive));
  requireTrue(sql(target,targetDb,'SELECT public.guard_probe()') === '17');
  sql(target,targetDb,'DROP FUNCTION public.guard_probe()');
  requireTrue(restoreArchive(target,targetDb,system,pristine,archive));
  requireTrue(!restoreArchive(target,targetDb,system,pristine,archive));
  console.log('PASS: isolated PostgreSQL 18.1 restore; routine-only and nonempty targets rejected.');
  stage = 'resolve fixture permissions and test restricted TCP login';
  sql(target,targetDb,readFileSync('tests/restricted-pg18-role.sql','utf8'));
  assert.equal(roleSql(`
    SELECT current_user = 'postgres' AND session_user = current_user
      AND current_setting('server_version_num') = '180001'
      AND NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls OR rolinherit)
      AND NOT EXISTS (SELECT FROM pg_auth_members WHERE member = r.oid)
      AND NOT EXISTS (SELECT FROM pg_database WHERE datname=current_database() AND datdba=r.oid)
      AND NOT EXISTS (SELECT FROM pg_class WHERE relnamespace='public'::regnamespace AND relowner=r.oid)
    FROM pg_roles r WHERE rolname=current_user`),'t');
  for (const command of ['CREATE ROLE forbidden','CREATE SCHEMA forbidden','SET ROLE fixture_admin',
    'ALTER TABLE scheduled_entries ADD COLUMN forbidden int','SELECT * FROM workbook_entries',
    'SELECT * FROM check_intent','SELECT * FROM check_observation',
    "SELECT * FROM fixture_check_cutoff_impl('fictional-other','2034-06-30','2034-12-31')",
    "SELECT record_check_intent('fictional-checking','restricted-mailed','2034-07-03')",
    "SELECT record_check_observation('fictional-checking','fixture','checks',2)",
    "SELECT confirm_check_match('fictional-checking','fixture','checks',2,'restricted-mailed')",
    "UPDATE check_intent SET assumed_on='2034-07-07'",
    "DELETE FROM check_observation",
    'CREATE TEMP TABLE forbidden (id int)',
    "UPDATE scheduled_entries SET id='forbidden'","DELETE FROM scheduled_entries",
    "SELECT submit_scheduled_create('fictional-checking','new','2034-01-17',1,'Forbidden',1)"]) {
    roleSql('DO $$ BEGIN EXECUTE $probe$' + command +
      "$probe$; RAISE EXCEPTION 'Unexpected permission'; EXCEPTION WHEN insufficient_privilege THEN NULL; END $$");
  }
  assert.equal(roleSql("SELECT has_function_privilege('public.stage_csv_period(text,text,date,date,numeric,numeric,jsonb)','EXECUTE') OR has_table_privilege('public.csv_period_batches','INSERT')"),'f');
  assert.equal(roleSql("SELECT count(*) FROM read_scheduled_entries('fictional-other')"),'0');
  assert.equal(roleSql("SELECT count(*) FROM read_statement_closes('fictional-other')"),'0');
  assert.equal(roleSql("WITH writes AS (UPDATE scheduled_entries SET delta=1 WHERE account='fictional-other' RETURNING 1) SELECT count(*) FROM writes"),'0');
  assert.equal(sql(target,targetDb,"SELECT check_id FROM fixture_check_cutoff_impl('fictional-other','2034-06-30','2034-12-31')"),'other-secret-check');
  assert.equal(roleSql("SELECT count(*) FROM read_check_cutoff('fictional-other','2034-06-30','2034-12-31')"),'0');
  assert.equal(roleSql("SELECT count(*) FROM read_check_cutoff('fictional-checking','2034-06-29','2034-12-31')"),'0');
  assert.equal(roleSql("SELECT count(*) FROM read_check_cutoff('fictional-checking','2034-06-30','2035-12-31')"),'0');
  assert.equal(roleSql("SELECT check_id, check_state, forecast_delta FROM read_check_cutoff('fictional-checking','2034-06-30','2034-12-31')"),
    'restricted-mailed|outstanding|-12500');
  console.log('PASS: restricted non-owner role cannot change schema/roles, create/delete schedules or touch other-account rows.');
  stage = 'Chromium reads restored checkpoint and saves permitted edit';
  app = spawn(process.execPath,['local-register/server.mjs'],{
    env:{PATH:process.env.PATH,SCHEDULE_DB_PORT:'55468',SCHEDULE_APP_PORT:'0',SCHEDULE_STATEMENT_REHEARSAL:'1'},
    stdio:['ignore','pipe','inherit']});
  const [line] = await once(app.stdout,'data',{signal:AbortSignal.timeout(5000)});
  const url = String(line).trim();
  assert.match(url,/^http:\/\/127\.0\.0\.1:\d+$/);
  browser = await chromium.launch();
  const page = await browser.newPage();
  assert.equal((await page.goto(url)).status(),200);
  const importCounts = "(SELECT count(*) FROM csv_period_batches), (SELECT count(*) FROM workbook_entries), (SELECT count(*) FROM checkpoints)";
  const beforeDeniedImport = sql(target,targetDb,'SELECT ' + importCounts);
  assert.equal((await page.request.get(url + '/statement-rehearsal')).status(),404);
  assert.equal(await page.locator('#statement-rehearsal').isVisible(),false);
  for (const operation of ['preview','commit']) {
    assert.equal(await page.evaluate(async operation => (await fetch('/statement-rehearsal/' + operation,{
      method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({opening:'2375.00',closing:'2550.00'})
    })).status,operation),404);
  }
  assert.equal(sql(target,targetDb,'SELECT ' + importCounts),beforeDeniedImport);
  console.log('PASS: fixture flag explicitly on; restricted preview and commit denied without database changes.');
  const choice = page.getByLabel('Forecast opening');
  await choice.locator('option[value="2034-01-15"]').waitFor({state:'attached'});
  assert.equal(await choice.locator('option[value="2034-01-16"]').count(),0);
  await choice.selectOption('2034-01-15');
  await page.getByRole('button',{name:'Apply opening'}).click();
  await page.locator('#opening-status').filter({hasText:'Verified statement close 2034-01-15 · Opening -$90,071,992,547,410.01'}).waitFor();
  assert.equal(await page.locator('#forecast').textContent(),
    'Ending -$90,071,992,547,536.01 · Low -$90,071,992,547,536.01 · Overdraft');
  assert.equal(await page.getByText('Other account only').count(),0);
  assert.equal(await page.evaluate(async () => (await fetch('/scheduled',{
    method:'PUT',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({id:'other-only',date:'2034-01-16',delta:'1',description:'Wrong',position:'5'})
  })).status),503);
  await page.getByRole('button',{name:'Edit Restored fixture'}).click();
  await page.getByLabel('Signed amount ($)').fill('-2.01');
  await page.getByRole('button',{name:'Save changes'}).click();
  await page.getByRole('status').filter({hasText:'Saved to the database.'}).waitFor();
  const forecast = 'Ending -$90,071,992,547,537.02 · Low -$90,071,992,547,537.02 · Overdraft';
  await page.locator('#forecast').filter({hasText:forecast}).waitFor();
  await page.reload();
  await page.locator('#forecast').filter({hasText:forecast}).waitFor();
  assert.equal(roleSql("SELECT delta FROM read_scheduled_entries('fictional-checking') WHERE id='restored'"),'-201');
  assert.equal(sql(target,targetDb,"SELECT delta FROM read_scheduled_entries('fictional-other') WHERE id='other-only'"),'-999999');
  assert.equal(sql(source,sourceDb,"SELECT delta FROM read_scheduled_entries('fictional-checking') WHERE id='restored'"),'-100');
  stage = 'Chromium projects the restored outstanding check with restricted read only';
  await page.goto(url + '/?statement=2034-06-30');
  const cutoffForecast = 'Ending $875.00 · Low $875.00 · On target';
  await page.locator('#forecast').filter({hasText:cutoffForecast}).waitFor();
  assert.match(await page.locator('#opening-status').textContent(), /Opening \$1,000\.00/);
  assert.match(await page.locator('#check-list').textContent(), /Restricted fixture check · Outstanding · Estimated clearing 2034-07-03/);
  assert.doesNotMatch(await page.locator('#check-list').textContent(), /other-secret-check|Other account fixture check/);
  console.log('PASS: dedicated fixture cutoff read rejects wrong account, unapproved cutoff and wrong horizon; underlying reads and mutations remain denied.');
  console.log(JSON.stringify({revision:execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim(),
    node:process.version,chromium:browser.version(),forecast,cutoffForecast, wrongAccountCutoffRows:0}));
} catch (error) {
  console.error('Restricted PostgreSQL 18 rehearsal stopped at:',stage,error.message);
  process.exitCode = 1;
} finally {
  try { await browser?.close(); } finally {
    app?.kill();
    if (temp) rmSync(temp,{recursive:true,force:true});
  }
}
