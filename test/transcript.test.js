import { describe, it, expect } from 'vitest'
import { flatten, groupTurns, systemGroups, mcpGroupParts, latestServers, tokenPoints, cycleDurations, isContextTurn, unloggedRequestsVersion, contextTokens } from '../src/renderer/sessions/view/transcript.js'
import { countTokens } from '../src/shared/tokenizer/claudeTokenizer.js'
import { parseCommand, compactTitle, persistedOutput, attachmentView, advisorTitle } from '../src/renderer/sessions/view/labels.js'
import { SessionParser } from '../src/main/sessions/SessionParser.js'

describe('parseCommand', () => {
  it('parses a slash-command record', () => {
    const cmd = parseCommand('<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args>opus</command-args>')
    expect(cmd).toMatchObject({ name: '/model', args: 'opus' })
  })

  it('parses a caveat-prefixed command record', () => {
    const cmd = parseCommand('<local-command-caveat>Caveat: local commands.</local-command-caveat>\n<command-name>/clear</command-name>')
    expect(cmd).toMatchObject({ name: '/clear', caveat: 'Caveat: local commands.' })
  })

  it('parses a standalone stdout record', () => {
    expect(parseCommand('<local-command-stdout>Set model to opus</local-command-stdout>').stdout).toBe('Set model to opus')
  })

  it('ignores prose that merely mentions a command tag mid-text', () => {
    expect(parseCommand('the separate `<local-command-stdout>` message stays headerless')).toBe(null)
    expect(parseCommand('we parse the <command-name> tag here')).toBe(null)
  })
})

describe('flatten — advisor calls', () => {
  it('shows the call as its result, titled with the model and tokens from the usage iterations', () => {
    const usage  = { iterations: [{ type: 'message' }, { type: 'advisor_message', model: 'claude-fable-5-2', input_tokens: 87594, cache_read_input_tokens: 0, output_tokens: 5474 }] }
    const record = (uuid, block) => ({ type: 'assistant', uuid, timestamp: '2026-11-14T09:00:00.000Z', message: { id: 'm1', role: 'assistant', content: [block], usage } })
    const turns  = flatten([
      record('a1', { type: 'server_tool_use', id: 'srv1', name: 'advisor', input: {} }),
      record('a2', { type: 'advisor_tool_result', tool_use_id: 'srv1', content: { type: 'advisor_redacted_result', encrypted_content: 'Es==' } }),
    ])
    expect(turns).toHaveLength(1)
    expect(advisorTitle(turns[0].blocks[0])).toBe('Advisor (claude-fable-5-2) · 87.6k in / 5.5k out · advisor_tool_result')
  })
})

describe('flatten — encrypted thinking', () => {
  const assistant = content => ({ type: 'assistant', uuid: 'a1', timestamp: '2026-09-21T09:00:00.000Z', message: { role: 'assistant', content } })

  it('keeps a signature-only thinking block as one redacted marker', () => {
    const turns = flatten([assistant([{ type: 'thinking', thinking: '', signature: 'sig==' }, { type: 'text', text: 'ok' }])])
    expect(turns[0].blocks).toEqual([{ type: 'thinking', redacted: 1 }, { type: 'text', text: 'ok' }])
  })

  it('collapses a run of them into a single counted marker', () => {
    const turns = flatten([assistant([{ type: 'thinking', thinking: '' }, { type: 'thinking', thinking: '  ' }, { type: 'thinking', thinking: 'out loud' }])])
    expect(turns[0].blocks).toEqual([{ type: 'thinking', redacted: 2 }, { type: 'thinking', thinking: 'out loud' }])
  })
})

describe('flatten — tool call and thinking durations', () => {
  const prompt   = { type: 'user', uuid: 'u1', timestamp: '2026-09-21T09:00:00.000Z', message: { role: 'user', content: 'go' } }
  const thinking = { type: 'assistant', uuid: 'a1', timestamp: '2026-09-21T09:00:12.000Z', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'hmm' }] } }
  const call     = { type: 'assistant', uuid: 'a2', timestamp: '2026-09-21T09:00:12.010Z', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: {} }] } }
  const result   = { type: 'user', uuid: 'r1', timestamp: '2026-09-21T09:00:15.010Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'ok' }] } }

  it('times thinking from the previous record and a tool call until its result', () => {
    const turns = flatten([prompt, thinking, call, result])
    expect(turns[1].blocks[0].duration).toBe(12_000)
    expect(turns[2].blocks[0].duration).toBe(3_000)
  })

  it('leaves them untimed with nothing to measure from', () => {
    const turns = flatten([thinking, call])
    expect(turns[0].blocks[0].duration).toBeUndefined()
    expect(turns[1].blocks[0].duration).toBeUndefined()
  })
})

describe('flatten — a structured answer', () => {
  const record = (type, uuid, content) => ({ type, uuid, timestamp: '2026-11-23T09:00:00.000Z', message: { role: type, content } })
  const call   = (id, input) => record('assistant', id, [{ type: 'tool_use', id, name: 'StructuredOutput', input }])
  const result = (id, content, failed) => record('user', `r-${id}`, [{ type: 'tool_result', tool_use_id: id, content, is_error: failed }])
  const prompt = record('user', 'u1', 'go')

  it('shows the answer as the reply closing Claude\'s card, not as a tool call', () => {
    const turns = flatten([prompt, call('a1', { written: 'done' }), result('a1', 'Structured output provided successfully'), { ...prompt, uuid: 'u2' }])
    expect(turns.map(t => t.blocks)).toEqual([[{ type: 'text', text: 'go' }], [{ type: 'structured_output', data: { written: 'done' } }], [{ type: 'text', text: 'go' }]])
    expect(groupTurns([...turns.slice(0, 2), { role: 'system', blocks: [{ type: 'instruction', it: {} }] }, turns[2]]).map(g => g.kind)).toEqual(['user', 'assistant', 'system', 'user'])
  })

  it('keeps a call the form rejected as a tool call with its error', () => {
    const turns = flatten([call('a1', { written: 1 }), result('a1', 'Output does not match the schema', true), call('a2', { written: 'done' })])
    expect(turns.map(t => t.blocks[0])).toMatchObject([{ type: 'tool_use', result: { is_error: true } }, { type: 'structured_output', data: { written: 'done' } }])
  })
})

describe('flatten — skill companion records', () => {
  const call   = { type: 'assistant', uuid: 'a1', timestamp: '2026-09-22T00:02:00.000Z', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu1', name: 'Skill', input: { skill: 'claude-api' } }] } }
  const result = { type: 'user', uuid: 'r1', timestamp: '2026-09-22T00:02:01.385Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'Launching skill: claude-api' }] } }
  const body   = { type: 'user', uuid: 'c1', timestamp: '2026-09-22T00:02:01.383Z', isMeta: true, turnCompanion: true, sourceToolUseID: 'tu1', message: { role: 'user', content: [{ type: 'text', text: '# Building with Claude' }] } }

  it('counts a Skill call among tool calls and as a skill', () => {
    const parser = new SessionParser({ sessionId: 's1', filePath: 's1.jsonl' })
    for (const l of [call, result, body]) parser.feed(structuredClone(l))
    expect(parser.meta).toMatchObject({ toolCalls: 1, skillCalls: 1 })
  })

  it('folds the skill body into the Skill call result instead of a meta note', () => {
    const turns = flatten([call, result, body])
    expect(turns).toHaveLength(1)
    expect(turns[0].blocks[0].result.content).toEqual([{ type: 'text', text: 'Launching skill: claude-api' }, { type: 'text', text: '# Building with Claude' }])
  })

  it('folds a slash-command skill body into the command turn', () => {
    const cmd  = { type: 'user', uuid: 'u1', timestamp: '2026-09-23T18:50:38.018Z', message: { role: 'user', content: '<command-message>hire</command-message>\n<command-name>/hire</command-name>' } }
    const body = { type: 'user', uuid: 'c2', parentUuid: 'u1', timestamp: '2026-09-23T18:50:38.018Z', isMeta: true, turnCompanion: true, message: { role: 'user', content: [{ type: 'text', text: '# Writing a job' }] } }
    const turns = flatten([cmd, body])
    expect(turns).toHaveLength(1)
    expect(turns[0].blocks[0]).toEqual({ type: 'skill', name: 'hire', text: '# Writing a job' })

    const parser = new SessionParser({ sessionId: 's1', filePath: 's1.jsonl' })
    for (const l of [cmd, body]) parser.feed(structuredClone(l))
    expect(parser.meta).toMatchObject({ toolCalls: 0, skillCalls: 1, firstUserPrompt: null })
  })

  it('keeps a companion after an assistant turn as a System note', () => {
    const reply = { type: 'assistant', uuid: 'a2', timestamp: '2026-09-28T00:53:26.000Z', message: { role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: 'sig==' }] } }
    const nudge = { type: 'user', uuid: 'c3', parentUuid: 'a2', timestamp: '2026-09-28T00:53:26.679Z', isMeta: true, turnCompanion: true, message: { role: 'user', content: '[Your previous response had no visible output. Please continue and produce a user-visible response.]' } }
    const turns = flatten([reply, nudge])
    expect(turns).toHaveLength(2)
    expect(turns[1]).toMatchObject({ role: 'system', blocks: [{ type: 'text', text: nudge.message.content }] })

    const parser = new SessionParser({ sessionId: 's1', filePath: 's1.jsonl' })
    for (const l of [reply, nudge]) parser.feed(structuredClone(l))
    expect(parser.meta).toMatchObject({ skillCalls: 0, firstUserPrompt: null })
  })
})

