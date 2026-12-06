import { contextSize } from '../../shared/usage.js'
import { TOKEN_FIELDS, emptyBucket, addUsage, usageOf } from './usage/buckets.js'
import { AdvisorUsage } from './usage/AdvisorUsage.js'
import { CacheMisses } from './usage/CacheMisses.js'

const ACTIVITY_GAP_MS = 5 * 60 * 1000
const ZERO_UUID = '00000000-0000-0000-0000-000000000000'

// Each token type's slice of a bucket, priced alone; rates are linear, so the slices' costs sum to the bucket's
const COST_PARTS = {
  input: b => ({ input: b.input }),
  output: b => ({ output: b.output }),
  cacheRead: b => ({ cacheRead: b.cacheRead }),
  cacheWrite: b => ({ cacheCreation: b.cacheCreation - b.cacheCreation1h, cacheCreation5m: b.cacheCreation5m }),
  cacheWrite1h: b => ({ cacheCreation: b.cacheCreation1h, cacheCreation1h: b.cacheCreation1h }),
}
const pickParts = (byModel, part) => Object.fromEntries(Object.entries(byModel).map(([m, b]) => [m, part(b)]))

const CACHE_TTL_MS = { '5m': 5 * 60_000, '1h': 60 * 60_000 }

const writeTtl = u => u.cacheCreation1h ? CACHE_TTL_MS['1h'] : u.cacheCreation ? CACHE_TTL_MS['5m'] : null

// Prices a bucket of `call`'s tokens at the rates its whole prompt bills at
const callPrice = (pricing, { model, fast, usage }) => bucket => pricing.costForDelta(pricing.billedAs(model, usage), bucket, { fast }) || 0

// Reprices each call's prompt under each TTL: a call whose warm/expired outcome a TTL flips reads the
// previous prompt's prefix (kept warm, unless the context shrank, e.g. compacted) or rewrites it all (expired).
function promptCosts(calls, pricing) {
  const costs = { '5m': 0, '1h': 0 }
  const prevByModel = new Map() // the cache is per model
  let ttl = writeTtl(calls.find(c => c.usage.cacheCreation)?.usage ?? {}) ?? CACHE_TTL_MS['5m'] // of the cache in use
  for (const call of calls) {
    const { ts, model, usage: u } = call
    const price = callPrice(pricing, call)
    const prefix = u.cacheRead + u.cacheCreation
    const prev = prevByModel.get(model)
    const gap = prev ? ts - prev.ts : Infinity
    for (const [policy, ms] of Object.entries(CACHE_TTL_MS)) {
      const warm = gap <= ms
      const read = warm === gap <= ttl ? u.cacheRead : !warm ? 0 : prefix >= prev.prefix ? Math.max(u.cacheRead, prev.prefix) : u.cacheRead
      costs[policy] += price({ input: u.input, cacheRead: read, cacheCreation: prefix - read, [`cacheCreation${policy}`]: prefix - read })
    }
    ttl = writeTtl(u) ?? ttl
    prevByModel.set(model, { ts, prefix })
  }
  return costs
}

// A miss lost only the write rate over the read rate: the tokens would have been read anyway
function missesCost(calls, pricing) {
  const misses = calls.filter(c => c.missed > 0)
  const lost = misses.reduce((sum, call) => {
    const { usage: u, missed } = call
    const price = callPrice(pricing, call)
    const share = missed / u.cacheCreation
    const written = { cacheCreation: missed, cacheCreation5m: u.cacheCreation5m * share, cacheCreation1h: u.cacheCreation1h * share }
    return sum + price(written) - price({ cacheRead: missed })
  }, 0)
  return { count: misses.length, lost }
}

function extractText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map(b => (typeof b === 'string' ? b : b?.type === 'text' ? b.text : ''))
    .filter(Boolean)
    .join('\n')
}

// Memory: labels stay in the cached metas while the app runs, and a prompt or a skill's args can be a pasted document (500 KB seen).
// They're cut short, then copied through a Buffer, because V8 keeps a slice's or a regex match's whole source string alive.
const LABEL_CHARS  = 300
const ownCopy      = text => Buffer.from(text, 'utf16le').toString('utf16le')
const promptLabel  = text => ownCopy(text.slice(0, LABEL_CHARS))
// A command's args cut like a prompt, then the whole, as more text can follow the command's tags
const commandLabel = text => ownCopy(text
  .replace(/<command-args>([\s\S]*?)<\/command-args>/, (_, args) => `<command-args>${args.slice(0, LABEL_CHARS)}</command-args>`)
  .slice(0, 2 * LABEL_CHARS))

