import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { translateMessage } from '@/lib/i18n/i18n';
import { topologyLegendSeverities } from '@/features/topology/filters';
import { SEVERITY_ORDER, severityName, type Translate } from './alert-meta';
import { SeverityLegend, SeverityTag } from './alert-severity';

afterEach(cleanup);

const pt: Translate = (key, fallback, params) => translateMessage('pt-PT', key, fallback, params);

describe('alert severities follow the API (OperationalAlertSeverity)', () => {
  it('lists exactly CRITICAL, HIGH, WARNING and INFO, most severe first', () => {
    expect([...SEVERITY_ORDER]).toEqual(['CRITICAL', 'HIGH', 'WARNING', 'INFO']);
  });

  it('names the four API severities and shows any other code as itself', () => {
    expect(SEVERITY_ORDER.map((severity) => severityName(severity, pt))).toEqual(['Crítico', 'Alto', 'Aviso', 'Info']);
    expect(severityName('MEDIUM', pt)).toBe('MEDIUM');
    expect(severityName('LOW', pt)).toBe('LOW');
    expect(severityName('FUTURE_LEVEL', pt)).toBe('FUTURE_LEVEL');
  });

  it('renders a tag for an unknown severity safely, with its code and no meaning', () => {
    render(<SeverityTag severity="medium" />);
    const tag = screen.getByText('MEDIUM');
    expect(tag).toHaveClass('severity-tag');
    expect(tag).not.toHaveAttribute('title');
  });

  it('the legend shows only the four API severities', () => {
    render(<SeverityLegend />);
    const legend = screen.getByRole('region', { name: /./ });
    expect(within(legend).getAllByRole('term').map((term) => term.textContent)).toEqual(['Crítico', 'Alto', 'Aviso', 'Info']);
  });

  it('the topology legend uses only severities the API sends', () => {
    for (const [severity] of topologyLegendSeverities) expect(SEVERITY_ORDER).toContain(severity);
  });

  it('the topology legend names INFO as informational, never as low', () => {
    const infoKey = topologyLegendSeverities.find(([severity]) => severity === 'INFO')?.[1] ?? '';
    expect(infoKey).toBe('topology.filters.severity.info');
    expect(translateMessage('pt-PT', infoKey)).toBe('Informativo');
    expect(translateMessage('en-US', infoKey)).toBe('Informational');
    for (const [, key] of topologyLegendSeverities) expect(translateMessage('en-US', key)).not.toMatch(/low/i);
  });
});