describe('flatten — what Claude Code writes in the model\'s name', () => {
  const synthetic = (uuid, text, extra) => ({ type: 'assistant', uuid, timestamp: '2026-09-28T20:51:19.685Z', ...extra, message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text }] } })

  it('shows the line closing a turn a hook stopped as a System notice beside its meta prompt, not a Claude reply', () => {
    const resume = { type: 'user', uuid: 'm1', timestamp: '2026-09-28T20:51:19.685Z', isMeta: true, message: { role: 'user', content: 'Continue from where you left off.' } }
    const groups = groupTurns(flatten([resume, synthetic('s1', 'No response requested.')]))
    expect(groups.map(g => g.kind)).toEqual(['system'])
    expect(groups[0].turns[1]).toMatchObject({ role: 'system', blocks: [{ type: 'system', title: 'No response requested.', level: null }] })
  })

  it('shows an API error as an error notice', () => {
    const [turn] = flatten([synthetic('s2', 'API Error: 529 Overloaded', { isApiErrorMessage: true })])
    expect(turn.blocks).toEqual([{ type: 'system', title: 'API Error: 529 Overloaded', level: 'error', folded: false }])
  })
})

describe('SessionParser — effort', () => {
  it('collects distinct effort levels, preferring perTurnEffort and falling back to effort', () => {
    const reply = (id, fields) => ({ type: 'assistant', uuid: id, timestamp: '2026-09-28T00:00:00.000Z', ...fields, message: { id, role: 'assistant', model: 'claude-opus-5-5', content: [] } })
    const parser = new SessionParser({ sessionId: 's1', filePath: 's1.jsonl' })
    const lines = [
      reply('a1', { effort: 'high' }),
      reply('a2', { effort: 'high', perTurnEffort: null }),
      reply('a3', { effort: 'high', perTurnEffort: 'xhigh' }),
      reply('a4', {}),
    ]
    for (const l of lines) parser.feed(l)
    expect(parser.meta.efforts).toEqual(['high', 'xhigh'])
  })
})

describe('SessionParser — experiment', () => {
  it('reads the session\'s experiment id, unwrapping the old v1 form, and ignores a blank one', () => {
    const experimentOf = (...ids) => {
      const parser = new SessionParser({ sessionId: 's1', filePath: 's1.jsonl' })
      for (const atis of ids) {
        parser.feed({ type: 'atis-latch', atis, sessionId: 's1' })
      }
      return parser.meta.experiment
    }
    expect(experimentOf('')).toBe(null)
    expect(experimentOf('06b45b2ae5149077', '')).toBe('06b45b2ae5149077')
    expect(experimentOf('v1.e8ea04fa13f77d5e.CICzNGsllVAYtGoZ.8e9298b0.mpucUk')).toBe('e8ea04fa13f77d5e')
  })
})

describe('SessionParser — startedByHuman', () => {
  const startedBy = (...records) => {
    const parser = new SessionParser({ sessionId: 's1', filePath: 's1.jsonl' })
    for (const r of records) {
      parser.feed({ type: 'user', timestamp: '2026-12-06T10:00:00.000Z', message: { role: 'user', content: 'hi' }, ...r })
    }
    return parser.meta.startedByHuman
  }

  it('marks a session whose first prompt Claude Code marked as a person\'s', () => {
    expect(startedBy({ origin: { kind: 'human' }, turnOrigin: 'human' })).toBe(true)
    expect(startedBy({ isMeta: true }, { turnOrigin: 'human' })).toBe(true)
  })

  it('decides by the prompt after an unmarked slash command (/model, or /clear starting the file)', () => {
    expect(startedBy({ message: { role: 'user', content: '<command-name>/clear</command-name>' } }, { turnOrigin: 'human' })).toBe(true)
  })

  it('leaves it unmarked without the mark, even when a later prompt has it', () => {
    expect(startedBy({ turnOrigin: 'sdk' }, { origin: { kind: 'human' } })).toBe(false)
    expect(startedBy({})).toBe(false)
  })

  it('collects only marked prompts for a search', () => {
    const parser = new SessionParser({ sessionId: 's1', filePath: 's1.jsonl', prompts: true })
    for (const [content, mark] of [['typed', { turnOrigin: 'human' }], ['from a peer', { turnOrigin: 'sdk' }], ['old CLI', {}]]) {
      parser.feed({ type: 'user', timestamp: '2026-12-06T10:00:00.000Z', message: { role: 'user', content }, ...mark })
    }
    expect(parser.meta.prompts).toEqual(['typed'])
  })
})

