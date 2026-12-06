import { describe, it, expect } from 'vitest'
import { projectTabs } from '../src/renderer/projects/projects.js'

describe('projectTabs', () => {
  const s = (project, cost, extra = {}) => ({ project, projectShort: project, cost, ...extra })
  const tabs = (sessions, shown = sessions, tab = null) => projectTabs(sessions, shown, tab)

  it('ranks projects by their cost, subagents included, ties by name, temp and no-project last', () => {
    const { tabs: ranked, palette } = tabs([s('b', 2), s('', 9), s('tmp', 9, { tempPath: 'tmp' }), s('a', 2), s('c', 1), s('c', 5, { parentFilePath: 'x.jsonl' })])
    expect(ranked.map(t => t.label)).toEqual(['c', 'a', 'b', '(no project)', 'Temp'])
    expect([...palette]).toEqual([['c', 'project-0'], ['a', 'project-1'], ['b', 'project-2']])
  })

  it('colors none when only one project ran', () => {
    expect(tabs([s('a', 1), s('a', 2), s('', 3)]).palette.size).toBe(0)
  })

  it('leaves the projects past the palette uncolored', () => {
    const { palette } = tabs(['a', 'b', 'c', 'd', 'e', 'f'].map((p, i) => s(p, 6 - i)))
    expect(palette.size).toBe(5)
    expect(palette.has('f')).toBe(false)
  })

  it("keeps the period's order and colors while filtering, listing only the shown sessions' tabs", () => {
    const all = [s('a', 1), s('b', 5), s('c', 3)]
    const { tabs: shown, palette } = tabs(all, [all[0], all[2]])
    expect(shown.map(t => t.key)).toEqual(['c', 'a'])
    expect(palette.get('a')).toBe('project-2')
  })

  it('shows a picked tab while the shown sessions have its project', () => {
    const all = [s('a', 1), s('b', 2)]
    expect(tabs(all, all, 'a')).toMatchObject({ shownTab: 'a', sessions: [all[0]] })
    expect(tabs(all, [all[1]], 'a')).toMatchObject({ shownTab: null, sessions: [all[1]] })
  })
})
