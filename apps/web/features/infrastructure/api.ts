import { apiFetch } from '@/lib/api/client';
import type { PaginatedResponse, SuccessResponse } from '@/lib/api/types';
import { deviceFilterQuery, type DeviceUrlFilters } from './device-filters';
import type {
  ApiLoadLevel,
  AssetFile,
  Building,
  BuildingWithRooms,
  Device,
  DeviceInterface,
  DeviceListResponse,
  DeviceModel,
  EffectiveAccess,
  InterfaceInput,
  InfrastructureAccessGroup,
  InfrastructurePermission,
  IpAddress,
  PortLayout,
  PortLayoutV2,
  PowerFeedSource,
  DevicePowerInput,
  RackFace,
  Rack,
  RackPdu,
  RackPowerInput,
  RackPowerTotals,
  RackPlacementPlan,
  Room,
  SiteListResponse,
  VlanListResponse,
} from './types';
import { normalizePortLayout, type PortLayoutFaces } from './utils';
import type { PowerDefaults } from './power';

// ── Access ─────────────────────────────────────────────────────────────────

export function getEffectiveAccess(siteId: string): Promise<EffectiveAccess> {
  return apiFetch<EffectiveAccess>(`/api/v1/access/effective?siteId=${siteId}`);
}

export function listInfrastructureGroups(siteId: string): Promise<InfrastructureAccessGroup[]> {
  return apiFetch<InfrastructureAccessGroup[]>(`/api/v1/settings/access-groups?siteId=${encodeURIComponent(siteId)}`);
}

export function listInfrastructurePermissions(siteId: string): Promise<InfrastructurePermission[]> {
  return apiFetch<InfrastructurePermission[]>(`/api/v1/infrastructure/permissions?siteId=${encodeURIComponent(siteId)}`);
}

export function createInfrastructurePermission(body: { groupId: string; scopeType: string; scopeId: string; permission: string }): Promise<InfrastructurePermission> {
  return apiFetch<InfrastructurePermission>('/api/v1/infrastructure/permissions', { method: 'POST', body: JSON.stringify(body) });
}

export function deleteInfrastructurePermission(id: string): Promise<SuccessResponse> {
  return apiFetch<SuccessResponse>(`/api/v1/infrastructure/permissions/${id}`, { method: 'DELETE' });
}

// ── Sites and physical hierarchy ───────────────────────────────────────────

export function listSites(): Promise<SiteListResponse> {
  return apiFetch<SiteListResponse>('/api/v1/sites?pageSize=100');
}

export function getSiteLocations(siteId: string): Promise<BuildingWithRooms[]> {
  return apiFetch<BuildingWithRooms[]>(`/api/v1/sites/${siteId}/locations`);
}

export function getSiteRacks(siteId: string): Promise<Rack[]> {
  return apiFetch<Rack[]>(`/api/v1/sites/${siteId}/racks`);
}

export function createBuilding(siteId: string, body: { name: string; description?: string }): Promise<Building> {
  return apiFetch<Building>(`/api/v1/sites/${siteId}/buildings`, { method: 'POST', body: JSON.stringify(body) });
}

export function updateBuilding(id: string, body: { name: string; description?: string }): Promise<Building> {
  return apiFetch<Building>(`/api/v1/buildings/${id}`, { method: 'PATCH', body: JSON.stringify(body) });
}

export function createRoom(buildingId: string, body: { name: string }): Promise<Room> {
  return apiFetch<Room>(`/api/v1/buildings/${buildingId}/rooms`, { method: 'POST', body: JSON.stringify(body) });
}

export function updateRoom(id: string, body: { name: string }): Promise<Room> {
  return apiFetch<Room>(`/api/v1/rooms/${id}`, { method: 'PATCH', body: JSON.stringify(body) });
}

// ── Racks ──────────────────────────────────────────────────────────────────