describe('SessionParser — continuesFrom / continuesTo', () => {
  const user = (uuid, timestamp) => ({ type: 'user', uuid, timestamp, message: { role: 'user', content: 'hi' } })
  const lines = [user('u1', '2026-09-25T10:00:00.000Z'), user('u2', '2026-09-26T14:32:00.000Z'), user('u3', '2026-09-28T09:00:00.000Z')]
  const range = { start: Date.parse('2026-09-28T00:00:00.000Z'), end: Date.parse('2026-09-28T23:59:59.999Z') }

  it('records the latest activity before the period', () => {
    const parser = new SessionParser({ sessionId: 's1', filePath: 's1.jsonl', range })
    for (const l of lines) parser.feed(l)
    expect(parser.meta.continuesFrom).toBe(Date.parse('2026-09-26T14:32:00.000Z'))
  })

  it('records the earliest activity after the period', () => {
    const parser = new SessionParser({ sessionId: 's1', filePath: 's1.jsonl', range: { start: Date.parse('2026-09-25T00:00:00.000Z'), end: Date.parse('2026-09-25T23:59:59.999Z') } })
    for (const l of lines) parser.feed(l)
    expect(parser.meta.continuesTo).toBe(Date.parse('2026-09-26T14:32:00.000Z'))
  })

  it('counts a reply streamed across midnight once, in the day it began, plus any growth after', () => {
    const reply = (timestamp, output) => ({ type: 'assistant', uuid: `a-${timestamp}`, timestamp, message: { id: 'm1', role: 'assistant', model: 'claude-opus-5-5', content: [], usage: { input_tokens: 2, cache_read_input_tokens: 1000, output_tokens: output } } })
    const day = d => ({ start: Date.parse(`${d}T00:00:00.000Z`), end: Date.parse(`${d}T23:59:59.999Z`) })
    const tokensOn = d => {
      const parser = new SessionParser({ sessionId: 's1', filePath: 's1.jsonl', range: day(d) })
      for (const l of [reply('2026-09-30T23:59:59.500Z', 300), reply('2026-10-01T00:00:00.500Z', 358)]) parser.feed(l)
      return parser.meta.tokens
    }
    expect(tokensOn('2026-09-30')).toMatchObject({ input: 2, cacheRead: 1000, output: 300 })
    expect(tokensOn('2026-10-01')).toMatchObject({ input: 0, cacheRead: 0, output: 58 })
  })

  it('records the resumes in the period: the requests logged whole, past the session’s first', () => {
    const request = (timestamp, base) => ({ type: 'api-request', timestamp, querySource: 'repl_main_thread', ...base && { base } })
    const records = [lines[0], request('2026-09-25T10:00:01.000Z'), lines[1], request('2026-09-26T14:32:01.000Z', 'r1'), lines[2], request('2026-09-28T09:00:01.000Z')]
    const resumesIn = range => {
      const parser = new SessionParser({ sessionId: 's1', filePath: 's1.jsonl', range })
      for (const l of records) parser.feed(l)
      return parser.meta.resumes
    }
    expect(resumesIn(range)).toEqual([Date.parse('2026-09-28T09:00:01.000Z')])
    expect(resumesIn({ start: Date.parse('2026-09-25T00:00:00.000Z'), end: Date.parse('2026-09-26T23:59:59.999Z') })).toEqual([])
  })

  it('does not take a rewind to the first prompt for a resume, though its request is logged whole too', () => {
    const request = timestamp => ({ type: 'api-request', timestamp, querySource: 'repl_main_thread' })
    const rewind  = { type: 'last-prompt', leafUuid: '00000000-0000-0000-0000-000000000000', explicit: true, sessionId: 's1' }
    const parser  = new SessionParser({ sessionId: 's1', filePath: 's1.jsonl' })
    for (const l of [lines[0], request('2026-09-25T10:00:01.000Z'), lines[1], rewind, request('2026-09-26T14:32:01.000Z'), lines[2], request('2026-09-28T09:00:01.000Z')]) {
      parser.feed(l)
    }
    expect(parser.meta.resumes).toEqual([Date.parse('2026-09-28T09:00:01.000Z')])
  })

  it('does not take the request after a compaction for a resume either', () => {
    const request = timestamp => ({ type: 'api-request', timestamp, querySource: 'repl_main_thread' })
    const compact = { type: 'system', subtype: 'compact_boundary', timestamp: '2026-09-26T14:32:00.000Z', compactMetadata: { trigger: 'auto', preTokens: 150000 } }
    const parser  = new SessionParser({ sessionId: 's1', filePath: 's1.jsonl' })
    for (const l of [lines[0], request('2026-09-25T10:00:01.000Z'), lines[1], compact, request('2026-09-26T14:32:01.000Z'), lines[2], request('2026-09-28T09:00:01.000Z')]) {
      parser.feed(l)
    }
    expect(parser.meta.resumes).toEqual([Date.parse('2026-09-28T09:00:01.000Z')])
  })

  it('stays null for a whole-file parse', () => {
    const parser = new SessionParser({ sessionId: 's1', filePath: 's1.jsonl' })
    for (const l of lines) parser.feed(l)
    expect(parser.meta.continuesFrom).toBeNull()
    expect(parser.meta.continuesTo).toBeNull()
  })
})

describe('flatten — a prompt\'s context', () => {
  const at = ms => new Date(Date.UTC(2026, 10, 6, 10, 0, 0, ms)).toISOString()
  const prompt = (uuid, ms, text = 'hi') => ({ type: 'user', uuid, timestamp: at(ms), message: { role: 'user', content: text } })
  const reply = (uuid, ms) => ({ type: 'assistant', uuid, timestamp: at(ms), message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } })
  const att = (uuid, ms, type = 'skill_listing') => ({ type: 'attachment', uuid, timestamp: at(ms), attachment: { type, content: 'x', filename: 'a.md' } })
  const order = items => flatten(items).flatMap(t => t.blocks.map(b => b.attachment?.type ?? t.role))

  it('leads the prompt when the clock tied them', () => {
    expect(order([att('a', 786, 'environment'), prompt('p', 787), att('b', 787), reply('r', 900)])).toEqual(['environment', 'skill_listing', 'user', 'assistant'])
  })

  it('leads the prompt when logged just after it', () => {
    expect(order([prompt('p', 787), att('b', 811, 'date'), reply('r', 900)])).toEqual(['date', 'user', 'assistant'])
  })

  it('reads the same either way the clock went', () => {
    const before = flatten([att('b', 786), prompt('p', 787), reply('r', 900)])
    const tied   = flatten([prompt('p', 787), att('b', 787), reply('r', 900)])
    expect(groupTurns(tied).map(g => g.kind)).toEqual(groupTurns(before).map(g => g.kind))
    expect(groupTurns(tied).map(g => g.kind)).toEqual(['system', 'user', 'assistant'])
  })

  it('joins what the prompt\'s request sent, above the prompt', () => {
    const strip = { timestamp: at(867), file_path: 'System Prompt', content: 'x', hash: 'h' }
    const mcp = [{ startedAt: at(867), servers: [{ name: 'docs', status: 'connected' }] }]
    const turns = flatten([prompt('p', 787), att('b', 787, 'mcp_instructions_delta'), reply('r', 900)], { loop: [strip], mcp })
    const [row] = groupTurns(turns)
    expect(row.kind).toBe('system')
    expect(row.turns.flatMap(t => t.blocks.map(b => b.type))).toEqual(['attachment', 'mcp', 'instruction'])
  })

  it('does the same for a later prompt', () => {
    const items = [prompt('p1', 0), reply('r1', 100), prompt('p2', 500), att('b', 510, 'date'), reply('r2', 600)]
    expect(order(items)).toEqual(['user', 'assistant', 'date', 'user', 'assistant'])
  })

  it('leaves the user\'s own context with the prompt', () => {
    const file = { ...att('f', 788, 'file'), attachment: { type: 'file', displayPath: 'a.md', content: { file: { content: 'x' } } } }
    const [you] = groupTurns(flatten([prompt('p', 787), file, att('b', 789), reply('r', 900)])).filter(g => g.kind === 'user')
    expect(you.turns.flatMap(t => t.blocks.map(b => b.attachment?.type ?? 'text'))).toEqual(['text', 'file'])
  })

  it('keeps a resumed session\'s context away from the prompt that went unanswered', () => {
    const items = [prompt('p1', 0), att('b', 5000, 'environment'), prompt('p2', 5001), reply('r', 5100)]
    expect(order(items)).toEqual(['user', 'environment', 'user', 'assistant'])
  })

  it('keeps it away when the unanswered prompt\'s own context ran into it', () => {
    const items = [prompt('p1', 0), att('a', 500, 'date'), att('b', 5000, 'environment'), prompt('p2', 5001), reply('r', 5100)]
    expect(order(items)).toEqual(['user', 'date', 'environment', 'user', 'assistant'])
  })

  it('leads the prompt however late it was logged, when the reply follows', () => {
    expect(order([prompt('p', 0), att('b', 5000, 'date'), reply('r', 5100)])).toEqual(['date', 'user', 'assistant'])
  })

  it('leads a prompt still waiting for its reply', () => {
    expect(order([prompt('p', 0), att('b', 10, 'date')])).toEqual(['date', 'user'])
  })

  it('looks for the reply past a notice', () => {
    const notice = { type: 'system', subtype: 'informational', uuid: 'n', timestamp: at(50), content: 'note' }
    expect(order([prompt('p', 0), att('b', 10, 'date'), notice, reply('r', 100)])).toEqual(['date', 'user', 'system', 'assistant'])
  })

  it('leaves a directive where it is, and what follows it', () => {
    const directive = { type: 'attachment', uuid: 'd', timestamp: at(790), attachment: { type: 'plan_mode' } }
    expect(order([prompt('p', 787), directive, att('b', 791), reply('r', 900)])).toEqual(['user', 'plan_mode', 'skill_listing', 'assistant'])
  })

  it('backdates what it moves, keeping the turns in time order', () => {
    const stamps = flatten([prompt('p', 787), att('b', 811), reply('r', 900)]).map(t => t.ts)
    expect(stamps).toEqual([...stamps].sort((a, b) => a - b))
  })
})

