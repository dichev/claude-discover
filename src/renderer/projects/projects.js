const PALETTE_SIZE = 5 // the .project-N classes in styles.css

// The project tab a session is listed under: temp dirs share one, being throwaway
const tabOf = s => s.tempPath ? { key: '(temp)', label: 'Temp', last: true }
  : s.project ? { key: s.project, label: s.projectShort, last: false }
  : { key: '(no project)', label: '(no project)', last: true }

// The projects, costliest first and temp/no-project last; a subagent's activity counts toward its project's
function rank(sessions) {
  const tabs = new Map()
  for (const s of sessions) {
    const { key, label, last } = tabOf(s)
    if (!tabs.has(key)) tabs.set(key, { key, label, last, cost: 0, lastActivityAt: 0 })
    const tab = tabs.get(key)
    tab.cost += s.cost || 0
    tab.lastActivityAt = Math.max(tab.lastActivityAt, s.lastActivityAt || 0)
  }
  return [...tabs.values()].sort((a, b) => a.last - b.last || b.cost - a.cost || a.label.localeCompare(b.label))
}

// The `shown` sessions' tabs and the top projects' colors, ranked over all the period's `sessions` so both hold while filtering
export function projectTabs(sessions, shown, tab) {
  const ranked   = rank(sessions)
  const named    = ranked.filter(t => !t.last)
  const palette  = new Map(named.length < 2 ? [] : named.slice(0, PALETTE_SIZE).map((t, i) => [t.key, `project-${i}`]))
  const keys     = new Set(shown.map(s => tabOf(s).key))
  const shownTab = keys.has(tab) ? tab : null
  return { tabs: ranked.filter(t => keys.has(t.key)), shownTab, palette, sessions: shownTab ? shown.filter(s => tabOf(s).key === shownTab) : shown }
}
