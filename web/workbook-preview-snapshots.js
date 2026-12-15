// Snapshot parity is checked by tests/workbook-preview.test.mjs.
const workbookPreviewSnapshots = {
  "balanced": {
    "account": "Kite",
    "year": 2032,
    "openingMinor": "9007199254740993",
    "closingMinor": "9007199254741743",
    "nextOpeningMinor": "9007199254741743",
    "discrepancyMinor": "0"
  },
  "discrepant": {
    "account": "Kite",
    "year": 2032,
    "openingMinor": "9007199254740993",
    "closingMinor": "9007199254741743",
    "nextOpeningMinor": "9007199254741748",
    "discrepancyMinor": "-5"
  },
  "forecast": {
    "account": "Lantern",
    "year": 2032,
    "openingMinor": "310000",
    "closingMinor": "325007",
    "nextOpeningMinor": "325007",
    "discrepancyMinor": "0"
  },
  "full-year": {
    "account": "Maple",
    "year": 2032,
    "openingMinor": "389500",
    "closingMinor": "415000",
    "nextOpeningMinor": "415000",
    "discrepancyMinor": "0"
  }
}

if (typeof module !== 'undefined') module.exports = workbookPreviewSnapshots
