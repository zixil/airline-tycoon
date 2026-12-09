import {
  MINUTES_PER_DAY,
  MINUTES_PER_WEEK,
  asRotationId,
  asServiceId,
  floorMod,
  type AircraftRef,
  type AircraftTypeFixture,
  type PublicAirportView,
  type RotationTemplate,
} from '@airline-tycoon/shared';
import type { DayPatternKind, TimeLockMode } from '../state/useAppStore.js';

export const MIN_MAINTENANCE_WINDOW_MINUTES = 420;

const EARTH_RADIUS_METERS = 6_371_000;
const DEG_TO_RAD = Math.PI / 180;

export function estimateDistanceMeters(
  origin: Pick<PublicAirportView, 'latitudeMicrodeg' | 'longitudeMicrodeg'>,
  destination: Pick<PublicAirportView, 'latitudeMicrodeg' | 'longitudeMicrodeg'>,
): number {
  const lat1 = (origin.latitudeMicrodeg / 1_000_000) * DEG_TO_RAD;
  const lat2 = (destination.latitudeMicrodeg / 1_000_000) * DEG_TO_RAD;
  const dLat = lat2 - lat1;
  const dLon = ((destination.longitudeMicrodeg - origin.longitudeMicrodeg) / 1_000_000) * DEG_TO_RAD;
  const sinHalfLat = Math.sin(dLat / 2);
  const sinHalfLon = Math.sin(dLon / 2);
  const a = sinHalfLat * sinHalfLat + Math.cos(lat1) * Math.cos(lat2) * sinHalfLon * sinHalfLon;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
  return Math.max(1_000, Math.round(EARTH_RADIUS_METERS * c));
}

/** Matches GAME_DESIGN.md §6: ceil(distanceMeters * 60 / (cruiseKmh * 1000)) + 20. */
export function estimateBlockMinutes(distanceMeters: number, cruiseKmh: number): number {
  const safeCruise = Math.max(100, cruiseKmh);
  return Math.ceil((distanceMeters * 60) / (safeCruise * 1000)) + 20;
}

/** Matches GAME_DESIGN.md §5 provisional reference fare: $50 + $0.12/km. */
export function estimateReferenceFareCents(distanceMeters: number): number {
  return 5_000 + Math.round((distanceMeters / 1000) * 12);
}

export function resolveActiveDaysOfWeek(
  pattern: DayPatternKind,
  customDays: readonly boolean[],
): readonly number[] {
  if (pattern === 'daily') return [0, 1, 2, 3, 4, 5, 6];
  if (pattern === 'weekday') return [0, 1, 2, 3, 4];
  const days: number[] = [];
  for (let d = 0; d < 7; d += 1) {
    if (customDays[d]) days.push(d);
  }
  return days.length > 0 ? days : [0];
}

/**
 * Computes UTC `departureMinuteOfWeek` in [0, 10079] from either:
 * - Local departure lock at `origin` (`lockMode === 'departure'`), or
 * - Target local arrival lock at `destination` (`lockMode === 'arrival'`).
 */
export function computeUtcDepartureMinuteFromLock(params: {
  readonly localDayIndex: number; // 0=Mon..6=Sun at the locked airport
  readonly lockedLocalHour: number;
  readonly lockedLocalMinute: number;
  readonly lockMode: TimeLockMode;
  readonly originUtcOffsetMinutes: number;
  readonly destinationUtcOffsetMinutes: number;
  readonly blockMinutes: number;
}): number {
  const localMinuteOfWeek =
    params.localDayIndex * MINUTES_PER_DAY +
    params.lockedLocalHour * 60 +
    params.lockedLocalMinute;

  if (params.lockMode === 'departure') {
    return floorMod(localMinuteOfWeek - params.originUtcOffsetMinutes, MINUTES_PER_WEEK);
  }
  const utcArrivalMinuteOfWeek = floorMod(
    localMinuteOfWeek - params.destinationUtcOffsetMinutes,
    MINUTES_PER_WEEK,
  );
  return floorMod(utcArrivalMinuteOfWeek - params.blockMinutes, MINUTES_PER_WEEK);
}

/**
 * Builds circular out-and-back RotationTemplates for the selected day pattern and local time lock.
 */
