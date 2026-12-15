import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { PGlite } from '@electric-sql/pglite'
import { normalizeWorksheet } from '../src/workbook-import.ts'
import { persistWorkbook, reconcileWorkbookYear } from '../src/workbook-ledger.ts'

test('persist a workbook, replay it twice and reconcile the annual ledger in exact cents', async t => {
  const db = new PGlite()
  t.after(() => db.close())
  const migration = await readFile(new URL('../db/001.sql', import.meta.url), 'utf8')
  await db.exec(migration)
  await db.exec(`
    INSERT INTO accounts VALUES ('Kite','USD'),('Spool','USD');
    INSERT INTO checkpoints(account,through_day,balance) VALUES
      ('Kite','2031-12-30',9007199254740990),('Kite','2032-12-31',0);
    INSERT INTO transfers(id,source_id,target_id,currency,amount,effective)
      VALUES ('Thread','Spool','Kite','USD',2,'2032-05-01');
    UPDATE checkpoints SET needs_review=false;
  `)
  function readWorkbook() {
    const winter = normalizeWorksheet('register', 'Winter', [
      ['2031-12-31','Kite','Ribbon','0.03'],
      ['2032-01-01','Kite','Toy sale','12.50'],
      ['2032-12-31','Kite','Paper','-2.51'],
      ['2032-12-31','Kite','Paper','-2.51']
    ])
    const spring = normalizeWorksheet('cashbook', 'Spring', [
      ['03/01/2032','Count','Kite','','0'],
      ['01/01/2033','Next sale','Kite','','10']
    ])
    assert.deepEqual([...winter.diagnostics, ...spring.diagnostics], [])
    return [...winter.entries, ...spring.entries]
  }
  const snapshot = async () => (await db.query(`
    SELECT id,account,effective::text,position::text,delta::text FROM postings
    ORDER BY account,effective,position,id
  `)).rows
  const workbook = 'Paper village'
  assert.deepEqual(await persistWorkbook(db, workbook, readWorkbook()), { inserted: 6, unchanged: 0 })
  const original = await snapshot()
  assert.equal(original.length, 8)
  assert.deepEqual((await db.query('SELECT through_day::text FROM checkpoints WHERE needs_review')).rows,
    [{ through_day: '2032-12-31' }])
  await db.exec(migration)
  await db.exec('UPDATE checkpoints SET needs_review=false')
  for (let attempt = 0; attempt < 2; attempt++) {
    const replay = await persistWorkbook(db, workbook, readWorkbook())
    assert.deepEqual(replay, { inserted: 0, unchanged: 6 })
    assert.deepEqual(await snapshot(), original)
    t.diagnostic(JSON.stringify({ attempt: attempt + 1, ...replay, postings: original.length }))
  }
  assert.deepEqual((await db.query('SELECT 1 FROM checkpoints WHERE needs_review')).rows, [])

  const entries = readWorkbook()
  const fresh = { ...entries[0], source: { sheet: 'Extra', row: 2 } }
  await assert.rejects(persistWorkbook(db, workbook, [fresh, { ...entries[0], description: 'Changed' }]),
    /conflicts with stored entry/)
  assert.deepEqual(await snapshot(), original)

  for (const [nextOpeningMinor, discrepancyMinor] of [
    ['9007199254741743', '0'], ['9007199254741748', '-5']
  ]) {
    const report = await reconcileWorkbookYear(db, 'Kite', 2032, BigInt(nextOpeningMinor))
    assert.deepEqual(report, {
      account: 'Kite', year: 2032, openingMinor: '9007199254740993',
      closingMinor: '9007199254741743', nextOpeningMinor, discrepancyMinor
    })
    t.diagnostic(JSON.stringify(report))
  }
  assert.deepEqual(await snapshot(), original)
})
