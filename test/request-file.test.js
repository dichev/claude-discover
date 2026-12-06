// $hash/$ref resolution, period filtering and system-prompt/memory-file extraction of src/main/requests/
// RequestFile.js + RequestParser.js + claudeMarkers.js (reads the NDJSON logs written by bin/proxy.mjs).
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { RequestFile } from '../src/main/requests/RequestFile.js'
import { RequestParser } from '../src/main/requests/RequestParser.js'
import { splitClaudeMd, splitPromptFiles, classifyRequest } from '../src/main/requests/claudeMarkers.js'

const system = [{ type: 'text', text: 'You are Claude Code' }]
const userMsg = { role: 'user', content: 'hi' }
const assistantMsg = { role: 'assistant', content: 'hello' }

const records = [
  { type: 'api-request', timestamp: '2026-07-14T10:00:00.000Z', url: 'POST /v1/messages?beta=true', status: 200, durationMs: 100,
    request: { model: 'claude-sonnet-5', system: { $hash: 'aaa', value: system }, messages: [{ $hash: 'bbb', value: userMsg }] },
    response: { id: 'msg_1' } },
  { type: 'api-request', timestamp: '2026-07-15T10:00:00.000Z', url: 'POST /v1/messages?beta=true', status: 429, durationMs: 200,
    request: { model: 'claude-sonnet-5', system: { $ref: 'aaa' }, messages: [{ $ref: 'bbb' }, { $hash: 'ccc', value: assistantMsg }, { $ref: 'nope' }] },
    response: { type: 'error', error: { type: 'rate_limit_error' } } },
  { type: 'api-request', timestamp: '2026-07-15T11:00:00.000Z', url: 'POST /v1/messages/count_tokens', status: 200, durationMs: 50, model: 'claude-sonnet-5', size: 42 },
]

let dir
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-requests-'))
  fs.writeFileSync(path.join(dir, 'sess-1.requests.jsonl'),
    records.map(r => JSON.stringify(r)).join('\n') + '\nnot json\n')
})
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }))

describe('RequestFile', () => {
  it('resolves $hash/$ref back to full values, skipping malformed lines', async () => {
    const out = await new RequestFile('sess-1', { dir }).read()
    expect(out).toHaveLength(3)
    expect(out[0].request.system).toEqual(system)
    expect(out[0].request.messages).toEqual([userMsg])
    expect(out[1].request.system).toEqual(system)
    expect(out[1].request.messages.slice(0, 2)).toEqual([userMsg, assistantMsg])
    expect(out[1].request.messages[2]).toEqual({ $ref: 'nope' }) // unknown ref stays a visible marker
    expect(out[2].request).toBeUndefined() // bare non-/v1/messages record passes through untouched
  })

  it('classifies each request into a kind for the list labels', async () => {
    const out = await new RequestFile('sess-1', { dir }).read()
    expect(out[0].kind).toEqual(['main', 'User message'])
    expect(out[2].kind).toEqual(['count', 'Token count']) // by url — works even for old body-less records
  })

  it('classifies both web search prompt wordings as a side channel', () => {
    const search = text => classifyRequest({ system: [{ type: 'text', text }], tools: [{ type: 'web_search_20250305', name: 'web_search' }], messages: [userMsg] })
    expect(search('You are an assistant for performing a web search tool use')).toEqual(['web', 'Web search'])
    expect(search('You run a web search for another Claude model')).toEqual(['web', 'Web search'])
  })

  it('leaves requests with an unrecognized system prompt unclassified', async () => {
    fs.writeFileSync(path.join(dir, 'sess-u.requests.jsonl'), JSON.stringify({
      type: 'api-request', timestamp: '2026-07-14T10:00:00.000Z', url: 'POST /v1/messages', status: 200,
      request: { model: 'claude-sonnet-5', system: 'You are some other agent', messages: [userMsg] },
    }) + '\n')
    const out = await new RequestFile('sess-u', { dir }).read()
    expect(out[0].kind).toBeNull()
  })

  it('marks previously-seen parts ($refs) in $seen', async () => {
    const out = await new RequestFile('sess-1', { dir }).read()
    expect(out[0].$seen).toEqual({ messages: [false], paths: [] })
    expect(out[1].$seen).toEqual({ messages: [true, false, false], paths: ['system', 'messages.0'] }) // unknown ref counts as unseen
    expect(out[2].$seen).toBeUndefined() // bare record has no request
  })

  it('filters by period but resolves refs across the whole file', async () => {
    const day15 = { start: Date.parse('2026-07-15T00:00:00.000Z'), end: Date.parse('2026-07-15T23:59:59.999Z') }
    const out = await new RequestFile('sess-1', { dir }).read(day15)
    expect(out.map(r => r.timestamp)).toEqual(['2026-07-15T10:00:00.000Z', '2026-07-15T11:00:00.000Z'])
    expect(out[0].request.system).toEqual(system) // $ref target lives in the filtered-out day-14 record
  })

  it('returns [] when no log exists for the session', async () => {
    expect(await new RequestFile('no-such-session', { dir }).read()).toEqual([])
  })

  it('resolves block-level $hash/$ref inside messages, storing messages fully resolved', async () => {
    const blk = { type: 'text', text: 'a large system-reminder block' }
    const base = { type: 'api-request', url: 'POST /v1/messages', status: 200 }
    fs.writeFileSync(path.join(dir, 'sess-b.requests.jsonl'), [
      { ...base, timestamp: '2026-07-14T10:00:00.000Z', request: { model: 'claude-sonnet-5',
        messages: [{ $hash: 'm1', value: { role: 'user', content: [{ $hash: 'b1', value: blk }] } }] } },
      { ...base, timestamp: '2026-07-14T10:01:00.000Z', request: { model: 'claude-sonnet-5',
        messages: [{ $ref: 'm1' }, { $hash: 'm2', value: { role: 'user', content: [{ $ref: 'b1' }, { type: 'text', text: 'ok' }] } }] } },
    ].map(r => JSON.stringify(r)).join('\n') + '\n')
    const out = await new RequestFile('sess-b', { dir }).read()
    expect(out[0].request.messages).toEqual([{ role: 'user', content: [blk] }])
    expect(out[1].request.messages).toEqual([
      { role: 'user', content: [blk] }, // message $ref resolves to fully resolved content
      { role: 'user', content: [blk, { type: 'text', text: 'ok' }] },
    ])
    expect(out[1].$seen.paths).toEqual(['messages.0', 'messages.1.content.0']) // repeated block inside a fresh message
  })

  it('resolves wrappers at any depth — inside tools and nested tool_result content', async () => {
    const inner = { type: 'text', text: 'big tool output' }
    const tool = { name: 'Read', description: 'reads', input_schema: {} }
    const base = { type: 'api-request', url: 'POST /v1/messages', status: 200 }
    fs.writeFileSync(path.join(dir, 'sess-d.requests.jsonl'), [
      { ...base, timestamp: '2026-07-14T10:00:00.000Z', request: { model: 'claude-sonnet-5',
        tools: { $hash: 't1', value: [{ $hash: 'ta', value: tool }] },
        messages: [{ $hash: 'm1', value: { role: 'user', content: [
          { $hash: 'b1', value: { type: 'tool_result', tool_use_id: 'x', content: [{ $hash: 'i1', value: inner }] } },
        ] } }] } },
      { ...base, timestamp: '2026-07-14T10:01:00.000Z', request: { model: 'claude-sonnet-5',
        tools: { $hash: 't2', value: [{ $ref: 'ta' }] },
        messages: [{ $ref: 'm1' }] } },
    ].map(r => JSON.stringify(r)).join('\n') + '\n')
    const out = await new RequestFile('sess-d', { dir }).read()
    const resolved = [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: [inner] }] }]
    expect(out[0].request.tools).toEqual([tool])
    expect(out[0].request.messages).toEqual(resolved)
    expect(out[1].request.tools).toEqual([tool])
    expect(out[1].request.messages).toEqual(resolved)
    expect(out[1].$seen.paths).toEqual(['tools.0', 'messages.0']) // repeated tool inside a grown tools array
  })

})

