import { describe, it, expect } from 'vitest'
import { projectColors } from '../src/renderer/utils/projectColors.js'

describe('projectColors', () => {
  const s = (project, cost, extra = {}) => ({ project, cost, ...extra })

  it('ranks projects by their cost, subagents included, ties by name', () => {
    const colors = projectColors([s('b', 2), s('a', 2), s('c', 1), s('c', 5, { parentFilePath: 'x.jsonl' })])
    expect([...colors]).toEqual([['c', 'project-0'], ['a', 'project-1'], ['b', 'project-2']])
  })

  it('colors none when only one project ran', () => {
    expect(projectColors([s('a', 1), s('a', 2), s('', 3)]).size).toBe(0)
  })

  it('leaves temp dirs grey', () => {
    expect([...projectColors([s('a', 1), s('b', 1), s('tmp', 9, { tempPath: 'tmp' })]).keys()]).toEqual(['a', 'b'])
  })

  it('leaves the projects past the palette uncolored', () => {
    const colors = projectColors(['a', 'b', 'c', 'd', 'e', 'f'].map((p, i) => s(p, 6 - i)))
    expect(colors.size).toBe(5)
    expect(colors.has('f')).toBe(false)
  })
})
