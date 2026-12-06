import { format } from 'date-fns'
import { fmtDuration, fmtNum, fmtUSD, fmtCompact, fmtToolCalls, plural } from '../utils/formatting.js'
import { countTokens } from '../../shared/tokenizer/claudeTokenizer.js'
import { contextSize } from '../../shared/usage.js'
import { flatten, groupTurns, branchPoint, currentModel, contextWindow } from './view/transcript.js'
import { compactedTokens, contextParts, figuresAt } from './context/contextParts.js'
import { sessionEvents } from './events/sessionEvents.js'
import { toolSummary, advisorTitle, parseCommand, isClearTurn, instructionTitle, compactTitle, rewindTitle, attachmentView, hasText, safeJson, SIDE_NOTE } from './view/labels.js'
import { fenced } from '../utils/textBlock.js'
import { cacheAdvice, missLoss, missCount, notAdditive, CACHE_LABELS } from '../utils/cacheAdvice.js'

export const MAX_LINES = 10
export const MAX_LINE_CHARS = 200

function truncateLine(line) {
  if (line.length <= MAX_LINE_CHARS) return line
  return line.slice(0, MAX_LINE_CHARS) + ` …(${line.length - MAX_LINE_CHARS} chars truncated)`
}

function truncate(text) {
  const lines = String(text ?? '').split('\n').map(truncateLine)
  if (lines.length <= MAX_LINES) return lines.join('\n')
  return lines.slice(0, MAX_LINES).join('\n') + `\n--- ${lines.length - MAX_LINES} lines truncated ---`
}

const asText = text => String(text ?? '')

// The session's own copies of the tags framing it would end the frame early
const escapeFrame = text => text.replace(/<(\/?)(summary|transcript)\b/gi, '&lt;$1$2')

function resultText(r) {
  const parts = Array.isArray(r?.content) ? r.content : [r?.content]
  return parts.map(p => typeof p === 'string' ? p : (p?.text ?? JSON.stringify(p))).join('\n')
}

// The view's `~ 12k` badge: the full size of what the truncated text stands for
function size(text) {
  const n = countTokens(text)
  return n > 0 ? ` (~${fmtCompact(n)} tokens)` : ''
}
const took = ms => ms >= 1000 ? ` · ${fmtDuration(ms)}` : ''

// A listing's entries by name and size, in place of its text cut off after the first few
function renderItems({ intro, items, outro }, fence) {
  const list = items.map(i => `- ${instructionTitle(i)}${size(i.content)}`).join('\n')
  return [intro && fence(intro), list, outro && fence(outro)].filter(Boolean).join('\n')
}

function renderCommand(cmd, fence) {
  if (!cmd.name && !cmd.stdout) return null // only the caveat Claude Code puts before a command's output
  const line = cmd.name ? `Command: \`${cmd.name}${cmd.args ? ` ${cmd.args}` : ''}\`` : 'Command output:'
  return cmd.stdout ? `${line}\n${fence(cmd.stdout)}` : line
}

