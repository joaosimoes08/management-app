/**
 * Alerts a producer must treat as "still tracked": every open alert, plus manually resolved ones whose condition has
 * not been reported cleared yet. Producers that compute resolveKeys from their open keys use this, so a key they
 * report cleared also marks a manual resolve as cleared (the next occurrence then reopens it).
 */
export const TRACKED_ALERT_WHERE = { OR: [{ status: { not: 'RESOLVED' as const } }, { status: 'RESOLVED' as const, resolutionKind: 'MANUAL' as const, clearedAt: null }] };

/** Reason stored on alerts the reconciler resolves because their condition cleared. */
export const AUTO_RESOLUTION_REASON = 'Resolvido automaticamente pela reconciliação.';
