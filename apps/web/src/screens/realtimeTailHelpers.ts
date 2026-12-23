import {
  asBatchId,
  asCommandId,
  asSimMinute,
  asUtcOffsetMinutes,
  simMinuteToLocalParts,
  type AircraftId,
  type AirlineId,
  type AirportId,
  type CommandBatch,
  type PendingTailTransition,
  type PendingTailTransitionFollowup,
  type RealtimeFlightOccurrenceView,
  type TailOperationalState,
  type WorldId,
} from '@airline-tycoon/shared';
import type { TFunction } from 'i18next';
import {
  formatClockTimeOfDay,
  formatWeekNumber,
  type TimeDisplayFormat,
} from '../i18n/format.js';
import { useRealtimeStore } from '../state/useRealtimeStore.js';

export const REALTIME_DAY_KEYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;

export interface TailInFlightLegLike {
  readonly originId: AirportId;
  readonly destinationId: AirportId;
  readonly departureMinute: number;
  readonly arrivalMinute: number;
  readonly isFerry?: boolean | undefined;
}

export interface TailLiveStateLike {
  readonly aircraftId: AircraftId;
  readonly maintenanceBaseId: AirportId;
  readonly currentAirportId: AirportId;
  readonly groundOccupancyUntilMinute: number;
  readonly operationalState?: TailOperationalState | undefined;
  readonly pendingTransition?: PendingTailTransition | null | undefined;
  readonly inFlightOccurrence?: TailInFlightLegLike | null | undefined;
}

export function realtimeFlightToInFlightLeg(
  flight: RealtimeFlightOccurrenceView | undefined,
): TailInFlightLegLike | null {
  if (!flight) return null;
  return {
    originId: flight.originId,
    destinationId: flight.destinationId,
    departureMinute: flight.departureMinute,
    arrivalMinute: flight.arrivalMinute,
    isFerry: flight.isFerry,
  };
}

export interface FormattedRealtimeClock {
  readonly weekNumber: number;
  readonly dayKey: (typeof REALTIME_DAY_KEYS)[number];
  readonly timeText: string;
}

export function formatRealtimeClockParts(
  simMinute: number,
  utcOffsetMinutes: number,
  timeFormat: TimeDisplayFormat = '24h',
): FormattedRealtimeClock {
  const clamped = Math.max(0, Math.floor(simMinute));
  const parts = simMinuteToLocalParts(asSimMinute(clamped), asUtcOffsetMinutes(utcOffsetMinutes));
  const dayKey = REALTIME_DAY_KEYS[parts.localDayOfWeek] ?? 'mon';
  const minuteOfDay = parts.localHour * 60 + parts.localMinuteOfHour;
  return {
    weekNumber: formatWeekNumber(clamped),
    dayKey,
    timeText: formatClockTimeOfDay(minuteOfDay, timeFormat),
  };
}

export function formatSimMinuteWeekdayTime(
  t: TFunction<'common'>,
  simMinute: number,
  utcOffsetMinutes: number,
  timeFormat: TimeDisplayFormat = '24h',
  tzLabel = 'UTC',
): string {
  const parts = formatRealtimeClockParts(simMinute, utcOffsetMinutes, timeFormat);
  const weekday = t(`time.daysShort.${parts.dayKey}`);
  return `${t('header.weekBadge', { week: parts.weekNumber })} · ${weekday} ${parts.timeText} ${tzLabel}`;
}

export function resolveEffectiveTailOperationalState(
  tail: TailLiveStateLike,
  simMinute: number,
): TailOperationalState {
  if (tail.operationalState) {
    return tail.operationalState;
  }
  if (tail.inFlightOccurrence) {
    return 'in_flight';
  }
  if (tail.currentAirportId !== tail.maintenanceBaseId) {
    return 'turnaround_outstation';
  }
  if (tail.groundOccupancyUntilMinute > simMinute) {
    return 'turnaround_at_base';
  }
  return 'idle_at_base';
}

export function describeTailOperationalState(
  t: TFunction<'common'>,
  tail: TailLiveStateLike,
  iataByAirportId: ReadonlyMap<string, string>,
  simMinute = 0,
): {
  readonly opState: TailOperationalState;
  readonly tone: 'success' | 'info' | 'warning' | 'neutral';
  readonly label: string;
} {
  const opState = resolveEffectiveTailOperationalState(tail, simMinute);
  const baseCode = iataByAirportId.get(tail.maintenanceBaseId) ?? tail.maintenanceBaseId;
  const curCode = iataByAirportId.get(tail.currentAirportId) ?? tail.currentAirportId;

  if (opState === 'in_flight') {
    const occ = tail.inFlightOccurrence;
    const orig = occ
      ? (iataByAirportId.get(occ.originId) ?? occ.originId)
      : curCode;
    const dest = occ
      ? (iataByAirportId.get(occ.destinationId) ?? occ.destinationId)
      : baseCode;
    const label = occ?.isFerry
      ? t('realtime.opState.inFlightFerry', { origin: orig, dest })
      : t('realtime.opState.inFlight', { origin: orig, dest });
    return { opState, tone: 'info', label };
  }

  if (opState === 'turnaround_outstation') {
    return {
      opState,
      tone: 'warning',
      label: t('realtime.opState.atOutstation', { airport: curCode }),
    };
  }

  if (opState === 'turnaround_at_base') {
    return {
      opState,
      tone: 'info',
      label: t('realtime.opState.turnaroundAtBase', { base: baseCode }),
    };
  }

  return {
    opState,
    tone: 'success',
    label: t('realtime.opState.idleAtBase', { base: baseCode }),
  };
}