describe('systemGroups', () => {
  const strip = (file_path, rest = {}) => ({ type: 'instruction', it: { file_path, content: `${file_path} text`, ...rest } })
  const att = (type, rest = {}) => ({ type: 'attachment', folded: true, attachment: { type, ...rest }, rendered: [{ content: `${type} text` }] })
  const mcp = { type: 'mcp', turn: { servers: [{ name: 'a', status: 'connected' }] } }
  const long = 'x'.repeat(101) // what an attachment's body is read from
  const groups = blocks => systemGroups([{ blocks }])

  it('sorts a row by what each thing is, in request order', () => {
    const found = groups([
      att('environment', { dir: 'D:\\project', text: long }), att('output_style_instructions', { name: 'persona', text: long }), att('skill_listing', { content: 'x', skillCount: 11 }), att('agent_listing_delta', { addedTypes: ['a', 'b'] }), att('mcp_instructions_delta', { addedBlocks: ['x'], addedNames: ['a'] }),
      mcp,
      strip('System Prompt'), strip('D:\\role.md', { name: 'D:\\role.md', memory_type: 'your role' }), strip('MEMORY', { name: 'MEMORY.md' }),
      strip('System Tools', { count: 11 }), strip('MCP Tools', { count: 7 }), strip('Deferred Tools', { count: 3 }),
      strip('Attribution'),
    ])
    expect(found.map(g => [g.key, g.blocks.length])).toEqual([['prompt', 2], ['tools', 3], ['mcp', 2], ['memory', 2], ['listings', 2], ['context', 2]])
    expect(found.map(g => g.title)).toEqual([
      'System Prompt (+ output style)',
      'Tools: 11 system, 7 MCP, 3 deferred',
      'MCP instructions',
      'Memory files: 2 files',
      'Skills & agents: 11 skills, 2 agent types',
      'Session context: environment, attribution',
    ])
  })

  it('titles the tools defined anew as changed, apart from the added ones', () => {
    const titles = (...strips) => groups(strips).map(g => g.title)
    expect(titles(strip('System Tools', { count: 0, changed: 1 }))).toEqual(['Tools: 1 changed'])
    expect(titles(strip('System Tools', { count: 0, changed: 1 }), strip('MCP Tools', { count: 2, changed: 1 }))).toEqual(['Tools: 2 MCP, 2 changed'])
  })

  it('lists the system prompt above its output style, whichever came first', () => {
    const [group] = groups([att('output_style_instructions', { name: 'persona', text: long }), strip('System Prompt')])
    expect(group.blocks.map(b => b.type)).toEqual(['instruction', 'attachment'])
  })

  it("lists a file an SDK app put in its own system prompt under the prompt, not the memory files", () => {
    const found = groups([strip('System Prompt'), strip('board-format.md', { memory_type: 'the board format', inPrompt: true })])
    expect(found.map(g => [g.key, g.blocks.length, g.title])).toEqual([['prompt', 2, 'System Prompt: 1 file']])
  })

  it('sums what each group costs, an MCP server costing nothing', () => {
    const blocks = [strip('MCP Instructions'), mcp]
    expect(groups(blocks)).toMatchObject([{ key: 'mcp', tokens: countTokens('MCP Instructions text') }])
  })

  it('leaves out directives and notices, which stay messages', () => {
    const directive = { ...att('plan_mode'), folded: false }
    expect(groups([directive, { type: 'system', folded: true, title: 'Note' }, { type: 'text', text: 'hi' }])).toEqual([])
  })

  it('names each kind of session context once', () => {
    const edit = () => att('edited_text_file', { filename: 'a.md', snippet: long })
    expect(groups([edit(), edit(), strip('Attribution')])[0].title).toBe('Session context: edited text file, attribution')
  })

  // Older transcripts log no requests, so the attachment is all there is of a file loaded mid-session
  it('counts a file loaded mid-session among the memory files', () => {
    const loaded = att('nested_memory', { path: 'D:\\project\\.claude\\rules\\api.md', content: { content: long } })
    expect(groups([loaded])).toMatchObject([{ key: 'memory', title: 'Memory files: 1 file' }])
  })

  it('titles deferred-tool updates that added none', () => {
    const update = () => att('deferred_tools_delta', { addedNames: [], removedNames: ['x'] })
    expect(groups([update(), update()])[0].title).toBe('Deferred tools')
  })

  it('counts an attachment with no renderer of its own by the text the model read, not its record', () => {
    const record   = { type: 'environment', snapshot: { platform: 'win32', shell: 'bash' } }
    const rendered = [{ content: '<system-reminder>\n# Environment\nYou have been invoked on win32\n</system-reminder>' }]
    const text     = '# Environment\nYou have been invoked on win32'
    expect(attachmentView(record, rendered)).toMatchObject({ title: 'Environment', body: text, raw: false })
    expect(attachmentView(record).raw).toBe(true) // an older transcript logs no text: the record shows, uncounted
    expect(groups([{ ...att('environment', record), rendered }])).toMatchObject([{ key: 'context', tokens: countTokens(text) }])
  })

  it('hands an unsent attachment to the session context only when that group is there', () => {
    const unsent = { ...att('credential_org', { organizationUuid: 'x' }), rendered: undefined, unsent: true }
    expect(groups([unsent, strip('System Prompt')]).map(g => g.key)).toEqual(['prompt'])
    expect(groups([unsent, strip('Attribution')])[0].blocks).toHaveLength(2)
  })
})

describe('latestServers', () => {
  it('counts a server in two blocks once, as the later one has it', () => {
    const first = { servers: [{ name: 'docs', status: 'pending' }, { name: 'mail', status: 'connected' }] }
    const change = { servers: [{ name: 'docs', status: 'connected' }] }
    expect(latestServers([first, change])).toEqual([{ name: 'docs', status: 'connected' }, { name: 'mail', status: 'connected' }])
  })
})

describe('mcpGroupParts', () => {
  const servers = { type: 'mcp', turn: { servers: [{ name: 'docs' }, { name: 'mail' }] } }
  const delta = (...names) => ({ type: 'attachment', attachment: { type: 'mcp_instructions_delta', addedNames: names, addedBlocks: names.map(n => `## ${n}\n${n} text`) } })

  it('puts each server\'s instructions under its name', () => {
    const { instructions, rest } = mcpGroupParts([servers, delta('docs', 'mail')])
    expect(instructions.get('docs')).toBe('docs text')
    expect(instructions.get('mail')).toBe('mail text')
    expect(rest).toEqual([])
  })

  it('reads them off a request\'s strip too', () => {
    const strip = { type: 'instruction', it: { file_path: 'MCP Instructions', items: [{ name: 'docs', content: 'docs text' }] } }
    expect(mcpGroupParts([servers, strip]).instructions.get('docs')).toBe('docs text')
  })

  it('keeps a listing as its own row when it names a server the group lacks', () => {
    const listing = delta('docs', 'gone')
    const { instructions, rest } = mcpGroupParts([servers, listing])
    expect(instructions.size).toBe(0)
    expect(rest).toEqual([listing])
  })

  it('keeps a listing with no sections, as a removal is', () => {
    const removal = { type: 'attachment', attachment: { type: 'mcp_instructions_delta', removedNames: ['docs'] } }
    expect(mcpGroupParts([servers, removal]).rest).toEqual([removal])
  })
})

describe('flatten — tool results', () => {
  it('keeps a result whose call lies outside the loaded period', () => {
    const result = { type: 'user', uuid: 'r1', timestamp: '2026-09-23T00:00:05.000Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu0', content: 'late' }] } }
    expect(flatten([result])).toMatchObject([{ role: 'tool', blocks: [{ type: 'tool_result', content: 'late' }] }])
  })
})

