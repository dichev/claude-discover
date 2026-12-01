import { lastCall } from '../../../shared/usage.js'

// A cache miss: a call that wrote again tokens the call before it had cached, as the cache expired, or the system prompt or the tools
// changed. New tokens aren't missed. "The call before" is the last one up the record's parentUuid chain, so after a rewind it's the one
// the conversation was cut back to, and after a compaction there is none, its boundary having no parent: the summary is new. The cache
// is per model, so a model switch writes the context anew too. A reply logging no cache tokens (an API error's) or a record re-logged
// under its uuid leaves the chain as it was. Fed every record, those before the period and of a resumed-from session too.
export class CacheMisses {
  #cachedAt = new Map() // record uuid -> { model, prefix }: what the last call up its chain left cached
  #missed = new Map() // msg id -> the tokens its call missed

  see(obj) {
    const cached = obj.parentUuid ? this.#cachedAt.get(obj.parentUuid) : undefined
    const msg = obj.type === 'assistant' && obj.message?.usage && obj.message.id ? obj.message : null
    if (msg && !this.#missed.has(msg.id)) this.#missed.set(msg.id, cached?.model === msg.model ? missedTokens(cached.prefix, msg.usage) : 0)
    if (!obj.uuid || this.#cachedAt.has(obj.uuid)) return
    const prefix = msg && cachedPrefix(msg.usage)
    this.#cachedAt.set(obj.uuid, prefix ? { model: msg.model, prefix } : cached)
  }

  of(msgId) {
    return this.#missed.get(msgId) ?? 0
  }
}

// A reply that consulted the advisor holds several executor calls: its first reads what the call before left, its last leaves the next
const firstCall = u => u.iterations?.find(i => i.type !== 'advisor_message') ?? u

function cachedPrefix(u) {
  const last = lastCall(u)
  return (last.cache_read_input_tokens || 0) + (last.cache_creation_input_tokens || 0)
}

function missedTokens(cached, u) {
  const first = firstCall(u)
  return Math.max(0, Math.min(first.cache_creation_input_tokens || 0, cached - (first.cache_read_input_tokens || 0)))
}
