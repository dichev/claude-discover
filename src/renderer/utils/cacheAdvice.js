import { THRESHOLDS as T } from './thresholds.js'

export const CACHE_LABELS = { '5m': 'with 5m cache', '1h': 'with 1h cache' }

// The cache TTL the session would have cost the least with, and how much less
export function cheaperCache({ cost, cacheCosts }) {
  if (!cacheCosts || !cost) return null
  const [policy, cheapest] = Object.entries(cacheCosts).reduce((a, b) => b[1] < a[1] ? b : a)
  return { policy, saving: cost - cheapest }
}

const noticeable = (saving, cost) => saving > Math.max(T.cacheSaving.share * cost, T.cacheSaving.min)

// The cheaper TTL when it would have cut the session's cost noticeably
export function cacheAdvice(s) {
  const c = cheaperCache(s)
  return c && noticeable(c.saving, s.cost) ? { ...c, pct: c.saving / s.cost * 100 } : null
}

// The session's cache misses, as { count, lost, pct }, when what they lost rewriting the context is noticeable
export function missLoss({ cost, cacheMisses: m }) {
  return m && noticeable(m.lost, cost) ? { ...m, pct: m.lost / cost * 100 } : null
}

// A 1h cache's saving is part of the misses' loss, those after pauses under an hour: the note told under the two when both show
export const notAdditive = (policies, misses) => policies.includes('1h') && misses ? 'Not additive: the 1h cache saving is part of the cache misses' : null

export const missCount = n => `${n} cache ${n === 1 ? 'miss' : 'misses'}`
export const missTip = n => `${missCount(n)}, what rewriting the context cost over reading it`
