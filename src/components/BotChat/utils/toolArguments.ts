// Live SSE may carry tool arguments as an object, while older chat history
// stores a JSON string. Widgets only need string fields for labels and editing.
export function readToolArgumentStrings(value: unknown): Record<string, string> {
  let parsed = value;
  if (typeof value === 'string') {
    try { parsed = JSON.parse(value); } catch { return {}; }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  return Object.fromEntries(
    Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
  );
}
