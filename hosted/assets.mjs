import {bundledFaviconUrls} from '../src/favicon.ts'

export const statementImportAssets = new Map([
  ['/statement-import', ['local-register/candidate-statement-import.html', 'text/html']],
  ['/candidate-statement-import.js', ['local-register/candidate-statement-import.js', 'text/javascript']],
])
export const statementImportRoutes = ['/statement-import/preview', '/statement-import/confirm']

export const assets = new Map([
  ['/register.js', ['local-register/register.js', 'text/javascript']],
  ['/exact-usd.js', ['web/exact-usd.js', 'text/javascript']],
  ...bundledFaviconUrls.map(path => [path, ['web' + path, 'image/svg+xml']]),
])
