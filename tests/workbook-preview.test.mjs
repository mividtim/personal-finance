import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { PGlite } from '@electric-sql/pglite'
import { normalizeWorksheet } from '../src/workbook-import.ts'
import { persistWorkbook, reconcileWorkbookYear } from '../src/workbook-ledger.ts'

test('bundled workbook previews match the normalized and reconciled synthetic fixture', async t => {
  const db = new PGlite()
  t.after(() => db.close())
  const migration = await readFile(new URL('../db/001.sql', import.meta.url), 'utf8')
  await db.exec(migration)

  // Replay the Paper village inputs from workbook-ledger.test.mjs.
  await db.exec(`
    INSERT INTO accounts VALUES ('Kite','USD'),('Spool','USD');
    INSERT INTO checkpoints(account,through_day,balance) VALUES
      ('Kite','2031-12-30',9007199254740990),('Kite','2032-12-31',0);
    INSERT INTO transfers(id,source_id,target_id,currency,amount,effective)
      VALUES ('Thread','Spool','Kite','USD',2,'2032-05-01');
    UPDATE checkpoints SET needs_review=false;
  `)
  const winter = normalizeWorksheet('register', 'Winter', [
    ['2031-12-31', 'Kite', 'Ribbon', '0.03'],
    ['2032-01-01', 'Kite', 'Toy sale', '12.50'],
    ['2032-12-31', 'Kite', 'Paper', '-2.51'],
    ['2032-12-31', 'Kite', 'Paper', '-2.51']
  ])
  const spring = normalizeWorksheet('cashbook', 'Spring', [
    ['03/01/2032', 'Count', 'Kite', '', '0'],
    ['01/01/2033', 'Next sale', 'Kite', '', '10']
  ])
  assert.deepEqual([...winter.diagnostics, ...spring.diagnostics], [])
  assert.deepEqual(await persistWorkbook(db, 'Paper village', [...winter.entries, ...spring.entries]),
    { inserted: 6, unchanged: 0 })

  await db.exec(`
    INSERT INTO accounts VALUES ('Lantern','USD');
    INSERT INTO checkpoints(account,through_day,balance) VALUES ('Lantern','2031-12-31',310000);
  `)
  const lantern = normalizeWorksheet('register', 'Lantern sales', [
    ['2032-04-09', 'Lantern', 'Lantern sale', '284.19'],
    ['2032-12-31', 'Lantern', 'Supplies', '-134.12']
  ])
  assert.deepEqual(lantern.diagnostics, [])
  assert.deepEqual(await persistWorkbook(db, 'Lantern stall', lantern.entries),
    { inserted: 2, unchanged: 0 })

  await db.exec(`
    INSERT INTO accounts VALUES ('Maple','USD');
    INSERT INTO checkpoints(account,through_day,balance) VALUES ('Maple','2031-12-31',389500);
  `)
  const maple = normalizeWorksheet('register', 'Maple year-end', [
    ['2032-12-20', 'Maple', 'Paycheck', '2350.00'],
    ['2032-12-28', 'Maple', 'Year-end bills', '-2095.00']
  ])
  assert.deepEqual(maple.diagnostics, [])
  assert.deepEqual(await persistWorkbook(db, 'Maple checking', maple.entries),
    { inserted: 2, unchanged: 0 })

  const snapshots = {
    balanced: await reconcileWorkbookYear(db, 'Kite', 2032, 9007199254741743n),
    discrepant: await reconcileWorkbookYear(db, 'Kite', 2032, 9007199254741748n),
    forecast: await reconcileWorkbookYear(db, 'Lantern', 2032, 325007n),
    // The fictional January statement independently records $4,150.00.
    'full-year': await reconcileWorkbookYear(db, 'Maple', 2032, 415000n)
  }
  const actual = await readFile(new URL('../web/workbook-preview-snapshots.js', import.meta.url), 'utf8')
  const generated = '// Snapshot parity is checked by tests/workbook-preview.test.mjs.\n' +
    `const workbookPreviewSnapshots = ${JSON.stringify(snapshots, null, 2)}\n\n` +
    "if (typeof module !== 'undefined') module.exports = workbookPreviewSnapshots\n"
  assert.equal(actual, generated)
  t.diagnostic(JSON.stringify(snapshots))
})
