import { marked } from 'marked'
import DOMPurify from 'dompurify'

export function renderPopupMarkdown(text: string) {
  return DOMPurify.sanitize(marked.parse(text, { async: false }) as string, {
    // Information panels need formatting, not executable or embedded content.
    ALLOWED_TAGS: [
      'p', 'br', 'strong', 'em', 'del', 'ul', 'ol', 'li', 'blockquote',
      'pre', 'code', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr',
      'table', 'thead', 'tbody', 'tr', 'th', 'td', 'a',
    ],
    ALLOWED_ATTR: ['href', 'title', 'start'],
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
  })
}
