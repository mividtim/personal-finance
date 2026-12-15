const registerHeader = 'date,account,description,amount'
const cashbookHeader = 'date,description,account,money out,money in'

const previewCsv = (() => {
  const maxRows = 400
  const maxCell = 512
  const maxCents = BigInt(Number.MAX_SAFE_INTEGER)

  function readRecords(text) {
    const records = []
    let cells = []
    let value = ''
    let state = 'start'
    let error = ''

    function append(character) {
      if (value.length < maxCell) value += character
      else error ||= 'A cell exceeds 512 UTF-16 code units.'
    }

    function endCell() {
      if (cells.length < 5) cells.push(value)
      else error ||= 'Too many cells.'
      value = ''
      state = 'start'
    }

    function endRecord() {
      endCell()
      records.push({ cells, error })
      cells = []
      error = ''
    }

    for (let index = 0; index < text.length; index += 1) {
      const character = text[index]
      if (state === 'quoted') {
        if (character === '"') {
          if (text[index + 1] === '"') {
            append('"')
            index += 1
          } else state = 'closed'
        } else append(character)
      } else if (character === '\r' || character === '\n') {
        if (character === '\r' && text[index + 1] === '\n') index += 1
        endRecord()
        if (records.length > maxRows + 1) break
      } else if (state !== 'invalid') {
        if (character === ',') endCell()
        else if (state === 'start' && character === '"') state = 'quoted'
        else if (state === 'closed' || character === '"') {
          error ||= 'Invalid CSV quoting.'
          state = 'invalid'
        } else {
          state = 'plain'
          append(character)
        }
      }
    }

    if (state === 'quoted') error ||= 'Unclosed quoted cell.'
    if (state !== 'start' || cells.length) endRecord()
    return records
  }

  return function preview(text) {
    const [first, ...records] = readRecords(text)
    const heading = first && !first.error && first.cells
    const register = heading && heading.length === 4 &&
      registerHeader.split(',').every((name, index) => heading[index] === name)
    const cashbook = heading && heading.length === 5 &&
      cashbookHeader.split(',').every((name, index) => heading[index] === name)
    if (!register && !cashbook) {
      return { message: 'Record 1: expected the exact register or cashbook header.' }
    }

    const layout = register ? 'Register' : 'Cashbook'
    if (records.length > maxRows) return { layout, message: 'File exceeds the 400-data-record limit.' }
    const rows = []
    const errors = []
    records.forEach(({ cells, error }, index) => {
      const record = index + 2
      let [date, account, description, amount, moneyIn] = cells
      if (!error && cells.length !== heading.length) {
        error = register ? 'Expected exactly four cells.' : 'Expected exactly five cells.'
      }
      if (!error && cashbook) {
        [description, account] = [account.trim(), description.trim()]
        const parts = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(date.trim())
        date = parts ? parts[3] + '-' + parts[1] + '-' + parts[2] : ''
      }
      if (!error && (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date.startsWith('0000') ||
          !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date)) {
        error = cashbook ? 'Use a valid calendar date in MM/DD/YYYY format.' :
          'Use a valid calendar date in YYYY-MM-DD format.'
      }
      if (!error && (!account.trim() || !description.trim())) error = 'Account and description are required.'
      let cents
      if (!error && register) {
        if (!/^[+-]?\d+\.\d{2}$/.test(amount) || amount.trim() !== amount) {
          error = 'Use a signed or unsigned amount with exactly two decimal places.'
        } else cents = BigInt(amount.replace('.', ''))
      }
      if (!error && cashbook) {
        const moneyOut = amount.trim()
        moneyIn = moneyIn.trim()
        const parts = /^(\d+)(?:\.(\d{1,2}))?$/.exec(moneyOut || moneyIn)
        if (Boolean(moneyOut) === Boolean(moneyIn)) error = 'Fill exactly one of money out or money in.'
        else if (!parts) error = 'Use an unsigned amount with up to two decimal places.'
        else {
          const magnitude = BigInt(parts[1]) * 100n + BigInt((parts[2] ?? '').padEnd(2, '0'))
          cents = moneyOut ? -magnitude : magnitude
        }
      }
      if (!error && (cents < -maxCents || cents > maxCents)) {
        error = 'Amount is outside the supported cents range.'
      }
      if (error) errors.push('Record ' + record + ': ' + error)
      else rows.push([record, date, account, description, cents.toString()])
    })
    return { layout, message: rows.length + ' valid, ' + errors.length + ' invalid.', rows, errors }
  }
})()
