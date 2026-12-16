import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

const migration = 'db/009-monthly-occurrence-skip.sql'
const account = 'fictional-checking'
const other = 'fictional-other'
const fixture = 'monthly_skip_fixture'
const candidate = 'easywind_candidate_ci'
const stranger = 'monthly_skip_no_grants'
const port = process.env.MONTHLY_SKIP_PORT
const password = 'disposable-ci-only'
const series = 'monthly-bill'
const canary = 'monthly-skip-private-marker-5cac24'
const iso = ['2034-01-31','2034-02-28','2034-03-31']
const delta = '-9007199254740993'
const key = (day, a = account, id = series) => JSON.stringify(['monthly-checking', a, id, day])
const write = (k, desired, a = account) =>
  "SELECT public.set_monthly_checking_occurrence_skip('" + a + "', '" + k + "', " + desired + ");"
const read = (fn, a = account, start = iso[0], end = iso[2]) =>
  "SELECT " + fn + "('" + a + "','" + start + "','" + end + "');"
const range = (role, a = account, start = iso[0], end = iso[2], active = true) =>
  sql("SELECT occurrence_id::text || '|' || effective::text || '|' || delta::text FROM public." +
    (active ? 'read_active_monthly_checking_debits' : 'read_monthly_checking_debits') +
    "('" + a + "','" + start + "','" + end + "');", role).split('\n').filter(Boolean)
const row = (day, a = account, id = series, amount = delta) =>
  JSON.stringify(['monthly-checking',a,id,day]).replace(/","/g,'", "')+'|'+day+'|'+amount
const run = (input, role = 'postgres') => spawnSync('psql', [
  '-XAtw','-v','ON_ERROR_STOP=1','-v','VERBOSITY=sqlstate',
  '-h','127.0.0.1','-p',port,'-U',role,'-d','easywind_synthetic'
], {input,encoding:'utf8',env:{PATH:process.env.PATH,PGPASSWORD:password}})
function sql(input, role) {
  const result = run(input, role)
  assert.equal(result.status, 0)
  return result.stdout.trim()
}
function denied(query, role, state) {
  const result = run(query, role)
  assert.ok(result.status === 3 && result.stderr.includes('ERROR:  '+state))
}
const stable = () => sql("SELECT md5(jsonb_build_array(" +
  ['monthly_checking_debits','scheduled_entries','postings','checkpoints',
   'statement_close_provenance','scheduled_create_receipts','check_intent']
    .map(table => '(SELECT jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text) FROM public.'+table+' t)')
    .join(',')+")::text);")
