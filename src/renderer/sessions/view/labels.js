import { format } from 'date-fns'
import { fmtCompact, fmtDuration, plural } from '../../utils/formatting.js'
import { listedEntries, mcpSections } from '../../../shared/listings.js'
import { contextSize } from '../../../shared/usage.js'

// How transcript records read on screen: titles and parsed tags, shared by ConversationView,
// MarkdownSession and the session list.

// "stop_hook_summary" → "Stop hook summary"
export const humanize = type => type.replace(/[_-]/g, ' ').replace(/^./, c => c.toUpperCase())

// One-line tool-call titles: an explicit `description` (Bash, Task) wins; standard
// tools derive one from their key argument. Unknown/MCP tools fall back to the bare name.
export const clip = (s, n = 100) => { s = String(s).replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s }
const basename = p => p ? String(p).split(/[\\/]/).pop() : ''

const TOOL_ARG_SUMMARY = {
  Bash: i => i.command,
  Read: i => basename(i.file_path),
  Edit: i => basename(i.file_path),
  MultiEdit: i => basename(i.file_path),
  Write: i => basename(i.file_path),
  NotebookEdit: i => basename(i.notebook_path),
  Grep: i => [i.pattern, basename(i.path) || i.glob].filter(Boolean).join(' in '),
  Glob: i => [i.pattern, basename(i.path)].filter(Boolean).join(' in '),
  LS: i => basename(i.path),
  WebFetch: i => i.url,
  WebSearch: i => i.query,
  Skill: i => [i.skill, i.args].filter(Boolean).join(' '),
  SlashCommand: i => i.command,
  TodoWrite: i => i.todos?.find(t => t.status === 'in_progress')?.content || `${i.todos?.length ?? 0} todos`,
  AskUserQuestion: i => i.questions?.map(q => q.question).join(' · '),
  KillShell: i => i.shell_id,
  BashOutput: i => i.bash_id,
}

export function toolSummary(name, input) {
  const i = input || {}
  const summary = i.description || TOOL_ARG_SUMMARY[name]?.(i)
  return summary ? `${name}: ${clip(summary)}` : name
}

export function advisorTitle({ type, run }) {
  return [`Advisor${run?.model ? ` (${run.model})` : ''}`, run && `${fmtCompact(contextSize(run))} in / ${fmtCompact(run.output_tokens)} out`, type].filter(Boolean).join(' · ')
}

// CLI command output carries ANSI SGR/cursor codes (bold model names, the 256-color context-usage bar) — strip them for plain-text display.
const stripAnsi = s => s.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '')

