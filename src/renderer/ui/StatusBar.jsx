import { useEffect, useId, useState } from 'react'
import { ArrowDownToLine, Wrench } from 'lucide-react'
import { isToday } from 'date-fns'
import StatusSwitch, { useSwitch } from './StatusSwitch'
import ProgressBar from './ProgressBar.jsx'
import Tip from './Tip.jsx'
import { fmtTime, tone } from '../utils/formatting'
import { useScanProgress } from '../utils/useScanProgress.js'
import { useClock } from '../utils/useClock.js'
import { useLocalStorage } from '../utils/useLocalStorage.js'
import { THRESHOLDS } from '../utils/thresholds'
import './StatusBar.css'

// Tooltip prose for each switch; StatusSwitch appends the live Activate/Deactivate button below it.
const proxyTooltip = <>
  <p>Captures Claude Code's raw API traffic - requests and responses, including the side requests (title, auto-mode checks, …) the transcript doesn't log.</p>
  <p>Applies to running Claude Code sessions too.</p>
</>
const proxyChanges = <>
  <pre>{`"env": {
  "ANTHROPIC_BASE_URL": "http://127.0.0.1:41414"
}`}</pre>
  <p>Also registers the proxy as a login service so it survives restarts.</p>
  <p>Note: <code>/remote-control</code> is disabled while proxy is active.</p>
</>

const settingsTooltip = <>
  <p>Claude Code settings that let this app show more:</p>
  <ul>
    <li><b>Keep session logs for a year</b> - Claude Code deletes them after 30 days by default.</li>
    <li><b>Show Claude's thinking</b> - a summary of how it reasoned, which Claude Code leaves empty by default.</li>
  </ul>
</>
const settingsChanges = <>
  <pre>{`"cleanupPeriodDays": 365,
"showThinkingSummaries": true`}</pre>
  <p>Deactivate keeps the 1-year logs, so it shows 1/2. Going back to 30 days would permanently delete older sessions.</p>
</>
const settingsLabel = s => !s ? '…' : s.applied === s.total ? 'ON' : s.applied ? `${s.applied}/${s.total}` : 'off'

const statuslineTooltip = <p>This app ships a status line for Claude Code showing context/token usage and rate limits.</p>
const statuslineChanges = <pre>{`"statusLine": {
  "type": "command",
  "command": "node …/bin/claude/statusline.mjs"
}`}</pre>

const mcpTooltip = <>
  <p>Lets your Claude Code sessions list other sessions through this app, with their tokens and cost.</p>
  <p>Works while this app is open.</p>
</>
const mcpChanges = url => <pre>{`"mcpServers": {
  "claude-discover": { "type": "http", "url": "${url}" }
}`}</pre>

const claudeDirTooltip = <>
  <p>The folder this app reads everything from - your Claude Code sessions and settings (usually <code>~/.claude</code>).</p>
  <p>Previous directories are listed in the File menu (press Alt).</p>
</>
const claudeDirChanges = <pre>{`"claudeDir": "…the chosen folder"`}</pre>

const updateTooltip = ({ current, latest }) => <>
  <p>A new version is available: <b>v{current} → v{latest}</b></p>
  <p>The app will restart to install it - this takes about a minute.</p>
</>

const npxTooltip = <>
  <p>This copy runs from the npx cache, which npm clears from time to time.</p>
  <p>Install it globally to keep it, with in-app updates and settings that stay active after closing.</p>
  <p>The app will restart from the global install - this takes about a minute.</p>
</>

// A window past its reset has started over, even while failed fetches keep the last answer up
const useUsedPct = (w, decimal = false) => useClock(() => {
  if (!w) return null
  if (w.resetsAt && w.resetsAt <= Date.now()) return 0
  return decimal && w.precise != null ? w.precise : Math.floor(w.utilization)
})

// One tooltip row per limit: label, bar, used % to one decimal, and when it resets
function LimitRow({ label, w }) {
  const pct     = useUsedPct(w, true)
  const pctTone = tone(pct, THRESHOLDS.limit)
  const resets  = useClock(() => w.resetsAt > Date.now() ? `resets ${isToday(w.resetsAt) ? 'at ' : ''}${fmtTime(w.resetsAt)}` : '')
  return <>
    <span>{label}</span>
    <ProgressBar pct={pct} tone={pctTone} />
    <span className={`tip-pct ${pctTone}`}>{pct === w.precise ? pct.toFixed(1) : pct}%</span>
    <span className="tip-faint">{resets}</span>
  </>
}

