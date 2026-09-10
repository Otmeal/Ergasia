import ReactMarkdown, { type Components } from 'react-markdown'

const components: Components = {
  h1: ({ children }) => <h3>{children}</h3>,
  h2: ({ children }) => <h4>{children}</h4>,
  h3: ({ children }) => <h5>{children}</h5>,
  a: ({ children, href }) => {
    const safeHref = sanitizeHref(href)

    if (!safeHref) {
      return <>{children}</>
    }

    return (
      <a href={safeHref} target="_blank" rel="noreferrer">
        {children}
      </a>
    )
  },
}

export function MarkdownPreview({ source }: { source: string }) {
  if (!source.trim()) {
    return <p className="muted">無 notes。</p>
  }

  return (
    <div className="markdown-preview">
      <ReactMarkdown components={components}>{source}</ReactMarkdown>
    </div>
  )
}

function sanitizeHref(href: string | undefined): string | null {
  if (href && /^(https?:|mailto:)/i.test(href)) {
    return href
  }

  return null
}
