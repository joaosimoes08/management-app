/**
 * Test helper (not a spec): an in-memory OperationalAlert / OperationalAlertUserState store implementing the subset
 * of Prisma calls OperationsService uses, with real `where` matching, so lifecycle specs exercise the actual queries.
 */
const same = (a: unknown, b: unknown) => (a instanceof Date || b instanceof Date)
  ? (a instanceof Date ? a.getTime() : a) === (b instanceof Date ? b.getTime() : b)
  : (a ?? null) === (b ?? null);

function matchValue(value: any, cond: any): boolean {
  if (cond === null) return value == null;
  if (cond instanceof Date || typeof cond !== 'object') return same(value, cond);
  if ('not' in cond && (cond.not === null ? value == null : same(value, cond.not))) return false;
  if (cond.in && !cond.in.some((item: unknown) => same(value, item))) return false;
  if (cond.notIn && cond.notIn.some((item: unknown) => same(value, item))) return false;
  if (cond.lte !== undefined && !(value != null && value <= cond.lte)) return false;
  if (cond.gte !== undefined && !(value != null && value >= cond.gte)) return false;
  if (cond.lt !== undefined && !(value != null && value < cond.lt)) return false;
  if (cond.gt !== undefined && !(value != null && value > cond.gt)) return false;
  return true;
}

export function matchesWhere(row: any, where: any = {}): boolean {
  return Object.entries(where).every(([key, cond]: [string, any]) => {
    if (cond === undefined) return true;
    if (key === 'OR') return cond.some((item: any) => matchesWhere(row, item));
    if (key === 'AND') return cond.every((item: any) => matchesWhere(row, item));
    return matchValue(row[key], cond);
  });
}

const pick = (row: any, select?: Record<string, boolean>) => (select ? Object.fromEntries(Object.keys(select).filter((key) => select[key]).map((key) => [key, row[key]])) : { ...row });
const apply = (row: any, data: any) => {
  for (const [key, value] of Object.entries(data)) {
    if (value && typeof value === 'object' && 'increment' in (value as object)) row[key] = (row[key] ?? 0) + (value as { increment: number }).increment;
    else if (value !== undefined) row[key] = value;
  }
  return row;
};

export function memoryAlertDb(initial: any[] = []) {
  let seq = 0;
  const base = () => ({ status: 'OPEN', occurrenceCount: 1, siteId: null, entityType: null, entityId: null, actionHref: null, detail: '', acknowledgedAt: null, acknowledgedById: null, snoozedUntil: null, snoozeReason: null, resolvedAt: null, resolvedById: null, resolutionReason: null, resolutionKind: null, clearedAt: null, firstOccurredAt: new Date(0), lastOccurredAt: new Date(0) });
  const rows: any[] = initial.map((row) => ({ ...base(), id: row.id ?? `alert-${++seq}`, ...row }));
  const userStates: any[] = [];
  const calls = { create: 0, update: 0, updateMany: 0 };
  const byKey = (dedupKey: string) => rows.find((row) => row.dedupKey === dedupKey);
  const prisma = {
    operationalAlert: {
      findUnique: async ({ where, select }: any) => { const row = where.id ? rows.find((item) => item.id === where.id) : byKey(where.dedupKey); return row ? pick(row, select) : null; },
      create: async ({ data }: any) => {
        calls.create += 1;
        if (byKey(data.dedupKey)) throw Object.assign(new Error('Unique constraint'), { code: 'P2002' });
        const row = apply({ ...base(), id: `alert-${++seq}` }, data); rows.push(row); return { ...row };
      },
      update: async ({ where, data }: any) => { calls.update += 1; const row = rows.find((item) => item.id === where.id); if (!row) throw new Error('not found'); return { ...apply(row, data) }; },
      updateMany: async ({ where, data }: any) => { calls.updateMany += 1; const hit = rows.filter((row) => matchesWhere(row, where)); hit.forEach((row) => apply(row, data)); return { count: hit.length }; },
      findMany: async ({ where, select, take }: any = {}) => rows.filter((row) => matchesWhere(row, where)).slice(0, take ?? Infinity).map((row) => pick(row, select)),
    },
    operationalAlertUserState: {
      updateMany: async ({ where, data }: any) => { const hit = userStates.filter((state) => matchesWhere(state, where)); hit.forEach((state) => apply(state, data)); return { count: hit.length }; },
      upsert: async ({ where, create, update }: any) => {
        const key = where.alertId_userId; const state = userStates.find((item) => item.alertId === key.alertId && item.userId === key.userId);
        if (state) return apply(state, update); userStates.push({ ...create }); return create;
      },
    },
  };
  const audits: any[] = [];
  const audit = { record: async (entry: any) => { audits.push(entry); }, recordMany: async (entries: any[]) => { audits.push(...entries); return { count: entries.length }; } };
  return { prisma, rows, userStates, audits, audit, calls, byKey };
}
