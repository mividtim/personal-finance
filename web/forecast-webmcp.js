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

  const mapleScenario = 'maple-restaurant'
  const sampleScenarios = new Map([
    ['lantern-restaurant', {
      snapshot: workbookPreviewSnapshots.forecast,
      through: '2033-02-28',
      entries: lanternForecastEntries
    }],
    [mapleScenario, {
      snapshot: workbookPreviewSnapshots['full-year'],
      through: fullYearThrough,
      entries: (day, through) => fullYearForecastEntries().flatMap(schedule =>
        expandMonthly(schedule, day, through, schedule.overrides))
    }]
  ])
  const inputSchema = {
    type: 'object',
    required: ['scenario', 'through', 'targetCents'],
    additionalProperties: false,
    properties: {
      scenario: {type: 'string', enum: [...sampleScenarios.keys()]},
      through: {...date, enum: [...sampleScenarios.values()].map(sample => sample.through)},
      targetCents: {...cents, minimum: 1}
    },
    oneOf: [...sampleScenarios].map(([scenario, sample]) => ({
      properties: {scenario: {const: scenario}, through: {const: sample.through}}
    }))
  }
  context.registerTool({
    name: 'read_sample_scenario',
    description: 'Compare a bundled reconciled sample with a 50% reduction in tagged fictional restaurant debits. Lantern runs through 2033-02-28. Maple runs through 2033-12-31 and includes both cash lows.',
    annotations: {readOnlyHint: true, openWorldHint: false},
    inputSchema,
    execute: async args => {
      if (args === null || typeof args !== 'object' || Array.isArray(args) ||
          Object.keys(args).some(key => !Object.hasOwn(inputSchema.properties, key))) {
        throw TypeError('Unsupported sample scenario argument')
      }
      const {scenario, through, targetCents} = args
      const sample = sampleScenarios.get(scenario)
      if (!sample) throw RangeError('Unsupported sample scenario')
      if (through !== sample.through) throw RangeError('Unsupported sample scenario horizon')
      if (!Number.isSafeInteger(targetCents) || targetCents < 1) {
        throw RangeError('Expected positive safe integer target cents')
      }

      const opening = workbookForecastOpening(sample.snapshot)
      if (opening.error) throw Error(opening.error)
      const {rows} = project(opening.cents, sample.entries(opening.day, through), through)
      const comparison = compareRestaurantForecast(opening.cents, rows, targetCents)
      return {
        scenario, openingDay: opening.day, through, targetCents,
        baselineEndCents: Number(comparison.baselineEnd),
        scenarioEndCents: Number(comparison.scenarioEnd),
        cumulativeSavingsCents: Number(comparison.cumulativeSavings),
        monthlySavings: comparison.monthlySavings.map(([month, savings]) => ({month, cents: Number(savings)})),
        firstTargetDate: comparison.firstTargetDate,
        ...(scenario === mapleScenario && {
          baselineLow: {cents: Number(comparison.baselineLow.cents), date: comparison.baselineLow.date},
          scenarioLow: {cents: Number(comparison.scenarioLow.cents), date: comparison.scenarioLow.date}
        })
      }
    }
  })
})()
