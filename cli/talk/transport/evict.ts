export const evictOldest = <K, V>(
  map: Map<K, V>,
  limit: number,
  evictable: (value: V) => boolean,
): ReadonlyArray<V> => {
  const evicted: Array<V> = [];
  if (map.size <= limit) return evicted;
  for (const [key, value] of map) {
    if (map.size <= limit) break;
    if (!evictable(value)) continue;
    map.delete(key);
    evicted.push(value);
  }
  return evicted;
};
