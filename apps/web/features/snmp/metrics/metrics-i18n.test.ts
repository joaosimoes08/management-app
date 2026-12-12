import { describe, expect, it } from 'vitest';
import { messages as deDE } from '@/lib/i18n/messages/metrics/de-DE';
import { messages as enUS } from '@/lib/i18n/messages/metrics/en-US';
import { messages as esES } from '@/lib/i18n/messages/metrics/es-ES';
import { messages as frFR } from '@/lib/i18n/messages/metrics/fr-FR';
import { messages as itIT } from '@/lib/i18n/messages/metrics/it-IT';
import { messages as ptPT } from '@/lib/i18n/messages/metrics/pt-PT';
import { FIELD_ERROR_CODES, METRIC_ERROR_CODES } from './metrics-shared';

const locales = { 'en-US': enUS, 'es-ES': esES, 'fr-FR': frFR, 'de-DE': deDE, 'it-IT': itIT } as Record<string, Record<string, string>>;
const reference = ptPT as Record<string, string>;
const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();

describe('metrics keyed messages', () => {
  it.each(Object.entries(locales))('%s has every pt-PT key, non-empty, with the same placeholders', (_locale, messages) => {
    expect(Object.keys(messages).sort()).toEqual(Object.keys(reference).sort());
    for (const [key, text] of Object.entries(messages)) {
      expect(text.trim(), key).not.toBe('');
      expect(placeholders(text), key).toEqual(placeholders(reference[key]));
    }
  });

  it('has a message for every API error code and field error code', () => {
    for (const code of METRIC_ERROR_CODES) expect(reference, code).toHaveProperty([`metrics.error.${code}`]);
    for (const code of FIELD_ERROR_CODES) expect(Object.keys(reference).some((key) => key.endsWith(`.${code}`)), code).toBe(true);
  });
});
