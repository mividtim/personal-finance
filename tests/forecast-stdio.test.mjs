import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {createInterface} from 'node:readline'
import {fileURLToPath} from 'node:url'
import test from 'node:test'
import contract from '../web/forecast-read.js'

test('invented forecast over MCP stdio matches PER-25 and offers no mutation', {timeout: 10000}, async t => {
  const server = fileURLToPath(new URL('../mcp/forecast-stdio.mjs', import.meta.url))
  // Advance the child's monotonic clock only when the adapter checks an invocation.
  const clock = `
    const times = [100, 200, 300, 1099, 1100]
    Object.defineProperty(performance, 'now', {value() {
      if (!times.length) throw Error('Unexpected clock read')
      return times.shift()
    }})
  `
  const child = spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(clock), server], {stdio: ['pipe', 'pipe', 'pipe']})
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
  child.stdin.end()
  assert.deepEqual(await closed, [0, null], stderr)
  assert.equal((await lines.next()).done, true)
  t.diagnostic(JSON.stringify({protocolVersion: handshake.result.protocolVersion, tools: tools.map(tool => tool.name),
    forecast: observed, denied: denied.error.code, invalid: invalid.content[0].text, repeatMatched: true}))
})