function shortProject(dir, depth) {
  if (!dir) return '(no project)'
  const parts = dir.replace(/\\/g, '/').split('/').filter(Boolean)
  return parts.slice(-depth).join('/') || dir
}

// Labels a set of dirs by their folder name, with the parent folder added where two share one
// (work/forge vs pesho/forge, while /users/dev/app stays app).
export function suffixLabels(dirs) {
  const labels = new Map([...new Set(dirs)].map(dir => [dir, shortProject(dir, 1)]))
  const counts = new Map()
  for (const label of labels.values()) counts.set(label, (counts.get(label) ?? 0) + 1)
  for (const [dir, label] of labels) if (counts.get(label) > 1) labels.set(dir, shortProject(dir, 2))
  return labels
}

function classifySource(meta) {
  if (meta.hasScheduledTask) return 'scheduled'
  return (meta.entrypoint || '').toLowerCase() || 'other'
}

// Only Claude Code's mark counts: an unmarked prompt may be a person's too (an older CLI, `claude -p`) or a program's
const sentByHuman = obj => obj.origin?.kind === 'human' || obj.turnOrigin === 'human'

// A slash command's records, which Claude Code rarely marks; _feedUser flags them meta only later
const isCommand = obj => /^<(command-name|command-message|local-command-stdout|local-command-caveat)>/.test(extractText(obj.message?.content))

// Older CLIs logged the experiment id wrapped as `v1.<id>.<…>`
const experimentId = atis => atis.match(/^v1\.([0-9a-f]+)\./)?.[1] ?? atis

function freshMeta({ sessionId, parentSessionId, filePath, parentFilePath, fileSize, mtime }) {
  return {
    sessionId, parentSessionId, filePath, parentFilePath, fileSize, mtime,
    entrypoint: null, project: null, gitBranch: null, version: null,
    summary: null, aiTitle: null, customTitle: null, agentName: null, tag: null, experiment: null, forkedFrom: null, forkedAt: null,
    startedByHuman: null,
    ...freshMetrics(),
  }
}

// What the records add up to — a branch resets it where its own records start
function freshMetrics() {
  return {
    startedAt: null, lastActivityAt: null, continuesFrom: null, continuesTo: null, resumes: [],
    model: null, models: [], efforts: [], serviceTier: null, speed: null, fastPricingUnknown: false, priceUnknown: false,
    firstUserPrompt: null, firstUserCommand: null,
    messageCount: 0, workflowAgents: 0, toolCalls: 0, skillCalls: 0,
    tokens: emptyBucket(), tokensByModel: {}, tokensByModelFast: {}, lastContextTokens: 0, contextCompacted: false,
    serverToolUse: { webSearch: 0, webFetch: 0 },
    hasScheduledTask: false,
    activityPeriods: [],
    costSamples: [], // per line that billed: its time span, cost and tokens, `usage` split by kind — a session's figures by any time
    serverToolSamples: [], // per reply that used server tools: when, and how many searches and fetches
    seenMessageIds: new Set()
  }
}

export class SessionParser {
  constructor({
    sessionId, parentSessionId, filePath, parentFilePath = null, fileSize = 0, mtime = 0, pricing = null, range = null, excludeIds = null, prompts = false,
  }) {
    this.range = range
    this.excludeIds = excludeIds
    this.pricing = pricing
    this.meta = freshMeta({ sessionId, parentSessionId, filePath, parentFilePath, fileSize, mtime })
    // Every typed prompt, whole: only for a search to read (see SessionsReader.prompts), as they run to megabytes
    if (prompts) this.meta.prompts = []
    // Per-stream state for stamping items with running totals; not part of meta.
    this.prevMessage = null
    this.tokenTotal = 0
    this.lastSeenTs = null
    this.modelId = null
    this.caveat = null // the latest local-command caveat, until the command it introduces is read
    this.commandUuids = new Set()
    this.seenUuids = new Set()
    this.typedCommands = new Map() // `${promptId} /name` -> the record of it as typed
    // msgId -> the usage bucket we've already folded into the totals, so later
    // snapshots of a streamed reply can contribute only their growth.
    this.appliedById = new Map()
    this.calls = [] // one per API call, holding its final usage, for repricing the cache
    this.advisor = new AdvisorUsage()
    this.cacheMisses = new CacheMisses() // fed every record, so kept across a branch's reset
    this.branchStarted = false
    this.requested = false // an API request was logged yet
    this.restated = false // a rewind or a compaction since the last request: the next one is logged whole
  }

