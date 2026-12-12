'use client';

import { useId, useState } from 'react';
import { Table2 } from 'lucide-react';
import { useUiText } from '@/components/ui/use-ui-text';
import { formatDateTime } from '@/lib/format/date';
import type { MetricHistory, MetricHistoryPoint } from './metrics-api';
import { formatMetricValue, OPERATOR_SYMBOL } from './metrics-shared';

const W = 720, H = 220, LEFT = 64, RIGHT = 16, TOP = 14, BOTTOM = 30;
const plotW = W - LEFT - RIGHT, plotH = H - TOP - BOTTOM;

/** Round axis ticks: a 1/2/2.5/5 × 10ⁿ step with about four intervals, so a 0–94 % series gets 0/25/50/75/100. */
export function niceTicks(low: number, high: number, intervals = 4): number[] {
  if (!Number.isFinite(low) || !Number.isFinite(high)) return [0, 1];
  if (high === low) high = low + 1;
  const raw = (high - low) / intervals;
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((factor) => factor * magnitude).find((candidate) => candidate >= raw * 0.999) ?? 10 * magnitude;
  const start = Math.floor(low / step + 1e-9) * step, end = Math.ceil(high / step - 1e-9) * step;
  const ticks: number[] = [];
  for (let value = start; value <= end + step / 2; value += step) ticks.push(Number(value.toPrecision(12)));
  return ticks;
}

/**
 * Item history: the value line (min–max band on trends), dashed threshold and recovery lines of the rules on this item,
 * hatched no-data gaps (never drawn as zero) and a marker under each failed collection (RAW samples only).
 */