const reminder = `<system-reminder>
As you answer the user's questions, you can use the following context:
# claudeMd
Codebase and user instructions are shown below.

Contents of C:\\Users\\me\\.claude\\CLAUDE.md (user's private global instructions for all projects):

# Personal preferences

- Keep it simple.

Contents of D:\\proj\\CLAUDE.md (project instructions, checked into the codebase):

# CLAUDE.md

Body with its own # headings.

Contents of C:\\Users\\me\\.claude\\projects\\p\\memory\\MEMORY.md (user's auto-memory, persists across conversations):

# Memory index

- [Some fact](fact.md)
# userEmail
me@example.com
# currentDate
Today's date is 2026-07-17.

      IMPORTANT: this context may or may not be relevant to your tasks.
</system-reminder>`

describe('splitClaudeMd', () => {
  it('extracts each file with a short memory_type, stopping at the next reminder key', () => {
    const files = splitClaudeMd(reminder).files
    expect(files.map(f => [f.file_path, f.memory_type])).toEqual([
      ['C:\\Users\\me\\.claude\\CLAUDE.md', 'User'],
      ['D:\\proj\\CLAUDE.md', 'Project'],
      ['C:\\Users\\me\\.claude\\projects\\p\\memory\\MEMORY.md', 'Auto'],
    ])
    expect(files[0].content).toBe('# Personal preferences\n\n- Keep it simple.')
    expect(files[1].content).toBe('# CLAUDE.md\n\nBody with its own # headings.')
    expect(files[2].content).toBe('# Memory index\n\n- [Some fact](fact.md)') // # userEmail is not part of the file
  })

  it('shortens display names to the basename only for the standard file of each type', () => {
    expect(splitClaudeMd(reminder).files.map(f => f.name)).toEqual(['CLAUDE.md', 'CLAUDE.md', 'MEMORY.md'])
    const offPattern = splitClaudeMd('\n# claudeMd\nContents of D:\\proj\\NOTES.md (project instructions, checked into the codebase):\n\nhi\n').files
    expect(offPattern[0].name).toBe('D:\\proj\\NOTES.md') // not the file the Project rule loads — keep the full path
    const agents = splitClaudeMd('\n# claudeMd\nContents of D:\\proj\\AGENTS.md (project instructions, checked into the codebase):\n\nhi\n').files
    expect(agents[0].name).toBe('AGENTS.md')
  })

  it('returns [] when there is no claudeMd section', () => {
    expect(splitClaudeMd('<system-reminder>\n# gitStatus\nclean\n</system-reminder>').files).toEqual([])
  })

  // Current Claude Code ships the files in a reminder of their own, with no `# claudeMd` key
  it('reads the section when it is its own reminder instead of a context key', () => {
    const own = `<system-reminder>
Codebase and user instructions are shown below. Be sure to adhere to these instructions. IMPORTANT: These instructions OVERRIDE any default behavior and you MUST follow them exactly as written.

Contents of D:\\proj\\CLAUDE.md (project instructions, checked into the codebase):

# CLAUDE.md

Body with its own # headings.

Contents of C:\\Users\\me\\.claude\\projects\\p\\memory\\MEMORY.md (user's auto-memory, persists across conversations):

# Memory index

- [Some fact](fact.md)
</system-reminder>`
    const files = splitClaudeMd(own).files
    expect(files.map(f => [f.name, f.memory_type])).toEqual([['CLAUDE.md', 'Project'], ['MEMORY.md', 'Auto']])
    expect(files[0].content).toBe('# CLAUDE.md\n\nBody with its own # headings.')
    expect(files[1].content).toBe('# Memory index\n\n- [Some fact](fact.md)')
  })

  // A rule whose path scope is reached, or a subfolder's CLAUDE.md, arrives alone and undescribed
  it('reads a file loaded mid-session from the reminder that holds nothing else', () => {
    const body = '# Staff agents\n\n- Rule one.\n\nContents of the role folder:\n- role.md' // a body line shaped like a head stays its own
    const late = `<system-reminder>\nContents of D:\\proj\\.claude\\rules\\staff-agents.md:\n\n${body}\n\n</system-reminder>`
    const file = { file_path: 'D:\\proj\\.claude\\rules\\staff-agents.md', name: 'D:\\proj\\.claude\\rules\\staff-agents.md', memory_type: 'On demand', onDemand: true, content: body }
    expect(splitClaudeMd(late)).toEqual({ files: [file], rest: '<system-reminder>\n</system-reminder>' })
    expect(splitClaudeMd(late.replace(/<\/?system-reminder>\n?/g, ''))).toEqual({ files: [file], rest: '' }) // the reminder's inner text
    expect(splitClaudeMd('See the listing.\nContents of D:\\proj:\n\na.js').files).toEqual([]) // not a reminder's opening line
    // a text holding several reminders gives each one's file, also after the session's own files
    const main = '<system-reminder>\n# claudeMd\nContents of D:\\proj\\CLAUDE.md (project instructions, checked into the codebase):\n\nhi\n</system-reminder>'
    const api  = late.replace('staff-agents', 'api')
    expect(splitClaudeMd(`${late}\n${api}`).files.map(f => f.file_path)).toEqual([file.file_path, file.file_path.replace('staff-agents', 'api')])
    expect(splitClaudeMd(`${main}\n${late}`).files.map(f => f.memory_type)).toEqual(['Project', 'On demand'])
  })

})

