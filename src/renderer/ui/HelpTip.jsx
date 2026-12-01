import { CircleQuestionMark } from 'lucide-react'
import './HelpTip.css'

export default function HelpTip({ tip }) {
  return <CircleQuestionMark className="help-tip" size={11} data-tooltip-content={tip} />
}