describe('flatten — system records', () => {
  const ts = '2026-09-23T00:00:00.000Z'
  const reply = { type: 'assistant', uuid: 'a1', timestamp: ts, message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] } }

  it('shows the printed text as the note body, keeping a recap apart from the routine notices', () => {
    const recap = { type: 'system', subtype: 'away_summary', uuid: 's1', timestamp: ts, level: 'info', content: 'You asked to…' }
    expect(flatten([recap])[0].blocks).toEqual([{ type: 'system', title: 'Away summary', body: 'You asked to…', level: null, subtype: 'away_summary', folded: false }])
  })

  it('shows a notice with no text as its payload, without the envelope', () => {
    const err = { type: 'system', subtype: 'api_error', uuid: 's1', cwd: 'D:\\app', timestamp: ts, level: 'error', error: { formatted: 'Unable to connect to API (ECONNRESET)' }, retryAttempt: 1 }
    expect(flatten([err])[0].blocks).toEqual([{ type: 'system', title: 'API error', body: JSON.stringify({ error: err.error, retryAttempt: 1 }, null, 2), level: 'error', subtype: 'api_error', folded: false }])
  })

  it('shows a notice after a finished reply as a System row', () => {
    const hooks = { type: 'system', subtype: 'stop_hook_summary', uuid: 's1', timestamp: ts, hookCount: 0 }
    expect(groupTurns(flatten([reply, hooks])).map(g => g.kind)).toEqual(['assistant', 'system'])
  })

  it('skips the CLI\'s turn timing', () => {
    expect(flatten([{ type: 'system', subtype: 'turn_duration', uuid: 's1', timestamp: ts, durationMs: 3550 }])).toEqual([])
  })

  it('keeps a tagless local command as a plain note', () => {
    const exit = { type: 'system', subtype: 'local_command', uuid: 's1', timestamp: ts, content: '/exit' }
    expect(flatten([exit])[0].blocks[0]).toMatchObject({ type: 'system', title: 'Local command', body: '/exit' })
  })

  it('raises a stop hook summary to a warning only when a hook failed', () => {
    const summary = hookErrors => ({ type: 'system', subtype: 'stop_hook_summary', level: 'suggestion', uuid: 's1', timestamp: ts, hookCount: 1, hookErrors })
    expect(flatten([summary([])])[0].blocks[0]).toMatchObject({ level: null, folded: true })
    expect(flatten([summary(['Failed to run: Plugin directory does not exist'])])[0].blocks[0]).toMatchObject({ level: 'warning', folded: false })
  })
})

describe('groupTurns — System rows', () => {
  const at = s => `2026-09-28T10:00:${String(s).padStart(2, '0')}.000Z`
  const att = (uuid, s, type) => ({ type: 'attachment', uuid, timestamp: at(s), attachment: { type } })
  const prompt = { type: 'user', uuid: 'u1', timestamp: at(1), message: { role: 'user', content: 'fix it' } }
  const call   = { type: 'assistant', uuid: 'a1', timestamp: at(3), message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: {} }] } }
  const result = { type: 'user', uuid: 'r1', timestamp: at(4), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'ok' }] } }
  const reply  = { type: 'assistant', uuid: 'a2', timestamp: at(6), message: { role: 'assistant', content: [{ type: 'text', text: 'Fixed.' }] } }

  it('splits Claude Code\'s context off the prompt, keeping the user\'s own with it', () => {
    const groups = groupTurns(flatten([att('i1', 0, 'selected_lines_in_ide'), prompt, att('d1', 2, 'date'), att('f1', 2, 'file'), att('e1', 2, 'environment')]))
    expect(groups.map(g => [g.kind, g.turns.flatMap(t => t.blocks.map(b => b.attachment?.type ?? b.text))])).toEqual([
      ['system', ['date', 'environment']],
      ['user', ['selected_lines_in_ide', 'fix it', 'file']],
    ])
  })

  it('folds what Claude Code injects mid-cycle into Claude\'s card rather than splitting it', () => {
    const groups = groupTurns(flatten([prompt, call, result, att('t1', 5, 'total_tokens_reminder'), reply]))
    expect(groups.map(g => g.kind)).toEqual(['user', 'assistant'])
    expect(groups[1].turns.map(t => t.role)).toEqual(['assistant', 'system', 'assistant'])
  })

  it('keeps a directive out of the folded context, beside its bookkeeping', () => {
    const hook = { type: 'attachment', uuid: 'h1', timestamp: at(2), attachment: { type: 'hook_success', hookName: 'SessionStart:startup', content: 'Speak your replies.' } }
    const turns = flatten([att('d1', 2, 'date'), hook, att('e1', 2, 'environment'), prompt])
    expect(turns.map(t => [isContextTurn(t), t.blocks.map(b => b.attachment?.type ?? b.text)])).toEqual([
      [true, ['date']], [false, ['hook_success']], [true, ['environment']], [false, ['fix it']],
    ])
  })

  it('folds a hook that told Claude nothing like any other bookkeeping', () => {
    const turns = flatten([att('h1', 2, 'some_future_type'), { type: 'attachment', uuid: 'h2', timestamp: at(2), attachment: { type: 'hook_success', hookName: 'Stop', content: '' } }])
    expect(turns.flatMap(t => t.blocks.map(b => b.folded))).toEqual([true, true])
  })

  it('gives System prompting Claude its own row, even mid-cycle', () => {
    const resume = { type: 'user', uuid: 'm1', timestamp: at(5), isMeta: true, message: { role: 'user', content: 'Continue from where you left off.' } }
    expect(groupTurns(flatten([prompt, call, result, resume, reply])).map(g => g.kind)).toEqual(['user', 'assistant', 'system', 'assistant'])
  })
})

describe('flatten — state changes', () => {
  const msg = (uuid, cwd) => ({ type: 'user', uuid, cwd, timestamp: '2026-07-24T00:48:55.000Z', message: { role: 'user', content: 'hi' } })
  const titles = items => flatten(items).flatMap(t => t.blocks).filter(b => b.type === 'system').map(b => b.title)

  it('notes a permission mode only when it changes', () => {
    const mode = m => ({ type: 'permission-mode', permissionMode: m })
    expect(titles([mode('default'), msg('u1'), mode('default'), mode('auto'), mode('auto')])).toEqual(['Permission mode → auto'])
  })

  it('notes a working directory change before the record that made it', () => {
    const turns = flatten([msg('u1', 'D:\\app'), msg('u2', 'D:\\app'), msg('u3', 'D:\\app\\.claude\\worktrees\\x')])
    expect(turns.map(t => t.uuid)).toEqual(['u1', 'u2', 'state-2', 'u3'])
    expect(turns[2].blocks[0].title).toBe('Working directory → D:\\app\\.claude\\worktrees\\x')
  })

  it('links a published artifact once', () => {
    const link = { type: 'frame-link', frameUrl: 'https://claude.ai/artifact/a1', title: 'Notes', timestamp: '2026-09-16T19:06:42.109Z' }
    const notes = flatten([link, { ...link }]).flatMap(t => t.blocks)
    expect(notes).toEqual([{ type: 'system', title: 'Artifact: Notes', url: 'https://claude.ai/artifact/a1', folded: true }])
  })
})

