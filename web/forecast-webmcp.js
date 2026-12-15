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

  const scenario = 'lantern-restaurant'
  const throughDate = '2033-02-28'
  const inputSchema = {
    type: 'object',
    required: ['scenario', 'through', 'targetCents'],
    additionalProperties: false,
    properties: {
      scenario: {type: 'string', enum: [scenario]},
      through: {...date, enum: [throughDate]},
      targetCents: {...cents, minimum: 1}
    }
  }
  context.registerTool({
    name: 'read_sample_scenario',
    description: 'Compare the bundled reconciled Lantern baseline with a 50% reduction in tagged fictional restaurant debits through February 2033.',
    annotations: {readOnlyHint: true, openWorldHint: false},
    inputSchema,
    execute: async args => {
      if (args === null || typeof args !== 'object' || Array.isArray(args) ||
          Object.keys(args).some(key => !Object.hasOwn(inputSchema.properties, key))) {
        throw TypeError('Unsupported sample scenario argument')
      }
      const {scenario: requestedScenario, through, targetCents} = args
      if (requestedScenario !== scenario) throw RangeError('Unsupported sample scenario')
      if (through !== throughDate) throw RangeError('Unsupported sample scenario horizon')
      if (!Number.isSafeInteger(targetCents) || targetCents < 1) {
        throw RangeError('Expected positive safe integer target cents')
      }

      const opening = workbookForecastOpening(workbookPreviewSnapshots.forecast)
      if (opening.error) throw Error(opening.error)
      const {rows} = project(opening.cents, lanternForecastEntries(opening.day), through)
      const comparison = compareRestaurantForecast(opening.cents, rows, targetCents)
      return {
        scenario, openingDay: opening.day, through, targetCents,
        baselineEndCents: Number(comparison.baselineEnd),
        scenarioEndCents: Number(comparison.scenarioEnd),
        cumulativeSavingsCents: Number(comparison.cumulativeSavings),
        monthlySavings: comparison.monthlySavings.map(([month, savings]) => ({month, cents: Number(savings)})),
        firstTargetDate: comparison.firstTargetDate
      }
    }
  })
})()
