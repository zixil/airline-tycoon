// @vitest-environment jsdom
import { asAirportId } from '@airline-tycoon/shared';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GameDialog } from '../components/GameDialog.js';
import {
  applyAirportPickToSession,
  buildMapPickPreviewLegPairs,
  removeAirportPickAtIndex,
  reorderAirportPickItem,
  undoAirportPickInSession,
  type MapPickSession,
} from './mapPickController.js';
import { useAppStore } from './useAppStore.js';

afterEach(() => {
  cleanup();
  useAppStore.getState().cancelMapPick();
});

const WST = asAirportId('APT_WST');
const PAC = asAirportId('APT_PAC');
const TXH = asAirportId('APT_TXH');
const NYC = asAirportId('APT_NYC');
const ZER = asAirportId('APT_ZER');

function makeSession(overrides: Partial<MapPickSession> = {}): MapPickSession {
  return {
    id: 'test-session',
    mode: 'stop_chain',
    title: 'Pick stops',
    instruction: 'Click stops',
    selectedIds: [WST],
    focusedAirportId: WST,
    minCount: 2,
    maxCount: 5,
    lockFirstStop: true,
    loopPattern: 'out_and_back',
    onConfirm: vi.fn(),
    ...overrides,
  };
}

describe('mapPickController & store state transitions', () => {
  it('handles stop_chain add, duplicate rejection, ineligible focus-only, reorder, undo, remove, and loop preview', () => {
    let session = makeSession({
      eligibleAirportIds: new Set([WST, PAC, TXH, NYC]),
      defaultIneligibleReason: 'Zero slots',
    });

    // Rejects ineligible airport without modifying selectedIds, while focusing it for inspection
    const inelig = applyAirportPickToSession(session, ZER);
    expect(inelig.accepted).toBe(false);
    expect(inelig.feedbackCode).toBe('ineligible');
    expect(inelig.feedbackReason).toBe('Zero slots');
    expect(inelig.session.selectedIds).toEqual([WST]);
    expect(inelig.session.focusedAirportId).toBe(ZER);

    // Add PAC and TXH
    const r1 = applyAirportPickToSession(session, PAC);
    expect(r1.accepted).toBe(true);
    session = r1.session;

    // Adjacent duplicate rejected
    const dup = applyAirportPickToSession(session, PAC);
    expect(dup.accepted).toBe(false);
    expect(dup.feedbackCode).toBe('duplicate_adjacent');

    const r2 = applyAirportPickToSession(session, TXH);
    expect(r2.accepted).toBe(true);
    session = r2.session;
    expect(session.selectedIds).toEqual([WST, PAC, TXH]);

    // Out-and-back preview closes reverse along chain
    expect(buildMapPickPreviewLegPairs(session)).toEqual([
      [WST, PAC],
      [PAC, TXH],
      [TXH, PAC],
      [PAC, WST],
    ]);

    // Symmetric out-and-back preview always closes reverse along chain (circular banned in P1-1.6)
    expect(buildMapPickPreviewLegPairs({ ...session, loopPattern: 'out_and_back' })).toEqual([
      [WST, PAC],
      [PAC, TXH],
      [TXH, PAC],
      [PAC, WST],
    ]);

    // Reorder respects lockFirstStop (index 0 cannot move; index 2 can swap with index 1)
    expect(reorderAirportPickItem(session, 0, 1).selectedIds).toEqual([WST, PAC, TXH]);
    session = reorderAirportPickItem(session, 2, -1);
    expect(session.selectedIds).toEqual([WST, TXH, PAC]);

    // Remove respects lockFirstStop
    expect(removeAirportPickAtIndex(session, 0).selectedIds).toEqual([WST, TXH, PAC]);
    session = removeAirportPickAtIndex(session, 1);
    expect(session.selectedIds).toEqual([WST, PAC]);

    // Undo pops down to locked base and stops
    session = undoAirportPickInSession(session);
    expect(session.selectedIds).toEqual([WST]);
    session = undoAirportPickInSession(session);
    expect(session.selectedIds).toEqual([WST]);
  });

  it('handles origin_destination 2-airport sector pick and single-airport confirm vs cancel without mutating caller draft', () => {
    const onConfirm = vi.fn();
    useAppStore.getState().startMapPick({
      mode: 'origin_destination',
      title: 'Pick sector',
      instruction: 'Pick O and D',
      onConfirm,
    });

    expect(useAppStore.getState().suspendedForMapPick).toBe(true);
    expect(useAppStore.getState().pickAirportInMapSession(WST)).toBe(true);
    expect(useAppStore.getState().pickAirportInMapSession(PAC)).toBe(true);
    const activeSession = useAppStore.getState().mapPickSession;
    expect(activeSession).not.toBeNull();
    if (activeSession) {
      expect(buildMapPickPreviewLegPairs(activeSession)).toEqual([[WST, PAC]]);
    }

    // Cancel must NOT invoke onConfirm
    useAppStore.getState().cancelMapPick();
    expect(onConfirm).not.toHaveBeenCalled();
    expect(useAppStore.getState().suspendedForMapPick).toBe(false);
    expect(useAppStore.getState().mapPickSession).toBeNull();

    // Start single-airport pick and confirm -> invokes onConfirm & records recent airport
    const onSingleConfirm = vi.fn();
    useAppStore.getState().startMapPick({
      mode: 'single',
      title: 'Pick base',
      instruction: 'Click base',
      onConfirm: onSingleConfirm,
    });
    useAppStore.getState().pickAirportInMapSession(TXH);
    useAppStore.getState().confirmMapPick();

    expect(onSingleConfirm).toHaveBeenCalledWith([TXH]);
    expect(useAppStore.getState().suspendedForMapPick).toBe(false);
    expect(useAppStore.getState().recentAirportIds[0]).toBe(TXH);
  });

  it('keeps GameDialog children mounted with intact local draft state while suspendedForMapPick is true', () => {
    function DraftDialogHarness() {
      const [suspended, setSuspended] = useState(false);
      const [draftText, setDraftText] = useState('initial-draft');

      return (
        <div>
          <button
            type="button"
            data-testid="toggle-suspend"
            onClick={() => {
              setSuspended((s) => !s);
            }}
          >
            Toggle
          </button>
          <GameDialog
            open
            suspendedForMapPick={suspended}
            testId="draft-dialog"
            ariaLabel="Draft Dialog"
          >
            <input
              data-testid="dialog-draft-input"
              value={draftText}
              onChange={(e) => {
                setDraftText(e.target.value);
              }}
            />
          </GameDialog>
        </div>
      );
    }

    render(<DraftDialogHarness />);
    const input = screen.getByTestId<HTMLInputElement>('dialog-draft-input');
    fireEvent.change(input, { target: { value: 'unsaved-user-edit' } });
    expect(input.value).toBe('unsaved-user-edit');

    // Suspend for map-pick: dialog hides without unmounting child state
    fireEvent.click(screen.getByTestId('toggle-suspend'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByTestId('draft-dialog-suspended')).toBeTruthy();

    // Restore from map-pick: child state survives 100% unchanged
    fireEvent.click(screen.getByTestId('toggle-suspend'));
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.getByTestId<HTMLInputElement>('dialog-draft-input').value).toBe(
      'unsaved-user-edit',
    );
  });
});
