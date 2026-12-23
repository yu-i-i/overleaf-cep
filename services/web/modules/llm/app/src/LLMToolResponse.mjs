// Recognize leaked native delimiters and textual invocations of internal
// tools, never interpret any of this text as an operation.
const toolMarkup = /<\|tool_call>|<tool_call\|>|<(?:\/?(?:tool_call|function_call)\b|(?:function|parameter)\s*=|\/(?:function|parameter)\s*>)/i

export function hasMalformedToolText(text, toolNames = []) {
  if (typeof text !== 'string') return false
  let fence
  for (const line of text.split('\n')) {
    // Gemma and other models may imitate a function call in Python syntax,
    // often inside a code fence. Only registered internal tool names count.
    const invocation = /^\s*(?:await\s+)?([a-z_][a-z_0-9]*)\s*\(/i.exec(line)
    if (invocation && toolNames.includes(invocation[1].toLowerCase())) return true
    const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (fence) {
      if (delimiter && delimiter[1][0] === fence[0] && delimiter[1].length >= fence.length && !delimiter[2].trim()) fence = undefined
      continue
    }
    if (delimiter) {
      fence = delimiter[1]
      continue
    }
    if (toolMarkup.test(line.replace(/(`+).*?\1/g, ''))) return true
  }
  return false
}

// Stream ordinary text, but withhold possible tool markup (including split
// delimiters) until the complete response is checked by the document workflow.
// A quoted example may pause live text briefly; the final answer is unchanged.
const prefixes = ['<tool_call', '</tool_call', '<|tool_call', '<function', '</function', '<parameter', '</parameter']
export function guardedToolText(emit, toolNames = []) {
  let pending = ''
  let held = false
  return text => {
    if (held || typeof text !== 'string') return
    pending += text
    const lower = pending.toLowerCase()
    for (let offset = 0; offset < lower.length; offset++) {
      const suffix = lower.slice(offset)
      const nativeMarker = prefixes.some(prefix => suffix.startsWith(prefix))
      const invocation = toolNames.some(name => suffix.startsWith(name) && /^\s*\(/.test(suffix.slice(name.length)))
      if (nativeMarker || invocation) {
        if (offset) emit(pending.slice(0, offset))
        held = true
        pending = ''
        return
      }
      if (prefixes.some(prefix => prefix.startsWith(suffix)) || toolNames.some(name => name.startsWith(suffix) || (suffix.startsWith(name) && /^\s*$/.test(suffix.slice(name.length))))) {
        if (offset) emit(pending.slice(0, offset))
        pending = pending.slice(offset)
        return
      }
    }
    if (pending) emit(pending)
    pending = ''
  }
}