// An Agent SDK app writing its own system prompt can head a file the way Claude Code does, with no anchor
describe('splitPromptFiles', () => {
  it("reads an app's own described file heads, which splitClaudeMd leaves alone", () => {
    const prompt = 'You are a teacher.\n\nContents of board-format.md (the board format the app renders):\n\n## Output format\n\n# notes\nNDJSON.\n'
    const { files, rest } = splitPromptFiles(prompt)
    expect(files).toEqual([{ file_path: 'board-format.md', memory_type: 'the board format the app renders', content: '## Output format\n\n# notes\nNDJSON.', inPrompt: true }])
    expect(rest).toBe('You are a teacher.')
    expect(splitClaudeMd(prompt).files).toEqual([]) // a message quoting such a head is not a file
    expect(splitClaudeMd(prompt.slice(prompt.indexOf('Contents'))).files).toEqual([]) // nor one opening a text block
  })
})

// Every request's first-sent strips, read off the log the way readInstructions reads the side requests'
const stripsOf = async (sessionId, opts = {}) => {
  const parser = new RequestParser()
  const records = await new RequestFile(sessionId, { dir, ...opts }).read()
  return records.filter(r => r.request).flatMap(r => parser.strips(r).map(f => ({ timestamp: r.timestamp, ...f })))
}

