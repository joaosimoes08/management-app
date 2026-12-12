'use client';

import { Edit3, MapPinned } from 'lucide-react';
import type { BuildingWithRooms, RoomWithBuilding } from '../types';
import { useUiText } from '@/components/ui/use-ui-text';

type LocationControlsProps = {
  buildings: BuildingWithRooms[];
  rooms: RoomWithBuilding[];
  buildingId: string;
  roomId: string;
  /** `'__new__'` asks for the create form. */
  chooseBuilding: (id: string) => void;
  chooseRoom: (id: string) => void;
  canCreateBuilding: boolean;
  canCreateRoom: boolean;
  canUpdateBuilding: boolean;
  canUpdateRoom: boolean;
  /** The role may edit buildings and rooms; with nothing selected the edit buttons show disabled, with the reason. */
  canEditLocations?: boolean;
  onEditBuilding: (building: BuildingWithRooms) => void;
  onEditRoom: (room: RoomWithBuilding) => void;
  busy: boolean;
};

type LocationEditButtonProps = { label: string; itemName?: string; emptyReason: string; onEdit: () => void };

/**
 * Edit button joined to the select it edits (one bordered control), so it reads as "edit this building / room".
 * With nothing selected it stays focusable but aria-disabled, and its tooltip and name give the reason.
 */
function LocationEditButton({ label, itemName, emptyReason, onEdit }: LocationEditButtonProps) {
  const name = itemName ? `${label}: ${itemName}` : emptyReason;
  return <button type="button" className="secondary-button compact-button location-edit-button" aria-label={name} title={name} aria-disabled={itemName ? undefined : true} onClick={() => { if (itemName) onEdit(); }}><Edit3 size={14} aria-hidden="true" /></button>;
}

/** Edifício / Sala pickers in the shell toolbar (every tab except Sites). */
export function LocationControls({ buildings, rooms, buildingId, roomId, chooseBuilding, chooseRoom, canCreateBuilding, canCreateRoom, canUpdateBuilding, canUpdateRoom, canEditLocations = false, onEditBuilding, onEditRoom, busy }: LocationControlsProps) {
  const ui = useUiText();
  const building = buildings.find((item) => item.id === buildingId);
  const room = rooms.find((item) => item.id === roomId);
  const showBuildingEdit = canUpdateBuilding || (canEditLocations && !building);
  const showRoomEdit = canUpdateRoom || (canEditLocations && !room);
  return <section className="infra-context-bar" aria-label={ui('infrastructure.locationControls.location')}>
    <div className={`location-control-group${showBuildingEdit ? ' has-edit' : ''}`}>
      <label><MapPinned size={15} /><span className="toolbar-filter-label">{ui('infrastructure.locationControls.building')}</span><select aria-label={ui('infrastructure.locationControls.building')} title={building?.name ?? ui('infrastructure.locationControls.building')} value={buildingId} onChange={(event) => chooseBuilding(event.target.value)}><option value="">{ui('infrastructure.locationControls.selectABuilding')}</option>{buildings.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}{canCreateBuilding && <option value="__new__">{ui('infrastructure.locationControls.createNewBuilding')}</option>}</select></label>
      {showBuildingEdit && <LocationEditButton label={ui('infrastructure.locationControls.editBuilding')} itemName={canUpdateBuilding ? building?.name : undefined} emptyReason={ui('infrastructure.locationControls.selectABuildingToEdit')} onEdit={() => { if (building) onEditBuilding(building); }} />}
    </div>
    <div className={`location-control-group${showRoomEdit ? ' has-edit' : ''}`}>
      <label><MapPinned size={15} /><span className="toolbar-filter-label">{ui('infrastructure.locationControls.room')}</span><select aria-label={ui('infrastructure.locationControls.room')} title={room?.name ?? ui('infrastructure.locationControls.room')} value={roomId} onChange={(event) => chooseRoom(event.target.value)}><option value="">{ui('infrastructure.locationControls.selectARoom')}</option>{rooms.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}{canCreateRoom && <option value="__new__">{ui('infrastructure.locationControls.createNewRoom')}</option>}</select></label>
      {showRoomEdit && <LocationEditButton label={ui('infrastructure.locationControls.editRoom')} itemName={canUpdateRoom ? room?.name : undefined} emptyReason={ui('infrastructure.locationControls.selectARoomToEdit')} onEdit={() => { if (room) onEditRoom(room); }} />}
    </div>
    {busy && <span className="infra-loading-status" role="status">{ui('infrastructure.locationControls.loading')}</span>}
  </section>;
}
