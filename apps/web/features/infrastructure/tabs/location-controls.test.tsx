import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BuildingWithRooms, RoomWithBuilding } from '../types';
import { LocationControls } from './location-controls';

const buildings = [{ id: 'b1', name: '5Piso' }] as unknown as BuildingWithRooms[];
const rooms = [{ id: 'r1', name: 'Shelter A', buildingId: 'b1' }] as unknown as RoomWithBuilding[];

function renderControls(overrides: Partial<Parameters<typeof LocationControls>[0]> = {}) {
  const props = { buildings, rooms, buildingId: 'b1', roomId: 'r1', chooseBuilding: vi.fn(), chooseRoom: vi.fn(), canCreateBuilding: false, canCreateRoom: false, canUpdateBuilding: true, canUpdateRoom: true, canUpdateSomeBuilding: true, canUpdateSomeRoom: true, onEditBuilding: vi.fn(), onEditRoom: vi.fn(), busy: false, ...overrides };
  render(<LocationControls {...props} />);
  return props;
}

afterEach(cleanup);

describe('LocationControls', () => {
  it('joins each edit button to its select and names the item it edits', () => {
    const props = renderControls();
    const groups = document.querySelectorAll('.location-control-group.has-edit');
    expect(groups).toHaveLength(2);
    const editBuilding = screen.getByRole('button', { name: 'Editar edifício: 5Piso' });
    const editRoom = screen.getByRole('button', { name: 'Editar sala: Shelter A' });
    expect(groups[0].contains(editBuilding)).toBe(true);
    expect(groups[1].contains(editRoom)).toBe(true);
    fireEvent.click(editBuilding);
    fireEvent.click(editRoom);
    expect(props.onEditBuilding).toHaveBeenCalledWith(buildings[0]);
    expect(props.onEditRoom).toHaveBeenCalledWith(rooms[0]);
  });

  it('keeps left-to-right order: building select, its edit, room select, its edit', () => {
    renderControls();
    const order = [...document.querySelectorAll('.infra-context-bar select, .infra-context-bar button')].map((element) => element.getAttribute('aria-label'));
    expect(order).toEqual(['Edifício', 'Editar edifício: 5Piso', 'Sala', 'Editar sala: Shelter A']);
  });

  it('shows the edit buttons disabled when nothing is selected: the action stays the name, the reason is the description', () => {
    const props = renderControls({ buildingId: '', roomId: '', canUpdateBuilding: false, canUpdateRoom: false });
    const editBuilding = screen.getByRole('button', { name: 'Editar edifício' });
    const editRoom = screen.getByRole('button', { name: 'Editar sala' });
    expect(editBuilding).toHaveAttribute('aria-disabled', 'true');
    expect(editBuilding).toHaveAccessibleDescription('Seleciona um edifício para o editar');
    expect(editBuilding).toHaveAttribute('title', 'Seleciona um edifício para o editar');
    expect(editRoom).toHaveAttribute('aria-disabled', 'true');
    expect(editRoom).toHaveAccessibleDescription('Seleciona uma sala para a editar');
    fireEvent.click(editBuilding);
    fireEvent.click(editRoom);
    expect(props.onEditBuilding).not.toHaveBeenCalled();
    expect(props.onEditRoom).not.toHaveBeenCalled();
  });

  it('hides the edit buttons from users who cannot update any building or room', () => {
    renderControls({ buildingId: '', roomId: '', canUpdateBuilding: false, canUpdateRoom: false, canUpdateSomeBuilding: false, canUpdateSomeRoom: false });
    expect(screen.queryAllByRole('button')).toHaveLength(0);
    expect(document.querySelector('.has-edit')).toBeNull();
  });

  it('hides the edit button for a selected building or room the user cannot update, even if they can update others', () => {
    renderControls({ canUpdateBuilding: false, canUpdateRoom: false, canUpdateSomeBuilding: true, canUpdateSomeRoom: true });
    expect(screen.queryAllByRole('button')).toHaveLength(0);
    expect(document.querySelector('.has-edit')).toBeNull();
  });

  it('keeps the select tooltip as its label, not the selected name', () => {
    renderControls();
    expect(screen.getByRole('combobox', { name: 'Edifício' })).toHaveAttribute('title', 'Edifício');
    expect(screen.getByRole('combobox', { name: 'Sala' })).toHaveAttribute('title', 'Sala');
  });
});
