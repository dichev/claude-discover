import { useEffect, useRef, useState } from 'react'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { activity, lastChange } from '../utils/activity.js'
import { useClock } from '../utils/useClock.js'
import './ProjectTabs.css'

// `color` is the project's palette class, for the picked tab's top line; `active` the list rows' dot class, a dot shown only while there's one
const ProjectTab = ({ label, color = '', active, selected, onClick }) => (
  <button type="button" role="tab" aria-selected={selected} className={`project-tab ${color}`} onClick={onClick}>
    <span className="project-tab-label">
      {active && <span className={`project-tab-dot ${active}`} role="img" aria-label="Active" />}
      {label}
    </span>
  </button>
)

// `tabs` from projects.js's projectTabs; the bar stays even with none, so the layout doesn't jump. `children` sit at the bar's right end
export default function ProjectTabs({ tabs, shownTab, projectColors, onSetTab, children }) {
  const now    = useClock(() => lastChange(tabs.map(t => t.lastActivityAt)))
  const latest = Math.max(0, ...tabs.map(t => t.lastActivityAt))
  const scroller                = useRef(null)
  const [canLeft, setCanLeft]   = useState(false)
  const [canRight, setCanRight] = useState(false)

  // the strip is observed too, as tabs coming and going resize it but not the scroller
  useEffect(() => {
    const el = scroller.current
    const measure = () => {
      setCanLeft(el.scrollLeft > 1)
      setCanRight(el.scrollLeft + el.clientWidth < el.scrollWidth - 1)
    }
    const resized = new ResizeObserver(measure)
    resized.observe(el)
    resized.observe(el.firstChild)
    el.addEventListener('scroll', measure, { passive: true })
    return () => { resized.disconnect(); el.removeEventListener('scroll', measure) }
  }, [])

  useEffect(() => {
    scroller.current.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' })
  }, [shownTab])

  const scrollPage = dir => scroller.current.scrollBy({ left: dir * scroller.current.clientWidth * 0.8, behavior: 'smooth' })
  return (
    <div className="project-tabs-bar">
      <div className="project-tabs-list" role="tablist" aria-label="Projects">
        <ProjectTab label="All" active={activity(latest, now)} selected={!shownTab} onClick={() => onSetTab(null)} />
        <div className="project-tabs-viewport">
          {canLeft && <button type="button" className="project-tabs-arrow left" onClick={() => scrollPage(-1)} aria-label="Scroll tabs left"><ChevronLeft size={13} strokeWidth={2.5} /></button>}
          <div ref={scroller} className="project-tabs" onWheel={e => { e.currentTarget.scrollLeft += e.deltaY }}>
            <div className="project-tabs-strip">
              {tabs.map(t => (
                <ProjectTab key={t.key} label={t.label} color={projectColors.get(t.key)} active={activity(t.lastActivityAt, now)}
                            selected={t.key === shownTab} onClick={() => onSetTab(t.key)} />
              ))}
            </div>
          </div>
          {canRight && <button type="button" className="project-tabs-arrow right" onClick={() => scrollPage(1)} aria-label="Scroll tabs right"><ChevronRight size={13} strokeWidth={2.5} /></button>}
        </div>
      </div>
      {children}
    </div>
  )
}
