import React, { useRef } from 'react'
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import rehypeHighlight from 'rehype-highlight'
import { fenceBlocks, fenceTags, splitMarkdown } from '../utils/textBlock.js'
import LazyMount from './LazyMount.jsx'
import OpenLink from './OpenLink.jsx'
import { useFindActive } from './useFindActive.js'
import './Markdown.css'

// The single markdown renderer: GFM + syntax highlighting, safe link handling, and chunked
// lazy mounting for huge texts. Every markdown surface should render through this component.

// Local links without a known basePath aren't resolvable, so render them as plain text.
const isExternal = href => /^(https?:|mailto:)/i.test(href || '')
// Markdown titles (`[x](url "title")`) show in the app's tooltip rather than the browser's
function buildLinkComponents(basePath) {
  return {
    a: ({ href, title, children, ...props }) => {
      const clickable = href && (isExternal(href) || basePath)
      if (!clickable) return <>{children}</>
      return <OpenLink href={href} basePath={basePath} data-tooltip-content={title} {...props}>{children}</OpenLink>
    },
    img: ({ node, title, ...props }) => <img data-tooltip-content={title} {...props} />,
    pre: ({ node, ...props }) => {
      const svg = svgOf(node)
      if (!svg) return <pre {...props} />
      return <div className="svg-block"><img className="svg-preview" src={svgDataUrl(svg)} alt="SVG preview" /><pre {...props} /></div>
    },
  }
}

// A code block that is one whole <svg> (a raw reply gets fenced as xml) also shows as the picture it draws
const hastText = n => n.value ?? n.children?.map(hastText).join('') ?? ''
function svgOf(pre) {
  const code = pre.children[0]
  if (code?.tagName !== 'code' || !code.properties.className?.some(c => /^language-(svg|xml|html)$/.test(c))) return null
  const text = hastText(code).trim()
  return /^<svg[\s>][\s\S]*<\/svg>$/i.test(text) ? text : null
}
// An <img> never runs an SVG's scripts or loads its external refs; it does need the namespace, which models often omit
const svgDataUrl = svg => 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(
  /^<svg[^>]*\sxmlns=/i.test(svg) ? svg : svg.replace(/^<svg/i, '<svg xmlns="http://www.w3.org/2000/svg"'))

// react-markdown's default transform blanks `data:` URLs; inline images are safe to keep since
// an <img> never runs script (and the CSP blocks remote ones anyway).
const urlTransform = (url, key, node) => node.tagName === 'img' && /^data:image\//i.test(url) ? url : defaultUrlTransform(url)

// Memoized per chunk: when streaming output grows, earlier chunks keep their exact string,
// so only the tail chunk re-parses on each update.
const Chunk = React.memo(({ text, components }) => (
  <ReactMarkdown remarkPlugins={[remarkGfm]} rehypePlugins={[rehypeHighlight]} components={components} urlTransform={urlTransform}>{text}</ReactMarkdown>
))

// Long texts (dumps, pasted logs) render one chunk at a time, each lazy-mounted against the block's
// own scroll box, so only the scrolled-to part pays the markdown/highlight cost. Short texts — the
// common case — keep the plain single-render path. autoFence repairs bare JSON/tags into fenced code
// blocks, for text never authored as markdown (raw transcript messages); leave it off for real markdown.
export default function Markdown({ text, basePath = null, autoFence = false, className = '', ...rest }) {
  const ref        = useRef(null)
  const findOpen   = useFindActive()
  const components = buildLinkComponents(basePath)
  const chunks     = splitMarkdown(autoFence ? fenceBlocks(fenceTags(text)) : text)
  const cls        = `markdown${className ? ' ' + className : ''}`
  if (chunks.length === 1) return (
    <div className={cls} {...rest}><Chunk text={chunks[0]} components={components} /></div>
  )
  return (
    <div className={cls} ref={ref} {...rest}>
      {chunks.map((c, i) => (
        <LazyMount key={i} eager={i === 0} forceMount={findOpen} rootRef={ref} placeholderMinHeight={500}>
          <Chunk text={c} components={components} />
        </LazyMount>
      ))}
    </div>
  )
}