// `model`: the conversation's, for naming a side request's own model
function renderBlock(b, model, cut) {
  const fence = (text, lang = '') => fenced(cut(text), lang)
  if (b.type === 'text') {
    const cmd = parseCommand(b.text)
    return cmd ? renderCommand(cmd, fence) : cut(b.text || '')
  }
  if (b.type === 'structured_output') return `StructuredOutput:\n${fence(JSON.stringify(b.data, null, 2), 'json')}`
  if (b.type === 'thinking') return b.redacted ? `_Thinking (encrypted${b.redacted > 1 ? ` · ${b.redacted}` : ''})_` : `Thinking${took(b.duration)}:\n${fence(b.thinking)}`
  if (b.type === 'tool_use') {
    const tail = b.result ? `\n${b.result.is_error ? 'error' : 'result'}:\n${fence(resultText(b.result))}` : ''
    const title = toolSummary(b.name, b.input)
    return `[${title}${took(b.duration)}]\n${fence(JSON.stringify(b.input, null, 2), 'json')}${tail}`
  }
  if (b.type === 'advisor_tool_result') return `_${advisorTitle(b)}_\n${fence(safeJson(b.content), 'json')}`
  if (b.type === 'tool_result') return `${b.is_error ? 'error' : 'result'}:\n${fence(resultText(b))}`
  if (b.type === 'skill') return `Skill${b.name ? `: ${b.name}` : ''}${size(b.text)}:\n${fence(b.text)}`
  if (b.type === 'system') return `_${b.level ? `${b.level}: ` : ''}${b.title}_${b.url ? ` (${b.url})` : ''}${b.body ? `\n${fence(b.body)}` : ''}`
  if (b.type === 'image') return '[image]'
  if (b.type === 'attachment') {
    if (b.unsent) return null // logged, but never reached the model
    const view = attachmentView(b.attachment, b.rendered)
    const title = `_Attachment: ${view.title}_${hasText(view) ? size(view.body) : ''}`
    if (view.body == null) return title
    return `${title}\n${view.items?.length ? renderItems(view, fence) : fence(view.markdown || view.body)}`
  }
  if (b.type === 'instruction') {
    const it = b.it
    const path = it.name && it.name !== it.file_path ? `\n\`${it.file_path}\`` : ''
    const body = it.error ? fence(`error: ${it.error}`) : it.items?.length ? renderItems(it, fence) : fence(it.content || '')
    return `_${instructionTitle(it, model)}_${size(it.content)}${path}\n${body}`
  }
  if (b.type === 'mcp') return renderMcp(b.turn)
  return fence(safeJson(b), 'json')
}

// `seen`: a reply's records share its message id and usage, so its context size is given once
function renderTurn(t, seen, model, cut) {
  const blocks = t.blocks.map(b => renderBlock(b, model, cut)).filter(Boolean)
  if (!blocks.length) return null
  if (t.role === 'instruction') return `**Proxy (${SIDE_NOTE}):**\n\n${blocks.join('\n\n')}`
  if (t.role === 'compact') {
    const b = t.blocks[0]
    return `**${compactTitle(b)}**${b.summary ? `\n\nCompact summary${size(b.summary)}:\n${fenced(cut(b.summary))}` : ''}`
  }
  const role = t.role === 'system' ? 'System' : t.role === 'user' ? (t.queued ? 'User (queued)' : 'User') : 'Assistant'
  const stats = []
  if (t.tokenTotal > 0 && t.tokenDelta != null) stats.push(`${t.tokenDelta >= 0 ? '+' : ''}${fmtCompact(t.tokenDelta)} / ${fmtCompact(t.tokenTotal)} tokens`)
  const id = t.msgId ?? t.uuid
  if (t.usage && !seen.has(id)) {
    seen.add(id)
    stats.push(`context ${fmtCompact(contextSize(t.usage))}`)
    if (t.usage.cache_creation_input_tokens) stats.push(`cache write ${fmtCompact(t.usage.cache_creation_input_tokens)}`)
  }
  const time = t.ts != null ? ` · ${format(t.ts, 'HH:mm:ss')}` : ''
  const cleared = isClearTurn(t) ? '\n\n**Context cleared**' : ''
  const rewind = t.rewind ? `**${rewindTitle(t.rewind).join('')}**\n\n` : ''
  return `${rewind}**${role}${time}${stats.length ? ` (${stats.join(' · ')})` : ''}:**\n\n${blocks.join('\n\n')}${cleared}`
}

// Each turn as markdown, null for one with nothing to show. `whole` leaves every block's text uncut: `cut` is what shortens it
export function renderTurns(turns, { whole = false } = {}) {
  const model = currentModel(turns)
  const seen  = new Set()
  return turns.map(t => renderTurn(t, seen, model, whole ? asText : truncate))
}

