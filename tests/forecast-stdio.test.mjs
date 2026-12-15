import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {createInterface} from 'node:readline'
import {fileURLToPath} from 'node:url'
import test from 'node:test'
import contract from '../web/forecast-read.js'

function startServer(t, nodeArgs = []) {
  const server = fileURLToPath(new URL('../mcp/forecast-stdio.mjs', import.meta.url))
  const child = spawn(process.execPath, [...nodeArgs, server], {stdio: ['pipe', 'pipe', 'pipe']})
  t.after(() => child.kill())
  const closed = once(child, 'close')
  const lines = createInterface({input: child.stdout})[Symbol.asyncIterator]()
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
  let id = 0
  function send(message) {
    child.stdin.write(JSON.stringify({jsonrpc: '2.0', ...message}) + '\n')
  }
  async function request(method, params) {
    send({id: ++id, method, params})
    const {value, done} = await lines.next()
    assert.equal(done, false, stderr)
    const response = JSON.parse(value)
    assert.equal(response.jsonrpc, '2.0')
    assert.equal(response.id, id)
    return response
  }

  async function close() {
    child.stdin.end()
    assert.deepEqual(await closed, [0, null], stderr)
    assert.equal((await lines.next()).done, true)
  }
  return {request, send, close}
}

test('invented forecast over MCP stdio matches PER-25 and offers no mutation', {timeout: 10000}, async t => {
  // Advance the child's monotonic clock only when the adapter checks an invocation.
  const clock = `
    const times = [100, 200, 300, 1099, 1100]
    Object.defineProperty(performance, 'now', {value() {
      if (!times.length) throw Error('Unexpected clock read')
      return times.shift()
    }})
  `
  const {request, send, close} = startServer(t, ['--import', 'data:text/javascript,' + encodeURIComponent(clock)])
  const protocolVersion = '2025-06-18'
  const handshake = await request('initialize', {
    protocolVersion, capabilities: {}, clientInfo: {name: 'invented-register-test', version: '1'}
  })
  assert.equal(handshake.result.protocolVersion, protocolVersion)
  assert.deepEqual(handshake.result.capabilities, {tools: {}})
  assert.ok(handshake.result.serverInfo.name)
  assert.ok(handshake.result.serverInfo.version)
  assert.equal((await request('tools/list')).error.code, -32002)
  send({method: 'notifications/initialized'})
  const {result: {tools}} = await request('tools/list')
  assert.deepEqual(tools.map(tool => tool.name), ['read_forecast', 'read_sample_scenario'])
  assert.equal(tools[0].annotations.readOnlyHint, true)
  assert.deepEqual(tools[0].inputSchema.required.toSorted(), ['entries', 'opening', 'reserve', 'through'])

  const through = '2036-02-29'
  const fixture = {opening: 12500, reserve: 8000, through, entries: [
    {date: '2036-03-01', amount: -99999}, {date: through, amount: -4501}, {date: through, amount: 725}
  ]}
  const expected = {through, opening: 12500, reserve: 8000, rows: [
    {date: through, amount: -4501, balance: 7999}, {date: through, amount: 725, balance: 8724}
  ], minimum: 7999, margin: -1, status: 'Below reserve'}
  const call = (name, args) => request('tools/call', {name, arguments: args})
  const first = (await call('read_forecast', fixture)).result
  assert.deepEqual(first.content, [{type: 'text', text: JSON.stringify(contract.readForecast(fixture))}])
  const observed = JSON.parse(first.content[0].text)
  assert.deepEqual(observed, expected)
  const denied = await call('write_forecast', fixture)
  assert.equal(denied.error.code, -32602)
  assert.equal((await request('resources/list')).error.code, -32601)
  const invalid = (await call('read_forecast', {...fixture, reserve: -1})).result
  assert.equal(invalid.isError, true)
  assert.match(invalid.content[0].text, /reserve must be nonnegative/i)
  assert.deepEqual((await call('read_forecast', fixture)).result, first)
  const limited = (await call('read_sample_scenario', {
    scenario: 'lantern-restaurant', through: '2033-02-28', targetCents: 25000
  })).result
  assert.equal(limited.isError, true)
  assert.deepEqual(limited.content, [{type: 'text', text: 'Forecast rate limit reached. Retry after 1 ms.'}])
  assert.deepEqual((await request('ping')).result, {})
  assert.deepEqual((await call('read_forecast', fixture)).result, first)
  t.diagnostic('Forecast budget exhausted at 1099 ms, ping succeeded, forecast parity restored at 1100 ms')
  await close()
  t.diagnostic(JSON.stringify({protocolVersion: handshake.result.protocolVersion, tools: tools.map(tool => tool.name),
    forecast: observed, denied: denied.error.code, invalid: invalid.content[0].text, repeatMatched: true}))
})

