import { blockView, groupTitle, humanize, isCounted, parseCommand } from './labels.js'
import { USER_ATTACHMENTS } from '../../../shared/attachments.js'
import { countTokens } from '../../../shared/tokenizer/claudeTokenizer.js'
import { contextSize, advisorIterations } from '../../../shared/usage.js'

// Pure transcript model, shared by ConversationView (rendering) and MarkdownSession (agent
// payload): raw session items → turns (flatten) → row groups (groupTurns) → per-group stats.

// The user's own prompt, typed while Claude was working and recorded nowhere else — so it renders as
// a real user turn. Harness- and agent-queued ones (task notifications, peer messages) stay attachments.
const queuedPrompt = it => {
  return it.type === 'attachment' && it.attachment?.type === 'queued_command'
    && it.attachment.commandMode === 'prompt' && (it.attachment.origin?.kind ?? 'human') === 'human'
    && it.attachment.prompt?.trim() ? it.attachment.prompt : null
}

// Whether a record's Claude Code `version` is `min` or newer
const since = (version, min) => {
  const v = (version ?? '').split('.').map(Number)
  const m = min.split('.').map(Number)
  const i = m.findIndex((n, j) => v[j] !== n)
  return i === -1 || v[i] > m[i]
}

// Since 2.1.260 every attachment the model reads is logged with its `rendered` text — one without it never reached the context
const logsRendered = version => since(version, '2.1.260')

// Since 2.1.300 the transcript logs what the loop's requests sent (system prompt, tools, memory files) —
// the first older version among `items`, whose part of the session has no System rows
export const unloggedRequestsVersion = items => items.find(it => it.version && !since(it.version, '2.1.300'))?.version ?? null

// What Claude Code tells Claude itself — hook feedback, reminders, mode switches, harness and agent messages.
// Every other system attachment, including types added later, is session bookkeeping and stays folded.
const DIRECTIVES = new Set([
  'hook_additional_context', 'hook_blocking_error', 'hook_stopped_continuation', 'queued_command',
  'silent_turn_reminder', 'read_truncation_notice', 'max_turns_reached',
  'plan_mode', 'plan_mode_exit', 'auto_mode_exit', 'ultra_effort_enter', 'ultra_effort_exit',
])
const isDirective = att => DIRECTIVES.has(att?.type) || (att?.type === 'hook_success' && /\S/.test(att.content ?? ''))

// Who a message or attachment record is from: You (`user`), Claude (`assistant`) or Claude Code itself (`system`)
function speaker(it, blocks = []) {
  if (it.type === 'attachment') return USER_ATTACHMENTS.has(it.attachment.type) ? 'user' : 'system'
  // What Claude Code writes in the model's name — an API error, or "No response requested." closing a turn a hook stopped
  if (it.type === 'assistant') return it.message?.model === '<synthetic>' ? 'system' : 'assistant'
  // Meta user records are Claude Code's own prompts (caveats, nudges, command output) — except the slash command itself
  return it.isMeta && !blocks.some(b => parseCommand(b.text)?.name) ? 'system' : 'user'
}

// Fields every record carries — what's left of a system record is its own payload
const ENVELOPE = new Set(['type', 'subtype', 'level', 'content', 'uuid', 'parentUuid', 'logicalParentUuid', 'isSidechain', 'isMeta', 'userType', 'entrypoint', 'cwd', 'sessionId', 'session_id', 'version', 'gitBranch', 'slug', 'timestamp'])

// The CLI's inline notices: the text it printed, else its payload. Only warnings and errors keep a `level` —
// a failed hook counts as one whatever level the CLI logged. Routine ones fold; a recap is written for the user.
function systemNote(it) {
  if (it.subtype === 'turn_duration') return null // the CLI's own timing; cycleDurations derives it from the turns
  const title   = humanize(String(it.subtype)).replace(/^Api\b/, 'API')
  const payload = Object.fromEntries(Object.entries(it).filter(([k]) => !ENVELOPE.has(k)))
  const body    = it.content || (Object.keys(payload).length ? JSON.stringify(payload, null, 2) : null)
  const level   = it.hookErrors?.length ? 'warning' : ['warning', 'error'].includes(it.level) ? it.level : null
  return { title, body, level, subtype: it.subtype, folded: !level && it.subtype !== 'away_summary' }
}