/** New rack; its PDUs are created with it (default "Só rede elétrica": one supplier PDU with the API's default outlets and budget). */
export function createRack(body: { name: string; roomId: string; powerMode?: RackPowerInput['mode']; supplierPdu?: RackPowerInput['supplier']; upsPdu?: RackPowerInput['ups'] }): Promise<Rack> {
  return apiFetch<Rack>('/api/v1/racks', { method: 'POST', body: JSON.stringify(body) });
}

export function reorderRacks(roomId: string, rackIds: string[]): Promise<Rack[]> {
  return apiFetch<Rack[]>(`/api/v1/rooms/${encodeURIComponent(roomId)}/racks/order`, {
    method: 'PATCH',
    body: JSON.stringify({ rackIds }),
  });
}

export function updateRack(id: string, body: { name?: string; roomId?: string }): Promise<Rack> {
  return apiFetch<Rack>(`/api/v1/racks/${id}`, { method: 'PATCH', body: JSON.stringify(body) });
}

export function deleteRack(id: string): Promise<SuccessResponse> {
  return apiFetch<SuccessResponse>(`/api/v1/racks/${id}`, { method: 'DELETE' });
}

export function getRack(id: string): Promise<Rack> {
  return apiFetch<Rack>(`/api/v1/racks/${encodeURIComponent(id)}`);
}

// ── Rack power ─────────────────────────────────────────────────────────────

/** Power read model returned by the power write endpoints. */
export interface RackPowerResponse { mode: Rack['powerMode']; pdus: RackPdu[]; totals: RackPowerTotals }

/** Sets the rack's power mode and PDU settings. 409 PDU_HAS_CONNECTIONS / PDU_OUTLETS_IN_USE lists the blocking devices. */
export function setRackPower(rackId: string, input: RackPowerInput): Promise<RackPowerResponse> {
  return apiFetch<RackPowerResponse>(`/api/v1/racks/${encodeURIComponent(rackId)}/pdus`, { method: 'PUT', body: JSON.stringify(input) });
}

/** Replaces every plug → PDU/outlet assignment of a device in one go. Plugs left out are "Não ligado". */
/** The rack's power after the change, plus this device's plugs, the plugs left unplugged and any warnings. */
export type DevicePowerResponse = RackPowerResponse & { deviceId: string; rackId: string; device?: unknown; unplugged?: unknown[]; warnings?: string[] };
export function setDevicePower(deviceId: string, input: DevicePowerInput): Promise<DevicePowerResponse> {
  return apiFetch<DevicePowerResponse>(`/api/v1/devices/${encodeURIComponent(deviceId)}/power`, { method: 'PUT', body: JSON.stringify(input) });
}

/** PDU / power defaults, defined once in the API (`power-defaults.ts`). */
export function getPowerDefaults(): Promise<PowerDefaults> {
  return apiFetch<PowerDefaults>('/api/v1/power/defaults');
}

/** Thresholds (percent of budget / outlets) the power summary is computed with; omitted values use the API defaults (80 / 90). */
export interface RackPowerThresholds { warningPercent?: number; criticalPercent?: number }

/** One rack's power summary (`GET /api/v1/racks/:id/power-summary`, #86). Every field is optional-tolerant: new fields are ignored. */
export interface RackPowerSummary {
  rack?: { id: string; name: string; roomId?: string; roomName?: string | null; buildingName?: string | null };
  mode?: Rack['powerMode'];
  thresholds: { warningPercent: number; criticalPercent: number };
  level: ApiLoadLevel;
  capacity?: { watts: number | null; bySource?: Partial<Record<PowerFeedSource, number | null>>; missingBudgetPduIds?: string[] };
  draw?: { estimatedWatts: number; bySource?: Partial<Record<PowerFeedSource, number>>; worstFailoverWatts?: number | null };
  utilisation?: { bySource?: Partial<Record<PowerFeedSource, number | null>>; worstFailoverPercent?: number | null };
  outlets?: { used: number; total: number; free: number; percent: number | null; level?: ApiLoadLevel };
  pdus?: {
    id: string; name?: string | null; source: PowerFeedSource; budgetWatts?: number | null; estimatedWatts?: number; failoverWatts?: number | null;
    wattsPercent?: number | null; failoverPercent?: number | null; outlets?: { used: number; total: number; free: number; percent: number | null };
    levels?: { watts?: ApiLoadLevel; failoverWatts?: ApiLoadLevel; outlets?: ApiLoadLevel }; level: ApiLoadLevel;
  }[];
  nearLimit?: {
    pdus?: { id: string; name?: string | null; source: PowerFeedSource; level: ApiLoadLevel; reasons?: string[] }[];
    devices?: { id: string; name: string; estimatedWatts?: number; pduIds?: string[]; level: ApiLoadLevel }[];
  };
  devices?: { total: number; connected: number; unconnected?: { id: string; name: string }[]; partiallyConnected?: { id: string; name: string; connectedPlugs: number; plugCount: number }[]; nonRedundant?: { id: string; name: string }[] };
}