describe('RequestParser.strips', () => {
  it('collects the system prompt and unique memory files across all requests', async () => {
    const withReminder = (ts, system) => ({ type: 'api-request', timestamp: ts, url: 'POST /v1/messages', status: 200,
      request: { model: 'claude-sonnet-5', ...(system && { system }), messages: [{ $hash: `h-${ts}`, value: { role: 'user', content: [{ $hash: `b-${ts}`, value: { type: 'text', text: reminder } }] } }] } })
    fs.writeFileSync(path.join(dir, 'sess-2.requests.jsonl'), [
      JSON.stringify(withReminder('2026-07-14T10:00:00.000Z', { $hash: 'sys1', value: 'Be terse' })),
      JSON.stringify(withReminder('2026-07-15T10:00:00.000Z', { $ref: 'sys1' })), // e.g. a subagent request repeating the same files
    ].join('\n') + '\n')
    const files = await stripsOf('sess-2')
    expect(files.map(f => f.file_path)).toEqual([
      'System Prompt', 'C:\\Users\\me\\.claude\\CLAUDE.md', 'D:\\proj\\CLAUDE.md', 'C:\\Users\\me\\.claude\\projects\\p\\memory\\MEMORY.md',
      'Session Context', // the rest of the reminder, once its files are strips of their own
    ])
    expect(files[0]).toMatchObject({ source: 'system', memory_type: '', model: 'claude-sonnet-5', content: 'Be terse' })
    expect(files.slice(1).every(f => f.source === 'message')).toBe(true) // read from the user message's reminder
    expect(files.every(f => f.timestamp === '2026-07-14T10:00:00.000Z')).toBe(true) // first sight wins
    expect(files[4]).toMatchObject({ memory_type: 'system-reminder', content: "As you answer the user's questions, you can use the following context:\n"
      + "# userEmail\nme@example.com\n# currentDate\nToday's date is 2026-07-17.\n\n      IMPORTANT: this context may or may not be relevant to your tasks." })
  })

  it('lists every other injected reminder as a strip, named by its opening line', async () => {
    const wrap = t => `<system-reminder>\n${t}\n</system-reminder>`
    const text = [
      wrap('Codebase and user instructions are shown below. Be sure to adhere to these instructions.\n\nContents of D:\\proj\\CLAUDE.md (project instructions, checked into the codebase):\n\nBody.'),
      wrap("As you answer the user's questions, you can use the following context:\n# gitStatus\nclean"),
      wrap('The following deferred tools are now available via ToolSearch, before calling them:\nWebFetch'),
      wrap('Attribution for git commits and pull requests you create from here on:\n- none'),
      wrap('The user opened the file D:\\proj\\a.js in the IDE. This may or may not be related to the current task.'),
    ].join('\n')
    const base = { type: 'api-request', url: 'POST /v1/messages', status: 200 }
    fs.writeFileSync(path.join(dir, 'sess-rem.requests.jsonl'), [
      { ...base, timestamp: '2026-07-14T10:00:00.000Z', request: { model: 'claude-sonnet-5', tools: [],
        messages: [{ role: 'user', content: [{ type: 'text', text }, { type: 'text', text: 'hi' }] }] } },
      { ...base, timestamp: '2026-07-14T10:01:00.000Z', request: { model: 'claude-sonnet-5', tools: [],
        messages: [{ role: 'user', content: [{ type: 'text', text }] }, { role: 'assistant', content: wrap('quoted, not injected') },
          { role: 'user', content: wrap('[SYSTEM NOTIFICATION - NOT USER INPUT]\n<task-notification>done</task-notification>') + 'again' }] } },
    ].map(r => JSON.stringify(r)).join('\n') + '\n')
    const files = await stripsOf('sess-rem')
    expect(files.map(f => [f.file_path, f.memory_type])).toEqual([
      ['Deferred Tools', '1 deferred system tool'],
      ['D:\\proj\\CLAUDE.md', 'Project'], // the wrapper reminder is nothing but its files — no strip of its own
      ['Session Context', 'system-reminder'],
      ['Attribution', 'system-reminder'],
      ['The user opened the file D:\\proj\\…', 'system-reminder'], // unlisted opening line, shortened
      ['Notification', 'system-reminder'],
    ])
    expect(files[2].content).toBe("As you answer the user's questions, you can use the following context:\n# gitStatus\nclean")
    expect(files.slice(0, -1).every(f => f.timestamp === '2026-07-14T10:00:00.000Z')).toBe(true) // a repeated reminder dedups by content
  })

  it('splits the skills, agent-type and MCP-instruction reminders into one entry each, keeping the text around them', async () => {
    const text = '<system-reminder>\nThe following skills are available for use with the Skill tool:\n\n'
      + '- simplify: Review the changed code.\n- anthropic-skills:pdf: Use for PDFs.\nTRIGGER: a .pdf file\n- init\n- apps/web:deploy (project): Deploys.\n</system-reminder>'
      + '<system-reminder>\nAvailable agent types for the Agent tool:\n- Explore: Read-only search agent. (Tools: Read)\n\nLaunch agents in parallel.\n</system-reminder>'
      + '<system-reminder>\n# MCP Server Instructions\n\nThe following MCP servers have provided instructions:\n\n## Docs\nCreate the doc first.\n\n## pw\nAsk before driving.\n</system-reminder>'
    fs.writeFileSync(path.join(dir, 'sess-sk.requests.jsonl'), JSON.stringify({ type: 'api-request', url: 'POST /v1/messages',
      status: 200, timestamp: '2026-07-14T10:00:00.000Z', request: { model: 'claude-sonnet-5', tools: [],
        messages: [{ role: 'user', content: [{ type: 'text', text }] }] } }) + '\n')
    const files = await stripsOf('sess-sk')
    expect(files).toMatchObject([{ file_path: 'Skills', memory_type: '4 skills', intro: 'The following skills are available for use with the Skill tool:', items: [
      { name: 'simplify', content: 'Review the changed code.' },
      { name: 'anthropic-skills:pdf', content: 'Use for PDFs.\nTRIGGER: a .pdf file' }, // a description can span lines
      { name: 'init', content: '' }, // past the listing budget, names only
      { name: 'apps/web:deploy (project)', content: 'Deploys.' },
    ], outro: '' }, { file_path: 'Agent Types', memory_type: '1 agent type', intro: 'Available agent types for the Agent tool:',
      items: [{ name: 'Explore', content: 'Read-only search agent. (Tools: Read)' }], outro: 'Launch agents in parallel.' }, // a closing note isn't the last entry's
    { file_path: 'MCP Instructions', memory_type: '2 servers', intro: '# MCP Server Instructions\n\nThe following MCP servers have provided instructions:',
      items: [{ name: 'Docs', content: 'Create the doc first.' }, { name: 'pw', content: 'Ask before driving.' }] }])
  })

  it('leaves a prompt that quotes a reminder tag mid-sentence alone', async () => {
    const text = 'Agent types are listed in <system-reminder> messages in the conversation.\n\nMore prompt.\n</system-reminder>'
    fs.writeFileSync(path.join(dir, 'sess-q.requests.jsonl'), JSON.stringify({ type: 'api-request', url: 'POST /v1/messages',
      status: 200, timestamp: '2026-07-14T10:00:00.000Z', request: { model: 'claude-sonnet-5', tools: [],
        messages: [{ role: 'user', content: [{ type: 'text', text }] }] } }) + '\n')
    expect(await stripsOf('sess-q')).toEqual([])
  })

  // An Agent SDK app appends its own files to the system prompt in Claude Code's reminder shape
  it('reads a CLAUDE.md section from the system prompt too, and leaves it out of the System Prompt strip', async () => {
    const appended = 'You are Claude Code\n\nCodebase and user instructions are shown below. Be sure to adhere to these instructions.\n\n'
      + 'Contents of D:\\biz\\ROLE.md (role instructions):\n\n# Customer Support\n\nRole body.\n\n'
      + 'Contents of D:\\biz\\briefing.md (role briefing):\n\nBriefing body.\n'
    fs.writeFileSync(path.join(dir, 'sess-p.requests.jsonl'), JSON.stringify({ type: 'api-request', url: 'POST /v1/messages',
      status: 200, timestamp: '2026-07-14T10:00:00.000Z', request: { model: 'claude-sonnet-5',
        system: [{ type: 'text', text: 'billing' }, { type: 'text', text: appended }], messages: [userMsg] } }) + '\n')
    const files = await stripsOf('sess-p')
    expect(files).toMatchObject([
      { source: 'system', file_path: 'System Prompt', content: 'billing\n\nYou are Claude Code' },
      { source: 'system', file_path: 'D:\\biz\\ROLE.md', name: 'D:\\biz\\ROLE.md', memory_type: 'role instructions', content: '# Customer Support\n\nRole body.' },
      { source: 'system', file_path: 'D:\\biz\\briefing.md', memory_type: 'role briefing', content: 'Briefing body.' },
    ])
  })

  it('resolves dedup-wrapped system blocks across records — a $ref\'d block keeps its text', async () => {
    const prompt = { type: 'text', text: 'You are Claude Code' }
    const base = { type: 'api-request', url: 'POST /v1/messages', status: 200 }
    fs.writeFileSync(path.join(dir, 'sess-s.requests.jsonl'), [
      { ...base, timestamp: '2026-07-14T10:00:00.000Z', request: { model: 'claude-sonnet-5',
        system: { $hash: 's1', value: [{ type: 'text', text: 'billing' }, { $hash: 'p1', value: prompt }] }, messages: [] } },
      { ...base, timestamp: '2026-07-14T10:01:00.000Z', request: { model: 'claude-opus-4-8',
        system: { $hash: 's2', value: [{ type: 'text', text: 'other billing' }, { $ref: 'p1' }] }, messages: [] } },
    ].map(r => JSON.stringify(r)).join('\n') + '\n')
    const files = await stripsOf('sess-s')
    expect(files.map(f => f.content)).toEqual([
      'billing\n\nYou are Claude Code',
      'other billing\n\nYou are Claude Code', // block resolved from the earlier record
    ])
  })

  it('collects system tools once, then only newly added tools', async () => {
    const base = { type: 'api-request', url: 'POST /v1/messages', status: 200 }
    const read = { name: 'Read', description: 'Reads a file', input_schema: { type: 'object' } }
    const bash = { name: 'Bash', description: 'Runs a command' }
    const web = { name: 'WebFetch', description: 'Fetches a URL', defer_loading: true }
    const schema = '```json\n{\n  "type": "object"\n}\n```' // schemas are a big part of what a tool costs — counted, so shown
    fs.writeFileSync(path.join(dir, 'sess-t.requests.jsonl'), [
      { ...base, timestamp: '2026-07-14T10:00:00.000Z', request: { model: 'claude-sonnet-5',
        tools: { $hash: 't1', value: [{ $hash: 'ta', value: read }, bash] }, messages: [] } },
      { ...base, timestamp: '2026-07-14T10:01:00.000Z', request: { model: 'claude-sonnet-5',
        tools: { $ref: 't1' }, messages: [] } }, // repeat — nothing new
      { ...base, timestamp: '2026-07-14T10:02:00.000Z', request: { model: 'claude-opus-4-8',
        tools: { $hash: 't2', value: [{ $ref: 'ta' }, bash, web] }, messages: [] } }, // grown by one deferred tool
    ].map(r => JSON.stringify(r)).join('\n') + '\n')
    const files = await stripsOf('sess-t')
    expect(files).toMatchObject([
      { timestamp: '2026-07-14T10:00:00.000Z', file_path: 'System Tools', memory_type: '2 tools', model: 'claude-sonnet-5',
        content: `## Read\n\nReads a file\n\n${schema}\n\n## Bash\n\nRuns a command`, kind: 'main' },
      { timestamp: '2026-07-14T10:02:00.000Z', file_path: 'System Tools', memory_type: '1 tool', model: 'claude-opus-4-8',
        content: '## WebFetch\n\nFetches a URL', kind: 'main', items: [{ name: 'WebFetch', deferred: true }] }, // Read/Bash already seen — only the addition
    ])
    expect(files[0].hash).not.toBe(files[1].hash) // content hash — distinct per batch, used as the dedup key
  })

  it('lists a tool again once its definition changed, each definition once', async () => {
    const base = { type: 'api-request', url: 'POST /v1/messages', status: 200, request: { model: 'claude-sonnet-5', messages: [] } }
    const read = { name: 'Read', description: 'Reads a file' }
    const answer = (...keys) => ({ name: 'StructuredOutput', description: 'Answers', input_schema: { required: keys } })
    const sent = (minute, ...tools) => ({ ...base, timestamp: `2026-07-14T10:0${minute}:00.000Z`, request: { ...base.request, tools } })
    fs.writeFileSync(path.join(dir, 'sess-c.requests.jsonl'), [
      sent(0, read, answer('timeline')),
      sent(1, read, answer('written'), { name: 'Bash', description: 'Runs a command' }),
      sent(2, read, answer('timeline')), // back to a definition already listed
      sent(3, read), // a removed tool leaves nothing to list
      { ...sent(4, { ...read, description: 'Reads a page' }), url: 'POST /v1/messages/count_tokens' }, // nor do a side request's own tools
    ].map(r => JSON.stringify(r)).join('\n') + '\n')
    const files = await stripsOf('sess-c')
    expect(files.map(f => [f.timestamp.slice(14, 16), f.memory_type, f.count, f.changed])).toEqual([['00', '2 tools', 2, 0], ['01', '1 tool, 1 changed', 1, 1]])
    expect(files[1].items).toEqual([
      { name: 'StructuredOutput', content: 'Answers\n\n```json\n{\n  "required": [\n    "written"\n  ]\n}\n```', memory_type: 'changed', changed: true },
      { name: 'Bash', content: 'Runs a command' },
    ])
  })

  it("leaves Claude Code's billing header out of the System Prompt strip: the API bills nothing for it", async () => {
    fs.writeFileSync(path.join(dir, 'sess-b.requests.jsonl'), JSON.stringify({ type: 'api-request', url: 'POST /v1/messages',
      status: 200, timestamp: '2026-07-14T10:00:00.000Z', request: { model: 'claude-sonnet-5',
        system: [{ type: 'text', text: 'x-anthropic-billing-header: cc_version=2.1.325.ee6; cc_entrypoint=cli;' }, { type: 'text', text: 'You are Claude Code' }], messages: [userMsg] } }) + '\n')
    expect(await stripsOf('sess-b')).toMatchObject([{ file_path: 'System Prompt', content: 'You are Claude Code' }])
  })

  it('shows a server tool by its definition, having no description or schema', async () => {
    const base = { type: 'api-request', url: 'POST /v1/messages', status: 200 }
    const tools = [{ type: 'web_search_20250305', name: 'web_search', max_uses: 8 }]
    fs.writeFileSync(path.join(dir, 'sess-w.requests.jsonl'),
      JSON.stringify({ ...base, timestamp: '2026-07-14T10:00:00.000Z', request: { model: 'claude-sonnet-5', tools, messages: [] } }) + '\n')
    const files = await stripsOf('sess-w')
    expect(files).toMatchObject([
      { file_path: 'System Tools', content: '## web_search\n\n```json\n{\n  "type": "web_search_20250305",\n  "max_uses": 8\n}\n```' },
    ])
  })

  it('splits a batch into a native and an MCP strip, so MCP schemas cost separately', async () => {
    const base = { type: 'api-request', url: 'POST /v1/messages', status: 200 }
    const tools = [{ name: 'Read', description: 'Reads a file' }, { name: 'mcp__pw__click', description: 'Clicks' },
      { name: 'mcp__pw__type', description: 'Types' }]
    fs.writeFileSync(path.join(dir, 'sess-m.requests.jsonl'),
      JSON.stringify({ ...base, timestamp: '2026-07-14T10:00:00.000Z', request: { model: 'claude-sonnet-5', tools, messages: [] } }) + '\n')
    const files = await stripsOf('sess-m')
    expect(files).toMatchObject([
      { file_path: 'System Tools', memory_type: '1 tool', content: '## Read\n\nReads a file' },
      { file_path: 'MCP Tools', memory_type: '2 tools', content: '## mcp__pw__click\n\nClicks\n\n## mcp__pw__type\n\nTypes',
        items: [{ name: 'mcp__pw__click', content: 'Clicks' }, { name: 'mcp__pw__type', content: 'Types' }] },
    ])
  })

  it('lists a tool defined mid-conversation in a tool_addition block, with or without a tools array', async () => {
    const base = { type: 'api-request', url: 'POST /v1/messages', status: 200 }
    const add = (name, description) => ({ type: 'tool_addition', tool: { type: 'tool_definition', definition: { name, description } } })
    const reference = { type: 'tool_addition', tool: { type: 'tool_reference', name: 'advisor' } } // defined by the API, not the request
    const system = (...content) => ({ role: 'system', content: [{ type: 'text', text: '# Environment' }, ...content] })
    fs.writeFileSync(path.join(dir, 'sess-a.requests.jsonl'), [
      { ...base, timestamp: '2026-07-14T10:00:00.000Z', request: { model: 'claude-sonnet-5', tools: [{ name: 'Read', description: 'Reads a file' }], messages: [system(add('mcp__docs__batch', 'Batches'), reference)] } },
      { ...base, timestamp: '2026-07-14T10:01:00.000Z', request: { model: 'claude-sonnet-5', messages: [system(add('mcp__docs__batch', 'Batches')), system(add('ReadNotifications', 'Reads them'))] } },
    ].map(r => JSON.stringify(r)).join('\n') + '\n')
    expect((await stripsOf('sess-a')).map(f => [f.timestamp, f.file_path, f.content])).toEqual([
      ['2026-07-14T10:00:00.000Z', 'System Tools', '## Read\n\nReads a file'],
      ['2026-07-14T10:00:00.000Z', 'MCP Tools', '## mcp__docs__batch\n\nBatches'],
      ['2026-07-14T10:01:00.000Z', 'System Tools', '## ReadNotifications\n\nReads them'],
    ])
  })

  it('reports the deferred roster once, after the tools of the same request', async () => {
    const env = ['You are powered by Opus 5.', '',
      'The following deferred tools are now available via ToolSearch. Use ToolSearch to load their schemas before calling them:',
      'WebFetch', 'WebSearch', 'mcp__pw__click', 'mcp__pw__type', 'mcp__ide__getDiagnostics', '',
      'Available agent types for the Agent tool:', '- Explore: reads files'].join('\n')
    const tools = [{ name: 'Read', description: 'Reads a file' }, { name: 'mcp__pw__click', description: 'Clicks' }]
    fs.writeFileSync(path.join(dir, 'sess-d.requests.jsonl'), JSON.stringify({ type: 'api-request', url: 'POST /v1/messages',
      status: 200, timestamp: '2026-07-14T10:00:00.000Z', request: { model: 'claude-sonnet-5', tools,
        messages: [{ role: 'user', content: [{ type: 'text', text: env }] }] } }) + '\n')
    const files = await stripsOf('sess-d')
    expect(files.map(f => [f.source, f.file_path, f.memory_type])).toEqual([
      ['tools', 'System Tools', '1 tool'],
      ['tools', 'MCP Tools', '1 tool'],
      ['message', 'Deferred Tools', '2 deferred system tools, 3 deferred MCP tools'], // the roster's own strip carries the counts
    ])
  })

  it('lists the deferred roster as its own strip — names only, no schemas to show', async () => {
    const env = 'The following deferred tools are now available via ToolSearch, before calling them:\n'
      + 'WebFetch\nWebSearch\nmcp__pw__click\nmcp__chrome-dev__click\n</system-reminder>' // the list also ends at a closing reminder tag
    fs.writeFileSync(path.join(dir, 'sess-r.requests.jsonl'), JSON.stringify({ type: 'api-request', url: 'POST /v1/messages',
      status: 200, timestamp: '2026-07-14T10:00:00.000Z', request: { model: 'claude-sonnet-5', tools: [],
        messages: [{ role: 'user', content: [{ type: 'text', text: env }] }] } }) + '\n')
    const files = await stripsOf('sess-r')
    expect(files).toMatchObject([
      { file_path: 'Deferred Tools', memory_type: '2 deferred system tools, 2 deferred MCP tools', content: '```\nWebFetch\nWebSearch\nmcp__pw__click\nmcp__chrome-dev__click\n```',
        items: [{ name: 'System', memory_type: '2 tools', content: '```\nWebFetch\nWebSearch\n```' }, { name: 'pw MCP', memory_type: '1 tool', content: '```\nmcp__pw__click\n```' },
          { name: 'chrome-dev MCP', memory_type: '1 tool', content: '```\nmcp__chrome-dev__click\n```' }] }, // server names may carry hyphens
    ])
  })

  it('emits only the MCP strip when a later request adds nothing but MCP tools', async () => {
    const base = { type: 'api-request', url: 'POST /v1/messages', status: 200 }
    const read = { name: 'Read', description: 'Reads a file' }
    fs.writeFileSync(path.join(dir, 'sess-m2.requests.jsonl'), [
      { ...base, timestamp: '2026-07-14T10:00:00.000Z', request: { model: 'claude-sonnet-5', tools: [read], messages: [] } },
      { ...base, timestamp: '2026-07-14T10:01:00.000Z', request: { model: 'claude-sonnet-5', // ToolSearch pulled a deferred MCP tool in
        tools: [read, { name: 'mcp__ide__getDiagnostics', description: 'Diagnostics' }], messages: [] } },
    ].map(r => JSON.stringify(r)).join('\n') + '\n')
    const files = await stripsOf('sess-m2')
    expect(files.map(f => [f.file_path, f.memory_type])).toEqual([['System Tools', '1 tool'], ['MCP Tools', '1 tool']])
  })

  it('joins block-array system prompts into one text', async () => {
    const files = await stripsOf('sess-1')
    expect(files).toMatchObject([{ timestamp: '2026-07-14T10:00:00.000Z',
      file_path: 'System Prompt', memory_type: '', model: 'claude-sonnet-5', content: 'You are Claude Code', kind: 'main' }])
  })

  it('labels side-channel system prompts with the request kind', async () => {
    const base = { type: 'api-request', url: 'POST /v1/messages', status: 200 }
    fs.writeFileSync(path.join(dir, 'sess-k.requests.jsonl'), [
      { ...base, timestamp: '2026-07-14T10:00:00.000Z', request: { model: 'claude-haiku-4-5',
        system: { $hash: 'k1', value: 'You are a security monitor reviewing tool calls' },
        messages: [{ $hash: 'km', value: { role: 'user', content: '<transcript>…</transcript>' } }] } },
    ].map(r => JSON.stringify(r)).join('\n') + '\n')
    const files = await stripsOf('sess-k')
    expect(files[0]).toMatchObject({ memory_type: 'Auto-mode check', model: 'claude-haiku-4-5', kind: 'security' })
  })

  it('names a side channel it has no matcher for after the prompt\'s own opening line', async () => {
    const base = { type: 'api-request', url: 'POST /v1/messages', status: 200 }
    fs.writeFileSync(path.join(dir, 'sess-a.requests.jsonl'), [
      { ...base, timestamp: '2026-07-14T10:00:00.000Z', request: { model: 'claude-sonnet-5', tools: [], // no roster — not the agent loop
        system: 'You are Claude Code, Anthropic\'s official CLI for Claude.\n\nGenerate a short kebab-case name for this conversation',
        messages: [{ role: 'user', content: 'hi' }] } },
      { ...base, timestamp: '2026-07-14T10:01:00.000Z', request: { model: 'claude-sonnet-5', tools: [{ name: 'Read', description: 'Reads a file' }],
        system: 'You are Claude Code', messages: [{ role: 'user', content: 'hi' }] } },
    ].map(r => JSON.stringify(r)).join('\n') + '\n')
    const files = await stripsOf('sess-a')
    expect(files.filter(f => f.file_path === 'System Prompt').map(f => f.memory_type))
      .toEqual(['Generate a short kebab-case name…', '']) // the agent loop itself stays label-less
  })

})

