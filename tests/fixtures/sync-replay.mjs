export const hold = Object.freeze({
  source: 'reed-moon', account: 'moss-pocket', kind: 'pending', id: 'twig',
  label: 'Cloud thimble', currency: 'XTS', minorUnits: -9007199254740993n
})
export const settled = Object.freeze({
  ...hold, kind: 'posted', id: 'bloom', pendingId: hold.id,
  label: 'Cloud thimble final', minorUnits: -9007199254740995n
})

export const sibling = { ...hold, id: 'leaf' }

export const ambiguousHolds = [
  hold, { ...hold, id: 'frond' }, { ...hold, id: 'seed' },
  { ...hold, source: 'fern-moon' }, { ...hold, account: 'pebble-pocket' },
  { ...hold, id: 'drift', minorUnits: -9007199254740992n },
  { ...hold, id: 'glint', currency: 'QZZ' }, { ...hold, id: 'wisp', label: 'Fog bobbin' }
]
export const ambiguousPosting = { ...hold, kind: 'posted', id: 'bloom' }

const linked = [hold, sibling, settled]
export const replayCases = [
  { id: 'replacement', deliveries: [...linked, ...linked] },
  { id: 'ambiguous', deliveries: [...ambiguousHolds, ambiguousPosting, ambiguousPosting, ...ambiguousHolds] }
]

const cafeHold = {
  source: 'fictional-card-feed', account: 'example-card', kind: 'pending', id: 'cedar-hold',
  label: 'Cedar Table Café', currency: 'USD', minorUnits: -2000n
}
const cafePosting = {
  ...cafeHold, kind: 'posted', id: 'cedar-posted', pendingId: cafeHold.id, minorUnits: -2350n
}

const marketHold = {
  ...cafeHold, id: 'market-hold-1', label: 'Juniper Corner Market', minorUnits: -1275n
}
const secondMarketHold = { ...marketHold, id: 'market-hold-2' }
const marketPosting = { ...marketHold, kind: 'posted', id: 'market-posted' }

export const realisticCases = [
  { id: 'card-hold', deliveries: [cafeHold, cafePosting, cafeHold, cafePosting] },
  { id: 'card-review', deliveries: [marketHold, secondMarketHold, marketPosting, marketPosting] }
]