export function MetricHistoryChart({ history }: { history: MetricHistory }) {
  const t = useUiText();
  const id = useId().replace(/:/g, '');
  const patternId = `metric-gap-${id}`;
  const [showNumbers, setShowNumbers] = useState(false);
  const from = Date.parse(history.from), to = Date.parse(history.to);
  const span = Math.max(1, to - from);
  const valued = history.points.filter((point): point is MetricHistoryPoint & { value: number } => point.value != null);
  const thresholds = history.thresholds.filter((rule) => rule.enabled !== false).flatMap((rule) => [
    ...(rule.operator && rule.threshold != null ? [{ key: `${rule.key}:p`, value: rule.threshold, label: `${OPERATOR_SYMBOL[rule.operator]} ${formatMetricValue(rule.threshold, history.unit)}`, severity: rule.severity, recovery: false, name: rule.name, below: rule.recoveryThreshold != null && rule.threshold < rule.recoveryThreshold }] : []),
    ...(rule.recoveryOperator && rule.recoveryThreshold != null ? [{ key: `${rule.key}:r`, value: rule.recoveryThreshold, label: `${OPERATOR_SYMBOL[rule.recoveryOperator]} ${formatMetricValue(rule.recoveryThreshold, history.unit)}`, severity: rule.severity, recovery: true, name: rule.name, below: rule.threshold != null && rule.recoveryThreshold < rule.threshold }] : []),
  ]);
  const all = [...valued.flatMap((point) => [point.value, point.min ?? point.value, point.max ?? point.value]), ...thresholds.map((line) => line.value)];
  const yTicks = niceTicks(Math.min(0, ...all), Math.max(...all, 0));
  const min = yTicks[0], max = yTicks[yTicks.length - 1];
  const x = (time: number) => LEFT + Math.max(0, Math.min(1, (time - from) / span)) * plotW;
  const y = (value: number) => TOP + (1 - (value - min) / (max - min)) * plotH;
  const gaps = history.gaps.map((gap) => ({ from: Date.parse(gap.from), to: Date.parse(gap.to) }));
  const segments: string[][] = [];
  let previous: number | null = null;
  for (const point of history.points) {
    const time = Date.parse(point.t);
    const broken = point.value == null || previous == null || gaps.some((gap) => gap.from < time && gap.to > previous!);
    if (point.value == null) { previous = null; continue; }
    if (broken) segments.push([]);
    segments[segments.length - 1].push(`${x(time).toFixed(1)},${y(point.value).toFixed(1)}`);
    previous = time;
  }
  const band = valued.filter((point) => point.min != null && point.max != null);
  const errors = history.points.filter((point) => point.outcome && point.outcome !== 'OK');
  const longRange = span > 2 * 86_400_000;
  const ticks = Array.from({ length: 5 }, (_, index) => from + (span * index) / 4);
  const last = valued.at(-1)?.value;
  const clock = (time: number | string) => formatDateTime(time, longRange ? { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' } : { hour: '2-digit', minute: '2-digit' });
  const peak = valued.reduce<(typeof valued)[number] | undefined>((best, point) => !best || (point.max ?? point.value) > (best.max ?? best.value) ? point : best, undefined);
  const lastError = errors.at(-1);
  const visibleSummary = [
    peak ? t('metrics.chart.peak', undefined, { value: formatMetricValue(peak.max ?? peak.value, history.unit), time: clock(peak.t) }) : null,
    ...gaps.slice(0, 2).map((gap) => t('metrics.chart.noDataRange', undefined, { from: clock(gap.from), to: clock(gap.to) })),
    gaps.length > 2 ? t('metrics.chart.moreGaps', undefined, { count: gaps.length - 2 }) : null,
    history.resolution !== 'RAW' ? null : lastError ? t('metrics.chart.failedPolls', undefined, { count: errors.length, time: clock(lastError.t) }) : t('metrics.chart.noFailures'),
  ].filter(Boolean).join(' · ');
  const tableId = `metric-numbers-${id}`;
  const rowTime: Intl.DateTimeFormatOptions = { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', second: history.resolution === 'RAW' ? '2-digit' : undefined };
  const numberRows: Array<{ time: number; gap: { from: number; to: number }; point?: undefined } | { time: number; point: MetricHistoryPoint; gap?: undefined }> = [
    ...history.points.map((point) => ({ time: Date.parse(point.t), point })),
    ...gaps.map((gap) => ({ time: gap.from, gap })),
  ].sort((a, b) => a.time - b.time);
  const summary = t('metrics.chart.summary', undefined, { name: history.name, count: valued.length, min: formatMetricValue(valued.length ? Math.min(...valued.map((point) => point.value)) : null, history.unit), max: formatMetricValue(valued.length ? Math.max(...valued.map((point) => point.value)) : null, history.unit), last: formatMetricValue(last, history.unit), gaps: gaps.length, errors: errors.length });

  return <figure className="metric-history">
    <div className="metric-history-summary">
      <p>{visibleSummary}</p>
      {history.points.length > 0 && <button type="button" className="secondary-button" aria-expanded={showNumbers} aria-controls={tableId} onClick={() => setShowNumbers(!showNumbers)}><Table2 size={13} aria-hidden="true" /> {showNumbers ? t('metrics.chart.hideNumbers') : t('metrics.chart.showNumbers')}</button>}
    </div>
    <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={summary}>
      <defs><pattern id={patternId} width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><line x1="0" y1="0" x2="0" y2="6" className="metric-gap-hatch" /></pattern></defs>
      {yTicks.map((value, index) => <g key={index}><line x1={LEFT} x2={W - RIGHT} y1={y(value)} y2={y(value)} className="snmp-chart-grid" /><text x={LEFT - 6} y={y(value) + 3} textAnchor="end" className="metric-axis-label">{formatMetricValue(value, history.unit)}</text></g>)}
      {ticks.map((time, index) => <text key={index} x={x(time)} y={H - 10} textAnchor={index === 0 ? 'start' : index === 4 ? 'end' : 'middle'} className="metric-axis-label">{formatDateTime(time, longRange ? { day: '2-digit', month: 'short' } : { hour: '2-digit', minute: '2-digit' })}</text>)}
      {gaps.map((gap, index) => <rect key={index} x={x(gap.from)} y={TOP} width={Math.max(2, x(gap.to) - x(gap.from))} height={plotH} fill={`url(#${patternId})`} className="metric-gap"><title>{t('metrics.chart.gap', undefined, { from: formatDateTime(gap.from), to: formatDateTime(gap.to) })}</title></rect>)}
      {band.length > 1 && <polygon className="metric-band" points={[...band.map((point) => `${x(Date.parse(point.t)).toFixed(1)},${y(point.max!).toFixed(1)}`), ...[...band].reverse().map((point) => `${x(Date.parse(point.t)).toFixed(1)},${y(point.min!).toFixed(1)}`)].join(' ')} />}
      {thresholds.map((line) => <g key={line.key} className={line.recovery ? 'metric-recovery' : 'metric-threshold'} data-severity={line.severity}><line x1={LEFT} x2={W - RIGHT} y1={y(line.value)} y2={y(line.value)} /><text x={W - RIGHT - 4} y={y(line.value) + (line.below ? 11 : -4)} textAnchor="end">{line.label}</text><title>{`${line.name} · ${line.recovery ? t('metrics.chart.recovery') : t('metrics.chart.threshold')} ${line.label}`}</title></g>)}
      {segments.map((segment, index) => segment.length > 1 ? <polyline key={index} points={segment.join(' ')} className="metric-line" /> : <circle key={index} cx={segment[0].split(',')[0]} cy={segment[0].split(',')[1]} r="2.5" className="metric-dot" />)}
      {errors.map((point, index) => <g key={index} className="metric-error-marker" transform={`translate(${x(Date.parse(point.t))},${TOP + plotH - 2})`}><path d="M0,-8 L5,0 L-5,0 Z" /><title>{`${formatDateTime(point.t)} · ${t(`metrics.outcome.${point.outcome}`)}`}</title></g>)}
      {!history.points.length && <text x={LEFT + plotW / 2} y={TOP + plotH / 2} textAnchor="middle" className="snmp-chart-empty">{t('metrics.chart.empty')}</text>}
    </svg>
    <figcaption className="snmp-chart-legend metric-legend">
      <span><i className="metric-legend-line" /> {t('metrics.chart.value')}</span>
      {thresholds.some((line) => !line.recovery) && <span><i className="metric-legend-threshold" /> {t('metrics.chart.threshold')}</span>}
      {thresholds.some((line) => line.recovery) && <span><i className="metric-legend-recovery" /> {t('metrics.chart.recovery')}</span>}
      <span><i className="metric-legend-gap" /> {t('metrics.chart.noData')}</span>
      <span><i className="metric-legend-error" /> {t('metrics.chart.error')}</span>
      <small>{t(`metrics.chart.resolution.${history.resolution}`)}{history.resolution !== 'RAW' ? ` · ${t('metrics.chart.noErrorMarkers')}` : ''}{history.truncated ? ` · ${t('metrics.chart.truncated')}` : ''}</small>
    </figcaption>
    <div id={tableId} className="metric-numbers" role="region" aria-label={t('metrics.chart.table.caption', undefined, { name: history.name })} tabIndex={showNumbers ? 0 : -1} hidden={!showNumbers}>
      {showNumbers && thresholds.length > 0 && <dl className="metric-numbers-thresholds" aria-label={t('metrics.chart.table.thresholds')}>
        {thresholds.map((line) => <div key={line.key}><dt>{line.name}</dt><dd>{line.recovery ? t('metrics.chart.recovery') : t('metrics.chart.threshold')} <span className="mono">{line.label}</span></dd></div>)}
      </dl>}
      {showNumbers && <table className="ip-table metric-numbers-table">
        <caption className="metrics-sr-only">{t('metrics.chart.table.caption', undefined, { name: history.name })}</caption>
        <thead><tr><th scope="col">{t('metrics.chart.table.time')}</th><th scope="col">{t('metrics.chart.value')}</th>{band.length > 0 && <><th scope="col">{t('metrics.chart.table.min')}</th><th scope="col">{t('metrics.chart.table.max')}</th></>}<th scope="col">{t('metrics.chart.table.result')}</th></tr></thead>
        <tbody>{numberRows.map((row) => row.gap
          ? <tr key={`gap-${row.time}`} className="metric-numbers-gap"><th scope="row" className="mono">{formatDateTime(row.time, rowTime)}</th><td colSpan={band.length > 0 ? 4 : 2}>{t('metrics.chart.gap', undefined, { from: formatDateTime(row.gap.from), to: formatDateTime(row.gap.to) })}</td></tr>
          : <tr key={row.point.t}><th scope="row" className="mono">{formatDateTime(row.point.t, rowTime)}</th><td className="mono">{formatMetricValue(row.point.value, history.unit)}</td>{band.length > 0 && <><td className="mono">{formatMetricValue(row.point.min, history.unit)}</td><td className="mono">{formatMetricValue(row.point.max, history.unit)}</td></>}<td>{row.point.outcome ? t(`metrics.outcome.${row.point.outcome}`) : row.point.value == null ? t('metrics.chart.noData') : '—'}</td></tr>)}</tbody>
      </table>}
    </div>
  </figure>;
}
