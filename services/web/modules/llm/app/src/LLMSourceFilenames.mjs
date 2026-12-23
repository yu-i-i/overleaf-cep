import { ProjectSourceError } from './LLMProjectFiles.mjs'

// A name chosen by the author is exact; a model-suggested name is a hint.
// This allocates names only. It never interprets or rewrites LaTeX references.
export function allocateSourceNames(files, existing) {
  const occupied = new Set([...existing].map(name => name.toLowerCase()))
  const conflicts = files.filter(file => file.namePolicy === 'exact' && occupied.has(file.name.toLowerCase())).map(file => file.name)
  // Reserve all original names so one allocation cannot steal another file's
  // requested name (including an exact name later in the same proposal).
  const reserved = new Set([...occupied, ...files.map(file => file.name.toLowerCase())])
  // Alternatives for exact collisions are informational only. The model must
  // submit a new complete proposal; no exact name is silently changed.
  const assignments = []
  for (const file of files) {
    if (!occupied.has(file.name.toLowerCase())) continue
    const dot = file.name.lastIndexOf('.')
    const extension = file.name.slice(dot)
    const slash = file.name.lastIndexOf('/') + 1
    const directory = file.name.slice(0, slash)
    const stem = file.name.slice(slash, dot)
    for (let i = 2; ; i++) {
      const suffix = `-${i}${extension}`
      const stemLength = Math.min(60, 1024 - directory.length) - suffix.length
      if (stemLength < 1) throw new ProjectSourceError('Use a shorter filename or destination path to resolve the name conflict.')
      const name = directory + stem.slice(0, stemLength) + suffix
      if (reserved.has(name.toLowerCase())) continue
      reserved.add(name.toLowerCase())
      assignments.push({ requested: file.name, available: name })
      break
    }
  }
  return { assignments, conflicts }
}
