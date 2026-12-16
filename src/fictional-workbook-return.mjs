// PER-92: deliberately bounded fictional value model, not a workbook adapter.
const refuse = () => { throw new Error("Fictional workbook delta refused"); };
const token = value => typeof value === "string" && /^[a-z0-9-]{1,48}$/.test(value);
const date = value => {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const day = new Date(value + "T00:00:00Z");
  return !Number.isNaN(+day) && day.toISOString().slice(0, 10) === value;
};
const approved = c => {
  if (!c || !token(c.account) || !token(c.id) || !date(c.day) ||
      typeof c.cents !== "bigint" || c.approved !== true) refuse();
  return { account: c.account, id: c.id, day: c.day, cents: c.cents, approved: true };
};
const same = (a, b) => a && b && Object.keys(a).every(k => a[k] === b[k]);
function rowsOf(rows, close) {
  if (!Array.isArray(rows) || rows.length > 32) refuse();
  const ids = new Map(), postings = new Set();
  for (const r of rows) {
    if (!r || !token(r.id) || ids.has(r.id) || r.account !== close.account ||
        !date(r.day) || r.day <= close.day || typeof r.cents !== "bigint" ||
        r.cents >= 0n || typeof r.check !== "boolean" || typeof r.label !== "string" || r.label.length > 128 ||
        !["scheduled", "cancelled", "posted"].includes(r.status)) refuse();
    if (r.status === "posted") {
      if (!r.check || !token(r.posting) || postings.has(r.posting)) refuse();
      postings.add(r.posting);
    } else if (r.posting !== null) refuse();
    ids.set(r.id, { id: r.id, account: r.account, day: r.day, cents: r.cents,
      label: r.label, check: r.check, status: r.status, posting: r.posting });
  }
  return ids;
}
const byDate = (a, b) => a.day < b.day ? -1 : a.day > b.day ? 1 :
  a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

export function fictionalReturnDelta(base, later) {
  const close = approved(base?.close);
  if (!same(close, approved(later?.close)) || later.confirmed !== true) refuse();
  const before = rowsOf(base.rows, close), after = rowsOf(later.rows, close);
  if (before.size !== after.size) refuse();
  const changes = [];
  for (const old of [...before.values()].sort(byDate)) {
    const next = after.get(old.id);
    if (!next) refuse();
    if (same(old, next)) continue;
    if (old.status !== "scheduled" || old.label !== next.label || old.check !== next.check) refuse();
    let action;
    if (next.status === "scheduled" && old.cents !== next.cents) action = "Correct scheduled debit";
    if (next.status === "cancelled" && same(old, { ...next, status: "scheduled" })) action = "Cancel scheduled debit";
    if (next.status === "posted" && old.cents === next.cents) action = "Replace scheduled check with matched posting";
    if (!action) refuse();
    changes.push({ action, before: old, after: next });
  }
  if (changes.length !== 3 || new Set(changes.map(c => c.action)).size !== 3) refuse();
  // No input labels are rendered. The report is plain text, not spreadsheet cells.
  const report = [
    "Approved close " + close.id + " / " + close.account + ": " + close.day + ", " + close.cents + " cents",
    ...changes.map(({ action, before: a, after: b }) =>
      action + " (" + a.id + "): " + a.day + " " + a.cents + " cents → " +
      b.day + " " + (b.status === "cancelled" ? "0 (cancelled)" : b.cents) +
      " cents" + (b.posting ? "; posting " + b.posting : "")),
  ].join("\n");
  return { close, baseRows: [...before.values()].sort(byDate), changes, report };
}

// Validate the complete copy before constructing any output. A second apply
// fails the base precondition; no partial mutation can leak to the caller.
export function applyFictionalReturnToCopy(copy, delta) {
  const close = approved(copy?.close);
  if (copy?.kind !== "fictional-workbook-copy" || !same(close, approved(delta?.close))) refuse();
  const input = rowsOf(copy.rows, close);
  const base = rowsOf(delta.baseRows, close);
  if (input.size !== base.size || [...base].some(([id, row]) => !same(row, input.get(id)))) refuse();
  // Accept only a complete, internally consistent delta for this base.
  if (!Array.isArray(delta.changes) || delta.changes.length !== 3) refuse();
  const next = new Map(input);
  for (const step of delta.changes) {
    if (!same(input.get(step?.before?.id), step?.before) ||
        step.before.id !== step.after?.id) refuse();
    next.set(step.before.id, step.after);
  }
  const result = [...rowsOf([...next.values()], close).values()].sort(byDate);
  const canonical = fictionalReturnDelta({ close, rows: [...input.values()] },
    { close, rows: result, confirmed: true });
  if (delta.report !== canonical.report || canonical.changes.some((expected, i) => {
    const supplied = delta.changes[i];
    return expected.action !== supplied.action || !same(expected.before, supplied.before) ||
      !same(expected.after, supplied.after);
  })) refuse();
  return { kind: copy.kind, close, rows: result };
}