describe('RequestFile.readInstructions', () => {
  const base = { type: 'api-request', url: 'POST /v1/messages', status: 200 }
  const req = (timestamp, system, text, url = base.url) => ({ ...base, url, timestamp, request: { model: 'claude-sonnet-5', system, messages: [{ role: 'user', content: text }] } })
  const attribution = '<system-reminder>\nAttribution for git commits and pull requests you create from here on:\n- none\n</system-reminder>'
  beforeAll(() => {
    fs.writeFileSync(path.join(dir, 'sess-side.requests.jsonl'), [
      req('2026-07-14T10:00:00.000Z', 'You are Claude Code, counted', 'hi', 'POST /v1/messages/count_tokens'), // re-sends the conversation — not its own strips
      req('2026-07-14T10:00:00.500Z', 'You are naming a coding session', 'hi'), // title gen, sent before the main loop
      req('2026-07-14T10:00:01.000Z', 'You are Claude Code', attribution),
      { type: 'api-request', url: 'POST /v1/messages/count_tokens', status: 200, timestamp: '2026-07-14T10:01:00.000Z', model: 'claude-sonnet-5', size: 42 }, // body-less
      req('2026-07-15T10:01:00.000Z', 'You are a security monitor reviewing tool calls', attribution),
    ].map(r => JSON.stringify(r)).join('\n') + '\n')
  })

  it('reads the side-channel requests only, without what the loop already sent', async () => {
    expect((await new RequestFile('sess-side', { dir }).readInstructions()).strips.map(f => f.content)).toEqual([
      'You are naming a coding session', 'You are a security monitor reviewing tool calls', // its attribution reminder came from the loop
    ])
  })

  it('keeps what was first sent within the range', async () => {
    const day2 = { start: Date.parse('2026-07-15T00:00:00.000Z'), end: Date.parse('2026-07-15T23:59:59.999Z') }
    expect((await new RequestFile('sess-side', { dir }).readInstructions(day2)).strips.map(f => f.content)).toEqual(['You are a security monitor reviewing tool calls'])
  })

  it('returns empty lists when no log exists', async () => {
    expect(await new RequestFile('no-such-session', { dir }).readInstructions()).toEqual({ strips: [], compacts: [] })
  })
})

