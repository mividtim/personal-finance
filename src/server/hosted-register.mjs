import {createPublicKey} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {assets, statementImportAssets, statementImportRoutes} from '../../hosted/assets.mjs'
import {forecastRange} from '../../local-register/candidate-forecast.mjs'
import {createStatementImport, fixtureStatementScope} from '../../local-register/candidate-statement-import.mjs'
import {publicRegisterScope, publicScopeRequestContext, registerScopeHeader} from '../../local-register/register-scope.mjs'
import {
  scopedRegisterHtml, scopedStatementImportHtml, signedRegisterOptions, withoutRehearsal, withoutWorksheet,
} from '../../local-register/signed-register-html.mjs'
import {bundledFaviconUrls, defaultFaviconLink, renderFavicon} from '../favicon.ts'
import {createHostedAccessKeySource} from '../auth/hosted-access-keys.mjs'
import {withHostedAdmission} from './hosted-admission.mjs'
import {createRegisterPostgres, ForecastRangeRefused, StatementPeriodRefused} from './register-postgres.mjs'

function send(res, code, payload, format = 'application/json') {
  res.writeHead(code, {
    'Content-Type': format + '; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'; form-action 'self'",
  })
  res.end(format === 'application/json' ? JSON.stringify(payload) : payload)
}

async function readBody(req) {
  const chunks = []
  let length = 0
  // The Node launcher has helpers disabled. Keep the raw body bounded.
  for await (const chunk of req.iterator({destroyOnReturn: false})) {
    length += chunk.length
    if (length > 2048) return null
    chunks.push(chunk)
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(Buffer.concat(chunks)))
  } catch {
    return null
  }
}

function databaseSettings(raw, ca) {
  const url = new URL(raw)
  return {
    SCHEDULE_POSTGRES_HOST: url.hostname,
    SCHEDULE_POSTGRES_PORT: url.port,
    SCHEDULE_POSTGRES_USER: url.username,
    SCHEDULE_POSTGRES_PASSWORD: decodeURIComponent(url.password),
    SCHEDULE_POSTGRES_DATABASE: url.pathname.slice(1),
    SCHEDULE_POSTGRES_CA: ca,
  }
}

async function withDatabase(settings, operation, scope) {
  const db = createRegisterPostgres(settings, scope)
  try {
    return await operation(db)
  } finally {
    await db.close()
  }
}

const packaged = file => readFileSync(new URL('../../' + file, import.meta.url), 'utf8')

function statementImporter(scope, runDatabase) {
  return createStatementImport(scope, async data => {
    try {
      return await runDatabase(db => db.stageStatementPeriod(data))
    } catch (error) {
      if (error instanceof StatementPeriodRefused) return error.result
      throw error
    }
  })
}

function configuredRegister(config) {
  const {account, ledgerIncarnation, publicProfile, read, edit, forecast, databaseCa, host, origin, issuer,
    audience, issuerCa} = config.hostedProfile
  const projection = publicRegisterScope({...publicProfile, ledgerIncarnation})
  if (!projection) throw new Error('Invalid hosted register scope.')
  const {currency, register, edit: editBounds, forecast: forecastBounds, statementImport: importBounds} = projection
  const scope = (login, capability, bounds) =>
    Object.freeze({login, capability, databaseCa, account, currency, ledgerIncarnation, ...bounds})
  const readScope = scope(read, 'register-read', register)
  const editScope = scope(edit, 'schedule', editBounds)
  const forecastScope = scope(forecast, 'forecast', {
    firstDay: forecastBounds.firstClose, lastDay: forecastBounds.lastDay, maxDays: forecastBounds.maxDays,
  })
  const importScope = importBounds && scope(config.hostedProfile.statementImport, 'import', importBounds)
  const html = scopedRegisterHtml(packaged('local-register/register.html'), projection)
    .replace('<title>', defaultFaviconLink + '\n<title>')
  return {
    html: renderFavicon(html, config.assets),
    projection,
    host,
    origin,
    loadTrust: createHostedAccessKeySource({issuer, audience, ownerSubject: config.auth.ownerSubject}, {ca: issuerCa}),
    forecast: Object.freeze({account, ...forecastBounds}),
    statementImport: importScope && statementImporter(importScope, operation => withDatabase(undefined, operation, importScope)),
    readDatabase: operation => withDatabase(undefined, operation, readScope),
    editDatabase: operation => withDatabase(undefined, operation, editScope),
    forecastDatabase: operation => withDatabase(undefined, operation, forecastScope),
  }
}

