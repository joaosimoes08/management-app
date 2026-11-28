import { afterEach, describe, expect, it } from 'vitest';
import { parseRecentItems, rememberRecentItem } from './recent-items';

afterEach(() => {
  window.localStorage.clear();
});

describe('stored recent items', () => {
  const key = 'management-app:recent-items:user-1';
  const valid = { id: 'device:1', kind: 'Equipamento', label: 'Core', href: '/infraestrutura/equipamentos/1', visitedAt: 5 };

  it('reads valid entries unchanged', () => {
    expect(parseRecentItems(JSON.stringify([valid]))).toEqual([valid]);
  });

  it('reads corrupt JSON, the wrong shape and a missing key as an empty list', () => {
    expect(parseRecentItems('{not json')).toEqual([]);
    expect(parseRecentItems(JSON.stringify({ items: [valid] }))).toEqual([]);
    expect(parseRecentItems(null)).toEqual([]);
  });

  it('drops malformed entries and links that leave the app, keeping the rest', () => {
    const stored = [valid, { id: 1, kind: 'Host', label: 'x', href: '/ipam' }, { ...valid, id: 'evil', href: 'javascript:alert(1)' }, { ...valid, id: 'old', visitedAt: undefined }];
    expect(parseRecentItems(JSON.stringify(stored))).toEqual([valid, { ...valid, id: 'old', visitedAt: 0 }]);
  });

  it('still records a visit when the stored list is corrupt or has the wrong shape', () => {
    for (const stored of ['{not json', JSON.stringify({ not: 'a list' })]) {
      window.localStorage.setItem(key, stored);
      rememberRecentItem('user-1', { id: 'host:1', kind: 'Host', label: 'h1', href: '/ipam?hostId=1' });
      expect(parseRecentItems(window.localStorage.getItem(key)).map((item) => item.id)).toEqual(['host:1']);
    }
  });
});
