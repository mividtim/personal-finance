import {createHash} from 'node:crypto'
import {spawnSync} from 'node:child_process'
import {copyFileSync, mkdirSync, readFileSync, readdirSync, realpathSync, symlinkSync, writeFileSync} from 'node:fs'
import {dirname, join, relative, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {assets, statementImportAssets, statementImportRoutes} from './assets.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const sopsDigest = '14e2e1ba3bef31e74b70cf0b674f6443c80f6c5f3df15d05ffc57c34851b4998'
const [sopsPath, destination = join(root, '.vercel/output')] = process.argv.slice(2)
if (!sopsPath || process.platform !== 'linux' || process.arch !== 'x64' || process.env.SOPS_AGE_KEY !== undefined) {
  throw new Error('Build requires Linux x64, a pinned SOPS executable and an identity-free environment.')
}
const binary = readFileSync(sopsPath)
if (createHash('sha256').update(binary).digest('hex') !== sopsDigest) throw new Error('SOPS checksum mismatch.')

const output = resolve(destination)
mkdirSync(dirname(output), {recursive: true})
mkdirSync(output)
const functions = join(realpathSync(output), 'functions')
const target = join(functions, 'index.func')
mkdirSync(target, {recursive: true})

function copy(file) {
  const path = join(target, file)
  mkdirSync(dirname(path), {recursive: true})
  copyFileSync(join(root, file), path)
}

for (const file of [
  'package.json', 'package-lock.json', 'hosted/entry.mjs', 'hosted/assets.mjs', 'local-register/register.html',
  'local-register/signed-register-html.mjs', 'local-register/candidate-forecast.mjs',
  'local-register/candidate-statement-import.mjs', 'web/csv-parser.js',
  'local-register/candidate-config.mjs', 'src/favicon.ts', 'src/server/hosted-register.mjs',
  'src/server/hosted-admission.mjs', 'src/server/register-postgres.mjs', 'src/auth/access-owner.mjs',
  'src/auth/hosted-access-keys.mjs',
  'release-config/schema.ts', 'release-config/bootstrap.mjs',
  ...[...assets.values(), ...statementImportAssets.values()].map(([file]) => file),
]) copy(file)
const configs = readdirSync(join(root, 'config')).filter(file => /^[a-z]+\.sops\.json$/.test(file))
function encrypted(value) {
  if (typeof value === 'string') return /^ENC\[AES256_GCM,.*\]$/.test(value)
  return !!value && typeof value === 'object' && Object.values(value).every(encrypted)
}

if (configs.length !== 3) throw new Error('Expected three encrypted release configurations.')
for (const file of configs) {
  const {sops, ...fields} = JSON.parse(readFileSync(join(root, 'config', file), 'utf8'))
  if (sops?.version !== '3.12.2' || !encrypted(fields.schemaVersion) || !encrypted(fields)) {
    throw new Error('Build requires encrypted release configurations.')
  }
  copy('config/' + file)
}

mkdirSync(join(target, 'release-config/bin'))
writeFileSync(join(target, 'release-config/bin/sops'), binary, {mode: 0o755})
const installed = spawnSync('npm', ['ci', '--ignore-scripts', '--omit=dev', '--no-audit', '--no-fund'], {
  cwd: target, stdio: ['ignore', 'ignore', 'ignore'], timeout: 120_000,
})
if (installed.status !== 0) throw new Error('Installing locked runtime dependencies failed.')

writeFileSync(join(target, '.vc-config.json'), JSON.stringify({
  runtime: 'nodejs24.x',
  launcherType: 'Nodejs',
  architecture: 'x86_64',
  handler: 'hosted/entry.mjs',
  shouldAddHelpers: false,
  maxDuration: 15,
}, null, 2) + '\n')
writeFileSync(join(output, 'config.json'), JSON.stringify({
  version: 3,
  routes: [{src: '^/$', dest: '/index'}],
}, null, 2) + '\n')
for (const route of ['/register-profile', '/register-state', '/saved-statement-closes', '/scheduled', ...assets.keys(),
  ...statementImportAssets.keys(), ...statementImportRoutes]) {
  const alias = join(functions, route.slice(1) + '.func')
  mkdirSync(dirname(alias), {recursive: true})
  symlinkSync(relative(dirname(alias), target), alias, 'dir')
}
