import { describe, expect, it } from 'vitest';
import { isUnavailableTopbarState, topbarBadgeSeverity, unavailableTopbarState, type TopbarAlert } from './topbar-state';

const of = (...severities: TopbarAlert['severity'][]) => severities.map((severity) => ({ severity }));

describe('topbarBadgeSeverity', () => {
  it('takes the most severe alert: CRITICAL, then HIGH, then WARNING; neutral for INFO or nothing', () => {
    expect(topbarBadgeSeverity(of('INFO', 'WARNING', 'HIGH', 'CRITICAL'))).toBe('critical');
    expect(topbarBadgeSeverity(of('INFO', 'HIGH', 'WARNING'))).toBe('high');
    expect(topbarBadgeSeverity(of('HIGH'))).toBe('high');
    expect(topbarBadgeSeverity(of('WARNING', 'INFO'))).toBe('warning');
    expect(topbarBadgeSeverity(of('INFO'))).toBe('neutral');
    expect(topbarBadgeSeverity([])).toBe('neutral');
  });
});

describe('isUnavailableTopbarState', () => {
  it('recognises only the local fallback', () => {
    expect(isUnavailableTopbarState(unavailableTopbarState())).toBe(true);
    expect(isUnavailableTopbarState({ ...unavailableTopbarState(), alerts: [] })).toBe(false);
  });
});