export function buildRoundTripRotations(params: {
  readonly aircraftRef: AircraftRef;
  readonly outboundServiceId: string;
  readonly returnServiceId: string;
  readonly daysOfWeek: readonly number[];
  readonly lockedLocalHour: number;
  readonly lockedLocalMinute: number;
  readonly lockMode: TimeLockMode;
  readonly originUtcOffsetMinutes: number;
  readonly destinationUtcOffsetMinutes: number;
  readonly blockMinutes: number;
  readonly dwellMinutes: number;
  readonly rotationPrefix?: string;
}): readonly RotationTemplate[] {
  const prefix = params.rotationPrefix ?? 'ROT';
  const seenUtcStarts = new Set<number>();
  const rotations: RotationTemplate[] = [];

  for (const day of params.daysOfWeek) {
    const depUtc = computeUtcDepartureMinuteFromLock({
      localDayIndex: day,
      lockedLocalHour: params.lockedLocalHour,
      lockedLocalMinute: params.lockedLocalMinute,
      lockMode: params.lockMode,
      originUtcOffsetMinutes: params.originUtcOffsetMinutes,
      destinationUtcOffsetMinutes: params.destinationUtcOffsetMinutes,
      blockMinutes: params.blockMinutes,
    });
    if (seenUtcStarts.has(depUtc)) continue;
    seenUtcStarts.add(depUtc);

    rotations.push({
      rotationId: asRotationId(`${prefix}_D${String(day + 1)}`),
      aircraft: params.aircraftRef,
      departureMinuteOfWeek: depUtc,
      legs: [
        {
          legId: 'L1',
          serviceId: asServiceId(params.outboundServiceId),
          dwellAfterArrivalMinutes: params.dwellMinutes,
        },
        {
          legId: 'L2',
          serviceId: asServiceId(params.returnServiceId),
          dwellAfterArrivalMinutes: params.dwellMinutes,
        },
      ],
    });
  }

  return rotations.sort((a, b) => a.departureMinuteOfWeek - b.departureMinuteOfWeek);
}

export interface GanttBarSegment {
  readonly id: string;
  readonly rotationId: string;
  readonly dayIndex: number; // 0=Mon..6=Sun (UTC week grid)
  readonly startMinOfDay: number; // 0..1440
  readonly endMinOfDay: number; // 0..1440
  readonly kind: 'leg' | 'turnaround';
  readonly label: string;
  readonly wrapsWeekBoundary: boolean;
}

export interface GanttLayoutResult {
  readonly bars: readonly GanttBarSegment[];
  readonly maxBaseMaintenanceGapMinutes: number;
  readonly meetsMaintenanceRequirement: boolean;
  readonly hasOverlap: boolean;
  readonly totalBlockMinutes: number;
}

interface RingInterval {
  readonly start: number;
  readonly end: number;
}

function splitWrappedInterval(start: number, end: number): readonly RingInterval[] {
  if (end <= MINUTES_PER_WEEK) {
    return [{ start, end }];
  }
  return [
    { start, end: MINUTES_PER_WEEK },
    { start: 0, end: end - MINUTES_PER_WEEK },
  ];
}

function splitIntoDaySegments(params: {
  readonly idPrefix: string;
  readonly rotationId: string;
  readonly startWeekMin: number;
  readonly endWeekMin: number;
  readonly kind: 'leg' | 'turnaround';
  readonly label: string;
  readonly wrapsWeekBoundary: boolean;
}): readonly GanttBarSegment[] {
  const result: GanttBarSegment[] = [];
  const wrapped = splitWrappedInterval(params.startWeekMin, params.endWeekMin);
  let partIdx = 0;

  for (const seg of wrapped) {
    let cursor = seg.start;
    while (cursor < seg.end) {
      const dayIndex = Math.floor(cursor / MINUTES_PER_DAY);
      const dayEnd = (dayIndex + 1) * MINUTES_PER_DAY;
      const sliceEnd = Math.min(seg.end, dayEnd);
      result.push({
        id: `${params.idPrefix}-${String(partIdx)}`,
        rotationId: params.rotationId,
        dayIndex,
        startMinOfDay: cursor - dayIndex * MINUTES_PER_DAY,
        endMinOfDay: sliceEnd - dayIndex * MINUTES_PER_DAY,
        kind: params.kind,
        label: params.label,
        wrapsWeekBoundary: params.wrapsWeekBoundary,
      });
      partIdx += 1;
      cursor = sliceEnd;
    }
  }
  return result;
}

