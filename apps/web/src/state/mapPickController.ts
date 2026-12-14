import type { AirportId } from '@airline-tycoon/shared';
import type { RouteLoopPattern } from './useAppStore.js';

export type MapPickMode = 'single' | 'origin_destination' | 'stop_chain';

export interface MapPickSession {
  readonly id: string;
  readonly mode: MapPickMode;
  readonly title: string;
  readonly instruction: string;
  readonly selectedIds: readonly AirportId[];
  readonly focusedAirportId: AirportId | null;
  readonly minCount: number;
  readonly maxCount: number;
  readonly lockFirstStop: boolean;
  readonly loopPattern?: RouteLoopPattern;
  readonly eligibleAirportIds?: ReadonlySet<string>;
  readonly ineligibleReasonByAirportId?: ReadonlyMap<string, string>;
  readonly defaultIneligibleReason?: string;
  readonly onConfirm: (airportIds: readonly AirportId[]) => void;
  readonly returnFocusElement?: HTMLElement | null;
}

export interface MapPickSelectionOutcome {
  readonly session: MapPickSession;
  readonly accepted: boolean;
  readonly feedbackCode?: 'ineligible' | 'duplicate_adjacent' | 'max_stops';
  readonly feedbackReason?: string;
}

export function applyAirportPickToSession(
  session: MapPickSession,
  airportId: AirportId,
): MapPickSelectionOutcome {
  if (session.eligibleAirportIds && !session.eligibleAirportIds.has(airportId)) {
    const reason =
      session.ineligibleReasonByAirportId?.get(airportId) ?? session.defaultIneligibleReason;
    return {
      session: {
        ...session,
        focusedAirportId: airportId,
      },
      accepted: false,
      feedbackCode: 'ineligible',
      ...(reason !== undefined ? { feedbackReason: reason } : {}),
    };
  }

  if (session.mode === 'single') {
    return {
      session: {
        ...session,
        selectedIds: [airportId],
        focusedAirportId: airportId,
      },
      accepted: true,
    };
  }

  if (session.mode === 'origin_destination') {
    const current = session.selectedIds;
    if (current.length === 0) {
      return {
        session: {
          ...session,
          selectedIds: [airportId],
          focusedAirportId: airportId,
        },
        accepted: true,
      };
    }
    if (current.length === 1) {
      if (current[0] === airportId) {
        return {
          session: { ...session, focusedAirportId: airportId },
          accepted: false,
          feedbackCode: 'duplicate_adjacent',
        };
      }
      return {
        session: {
          ...session,
          selectedIds: [current[0] as AirportId, airportId],
          focusedAirportId: airportId,
        },
        accepted: true,
      };
    }
    // Already 2 airports picked: if first stop is locked, replace destination; else start a new origin
    if (session.lockFirstStop) {
      const origin = current[0] as AirportId;
      if (origin === airportId) {
        return {
          session: { ...session, focusedAirportId: airportId },
          accepted: false,
          feedbackCode: 'duplicate_adjacent',
        };
      }
      return {
        session: {
          ...session,
          selectedIds: [origin, airportId],
          focusedAirportId: airportId,
        },
        accepted: true,
      };
    }
    return {
      session: {
        ...session,
        selectedIds: [airportId],
        focusedAirportId: airportId,
      },
      accepted: true,
    };
  }

  // `stop_chain` mode (ordered 2..5 stops)
  const current = session.selectedIds;
  if (current.length >= session.maxCount) {
    return {
      session: { ...session, focusedAirportId: airportId },
      accepted: false,
      feedbackCode: 'max_stops',
    };
  }
  const last = current[current.length - 1];
  if (last === airportId) {
    return {
      session: { ...session, focusedAirportId: airportId },
      accepted: false,
      feedbackCode: 'duplicate_adjacent',
    };
  }
  return {
    session: {
      ...session,
      selectedIds: [...current, airportId],
      focusedAirportId: airportId,
    },
    accepted: true,
  };
}

export function undoAirportPickInSession(session: MapPickSession): MapPickSession {
  const minKeep = session.lockFirstStop ? 1 : 0;
  if (session.selectedIds.length <= minKeep) {
    return session;
  }
  const next = session.selectedIds.slice(0, -1);
  return {
    ...session,
    selectedIds: next,
    focusedAirportId: next[next.length - 1] ?? null,
  };
}

export function removeAirportPickAtIndex(
  session: MapPickSession,
  index: number,
): MapPickSession {
  if (index < 0 || index >= session.selectedIds.length) {
    return session;
  }
  if (index === 0 && session.lockFirstStop) {
    return session;
  }
  const next = session.selectedIds.filter((_, idx) => idx !== index);
  return {
    ...session,
    selectedIds: next,
    focusedAirportId: next[next.length - 1] ?? null,
  };
}

export function reorderAirportPickItem(
  session: MapPickSession,
  index: number,
  direction: -1 | 1,
): MapPickSession {
  const minIdx = session.lockFirstStop ? 1 : 0;
  const targetIndex = index + direction;
  if (
    index < minIdx ||
    targetIndex < minIdx ||
    index >= session.selectedIds.length ||
    targetIndex >= session.selectedIds.length
  ) {
    return session;
  }
  const next = [...session.selectedIds];
  const currentVal = next[index];
  const swapVal = next[targetIndex];
  if (currentVal === undefined || swapVal === undefined) {
    return session;
  }
  next[index] = swapVal;
  next[targetIndex] = currentVal;
  return {
    ...session,
    selectedIds: next,
    focusedAirportId: currentVal,
  };
}

/**
 * Builds ordered preview legs for `origin_destination` and `stop_chain` map-pick overlays.
 */
export function buildMapPickPreviewLegPairs(
  session: MapPickSession,
): readonly (readonly [AirportId, AirportId])[] {
  const stops = session.selectedIds;
  if (stops.length < 2) {
    return [];
  }
  if (session.mode === 'origin_destination') {
    const a = stops[0];
    const b = stops[1];
    return a && b && a !== b ? [[a, b]] : [];
  }
  if (session.mode === 'stop_chain') {
    const pairs: (readonly [AirportId, AirportId])[] = [];
    for (let i = 0; i + 1 < stops.length; i += 1) {
      const a = stops[i];
      const b = stops[i + 1];
      if (a && b && a !== b) {
        pairs.push([a, b]);
      }
    }
    const first = stops[0];
    const last = stops[stops.length - 1];
    if (first && last && first !== last) {
      if (session.loopPattern === 'circular') {
        pairs.push([last, first]);
      } else {
        // out_and_back preview closes along the reverse chain
        for (let i = stops.length - 1; i >= 1; i -= 1) {
          const a = stops[i];
          const b = stops[i - 1];
          if (a && b && a !== b) {
            pairs.push([a, b]);
          }
        }
      }
    }
    return pairs;
  }
  return [];
}
