// Match isMcpInputSchemaDeclarable in @earendil-works/pi-mcp 1.9.1
// (dist/input-schema.js). These JSON Schema keywords contain data, not subschemas.
const PROVIDER_PROPERTY_NAME = /^[a-zA-Z0-9_.-]{1,64}$/u;
const LITERAL_KEYWORDS = new Set(["const", "enum", "default", "examples"]);

/** Whether an MCP input schema can be sent as a direct tool declaration. */
export function isMcpInputSchemaDeclarable(schema: unknown): boolean {
  const seen = new WeakSet<object>();
  const seenPropertyMaps = new WeakSet<object>();
  const pending = [schema];
  while (pending.length > 0) {
    const value = pending.pop();
    if (value === null || typeof value !== "object" || seen.has(value)) continue;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const item of value) pending.push(item);
      continue;
    }
    for (const [key, field] of Object.entries(value)) {
      if (LITERAL_KEYWORDS.has(key)) continue;
      if (key === "properties" && field !== null && typeof field === "object" && !Array.isArray(field)) {
        if (seenPropertyMaps.has(field)) continue;
        seenPropertyMaps.add(field);
        for (const [name, property] of Object.entries(field)) {
          if (!PROVIDER_PROPERTY_NAME.test(name)) return false;
          pending.push(property);
        }
      } else {
        pending.push(field);
      }
    }
  }
  return true;
}