  // Returns true if the item passes `this.range`.
  feed(obj) {
    const meta = this.meta
    const t = obj.type
    // A branch opens with its source's records copied over, each stamped `forkedFrom` — they show in it but count only in the source
    if (obj.forkedFrom?.sessionId) {
      meta.forkedFrom ??= obj.forkedFrom
      meta.forkedAt = Math.max(meta.forkedAt ?? 0, Date.parse(obj.timestamp) || 0)
    } else if (meta.forkedAt != null && !this.branchStarted) {
      this.branchStarted = true
      this.resetMetrics()
    }
    if (t === 'summary' && obj.summary) meta.summary = obj.summary
    if (t === 'ai-title' && obj.aiTitle) meta.aiTitle = obj.aiTitle
    if (t === 'custom-title' && obj.customTitle) meta.customTitle = obj.customTitle
    if (t === 'agent-name' && obj.agentName) meta.agentName = obj.agentName
    if (t === 'tag') meta.tag = obj.tag || null // last one wins; an empty tag clears it
    if (t === 'atis-latch' && obj.atis) meta.experiment = experimentId(obj.atis) // the server-side experiment the session runs in; blank outside one
    if (t === 'queue-operation' && obj.content?.includes('<scheduled-task')) meta.hasScheduledTask = true
    if (t === 'started' && obj.key && obj.agentId) meta.workflowAgents += 1 // workflow journal: one `started` record per agent() call
    if (t === 'attachment' && obj.attachment?.type === 'model') this.modelId = obj.attachment.identity?.modelId

    if (obj.cwd && !meta.project) meta.project = obj.cwd
    if (obj.gitBranch && !meta.gitBranch) meta.gitBranch = obj.gitBranch
    if (obj.entrypoint && !meta.entrypoint) meta.entrypoint = obj.entrypoint
    if (obj.version && !meta.version) meta.version = obj.version
    if (t === 'user' && meta.startedByHuman == null && !obj.isMeta && !obj.forkedFrom && (sentByHuman(obj) || !isCommand(obj))) meta.startedByHuman = sentByHuman(obj)

    // Untimestamped events (permission-mode, ai-title, last-prompt, …) inherit the previous timestamped event's ts; if none has been seen yet, fall back to file mtime — but don't let that mtime fallback extend session bounds (mtime can be much later than the real events, e.g. when the file is touched by an unrelated process).
    const parsed = obj.timestamp && Date.parse(obj.timestamp)
    const inherited = parsed > 0 ? parsed : this.lastSeenTs
    const ts = inherited ?? meta.mtime
    if (parsed > 0) this.lastSeenTs = parsed
    // A request logged whole, not as a diff on the one before (`base`), is a new process's first: past the session's own, a resume.
    // The same process logs one whole too after a rewind to the first prompt (a `last-prompt` with a zeroed leaf) and after a compaction.
    if ((t === 'last-prompt' && obj.leafUuid === ZERO_UUID) || obj.subtype === 'compact_boundary') this.restated = true
    const resumed = t === 'api-request' && !obj.base && this.requested && !this.restated
    if (t === 'api-request') {
      this.requested = true
      this.restated  = false
    }
    this.cacheMisses.see(obj)
    if (this.range && (ts < this.range.start || ts > this.range.end)) {
      // Nearest activity outside the period on either side — the view marks where the shown part picks up and where it goes on
      if (inherited != null && ts < this.range.start && ts > meta.continuesFrom) meta.continuesFrom = ts
      if (inherited != null && ts > this.range.end && (meta.continuesTo == null || ts < meta.continuesTo)) meta.continuesTo = ts
      // A reply streamed across the period start counts where it began — its lines in the period add only their growth
      const msg = obj.message
      if (ts < this.range.start && msg?.usage && msg.id) {
        this._growth(msg.id, usageOf(msg.usage))
        for (const call of AdvisorUsage.inReply(msg.id, msg.usage)) {
          this._growth(call.key, call.usage)
        }
      }
      return false
    }
    obj._ts = ts
    if (resumed) meta.resumes.push(ts)
    // A caveat is stamped as it's logged, after the command it introduces was typed — it still sorts ahead of it
    if (obj.parentUuid && obj.parentUuid === this.caveat?.uuid && ts < this.caveat._ts) this.caveat._ts = ts
    if (inherited != null) {
      if (meta.startedAt == null || inherited < meta.startedAt) meta.startedAt = inherited
      if (inherited > meta.lastActivityAt) meta.lastActivityAt = inherited
    }
    // Partial compaction re-logs records under their original uuids — count once, but keep the copy for the JSONL view
    if (obj.uuid) {
      if (this.seenUuids.has(obj.uuid)) {
        obj._relogged = true
        return true
      }
      this.seenUuids.add(obj.uuid)
    }
    // The summarizing call logs no usage, so until the next reply the context is what compaction left
    if (obj.subtype === 'compact_boundary' && obj.compactMetadata?.postTokens) {
      meta.lastContextTokens = obj.compactMetadata.postTokens
      meta.contextCompacted = true
    }

    // Standalone attachment entries are harness-injected context
    // (diagnostics, task_reminder, selected_lines_in_ide, etc.), except for a queued command.
    // Never input targets: they trail the prompt they ride with, which should carry the call's input.
    if (t === 'attachment') {
      obj.isMeta = true
      return true
    }
    if (t !== 'user' && t !== 'assistant') return true
    meta.messageCount += 1

    const last = meta.activityPeriods[meta.activityPeriods.length - 1]
    if (last && ts - last.end <= ACTIVITY_GAP_MS) {
      if (ts > last.end) last.end = ts
    } else {
      meta.activityPeriods.push({ start: ts, end: ts })
    }

    if (t === 'user') {
      // A skill run as a slash command has no Skill call — only its body record marks it. Other
      // companions (e.g. the "no visible output" nudge) hang off an assistant turn instead.
      if (obj.turnCompanion && !obj.sourceToolUseID && this.commandUuids.has(obj.parentUuid)) meta.skillCalls += 1
      this._feedUser(obj)
    } else if (t === 'assistant') {
      const msg = obj.message
      // Skip local error/limit notices (e.g. "limit reached") — not real model calls.
      if (!msg || msg.model === '<synthetic>') return true
      // The API echoes the bare id; a variant like claude-opus-5-5[1m] is named only in Claude Code's `model` attachment.
      // Display only — pricing keeps msg.model.
      const model = this.modelId?.replace(/\[.*\]$/, '') === msg.model ? this.modelId : msg.model
      if (model) {
        if (!meta.model) meta.model = model
        if (!meta.models.includes(model)) meta.models.push(model)
      }
      // Older CLIs log only `effort`; newer ones add `perTurnEffort` (sometimes null) for the level actually sent.
      const effort = obj.perTurnEffort ?? obj.effort
      if (effort && !meta.efforts.includes(effort)) meta.efforts.push(effort)
      // tool_use blocks stream across a reply's lines without repeating, so a plain per-line sum is exact.
      if (Array.isArray(msg.content)) {
        for (const b of msg.content) {
          if (b?.type !== 'tool_use') continue
          meta.toolCalls += 1
          if (b.name === 'Skill') meta.skillCalls += 1
        }
      }
      this._recordUsage(obj)
    }
    this.prevMessage = obj
    return true
  }