describe('flatten — compaction', () => {
  // As readSession delivers them: sorted by timestamp, so the summary lands just before its boundary
  const summary  = { type: 'user', uuid: 'u1', parentUuid: 'b1', timestamp: '2026-06-12T02:58:34.764Z', isCompactSummary: true, _tokenDelta: 9000, _tokenTotal: 200000, message: { role: 'user', content: 'This session is being continued…' } }
  const boundary = { type: 'system', subtype: 'compact_boundary', uuid: 'b1', timestamp: '2026-06-12T02:58:34.773Z', content: 'Conversation compacted', compactMetadata: { trigger: 'manual', preTokens: 188391 } }

  it('joins the boundary and its summary into one compact group, not a user message', () => {
    const turns = flatten([summary, boundary])
    expect(turns).toMatchObject([{ role: 'compact', tokenTotal: 200000, blocks: [{ type: 'compact', trigger: 'manual', preTokens: 188391, summary: 'This session is being continued…' }] }])
    expect(groupTurns(turns).map(g => g.kind)).toEqual(['compact'])
    expect(compactTitle(turns[0].blocks[0])).toBe('Conversation compacted (manual · 188.4k context tokens before · summarizing cost not logged)')
  })

  it('names what the proxy saw the summarizing call use, instead of a Proxy block', () => {
    const call = { timestamp: '2026-06-12T02:58:10.000Z', usage: { input_tokens: 57857, cache_creation_input_tokens: 33335, output_tokens: 2667 } }
    const turns = flatten([summary, boundary], { compacts: [call] })
    expect(turns).toHaveLength(1)
    expect(compactTitle(turns[0].blocks[0])).toBe('Conversation compacted (manual · 188.4k context tokens before · summarizing 93.9k tokens, no cache hit)')
  })

  it('takes the context size from what the compaction left, until the next reply', () => {
    const reply = { type: 'assistant', uuid: 'a2', timestamp: '2026-06-12T02:59:30.000Z', message: { id: 'm2', role: 'assistant', model: 'claude-opus-5-5', content: [], usage: { input_tokens: 2, cache_read_input_tokens: 20000, output_tokens: 10 } } }
    const parser = new SessionParser({ sessionId: 's1', filePath: 's1.jsonl' })
    parser.feed(structuredClone({ ...boundary, compactMetadata: { ...boundary.compactMetadata, postTokens: 17332 } }))
    expect(parser.meta).toMatchObject({ lastContextTokens: 17332, contextCompacted: true })
    parser.feed(structuredClone(reply))
    expect(parser.meta).toMatchObject({ lastContextTokens: 20002, contextCompacted: false })
  })

  it('adds the first System row to what the compaction left, which leaves out the resent instructions', () => {
    const strip = (timestamp, content) => ({ timestamp, content })
    const loop = [strip('t1', 'You are Claude Code.'), strip('t1', 'Read: reads a file.'), strip('t2', 'A changed CLAUDE.md')]
    const first = countTokens('You are Claude Code.') + countTokens('Read: reads a file.')
    expect(contextTokens({ lastContextTokens: 17332, contextCompacted: true }, { loop })).toBe(17332 + first)
    expect(contextTokens({ lastContextTokens: 17332, contextCompacted: true }, {})).toBe(17332)
    expect(contextTokens({ lastContextTokens: 20002, contextCompacted: false }, { loop })).toBe(20002)
  })

  it('names the model from the re-attached context when no reply follows', () => {
    const model = { type: 'attachment', uuid: 'a3', timestamp: '2026-06-12T02:58:34.770Z', attachment: { type: 'model', identity: { modelId: 'claude-opus-5-5' } } }
    const parser = new SessionParser({ sessionId: 's1', filePath: 's1.jsonl' })
    for (const l of [boundary, model]) parser.feed(structuredClone(l))
    expect(parser.finalize(0).models).toEqual(['claude-opus-5-5'])
  })

  it('joins a summary parented to attachments logged after the boundary', () => {
    const ctx   = { type: 'attachment', uuid: 'a1', parentUuid: 'b1', timestamp: '2026-06-12T02:58:34.770Z', attachment: { type: 'session_context' } }
    const date  = { type: 'attachment', uuid: 'a2', parentUuid: 'a1', timestamp: '2026-06-12T02:58:34.770Z', attachment: { type: 'date' } }
    const turns = flatten([{ ...summary, parentUuid: 'a2' }, ctx, date, boundary])
    expect(turns.filter(t => t.role === 'compact')).toMatchObject([{ blocks: [{ trigger: 'manual', summary: 'This session is being continued…' }] }])
  })

  it('shows a typed /compact once, as its command', () => {
    const typed   = { type: 'user', uuid: 'c0', promptId: 'p1', timestamp: '2026-06-12T02:58:00.000Z', message: { role: 'user', content: '/compact' } }
    const command = { type: 'user', uuid: 'c1', promptId: 'p1', timestamp: '2026-06-12T02:58:00.000Z', message: { role: 'user', content: '<command-name>/compact</command-name>\n<command-message>compact</command-message>' } }
    const prompt  = { type: 'user', uuid: 'c2', promptId: 'p2', timestamp: '2026-06-12T02:59:00.000Z', message: { role: 'user', content: '/compact is next' } }
    const parser = new SessionParser({ sessionId: 's1', filePath: 's1.jsonl' })
    const items  = [typed, command, prompt].map(l => structuredClone(l))
    for (const l of items) parser.feed(l)
    expect(flatten(items).map(t => t.uuid)).toEqual(['c1', 'c2'])
    expect(parser.meta.messageCount).toBe(2)
  })

  it('never takes the summary as the first prompt', () => {
    const prompt = { type: 'user', uuid: 'u2', timestamp: '2026-06-12T02:59:00.000Z', message: { role: 'user', content: 'next task' } }
    const parser = new SessionParser({ sessionId: 's1', filePath: 's1.jsonl' })
    for (const l of [summary, boundary, prompt]) parser.feed(structuredClone(l))
    expect(parser.meta.firstUserPrompt).toBe('next task')
  })
})

describe('partial compaction re-logging the preserved messages', () => {
  const call = { type: 'assistant', uuid: 'a1', timestamp: '2026-07-16T02:03:10.542Z', message: { id: 'm1', role: 'assistant', model: 'claude-opus-5', content: [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: {} }], usage: { input_tokens: 131, output_tokens: 814 } } }
  const copy = { ...call, parentUuid: 'x', message: { ...call.message, usage: { input_tokens: 0, output_tokens: 0 } } }

  it('counts and shows each record once, but still hands the copy to readSession', () => {
    const parser = new SessionParser({ sessionId: 's1', filePath: 's1.jsonl' })
    const items  = [call, copy].map(l => structuredClone(l))
    expect(items.map(l => parser.feed(l))).toEqual([true, true])
    expect(parser.meta).toMatchObject({ messageCount: 1, toolCalls: 1, tokens: { input: 131, output: 814 } })
    expect(flatten(items)).toMatchObject([{ uuid: 'a1', usage: { output_tokens: 814 } }])
  })
})

describe('persistedOutput', () => {
  it('links a saved output relative to the transcript dir, whatever OS wrote it', () => {
    const win = '<persisted-output>\nOutput too large (34.4KB). Full output saved to: C:\\Users\\me\\.claude\\projects\\D--app\\s1\\tool-results\\b3.txt\n\nPreview (first 2KB):\n…'
    const wsl = '<persisted-output>\nOutput too large (41.5KB). Full output saved to: /home/me/.claude/projects/-home-app/s1/tool-results/toolu_1.txt\n\nPreview'
    expect(persistedOutput(win)).toEqual({ path: 'C:\\Users\\me\\.claude\\projects\\D--app\\s1\\tool-results\\b3.txt', href: 's1/tool-results/b3.txt' })
    expect(persistedOutput(wsl).href).toBe('s1/tool-results/toolu_1.txt')
  })

  it('ignores output that merely mentions the phrase', () => {
    expect(persistedOutput('grep hit: Full output saved to: /etc/passwd')).toBeNull()
  })
})