const changed = (state, key, value) => { const prev = state[key]; state[key] = value; return prev && prev !== value }

// Claude Code re-logs permission mode, cwd and artifacts over and over — note only an actual change
function stateNote(it, state) {
  if (it.type === 'permission-mode') {
    return changed(state, 'mode', it.permissionMode) ? { title: `Permission mode → ${it.permissionMode}`, kind: 'mode', mode: it.permissionMode, folded: false } : null
  }
  if ((it.type === 'user' || it.type === 'assistant') && it.cwd) {
    return changed(state, 'cwd', it.cwd) ? { title: `Working directory → ${it.cwd}` } : null
  }
  if (it.type === 'frame-link' && it.frameUrl && !state.artifacts.has(it.frameUrl)) {
    state.artifacts.add(it.frameUrl)
    return { title: `Artifact: ${it.title || it.frameUrl}`, url: it.frameUrl }
  }
  return null
}

const elapsed = (from, to) => from != null && to != null ? to - from : undefined

const metaTurn = (it, role, blocks, uuid = it.uuid) => ({
  uuid,
  role,
  ts: it.timestamp ? Date.parse(it.timestamp) : null,
  model: null, usage: null, tokenDelta: null, tokenTotal: null,
  blocks
})
// `folded`: routine bookkeeping, tucked behind its row's summary — only warnings and errors show unless a note says otherwise
const noteTurn = (it, note, uuid) => metaTurn(it, 'system', [{ type: 'system', folded: !note.level, ...note }], uuid)

