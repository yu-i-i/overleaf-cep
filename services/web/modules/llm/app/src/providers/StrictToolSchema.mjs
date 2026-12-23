// OpenAI-style constrained decoding requires all properties to be required.
// A declared optional argument is represented by null on that wire format.
// This is a schema encoding, not repair of an invalid model-generated call.
export function strictParameters(schema) {
  if (schema.type === 'object') {
    const properties = Object.fromEntries(Object.entries(schema.properties).map(([name, value]) => {
      const field = strictParameters(value)
      if (schema.required.includes(name)) return [name, field]
      const { description, ...constraint } = field
      return [name, {
        description: [description, 'Use null when not applicable.'].filter(Boolean).join(' '),
        anyOf: [...(constraint.anyOf ?? [constraint]), { type: 'null' }],
      }]
    }))
    return { ...schema, properties, required: Object.keys(properties) }
  }
  if (schema.type === 'array') return { ...schema, items: strictParameters(schema.items) }
  if (schema.anyOf) return { ...schema, anyOf: schema.anyOf.map(strictParameters) }
  return schema
}

// Decode only the explicit null representation of declared optional fields.
// Keep unknown fields, wrong types, malformed JSON and required nulls intact
// so the document-tool validator rejects them. Never move or infer arguments.
export function optionalToolArguments(argumentsJson, schema) {
  let value
  try { value = JSON.parse(argumentsJson) } catch { return argumentsJson }
  let changed = false
  function decode(value, schema) {
    if (schema.type === 'object' && value && typeof value === 'object' && !Array.isArray(value)) {
      return Object.fromEntries(Object.entries(value).flatMap(([name, item]) => {
        const field = Object.hasOwn(schema.properties, name) ? schema.properties[name] : undefined
        if (!field) return [[name, item]]
        if (item === null && !schema.required.includes(name)) {
          changed = true
          return []
        }
        return [[name, decode(item, field)]]
      }))
    }
    if (schema.type === 'array' && Array.isArray(value)) return value.map(item => decode(item, schema.items))
    return value
  }
  const decoded = decode(value, schema)
  return changed ? JSON.stringify(decoded) : argumentsJson
}
