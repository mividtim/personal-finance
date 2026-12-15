// Run with node mcp/forecast-stdio.mjs. One UTF-8 JSON-RPC message per line.
// MCP 2025-06-18: /basic/lifecycle, /basic/transports and /server/tools at
// https://modelcontextprotocol.io/specification/2025-06-18
import {createInterface} from 'node:readline'
import contract from '../web/forecast-read.js'

import project from '../web/ledger.js'
import {fullYearForecastEntries, fullYearThrough} from '../web/full-year-forecast.js'
import {expandMonthly} from '../web/recurrence.js'
import {lanternForecastEntries} from '../web/lantern-forecast.js'
import {compareRestaurantForecast} from '../web/restaurant-scenario.js'
import {workbookForecastOpening} from '../web/workbook-forecast-opening.js'
import snapshots from '../web/workbook-preview-snapshots.js'

const version = '2025-06-18'
const cents = {type: 'integer', minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER}
const date = {type: 'string', format: 'date', pattern: '^\\d{4}-\\d{2}-\\d{2}$'}
const forecastTool = {
  name: 'read_forecast',
  description: 'Project a supplied register snapshot through an inclusive date. Supply expanded entries in same-day posting order and amounts in integer cents.',
  inputSchema: {
    type: 'object', required: ['opening', 'entries', 'through', 'reserve'],
    properties: {
      opening: cents, through: date, reserve: {...cents, minimum: 0},
      entries: {type: 'array', items: {
        type: 'object', required: ['date', 'amount'], properties: {date, amount: cents}
      }}
    }
  },
  annotations: {readOnlyHint: true, openWorldHint: false}
}

const mapleScenario = 'maple-restaurant'
const sampleScenarios = new Map([
  ['lantern-restaurant', {
    snapshot: snapshots.forecast,
    through: '2033-02-28',
    entries: lanternForecastEntries
  }],
  [mapleScenario, {
    snapshot: snapshots['full-year'],
    through: fullYearThrough,
    entries: (day, through) => fullYearForecastEntries().flatMap(schedule =>
      expandMonthly(schedule, day, through, schedule.overrides))
  }]
])
const scenarioTool = {
  name: 'read_sample_scenario',
  description: 'Compare a bundled reconciled sample with a 50% reduction in tagged fictional restaurant debits. Lantern runs through 2033-02-28. Maple runs through 2033-12-31 and includes both cash lows.',
  inputSchema: {
    type: 'object', required: ['scenario', 'through', 'targetCents'], additionalProperties: false,
    properties: {
      scenario: {type: 'string', enum: [...sampleScenarios.keys()]},
      through: {...date, enum: [...sampleScenarios.values()].map(sample => sample.through)},
      targetCents: {...cents, minimum: 1}
    },
    oneOf: [...sampleScenarios].map(([scenario, sample]) => ({
      properties: {scenario: {const: scenario}, through: {const: sample.through}}
    }))
  },
  annotations: {readOnlyHint: true, openWorldHint: false}
}

function readSampleScenario(args) {
  if (Object.keys(args).some(key => !Object.hasOwn(scenarioTool.inputSchema.properties, key))) {
    throw TypeError('Unsupported sample scenario argument')
  }
  const {scenario, through, targetCents} = args
  const sample = sampleScenarios.get(scenario)
  if (!sample) throw RangeError('Unsupported sample scenario')
  if (through !== sample.through) throw RangeError('Unsupported sample scenario horizon')
  if (!Number.isSafeInteger(targetCents) || targetCents < 1) {
    throw RangeError('Expected positive safe integer target cents')
  }

  const opening = workbookForecastOpening(sample.snapshot)
  if (opening.error) throw Error(opening.error)
  const {rows} = project(opening.cents, sample.entries(opening.day, through), through)
  const comparison = compareRestaurantForecast(opening.cents, rows, targetCents)
  // The fixed fixture has bounded balances and savings, so these cents are safe JSON integers.
  return {
    scenario, openingDay: opening.day, through, targetCents,
    baselineEndCents: Number(comparison.baselineEnd),
    scenarioEndCents: Number(comparison.scenarioEnd),
    cumulativeSavingsCents: Number(comparison.cumulativeSavings),
    monthlySavings: comparison.monthlySavings.map(([month, savings]) => ({month, cents: Number(savings)})),
    firstTargetDate: comparison.firstTargetDate,
    ...(scenario === mapleScenario && {
      baselineLow: {cents: Number(comparison.baselineLow.cents), date: comparison.baselineLow.date},
      scenarioLow: {cents: Number(comparison.scenarioLow.cents), date: comparison.scenarioLow.date}
    })
  }
}

