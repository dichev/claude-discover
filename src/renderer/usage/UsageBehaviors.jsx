import { Fragment, useEffect, useState } from 'react'
import { Check, ChevronDown, Copy, WandSparkles } from 'lucide-react'
import { format, isToday, subDays } from 'date-fns'
import { fmtNum, fmtTime } from '../utils/formatting.js'
import './UsageBehaviors.css'

const PATTERNS = {
  cache_miss:         'Cache misses',
  long_context:       'Long context',
  subagent_heavy:     'Subagents',
  high_parallel:      'Parallel sessions',
  cron:               'Scheduled runs',
  max_effort:         'Max effort',
  workflow:           'Workflows',
  always_on_context:  'Always-on context',
  large_tool_results: 'Large tool results',
  // a recommendation's key when it's about one named source
  agent:              'Subagent',
  skill:              'Skill',
  plugin:             'Plugin',
  mcp_server:         'MCP server',
}

const WINDOWS = { day: { label: '24h', days: 1 }, week: { label: '7 days', days: 7 } }

// A recommendation repeats its behavior's key and share, so they merge into one row; those about a named source ('agent', 'skill', …)
// stand alone. Those /usage gave no tip for are kept apart, as /usage's own screen leaves them out
function patternRows(w) {
  const recs     = w.recommendations ?? []
  const behavior = new Set(w.behaviors.map(b => b.key))
  const rows     = [
    ...w.behaviors.map(b => ({ ...b, ...recs.find(r => r.key === b.key) })),
    ...recs.filter(r => !behavior.has(r.key)),
  ].map(r => ({ ...r, name: PATTERNS[r.key] ?? r.key })).sort((a, b) => b.pct - a.pct)
  return { tipped: rows.filter(r => r.title), untipped: rows.filter(r => !r.title) }
}

// A tile: its share, pattern and tip, then what backs the tip: a command to run, the subagents behind the share, or /usage's note
function Tile({ r, w }) {
  const command = r.detail?.match(/^run (\/\S+)$/)?.[1]
  const agents  = r.key === 'subagent_heavy' && w.agents?.map(a => `${a.name} ${a.pct}%`).join(' · ')
  return (
    <div className="ub-tile">
      <span className="ub-tile-pct">{r.pct}%</span>
      <span className="ub-tile-name">{r.name}</span>
      <span className="ub-gray">{r.title}</span>
      {command ? <code>{command}</code> : r.detail && <span className="ub-note">{r.detail}</span>}
      {agents && <span className="ub-note">{agents}</span>}
    </div>
  )
}

const SOURCES = [
  ['models', 'Models', m => m.replace(/^claude-/, '')],
  ['agents', 'Subagents'],
  ['skills', 'Skills', s => `/${s}`],
  ['plugins', 'Plugins'],
  ['mcp_servers', 'MCP servers'],
]

// The rest of the window's /usage answer, folded away: its size, the patterns it gave no tip for, each source's share, then the
// footnote (`children`) on how far to trust it
function Details({ w, untipped, children }) {
  const lists = [['untipped', 'Patterns without a tip', untipped], ...SOURCES.map(([key, heading, label]) => [key, heading, w[key] ?? [], label])]
  return (
    <details className="ub-details">
      <summary>More from /usage <ChevronDown size={12} className="ub-chevron" /></summary>
      <p className="ub-note">{fmtNum(w.session_count)} sessions · {fmtNum(w.request_count)} requests</p>
      <div className="ub-lists">
        {lists.filter(([, , items]) => items.length).map(([key, heading, items, label = n => n]) => (
          <div key={key} className="ub-list">
            <div className="ub-label">{heading}</div>
            {items.map(s => <Fragment key={s.name}><span>{label(s.name)}</span><span className="ub-gray">{s.pct}%</span></Fragment>)}
          </div>
        ))}
      </div>
      <p className="ub-note ub-footer">{children}</p>
    </details>
  )
}

