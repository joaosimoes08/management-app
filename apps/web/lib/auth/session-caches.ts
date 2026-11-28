/**
 * Caches that hold one signed-in user's data outside React Query (for example downloaded asset images)
 * register a clear function here. The auth provider calls `clearSessionCaches()` when the session ends
 * or a different user signs in, so the next user never sees the previous user's cached data.
 * Kept in lib so the auth layer never imports a feature.
 */
const clearers = new Set<() => void>();

export function registerSessionCache(clear: () => void): () => void {
  clearers.add(clear);
  return () => { clearers.delete(clear); };
}

export function clearSessionCaches() {
  for (const clear of clearers) {
    try { clear(); } catch { /* one failing cache must not keep the others */ }
  }
}