describe('flatten — structured output', () => {
  it('drops the attachment echoing a StructuredOutput call', () => {
    const call = { type: 'assistant', uuid: 'a1', timestamp: '2026-09-23T00:00:00.000Z', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu1', name: 'StructuredOutput', input: { description: 'x' } }] } }
    const echo = { type: 'attachment', uuid: 'e1', timestamp: '2026-09-23T00:00:00.001Z', attachment: { type: 'structured_output', data: { description: 'x' }, toolUseID: 'tu1' } }
    expect(flatten([call, echo])).toHaveLength(1)
  })
})

describe('flatten — queued commands', () => {
  const queued = (attachment, uuid = 'q1') => ({ type: 'attachment', uuid, timestamp: '2026-07-30T00:41:09.674Z', attachment: { type: 'queued_command', ...attachment } })
  const assistant = { type: 'assistant', uuid: 'a1', timestamp: '2026-07-30T00:41:00.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } }

  it('renders a human-queued prompt as a user turn, not an attachment', () => {
    const turns = flatten([assistant, queued({ prompt: 'exclude the mcp test', commandMode: 'prompt', origin: { kind: 'human' } })])
    expect(turns[1]).toMatchObject({ role: 'user', queued: true, blocks: [{ type: 'text', text: 'exclude the mcp test' }] })
    expect(groupTurns(turns).map(g => g.kind)).toEqual(['assistant', 'user'])
  })

  it('renders older records with no origin as a user turn too', () => {
    expect(flatten([queued({ prompt: 'why?', commandMode: 'prompt' })])[0]).toMatchObject({ role: 'user', queued: true })
  })

  it('leaves harness- and agent-queued prompts as System messages, one per turn', () => {
    const items = [
      queued({ prompt: '<task-notification>…</task-notification>', commandMode: 'task-notification' }, 'q1'),
      queued({ prompt: 'from a peer', commandMode: 'prompt', origin: { kind: 'peer', from: 'simplify' } }, 'q2'),
    ]
    const turns = flatten(items)
    expect(turns.map(t => [t.role, t.blocks.map(b => b.type)])).toEqual([['system', ['attachment']], ['system', ['attachment']]])
    expect(turns.some(isContextTurn)).toBe(false)
  })

  it('shows a subagent report without its harness frame, and a task notification by its summary', () => {
    const report = attachmentView({ type: 'queued_command', commandMode: 'prompt', prompt: '<agent-message from="a1">\n[frame]\n  **Done**', origin: { kind: 'peer', from: 'a1', name: 'general-purpose', handback: true, handbackReportText: '**Done**' } })
    expect(report).toMatchObject({ title: 'Report from a1 (general-purpose)', markdown: '**Done**', collapsed: true })
    expect(report.body).toContain('[frame]') // the model read the frame, so its tokens still count
    const prompt = '<task-notification>\n<task-id>a1</task-id>\n<output-file>C:\\t\\a1.output</output-file>\n<status>completed</status>\n<summary>Agent "Port" finished</summary>\n<note>boilerplate</note>\n<result>see its report</result>\n<usage><subagent_tokens>52515</subagent_tokens><tool_uses>9</tool_uses><duration_ms>100727</duration_ms></usage>\n</task-notification>'
    expect(attachmentView({ type: 'queued_command', commandMode: 'task-notification', prompt })).toMatchObject({
      title: 'Agent "Port" finished',
      collapsed: true,
      markdown: 'see its report\n\ncompleted · 52.5k tokens · 9 tool uses · 1m 40s\n\nOutput: `C:\\t\\a1.output`',
    })
    const command = '<task-notification>\n<task-id>b1</task-id>\n<status>failed</status>\n<summary>Background command "dev" failed with exit code 143</summary>\n</task-notification>'
    expect(attachmentView({ type: 'queued_command', commandMode: 'task-notification', prompt: command }).collapsed).toBe(false)
  })
})

describe('flatten — a rewind', () => {
  // `n`: the prompt's number in Claude Code's prompt count
  const rec = (type, uuid, parentUuid, ts, n) => ({
    type, uuid, parentUuid, timestamp: `2026-11-04T16:${ts}.000Z`, message: { role: type, content: 'hi' },
    ...n && { origin: { kind: 'human' }, turnPosition: { promptIndex: n } },
  })
  const since = items => flatten(items).map(t => t.rewind?.since ?? null)
  const items = [rec('assistant', 'a0', null, '30:00'), rec('user', 'u1', 'a0', '41:42'), rec('assistant', 'a1', 'u1', '41:50'), rec('user', 'u2', 'a0', '42:44')]

  it('marks the prompt appended under the rewound-to record with when the dropped stretch began', () => {
    expect(since(items)).toEqual([null, null, null, Date.parse('2026-11-04T16:41:42.000Z')])
  })

  // Claude Code appends a prompt typed after a rewind to the start under the last record, so only its prompt count tells
  it('marks a prompt that restarts the prompt count, since the prompt it replaced', () => {
    const items = [rec('user', 'p1', null, '50:00', 1), rec('assistant', 'r1', 'p1', '50:01'), rec('user', 'p2', 'r1', '50:10', 2), rec('assistant', 'r2', 'p2', '50:11'), rec('user', 'p3', 'r2', '50:20', 1)]
    expect(since(items)).toEqual([null, null, null, null, Date.parse('2026-11-04T16:50:00.000Z')])
  })

  it('leaves copies sharing the original uuid unmarked', () => {
    expect(since([...items.slice(0, 2), items[1]])).toEqual([null, null, null])
  })
})

// A queued command is logged when consumed but timestamped when typed, so readSession's
// sort moves it back before lines logged before it — running totals must survive that.
describe('token totals around a back-dated queued command', () => {
  const at = s => `2026-07-30T00:41:${String(s).padStart(2, '0')}.000Z`
  const usage = (input, output) => ({ input_tokens: input, output_tokens: output, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 })
  const lines = [
    { type: 'user', uuid: 'u1', timestamp: at(0), message: { role: 'user', content: 'hi' } },
    { type: 'assistant', uuid: 'a1', timestamp: at(1), message: { id: 'm1', model: 'claude-opus-5', usage: usage(100, 10), content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] } },
    { type: 'user', uuid: 'r1', timestamp: at(1), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } },
    { type: 'assistant', uuid: 'a2', timestamp: at(6), message: { id: 'm2', model: 'claude-opus-5', usage: usage(200, 20), content: [{ type: 'tool_use', id: 't2', name: 'Read', input: {} }] } },
    { type: 'user', uuid: 'r2', timestamp: at(6), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't2', content: 'ok' }] } },
    { type: 'attachment', uuid: 'q1', timestamp: at(3), attachment: { type: 'queued_command', prompt: 'wait, don\'t do that', commandMode: 'prompt', origin: { kind: 'human' } } },
    { type: 'assistant', uuid: 'a3', timestamp: at(9), message: { id: 'm3', model: 'claude-opus-5', usage: usage(300, 30), content: [{ type: 'thinking', thinking: '' }] } },
    { type: 'assistant', uuid: 'a4', timestamp: at(10), message: { id: 'm3', model: 'claude-opus-5', usage: usage(300, 30), content: [{ type: 'text', text: 'done' }] } },
  ]

  // What SessionsService.readSession hands the renderer: parsed in file order, then sorted by timestamp.
  const read = () => {
    const parser = new SessionParser({ sessionId: 's1', filePath: 's1.jsonl' })
    const items = lines.map(l => structuredClone(l)).filter(l => parser.feed(l))
    return items.sort((a, b) => a._ts - b._ts)
  }

  it('never walks the running total backwards', () => {
    const totals = tokenPoints(groupTurns(flatten(read()))).filter(Boolean).map(p => p.total)
    expect(totals).toEqual([...totals].sort((a, b) => a - b))
    expect(new Set(totals).size).toBe(totals.length)
  })

  it('bills the queued prompt to the call that consumed it, not to the moment it was typed', () => {
    const groups = groupTurns(flatten(read()))
    const points = tokenPoints(groups)
    const i = groups.findIndex(g => g.turns.some(t => t.queued))
    expect(points[i]).toBe(null)
  })
})

describe('token totals around trailing attachments', () => {
  const ts = '2026-10-17T21:58:59.000Z'
  const lines = [
    { type: 'user', uuid: 'u1', timestamp: ts, message: { role: 'user', content: 'hey' } },
    { type: 'attachment', uuid: 'x1', timestamp: ts, attachment: { type: 'date', date: '2026-10-17' } },
    { type: 'attachment', uuid: 'x2', timestamp: ts, attachment: { type: 'prompt_snapshot' } },
    { type: 'assistant', uuid: 'a1', timestamp: ts, message: { id: 'm1', model: 'claude-opus-5', usage: { input_tokens: 100, output_tokens: 10 }, content: [{ type: 'text', text: 'hi' }] } },
  ]

  it('bills the call\'s input to the prompt, not to the attachments logged after it', () => {
    const parser = new SessionParser({ sessionId: 's1', filePath: 's1.jsonl' })
    const items = lines.map(l => structuredClone(l)).filter(l => parser.feed(l))
    expect(items.map(it => it._tokenTotal ?? null)).toEqual([100, null, null, 110])
  })
})