// `limit` is missing while loading or when usage isn't available; the bar then stays empty
function UsageBar({ label, limit, placeholder }) {
  const pct     = useUsedPct(limit)
  const pctTone = tone(pct, THRESHOLDS.limit)
  return (
    <span className={`statusbar-group statusbar-limit ${pctTone}`}>
      <span>{label}</span>
      <ProgressBar pct={pct} tone={pctTone} />
      <span className="statusbar-num">{pct != null ? `${pct}%` : placeholder}</span>
    </span>
  )
}

// Everything /usage reported, as the bars' tooltip
function UsageTip({ limits: { at, plan, fiveHour, sevenDay, models, share, sources, extra }, error }) {
  const money    = n => new Intl.NumberFormat(undefined, { style: 'currency', currency: extra.currency || 'USD' }).format(n / 10 ** extra.decimals)
  const userOff  = extra && !extra.on && !extra.reason
  const extraPct = extra?.limit ? Math.floor((extra.used ?? 0) / extra.limit * 100) : 0
  return (
    <div className="statusbar-tooltip statusbar-limit-tip">
      <div className="tip-head"><b>Claude Usage{plan && ` (${plan[0].toUpperCase() + plan.slice(1)})`}</b></div>
      <div className="tip-limits">
        {fiveHour && <LimitRow label="Daily" w={fiveHour} />}
        {sevenDay && <LimitRow label="Weekly" w={sevenDay} />}
        {models.map(m => <LimitRow key={m.name} label={`Weekly (${m.name})`} w={m} />)}
        {extra && <>
          <span className="tip-sep" /><span>Extra usage</span>
          {userOff ? <span /> : <ProgressBar pct={extraPct} tone={tone(extraPct, THRESHOLDS.limit)} />}
          <span className="tip-pct">{userOff ? 'off' : money(extra.used ?? 0)}</span>
          <span className="tip-faint">{userOff ? '' : extra.limit != null ? `of ${money(extra.limit)} this month` : 'this month'}</span>
        </>}
      </div>
      <div className="tip-foot">
        {share && <div>{share.name} has used {share.used}% of your weekly limit (it can use up to {share.allowance}%)</div>}
        {sources.length > 0 && <div>This week's usage by product: {sources.map(s => `${s.name} ${s.pct}%`).join(', ')}</div>}
        <div>Last updated {fmtTime(at)}</div>
        {error && <div className="danger">Couldn't update: {error}</div>}
      </div>
    </div>
  )
}

// The daily and weekly bars, sharing one tooltip
// The bars show from startup on, so they don't pop in later: `limits` is undefined while loading, or with an `error` when no
// answer ever came, and null when unavailable. Plans without a 5h window (Ultra) get a null `fiveHour`, and no daily bar
function UsageLimits({ limits, error }) {
  const id          = useId()
  const loading     = limits === undefined && !error
  const placeholder = loading ? '…' : '—'
  const tip         = limits ? <UsageTip limits={limits} error={error} />
    : loading ? 'Loading Claude usage…'
    : error ? `Couldn't load Claude usage: ${error}`
    : "Claude usage isn't available - it needs Claude Code logged in with a Claude subscription"
  return (
    <span className="statusbar-limits" data-tooltip-id={id}>
      {limits?.fiveHour !== null && <UsageBar label="Daily" limit={limits?.fiveHour} placeholder={placeholder} />}
      <UsageBar label="Weekly" limit={limits?.sevenDay} placeholder={placeholder} />
      <Tip id={id} clickable className="tip-unbounded statusbar-tip">
        {tip}
      </Tip>
    </span>
  )
}

// Asked at mount, on refocus, and every minute in case Claude Code was used meanwhile (schedule atop RateLimits.js)
// The last answer is kept across launches, so the bars start as they were rather than reshuffle once it arrives
function useRateLimits() {
  const [limits, setLimits] = useLocalStorage('usage.limits') // undefined until the first answer ever; null without plan limits (API key logins)
  const [error, setError]   = useState(null) // why the latest fetch failed
  useEffect(() => {
    let retry
    // A failed fetch leaves the last answer standing; it's retried once soon, as the endpoint's dropouts are often brief
    const check = (opts, retried = false) => document.hidden || window.api.getRateLimits(opts).then(l => {
      setError(l?.error ?? null)
      if (!l?.error) setLimits(l)
      else if (!retried) {
        clearTimeout(retry)
        retry = setTimeout(() => check(undefined, true), 20_000)
      }
    })
    const onFocus = () => check()
    check()
    const timer = setInterval(() => check({ ifActive: true }), 60_000)
    window.addEventListener('focus', onFocus)
    return () => { clearInterval(timer); clearTimeout(retry); window.removeEventListener('focus', onFocus) }
  }, [setLimits])
  return { limits, error }
}

export default function StatusBar({ sessionCount = 0, mcpToolsShown, onToggleMcpTools }) {
  const { claudeDir } = window.api.claudeSettings
  // Status shapes come from the matching *Switch in src/main/services/switchers/:
  // proxy { running, configured } · statusline { installed } · settings { applied, total } · claudedir { dir } · mcp { running, configured, url }
  const proxy      = useSwitch({ name: 'proxy',      isOn: s => s?.running && s.configured })
  const mcp        = useSwitch({ name: 'mcp',        isOn: s => s?.running && s.configured })
  const statusline = useSwitch({ name: 'statusline', isOn: s => s?.installed })
  const settings   = useSwitch({ name: 'settings',   isOn: s => s && s.applied === s.total })
  const claudedir  = useSwitch({ name: 'claudedir' }) // action-style: its button always activates (opens the folder picker)
  const [update, setUpdate]     = useState(null) // { type: 'update', current, latest, spec } when a global install is outdated, or { type: 'install', spec } for an npx run
  const [updating, setUpdating] = useState(false)
  const usage                   = useRateLimits()
  const progress                = useScanProgress()
  useEffect(() => {
    window.api.checkUpdate().then(setUpdate)
    const timer = setInterval(() => window.api.checkUpdate().then(setUpdate), 6 * 60 * 60_000) // an app left open for days still hears of new releases
    return () => clearInterval(timer)
  }, [])
  const updater = { status: update, busy: updating, toggle: async () => { // the StatusSwitch service shape, for an action that always runs
    setUpdating(true)
    await window.api.installUpdate()
    setUpdating(false)
  } }
  const npx       = update?.type === 'install'
  const proxyDown = proxy.status?.configured && proxy.status.running === false // Claude Code is pointed at a dead proxy — it can't reach the API
  const mcpDown   = mcp.status?.configured && !mcp.status.running // Claude Code has the server, but its port was taken at launch
  const scanning = progress?.scanning && progress.total > 0
  const finished = progress && !progress.scanning // keep "Loaded N" visible after the scan completes
  const pct = scanning ? (progress.done / progress.total) * 100 : 0

  return (
    <div className="statusbar">
      {(scanning || finished) && (
        <span className="statusbar-loading">
          <span>
            {scanning ? 'Loading' : 'Loaded'} <span className="statusbar-num">{sessionCount}</span> sessions{scanning ? '…' : ''}
          </span>
          {scanning && <ProgressBar pct={pct} />}
        </span>
      )}
      {update && (
        <StatusSwitch service={updater} button={npx ? 'Install globally' : `Update to v${update.latest}`} className="statusbar-update" tooltip={npx ? npxTooltip : updateTooltip(update)} changes={<pre>{`npm i -g ${update.spec}`}</pre>} changesTitle="Runs after the app closes">
          <ArrowDownToLine size={12} /> {npx ? 'Install this app' : 'Update available'}
        </StatusSwitch>
      )}
      <UsageLimits {...usage} />
      <StatusSwitch service={settings} warn={!!(settings.status && !settings.on)} tooltip={settingsTooltip} changes={settingsChanges}>
        Claude settings : <span className="statusbar-state">{settingsLabel(settings.status)}</span>
      </StatusSwitch>
      <StatusSwitch service={proxy} warn={!!proxyDown} tooltip={proxyTooltip} changes={proxyChanges}>
        Capture proxy : <span className="statusbar-state">{proxy.on ? 'ON' : proxyDown ? 'DOWN' : 'off'}</span>
      </StatusSwitch>
      <StatusSwitch service={mcp} warn={!!mcpDown} tooltip={mcpTooltip} changes={mcpChanges(mcp.status?.url)} changesTitle="Changes in ~/.claude.json" keepLabel="Stay registered after the app closes">
        MCP tools : <span className="statusbar-state">{mcp.on ? 'ON' : mcpDown ? 'DOWN' : 'off'}</span>
        <button type="button" className={`statusbar-icon${mcpToolsShown ? ' active' : ''}`} onClick={onToggleMcpTools} aria-label="MCP tools debug panel" aria-pressed={!!mcpToolsShown} data-tooltip-content="MCP tools debug panel">
          <Wrench size={12} />
        </button>
      </StatusSwitch>
      <StatusSwitch service={statusline} tooltip={statuslineTooltip} changes={statuslineChanges}>
        Status line : <span className="statusbar-state">{statusline.on ? 'ON' : 'off'}</span>
      </StatusSwitch>
      <StatusSwitch service={claudedir} button="Change directory" className="statusbar-claude-dir" tooltip={claudeDirTooltip} changes={claudeDirChanges} changesTitle="Changes in ~/.claude-discover/config.json">
        Claude dir: <code>{claudeDir}</code>
      </StatusSwitch>
    </div>
  )
}