// Subagents share the parent's session id, so the proxy logs their requests into the parent's
// file, tagged with an x-claude-code-agent-id header — `agentId` scopes reads to one agent.
describe('RequestFile agent scoping', () => {
  beforeAll(() => {
    const base = { type: 'api-request', url: 'POST /v1/messages', status: 200 }
    fs.writeFileSync(path.join(dir, 'sess-a.requests.jsonl'), [
      { ...base, timestamp: '2026-07-14T10:00:00.000Z', request: { model: 'claude-sonnet-5',
        system: { $hash: 's1', value: [{ $hash: 'p1', value: { type: 'text', text: 'You are Claude Code' } }] },
        tools: { $hash: 't1', value: [{ $hash: 'ta', value: { name: 'Read', description: 'reads' } }] },
        messages: [{ $hash: 'm1', value: { role: 'user', content: 'hi' } }] } },
      { ...base, timestamp: '2026-07-14T10:01:00.000Z', requestHeaders: { 'x-claude-code-agent-id': 'abc123' },
        request: { model: 'claude-sonnet-5',
          system: { $hash: 's2', value: [{ type: 'text', text: 'You are an agent' }, { $ref: 'p1' }] },
          tools: { $ref: 't1' }, // identical tool set — logged only as a repeat of the parent's
          messages: [{ $hash: 'm2', value: { role: 'user', content: 'joke please' } }] } },
      { ...base, timestamp: '2026-07-14T10:02:00.000Z', request: { model: 'claude-sonnet-5',
        system: { $ref: 's1' }, tools: { $ref: 't1' },
        messages: [{ $ref: 'm1' }, { $hash: 'm3', value: { role: 'assistant', content: 'done' } }] } },
    ].map(r => JSON.stringify(r)).join('\n') + '\n')
  })

  it('read() splits records between the session and its subagent by the agent-id header', async () => {
    const main = await new RequestFile('sess-a', { dir }).read()
    expect(main.map(r => r.timestamp)).toEqual(['2026-07-14T10:00:00.000Z', '2026-07-14T10:02:00.000Z'])
    const agent = await new RequestFile('sess-a', { dir, agentId: 'abc123' }).read()
    expect(agent.map(r => r.timestamp)).toEqual(['2026-07-14T10:01:00.000Z'])
    // refs still resolve across the whole file — the targets live in the parent's records
    expect(agent[0].request.tools).toEqual([{ name: 'Read', description: 'reads' }])
    expect(agent[0].request.system).toEqual([{ type: 'text', text: 'You are an agent' }, { type: 'text', text: 'You are Claude Code' }])
  })

  it('agent-scoped strips resolve values first logged by the parent, with its own tool dedup', async () => {
    const files = await stripsOf('sess-a', { agentId: 'abc123' })
    expect(files).toMatchObject([
      { timestamp: '2026-07-14T10:01:00.000Z', file_path: 'System Prompt', memory_type: '', model: 'claude-sonnet-5',
        content: 'You are an agent\n\nYou are Claude Code', kind: 'main' },
      { timestamp: '2026-07-14T10:01:00.000Z', file_path: 'System Tools', memory_type: '1 tool', model: 'claude-sonnet-5',
        content: '## Read\n\nreads', kind: 'main' }, // $ref'd tool set — still the agent's first sight
    ])
  })

  // A named teammate's transcript is `agent-a<name>-<16hex>` while its header reads `<name>@<team>`
  it('read() matches a named teammate whose header spells the id differently', async () => {
    const base = { type: 'api-request', url: 'POST /v1/messages', status: 200, request: { model: 'claude-opus-5', messages: [] } }
    fs.writeFileSync(path.join(dir, 'sess-t.requests.jsonl'), [
      { ...base, timestamp: '2026-07-14T10:00:00.000Z' },
      { ...base, timestamp: '2026-07-14T10:01:00.000Z', requestHeaders: { 'x-claude-code-agent-id': 'split-dashboard-store@session-4d7fa845' } },
    ].map(r => JSON.stringify(r)).join('\n') + '\n')

    const agent = await new RequestFile('sess-t', { dir, agentId: 'asplit-dashboard-store-6d7f6209f0c830ac' }).read()
    expect(agent.map(r => r.timestamp)).toEqual(['2026-07-14T10:01:00.000Z'])
    const main = await new RequestFile('sess-t', { dir }).read()
    expect(main.map(r => r.timestamp)).toEqual(['2026-07-14T10:00:00.000Z'])
  })

  it('unscoped strips skip the subagent record', async () => {
    const files = await stripsOf('sess-a')
    expect(files.map(f => f.content)).toEqual(['You are Claude Code', '## Read\n\nreads']) // no "You are an agent" — that prompt is not the session's
  })
})

