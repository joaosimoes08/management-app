import { isAppPath, isFiniteNumber, isRecord, isString, parseJson } from '@/lib/data-guards';

export type RecentItem = { id: string; label: string; href: string; kind: string; visitedAt: number };
const storageKey = (userId: string) => `management-app:recent-items:${userId}`;

/** Stored recent items, keeping only well-formed in-app entries; anything else in storage reads as an empty list. */
export function parseRecentItems(raw: string | null): RecentItem[] {
  const value = parseJson(raw);
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry): RecentItem[] => isRecord(entry) && isString(entry.id) && isString(entry.label) && isString(entry.kind) && isAppPath(entry.href)
    ? [{ id: entry.id, label: entry.label, kind: entry.kind, href: entry.href, visitedAt: isFiniteNumber(entry.visitedAt) ? entry.visitedAt : 0 }]
    : []);
}

export function rememberRecentItem(userId: string | undefined, item: Omit<RecentItem, 'visitedAt'>) {
  if (!userId || typeof window === 'undefined') return;
  try {
    const key = storageKey(userId);
    const existing = parseRecentItems(window.localStorage.getItem(key));
    const next = [{ ...item, visitedAt: Date.now() }, ...existing.filter((entry) => entry.id !== item.id)].slice(0, 6);
    window.localStorage.setItem(key, JSON.stringify(next));
  } catch { /* Recent history is optional when browser storage is unavailable. */ }
}

