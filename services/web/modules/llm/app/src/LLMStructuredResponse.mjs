export function readOutputObject(text) {
  if (typeof text !== 'string') return null
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n```$/i.exec(text.trim())
  try {
    return JSON.parse(fenced ? fenced[1] : text)
  } catch {
    return null
  }
}