export function createHostedRegister(config) {
  if (!bundledFaviconUrls.includes(config.assets.faviconUrl)) throw new Error('Invalid hosted assets.')
  if (config.hostedProfile) return registerHandler(configuredRegister(config))

  const hosting = config.fixtureHosting
  if (!hosting || config.features.forecastRead !== !!hosting.forecast ||
      (hosting.statementImport && !hosting.forecast)) {
    throw new Error('Hosted fixture configuration required.')
  }

  const publicKey = createPublicKey(hosting.publicKey)
  const modulus = publicKey.asymmetricKeyDetails?.modulusLength
  if (publicKey.asymmetricKeyType !== 'rsa' || !(modulus >= 2048 && modulus <= 4096)) {
    throw new Error('Invalid hosted fixture key.')
  }
  const trust = {
    issuer: hosting.issuer, audience: hosting.audience, ownerSubject: config.auth.ownerSubject,
    publicKeys: new Map([[hosting.kid, publicKey]]),
  }
  const readSettings = databaseSettings(config.database.connectionUrl, hosting.databaseCa)
  const editSettings = databaseSettings(hosting.editConnectionUrl, hosting.databaseCa)
  const forecast = hosting.forecast
  const forecastSettings = forecast && databaseSettings(forecast.connectionUrl, hosting.databaseCa)
  const importSettings = hosting.statementImport && databaseSettings(hosting.statementImport.connectionUrl, hosting.databaseCa)
  const statementImport = importSettings && statementImporter(fixtureStatementScope,
    operation => withDatabase(importSettings, operation))
  const registerHtml = signedRegisterOptions(withoutWorksheet(withoutRehearsal(packaged('local-register/register.html')), forecast), {
    forecast: forecast && {firstClose: forecast.firstClose, lastDay: forecast.lastDay},
    statementImport,
    label: 'Synthetic signed-owner edit-only rehearsal.',
  })
  const html = renderFavicon(registerHtml.replace('<title>', defaultFaviconLink + '\n<title>'), config.assets)
  return registerHandler({
    html, forecast, statementImport, host: new URL(hosting.origin).host, origin: hosting.origin,
    loadTrust() {
      const now = Math.floor(Date.now() / 1000)
      return now < hosting.expiresAt ? {config: trust, now} : null
    },
    readDatabase: operation => withDatabase(readSettings, operation),
    editDatabase: operation => withDatabase(editSettings, operation),
    forecastDatabase: operation => withDatabase(forecastSettings, operation),
  })
}

function registerHandler({html, projection, forecast, statementImport, host, origin, loadTrust,
  readDatabase, editDatabase, forecastDatabase}) {
  const availableAssets = statementImport ? [...assets, ...statementImportAssets] : [...assets]
  const files = new Map(availableAssets.map(([path, [file, type]]) => [path, [packaged(file), type]]))
  const importPage = files.get('/statement-import')
  if (projection && importPage) importPage[0] = scopedStatementImportHtml(importPage[0], projection)
  const writeContext = projection && publicScopeRequestContext(projection)
  if (projection && !writeContext) throw new Error('Invalid hosted register scope.')
  const scopeHeader = registerScopeHeader.toLowerCase()

  return withHostedAdmission({host, writeOrigin: origin, loadTrust}, async (req, res) => {
    const json = (code, data) => send(res, code, projection ? {scope: projection, data} : data)
    try {
      const queryAt = req.url.indexOf('?')
      const path = queryAt < 0 ? req.url : req.url.slice(0, queryAt)
      const edit = req.method === 'PUT' && req.url === '/scheduled'
      const importing = statementImport && req.method === 'POST' && statementImportRoutes.includes(req.url)
      if (writeContext && (edit || importing)) {
        const contexts = []
        for (let index = 0; index < req.rawHeaders.length; index += 2) {
          if (req.rawHeaders[index].toLowerCase() === scopeHeader) contexts.push(req.rawHeaders[index + 1])
        }
        if (contexts.length !== 1 || contexts[0] !== writeContext) {
          return json(409, {error: 'Refresh the account scope before writing.'})
        }
      }
      if (req.method === 'GET') {
        if (path === '/' || path === '/index') return send(res, 200, html, 'text/html')
        if (projection && req.url === '/register-profile') return send(res, 200, projection)
        const file = files.get(req.url)
        if (file) return send(res, 200, ...file)
        if (forecast && req.url === '/saved-statement-closes') {
          const result = await forecastDatabase(db => db.readCandidateForecast(forecast))
          return json(200, result)
        }
        if (path === '/register-state') {
          const params = new URLSearchParams(queryAt < 0 ? '' : req.url.slice(queryAt + 1))
          if (forecast && params.size) {
            const range = forecastRange(params, forecast)
            if (!range) throw new ForecastRangeRefused()
            const result = await forecastDatabase(db => db.readCandidateForecast(forecast, range.statement, range.end))
            return json(200, projection ? {...result, range} : result)
          }
          if (params.size && (params.size !== 1 || !params.has('statement'))) {
            return json(400, {error: 'Invalid register request.'})
          }
          const result = await readDatabase(db => db.readRegister(params.get('statement') || null))
          return json(200, result)
        }
        if (req.url === '/scheduled') {
          const {entries} = await readDatabase(db => db.readRegister())
          return json(200, entries)
        }
      }
      if (importing) {
        return await statementImport(req, json, req.url === '/statement-import/confirm')
      }
      if (edit) {
        const data = await readBody(req)
        if (!data) return json(400, {error: 'Invalid scheduled entry.'})
        await editDatabase(db => db.editScheduledEntry(data))
        return json(200, {saved: true})
      }
      if (req.url === '/scheduled') return json(405, {error: 'Method not allowed.'})
      return json(404, {error: 'Not found.'})
    } catch (error) {
      if (error instanceof ForecastRangeRefused) {
        return json(400, {error: 'Invalid or unavailable forecast range.'})
      }
      if (error.message === 'Invalid register database request.') {
        return json(400, {error: 'Invalid register request.'})
      }
      return json(503, {error: 'Database operation could not be confirmed.'})
    }
  })
}
