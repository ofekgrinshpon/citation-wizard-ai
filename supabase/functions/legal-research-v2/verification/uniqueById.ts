/** Ambiguous bindings never pass, even if the last verdict says "yes". */
export function uniqueById<T, K extends number | string>(
  rows: readonly T[],
  keyOf: (row: T) => K,
): Map<K, T> {
  const seen = new Set<K>();
  const result = new Map<K, T>();
  for (const row of rows) {
    const id = keyOf(row);
    if (seen.has(id)) result.delete(id);
    else result.set(id, row);
    seen.add(id);
  }
  return result;
}