/**
 * Computes weekly 10,080-minute Gantt bars (handling midnight and Sun->Mon wrap splits),
 * overlap checks, and contiguous base maintenance gap compliance (>= 420 minutes).
 */
export function computeGanttLayout(params: {
  readonly rotations: readonly RotationTemplate[];
  readonly blockMinutesByServiceId: ReadonlyMap<string, number>;
  readonly labelByServiceId: ReadonlyMap<string, string>;
  readonly fallbackBlockMinutes: number;
  readonly minTurnaroundMinutes: number;
}): GanttLayoutResult {
  const bars: GanttBarSegment[] = [];
  const occupiedIntervals: RingInterval[] = [];
  let totalBlockMinutes = 0;

  for (const rot of params.rotations) {
    let cursor = rot.departureMinuteOfWeek;
    for (let i = 0; i < rot.legs.length; i += 1) {
      const leg = rot.legs[i];
      if (!leg) continue;
      const block = params.blockMinutesByServiceId.get(leg.serviceId) ?? params.fallbackBlockMinutes;
      const dwell = Math.max(params.minTurnaroundMinutes, leg.dwellAfterArrivalMinutes);
      totalBlockMinutes += block;

      const legEnd = cursor + block;
      const dwellEnd = legEnd + dwell;
      const wraps = dwellEnd > MINUTES_PER_WEEK;

      bars.push(
        ...splitIntoDaySegments({
          idPrefix: `${rot.rotationId}-${leg.legId}-leg`,
          rotationId: rot.rotationId,
          startWeekMin: cursor,
          endWeekMin: legEnd,
          kind: 'leg',
          label: params.labelByServiceId.get(leg.serviceId) ?? leg.serviceId,
          wrapsWeekBoundary: wraps,
        }),
      );
      bars.push(
        ...splitIntoDaySegments({
          idPrefix: `${rot.rotationId}-${leg.legId}-dwell`,
          rotationId: rot.rotationId,
          startWeekMin: legEnd,
          endWeekMin: dwellEnd,
          kind: 'turnaround',
          label: `${String(dwell)}m`,
          wrapsWeekBoundary: wraps,
        }),
      );

      cursor = dwellEnd;
    }

    const totalOccupancy = cursor - rot.departureMinuteOfWeek;
    if (totalOccupancy > 0 && totalOccupancy < MINUTES_PER_WEEK) {
      occupiedIntervals.push(...splitWrappedInterval(rot.departureMinuteOfWeek, cursor));
    } else if (totalOccupancy >= MINUTES_PER_WEEK) {
      occupiedIntervals.push({ start: 0, end: MINUTES_PER_WEEK });
    }
  }

  occupiedIntervals.sort((a, b) => a.start - b.start || a.end - b.end);

  let hasOverlap = false;
  for (let i = 1; i < occupiedIntervals.length; i += 1) {
    const prev = occupiedIntervals[i - 1];
    const curr = occupiedIntervals[i];
    if (prev && curr && curr.start < prev.end) {
      hasOverlap = true;
    }
  }

  let maxGap = MINUTES_PER_WEEK;
  if (occupiedIntervals.length > 0) {
    // Merge overlapping intervals to measure idle gaps cleanly
    const merged: { start: number; end: number }[] = [];
    for (const iv of occupiedIntervals) {
      const last = merged[merged.length - 1];
      if (!last || iv.start > last.end) {
        merged.push({ start: iv.start, end: iv.end });
      } else if (iv.end > last.end) {
        last.end = iv.end;
      }
    }
    maxGap = 0;
    for (let i = 0; i < merged.length; i += 1) {
      const curr = merged[i];
      const next = merged[(i + 1) % merged.length];
      if (!curr || !next) continue;
      const gap =
        i + 1 < merged.length
          ? next.start - curr.end
          : MINUTES_PER_WEEK - curr.end + next.start;
      if (gap > maxGap) {
        maxGap = gap;
      }
    }
  }

  return {
    bars,
    maxBaseMaintenanceGapMinutes: maxGap,
    meetsMaintenanceRequirement: !hasOverlap && maxGap >= MIN_MAINTENANCE_WINDOW_MINUTES,
    hasOverlap,
    totalBlockMinutes,
  };
}

