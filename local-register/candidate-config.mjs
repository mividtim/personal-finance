export function candidateConfig(env) {
  const prefix = 'SCHEDULE_CANDIDATE_'
  const value = key => env[prefix + key]
  if (!Object.keys(env).some(key => key.startsWith(prefix))) return null
  const create = value('CREATE')
  const host = value('DB_HOST'), port = value('DB_PORT'), user = value('DB_USER')
  const database = value('DB_NAME'), password = value('DB_PASSWORD')
  const localHost = value('LOCAL_HOST'), writeOrigin = value('WRITE_ORIGIN')
  const validPort = v => /^[1-9][0-9]{0,4}$/.test(v ?? '') && Number(v) <= 65535
  try {
    if ((create !== undefined && create !== '1') || value('MODE') !== 'synthetic' || env.SCHEDULE_GATEWAY_OWNER !== '1' ||
        env.SCHEDULE_STATEMENT_REHEARSAL !== undefined || env.SCHEDULE_DB_PORT !== undefined ||
        host !== '127.0.0.1' || !validPort(port) || !/^easywind_candidate_[a-z0-9_]{1,32}$/.test(user ?? '') ||
        database !== 'easywind_synthetic' || typeof password !== 'string' ||
        password.length < 16 || password.length > 256 || /[\x00-\x20\x7f]/.test(password) ||
        password === 'disposable-ci-only' || typeof localHost !== 'string' ||
        !/^127\.0\.0\.1(?::[1-9][0-9]{0,4})?$/.test(localHost) ||
        (localHost.includes(':') && !validPort(localHost.split(':')[1]))) throw new Error()
    const publicUrl = new URL(writeOrigin)
    if (publicUrl.origin !== writeOrigin || publicUrl.protocol !== 'https:' ||
        !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.[a-z][a-z0-9-]*[a-z0-9]$/.test(publicUrl.hostname) ||
        publicUrl.hostname.endsWith('.localhost')) throw new Error()
    return {host, port, user, database, password, localHost, writeOrigin, create:create === '1'}
  } catch {
    throw new Error('Invalid synthetic candidate configuration.')
  }
}
