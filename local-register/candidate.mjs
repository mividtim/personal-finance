// Explicit candidate entry: malformed or missing config can never select fixture mode.
if (process.env.SCHEDULE_CANDIDATE_MODE !== 'synthetic') {
  throw new Error('Explicit synthetic candidate mode required.')
}
await import('./server.mjs')