export function parseCommand(text) {
  if (typeof text !== 'string') return null
  // Anchored to the start: real command records begin with one of these tags (see SessionParser).
  // Prose that merely *mentions* a tag mid-text (e.g. an assistant reply discussing hooks) must
  // not parse as a command — it would render as an empty command block.
  if (!/^\s*<(command-name|command-message|local-command-stdout|local-command-caveat)>/.test(text)) return null
  const field = tag => stripAnsi(text.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`))?.[1] ?? '')
  return {
    name:    field('command-name'),
    message: field('command-message'),
    args:    field('command-args'),
    stdout:  field('local-command-stdout'),
    caveat:  field('local-command-caveat'),
  }
}

// Claude Code logs an Esc (or a rejected permission prompt) as this plain user text
export const interruptLabel = text => typeof text === 'string' && text.match(/^\[(Request interrupted by user(?: for tool use)?)\]$/)?.[1]

export const isClearTurn =t => t.blocks.some(b => b.type === 'text' && parseCommand(b.text)?.name === '/clear')

// Saved as `<sessionId>/tool-results/<file>` beside the top-level transcript (subagents save into their parent's) —
// linked relative to it so WSL paths resolve
export function persistedOutput(text) {
  if (typeof text !== 'string' || !text.trimStart().startsWith('<persisted-output>')) return null
  const saved = text.match(/Full output saved to: (.+)/)?.[1].trim()
  return saved ? { path: saved, href: saved.split(/[\\/]/).slice(-3).map(encodeURIComponent).join('/') } : null
}

// A side request's Proxy block, as told apart from the conversation
export const SIDE_NOTE = 'separate request, not in context'

// Why a tool listed again is tinted apart
const CHANGED_TOOL_TIP = 'Sent again with a changed description or schema\nTools come first in a request, so the cache is written again from there: a cache miss'

// Why a memory file sent mid-session is tinted apart
const ON_DEMAND_TIP = 'Loaded mid-session, once Claude read a file it applies to\nA rule scoped to paths, or a subfolder\'s CLAUDE.md'

// A strip told apart from the routine ones, as [class, tip]
export const stripTint = it => it?.changed ? ['changed', CHANGED_TOOL_TIP] : it?.onDemand ? ['on-demand', ON_DEMAND_TIP] : []

// The variable skips the startup fetch that assigns the experiment; nothing documents it as the opt-out
export const EXPERIMENT_TIP = 'Anthropic ran this session in an experiment\nTo stay out of them, set CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1,\nwhich also stops auto-updates, telemetry and Remote Control'

// Instruction strip title: `name (memory_type)` — the request's model is named only when it
// differs from the conversation's own (currentModel), i.e. for side-channel requests like title gen.
export function instructionTitle(it, model) {
  const parts = [it.memory_type, it.model && it.model !== model && it.model].filter(Boolean).join(', ')
  return parts ? `${it.name ?? it.file_path} (${parts})` : (it.name ?? it.file_path)
}

// "Conversation compacted (manual · 188.4k context tokens before · summarizing cost not logged)" for a `compact` block
export const compactTitle = block => compactTitleParts(block).join('')

// The title as [head, note, tail], so the view can style the note on its own. Claude Code logs no usage for
// the summarizing request, so the totals can't include it — only the capture proxy sees it.
export function compactTitleParts({ trigger, preTokens, summarizing: u }) {
  const detail = [trigger, preTokens && `${fmtCompact(preTokens)} context tokens before`].filter(Boolean)
  const note = u ? `summarizing ${fmtCompact(usageTotal(u))} tokens${u.cache_read_input_tokens ? '' : ', no cache hit'}` : 'summarizing cost not logged'
  return [`Conversation compacted (${detail.map(d => `${d} · `).join('')}`, note, ')']
}

// [head, since] for the divider above a prompt typed after a /rewind; `since` is empty when the start wasn't loaded
export const rewindTitle = ({ since }) => since != null
  ? ['Rewind: Claude no longer sees the conversation ', `since ${format(since, 'HH:mm:ss')}`]
  : ['Rewind: Claude no longer sees the earlier conversation', '']

// Total tokens billed for a request: input + output + both cache tiers, from its response usage
export const usageTotal = u => (u.input_tokens || 0) + (u.output_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0)

export function safeJson(x) {
  try { return JSON.stringify(x, null, 2) } catch { return String(x) }
}

const xmlField = (text, tag) => text.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`))?.[1].trim()

// A background task's notification as readable text: its result (or event), then status and usage — minus the ids and boilerplate note
function taskNotification(text) {
  const usage = xmlField(text, 'usage') ?? ''
  const n     = tag => Number(xmlField(usage, tag)) || 0
  const facts = [
    xmlField(text, 'status'),
    n('agent_count') && plural(n('agent_count'), 'agent'),
    n('subagent_tokens') && `${fmtCompact(n('subagent_tokens'))} tokens`,
    n('tool_uses') && plural(n('tool_uses'), 'tool use'),
    n('duration_ms') && fmtDuration(n('duration_ms')),
  ].filter(Boolean)
  const output = xmlField(text, 'output-file')
  return [xmlField(text, 'result') ?? xmlField(text, 'event'), facts.join(' · '), output && `Output: \`${output}\``].filter(Boolean).join('\n\n')
}

// An attachment's title and the text the model read (`body`), plus its listed `items` when it lists tools, skills or servers,
// or a readable `markdown` form to show in place of the raw body
const ATTACHMENT_RENDERERS = {
  selected_lines_in_ide: a => {
    const path = a.displayPath || a.filename || ''
    const range = a.lineStart === a.lineEnd ? `L${a.lineStart}` : `L${a.lineStart}-${a.lineEnd}`
    return { title: `Selection in ${a.ideName || 'IDE'}: ${path}:${range}`, body: a.content || '' }
  },
  opened_file_in_ide: a => ({ title: `Opened in IDE: ${a.displayPath || a.filename || ''}`, body: null }),
  file: a => {
    const f    = a.content?.file
    const path = a.displayPath || f?.filePath || a.filename || ''
    const body = f?.content ?? safeJson(a.content)
    return { title: `File: ${path}`, body, markdown: /\.(md|markdown)$/i.test(path) && f?.content ? body : null }
  },
  skill_listing: a => ({ title: `${a.skillCount} skills`, body: a.content || '', ...listedEntries(a.content || '') }),
  deferred_tools_delta: a => ({
    title: `${a.addedNames?.length || 0} deferred tools ${a.removedNames?.length ? `(removed: ${a.removedNames.length})` : ''}`,
    body: safeJson({ added: a.addedNames, removed: a.removedNames }),
  }),
  // The tools ToolSearch loaded — their schemas reach the model in the request's tools, not through this record
  deferred_tools_record: a => ({
    title: `Deferred tools record${a.entries?.length ? `: ${a.entries.map(e => e.name).join(', ')}` : ''}`,
    body: safeJson(a.entries?.length ? a.entries : a),
  }),
  prompt_snapshot: a => ({
    title: `Prompt snapshot: system prompt, ${a.tools?.length ?? 0} tools`,
    body: [...(a.systemPrompt ?? []), `Tools: ${(a.tools ?? []).map(t => t.name).join(', ')}`].join('\n\n'),
  }),
  // The one nested shape the fallback below can't flatten: files → diagnostics → range.
  diagnostics: a => {
    const lines = (a.files || []).flatMap(f => (f.diagnostics || [])
      .map(d => `${f.uri}:${(d.range?.start?.line ?? 0) + 1} ${d.severity}: ${d.message}${d.source ? ` (${d.source})` : ''}`))
    return { title: `Diagnostics: ${lines.length} in ${a.files?.length || 0} file${a.files?.length === 1 ? '' : 's'}`, body: lines.join('\n') }
  },
  // Directives whose text the fallback below would bury in raw JSON or drop
  hook_success:              a => ({ title: `Hook: ${a.hookName}`, body: a.content || safeJson(a) }),
  hook_additional_context:   a => ({ title: `Hook context: ${a.hookName}`, body: [a.content].flat().join('\n\n') }),
  hook_blocking_error:       a => ({ title: `Hook blocked: ${a.hookName}`, body: a.blockingError?.blockingError ?? safeJson(a.blockingError) }),
  hook_stopped_continuation: a => ({ title: `Hook stopped: ${a.hookName}`, body: a.message }),
  queued_command:            a => {
    const o    = a.origin
    const body = typeof a.prompt === 'string' ? a.prompt : safeJson(a.prompt)
    // A subagent's report reaches the model indented under a harness frame; the record keeps it clean too
    if (o?.handback && o.handbackReportText) return { title: `Report from ${o.from}${o.name ? ` (${o.name})` : ''}`, body, markdown: o.handbackReportText, collapsed: true }
    // Only agent runs log their subagent tokens; other tasks' notifications (commands, monitors) stay open
    if (a.commandMode === 'task-notification' && typeof a.prompt === 'string') return { title: xmlField(body, 'summary') ?? 'Task notification', body, markdown: taskNotification(body), collapsed: /<subagent_tokens>/.test(body) }
    return { title: o?.from ? `Message from ${o.from}` : humanize(o?.kind ?? a.commandMode ?? 'queued_command'), body }
  },
  max_turns_reached:         a => ({ title: `Max turns reached (${a.maxTurns})`, body: null }),
  // addedLines carry each agent's one-line description; only the rendered text has the list's intro and closing
  // (concurrency) note, so it's read from that when the record has it.
  agent_listing_delta: (a, rendered) => {
    const body = rendered || (a.addedLines || a.addedTypes || []).join('\n')
    return {
      title: `${a.addedTypes?.length || 0} agent types${a.removedTypes?.length ? ` (removed: ${a.removedTypes.length})` : ''}`,
      body,
      ...listedEntries(body),
    }
  },
  // addedBlocks are each server's instructions under a `## <server>` heading
  mcp_instructions_delta: a => {
    const body = (a.addedBlocks || []).join('\n\n')
    return {
      title: `MCP instructions: ${plural(a.addedNames?.length || 0, 'server')}${a.removedNames?.length ? ` (removed: ${a.removedNames.length})` : ''}`,
      body,
      ...mcpSections(body),
    }
  },
}

// Everything else — Claude Code keeps adding attachment types (reminders, mode switches, tips, …), so the
// fallback reads them structurally instead of growing a renderer per type: the first short string
// names the thing (a path, a hook, a date), long ones are the content, and if several short strings
// carry the payload nothing is hidden — the raw record stays as the body. Where the transcript logs the text
// the model read, that is the body instead: an environment or advisor notice's record holds none of its wording.
function genericAttachment(att, rendered) {
  const short = [], long = []
  const collect = (v, key) => {
    if (typeof v === 'string') { if (v.trim()) (v.length > 100 ? long : short).push([key, v]) }
    else if (Array.isArray(v)) { for (const x of v) collect(x, key) }
    else if (v && typeof v === 'object') { for (const [k, x] of Object.entries(v)) collect(x, k) }
  }
  for (const [k, v] of Object.entries(att || {})) { if (k !== 'type') collect(v, k) }
  const detail = short.find(([k]) => /path|file|name|dir|uri|url|date/i.test(k))?.[1] // what the attachment is about
  const label = humanize(att?.type || 'attachment')
  const raw   = !rendered && !long.length && short.length > 1
  return {
    title: detail ? `${label}: ${detail}` : label,
    body: rendered || (long.length ? long.map(([, v]) => v).join('\n\n') : raw ? safeJson(att) : null),
    raw,
  }
}

// The text the model actually read for an attachment, minus the system-reminder wrapper
const renderedText = rendered => (rendered ?? []).map(r => r?.content).filter(c => typeof c === 'string').join('\n')
  .replace(/<\/?system-reminder>/g, '').trim()
export const attachmentView = (att, rendered) => (ATTACHMENT_RENDERERS[att?.type] ?? genericAttachment)(att, renderedText(rendered))
// A raw record dump is our rendering, not text the model read — counting it would be noise
export const hasText = view => view.body != null && !view.raw

export const blockView = b => attachmentView(b.attachment, b.rendered)

// Attachments that carry a token count (@-files, skill and agent listings) — logged without text, the rest never reached the model
export const isCounted = b => b.type === 'attachment' && !b.unsent && hasText(blockView(b))

// An attachment only ever lists deferred tools
const TOOL_KINDS = { 'System Tools': 'system', 'MCP Tools': 'MCP', 'Deferred Tools': 'deferred' }

// The one-line summary of a System row's group; the view titles a group with servers from their statuses instead
const GROUP_TITLES = {
  prompt: blocks => {
    if (blocks.every(b => b.type === 'attachment')) return 'Output style'
    const files  = blocks.filter(b => b.it?.inPrompt).length // the files an SDK app put in its prompt
    const prompt = files ? `System Prompt: ${plural(files, 'file')}` : 'System Prompt'
    return blocks.some(b => b.type === 'attachment') ? `${prompt} (+ output style)` : prompt
  },
  tools: blocks => {
    const counts = { system: 0, MCP: 0, deferred: 0, changed: 0 }
    for (const b of blocks) {
      counts[TOOL_KINDS[b.it?.file_path] ?? 'deferred'] += b.it?.count ?? b.attachment?.addedNames?.length ?? 0
      counts.changed += b.it?.changed ?? 0
    }
    const listed = Object.entries(counts).filter(([, n]) => n).map(([kind, n]) => `${n} ${kind}`)
    return listed.length ? `Tools: ${listed.join(', ')}` : 'Deferred tools' // updates that added none: statuses, removals
  },
  mcp: () => 'MCP instructions',
  memory: blocks => `Memory files: ${plural(blocks.length, 'file')}`,
  listings: blocks => `Skills & agents: ${blocks.map(b => b.it?.memory_type ?? blockView(b).title.trim()).join(', ')}`,
  context: blocks => {
    const sent = blocks.filter(b => b.type === 'instruction' || isCounted(b))
    return `Session context: ${[...new Set(sent.map(b => (b.it?.file_path ?? humanize(b.attachment.type)).toLowerCase()))].join(', ')}`
  },
}
export const groupTitle = (key, blocks) => GROUP_TITLES[key](blocks)