// `instructions` are the system prompts, tools and memory files read off the API requests (readSession's
// separate { loop, side } lists) — not transcript items, merged in by timestamp. `compacts` are /compact's
// summarizing calls, for the divider each precedes; `mcp` the MCP servers each turn's request had.
export function flatten(items, { loop = [], side = [], compacts = [], mcp = [] } = {}) {
  const summarizing = [...compacts]
  const turns = []
  const results = {}
  const resultTs = {}
  const companions = {}
  const advisorCalls = {}
  const compactions = {}
  const state = { mode: null, cwd: null, artifacts: new Set() }
  const byUuid = new Map(items.map(it => [it.uuid, it]))
  // Newer CLIs log context attachments between a boundary and its summary — walk up past them
  const boundaryOf = it => {
    let p = it.parentUuid
    while (byUuid.get(p)?.type === 'attachment') p = byUuid.get(p).parentUuid
    return p ?? it.uuid
  }
  const firstChild = new Map()
  const promptTs = [] // when the latest prompt of each number was typed
  let lastPrompt = 0
  let lastTs = null
  for (let it of items) {
    if (it._relogged) continue // the original (or the command it typed) already shows
    const key = !it.isSidechain && it.parentUuid
    if (key && !firstChild.has(key)) firstChild.set(key, it)
    const sibling = key && firstChild.get(key)
    const ts = it.timestamp ? Date.parse(it.timestamp) : null
    const prevTs = lastTs
    if (ts != null) lastTs = ts
    if (it._listed) continue // an attachment the request's System items already list
    // Rendered just before the record carrying the change, under its own key (state records have no uuid)
    const change = stateNote(it, state)
    if (change) turns.push(noteTurn(it, change, `state-${turns.length}`))
    // The summary is parented to its boundary but timestamped just before it — either order joins one `compact` turn
    if (it.subtype === 'compact_boundary' || it.isCompactSummary) {
      const key = it.isCompactSummary ? boundaryOf(it) : it.uuid
      let turn = compactions[key]
      if (!turn) turns.push(turn = compactions[key] = metaTurn(it, 'compact', [{ type: 'compact' }]))
      if (it.isCompactSummary) {
        turn.blocks[0].summary = messageText(it)
        turn.tokenDelta = it._tokenDelta ?? null
        turn.tokenTotal = it._tokenTotal ?? null
      } else {
        turn.blocks[0].trigger = it.compactMetadata?.trigger
        turn.blocks[0].preTokens = it.compactMetadata?.preTokens
        while (summarizing[0]?.timestamp <= it.timestamp) turn.blocks[0].summarizing = summarizing.shift().usage
      }
      continue
    }
    // Newer CLIs log local commands (/branch, /context, …) as system records; tagless ones (SDK's bare `/exit`) stay notes
    const cmd = it.type === 'system' && it.subtype === 'local_command' && parseCommand(it.content)
    if (cmd) {
      if (!cmd.name && !cmd.stdout) continue
      it = { ...it, type: 'user', isMeta: true, message: { role: 'user', content: it.content } }
    } else if (it.type === 'system') {
      const note = systemNote(it)
      if (note) turns.push(noteTurn(it, note))
      continue
    }
    const queued = queuedPrompt(it)
    if (queued) {
      turns.push({
        uuid: it.uuid,
        role: 'user',
        queued: true,
        ts: it.timestamp ? Date.parse(it.timestamp) : null,
        model: null, msgId: null, usage: null,
        tokenDelta: it._tokenDelta ?? null,
        tokenTotal: it._tokenTotal ?? null,
        blocks: [{ type: 'text', text: queued }]
      })
      continue
    }
    if (it.type === 'attachment' && it.attachment) {
      // Echoes the StructuredOutput call's input verbatim — the reply already shows it.
      if (it.attachment.type === 'structured_output' && it.attachment.toolUseID) continue
      const block = { type: 'attachment', attachment: it.attachment, rendered: it.rendered, folded: !isDirective(it.attachment), unsent: !it.rendered && logsRendered(it.version) }
      const role = speaker(it)
      const last = turns[turns.length - 1]
      // Coalesce consecutive attachments of one side into one meta turn; a directive keeps its own.
      // Never merge into a real user/assistant turn — that would pull tool_result
      // turns out of their tool-group bucket and render them as user bubbles.
      if (last && isContextTurn(last) && last.role === role && block.folded) {
        last.blocks.push(block)
        if (it._tokenDelta != null) last.tokenDelta = (last.tokenDelta ?? 0) + it._tokenDelta
        if (it._tokenTotal != null) last.tokenTotal = it._tokenTotal
      } else {
        turns.push({ ...metaTurn(it, role, [block]), tokenDelta: it._tokenDelta ?? null, tokenTotal: it._tokenTotal ?? null })
      }
      continue
    }
    // Workflow journal records (subagents/workflows/<wf>/journal.jsonl): each `result` carries an
    // agent's return value — render it as an assistant turn; `started` markers have no content and
    // fall through to the skip below.
    if (it.type === 'result' && it.key && it.agentId) {
      const text = typeof it.result === 'string' ? it.result : '```json\n' + JSON.stringify(it.result, null, 2) + '\n```'
      turns.push({
        uuid: `wf-${it.agentId}`,
        role: 'assistant',
        ts: null,
        model: null, usage: null, tokenDelta: null, tokenTotal: null,
        blocks: [{ type: 'text', text: `**agent ${it.agentId}**\n\n${text}` }]
      })
      continue
    }
    // Since Claude Code 2.1.263 a skill's body is its own meta user record pointing at the Skill
    // call that launched it — fold it into that call's result instead of a floating note.
    if (it.turnCompanion && it.sourceToolUseID) {
      companions[it.sourceToolUseID] = messageText(it)
      continue
    }
    // A skill run as a slash command has no Skill call — its body folds into the command turn it follows, listed on top as its context.
    // Other companions (e.g. the "no visible output" nudge after an assistant turn) stay meta notes.
    const command = it.turnCompanion && turns.findLast(t => t.uuid === it.parentUuid)
    const name = command && command.blocks.map(b => parseCommand(b.text)?.name).find(Boolean)?.replace(/^\//, '')
    if (name) {
      command.blocks.unshift({ type: 'skill', name, text: messageText(it) })
      continue
    }
    if (it.type !== 'user' && it.type !== 'assistant') continue
    const msg = it.message || {}
    // A thinking record is logged once the thinking ends, so it ran since the previous record
    const blocks = collapseRedactedThinking(normalizeContent(msg.content))
      .map(b => b.type === 'thinking' && !b.redacted ? { ...b, duration: elapsed(prevTs, ts) } : b)
      .filter(b => !(b.type === 'server_tool_use' && b.name === 'advisor')) // its result's row shows the call
      .map(b => b.type === 'advisor_tool_result' ? { ...b, run: advisorRun(msg, advisorCalls) } : b)
    if (blocks.length === 0) continue
    // Anthropic's API has no `tool` role — tool_result blocks ride inside user messages.
    // Re-tag those turns as `tool` so they group with the assistant's tool calls, not the user.
    const role = it.type === 'user' && blocks.every(b => b.type === 'tool_result') ? 'tool' : speaker(it, blocks)
    // System speaking in Claude's name is its notice, not a reply
    if (it.type === 'assistant' && role === 'system') {
      turns.push(noteTurn(it, { title: messageText(it), level: it.isApiErrorMessage ? 'error' : null }))
      continue
    }
    for (const b of blocks) {
      if (b.type === 'tool_result' && b.tool_use_id) { results[b.tool_use_id] = b; resultTs[b.tool_use_id] = ts }
    }
    // A rewind appends the prompt under the record it rewound to, beside that record's earlier child — or, back to the start,
    // continues the chain but restarts Claude Code's prompt count. `since` is null when the dropped part began before the period.
    let rewind = role === 'user' && sibling && sibling.uuid !== it.uuid ? { since: Date.parse(sibling.timestamp) } : null
    const n = role === 'user' && it.origin?.kind === 'human' && it.turnPosition?.promptIndex
    if (n > 0) {
      if (!rewind && n <= lastPrompt) rewind = { since: promptTs[n] ?? null }
      lastPrompt = n
      promptTs[n] = ts
    }
    turns.push({
      uuid: it.uuid,
      role,
      // System prompting Claude itself (e.g. "Continue from where you left off.") — companions only annotate the turn before
      prompt: role === 'system' && !it.turnCompanion,
      rewind,
      ts: it.timestamp ? Date.parse(it.timestamp) : null,
      model: msg.model || null,
      effort: it.perTurnEffort ?? it.effort ?? null, // older CLIs log only `effort`
      msgId: msg.id || null,
      usage: msg.usage || null,
      tokenDelta: it._tokenDelta ?? null,
      tokenTotal: it._tokenTotal ?? null,
      blocks
    })
  }
  // A result whose call lies outside the loaded period (e.g. before midnight) has nothing to merge into — it stays its own row.
  const calls = new Set(turns.flatMap(t => t.blocks.filter(b => b.type === 'tool_use').map(b => b.id)))
  // An answer in the form an SDK app asked for is Claude's reply, given through a tool call whose result only confirms it
  const answered = b => b.name === 'StructuredOutput' && !results[b.id]?.is_error
  for (const t of turns) {
    t.blocks = t.blocks
      .map(b => b.type !== 'tool_use' ? b : answered(b) ? { type: 'structured_output', data: b.input }
        : { ...b, result: withCompanion(results[b.id], companions[b.id]), duration: elapsed(t.ts, resultTs[b.id]) })
      .filter(b => !(b.type === 'tool_result' && calls.has(b.tool_use_id)))
  }
  const out = turns.filter(t => t.blocks.length > 0)
  // What a prompt's request sends is logged around the prompt, the clock deciding which side: it all leads the prompt,
  // backdated so `out` stays in time order. Before another prompt, with no reply between, it's a resumed session's, for that one.
  for (let i = 0; i < out.length; i++) {
    const prompt = out[i]
    if (prompt.role !== 'user' || isContextTurn(prompt)) continue
    let next = i + 1
    while (next < out.length && !isConversation(out[next])) next++
    if (out[next]?.role === 'user') continue
    for (let j = i + 1; j < out.length && isContextTurn(out[j]); j++) {
      if (out[j].role === 'system') {
        const [context] = out.splice(j, 1)
        out.splice(i++, 0, { ...context, ts: prompt.ts })
      }
    }
  }
  const slot = turn => {
    const i = out.findIndex(t => t.ts != null && t.ts > turn.ts)
    i === -1 ? out.push(turn) : out.splice(i, 0, turn)
  }
  // Each side request's first-seen instructions form a Proxy turn, slotted backdated 500ms above what it answered
  for (const [ts, list] of Object.entries(Object.groupBy(side, it => it.timestamp))) {
    const blocks = list.map(it => ({ type: 'instruction', it }))
    slot({ ...metaTurn({ timestamp: ts }, 'instruction', blocks, `instructions-${ts}`), ts: Date.parse(ts) - 500 })
  }
  // What a prompt's request sent (or offered) shows above the prompt; a mid-turn request's, below the tool work it followed
  const abovePrompt = turn => {
    const i = out.findLastIndex(t => t.ts != null && t.ts <= turn.ts && isConversation(t))
    out[i]?.role === 'user' ? out.splice(i, 0, turn) : slot(turn)
  }
  // The MCP servers a request had lead what it sent: they connected as its process started
  for (const turn of mcp) {
    abovePrompt(metaTurn({ timestamp: turn.startedAt }, 'system', [{ type: 'mcp', turn }], `mcp-${turn.startedAt}`))
  }
  // What the loop's requests first sent is System's to Claude, in request order (system → tools → messages).
  // A prompt's own request sent it ahead of the prompt (memory files lead its message), so it shows above it.
  for (const [ts, list] of Object.entries(Object.groupBy(loop, it => it.timestamp))) {
    abovePrompt(metaTurn({ timestamp: ts }, 'system', list.map(it => ({ type: 'instruction', it })), `prompt-${ts}`))
  }
  return out
}

// The conversation's current model: what the last user message was answered with.
export const currentModel = turns => turns.findLast(t => t.model && t.model !== '<synthetic>')?.model

// Models with a 200k context window, mirroring Claude Code's own registry. Every model since
// Opus 4.7 ships a 1M window, so anything not listed here (a future model) counts as 1M.
const SMALL_CONTEXT = new Set([
  'claude-3-opus', 'claude-3-sonnet', 'claude-3-haiku', 'claude-3-5-sonnet', 'claude-3-5-haiku', 'claude-3-7-sonnet',
  'claude-haiku-4-5',
  'claude-opus-4', 'claude-opus-4-1', 'claude-opus-4-5', 'claude-opus-4-6',
  'claude-sonnet-4', 'claude-sonnet-4-5', 'claude-sonnet-4-6',
])
export function contextWindow(models = []) {
  const is200k = model => SMALL_CONTEXT.has(model.replace(/[-@]\d{8}.*$/, ''))
  return models.some(m => m && !is200k(m)) ? 1_000_000 : 200_000
}

// Most models persist reasoning signature-only (billed output tokens, no plaintext in the
// transcript). Those blocks still mark that the model thought, so keep one `redacted` block
// per consecutive run instead of repeating an identical row.
function collapseRedactedThinking(blocks) {
  const out = []
  for (const b of blocks) {
    if (!(b.type === 'thinking' && !b.thinking?.trim())) { out.push(b); continue }
    const last = out[out.length - 1]
    if (last?.redacted) last.redacted++
    else out.push({ type: 'thinking', redacted: 1 })
  }
  return out
}

// The advisor's model and tokens are logged only in its reply's usage iterations: the k-th advisor_message for the k-th result
function advisorRun(msg, seen) {
  const k = seen[msg.id] = (seen[msg.id] ?? -1) + 1
  return msg.usage && advisorIterations(msg.usage)[k]
}

export const contentText = content => normalizeContent(content).filter(b => b.type === 'text').map(b => b.text).join('\n')

const messageText = it => contentText(it.message?.content)

const withCompanion = (result, text) => text
  ? { ...(result ?? { type: 'tool_result' }), content: [...normalizeContent(result?.content), { type: 'text', text }] }
  : result

function normalizeContent(content) {
  if (typeof content === 'string') return [{ type: 'text', text: content }]
  if (!Array.isArray(content)) return []
  return content.map(b => (typeof b === 'string' ? { type: 'text', text: b } : b))
}

// Injected context is a turn whose blocks are all attachments (the "N attachments" payload) — directives show as messages instead.
export const isContextTurn = t => t.blocks.every(b => b.type === 'attachment' && b.folded)

// What Claude says to the user: its text, or its answer in the form an SDK app asked for
export const isReply = b => b.type === 'text' || b.type === 'structured_output'

const isConversation = t => ['user', 'assistant', 'tool'].includes(t.role) && !isContextTurn(t)

export const blockTokens = b => b.type === 'instruction' ? countTokens(b.it.content) : isCounted(b) ? countTokens(blockView(b).body) : 0

const STRIP_GROUPS = { 'System Prompt': 'prompt', 'System Tools': 'tools', 'MCP Tools': 'tools', 'Deferred Tools': 'tools', 'MCP Instructions': 'mcp', Skills: 'listings', 'Agent Types': 'listings' }
const ATTACHMENT_GROUPS = { output_style: 'prompt', output_style_instructions: 'prompt', deferred_tools_delta: 'tools', mcp_instructions_delta: 'mcp', instructions: 'memory', nested_memory: 'memory', skill_listing: 'listings', agent_listing_delta: 'listings' }

export const groupOf = b => {
  if (b.type === 'mcp') return 'mcp'
  if (b.type === 'attachment') return ATTACHMENT_GROUPS[b.attachment.type] ?? 'context'
  if (b.it.inPrompt) return 'prompt'
  return STRIP_GROUPS[b.it.file_path] ?? (b.it.name ? 'memory' : 'context') // only memory files carry a `name`
}

// In request order (system → tools → messages)
const GROUP_ORDER = ['prompt', 'tools', 'mcp', 'memory', 'listings', 'context']

// What a System row lists — the requests' strips, MCP servers and counted context — folded by what each one is.
// Attachments the model never read stay in the row's own fold unless the session's context is there to take them.
export function systemGroups(turns) {
  const blocks = turns.flatMap(t => t.blocks)
  const rows   = Object.groupBy(blocks.filter(b => b.type === 'instruction' || b.type === 'mcp' || (b.folded && isCounted(b))), groupOf)
  rows.context?.push(...blocks.filter(b => b.type === 'attachment' && b.folded && !isCounted(b)))
  rows.prompt?.sort((a, b) => (a.type === 'attachment') - (b.type === 'attachment')) // the prompt leads its output style, logged ahead of it
  return GROUP_ORDER.filter(key => rows[key]).map(key => ({
    key,
    blocks: rows[key],
    title: groupTitle(key, rows[key]),
    tokens: rows[key].reduce((sum, b) => sum + blockTokens(b), 0),
  }))
}

// The servers of a row's MCP blocks, each once, as the last block has it: a later block updates an earlier one's
export const latestServers = turns => [...new Map(turns.flatMap(t => t.servers).map(s => [s.name, s])).values()]

// An MCP group's parts: its servers' turns, each server's instructions by name, and the rest — a listing
// naming a server the group doesn't have stays a row of its own, whole, since it can't sit under its server.
export function mcpGroupParts(blocks) {
  const turns    = blocks.filter(b => b.type === 'mcp').map(b => b.turn)
  const names    = new Set(turns.flatMap(t => t.servers.map(s => s.name)))
  const listings = blocks.filter(b => b.type !== 'mcp').map(block => ({ block, sections: block.it?.items ?? blockView(block).items ?? [] }))
  const nests    = ({ sections }) => sections.length > 0 && sections.every(s => names.has(s.name))
  return {
    turns,
    instructions: new Map(listings.filter(nests).flatMap(l => l.sections.map(s => [s.name, s.content]))),
    rest: listings.filter(l => !nests(l)).map(l => l.block),
  }
}

// The index of the conversation row `at` (its first turn's uuid) among `groups`; -1 for none
export const rowIndex = (groups, at) => groups.findIndex(g => g.turns[0].uuid === at)

export function groupTurns(turns) {
  const groups = []
  let cycle = null  // open assistant card, closed by its next text message
  let pending = []  // held user context turns, claimed by the next group
  const flush = () => { if (cycle) { groups.push(cycle); cycle = null } }
  for (const t of turns) {
    if (t.role === 'system' && (!cycle || t.prompt)) {
      flush()
      if (groups.at(-1)?.kind === 'system') groups.at(-1).turns.push(t)
      else groups.push({ kind: 'system', turns: [t] })
    } else if (isContextTurn(t) && !cycle) {
      // The user's context belongs to their message (shown as a summary in its header): fold it into
      // the one just above, or hold it for the next one — IDE selections land *before* their message.
      const above = groups.findLast(g => g.kind !== 'system')
      if (above?.kind === 'user') above.turns.push(t)
      else pending.push(t)
    } else if (t.role === 'instruction' || t.role === 'compact') {
      flush()
      groups.push({ kind: t.role, turns: [t] })
    } else if (t.role === 'user') {
      flush()
      groups.push({ kind: 'user', turns: [...pending, t] })
      pending = []
    } else {
      // Tool calls/results, thinking and what Claude Code injects mid-cycle accumulate into an assistant
      // card that closes at its next reply, so each message groups with its tool work.
      cycle ??= { kind: 'assistant', turns: pending.splice(0) }
      cycle.turns.push(t)
      if (t.role === 'assistant' && t.blocks.some(isReply)) flush()
    }
  }
  flush()
  if (pending.length) groups.push({ kind: 'user', turns: pending }) // unclaimed context renders plainly
  return groups
}

// The conversation's filter, and what it counts a turn of the row `g` as: System's turns are `system` even mid-cycle inside a Claude card
export const FILTERS = [
  { value: 'user', label: 'User messages' },
  { value: 'assistant', label: 'Claude messages' },
  { value: 'system', label: 'System & memory files' },
  { value: 'other', label: 'Everything else' },
]
const CATEGORY = { compact: 'system', instruction: 'other' }
export const turnCategory = (g, t) => CATEGORY[g.kind] ?? (t.role === 'system' ? 'system' : g.kind)

// Response time per assistant cycle: from the previous row's last event to the cycle's last one.
export function cycleDurations(groups) {
  let prevEnd = null
  return groups.map(g => {
    const tss = g.turns.map(t => t.ts).filter(ts => ts != null)
    const end = tss.length ? tss[tss.length - 1] : null
    const duration = g.kind === 'assistant' && end != null && prevEnd != null ? end - prevEnd : null
    if (end != null && g.kind !== 'instruction') prevEnd = end // a mid-cycle Proxy block isn't where the response began
    return duration
  })
}

// The session's context size. Right after a compaction it's Claude Code's postTokens, which counts only the messages kept,
// not the system prompt, tools and memory files every request resends — so it adds the first System row's estimate.
export function contextTokens(meta, { loop = [] } = {}) {
  if (!meta.contextCompacted) return meta.lastContextTokens
  const first = loop.filter(s => s.timestamp === loop[0].timestamp)
  return meta.lastContextTokens + first.reduce((a, s) => a + countTokens(s.content), 0)
}

// A branch (/branch, --fork-session) opens with the source's records copied over, up to `forkedAt` —
// returns the source session and the index of the first group after them (groups.length when none yet).
// The copies don't count as earlier activity, so the period holding the branch's start has no `continuesFrom`.
export function branchPoint(groups, forkedFrom, forkedAt, continuesFrom) {
  if (!forkedFrom || continuesFrom != null) return null
  const i = groups.findIndex(g => g.turns.some(t => t.ts > forkedAt))
  return { from: forkedFrom.sessionId, index: i === -1 ? groups.length : i }
}

// One timeline point per group with usage: `+delta / total`. The delta is derived from
// consecutive running totals (not the stamped per-turn deltas) so the numbers always
// telescope — flatten drops turns whose blocks get absorbed elsewhere (e.g. tool_results
// merged into their tool_use), and their stamped deltas would otherwise go missing.
export function tokenPoints(groups) {
  let prev = 0
  return groups.map(g => {
    const turns = g.turns
    let total = null, ctx = null
    // Split lines of one reply repeat its message id with cumulative usage snapshots,
    // so dedupe by id (last snapshot wins) before summing the group's API calls.
    const byMsg = new Map()
    for (const t of turns) {
      if (t.tokenTotal != null) total = t.tokenTotal
      const u = t.usage
      if (u) {
        ctx = contextSize(u)
        byMsg.set(t.msgId ?? t.uuid, u)
      }
    }
    let usage = null
    for (const u of byMsg.values()) {
      usage ??= { input: 0, output: 0, cacheRead: 0, cacheCreation: 0, cacheCreation5m: 0, cacheCreation1h: 0 }
      usage.input += u.input_tokens || 0
      usage.output += u.output_tokens || 0
      usage.cacheRead += u.cache_read_input_tokens || 0
      usage.cacheCreation += u.cache_creation_input_tokens || 0
      usage.cacheCreation5m += u.cache_creation?.ephemeral_5m_input_tokens || 0
      usage.cacheCreation1h += u.cache_creation?.ephemeral_1h_input_tokens || 0
    }
    // The total only grows, so one that doesn't advance is a stamp displaced by the timestamp sort —
    // skip it instead of drawing a backwards jump; its tokens surface in the next group's delta.
    if (total == null || total <= prev) return null
    const delta = total - prev
    prev = total
    // The API attaches `usage` only to assistant replies, but for a user turn the delta *is* its
    // context size: input tokens are stamped onto whichever turn preceded the call that read them
    // (see SessionParser#_stampRunningTotals).
    if (ctx == null && g.kind !== 'assistant') ctx = delta
    const ts = turns.find(t => t.ts != null)?.ts ?? null
    return { delta, total, ts, ctx, usage, role: g.kind }
  })
}