describe('groupTurns — the instruction block', () => {
  const items = [
    { type: 'user', uuid: 'u1', timestamp: '2026-07-24T18:07:31.000Z', message: { role: 'user', content: 'hi' } },
    { type: 'user', uuid: 'u2', timestamp: '2026-07-24T18:08:31.000Z', message: { role: 'user', content: 'more' } },
  ]
  const instr = (timestamp, file_path, source) => ({ timestamp, file_path, source, content: 'x' })

  it('gives each side request\'s instructions a Proxy block of their own, at their place in the timeline', () => {
    const groups = groupTurns(flatten(items, { side: [
      instr('2026-07-24T18:07:30.326Z', 'System Prompt', 'system'), // title generation
      instr('2026-07-24T18:08:40.000Z', 'System Prompt', 'system'), // an auto-mode check, together with what it carried
      instr('2026-07-24T18:08:40.000Z', 'CLAUDE.md', 'message'),
    ] }))
    expect(groups.map(g => g.kind)).toEqual(['instruction', 'user', 'user', 'instruction'])
    const blocks = groups.filter(g => g.kind === 'instruction').map(g => g.turns[0].blocks.map(b => b.it.file_path))
    expect(blocks).toEqual([['System Prompt'], ['System Prompt', 'CLAUDE.md']])
  })

  it('shows what a prompt\'s request first sent as System telling Claude, above the prompt', () => {
    const reply = { type: 'assistant', uuid: 'a1', timestamp: '2026-07-24T18:07:41.000Z', message: { role: 'assistant', id: 'm1', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'ok' }] } }
    const groups = groupTurns(flatten([items[0], reply], { loop: [
      instr('2026-07-24T18:07:31.400Z', 'System Prompt', 'system'),
      instr('2026-07-24T18:07:31.400Z', 'System Tools', 'tools'),
      instr('2026-07-24T18:07:31.400Z', 'CLAUDE.md', 'message'),
    ] }))
    expect(groups.map(g => g.kind)).toEqual(['system', 'user', 'assistant'])
    expect(groups[0].turns[0].blocks.map(b => [b.type, b.it.file_path])).toEqual([
      ['instruction', 'System Prompt'],
      ['instruction', 'System Tools'],
      ['instruction', 'CLAUDE.md'],
    ])
  })

  it('shows what a mid-turn request first sent below the tool work it followed', () => {
    const call = { type: 'assistant', uuid: 'a1', timestamp: '2026-07-24T18:07:35.000Z', message: { role: 'assistant', id: 'm1', content: [{ type: 'tool_use', id: 't1', name: 'Read', input: {} }] } }
    const result = { type: 'user', uuid: 'r1', timestamp: '2026-07-24T18:07:36.000Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'x' }] } }
    const turns = flatten([items[0], call, result], { loop: [instr('2026-07-24T18:07:36.500Z', 'CLAUDE.md', 'message')] })
    expect(turns.map(t => t.role)).toEqual(['user', 'assistant', 'system'])
  })

  it('times a response from the message it answers, not from a Proxy block in between', () => {
    const reply = { type: 'assistant', uuid: 'a1', timestamp: '2026-07-24T18:07:41.000Z', message: { role: 'assistant', id: 'm1', content: [{ type: 'text', text: 'ok' }] } }
    const groups = groupTurns(flatten([items[0], reply], { side: [instr('2026-07-24T18:07:36.000Z', 'Notification', 'message')] }))
    expect(groups.map(g => g.kind)).toEqual(['user', 'instruction', 'assistant'])
    expect(cycleDurations(groups)[2]).toBe(10_000)
  })

  it('leads each prompt\'s System row with the MCP servers its request had, though the request came after it', () => {
    const mcp = [{ startedAt: '2026-07-24T18:07:31.400Z', servers: [] }, { startedAt: '2026-07-24T18:08:31.400Z', servers: [] }]
    // a SessionStart hook's output, logged ahead of the prompt, shares the row
    const context = { type: 'attachment', uuid: 'c1', timestamp: '2026-07-24T18:07:30.000Z', attachment: { type: 'hook_success', content: '' } }
    const groups = groupTurns(flatten([context, ...items], { mcp, loop: [instr('2026-07-24T18:07:31.400Z', 'System Prompt', 'system')] }))
    expect(groups.map(g => g.kind)).toEqual(['system', 'user', 'system', 'user'])
    expect(groups[0].turns.map(t => t.uuid)).toEqual(['c1', 'mcp-2026-07-24T18:07:31.400Z', 'prompt-2026-07-24T18:07:31.400Z'])
    expect(groups[2].turns[0].blocks).toEqual([{ type: 'mcp', turn: mcp[1] }])
  })

  it('keeps a mid-turn MCP change inside the Claude card it happened in', () => {
    const call = { type: 'assistant', uuid: 'a1', timestamp: '2026-07-24T18:07:40.000Z', message: { role: 'assistant', id: 'm1', content: [{ type: 'tool_use', id: 't1', name: 'Read', input: {} }] } }
    const reply = { type: 'assistant', uuid: 'a2', timestamp: '2026-07-24T18:07:50.000Z', message: { role: 'assistant', id: 'm2', content: [{ type: 'text', text: 'ok' }] } }
    const groups = groupTurns(flatten([items[0], call, reply], { mcp: [{ startedAt: '2026-07-24T18:07:45.000Z', change: true, servers: [] }] }))
    expect(groups.map(g => g.kind)).toEqual(['user', 'assistant'])
    expect(groups[1].turns.map(t => t.uuid)).toEqual(['a1', 'mcp-2026-07-24T18:07:45.000Z', 'a2'])
  })
})

describe('SessionParser — a branch', () => {
  const copy   = l => ({ ...l, forkedFrom: { sessionId: 'src', messageUuid: l.uuid } })
  const prompt = (uuid, timestamp, content) => ({ type: 'user', uuid, timestamp, message: { role: 'user', content } })
  const reply  = (uuid, timestamp) => ({ type: 'assistant', uuid, timestamp, message: { id: `m-${uuid}`, role: 'assistant', model: 'claude-opus-5-5', content: [], usage: { input_tokens: 10, output_tokens: 5 } } })
  const lines  = [
    copy(prompt('u1', '2026-10-22T10:00:00.000Z', 'hey')),
    copy(reply('a1', '2026-10-22T10:00:01.000Z')),
    { type: 'custom-title', customTitle: 'b' },
    prompt('u2', '2026-10-22T11:00:00.000Z', 'go on'),
    reply('a2', '2026-10-22T11:00:01.000Z'),
  ]

  it('starts at the branch point, counting only its own records, yet shows the copied ones with their running totals', () => {
    const parser = new SessionParser({ sessionId: 's1', filePath: 's1.jsonl', mtime: Date.parse('2026-10-22T12:00:00.000Z') })
    const items  = lines.map(l => structuredClone(l))
    expect(items.map(l => parser.feed(l))).toEqual([true, true, true, true, true])
    expect(parser.meta).toMatchObject({
      startedAt: Date.parse('2026-10-22T11:00:00.000Z'), messageCount: 2, firstUserPrompt: 'go on',
      tokens: { input: 10, output: 5 }, forkedFrom: { sessionId: 'src' }, forkedAt: Date.parse('2026-10-22T10:00:01.000Z'), activityPeriods: [{ start: Date.parse('2026-10-22T11:00:00.000Z') }],
    })
    expect([...parser.meta.seenMessageIds]).toEqual(['m-a2'])
    expect(items[1]._tokenTotal).toBe(15)
    expect(items[4]._tokenTotal).toBe(30)
  })

  it('isn\'t listed on the copied records\' day', () => {
    const range  = { start: Date.parse('2026-10-21T00:00:00.000Z'), end: Date.parse('2026-10-22T10:30:00.000Z') }
    const parser = new SessionParser({ sessionId: 's1', filePath: 's1.jsonl', range })
    for (const l of lines) parser.feed(structuredClone(l))
    expect(parser.meta).toMatchObject({ startedAt: null, messageCount: 0, continuesTo: Date.parse('2026-10-22T11:00:00.000Z') })
  })

  it('resets every field at the branch point but the session\'s identity', () => {
    const parser = new SessionParser({ sessionId: 's1', filePath: 's1.jsonl' })
    for (const k in parser.meta) parser.meta[k] = 'copied'
    parser.resetMetrics()
    const kept = Object.keys(parser.meta).filter(k => parser.meta[k] === 'copied')
    expect(kept, 'a new count belongs in freshMetrics, or a branch counts its copies too').toEqual([
      'sessionId', 'parentSessionId', 'filePath', 'parentFilePath', 'fileSize', 'mtime',
      'entrypoint', 'project', 'gitBranch', 'version',
      'summary', 'aiTitle', 'customTitle', 'agentName', 'tag', 'experiment', 'forkedFrom', 'forkedAt',
      'startedByHuman', // read past the copies, from the branch's own first prompt
    ])
  })
})

describe('unloggedRequestsVersion', () => {
  const at = version => ({ type: 'user', version })

  it('names the first CLI version before 2.1.300 — its part of the session has no System rows', () => {
    expect(unloggedRequestsVersion([at(null), at('2.1.299'), at('2.1.300')])).toBe('2.1.299')
    expect(unloggedRequestsVersion([at('2.0.999')])).toBe('2.0.999')
  })

  it('is null once every record comes from 2.1.300 or newer', () => {
    expect(unloggedRequestsVersion([at('2.1.300'), at('2.1.310'), at('2.2.0'), at('3.0.0'), {}])).toBe(null)
  })
})
