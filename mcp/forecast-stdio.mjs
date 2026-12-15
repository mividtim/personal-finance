// Run with node mcp/forecast-stdio.mjs. One UTF-8 JSON-RPC message per line.
// MCP 2025-06-18: /basic/lifecycle, /basic/transports and /server/tools at
// https://modelcontextprotocol.io/specification/2025-06-18
import {createInterface} from 'node:readline'
import contract from '../web/forecast-read.js'

const version = '2025-06-18'
const cents = {type: 'integer', minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER}
const date = {type: 'string', format: 'date', pattern: '^\\d{4}-\\d{2}-\\d{2}$'}
const tool = {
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
    return {result: {tools: [tool]}}
  }
  if (method !== 'tools/call') return error(-32601, 'Method not found')
  if (params?.name !== tool.name) return error(-32602, 'Unknown forecast tool')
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
    if (Array.isArray(params.arguments.entries) && !params.arguments.entries.every(object)) {
      throw TypeError('Each register entry must be an object with date and amount')
    }
    const forecast = contract.readForecast(params.arguments)
    return {result: {content: [{type: 'text', text: JSON.stringify(forecast)}]}}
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
