import { groupByProject } from '../timeline/periodTotals.js'

const PALETTE_SIZE = 5 // the .project-N classes in styles.css

// The period's costliest projects, each to its palette class; none when only one ran, and ranked before any filter so colors hold while filtering
export function projectColors(sessions) {
  const groups = groupByProject(sessions.filter(s => s.project && !s.tempPath)) // temp dirs stay grey, being throwaway
  if (groups.length < 2) return new Map()
  const ranked = groups.toSorted((a, b) => b.cost - a.cost || a.key.localeCompare(b.key))
  return new Map(ranked.slice(0, PALETTE_SIZE).map((g, i) => [g.key, `project-${i}`]))
}