  // Forgets what the records so far added up to, but not the running totals the view stamps
  resetMetrics() {
    Object.assign(this.meta, freshMetrics())
    if (this.meta.prompts) this.meta.prompts = []
    this.lastSeenTs = null
    this.appliedById.clear()
    this.calls = []
    this.advisor = new AdvisorUsage()
  }

  // Capture the first user prompt / command for the session list.
  _feedUser(obj) {
    const meta = this.meta
    const text = extractText(obj.message?.content)
    if (text.startsWith('<command-name>') || text.startsWith('<command-message>')) {
      if (!meta.firstUserCommand) meta.firstUserCommand = commandLabel(text)
      if (obj.uuid) this.commandUuids.add(obj.uuid)
      obj.isMeta = true
      // Some commands (/compact) also log the text as typed, under the same promptId — the command shows it
      const typed = this.typedCommands.get(`${obj.promptId} ${text.match(/<command-name>(.*?)<\/command-name>/)?.[1]}`)
      if (typed && !typed._relogged) {
        typed._relogged = true
        meta.messageCount -= 1
      }
    } else if (text.startsWith('<local-command-stdout>')) {
      // stdout arrives as a separate message after the command-name entry
      if (meta.firstUserCommand) meta.firstUserCommand += '\n' + text
      obj.isMeta = true
    } else if (text.startsWith('<local-command-caveat>')) {
      // CLI-injected wrapper note, not real user content
      obj.isMeta = true
      this.caveat = obj
    } else if (text.startsWith('<scheduled-task')) {
      meta.hasScheduledTask = true
    } else if (text && !obj.isMeta && !obj.isCompactSummary) { // meta records (e.g. a slash-command skill's body) and compaction summaries aren't typed by the user
      if (obj.promptId && text.startsWith('/')) this.typedCommands.set(`${obj.promptId} ${text.split(/\s/)[0]}`, obj)
      if (!meta.firstUserPrompt) meta.firstUserPrompt = promptLabel(text)
      if (sentByHuman(obj) || obj.isSidechain) meta.prompts?.push(text) // a subagent's task is searched as its prompt
    }
  }