/** Rack power summary with near-limit PDUs and devices. 400 POWER_THRESHOLD_INVALID when warning >= critical or out of 1–200. */
export function getRackPowerSummary(rackId: string, thresholds: RackPowerThresholds = {}): Promise<RackPowerSummary> {
  const params = new URLSearchParams();
  if (thresholds.warningPercent != null) params.set('warningPercent', String(thresholds.warningPercent));
  if (thresholds.criticalPercent != null) params.set('criticalPercent', String(thresholds.criticalPercent));
  const query = params.toString();
  return apiFetch<RackPowerSummary>(`/api/v1/racks/${encodeURIComponent(rackId)}/power-summary${query ? `?${query}` : ''}`);
}

/** "Desligar": frees every outlet the device uses on this PDU. */
export function disconnectPduDevice(rackId: string, pduId: string, deviceId: string): Promise<RackPowerResponse & { removed: number }> {
  return apiFetch<RackPowerResponse & { removed: number }>(`/api/v1/racks/${encodeURIComponent(rackId)}/pdus/${encodeURIComponent(pduId)}/devices/${encodeURIComponent(deviceId)}`, { method: 'DELETE' });
}

// ── Device models (catalog) ────────────────────────────────────────────────

export function listDeviceModels(): Promise<DeviceModel[]> {
  return apiFetch<DeviceModel[]>('/api/v1/device-models');
}

export function createDeviceModel(body: Record<string, unknown>): Promise<DeviceModel> {
  return apiFetch<DeviceModel>('/api/v1/device-models', { method: 'POST', body: JSON.stringify(body) });
}

export function updateDeviceModel(id: string, body: Record<string, unknown>): Promise<DeviceModel> {
  return apiFetch<DeviceModel>(`/api/v1/device-models/${id}`, { method: 'PATCH', body: JSON.stringify(body) });
}

export interface DeviceModelPortLayoutResponse {
  id: string;
  model?: DeviceModel;
  frontAsset?: AssetFile | null;
  backAsset?: AssetFile | null;
  /** Always v2 from the API; a bare face is read as the requested face. */
  portLayout: PortLayoutV2 | PortLayout | null;
  networkPortCount?: number | null;
  /** Concurrency token: send it back with the atomic faces save. */
  revision?: string;
}

const faceQuery = (face: RackFace) => `?face=${face}`;

export function getDeviceModelPortLayout(id: string, face: RackFace = 'rear'): Promise<DeviceModelPortLayoutResponse> {
  return apiFetch<DeviceModelPortLayoutResponse>(`/api/v1/device-models/${id}/port-layout${faceQuery(face)}`);
}

/** Both faces of a model layout. A v1 answer (API before faces) is the rear face. */
export async function getDeviceModelPortLayoutFaces(id: string): Promise<{ response: DeviceModelPortLayoutResponse; faces: PortLayoutFaces }> {
  const response = await getDeviceModelPortLayout(id, 'rear');
  return { response, faces: normalizePortLayout(response.portLayout) };
}

