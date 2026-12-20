import type { AirportId } from '@airline-tycoon/shared';
import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { shouldIgnoreShortcutEvent } from '../hooks/useKeyboardShortcuts.js';
import {
  type MapAirportView,
  type MapRouteBaseRelationship,
  type PickedRoutePairCandidate,
} from '../map/index.js';
import { StatusBadge } from './UiPrimitives.js';

export interface NearbyPairChooserProps {
  readonly candidates: readonly PickedRoutePairCandidate[];
  readonly anchorX: number;
  readonly anchorY: number;
  readonly airportById: ReadonlyMap<string, MapAirportView>;
  readonly onHoverPair: (pairKey: string | null) => void;
  readonly onSelectPair: (airportAId: AirportId, airportBId: AirportId) => void;
  readonly onClose: () => void;
}

function getRelationshipBadgeSpec(
  rel: MapRouteBaseRelationship,
): { readonly labelKey: string; readonly tone: 'success' | 'info' | 'warning' | 'neutral' } {
  switch (rel) {
    case 'own_committed':
      return { labelKey: 'map.relOwn', tone: 'success' };
    case 'own_queued':
      return { labelKey: 'map.relQueuedOwn', tone: 'info' };
    case 'own_unassigned':
      return { labelKey: 'map.relUnassignedOwn', tone: 'neutral' };
    case 'own_queued_unassigned':
      return { labelKey: 'map.relQueuedUnassignedOwn', tone: 'neutral' };
    case 'partner':
      return { labelKey: 'map.relPartner', tone: 'info' };
    case 'rival_highlighted':
      return { labelKey: 'map.relHighlightedRival', tone: 'warning' };
    default:
      return { labelKey: 'map.relRival', tone: 'neutral' };
  }
}

/**
 * Compact cursor-adjacent chooser displayed when clicking near `>= 2` intersecting or nearby
 * eligible geographic route pairs (`UI_DESIGN_v0.2.2.md` §4.5).
 * Supports non-mutating hover preview, deterministic ordering, and IME-safe Escape dismissal.
 */
export function NearbyPairChooser({
  candidates,
  anchorX,
  anchorY,
  airportById,
  onHoverPair,
  onSelectPair,
  onClose,
}: NearbyPairChooserProps) {
  const { t } = useTranslation('common');
  const panelRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !shouldIgnoreShortcutEvent(event, { allowInInputs: true })) {
        event.preventDefault();
        event.stopPropagation();
        onHoverPair(null);
        onClose();
      }
    };
    const handleMouseDown = (event: MouseEvent) => {
      if (panelRef.current && !panelRef.current.contains(event.target as Node)) {
        onHoverPair(null);
        onClose();
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    document.addEventListener('mousedown', handleMouseDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      document.removeEventListener('mousedown', handleMouseDown);
      onHoverPair(null);
    };
  }, [onClose, onHoverPair]);

  if (candidates.length < 2) {
    return null;
  }

  // Clamp inside viewport bounds cleanly so cursor near edges never clips the menu.
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
  const vh = typeof window !== 'undefined' ? window.innerHeight : 720;
  const menuWidth = 288;
  const approxHeight = Math.min(280, 52 + candidates.length * 44);
  const clampedLeft = Math.max(12, Math.min(vw - menuWidth - 12, anchorX + 10));
  const clampedTop = Math.max(64, Math.min(vh - approxHeight - 68, anchorY + 10));

  return (
    <div
      ref={panelRef}
      role="menu"
      aria-label={t('map.nearbyChooserTitle')}
      data-testid="nearby-pair-chooser"
      style={{
        left: `${String(clampedLeft)}px`,
        top: `${String(clampedTop)}px`,
        width: `${String(menuWidth)}px`,
      }}
      className="pointer-events-auto fixed z-30 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)]/98 p-2 shadow-2xl"
    >
      <div className="mb-1.5 flex items-center justify-between gap-2 px-1">
        <span className="text-[11px] font-semibold text-[var(--text-primary)]">
          {t('map.nearbyChooserTitle')} ({candidates.length})
        </span>
        <button
          type="button"
          data-testid="nearby-pair-chooser-close"
          onClick={() => {
            onHoverPair(null);
            onClose();
          }}
          className="rounded px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]"
        >
          {t('saves.closeAction')}
        </button>
      </div>

      <ul className="max-h-56 space-y-1 overflow-y-auto">
        {candidates.map((cand) => {
          const apA = airportById.get(cand.airportAId);
          const apB = airportById.get(cand.airportBId);
          const iataA = apA?.iataCode ?? cand.airportAId;
          const iataB = apB?.iataCode ?? cand.airportBId;
          const cityA = apA?.city ?? '';
          const cityB = apB?.city ?? '';
          const badge = getRelationshipBadgeSpec(cand.baseRelationship);
          return (
            <li key={cand.pairKey} role="none">
              <button
                type="button"
                role="menuitem"
                data-testid={`nearby-pair-option-${iataA}-${iataB}`}
                onMouseEnter={() => {
                  onHoverPair(cand.pairKey);
                }}
                onMouseLeave={() => {
                  onHoverPair(null);
                }}
                onFocus={() => {
                  onHoverPair(cand.pairKey);
                }}
                onBlur={() => {
                  onHoverPair(null);
                }}
                onClick={() => {
                  onHoverPair(null);
                  onSelectPair(cand.airportAId, cand.airportBId);
                  onClose();
                }}
                className="flex w-full items-center justify-between gap-2 rounded-[5px] px-2 py-1.5 text-left text-xs transition hover:bg-[var(--bg-surface-hover)] focus:bg-[var(--bg-surface-hover)] focus:outline-none"
              >
                <div className="min-w-0">
                  <div className="font-mono font-semibold text-[var(--text-primary)]">
                    <span className="text-[var(--accent)]">{iataA}</span>
                    <span className="mx-1 text-[var(--text-secondary)]">↔</span>
                    <span>{iataB}</span>
                  </div>
                  {(cityA || cityB) && (
                    <div className="truncate text-[10px] text-[var(--text-secondary)]">
                      {cityA} ↔ {cityB}
                    </div>
                  )}
                </div>
                <span className="shrink-0">
                  <StatusBadge tone={badge.tone} label={t(badge.labelKey)} />
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
