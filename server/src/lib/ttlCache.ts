/** Tiny in-process TTL cache. Render free dynos are single-instance, so this is enough. */
type Entry<T> = { value: T; expiresAt: number }

const store = new Map<string, Entry<unknown>>()

export function cacheGet<T>(key: string): T | undefined {
  const hit = store.get(key)
  if (!hit) return undefined
  if (hit.expiresAt <= Date.now()) {
    store.delete(key)
    return undefined
  }
  return hit.value as T
}

export function cacheSet<T>(key: string, value: T, ttlMs: number): T {
  store.set(key, { value, expiresAt: Date.now() + ttlMs })
  return value
}

export function cacheDelete(prefixOrKey: string): void {
  for (const key of store.keys()) {
    if (key === prefixOrKey || key.startsWith(prefixOrKey)) store.delete(key)
  }
}

export const CACHE_TTL_MS = {
  resolve: 30_000,
  overview: 30_000,
  catalog: 30_000,
  media: 5 * 60_000,
} as const