export function detectDeviceModelPortLayout(id: string, body: { assetId?: string; portCount?: number | null; imageWidth?: number; imageHeight?: number }, face: RackFace = 'rear'): Promise<PortLayout> {
  return apiFetch<PortLayout>(`/api/v1/device-models/${id}/port-layout/detect${faceQuery(face)}`, { method: 'POST', body: JSON.stringify(body) });
}

/**
 * Atomic save of both faces in one transaction. A stale revision is rejected with 409 PORT_LAYOUT_CONFLICT.
 * Each face: an object replaces it (assetId sets its image), null clears its map and keeps the image, absent leaves it.
 */
export function saveDeviceModelPortLayoutFaces(id: string, body: { revision: string; faces: Partial<Record<RackFace, unknown>> }): Promise<DeviceModelPortLayoutResponse & { mapping?: unknown }> {
  return apiFetch<DeviceModelPortLayoutResponse & { mapping?: unknown }>(`/api/v1/device-models/${id}/port-layout/faces`, { method: 'PUT', body: JSON.stringify(body) });
}

/** Replaces one face of the model layout; the other face is left as stored. */
export function saveDeviceModelPortLayout(id: string, body: Record<string, unknown>, face: RackFace = 'rear'): Promise<PortLayoutV2 | PortLayout> {
  return apiFetch<PortLayoutV2 | PortLayout>(`/api/v1/device-models/${id}/port-layout${faceQuery(face)}`, { method: 'PUT', body: JSON.stringify(body) });
}

export function setDeviceModelFrontAsset(id: string, assetId: string): Promise<DeviceModel> {
  return apiFetch<DeviceModel>(`/api/v1/device-models/${id}/assets/front`, { method: 'POST', body: JSON.stringify({ assetId }) });
}

export function setDeviceModelRearAsset(id: string, assetId: string): Promise<DeviceModel> {
  return apiFetch<DeviceModel>(`/api/v1/device-models/${id}/assets/rear`, { method: 'POST', body: JSON.stringify({ assetId }) });
}

/** Links an uploaded image to one face of a model. */
export function setDeviceModelFaceAsset(id: string, face: RackFace, assetId: string): Promise<DeviceModel> {
  return face === 'rear' ? setDeviceModelRearAsset(id, assetId) : setDeviceModelFrontAsset(id, assetId);
}

// ── Assets ─────────────────────────────────────────────────────────────────

export function listAssets(): Promise<AssetFile[]> {
  return apiFetch<AssetFile[]>('/api/v1/assets');
}

export interface AssetUploadInput {
  filename: string;
  mimeType: string;
  kind: string;
  contentBase64: string;
}

export function createAsset(body: AssetUploadInput): Promise<AssetFile> {
  return apiFetch<AssetFile>('/api/v1/assets', { method: 'POST', body: JSON.stringify(body) });
}

/** Detaches the image from every model, rack and device that used it, then deletes it. */
export function deleteAsset(id: string): Promise<SuccessResponse & { detached: boolean }> {
  return apiFetch<SuccessResponse & { detached: boolean }>(`/api/v1/assets/${id}`, { method: 'DELETE' });
}

// ── Devices ────────────────────────────────────────────────────────────────

/** A row of GET /devices/missing-config: one device missing a required config, in any Site the user can manage. */
export interface MissingConfigDevice {
  id: string; name: string; type: string; status: string;
  siteId: string | null; siteName: string | null; rackName: string | null; rackUnitStart: number | null;
  model: { manufacturer?: string; model?: string } | string | null;
  /** Device deep link: its Site plus the editor on the missing tab. */
  href: string;
}
/** GET /devices/missing-config. The API does not send `siteCount` today; the list falls back to counting the sites on the page. */
export type MissingConfigDeviceList = PaginatedResponse<MissingConfigDevice> & { config?: string; tab?: string; siteCount?: number };

