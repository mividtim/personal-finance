import assert from "node:assert/strict";
import test from "node:test";
import { applyFictionalReturnToCopy, fictionalReturnDelta } from "../src/fictional-workbook-return.mjs";

const close = Object.freeze({ id: "close-1", account: "fictional-checking", approved: true,
  day: "2040-06-30", cents: 9007199254740993n });
const literal = '=FORMULA("<not markup>")\nnot a new report row';
function row(id, day, cents, options = {}) {
  return { id, account: close.account, day, cents, label: literal, check: false,
    status: "scheduled", posting: null, ...options };
}

const base = Object.freeze({ close, rows: Object.freeze([
  row("row-z", "2040-07-05", -500n),
  row("row-b", "2040-07-02", -1250n),
  row("row-c", "2040-07-08", -2375n, { check: true }),
  row("row-a", "2040-07-02", -1500n),
].map(Object.freeze)) });
const later = { close, confirmed: true, rows: [
  row("row-c", "2040-07-02", -2375n, { check: true, status: "posted", posting: "posting-1" }),
  row("row-a", "2040-07-02", -1601n),
  row("row-b", "2040-07-02", -1250n, { status: "cancelled" }),
  row("row-z", "2040-07-05", -500n),
] };
const copyFromBase = () => ({ kind: "fictional-workbook-copy", ...structuredClone(base) });

test("PER-92 preserves close; corrected debit, cancel and matched check reproduce exact dated workbook balances", () => {
  const original = structuredClone(base);
  const delta = fictionalReturnDelta(base, later);
  assert.deepEqual(delta, fictionalReturnDelta({ close, rows: [...base.rows].reverse() },
    { ...later, rows: [...later.rows].reverse() }));
  assert.equal(delta.report, [
    "Approved close close-1 / fictional-checking: 2040-06-30, 9007199254740993 cents",
    "Correct scheduled debit (row-a): 2040-07-02 -1500 cents → 2040-07-02 -1601 cents",
    "Cancel scheduled debit (row-b): 2040-07-02 -1250 cents → 2040-07-02 0 (cancelled) cents",
    "Replace scheduled check with matched posting (row-c): 2040-07-08 -2375 cents → 2040-07-02 -2375 cents; posting posting-1",
  ].join("\n"));
  const copy = copyFromBase(), output = applyFictionalReturnToCopy(copy, delta);
  // Independent oracle: manually entered dated workbook amounts and running balances.
  assert.deepEqual(output.rows.map(r => [r.id, r.day, r.status, r.cents, r.posting]), [
    ["row-a", "2040-07-02", "scheduled", -1601n, null],
    ["row-b", "2040-07-02", "cancelled", -1250n, null],
    ["row-c", "2040-07-02", "posted", -2375n, "posting-1"],
    ["row-z", "2040-07-05", "scheduled", -500n, null],
  ]);
  let running = output.close.cents;
  const balances = output.rows.map(r => {
    if (r.status !== "cancelled") running += r.cents;
    return running;
  });
  assert.deepEqual(balances, [9007199254739392n, 9007199254739392n,
    9007199254737017n, 9007199254736517n]);
  const appClosing = later.rows.reduce((cents, r) => cents +
    (r.status === "cancelled" ? 0n : r.cents), later.close.cents);
  assert.equal(running, appClosing);
  assert.deepEqual(output.close, close);
  assert.ok(output.rows.every(r => r.label === literal));
  assert.deepEqual(copy.rows, original.rows);
  assert.deepEqual(base, original);
  assert.throws(() => applyFictionalReturnToCopy(output, delta), /^Error: Fictional workbook delta refused$/);
});

test("PER-92 refuses conflicts, wrong account/base, and ambiguous posted identity without changing either copy or source", () => {
  const delta = fictionalReturnDelta(base, later);
  const other = structuredClone(later);
  other.rows[3] = { ...other.rows[0], id: "row-z" };
  const malformed = [
    other,
    { ...later, close: { ...close, id: "close-2" } },
    { ...later, close: { ...close, account: "other-account" } },
    { ...later, confirmed: false },
    { ...later, rows: [row("row-c", "2040-07-02", -2375n, { check: true, status: "posted" }),
      ...later.rows.slice(1)] },
  ];
  for (const value of malformed) {
    const prior = structuredClone(value);
    assert.throws(() => fictionalReturnDelta(base, value), /^Error: Fictional workbook delta refused$/);
    assert.deepEqual(value, prior);
  }
  const copy = copyFromBase();
  copy.rows[0].cents = -499n;
  const prior = structuredClone(copy);
  for (const target of [copy, base, { ...copy, close: { ...close, cents: 1n } }]) {
    assert.throws(() => applyFictionalReturnToCopy(target, delta), /^Error: Fictional workbook delta refused$/);
  }
  assert.deepEqual(copy, prior);
  assert.deepEqual(base.rows, copyFromBase().rows);
});

test("PER-92 rejects contradictory handoff actions and report without leaking input or editing the copy", () => {
  const delta = fictionalReturnDelta(base, later);
  const copy = copyFromBase();
  const original = structuredClone(base), originalCopy = structuredClone(copy);
  const withWrongAction = structuredClone(delta);
  withWrongAction.changes[1].action = "Correct scheduled debit";
  const withWrongReport = { ...delta, report: delta.report.replace("Cancel scheduled debit",
    "Correct scheduled debit") + "\n" + literal };
  for (const handoff of [withWrongAction, withWrongReport]) {
    assert.throws(() => applyFictionalReturnToCopy(copy, handoff),
      /^Error: Fictional workbook delta refused$/);
    assert.deepEqual(copy, originalCopy);
    assert.deepEqual(base, original);
  }
  assert.equal(applyFictionalReturnToCopy(copy, delta).rows[1].status, "cancelled");
});
