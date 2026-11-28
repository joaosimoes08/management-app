import { describe, expect, it } from 'vitest';
import { isRealDeviceId } from './device-id';

describe('isRealDeviceId', () => {
  it('accepts UUIDs and slug ids', () => {
    expect(isRealDeviceId('3f2a9c1e-6b4d-4c8e-9a1f-0d2b3c4e5f60')).toBe(true);
    expect(isRealDeviceId('dev-9')).toBe(true);
    expect(isRealDeviceId('unassigned_device')).toBe(true);
  });

  it('rejects missing ids and placeholders', () => {
    for (const id of [null, undefined, '', '#', '%23', 'undefined', 'null', ' ', 'a/b', 'a?b', 'd1#x']) expect(isRealDeviceId(id)).toBe(false);
  });
});