// Claude Code's own prompt for the tips it can act on; any /effort commands come first, each sent as its own message
function FixPrompt({ messages }) {
  const [copied, setCopied] = useState(null) // the index of the message just copied
  const copy = i => navigator.clipboard.writeText(messages[i]).then(() => {
    setCopied(i)
    setTimeout(() => setCopied(c => c === i ? null : c), 1500)
  })
  return (
    <details className="ub-fix">
      <summary className="button-primary"><WandSparkles size={12} /> Fix with Claude Code <ChevronDown size={12} className="ub-chevron" /></summary>
      <p className="ub-gray">{messages.length > 1 ? 'Send these to Claude Code one by one:' : 'Paste this into Claude Code:'}</p>
      {messages.map((m, i) => (
        <div key={i} className="ub-fix-message">
          <pre>{m}</pre>
          <button type="button" onClick={() => copy(i)} title={copied === i ? 'Copied' : 'Copy'}>{copied === i ? <Check size={14} /> : <Copy size={14} />}</button>
        </div>
      ))}
    </details>
  )
}

let rescanned = false // once per page load, so a reload rescans (for debugging)

// The period's latest scan, or the snapshot kept for a past one; read again every minute, as the main process scans on its own schedule
function useInsights(date, granularity) {
  const [insights, setInsights] = useState()
  useEffect(() => {
    let cancelled = false
    const check = () => document.hidden || window.api.getUsageInsights({ date, granularity, force: !rescanned }).then(s => cancelled || setInsights(s))
    check()
    rescanned = true
    const timer = setInterval(check, 60_000)
    return () => { cancelled = true; clearInterval(timer) }
  }, [date, granularity])
  return insights
}

// What /usage says is using the plan's limits, from Claude Code's scan of this machine's transcripts: its top three patterns as tiles,
// for the 24h or the 7 days: a day's view opens on the 24h, a week's or month's on the 7 days, else whichever the snapshot has
export default function UsageBehaviors({ date, granularity }) {
  const insights          = useInsights(date, granularity)
  const [picked, setPick] = useState(null)
  const key = [picked, ...granularity === 'day' ? ['day', 'week'] : ['week', 'day']].find(k => insights?.[k])
  if (!key) return <div>Select a session to inspect.</div> // loading, unavailable (API key logins), or no snapshot for the period
  const w        = insights[key]
  const { at }   = insights
  const { days } = WINDOWS[key]
  const { tipped, untipped } = patternRows(w)
  const tiles = tipped.slice(0, 3)
  const more  = tipped.slice(3) // bullets under the tiles
  return (
    <div className="usage-behaviors">
      <header>
        <h2>What's using your limits</h2>
        <div className="ub-switch" role="group" aria-label="Window">
          {Object.entries(WINDOWS).filter(([k]) => insights[k]).map(([k, { label }]) => (
            <button key={k} type="button" aria-pressed={k === key} onClick={() => setPick(k)}>{label}</button>
          ))}
        </div>
      </header>
      <div className="ub-patterns">
        {tiles.length ? <div className="ub-tiles">{tiles.map(r => <Tile key={r.key + r.title} r={r} w={w} />)}</div>
          : <p className="ub-gray">Nothing stands out in this window.</p>}
        <ul className="ub-note ub-more">
          {more.map(r => (
            <li key={r.key + r.title}><span>{r.name} {r.pct}%</span>: {[r.title, r.detail].filter(Boolean).join(', ')}</li>
          ))}
          <li>
            <Details w={w} untipped={untipped}>
              Approximate, from Claude Code's /usage scan of this computer. Shares overlap: one request can count in more than one.{' '}
              {isToday(at) ? `Updated ${fmtTime(at)}.` : `${format(subDays(at, days), 'MMM d')} – ${format(at, 'MMM d')}, as of ${format(at, 'MMM d, h:mm a')}.`}
            </Details>
          </li>
        </ul>
      </div>
      {w.fix && <FixPrompt messages={w.fix.messages} />}
    </div>
  )
}
