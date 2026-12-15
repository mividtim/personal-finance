(() => {
  const context = document.modelContext ?? navigator.modelContext
  if (typeof context?.registerTool !== 'function') return

  const cents = {type: 'integer', minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER}
  const date = {type: 'string', format: 'date'}
  context.registerTool({
    name: 'read_forecast',
    description: 'Project a supplied synthetic register snapshot through an inclusive date. Amounts are signed integer cents.',
    annotations: {readOnlyHint: true},
    inputSchema: {
      type: 'object',
      required: ['opening', 'entries', 'through', 'reserve'],
      properties: {
        opening: cents, through: date, reserve: {...cents, minimum: 0},
        entries: {type: 'array', items: {
          type: 'object', required: ['date', 'amount'], properties: {date, amount: cents}
        }}
      }
    },
    execute: async snapshot => readForecast(snapshot)
  })
})()
