'use client';

import { useCallback, useEffect, useRef } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { dashboardKeys, getTopbarState } from '@/features/dashboard/api';
import { useOperationalEvents } from '@/features/operations/use-operational-events';
import type { OperationEvent } from '@/features/operations/sse';
import { NOTIFICATIONS_CHANGED } from '@/features/profile/api';
import { useUiText } from '@/components/ui/use-ui-text';
import { unavailableTopbarState, type TopbarState } from './topbar-state';

/** Events closer together than this are one refresh. */
export const EVENT_COALESCE_MS = 250;
const SNAPSHOT_FRESH_MS = 5_000;
/**
 * Slow safety refresh. Running processes and environment state are not published as operational events (only
 * alerts are), so a discovery job starting or finishing reaches the bell through this. Paused in hidden tabs.
 */
export const TOPBAR_SAFETY_REFRESH_MS = 60_000;

export interface UseTopbarStateOptions {
  /** Called with the alert id an operational event carries, before the state is reloaded. */
  onAlertEvent?: (alertId: string) => void;
}

/**
 * Topbar state (alerts, notifications, running processes) for the header bell. One refresh path:
 * loads on mount, then reloads on each real operational event (heartbeats are ignored) while the event
 * stream is up, and on the stream's own 30 s fallback poll while it is down (paused in hidden tabs).
 * A stream that goes silent (no event, no heartbeat for STREAM_STALL_MS) counts as down: the fallback
 * reloads once and the stream reconnects. A local notification change also reloads. A slow safety refresh
 * (TOPBAR_SAFETY_REFRESH_MS, visible tabs only) picks up processes and environment state, which have no events.
 * Heartbeats never cause a request.
 * A failed request yields the unavailable state rather than an error.
 */
export function useTopbarState({ onAlertEvent }: UseTopbarStateOptions = {}): TopbarState {
  const ui = useUiText();
  // Loads on mount; a failed request shows the unavailable state rather than an error. No retry, as before.
  const topbar = useQuery({ queryKey: dashboardKeys.topbarState, queryFn: () => getTopbarState().catch(() => unavailableTopbarState(ui)), retry: false, staleTime: 0, refetchOnReconnect: false, refetchInterval: TOPBAR_SAFETY_REFRESH_MS, refetchIntervalInBackground: false });
  const { refetch } = topbar;
  // Mount and the events fallback poll can ask at once; they share one request in flight. An operational
  // event passes fresh=true, because a request that started before the event may predate the change.
  // The older request is cancelled first: React Query alone would reuse it while there is no data yet.
  const queryClient = useQueryClient();
  const loadTopbarState = useCallback(async (fresh = false) => {
    if (fresh) await queryClient.cancelQueries({ queryKey: dashboardKeys.topbarState, exact: true });
    return (await refetch({ cancelRefetch: fresh })).data ?? unavailableTopbarState(ui);
  }, [queryClient, refetch, ui]);
  // Events in a burst fold into one fresh load.
  const pending = useRef<number | undefined>(undefined);
  const onEvent = useCallback((event: OperationEvent) => {
    if (event.event === 'heartbeat') return;
    if (event.event === 'snapshot') {
      // The snapshot sent on (re)connect is a catch-up: skip it when the state is already loading or just loaded.
      const query = queryClient.getQueryState(dashboardKeys.topbarState);
      if (query?.fetchStatus === 'fetching' || (query?.dataUpdatedAt && Date.now() - query.dataUpdatedAt < SNAPSHOT_FRESH_MS)) return;
    }
    const alertId = (event.data as { alertId?: string } | null)?.alertId;
    if (alertId) onAlertEvent?.(alertId);
    if (pending.current !== undefined) window.clearTimeout(pending.current);
    pending.current = window.setTimeout(() => { pending.current = undefined; void loadTopbarState(true); }, EVENT_COALESCE_MS);
  }, [loadTopbarState, onAlertEvent, queryClient]);
  useOperationalEvents({ fallback: () => loadTopbarState(), onEvent });
  useEffect(() => {
    const onNotificationsChanged = () => { void loadTopbarState(); };
    window.addEventListener(NOTIFICATIONS_CHANGED, onNotificationsChanged);
    return () => {
      window.removeEventListener(NOTIFICATIONS_CHANGED, onNotificationsChanged);
      if (pending.current !== undefined) window.clearTimeout(pending.current);
    };
  }, [loadTopbarState]);

  return topbar.data ?? unavailableTopbarState(ui);
}
