import {bundledFaviconUrls} from '../src/favicon.ts'

export const assets = new Map([
  ['/register.js', ['local-register/register.js', 'text/javascript']],
  ['/exact-usd.js', ['web/exact-usd.js', 'text/javascript']],
  ...bundledFaviconUrls.map(path => [path, ['web' + path, 'image/svg+xml']]),
])
