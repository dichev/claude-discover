import { format } from 'date-fns'
import { endOfPeriod, isSamePeriod } from '../utils/period.js'
import { useClock } from '../utils/useClock.js'
import './Toolbar.css'

const GRANULARITIES = [
  { key: 'day', label: 'Daily' },
  { key: 'week', label: 'Weekly' },
  { key: 'month', label: 'Monthly' },
]

function periodTitle(anchor, granularity) {
  if (granularity === 'week') return `${format(anchor, 'MMM d')} – ${format(endOfPeriod(anchor, 'week'), 'MMM d')}`
  if (granularity === 'month') return format(anchor, 'MMMM yyyy')
  return format(anchor, 'EEE, MMM d')
}

export default function Toolbar({
  granularity, onSetGranularity, dayAnchor, onShiftDay, onResetToday,
}) {
  const onToday = useClock(() => isSamePeriod(dayAnchor, Date.now(), granularity))

  return (
    <div className="gantt-toolbar">
      <div className="gantt-toolbar-nav">
        <button className="gantt-nav-arrow" onClick={() => onShiftDay?.(-1)} data-tooltip-content="Previous period" aria-label="Previous period">‹</button>
        <h2 className={`gantt-toolbar-title ${granularity}`}>{periodTitle(dayAnchor, granularity)}</h2>
        <button
          className="gantt-nav-arrow"
          onClick={() => onShiftDay?.(1)}
          style={{ visibility: onToday ? 'hidden' : 'visible' }}
          data-tooltip-content="Next period"
          aria-label="Next period"
        >›</button>
        <button
          className="gantt-today"
          onClick={onResetToday}
          style={{ visibility: onToday ? 'hidden' : 'visible' }}
        >Today</button>
      </div>
      <div className="gantt-granularity" role="tablist">
        {GRANULARITIES.map(({ key, label }) => (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={granularity === key}
            className={granularity === key ? 'active' : ''}
            onClick={() => onSetGranularity?.(key)}
          >{label}</button>
        ))}
      </div>
    </div>
  )
}