function summarizeFollowup(
  t: TFunction<'common'>,
  followup: PendingTailTransitionFollowup | undefined,
  iataByAirportId: ReadonlyMap<string, string>,
): string | null {
  if (!followup) return null;
  const parts: string[] = [];
  if (followup.cabinConfig) {
    parts.push(t('realtime.transitions.followupCabinRefit'));
  }
  if (followup.rebaseToAirportId) {
    const newBase =
      iataByAirportId.get(followup.rebaseToAirportId) ?? followup.rebaseToAirportId;
    parts.push(t('realtime.transitions.followupRebase', { base: newBase }));
  }
  if (followup.sellAircraft) {
    parts.push(t('realtime.transitions.followupSell'));
  }
  return parts.length > 0 ? parts.join(' + ') : null;
}

export function describePendingTailTransition(
  t: TFunction<'common'>,
  pt: PendingTailTransition,
  tail: TailLiveStateLike,
  iataByAirportId: ReadonlyMap<string, string>,
): {
  readonly triggerLabel: string;
  readonly actionSummary: string;
  readonly badgeLabel: string;
} {
  const baseCode = iataByAirportId.get(tail.maintenanceBaseId) ?? tail.maintenanceBaseId;
  const landingCode = tail.inFlightOccurrence
    ? (iataByAirportId.get(tail.inFlightOccurrence.destinationId) ??
      tail.inFlightOccurrence.destinationId)
    : (iataByAirportId.get(tail.currentAirportId) ?? tail.currentAirportId);

  const triggerLabel =
    pt.trigger === 'next_touchdown'
      ? t('realtime.transitions.triggerNextTouchdown', { airport: landingCode })
      : pt.trigger === 'ferry_after_touchdown'
        ? t('realtime.transitions.triggerFerryAfterTouchdown', {
            airport: landingCode,
            base: baseCode,
          })
        : t('realtime.transitions.triggerBaseTouchdown', { base: baseCode });

  let actionSummary: string;
  if (pt.action.kind === 'set_schedule') {
    const count = pt.action.rotations.length;
    actionSummary =
      count > 0
        ? t('realtime.transitions.actionSetSchedule', { count })
        : t('realtime.transitions.actionUnassign');
  } else if (pt.action.kind === 'reconfigure_cabin') {
    actionSummary = t('realtime.transitions.actionReconfigureCabin');
  } else if (pt.action.kind === 'ferry_recall_to_base') {
    const followupText = summarizeFollowup(t, pt.action.followup, iataByAirportId);
    actionSummary = followupText
      ? `${t('realtime.transitions.actionFerryRecall', { base: baseCode })} · ${followupText}`
      : t('realtime.transitions.actionFerryRecall', { base: baseCode });
  } else {
    const followupText = summarizeFollowup(
      t,
      {
        ...(pt.action.cabinConfig ? { cabinConfig: pt.action.cabinConfig } : {}),
        ...(pt.action.rebaseToAirportId ? { rebaseToAirportId: pt.action.rebaseToAirportId } : {}),
        ...(pt.action.sellAircraft ? { sellAircraft: true } : {}),
      },
      iataByAirportId,
    );
    actionSummary = followupText ?? t('realtime.transitions.actionUnassign');
  }

  return {
    triggerLabel,
    actionSummary,
    badgeLabel: `${actionSummary} (${triggerLabel})`,
  };
}

/**
 * Estimates the simulation minute when a staged `PendingTailTransition` will activate
 * (`arrivalMinute + turnaroundMinutes` for airborne `next_touchdown` / ferry dispatch,
 * or `groundOccupancyUntilMinute` when already on the ground in turnaround).
 */