/** Cross-site list behind a bell alert (no siteId): `total` is the bell's count. */
export function listMissingConfigDevices(config: string, page = 1, pageSize = 50): Promise<MissingConfigDeviceList> {
  return apiFetch<MissingConfigDeviceList>(`/api/v1/devices/missing-config?config=${encodeURIComponent(config)}&page=${page}&pageSize=${pageSize}`);
}

/** `filters`: the optional drill-through filters (status, critical, lifecycle, lifecycleKind) and
 * `missingConfig` (rearImage | power), which limits the list to devices missing that required config. */
export function listDevices(siteId: string, search: string, page = 1, filters?: Partial<DeviceUrlFilters> & { missingConfig?: string }): Promise<DeviceListResponse> {
  const missingConfig = filters?.missingConfig ?? '';
  return apiFetch<DeviceListResponse>(`/api/v1/devices?siteId=${siteId}&search=${encodeURIComponent(search)}&page=${page}&pageSize=100${deviceFilterQuery(filters)}${missingConfig ? `&missingConfig=${encodeURIComponent(missingConfig)}` : ''}`);
}

/** Number of devices matching the search and filters (a one-row request; used for the filter chip counts). */
export async function countDevices(siteId: string, search: string, filters?: Partial<DeviceUrlFilters> & { missingConfig?: string }): Promise<number> {
  const missingConfig = filters?.missingConfig ?? '';
  const response = await apiFetch<DeviceListResponse>(`/api/v1/devices?siteId=${siteId}&search=${encodeURIComponent(search)}&page=1&pageSize=1${deviceFilterQuery(filters)}${missingConfig ? `&missingConfig=${encodeURIComponent(missingConfig)}` : ''}`);
  return response.total;
}

const ALL_DEVICES_PAGE_BATCH = 5;

export async function listAllDevices(siteId: string, search: string): Promise<DeviceListResponse> {
  const first = await listDevices(siteId, search);
  if (first.totalPages <= 1) return first;
  const items = [...first.items];
  // Remaining pages in parallel batches (not one after another), capped so a large Site cannot burst the API throttle.
  for (let start = 2; start <= first.totalPages; start += ALL_DEVICES_PAGE_BATCH) {
    const pages = Array.from({ length: Math.min(ALL_DEVICES_PAGE_BATCH, first.totalPages - start + 1) }, (_, index) => start + index);
    const batch = await Promise.all(pages.map((page) => listDevices(siteId, search, page)));
    items.push(...batch.flatMap((response) => response.items));
  }
  return { ...first, items, page: 1, pageSize: items.length };
}

export function getDevice(id: string): Promise<Device> {
  return apiFetch<Device>(`/api/v1/devices/${id}`);
}
export type DeviceRetirementReview = { device: { id: string; name: string }; interfaces: Array<{ id: string; name: string }>; ipAddresses: Array<{ id: string; address: string; subnet: { cidr: string }; interface?: { id: string; name: string } | null }>; mapReferences: Array<{ id: string; name: string; type: string }> };
export const getDeviceRetirementReview = (id: string) => apiFetch<DeviceRetirementReview>(`/api/v1/devices/${id}/retirement-review`);
export const retireDevice = (id: string) => apiFetch<SuccessResponse & { device: Device }>(`/api/v1/devices/${id}/retire`, { method: 'POST', body: JSON.stringify({ operatorConfirmed: true }) });

export function createSnmpOnboardedDevice(body: Record<string, unknown>): Promise<Device> {
  return apiFetch<Device>('/api/v1/snmp/onboarding/devices', { method: 'POST', body: JSON.stringify(body) });
}

export function previewDeviceImport(siteId: string, rows: Record<string, unknown>[]) {
  return apiFetch<{ total: number; valid: number; invalid: number; rows: { rowNumber: number; data: Record<string, unknown>; valid: boolean; errors: string[] }[] }>('/api/v1/devices/import/preview', { method: 'POST', body: JSON.stringify({ siteId, rows }) });
}

export function importDevices(siteId: string, rows: Record<string, unknown>[]) {
  return apiFetch<{ imported: number }>('/api/v1/devices/import', { method: 'POST', body: JSON.stringify({ siteId, rows }) });
}