function renderTranscript(turns, { forkedFrom, forkedAt, continuesFrom }) {
  const rows = renderTurns(turns)
  // Marked where the view draws its divider: above the first group the branch made itself
  const groups = groupTurns(turns)
  const branch = branchPoint(groups, forkedFrom, forkedAt, continuesFrom)
  if (branch) {
    const at = turns.indexOf(groups[branch.index]?.turns[0])
    rows.splice(at === -1 ? rows.length : at, 0, `**Branched from session ${branch.from}**: the turns above were copied from it`)
  }
  return rows.filter(Boolean).join('\n\n---\n\n')
}

function renderMcp(turn) {
  const title = turn.change ? 'MCP servers changed' : turn.debug ? 'MCP servers connected (debug log)' : 'MCP servers'
  const status = s => `${s.status}${s.ms === null ? '' : ` in ${s.ms}ms`}${s.readyWithin != null ? ` within ${s.readyWithin}ms of the request that found it connecting` : ''}`
  const server = s => `- ${s.name}: ${[s.version && `version ${s.version}`, s.cached && 'cached', s.transport, status(s), s.toolCount != null && plural(s.toolCount, 'tool')].filter(Boolean).join(', ')}${s.error ? ` (${s.error})` : ''}`
    + s.groups.map(g => `\n  - mounted ${g.name}: ${plural(g.toolCount, 'tool')}`).join('')
    + s.stderr.map(line => `\n  - stderr: ${line}`).join('')
    + s.tools.map(t => `\n  - tool ${t.name}${t.ms === null ? '' : `: ${t.ms}ms`}${t.error ? ` (failed: ${t.error})` : ''}`).join('')
  return `_${title}_\n${turn.servers.map(server).join('\n')}`
}

