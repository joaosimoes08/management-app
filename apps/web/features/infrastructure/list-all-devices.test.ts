import { beforeEach, describe, expect, it, vi } from 'vitest';

const { apiFetch } = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock('@/lib/api/client', () => ({ apiFetch }));

import { listAllDevices } from './api';

const pageOf = (page: number, totalPages: number) => ({ items: [{ id: `d${page}` }], total: totalPages, page, pageSize: 100, totalPages });

describe('listAllDevices', () => {
  beforeEach(() => { apiFetch.mockReset(); });

  it('returns the first page as is when there is only one', async () => {
    apiFetch.mockResolvedValueOnce(pageOf(1, 1));
    await expect(listAllDevices('site-1', '')).resolves.toMatchObject({ items: [{ id: 'd1' }] });
    expect(apiFetch).toHaveBeenCalledTimes(1);
  });

  it('requests the remaining pages in parallel batches of 5 and keeps page order', async () => {
    const pending: Array<() => void> = [];
    let inFlight = 0; let maxInFlight = 0;
    apiFetch.mockImplementation((path: string) => {
      const page = Number(new URLSearchParams(path.split('?')[1]).get('page'));
      if (page === 1) return Promise.resolve(pageOf(1, 12));
      inFlight += 1; maxInFlight = Math.max(maxInFlight, inFlight);
      return new Promise((resolve) => pending.push(() => { inFlight -= 1; resolve(pageOf(page, 12)); }));
    });
    const result = listAllDevices('site-1', '');
    // Drain: release every request that is waiting, until all 12 pages are in.
    for (let round = 0; round < 10 && apiFetch.mock.calls.length <= 12; round += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      pending.splice(0).forEach((release) => release());
    }
    const response = await result;
    expect(maxInFlight).toBe(5);
    expect(apiFetch).toHaveBeenCalledTimes(12);
    expect(response.items.map((item) => item.id)).toEqual(Array.from({ length: 12 }, (_, index) => `d${index + 1}`));
    expect(response.pageSize).toBe(12);
  });
});