  // Stamp obj (and the turn that caused it) with per-item running token totals for the UI.
  // Input tokens attribute to the turn that *caused* the call (user prompt or tool_result) —
  // the model is billed for reading the preceding turn.
  _stampRunningTotals(obj, contextSize, output) {
    const inputTarget = this.prevMessage && this.prevMessage._tokenDelta == null ? this.prevMessage : obj
    this.tokenTotal += contextSize
    inputTarget._tokenDelta = (inputTarget._tokenDelta || 0) + contextSize
    inputTarget._tokenTotal = this.tokenTotal
    this.tokenTotal += output
    obj._tokenDelta = (obj._tokenDelta || 0) + output
    obj._tokenTotal = this.tokenTotal
  }

  // One assistant reply spans several jsonl lines sharing message.id, with output_tokens growing
  // toward its final value. Counting each line's *growth* lands the totals on that final value —
  // what ccusage bills. Ids in `excludeIds` (already counted in a resumed-from session) never aggregate.
  _recordUsage(obj) {
    const meta = this.meta
    const msg = obj.message
    const u = msg?.usage
    const msgId = msg?.id
    if (!u || !msgId) return
    const usage = usageOf(u)
    const model = msg.model || 'unknown'
    const fast = u.speed === 'fast'

    if (!meta.seenMessageIds.has(msgId)) {
      meta.seenMessageIds.add(msgId)
      this._stampRunningTotals(obj, usage.input + usage.cacheRead + usage.cacheCreation, usage.output)
    }
    if (this.excludeIds?.has(msgId)) return

    if (!this.appliedById.has(msgId)) { // first non-excluded line of this reply — record stream-stable metadata once
      // Timed by the record that sent it: a reply's first line can land minutes later, after the thinking
      const sentAt = this.prevMessage?.type === 'user' ? Math.min(this.prevMessage._ts, obj._ts) : obj._ts
      this.calls.push({ ts: sentAt, model, fast, usage, missed: this.cacheMisses.of(msgId) })
      meta.lastContextTokens = contextSize(u) // prompt size on this turn; last assistant message wins
      meta.contextCompacted = false
      if (u.service_tier) meta.serviceTier = u.service_tier
      if (this.pricing && this.pricing.priceFor(model) == null) meta.priceUnknown = true
      if (fast) {
        meta.speed = 'fast'
        // No known multiplier → fast cost can't be computed accurately; flag it.
        if (this.pricing && this.pricing.fastMultiplier(model) == null) meta.fastPricingUnknown = true
      } else if (u.speed && meta.speed !== 'fast') {
        meta.speed = u.speed // 'standard'; 'fast' once seen stays sticky
      }
      if (u.server_tool_use) {
        const webSearch = u.server_tool_use.web_search_requests || 0
        const webFetch  = u.server_tool_use.web_fetch_requests || 0
        meta.serverToolUse.webSearch += webSearch
        meta.serverToolUse.webFetch += webFetch
        if (obj._ts != null && (webSearch || webFetch)) meta.serverToolSamples.push({ end: obj._ts, webSearch, webFetch })
      }
    }
    this._addGrowth(obj, this._billedAs(model, usage), fast, this._growth(msgId, usage))
    for (const call of AdvisorUsage.inReply(msgId, u)) {
      call.model = this._billedAs(call.model, call.usage)
      const firstSeen = !this.appliedById.has(call.key)
      if (firstSeen && this.pricing && this.pricing.priceFor(call.model) == null) meta.priceUnknown = true
      const growth = this._growth(call.key, call.usage)
      this.advisor.add(call, growth, firstSeen)
      this._addGrowth(obj, call.model, call.fast, growth)
    }
  }

