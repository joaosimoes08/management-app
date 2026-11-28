/**
 * True when `id` can be a real device id: the API's ids are UUIDs, and tests use short slugs, so letters, digits,
 * `-` and `_` only. Placeholders such as `#`, `undefined` or an empty route segment are not: requesting
 * `/api/v1/devices/#` would send `GET /api/v1/devices/` (the browser drops the `#`), so callers skip the request.
 */
export function isRealDeviceId(id: string | null | undefined): id is string {
  if (!id) return false;
  if (id === 'undefined' || id === 'null') return false;
  return /^[A-Za-z0-9_-]+$/.test(id);
}