export interface AutoSpaceProposal {
  readonly proposedDayPattern: DayPatternKind;
  readonly proposedCustomDays: readonly [boolean, boolean, boolean, boolean, boolean, boolean, boolean];
  readonly proposedLocalHour: number;
  readonly proposedLocalMinute: number;
  readonly rotationsPerWeek: number;
  readonly maxBaseMaintenanceGapMinutes: number;
  readonly meetsMaintenanceRequirement: boolean;
}

/**
 * Non-destructive Auto-Space / Auto-Slot Proposal Helper:
 * Proposes an explicit departure time and weekly frequency that avoids overlapping existing
 * rotations and guarantees a >= 420-minute contiguous base maintenance window.
 * Never mutates or shifts existing rotations automatically.
 */
export function proposeAutoSpacedSchedule(params: {
  readonly existingRotations: readonly RotationTemplate[];
  readonly aircraftRef: AircraftRef;
  readonly aircraftType: AircraftTypeFixture;
  readonly origin: PublicAirportView;
  readonly destination: PublicAirportView;
  readonly outboundServiceId: string;
  readonly returnServiceId: string;
  readonly dwellMinutes: number;
  readonly blockMinutesByServiceId: ReadonlyMap<string, number>;
}): AutoSpaceProposal {
  const dist = estimateDistanceMeters(params.origin, params.destination);
  const block = estimateBlockMinutes(dist, params.aircraftType.cruiseKmh);
  const dwell = Math.max(params.aircraftType.turnaroundMinutes, params.dwellMinutes);

  const candidateHours = [7, 8, 9, 10, 12, 14, 16, 18];
  const candidatePatterns: readonly {
    readonly kind: DayPatternKind;
    readonly days: readonly number[];
  }[] = [
    { kind: 'daily', days: [0, 1, 2, 3, 4, 5, 6] },
    { kind: 'weekday', days: [0, 1, 2, 3, 4] },
    { kind: 'custom', days: [0, 2, 4] },
    { kind: 'custom', days: [0, 3] },
    { kind: 'custom', days: [0] },
  ];

  const blockMap = new Map(params.blockMinutesByServiceId);
  blockMap.set(params.outboundServiceId, block);
  blockMap.set(params.returnServiceId, block);

  for (const pat of candidatePatterns) {
    for (const hour of candidateHours) {
      const candidateRots = buildRoundTripRotations({
        aircraftRef: params.aircraftRef,
        outboundServiceId: params.outboundServiceId,
        returnServiceId: params.returnServiceId,
        daysOfWeek: pat.days,
        lockedLocalHour: hour,
        lockedLocalMinute: 0,
        lockMode: 'departure',
        originUtcOffsetMinutes: params.origin.utcOffsetMinutes,
        destinationUtcOffsetMinutes: params.destination.utcOffsetMinutes,
        blockMinutes: block,
        dwellMinutes: dwell,
        rotationPrefix: 'PROP',
      });
      const combined = [...params.existingRotations, ...candidateRots];
      const layout = computeGanttLayout({
        rotations: combined,
        blockMinutesByServiceId: blockMap,
        labelByServiceId: new Map(),
        fallbackBlockMinutes: block,
        minTurnaroundMinutes: params.aircraftType.turnaroundMinutes,
      });
      if (layout.meetsMaintenanceRequirement) {
        const flags: [boolean, boolean, boolean, boolean, boolean, boolean, boolean] = [
          false,
          false,
          false,
          false,
          false,
          false,
          false,
        ];
        for (const d of pat.days) {
          if (d >= 0 && d < 7) flags[d] = true;
        }
        return {
          proposedDayPattern: pat.kind,
          proposedCustomDays: flags,
          proposedLocalHour: hour,
          proposedLocalMinute: 0,
          rotationsPerWeek: pat.days.length,
          maxBaseMaintenanceGapMinutes: layout.maxBaseMaintenanceGapMinutes,
          meetsMaintenanceRequirement: true,
        };
      }
    }
  }

  return {
    proposedDayPattern: 'custom',
    proposedCustomDays: [true, false, false, false, false, false, false],
    proposedLocalHour: 8,
    proposedLocalMinute: 0,
    rotationsPerWeek: 1,
    maxBaseMaintenanceGapMinutes: 0,
    meetsMaintenanceRequirement: false,
  };
}
