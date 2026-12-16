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