// The session's figures as the Summary lists them, at the conversation row `at` as it has them at the row scrolled to (see figuresAt).
// `eventRef` gives what to tell an event's place by, for a reader that numbers the turns
export function sessionSummary(meta, turns, instructions = {}, { requestLog = null, debugLog = null, at = null, eventRef = () => '' } = {}) {
  const { sofar, point, rough } = figuresAt(meta, turns, instructions, at)
  const t = sofar.tokens
  const stu = sofar.serverToolUse
  const wallDuration = meta.lastActivityAt - meta.startedAt
  const ctxLimit = contextWindow(meta.models)
  const contextPct = Math.round((point.size / ctxLimit) * 100)
  const advice = cacheAdvice(meta)
  const misses = missLoss(meta)
  const advisor = meta.advisor
  const savingsNote = notAdditive([advice?.policy], misses)
  const savings = [
    advice && `- ${CACHE_LABELS[advice.policy]}: (${advice.pct.toFixed(0)}%) −${fmtUSD(advice.saving)}`,
    misses && `- ${missCount(misses.count)}: (${misses.pct.toFixed(0)}%) −${fmtUSD(misses.lost)}`,
    advisor?.cost > 0 && `- Advisor, ${plural(advisor.calls, 'call')} on ${advisor.models.join(', ')}: (${(advisor.cost / meta.cost * 100).toFixed(0)}%) −${fmtUSD(advisor.cost)}`,
    savingsNote && `\n${savingsNote}`, // a paragraph of its own, not the last bullet's
  ].filter(Boolean)
  const cacheHitPct = (sofar.cacheHitRatio * 100).toFixed(0)
  const rewinds = turns.filter(t => t.rewind).length
  const compactions = turns.filter(t => t.role === 'compact').length
  const breakdown = contextParts(point.turns, point.size)
    .map(p => `- ${p.name}: ${fmtCompact(p.tokens)}${p.children.length > 1 ? ` (${p.children.map(c => `${c.name} ${fmtCompact(c.tokens)}`).join(', ')})` : ''}`)
  const compacted = compactedTokens(point.turns, point.size)
  if (breakdown.length && compacted) breakdown.push(`- Compacted away: ${fmtCompact(-compacted)} (the tokens compactions took out of the context)`)
  const events = sessionEvents(turns, meta).map(e => `- ${e.time} ${e.name}${e.note ? ` (${e.note})` : ''}${eventRef(e)}`)

  return `
# Summary
- Estimated cost: ${fmtUSD(sofar.cost)}
- Total tokens: ${fmtCompact(sofar.totalTokens)}
- Working time: ${fmtDuration(sofar.activeMs)}${savings.length ? `

## Potential savings
${savings.join('\n')}` : ''}${events.length ? `

## Events
${events.join('\n')}` : ''}

## Context size
- ${at == null ? 'Last context size' : 'Context size'}: ${rough ? '~' : ''}${fmtCompact(point.size)} / ${fmtCompact(ctxLimit)} (${contextPct}%${rough ? ', estimated until the next reply' : ''})${breakdown.length ? `

## Context breakdown
${breakdown.join('\n')}` : ''}

## Tokens
- Input: ${fmtNum(t.input)}
- Output: ${fmtNum(t.output)}
- Cache write (5m): ${fmtNum(t.cacheCreation5m || 0)}
- Cache write (1h): ${fmtNum(t.cacheCreation1h || 0)}
- Cache read: ${fmtNum(t.cacheRead)}
- Cache hit ratio: ${cacheHitPct}%
- Server tools (search / fetch): ${fmtNum(stu.webSearch)} / ${fmtNum(stu.webFetch)}

## Activity
${meta.continuesFrom ? `- Continues from: ${format(meta.continuesFrom, 'PPpp')} (earlier messages not included)
` : ''}- Started: ${format(meta.startedAt, 'pp')} (${new Date(meta.startedAt).toISOString()})
- Last activity: ${format(meta.lastActivityAt, 'pp')} (${new Date(meta.lastActivityAt).toISOString()})
${meta.continuesTo ? `- Continues on: ${format(meta.continuesTo, 'PPpp')} (later messages not included)
` : ''}- Wall duration: ${fmtDuration(wallDuration)}
- Active periods: ${fmtNum(meta.activityPeriods.length)}
- Messages: ${fmtNum(meta.messageCount)}
- Tool calls: ${fmtToolCalls(meta)}
${compactions ? `- Compactions: ${fmtNum(compactions)}
` : ''}${rewinds ? `- Rewinds: ${fmtNum(rewinds)}
` : ''}
## Identity
- Session ID: ${meta.sessionId}
- Model: ${meta.models.join(', ') || '—'}
- Effort: ${meta.efforts.join(', ') || '—'}
- Service tier: ${meta.serviceTier || '—'}
- Speed: ${meta.speed ? (meta.speed === 'fast' ? (meta.fastPricingUnknown ? 'fast (pricing unknown)' : 'fast') : meta.speed) : '—'}
${meta.tag ? `- Tag: ${meta.tag}
` : ''}- Git branch: ${meta.gitBranch || '—'}
- Source: ${meta.source || meta.entrypoint || '—'}
${meta.startedByHuman ? `- Started by: human
` : ''}- Scheduled: ${meta.hasScheduledTask ? 'yes' : 'no'}
- Anthropic experiment: ${meta.experiment ? 'yes' : 'no'}
- CLI version: ${meta.version || '—'}
- Project: ${meta.project || '—'}
${meta.subdir ? `- Subfolder: ${meta.subdir}\n` : ''}${meta.worktreePath ? `- Worktree: ${meta.worktreePath}\n` : ''}- Log file: ${meta.filePath}
${requestLog ? `- Proxy log: ${requestLog}
` : ''}${debugLog ? `- Debug log: ${debugLog}
` : ''}`.trim()
}

export function markdownSession(meta, items, instructions = {}, requestLog = null, debugLog = null) {
  const turns = items ? flatten(items, instructions) : []
  const transcript = items ? renderTranscript(turns, meta) : '_Loading…_'
  const conversation = `\n# Conversation\n\n${transcript}`
  const summary = `\n# Session: ${meta.sessionId}\n\n${sessionSummary(meta, turns, instructions, { requestLog, debugLog })}\n`

  const body = `
<summary>
${escapeFrame(summary)}
</summary>


<transcript>
${escapeFrame(conversation)}
</transcript>`.trim()

  return { body }
}