const forecastLimit = 3
const forecastIntervalMs = 1000
const forecastStarts = []

let phase = 'new'
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const error = (code, message) => ({error: {code, message}})

function handle(message) {
  if (!object(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
    return error(-32600, 'Expected a JSON-RPC 2.0 request')
  }
  const {id, method, params} = message
  if (id === undefined) {
    if (method === 'notifications/initialized' && phase === 'negotiated' &&
        (params === undefined || object(params))) phase = 'ready'
    return
  }
  if (typeof id !== 'string' && !Number.isSafeInteger(id)) return error(-32600, 'Invalid request ID')
  if (params !== undefined && !object(params)) return error(-32602, 'Expected a params object')
  if (method === 'ping') return {result: {}}
  if (method === 'initialize') {
    if (phase !== 'new') return error(-32600, 'Already initialized')
    if (typeof params?.protocolVersion !== 'string' || !object(params.capabilities) ||
        typeof params.clientInfo?.name !== 'string' || typeof params.clientInfo?.version !== 'string') {
      return error(-32602, 'Expected protocolVersion, capabilities and clientInfo')
    }
    phase = 'negotiated'
    return {result: {protocolVersion: version, capabilities: {tools: {}},
      serverInfo: {name: 'register-forecast', version: '1.0.0'}}}
  }
  if (phase !== 'ready') return error(-32002, 'Complete initialization before using tools')
  if (method === 'tools/list') {
    if (params?.cursor !== undefined) return error(-32602, 'Unknown tools cursor')
    return {result: {tools: [forecastTool, scenarioTool]}}
  }
  if (method !== 'tools/call') return error(-32601, 'Method not found')
  if (params?.name !== forecastTool.name && params?.name !== scenarioTool.name) return error(-32602, 'Unknown forecast tool')
  if (!object(params.arguments)) return error(-32602, 'Expected forecast arguments object')
  const now = performance.now()
  while (forecastStarts.length && now - forecastStarts[0] >= forecastIntervalMs) forecastStarts.shift()
  if (forecastStarts.length >= forecastLimit) {
    const retryAfterMs = Math.ceil(forecastIntervalMs - (now - forecastStarts[0]))
    return {result: {isError: true, content: [{type: 'text',
      text: `Forecast rate limit reached. Retry after ${retryAfterMs} ms.`}]}}
  }
  forecastStarts.push(now)
  try {
    const args = params.arguments
    if (params.name === forecastTool.name && Array.isArray(args.entries) && !args.entries.every(object)) {
      throw TypeError('Each register entry must be an object with date and amount')
    }
    const result = params.name === scenarioTool.name ? readSampleScenario(args) : contract.readForecast(args)
    return {result: {content: [{type: 'text', text: JSON.stringify(result)}]}}
  } catch (cause) {
    if (!(cause instanceof RangeError || cause instanceof TypeError)) throw cause
    return {result: {isError: true, content: [{type: 'text', text: cause.message}]}}
  }
}

const lines = createInterface({input: process.stdin, crlfDelay: Infinity})
for await (const line of lines) {
  let message
  let response
  try {
    message = JSON.parse(line)
    response = handle(message)
  } catch (cause) {
    response = cause instanceof SyntaxError ? error(-32700, 'Invalid JSON') : error(-32603, 'Internal error')
  }
  if (response) {
    const id = message?.id
    const packet = {jsonrpc: '2.0', id: typeof id === 'string' || Number.isSafeInteger(id) ? id : null, ...response}
    process.stdout.write(JSON.stringify(packet) + '\n')
  }
}