async function startSampleSession(t, nodeArgs) {
  const {request, send, close} = startServer(t, nodeArgs)
  const protocolVersion = '2025-06-18'
  const response = await request('initialize', {
    protocolVersion, capabilities: {}, clientInfo: {name: 'bundled-scenario-test', version: '1'}
  })
  assert.equal(response.result.protocolVersion, protocolVersion)
  send({method: 'notifications/initialized'})
  const {result: {tools}} = await request('tools/list')
  const sampleTool = tools.find(tool => tool.name === 'read_sample_scenario')
  const call = async args => (await request('tools/call', {name: sampleTool.name, arguments: args})).result
  return {sampleTool, call, close}
}

const mapleArgs = {scenario: 'maple-restaurant', through: '2033-12-31', targetCents: 300000}
const lanternArgs = {scenario: 'lantern-restaurant', through: '2033-02-28', targetCents: 25000}

test('Maple stdio reports the hosted browser walkthrough values and preserves Lantern wire bytes', {timeout: 10000}, async t => {
  const {sampleTool, call, close} = await startSampleSession(t)
  assert.deepEqual(sampleTool.annotations, {readOnlyHint: true, openWorldHint: false})
  assert.equal(sampleTool.inputSchema.additionalProperties, false)
  assert.deepEqual(sampleTool.inputSchema.oneOf, [lanternArgs, mapleArgs].map(({scenario, through}) => ({
    properties: {scenario: {const: scenario}, through: {const: through}}
  })))

  // The expected values also appear in the independently exercised workbook preview.
  const expected = {
    ...mapleArgs, openingDay: '2033-01-01', baselineEndCents: 768996, scenarioEndCents: 1107997,
    cumulativeSavingsCents: 339001,
    monthlySavings: [28000, 28000, 28000, 28000, 28000, 28000, 35000, 28000, 28000, 28000, 24001, 28000]
      .map((cents, index) => ({month: '2033-' + String(index + 1).padStart(2, '0'), cents})),
    firstTargetDate: '2033-11-18',
    baselineLow: {cents: 175500, date: '2033-01-03'},
    scenarioLow: {cents: 175500, date: '2033-01-03'}
  }
  const first = await call(mapleArgs)
  assert.equal(first.isError, undefined)
  const observed = JSON.parse(first.content[0].text)
  assert.deepEqual(observed, expected)

  const lantern = await call(lanternArgs)
  const lanternWire = '{"scenario":"lantern-restaurant","openingDay":"2033-01-01","through":"2033-02-28",'
    + '"targetCents":25000,"baselineEndCents":335606,"scenarioEndCents":360606,"cumulativeSavingsCents":25000,'
    + '"monthlySavings":[{"month":"2033-01","cents":10000},{"month":"2033-02","cents":15000}],'
    + '"firstTargetDate":"2033-02-08"}'
  assert.deepEqual(lantern, {content: [{type: 'text', text: lanternWire}]})
  assert.deepEqual(await call(mapleArgs), first)
  await close()
  t.diagnostic('Maple stdio observed: ' + first.content[0].text)
  t.diagnostic('Lantern stdio byte match: ' + lantern.content[0].text)
  t.diagnostic('Maple stdio repeated response matched after Lantern')
})

test('sample stdio refuses non-allowlisted fixtures, horizon pairs, and file arguments', {timeout: 10000}, async t => {
  const {call, close} = await startSampleSession(t)
  const refused = []
  for (const [args, text] of [
    [{...mapleArgs, scenario: 'full-year'}, 'Unsupported sample scenario'],
    [{...mapleArgs, through: lanternArgs.through}, 'Unsupported sample scenario horizon'],
    [{...mapleArgs, path: 'sample.json'}, 'Unsupported sample scenario argument']
  ]) {
    const result = await call(args)
    assert.deepEqual(result, {isError: true, content: [{type: 'text', text}]})
    refused.push(result.content[0].text)
  }
  await close()
  t.diagnostic('Sample stdio refusals: ' + JSON.stringify(refused))
})

test('Maple stdio uses exact target cents and the existing shared request budget', {timeout: 10000}, async t => {
  const clock = 'Object.defineProperty(performance, "now", {value: () => 100})'
  const {call, close} = await startSampleSession(t, ['--import', 'data:text/javascript,' + encodeURIComponent(clock)])
  const missed = await call({...mapleArgs, targetCents: 339002})
  const observed = JSON.parse(missed.content[0].text)
  assert.equal(observed.cumulativeSavingsCents, 339001)
  assert.equal(observed.firstTargetDate, null)
  const invalid = await call({...mapleArgs, targetCents: 0})
  assert.deepEqual(invalid, {isError: true, content: [
    {type: 'text', text: 'Expected positive safe integer target cents'}
  ]})
  const lantern = await call(lanternArgs)
  assert.equal(JSON.parse(lantern.content[0].text).firstTargetDate, '2033-02-08')
  const limited = await call(mapleArgs)
  assert.equal(limited.isError, true)
  assert.match(limited.content[0].text, /^Forecast rate limit reached\. Retry after \d+ ms\.$/)
  await close()
  t.diagnostic('Maple stdio target missed: ' + missed.content[0].text)
  t.diagnostic('Maple stdio shared budget: ' + limited.content[0].text)
})