export function bulkUpdateDevices(ids: string[], changes: { status?: string; modelId?: string | null; rackId?: string | null }) {
  return apiFetch<{ updated: number; updatedIds: string[]; failed: { id: string; message: string }[]; auditFailed: { id: string; message: string }[]; batchAuditFailed: boolean }>('/api/v1/devices/bulk-update', { method: 'POST', body: JSON.stringify({ ids, changes }) });
}

export function previewDevicePlacement(deviceId: string, body: { rackId: string; rackUnitStart: number }): Promise<RackPlacementPlan> {
  return apiFetch<RackPlacementPlan>(`/api/v1/devices/${deviceId}/placement/preview`, { method: 'POST', body: JSON.stringify(body) });
}

export function placeDevice(deviceId: string, body: { rackId: string; rackUnitStart: number }): Promise<RackPlacementPlan> {
  return apiFetch<RackPlacementPlan>(`/api/v1/devices/${deviceId}/placement`, { method: 'PATCH', body: JSON.stringify(body) });
}

// ── Interfaces ─────────────────────────────────────────────────────────────

export function listInterfaces(deviceId: string): Promise<DeviceInterface[]> {
  return apiFetch<DeviceInterface[]>(`/api/v1/interfaces?deviceId=${deviceId}`);
}

export function updateInterface(id: string, body: Partial<InterfaceInput>): Promise<DeviceInterface> {
  return apiFetch<DeviceInterface>(`/api/v1/interfaces/${id}`, { method: 'PATCH', body: JSON.stringify(body) });
}

export function createInterface(deviceId: string, body: InterfaceInput): Promise<DeviceInterface> {
  return apiFetch<DeviceInterface>(`/api/v1/devices/${deviceId}/interfaces`, { method: 'POST', body: JSON.stringify(body) });
}

/** Creates the model's missing ports as interfaces; `created` of `total` ports were new. */
export function generateInterfaces(deviceId: string): Promise<{ created: number; total: number }> {
  return apiFetch<{ created: number; total: number }>(`/api/v1/devices/${deviceId}/interfaces/generate`, { method: 'POST' });
}

// ── IPAM reads used by infrastructure views ────────────────────────────────

export function listVlansForSite(siteId: string): Promise<VlanListResponse> {
  return apiFetch<VlanListResponse>(`/api/v1/vlans?siteId=${siteId}&pageSize=500`);
}

export function listDeviceIpAddresses(siteId: string, deviceId: string): Promise<{ items: IpAddress[] }> {
  return apiFetch<{ items: IpAddress[] }>(`/api/v1/ip-addresses?siteId=${siteId}&deviceId=${deviceId}&pageSize=100`);
}

/** Round 2 #18: U-space held in a rack for a planned install; counted as used in the capacity outlook. */
export interface RackUnitReservation {
  id: string;
  rackId: string;
  startUnit: number;
  size: number;
  reason: string;
  expiresAt: string | null;
  createdAt: string;
  createdBy: { id: string; username: string; displayName: string | null } | null;
}

export function listRackUnitReservations(rackId: string): Promise<RackUnitReservation[]> {
  return apiFetch<RackUnitReservation[]>(`/api/v1/racks/${encodeURIComponent(rackId)}/unit-reservations`);
}

export function createRackUnitReservation(rackId: string, body: { startUnit: number; size: number; reason: string; expiresAt?: string }): Promise<RackUnitReservation> {
  return apiFetch<RackUnitReservation>(`/api/v1/racks/${encodeURIComponent(rackId)}/unit-reservations`, { method: 'POST', body: JSON.stringify(body) });
}

export function releaseRackUnitReservation(rackId: string, reservationId: string): Promise<{ id: string; releasedAt: string | null }> {
  return apiFetch<{ id: string; releasedAt: string | null }>(`/api/v1/racks/${encodeURIComponent(rackId)}/unit-reservations/${encodeURIComponent(reservationId)}`, { method: 'DELETE' });
}
