import { apiFetch } from '@/lib/api/client';
import type { SuccessResponse } from '@/lib/api/types';
import type { TopologyConnection, TopologyMap, TopologyMapType, TopologyNode } from './types';
/** One cache entry for the Site's full device list, shared by the topology map and the observed (SNMP) view. */
export const topologyDevicesKey = (siteId: string) => ['topology', 'devices', siteId] as const;
export const listTopologyMaps = (siteId?: string) => apiFetch<{ items: TopologyMap[]; total: number }>(`/api/v1/topology/maps${siteId ? `?siteId=${encodeURIComponent(siteId)}&pageSize=100` : '?pageSize=100'}`);
export const getTopologyMap = (id: string) => apiFetch<TopologyMap>(`/api/v1/topology/maps/${id}`);
export const getTopologyConnectionPortAvailability = (mapId: string, excludeConnectionId?: string) => apiFetch<{ usedInterfaceIds: string[] }>(`/api/v1/topology/maps/${mapId}/connection-port-availability${excludeConnectionId ? `?excludeConnectionId=${encodeURIComponent(excludeConnectionId)}` : ''}`);
export const createTopologyMap = (body: { name: string; type: TopologyMapType; siteId: string; filters?: { vlanIds: string[] } }) => apiFetch<TopologyMap>('/api/v1/topology/maps', { method: 'POST', body: JSON.stringify(body) });
export const updateTopologyMap = (id: string, body: Partial<Pick<TopologyMap, 'name' | 'type'>> & { expectedRevision: number }) => apiFetch<TopologyMap>(`/api/v1/topology/maps/${id}`, { method: 'PATCH', body: JSON.stringify(body) });
export const deleteTopologyMap = (id: string, revision?: number) => apiFetch<SuccessResponse>(`/api/v1/topology/maps/${id}${revision === undefined ? '' : `?revision=${revision}`}`, { method: 'DELETE' });
export const replaceTopologyNodes = (id: string, revision: number, nodes: TopologyNode[]) => apiFetch<TopologyMap>(`/api/v1/topology/maps/${id}/nodes`, { method: 'PUT', body: JSON.stringify({ revision, nodes: nodes.map((node) => ({ deviceId: node.deviceId, x: node.x, y: node.y, label: node.label })) }) });
export const createTopologyConnection = (id: string, body: { sourceNodeId: string; targetNodeId: string; revision: number; sourceInterfaceId: string; targetInterfaceId: string; type?: 'PHYSICAL' | 'LOGICAL'; label?: string }) => {
  const { sourceNodeId, targetNodeId, ...connection } = body;
  return apiFetch<TopologyConnection>(`/api/v1/topology/maps/${id}/connections`, {
    method: 'POST',
    body: JSON.stringify({ ...connection, sourceDeviceId: sourceNodeId.split(':').pop(), targetDeviceId: targetNodeId.split(':').pop() }),
  });
};
export const updateTopologyConnection = (connectionId: string, body: { label?: string; notes?: string; type?: 'PHYSICAL' | 'LOGICAL'; sourceInterfaceId?: string | null; targetInterfaceId?: string | null; expectedRevisions?: Record<string, number> }) => apiFetch<TopologyConnection>(`/api/v1/topology/connections/${connectionId}`, { method: 'PATCH', body: JSON.stringify(body) });
export const deleteTopologyConnection = (mapId: string, connectionId: string, revision: number) => apiFetch<SuccessResponse>(`/api/v1/topology/maps/${mapId}/connections/${connectionId}?revision=${revision}`, { method: 'DELETE' });