export function estimatePendingTransitionActivationMinute(
  tail: TailLiveStateLike,
  turnaroundMinutes = 45,
): { readonly minute: number; readonly exact: boolean } | null {
  const pt = tail.pendingTransition;
  if (!pt) return null;

  if (tail.inFlightOccurrence) {
    const readyAtTouchdown = tail.inFlightOccurrence.arrivalMinute + turnaroundMinutes;
    const landsAtBase = tail.inFlightOccurrence.destinationId === tail.maintenanceBaseId;
    if (pt.trigger === 'next_touchdown' || landsAtBase) {
      return { minute: readyAtTouchdown, exact: true };
    }
    return { minute: readyAtTouchdown, exact: false };
  }

  if (tail.groundOccupancyUntilMinute > 0) {
    const atBase = tail.currentAirportId === tail.maintenanceBaseId;
    return {
      minute: tail.groundOccupancyUntilMinute,
      exact: pt.trigger === 'next_touchdown' || atBase,
    };
  }

  return null;
}

/**
 * Produces clear amber post-landing staging copy when the player modifies an aircraft that is
 * currently `in_flight`, `turnaround_outstation`, or `turnaround_at_base`.
 */
export function describePostLandingStagingNotice(
  t: TFunction<'common'>,
  tail: TailLiveStateLike,
  iataByAirportId: ReadonlyMap<string, string>,
  mode: 'schedule' | 'base_return' | 'cabin_refit',
): string {
  const baseCode = iataByAirportId.get(tail.maintenanceBaseId) ?? tail.maintenanceBaseId;
  const landingCode = tail.inFlightOccurrence
    ? (iataByAirportId.get(tail.inFlightOccurrence.destinationId) ??
      tail.inFlightOccurrence.destinationId)
    : (iataByAirportId.get(tail.currentAirportId) ?? tail.currentAirportId);

  if (mode === 'schedule') {
    if (landingCode === baseCode) {
      return t('realtime.staging.appliesUponLandingAtAirport', { airport: baseCode });
    }
    return t('realtime.staging.appliesUponNextOrBaseLanding', {
      airport: landingCode,
      base: baseCode,
    });
  }

  if (mode === 'cabin_refit') {
    return t('realtime.staging.cabinRefitUponReturnToBase', { base: baseCode });
  }

  return t('realtime.staging.appliesUponReturnToBase', { base: baseCode });
}

export function isMandatoryOutstationFerryTransition(
  tail: TailLiveStateLike,
  hasActiveCommercialRotations: boolean,
): boolean {
  const pt = tail.pendingTransition;
  if (!pt || pt.trigger !== 'ferry_after_touchdown') {
    return false;
  }
  const willBeAtOutstation = tail.inFlightOccurrence
    ? tail.inFlightOccurrence.destinationId !== tail.maintenanceBaseId
    : tail.currentAirportId !== tail.maintenanceBaseId;
  return !hasActiveCommercialRotations && willBeAtOutstation;
}

export function resolveLiveExpectedVersion(
  worldId: WorldId,
  fallbackWorldVersion: number,
): number {
  const rt = useRealtimeStore.getState();
  if (rt.worldId === worldId && rt.stateVersion > 0) {
    return Math.min(rt.stateVersion, Math.max(fallbackWorldVersion, rt.stateVersion));
  }
  return fallbackWorldVersion;
}

let realtimeTailCmdSeq = 1;
function nextTailCmdSuffix(expectedVersion: number): string {
  const n = realtimeTailCmdSeq;
  realtimeTailCmdSeq += 1;
  return `${String(expectedVersion)}-${String(n)}-${String(Date.now() % 100_000)}`;
}

export function buildCancelPendingTransitionBatch(params: {
  readonly worldId: WorldId;
  readonly airlineId: AirlineId;
  readonly expectedVersion: number;
  readonly aircraftId: AircraftId;
}): CommandBatch {
  const suffix = nextTailCmdSuffix(params.expectedVersion);
  return {
    id: asBatchId(`batch-cancel-transition-${params.aircraftId}-${suffix}`),
    commands: [
      {
        id: asCommandId(`cmd-cancel-transition-${params.aircraftId}-${suffix}`),
        worldId: params.worldId,
        airlineId: params.airlineId,
        expectedVersion: params.expectedVersion,
        command: {
          kind: 'CancelPendingTailTransition',
          aircraftId: params.aircraftId,
        },
      },
    ],
  };
}

export function buildRecallAircraftToBaseBatch(params: {
  readonly worldId: WorldId;
  readonly airlineId: AirlineId;
  readonly expectedVersion: number;
  readonly aircraftId: AircraftId;
  readonly followup?: PendingTailTransitionFollowup;
}): CommandBatch {
  const suffix = nextTailCmdSuffix(params.expectedVersion);
  return {
    id: asBatchId(`batch-recall-${params.aircraftId}-${suffix}`),
    commands: [
      {
        id: asCommandId(`cmd-recall-${params.aircraftId}-${suffix}`),
        worldId: params.worldId,
        airlineId: params.airlineId,
        expectedVersion: params.expectedVersion,
        command: {
          kind: 'RecallAircraftToBase',
          aircraftId: params.aircraftId,
          ...(params.followup ? { followup: params.followup } : {}),
        },
      },
    ],
  };
}