const statuses = () => sql("SELECT count(*) || ':' || count(*) FILTER (WHERE skipped) FROM public.monthly_checking_occurrence_skips;")
let stage = 'setup'
try {
  assert.ok(port && process.env.MONTHLY_SKIP_CONTAINER)
  console.log('Revision '+execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim()+
    '; '+process.platform+' '+process.version+'; PostgreSQL '+sql('SHOW server_version;'))
  sql(readFileSync(migration, 'utf8'))
  sql("INSERT INTO public.monthly_checking_debits VALUES "+
    "('fictional-checking','aaa-tie','2034-02-28','2034-02-28',-11),"+
    "('fictional-checking','leap','2036-01-31','2036-03-31',-13);"+
    "SELECT public.submit_scheduled_create('fictional-checking','manual-same','2034-02-28',1,'Manual debit',-9007199254740993);"+
    "SELECT public.submit_scheduled_create('fictional-checking','manual-canceled','2034-02-28',2,'Canceled debit',-55);"+
    "SELECT public.set_scheduled_cancellation('fictional-checking','manual-canceled',true);"+
    "CREATE ROLE "+fixture+" LOGIN PASSWORD '"+password+"';"+
    "CREATE ROLE "+candidate+" LOGIN PASSWORD '"+password+"';"+
    "CREATE ROLE "+stranger+" LOGIN PASSWORD '"+password+"';"+
    "GRANT SELECT ON public.monthly_checking_debits TO "+fixture+";"+
    "GRANT SELECT, INSERT, UPDATE ON public.monthly_checking_occurrence_skips TO "+fixture+";"+
    "GRANT EXECUTE ON FUNCTION public.read_monthly_checking_debits(text,date,date), "+
    "public.read_active_monthly_checking_debits(text,date,date),"+
    "public.set_monthly_checking_occurrence_skip(text,jsonb,boolean) TO "+fixture+";")
  assert.equal(sql("SELECT has_function_privilege('"+stranger+"','public.set_monthly_checking_occurrence_skip(text,jsonb,boolean)','EXECUTE'),"+
    "has_function_privilege('"+stranger+"','public.read_active_monthly_checking_debits(text,date,date)','EXECUTE'),"+
    "has_table_privilege('"+stranger+"','public.monthly_checking_occurrence_skips','SELECT');"),'f|f|f')
  sql(readFileSync('tests/restricted-pg18-role.sql','utf8').replace(/\bpostgres\b/g,candidate)+
    "GRANT CONNECT ON DATABASE easywind_synthetic TO "+fixture+", "+stranger+";"+
    "GRANT USAGE ON SCHEMA public TO "+fixture+", "+stranger+";")
  const snapshot = stable()
  const expected = [row(iso[0]), row(iso[1],account,'aaa-tie','-11'), row(iso[1]), row(iso[2])]
  const without = [expected[0], expected[1], expected[3]]
  const otherRows = iso.map(day => row(day,other,series,'-7'))
  const balances = () => {
    const manual = sql("SELECT delta FROM public.read_active_scheduled_entries('fictional-checking') WHERE id='manual-same';")
    const only = range(fixture).reduce((sum,r)=>sum+BigInt(r.split('|').at(-1)),100000n)
    return (only+BigInt(manual)).toString()
  }
  stage = 'canonical baseline and filtered skip'
  assert.deepEqual(range(fixture),expected)
  assert.equal(balances(),'-36028797018863983')
  const feb = key(iso[1])
  assert.equal(sql(write(feb,true),fixture),'accepted')
  assert.equal(sql(write(feb,true),fixture),'replayed')
  assert.equal(statuses(),'1:1')
  assert.deepEqual(range(fixture),without)
  assert.deepEqual(range(fixture,other),otherRows)
  assert.deepEqual(range(fixture,account,iso[0],iso[2],false),expected)
  assert.equal(balances(),'-27021597764122990')
  assert.equal(stable(),snapshot)
  console.log('Non-owner fixture login verified Jan 31 / Feb 28 / Mar 31, same-day series order, and exactly one Feb 28 debit omitted. Identical manual debit, canceled debit, other account, original series and ledger/receipt snapshot unchanged. Independent ending cents: -36028797018863983 -> -27021597764122990.')
  stage = 'refusals, privilege boundaries and log privacy'
  for (const bad of ['{}','[]',key('2034-02-27'),key('2034-02-30'),key('2034-04-30'),
    key(iso[1],other),key(iso[1],account,canary),key(iso[1]).replace(']',',1]'),
    key(iso[1]).replace('monthly-checking','manual-scheduled')]) {
    denied(write(bad,true),fixture,'22023')
  }
  denied(write(feb,true,other),fixture,'22023')
  denied(write(feb,'NULL'),fixture,'22023')
  for (const role of [stranger,candidate]) {
    assert.equal(sql("SELECT current_user;",role),role)
    denied(write(feb,true),role,'42501')
    denied(read('public.read_active_monthly_checking_debits'),role,'42501')
    denied('SELECT * FROM public.monthly_checking_occurrence_skips;',role,'42501')
  }
  assert.equal(statuses(),'1:1')
  assert.equal(stable(),snapshot)
  console.log('Malformed, nonexistent, out-of-range, noncanonical, wrong-source and cross-account occurrence keys were refused. No-grants and restricted candidate fixture logins denied both functions and table read.')
  stage = 'migration reapplication, restore replay and leap year'
  sql(readFileSync(migration,'utf8'))
  assert.deepEqual(range(fixture),without)
  assert.equal(statuses(),'1:1')
  assert.equal(sql(write(feb,false),fixture),'accepted')
  assert.equal(sql(write(feb,false),fixture),'replayed')
  assert.equal(statuses(),'1:0')
  assert.deepEqual(range(fixture),expected)
  assert.equal(balances(),'-36028797018863983')
  const leapDays = ['2036-01-31','2036-02-29','2036-03-31']
  const leap = () => range(fixture,account,leapDays[0],leapDays[2])
  const leapRows = leapDays.map(day=>row(day,account,'leap','-13'))
  assert.deepEqual(leap(),leapRows)
  assert.equal(sql(write(key(leapDays[1],account,'leap'),true),fixture),'accepted')
  assert.deepEqual(leap(),[leapRows[0],leapRows[2]])
  assert.deepEqual(range(fixture),expected)
  assert.equal(statuses(),'2:1')
  assert.equal(stable(),snapshot)
  sql(readFileSync(migration,'utf8'))
  assert.deepEqual(leap(),[leapRows[0],leapRows[2]])
  assert.deepEqual(range(fixture),expected)
  assert.equal(statuses(),'2:1')
  const logs = execFileSync('sh',['-c','docker logs "$1" 2>&1','sh',process.env.MONTHLY_SKIP_CONTAINER],
    {encoding:'utf8',stdio:['ignore','pipe','ignore']})
  for (const privateValue of [canary, account, series, delta, 'Manual debit', 'Canceled debit'])
    assert.ok(!logs.includes(privateValue))
  console.log('Fresh connections and repeated migration retained independent skipped/restored states. Restore reproduced original date, identity, cents, order and ending. Leap Feb 29 omitted independently with Jan/Mar intact. Private PostgreSQL logs passed canary checks.')
} catch {
  console.error('Monthly skip PostgreSQL verification failed: '+stage)
  process.exitCode = 1
}
