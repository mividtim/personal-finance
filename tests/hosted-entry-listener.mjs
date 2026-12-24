// Local launcher for the packaged Node entry. Forward native req/res unchanged.
import {readFileSync} from 'node:fs'
import {createServer} from 'node:https'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'

const [output, cert, key, port] = process.argv.slice(2)
const routes = JSON.parse(readFileSync(join(output, 'config.json')))
if (routes.version !== 3 || routes.routes[0].dest !== '/index') throw new Error('Invalid output routes.')
const fn = join(output, 'functions/index.func')
const config = JSON.parse(readFileSync(join(fn, '.vc-config.json')))
const {default: handler} = await import(pathToFileURL(join(fn, config.handler)))
const server = createServer({cert: readFileSync(cert), key: readFileSync(key)}, (req, res) => {
  if (req.url?.startsWith('/icons/')) {
    res.once('finish', () => {
      if (res.statusCode === 200) {
        process.stdout.write('svg served\n')
      }
    })
  }
  return handler(req, res)
})
server.listen(Number(port), '127.0.0.1', () => process.stdout.write('ready\n'))
process.on('SIGTERM', () => server.close())