  // The id a call's tokens count under: its model's, or one of its own for a long prompt (see Pricing)
  _billedAs(model, usage) {
    return this.pricing?.billedAs(model, usage) ?? model
  }

  // Folds a line's growth into the totals and the cost samples
  _addGrowth(obj, model, fast, growth) {
    const meta = this.meta
    if (TOKEN_FIELDS.every(k => !growth[k])) return // a repeat line that added nothing
    // Fast and standard tokens price differently, so keep separate per-model buckets.
    const byModel = fast ? meta.tokensByModelFast : meta.tokensByModel
    addUsage(meta.tokens, growth)
    addUsage(byModel[model] ??= emptyBucket(), growth)
    const cost = this.pricing && obj._ts != null ? this.pricing.costForDelta(model, growth, { fast }) : null
    if (obj._ts != null) {
      const prevTs = this.prevMessage?._ts
      const tokens = growth.input + growth.output + growth.cacheRead + growth.cacheCreation
      meta.costSamples.push({ start: prevTs != null && prevTs < obj._ts ? prevTs : obj._ts, end: obj._ts, cost: cost || 0, tokens, usage: { ...growth } })
    }
  }

  // Folds a line's usage into what its reply has applied so far and returns the growth.
  // Never negative: a rewind can repeat a line with its usage zeroed, but those tokens were still billed.
  _growth(msgId, usage) {
    const applied = this.appliedById.get(msgId)
    if (!applied) {
      this.appliedById.set(msgId, usage)
      return usage
    }
    const growth = Object.fromEntries(TOKEN_FIELDS.map(k => [k, Math.max(0, usage[k] - applied[k])]))
    addUsage(applied, growth)
    return growth
  }

  finalize(mtimeFallback) {
    const meta = this.meta
    if (meta.startedAt == null) meta.startedAt = mtimeFallback
    if (meta.lastActivityAt == null) meta.lastActivityAt = mtimeFallback
    // A part with no reply (e.g. only a /compact) names its model only in the `model` attachment
    if (!meta.models.length && this.modelId) {
      meta.model = this.modelId
      meta.models.push(this.modelId)
    }
    meta.source = classifySource(meta)
    meta.activeMs = meta.activityPeriods.reduce((sum, p) => sum + Math.max(0, p.end - p.start), 0)
    const t = meta.tokens
    meta.totalTokens = t.input + t.output + t.cacheRead + t.cacheCreation
    const cacheDenom = t.cacheRead + t.cacheCreation
    meta.cacheHitRatio = cacheDenom > 0 ? t.cacheRead / cacheDenom : null
    const costOf = (opts, part = b => b) => !this.pricing ? 0
      : (this.pricing.costUSD(pickParts(meta.tokensByModel, part), opts) || 0)
        + (this.pricing.costUSD(pickParts(meta.tokensByModelFast, part), { ...opts, fast: true }) || 0)
    meta.cost = costOf({})
    meta.costByType = Object.fromEntries(Object.entries(COST_PARTS).map(([type, part]) => [type, costOf({}, part)]))
    // What the session would have cost had every call used one cache TTL, or no cache
    const prompt = this.pricing ? promptCosts(this.calls, this.pricing) : null
    const fixed = meta.costByType.output + this.advisor.promptCost(this.pricing)
    meta.cacheCosts = prompt && Object.fromEntries(Object.entries(prompt).map(([p, c]) => [p, fixed + c]))
    meta.cacheMisses = this.pricing ? missesCost(this.calls, this.pricing) : null
    meta.advisor = this.advisor.summary(this.pricing) // also in the totals above
    return meta
  }
}

