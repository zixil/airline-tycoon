import {
  MINUTES_PER_WEEK,
  WEIGHT_SCALE_BIGINT,
  allocateLargestRemainder,
  asBookingId,
  asWeightFixed,
  compareCodepoint,
  createSeededRng,
  divRoundHalfAwayFromZero,
  type AirlineId,
  type BookingId,
  type CohortId,
  type CostFixed,
  type OccurrenceId,
  type SimMinute,
  type WeightFixed,
} from '@airline-tycoon/shared';
import {
  PACKED_DEMAND_OVERFLOW_SENTINEL,
  SEGMENT_COEFFICIENTS,
  decodeSegmentCode,
  deriveCohortId,
  generateCohortsForBookingEpoch,
  generatePackedCohortsForBookingEpoch,
  type DemandCohort,
} from '../demand/index.js';
import { refreshMaterializedOccurrences } from '../fleet/commands.js';
import { sha256Hex } from '../hash/index.js';
import type { CatalogIndex } from '../network/catalog.js';
import { MAX_THROUGH_ELAPSED_MINUTES } from '../network/services.js';
import type {
  BookingManifestState,
  PassengerSegment,
  ScheduledLegState,
  WorldState,
} from '../world/index.js';
import type { SimulationProfiler } from '../step/profiler.js';
import {
  buildEpochItineraryPool,
  enumerateCohortCandidates,
  enumerateOffersForPackedCohort,
  getOrBuildCachedEpochItineraryPool,
  toPassengerItineraryState,
  type CandidateItineraryOffer,
  type PackedCohortCandidateAlternative,
} from './candidates.js';
import {
  DEFAULT_NESTED_LOGIT_PARAMS,
  evaluateNestedLogit,
  type NestedLogitAlternative,
  type NestedLogitParams,
} from './nestedLogit.js';
import { computeLockedItineraryLegRevenuesCents } from './revenue.js';

export const MAX_RECAPTURE_ROUNDS = 5;

export interface RecaptureAlternativeSpec extends NestedLogitAlternative {
  readonly id: string;
  readonly nestOwnerAirlineId: AirlineId;
  readonly generalizedCost: CostFixed;
  readonly legOccurrenceIds: readonly OccurrenceId[];
}

export interface RecaptureCohortSpec<
  TAlt extends RecaptureAlternativeSpec = RecaptureAlternativeSpec,
> {
  readonly cohortId: CohortId;
  readonly potentialDemand: bigint;
  readonly enumerateCandidates: (
    remainingSeatsAtRoundStart: ReadonlyMap<OccurrenceId, number>,
  ) => readonly TAlt[];
}

export interface CohortAllocationOutcome {
  readonly cohortId: CohortId;
  readonly potentialDemand: bigint;
  readonly initialOutside: bigint;
  readonly recaptureAbandonment: bigint;
  readonly capacityUnserved: bigint;
  readonly booked: bigint;
}

export interface ReservedCohortItinerary<
  TAlt extends RecaptureAlternativeSpec = RecaptureAlternativeSpec,
> {
  readonly cohortId: CohortId;
  readonly alternative: TAlt;
  readonly passengerCount: number;
}

export interface MultiRoundAllocationResult<
  TAlt extends RecaptureAlternativeSpec = RecaptureAlternativeSpec,
> {
  readonly roundsExecuted: number;
  readonly remainingSeatsByOccurrence: ReadonlyMap<OccurrenceId, number>;
  readonly reservations: readonly ReservedCohortItinerary<TAlt>[];
  readonly cohortOutcomes: readonly CohortAllocationOutcome[];
  readonly totals: {
    readonly potentialDemand: bigint;
    readonly unreachable: bigint;
    readonly initialOutside: bigint;
    readonly recaptureAbandonment: bigint;
    readonly capacityUnserved: bigint;
    readonly booked: bigint;
  };
}

interface MutableCohortTracker<TAlt extends RecaptureAlternativeSpec> {
  readonly spec: RecaptureCohortSpec<TAlt>;
  fPrev: WeightFixed;
  spilled: bigint;
  initialOutside: bigint;
  recaptureAbandonment: bigint;
  capacityUnserved: bigint;
  booked: bigint;
}

export function computeConditionalRetentionWeight(
  fNew: WeightFixed,
  fPrev: WeightFixed,
  spilledDemand: bigint,
): WeightFixed {
  if (spilledDemand <= 0n) {
    return asWeightFixed(0n);
  }
  if (fPrev <= 0n) {
    throw new Error(
      `Recapture invariant violation: Fprev=${fPrev.toString()} with positive spill=${spilledDemand.toString()}`,
    );
  }
  if (fNew <= 0n) {
    return asWeightFixed(0n);
  }
  const rawRetention = divRoundHalfAwayFromZero(fNew * WEIGHT_SCALE_BIGINT, fPrev);
  return asWeightFixed(
    rawRetention < WEIGHT_SCALE_BIGINT ? rawRetention : WEIGHT_SCALE_BIGINT,
  );
}

/**
 * Core 5-round deterministic conditional recapture allocator (GAME_DESIGN.md §5 & ARCHITECTURE.md §10):
 * - Permutes cohorts in seeded order derived from (seed, bookingEpochMinute)
 * - Round 1 uses unconditional F (initialOutside selections are final; Fprev = F)
 * - Rounds 2..5 process only capacity-spilled demand after removing sold-out legs:
 *   empty open set => capacityUnserved; otherwise retention = min(1, round((Fnew * 10^12) / Fprev))
 *   (throws invariant error if Fprev === 0 with positive spill)
 * - Exact equal-cost alternatives within the same airline nest distribute proposed tie-group seats
 *   proportional to current remaining bottleneck capacity in the capacity stage only
 * - Atomically reserves all constituent legs up to bottleneck remaining seats
 * - Stops after 5 rounds or when a round makes zero reservation progress (residual => capacityUnserved)
 * - Verifies exact 5-bucket demand conservation.
 */
export function allocateCohortDemandRounds<TAlt extends RecaptureAlternativeSpec>(params: {
  readonly cohorts: readonly RecaptureCohortSpec<TAlt>[];
  readonly initialLegCapacities: ReadonlyMap<OccurrenceId, number>;
  readonly seed: string;
  readonly bookingEpochMinute: SimMinute;
  readonly nestedLogitParams?: NestedLogitParams;
  readonly unreachableDemand?: bigint;
  readonly enableEqualCostCapacitySplit?: boolean;
}): MultiRoundAllocationResult<TAlt> {
  const { cohorts, initialLegCapacities, seed, bookingEpochMinute } = params;
  const logitParams = params.nestedLogitParams ?? DEFAULT_NESTED_LOGIT_PARAMS;
  const unreachableDemand = params.unreachableDemand ?? 0n;
  const enableEqualCostCapacitySplit = params.enableEqualCostCapacitySplit ?? true;

  if (unreachableDemand < 0n) {
    throw new RangeError('unreachableDemand must be nonnegative');
  }

  const liveRemaining = new Map<OccurrenceId, number>();
  for (const [occId, seats] of initialLegCapacities.entries()) {
    if (!Number.isSafeInteger(seats) || seats < 0) {
      throw new RangeError(`Invalid initial remaining seats ${String(seats)} on "${occId}"`);
    }
    liveRemaining.set(occId, seats);
  }

  const canonicalSorted = [...cohorts].sort((a, b) => compareCodepoint(a.cohortId, b.cohortId));
  const rng = createSeededRng(`${seed}:booking:${String(bookingEpochMinute)}`);
  const seededCohorts = rng.shuffle(canonicalSorted);

  const trackers: MutableCohortTracker<TAlt>[] = seededCohorts.map((spec) => {
    if (spec.potentialDemand < 0n) {
      throw new RangeError(`Negative cohort demand on "${spec.cohortId}"`);
    }
    return {
      spec,
      fPrev: asWeightFixed(WEIGHT_SCALE_BIGINT),
      spilled: spec.potentialDemand,
      initialOutside: 0n,
      recaptureAbandonment: 0n,
      capacityUnserved: 0n,
      booked: 0n,
    };
  });

  // Aggregate reservations keyed by `${cohortId}|${alt.id}`.
  const reservationMap = new Map<
    string,
    { readonly cohortId: CohortId; readonly alternative: TAlt; count: number }
  >();

  const getBottleneckSeats = (alt: TAlt): number => {
    let minSeats = Number.MAX_SAFE_INTEGER;
    for (const occId of alt.legOccurrenceIds) {
      const rem = liveRemaining.get(occId) ?? 0;
      if (rem < minSeats) {
        minSeats = rem;
      }
    }
    return minSeats === Number.MAX_SAFE_INTEGER ? 0 : minSeats;
  };

  let roundsExecuted = 0;

  for (let round = 1; round <= MAX_RECAPTURE_ROUNDS; round += 1) {
    const hasActiveWork = trackers.some((t) => t.spilled > 0n);
    if (!hasActiveWork) {
      break;
    }

    roundsExecuted = round;
    const roundStartSnapshot = new Map<OccurrenceId, number>(liveRemaining);
    let roundReservedPassengers = 0;
    let roundAbandonOrTerminal = 0n;

    for (const tracker of trackers) {
      const activeDemand = tracker.spilled;
      if (activeDemand <= 0n) {
        continue;
      }

      if (round > 1 && tracker.fPrev === 0n) {
        throw new Error(
          `Recapture invariant violation: cohort "${tracker.spec.cohortId}" has Fprev=0 with positive spill=${activeDemand.toString()}`,
        );
      }

      const openCandidates = tracker.spec.enumerateCandidates(roundStartSnapshot);

      if (openCandidates.length === 0) {
        if (round === 1) {
          tracker.initialOutside += activeDemand;
          tracker.fPrev = asWeightFixed(0n);
        } else {
          tracker.capacityUnserved += activeDemand;
        }
        tracker.spilled = 0n;
        roundAbandonOrTerminal += activeDemand;
        continue;
      }

      const nl = evaluateNestedLogit(openCandidates, logitParams);
      const fNew = nl.flyProbability;

      let retainedFlyers: bigint;

      if (round === 1) {
        if (fNew === 0n) {
          tracker.initialOutside += activeDemand;
          tracker.fPrev = asWeightFixed(0n);
          tracker.spilled = 0n;
          roundAbandonOrTerminal += activeDemand;
          continue;
        }
        const flySplit = allocateLargestRemainder(activeDemand, [
          { id: '0_fly', weight: fNew },
          { id: '1_outside', weight: nl.outsideProbability },
        ]);
        retainedFlyers = flySplit[0]?.allocated ?? 0n;
        const outsideCount = flySplit[1]?.allocated ?? 0n;
        tracker.initialOutside += outsideCount;
        tracker.fPrev = fNew;
        roundAbandonOrTerminal += outsideCount;
      } else {
        if (fNew === 0n) {
          tracker.recaptureAbandonment += activeDemand;
          tracker.fPrev = asWeightFixed(0n);
          tracker.spilled = 0n;
          roundAbandonOrTerminal += activeDemand;
          continue;
        }
        const retention = computeConditionalRetentionWeight(fNew, tracker.fPrev, activeDemand);
        const abandonWeight = WEIGHT_SCALE_BIGINT - retention;

        const retSplit = allocateLargestRemainder(activeDemand, [
          { id: '0_retain', weight: retention },
          { id: '1_abandon', weight: abandonWeight },
        ]);
        retainedFlyers = retSplit[0]?.allocated ?? 0n;
        const abandonCount = retSplit[1]?.allocated ?? 0n;
        tracker.recaptureAbandonment += abandonCount;
        tracker.fPrev = fNew;
        roundAbandonOrTerminal += abandonCount;
      }

      if (retainedFlyers <= 0n) {
        tracker.spilled = 0n;
        continue;
      }

      // Allocate retainedFlyers across equal-cost tie-groups using Nested Logit conditional weights.
      const groupSplit = allocateLargestRemainder(
        retainedFlyers,
        nl.tieGroups.map((grp) => ({
          id: grp.id,
          weight: grp.conditionalFlyWeight18,
        })),
      );

      let nextSpill = 0n;

      for (let gIdx = 0; gIdx < nl.tieGroups.length; gIdx += 1) {
        const grp = nl.tieGroups[gIdx];
        const proposedGroupSeats = groupSplit[gIdx]?.allocated ?? 0n;
        if (!grp || proposedGroupSeats <= 0n) {
          continue;
        }

        let memberAllocations: { readonly alt: TAlt; readonly proposed: bigint }[];

        if (grp.members.length === 1) {
          const single = grp.members[0];
          memberAllocations = single ? [{ alt: single, proposed: proposedGroupSeats }] : [];
        } else if (enableEqualCostCapacitySplit) {
          // Equal-cost tie-group within same airline nest: distribute proportional to remaining bottleneck capacity.
          const memberCaps = grp.members.map((m) => ({
            alt: m,
            cap: getBottleneckSeats(m),
          }));
          const totalCap = memberCaps.reduce((acc, row) => acc + row.cap, 0);
          if (totalCap <= 0) {
            nextSpill += proposedGroupSeats;
            continue;
          }
          const byCap = allocateLargestRemainder(
            proposedGroupSeats,
            memberCaps.map((row) => ({
              id: row.alt.id,
              weight: BigInt(row.cap),
            })),
          );
          memberAllocations = memberCaps.map((row, idx) => ({
            alt: row.alt,
            proposed: byCap[idx]?.allocated ?? 0n,
          }));
        } else {
          const equalSplit = allocateLargestRemainder(
            proposedGroupSeats,
            grp.members.map((m) => ({ id: m.id, weight: 1n })),
          );
          memberAllocations = grp.members.map((m, idx) => ({
            alt: m,
            proposed: equalSplit[idx]?.allocated ?? 0n,
          }));
        }

        // Atomically reserve every leg of each proposed itinerary up to minimum remaining seats.
        for (const item of memberAllocations) {
          if (item.proposed <= 0n) {
            continue;
          }
          const bottleneck = getBottleneckSeats(item.alt);
          const proposedNum =
            item.proposed > BigInt(Number.MAX_SAFE_INTEGER)
              ? Number.MAX_SAFE_INTEGER
              : Number(item.proposed);
          const accepted = Math.min(proposedNum, bottleneck);
          const rejected = item.proposed - BigInt(accepted);

          if (accepted > 0) {
            for (const occId of item.alt.legOccurrenceIds) {
              const currentRem = liveRemaining.get(occId) ?? 0;
              const nextRem = currentRem - accepted;
              if (nextRem < 0) {
                throw new Error(`Negative seat invariant violation on occurrence "${occId}"`);
              }
              liveRemaining.set(occId, nextRem);
            }

            const key = `${tracker.spec.cohortId}|${item.alt.id}`;
            const existingRes = reservationMap.get(key);
            if (existingRes) {
              existingRes.count += accepted;
            } else {
              reservationMap.set(key, {
                cohortId: tracker.spec.cohortId,
                alternative: item.alt,
                count: accepted,
              });
            }

            tracker.booked += BigInt(accepted);
            roundReservedPassengers += accepted;
          }

          nextSpill += rejected;
        }
      }

      tracker.spilled = nextSpill;
    }

    // Stop early if no seats were reserved and no travelers transitioned to abandonment/terminal buckets.
    if (roundReservedPassengers === 0 && roundAbandonOrTerminal === 0n) {
      break;
    }
    if (roundReservedPassengers === 0) {
      // Check if any remaining open capacity could even accept remaining spill; if zero seats were booked, no progress.
      break;
    }
  }

  // Classify any residual spill after round 5 / no-progress stop into capacityUnserved.
  for (const tracker of trackers) {
    if (tracker.spilled > 0n) {
      tracker.capacityUnserved += tracker.spilled;
      tracker.spilled = 0n;
    }
  }

  // Build deterministic outcomes sorted by cohortId and verify 5-bucket conservation.
  const cohortOutcomes: CohortAllocationOutcome[] = trackers
    .map((t): CohortAllocationOutcome => {
      const sumCohort =
        t.initialOutside + t.recaptureAbandonment + t.capacityUnserved + t.booked;
      if (sumCohort !== t.spec.potentialDemand) {
        throw new Error(
          `Cohort conservation violation on "${t.spec.cohortId}": ${sumCohort.toString()} !== ${t.spec.potentialDemand.toString()}`,
        );
      }
      return {
        cohortId: t.spec.cohortId,
        potentialDemand: t.spec.potentialDemand,
        initialOutside: t.initialOutside,
        recaptureAbandonment: t.recaptureAbandonment,
        capacityUnserved: t.capacityUnserved,
        booked: t.booked,
      };
    })
    .sort((a, b) => compareCodepoint(a.cohortId, b.cohortId));

  let totalReachablePotential = 0n;
  let totalInitialOutside = 0n;
  let totalRecaptureAbandonment = 0n;
  let totalCapacityUnserved = 0n;
  let totalBooked = 0n;

  for (const outcome of cohortOutcomes) {
    totalReachablePotential += outcome.potentialDemand;
    totalInitialOutside += outcome.initialOutside;
    totalRecaptureAbandonment += outcome.recaptureAbandonment;
    totalCapacityUnserved += outcome.capacityUnserved;
    totalBooked += outcome.booked;
  }

  const totalPotentialDemand = totalReachablePotential + unreachableDemand;
  const conservedTotal =
    unreachableDemand +
    totalInitialOutside +
    totalRecaptureAbandonment +
    totalCapacityUnserved +
    totalBooked;

  if (conservedTotal !== totalPotentialDemand) {
    throw new Error(
      `Aggregate 5-bucket demand conservation violation: ${conservedTotal.toString()} !== ${totalPotentialDemand.toString()}`,
    );
  }

  const reservations: ReservedCohortItinerary<TAlt>[] = [...reservationMap.values()]
    .map((entry) => ({
      cohortId: entry.cohortId,
      alternative: entry.alternative,
      passengerCount: entry.count,
    }))
    .sort((a, b) =>
      a.cohortId !== b.cohortId
        ? compareCodepoint(a.cohortId, b.cohortId)
        : compareCodepoint(a.alternative.id, b.alternative.id),
    );

  return {
    roundsExecuted,
    remainingSeatsByOccurrence: liveRemaining,
    reservations,
    cohortOutcomes,
    totals: {
      potentialDemand: totalPotentialDemand,
      unreachable: unreachableDemand,
      initialOutside: totalInitialOutside,
      recaptureAbandonment: totalRecaptureAbandonment,
      capacityUnserved: totalCapacityUnserved,
      booked: totalBooked,
    },
  };
}

export function deriveBookingId(
  bookingEpochMinute: SimMinute,
  cohortId: CohortId,
  itineraryId: string,
): BookingId {
  const digest = sha256Hex(`${String(bookingEpochMinute)}|${cohortId}|${itineraryId}`).slice(0, 24);
  return asBookingId(`bkg:e${String(bookingEpochMinute)}:${digest}`);
}

export interface EpochBookingSummary {
  readonly bookingEpochMinute: SimMinute;
  readonly roundsExecuted: number;
  readonly generatedCohortCount: number;
  readonly newBookingsCount: number;
  readonly totals: {
    readonly potentialDemand: bigint;
    readonly unreachable: bigint;
    readonly initialOutside: bigint;
    readonly recaptureAbandonment: bigint;
    readonly capacityUnserved: bigint;
    readonly booked: bigint;
  };
}

export interface AllocateBookingEpochResult {
  readonly state: WorldState;
  readonly newBookings: readonly BookingManifestState[];
  readonly summary: EpochBookingSummary;
}

/**
 * Executes an authoritative booking batch at UTC week boundary bookingEpochMinute:
 * 1. Enforces exact-once cohort generation via cohortGenerationWatermarkMinute.
 * 2. Materializes schedules through latest eligible departure + max itinerary duration + full rotation span.
 * 3. Indexes bookable nonstop + marketed same-aircraft ThroughService offers (including local submarkets).
 * 4. Generates sparse cohorts for reachable OD pairs and counts unreachable OD demand into unreachable.
 * 5. Runs 5-round seeded conditional recapture, atomically updating ScheduledLegState.reservedSeats,
 *    freezing all reserved occurrences and their full physical rotation continuity.
 * 6. Persists BookingManifestState records with locked per-leg prorated revenue splits.
 */
export function allocateBookingEpoch(params: {
  readonly state: WorldState;
  readonly catalog: CatalogIndex;
  readonly bookingEpochMinute: SimMinute;
  readonly nestedLogitParams?: NestedLogitParams;
  readonly enableEqualCostCapacitySplit?: boolean;
  /** Defaults to `true` (M4 1-transfer connections enabled); `false` runs M1 nonstop/through-only mode. */
  readonly allowTransfers?: boolean;
  /**
   * Optional OD pair scope (`"originId:destinationId"`) for fast isolated forecasting/AI evaluation.
   * When omitted, runs full-world booking allocation over all catalog OD pairs.
   */
  readonly onlyOdKeys?: ReadonlySet<string>;
  /** Defaults to `true` (graph-versioned itinerary pool cache enabled; never caches reservedSeats). */
  readonly useItineraryPoolCache?: boolean;
  /** Optional sparse weekly OD demand threshold (default `0` = 100% lossless). */
  readonly minOdWeeklyDemandThreshold?: number;
  /** Defaults to `true` (flat `TypedArray` cohort allocator); `false` uses object-based reference path. */
  readonly usePackedCohortAllocator?: boolean;
  /** Optional wall-clock-free dependency-inverted stage profiler (`ARCHITECTURE.md` §7). */
  readonly profiler?: SimulationProfiler;
}): AllocateBookingEpochResult {
  const { state, catalog, bookingEpochMinute, onlyOdKeys, profiler } = params;
  const allowTransfers = params.allowTransfers ?? true;
  const usePoolCache = params.useItineraryPoolCache ?? true;
  const usePackedAllocator = params.usePackedCohortAllocator ?? true;

  if (bookingEpochMinute % MINUTES_PER_WEEK !== 0) {
    throw new RangeError(
      `bookingEpochMinute (${String(bookingEpochMinute)}) must be a UTC week boundary`,
    );
  }
  if (bookingEpochMinute < state.cohortGenerationWatermarkMinute) {
    throw new RangeError(
      `Booking epoch ${String(bookingEpochMinute)} already allocated (watermark=${String(state.cohortGenerationWatermarkMinute)})`,
    );
  }

  const maxDisp = Math.max(
    SEGMENT_COEFFICIENTS.leisure.maxDisplacementMinutes,
    SEGMENT_COEFFICIENTS.business.maxDisplacementMinutes,
    SEGMENT_COEFFICIENTS.premium.maxDisplacementMinutes,
  );

  // Max UTC anchor in epoch E is < E + 10080 + maxDisp; max departure is + maxDisp beyond anchor.
  const maxDepartureSearchMinute = Number(bookingEpochMinute) + MINUTES_PER_WEEK + 2 * maxDisp;
  const horizonDurationMinutes =
    MINUTES_PER_WEEK + 2 * maxDisp + MAX_THROUGH_ELAPSED_MINUTES + MINUTES_PER_WEEK;

  // When `onlyOdKeys` is supplied (isolated forecast / AI candidate evaluation), restrict
  // materialization strictly to aircraft operating at least one unit that serves `onlyOdKeys`
  // directly (0-transfer) OR bridges `(O -> X)` + `(X -> D)` for some `(O:D)` in `onlyOdKeys`.
  let stateForMaterialization = state;
  if (onlyOdKeys) {
    const unitDefs: {
      readonly originId: string;
      readonly destinationId: string;
      readonly legServiceIds: readonly string[];
    }[] = [];
    const outNeighbors = new Map<string, Set<string>>();
    const inNeighbors = new Map<string, Set<string>>();
    const recordUnitEdge = (orig: string, dest: string, legServiceIds: readonly string[]): void => {
      unitDefs.push({ originId: orig, destinationId: dest, legServiceIds });
      let outs = outNeighbors.get(orig);
      if (!outs) {
        outs = new Set<string>();
        outNeighbors.set(orig, outs);
      }
      outs.add(dest);
      let ins = inNeighbors.get(dest);
      if (!ins) {
        ins = new Set<string>();
        inNeighbors.set(dest, ins);
      }
      ins.add(orig);
    };

    for (const svc of Object.values(state.services)) {
      recordUnitEdge(svc.originId, svc.destinationId, [svc.id]);
    }
    for (const ts of Object.values(state.throughServices)) {
      const firstSvc = state.services[ts.legServiceIds[0] ?? ''];
      const lastSvc = state.services[ts.legServiceIds[ts.legServiceIds.length - 1] ?? ''];
      if (firstSvc && lastSvc) {
        recordUnitEdge(firstSvc.originId, lastSvc.destinationId, ts.legServiceIds);
      }
    }

    const relevantUnitPairs = new Set<string>();
    for (const pairKey of onlyOdKeys) {
      relevantUnitPairs.add(pairKey);
      if (!allowTransfers) continue;
      const sep = pairKey.indexOf(':');
      if (sep <= 0) continue;
      const orig = pairKey.slice(0, sep);
      const dest = pairKey.slice(sep + 1);
      const outs = outNeighbors.get(orig);
      const ins = inNeighbors.get(dest);
      if (!outs || !ins) continue;
      for (const hub of outs) {
        if (hub !== orig && hub !== dest && ins.has(hub)) {
          relevantUnitPairs.add(`${orig}:${hub}`);
          relevantUnitPairs.add(`${hub}:${dest}`);
        }
      }
    }

    const relevantServiceIds = new Set<string>();
    for (const unit of unitDefs) {
      if (relevantUnitPairs.has(`${unit.originId}:${unit.destinationId}`)) {
        for (const svcId of unit.legServiceIds) {
          relevantServiceIds.add(svcId);
        }
      }
    }

    const relevantFleet: Record<string, (typeof state.fleet)[string]> = {};
    for (const [acId, ac] of Object.entries(state.fleet)) {
      if (ac.lifecycle === 'sold') continue;
      const sched = state.schedules[acId];
      if (!sched) continue;
      const revs = [
        ...(sched.activeRevision ? [sched.activeRevision] : []),
        ...sched.pendingRevisions,
      ];
      let touchesRelevant = false;
      for (const rev of revs) {
        for (const rot of rev.rotations) {
          for (const leg of rot.legs) {
            if (relevantServiceIds.has(leg.serviceId)) {
              touchesRelevant = true;
              break;
            }
          }
          if (touchesRelevant) break;
        }
        if (touchesRelevant) break;
      }
      if (touchesRelevant) {
        relevantFleet[acId] = ac;
      }
    }

    const relevantOccurrences: Record<string, ScheduledLegState> = {};
    for (const [occId, occ] of Object.entries(state.occurrences)) {
      if (relevantServiceIds.has(occ.serviceId) || relevantFleet[occ.aircraftId] !== undefined) {
        relevantOccurrences[occId] = occ;
      }
    }

    stateForMaterialization = {
      ...state,
      fleet: relevantFleet,
      occurrences: relevantOccurrences,
    };
  }

  const stopMat = profiler?.startStage('occurrenceMaterialization');
  const materializedState = refreshMaterializedOccurrences({
    state: stateForMaterialization,
    catalog,
    nextBoundaryMinute: bookingEpochMinute,
    horizonDurationMinutes,
  });
  stopMat?.();

  const stopPool = profiler?.startStage('itineraryPoolBuild');
  const poolRes = usePoolCache
    ? getOrBuildCachedEpochItineraryPool({
        state: materializedState,
        catalog,
        bookingEpochMinute,
        maxDepartureSearchMinute,
        allowTransfers,
        ...(onlyOdKeys ? { onlyOdKeys } : {}),
      })
    : {
        pool: buildEpochItineraryPool({
          state: materializedState,
          catalog,
          bookingEpochMinute,
          maxDepartureSearchMinute,
          allowTransfers,
          ...(onlyOdKeys ? { onlyOdKeys } : {}),
        }),
        cacheHit: false,
      };
  const pool = poolRes.pool;
  stopPool?.();
  if (poolRes.cacheHit) {
    profiler?.recordCounter?.('itineraryPoolCacheHits', 1);
  } else {
    profiler?.recordCounter?.('itineraryPoolCacheMisses', 1);
  }

  const scopedReachableOdKeys = onlyOdKeys
    ? new Set([...pool.reachableOdPairKeys].filter((k) => onlyOdKeys.has(k)))
    : pool.reachableOdPairKeys;

  if (usePackedAllocator && pool.byOdCell && pool.poolOccurrenceIds) {
    const poolOccIds = pool.poolOccurrenceIds;
    const byOdCell = pool.byOdCell;
    const EMPTY_SETTLED_LEGS: readonly OccurrenceId[] = [];

    // Isolate packed TypedArray generation & 5-round recapture buffers inside a scoped helper
    // so `perm`, `spilled`, `fPrevArr`, `utcAnchors`, `minDeps`, `maxDeps`, `demands`, and `reservationMap`
    // become GC-reclaimable BEFORE `manifestCreation` allocates `BookingManifestState` records!
    const recaptureOut = (() => {
      const stopCohorts = profiler?.startStage('cohortGeneration');
      const packed = generatePackedCohortsForBookingEpoch({
        catalog,
        bookingEpochMinute,
        cohortGenerationWatermarkMinute: materializedState.cohortGenerationWatermarkMinute,
        reachableOdPairKeys: scopedReachableOdKeys,
        ...(!onlyOdKeys && pool.reachableOdIndices ? { reachableOdIndices: pool.reachableOdIndices } : {}),
        ...(onlyOdKeys ? { onlyOdKeys } : {}),
        ...(params.minOdWeeklyDemandThreshold !== undefined
          ? { minOdWeeklyDemandThreshold: params.minOdWeeklyDemandThreshold }
          : {}),
      });
      stopCohorts?.();
      profiler?.recordCounter?.('generatedCohorts', packed.count);
      profiler?.recordCounter?.('reachableOdPairs', scopedReachableOdKeys.size);

      const stopRecapture = profiler?.startStage('recaptureAllocation');
      const logitParams = params.nestedLogitParams ?? DEFAULT_NESTED_LOGIT_PARAMS;
      const enableEqualCostCapacitySplit = params.enableEqualCostCapacitySplit ?? true;
      const A = catalog.airportCount;

      const liveSeats = new Int32Array(poolOccIds.length);
      for (let i = 0; i < poolOccIds.length; i += 1) {
        const occId = poolOccIds[i];
        const occ = occId ? materializedState.occurrences[occId] : undefined;
        liveSeats[i] = occ ? Math.max(0, occ.capacity - occ.reservedSeats) : 0;
      }

      const N = packed.count;
      const perm = new Uint32Array(N);
      for (let i = 0; i < N; i += 1) {
        perm[i] = i;
      }
      const rng = createSeededRng(`${materializedState.seed}:booking:${String(bookingEpochMinute)}`);
      for (let i = N - 1; i > 0; i -= 1) {
        const j = rng.nextInt(0, i + 1);
        const tmp = perm[i] ?? 0;
        perm[i] = perm[j] ?? 0;
        perm[j] = tmp;
      }

      const spilled = new Uint32Array(packed.demands);
      const spilledOverflow = new Map<number, bigint>(packed.overflowDemands);
      const fPrevArr = new Float64Array(N);
      fPrevArr.fill(Number(WEIGHT_SCALE_BIGINT));

      let totalInitialOutside = 0n;
      let totalRecaptureAbandonment = 0n;
      let totalCapacityUnserved = 0n;
      let totalBooked = 0n;
      let roundsExecuted = 0;

      const reservationMap = new Map<
        string,
        { readonly cohortIdx: number; readonly offer: CandidateItineraryOffer; count: number }
      >();
      const scratchByPhysLegs = new Map<string, PackedCohortCandidateAlternative>();

      const getBottleneckDense = (denseIndices: readonly number[]): number => {
        let minS = Number.MAX_SAFE_INTEGER;
        for (let l = 0; l < denseIndices.length; l += 1) {
          const dIdx = denseIndices[l];
          const rem = dIdx !== undefined ? (liveSeats[dIdx] ?? 0) : 0;
          if (rem < minS) {
            minS = rem;
          }
        }
        return minS === Number.MAX_SAFE_INTEGER ? 0 : minS;
      };

      const getSpilledBig = (cIdx: number): bigint => {
        const raw = spilled[cIdx] ?? 0;
        if (raw === PACKED_DEMAND_OVERFLOW_SENTINEL) {
          return spilledOverflow.get(cIdx) ?? 0n;
        }
        return BigInt(raw);
      };

      const setSpilledBig = (cIdx: number, val: bigint): void => {
        if (val <= 0n) {
          spilled[cIdx] = 0;
          if (spilledOverflow.size > 0) {
            spilledOverflow.delete(cIdx);
          }
        } else if (val >= BigInt(PACKED_DEMAND_OVERFLOW_SENTINEL)) {
          spilled[cIdx] = PACKED_DEMAND_OVERFLOW_SENTINEL;
          spilledOverflow.set(cIdx, val);
        } else {
          spilled[cIdx] = Number(val);
          if (spilledOverflow.size > 0) {
            spilledOverflow.delete(cIdx);
          }
        }
      };

      for (let round = 1; round <= MAX_RECAPTURE_ROUNDS; round += 1) {
        let hasActiveWork = false;
        for (let i = 0; i < N; i += 1) {
          if ((spilled[i] ?? 0) > 0) {
            hasActiveWork = true;
            break;
          }
        }
        if (!hasActiveWork) {
          break;
        }

        roundsExecuted = round;
        const roundStartSeats = new Int32Array(liveSeats);
        let roundReservedPassengers = 0;

        for (let p = 0; p < N; p += 1) {
          const cIdx = perm[p] ?? 0;
          if ((spilled[cIdx] ?? 0) === 0) {
            continue;
          }
          const activeDemand = getSpilledBig(cIdx);
          if (activeDemand <= 0n) {
            continue;
          }

          const prevFNum = fPrevArr[cIdx] ?? 0;
          if (round > 1 && prevFNum === 0) {
            throw new Error(
              `Recapture invariant violation: packed cohort #${String(cIdx)} has Fprev=0 with positive spill=${activeDemand.toString()}`,
            );
          }

          const oIdx = packed.originIndices[cIdx] ?? 0;
          const dIdx = packed.destIndices[cIdx] ?? 0;
          const segSlot = packed.segAndSlots[cIdx] ?? 0;
          const segCode: 0 | 1 | 2 = segSlot < 84 ? 0 : segSlot < 168 ? 1 : 2;
          const offers = byOdCell.get(oIdx * A + dIdx);

          const openCandidates = enumerateOffersForPackedCohort({
            offers,
            segCode,
            utcAnchorMinuteNum: packed.utcAnchors[cIdx] ?? 0,
            minDepNum: packed.minDeps[cIdx] ?? 0,
            maxDepNum: packed.maxDeps[cIdx] ?? 0,
            roundStartSeats,
            scratchByPhysLegs,
          });

          if (openCandidates.length === 0) {
            if (round === 1) {
              totalInitialOutside += activeDemand;
              fPrevArr[cIdx] = 0;
            } else {
              totalCapacityUnserved += activeDemand;
            }
            setSpilledBig(cIdx, 0n);
            continue;
          }

          const nl = evaluateNestedLogit(openCandidates, logitParams);
          const fNew = nl.flyProbability;

          let retainedFlyers: bigint;
          if (round === 1) {
            if (fNew === 0n) {
              totalInitialOutside += activeDemand;
              fPrevArr[cIdx] = 0;
              setSpilledBig(cIdx, 0n);
              continue;
            }
            const flySplit = allocateLargestRemainder(activeDemand, [
              { id: '0_fly', weight: fNew },
              { id: '1_outside', weight: nl.outsideProbability },
            ]);
            retainedFlyers = flySplit[0]?.allocated ?? 0n;
            const outsideCount = flySplit[1]?.allocated ?? 0n;
            totalInitialOutside += outsideCount;
            fPrevArr[cIdx] = Number(fNew);
          } else {
            if (fNew === 0n) {
              totalRecaptureAbandonment += activeDemand;
              fPrevArr[cIdx] = 0;
              setSpilledBig(cIdx, 0n);
              continue;
            }
            const prevF = asWeightFixed(BigInt(Math.trunc(prevFNum)));
            const retention = computeConditionalRetentionWeight(fNew, prevF, activeDemand);
            const abandonWeight = WEIGHT_SCALE_BIGINT - retention;
            const retSplit = allocateLargestRemainder(activeDemand, [
              { id: '0_retain', weight: retention },
              { id: '1_abandon', weight: abandonWeight },
            ]);
            retainedFlyers = retSplit[0]?.allocated ?? 0n;
            const abandonCount = retSplit[1]?.allocated ?? 0n;
            totalRecaptureAbandonment += abandonCount;
            fPrevArr[cIdx] = Number(fNew);
          }

          if (retainedFlyers <= 0n) {
            setSpilledBig(cIdx, 0n);
            continue;
          }

          const groupSplit =
            nl.tieGroups.length === 1
              ? [{ allocated: retainedFlyers }]
              : allocateLargestRemainder(
                  retainedFlyers,
                  nl.tieGroups.map((grp) => ({
                    id: grp.id,
                    weight: grp.conditionalFlyWeight18,
                  })),
                );

          let nextSpill = 0n;

          for (let gIdx = 0; gIdx < nl.tieGroups.length; gIdx += 1) {
            const grp = nl.tieGroups[gIdx];
            const proposedGroupSeats = groupSplit[gIdx]?.allocated ?? 0n;
            if (!grp || proposedGroupSeats <= 0n) {
              continue;
            }

            let memberAllocations: {
              readonly alt: PackedCohortCandidateAlternative;
              readonly proposed: bigint;
            }[];

            if (grp.members.length === 1) {
              const single = grp.members[0];
              memberAllocations = single ? [{ alt: single, proposed: proposedGroupSeats }] : [];
            } else if (enableEqualCostCapacitySplit) {
              const memberCaps = grp.members.map((m) => ({
                alt: m,
                cap: getBottleneckDense(m.legOccDenseIndices),
              }));
              const totalCap = memberCaps.reduce((acc, row) => acc + row.cap, 0);
              if (totalCap <= 0) {
                nextSpill += proposedGroupSeats;
                continue;
              }
              const byCap = allocateLargestRemainder(
                proposedGroupSeats,
                memberCaps.map((row) => ({
                  id: row.alt.id,
                  weight: BigInt(row.cap),
                })),
              );
              memberAllocations = memberCaps.map((row, idx) => ({
                alt: row.alt,
                proposed: byCap[idx]?.allocated ?? 0n,
              }));
            } else {
              const equalSplit = allocateLargestRemainder(
                proposedGroupSeats,
                grp.members.map((m) => ({ id: m.id, weight: 1n })),
              );
              memberAllocations = grp.members.map((m, idx) => ({
                alt: m,
                proposed: equalSplit[idx]?.allocated ?? 0n,
              }));
            }

            for (const item of memberAllocations) {
              if (item.proposed <= 0n) {
                continue;
              }
              const bottleneck = getBottleneckDense(item.alt.legOccDenseIndices);
              const proposedNum =
                item.proposed > BigInt(Number.MAX_SAFE_INTEGER)
                  ? Number.MAX_SAFE_INTEGER
                  : Number(item.proposed);
              const accepted = Math.min(proposedNum, bottleneck);
              const rejected = item.proposed - BigInt(accepted);

              if (accepted > 0) {
                for (let l = 0; l < item.alt.legOccDenseIndices.length; l += 1) {
                  const denseIdx = item.alt.legOccDenseIndices[l];
                  if (denseIdx === undefined) continue;
                  const nextRem = (liveSeats[denseIdx] ?? 0) - accepted;
                  if (nextRem < 0) {
                    throw new Error(`Negative seat invariant violation on dense occurrence #${String(denseIdx)}`);
                  }
                  liveSeats[denseIdx] = nextRem;
                }

                const resKey = `${String(cIdx)}|${item.alt.id}`;
                const existingRes = reservationMap.get(resKey);
                if (existingRes) {
                  existingRes.count += accepted;
                } else {
                  reservationMap.set(resKey, {
                    cohortIdx: cIdx,
                    offer: item.alt.offer,
                    count: accepted,
                  });
                }

                totalBooked += BigInt(accepted);
                roundReservedPassengers += accepted;
              }

              nextSpill += rejected;
            }
          }

          setSpilledBig(cIdx, nextSpill);
        }

        if (roundReservedPassengers === 0) {
          break;
        }
      }

      for (let i = 0; i < N; i += 1) {
        if ((spilled[i] ?? 0) > 0) {
          totalCapacityUnserved += getSpilledBig(i);
        }
      }

      const fiveBucketSum =
        packed.unreachableDemand +
        totalInitialOutside +
        totalRecaptureAbandonment +
        totalCapacityUnserved +
        totalBooked;
      if (fiveBucketSum !== packed.totalPotentialDemand) {
        throw new Error(
          `Packed 5-bucket demand conservation failed: ${fiveBucketSum.toString()} !== ${packed.totalPotentialDemand.toString()}`,
        );
      }

      // Pack sorted reservations into compact parallel arrays so `reservationMap` (~250 MB on Tier L) is freed immediately!
      const sortedEntries = [...reservationMap.values()].sort((a, b) =>
        a.cohortIdx !== b.cohortIdx
          ? a.cohortIdx - b.cohortIdx
          : compareCodepoint(a.offer.id, b.offer.id),
      );
      reservationMap.clear();

      const resLen = sortedEntries.length;
      const resCohortIndices = new Uint32Array(resLen);
      const resCounts = new Uint32Array(resLen);
      const resOffers = new Array<CandidateItineraryOffer>(resLen);
      for (let r = 0; r < resLen; r += 1) {
        const entry = sortedEntries[r];
        if (!entry) continue;
        resCohortIndices[r] = entry.cohortIdx;
        resCounts[r] = entry.count;
        resOffers[r] = entry.offer;
      }

      stopRecapture?.();
      return {
        resLen,
        resCohortIndices,
        resCounts,
        resOffers,
        originIndices: packed.originIndices,
        destIndices: packed.destIndices,
        segAndSlots: packed.segAndSlots,
        localWeeks: packed.localWeeks,
        nextWatermarkMinute: packed.nextWatermarkMinute,
        generatedCohortCount: N,
        roundsExecuted,
        liveSeats,
        totals: {
          potentialDemand: packed.totalPotentialDemand,
          unreachable: packed.unreachableDemand,
          initialOutside: totalInitialOutside,
          recaptureAbandonment: totalRecaptureAbandonment,
          capacityUnserved: totalCapacityUnserved,
          booked: totalBooked,
        },
      };
    })();

    const stopManifests = profiler?.startStage('manifestCreation');
    const nextOccurrences: Record<string, ScheduledLegState> = { ...materializedState.occurrences };
    const newlyBookedRotations = new Set<string>();

    for (let i = 0; i < poolOccIds.length; i += 1) {
      const occId = poolOccIds[i];
      if (!occId) continue;
      const prevOcc = nextOccurrences[occId];
      if (!prevOcc) continue;
      const finalRemaining = recaptureOut.liveSeats[i] ?? 0;
      const newReserved = prevOcc.capacity - finalRemaining;
      if (newReserved < prevOcc.reservedSeats || newReserved > prevOcc.capacity) {
        throw new Error(`Invalid seat reservation update on "${occId}"`);
      }
      if (newReserved > prevOcc.reservedSeats) {
        nextOccurrences[occId] = {
          ...prevOcc,
          reservedSeats: newReserved,
          frozen: true,
        };
        newlyBookedRotations.add(
          `${prevOcc.aircraftId}|${prevOcc.revisionId}|${prevOcc.rotationId}|${String(prevOcc.absoluteRotationStartWeek)}`,
        );
      }
    }

    if (newlyBookedRotations.size > 0) {
      for (const [occId, occ] of Object.entries(nextOccurrences)) {
        if (occ.frozen) continue;
        const rotKey = `${occ.aircraftId}|${occ.revisionId}|${occ.rotationId}|${String(occ.absoluteRotationStartWeek)}`;
        if (newlyBookedRotations.has(rotKey)) {
          nextOccurrences[occId] = { ...occ, frozen: true };
        }
      }
    }

    const nextBookings: Record<string, BookingManifestState> = { ...materializedState.bookings };
    const newBookings: BookingManifestState[] = [];
    const sortedAirports = catalog.sortedAirports;
    let lastCachedCohortIdx = -1;
    let lastCachedCohortId: CohortId | null = null;
    let lastCachedSegment: PassengerSegment = 'leisure';

    // Share immutable `PassengerItineraryState` & `prorateInputs` across all cohorts booking the same offer!
    const offerTemplateCache = new Map<
      CandidateItineraryOffer,
      {
        readonly itinerary: ReturnType<typeof toPassengerItineraryState>;
        readonly prorateInputs: readonly {
          readonly occurrenceId: OccurrenceId;
          readonly standaloneFareCents: bigint;
          readonly distanceMeters: ReturnType<CatalogIndex['getPairDistanceMeters']>;
        }[];
      }
    >();

    for (let r = 0; r < recaptureOut.resLen; r += 1) {
      const cIdx = recaptureOut.resCohortIndices[r] ?? 0;
      const paxCount = recaptureOut.resCounts[r] ?? 0;
      const offer = recaptureOut.resOffers[r];
      if (!offer || paxCount <= 0) continue;

      let cohortId: CohortId;
      let segment: PassengerSegment;
      if (cIdx === lastCachedCohortIdx && lastCachedCohortId !== null) {
        cohortId = lastCachedCohortId;
        segment = lastCachedSegment;
      } else {
        const oIdx = recaptureOut.originIndices[cIdx] ?? 0;
        const dIdx = recaptureOut.destIndices[cIdx] ?? 0;
        const origApt = sortedAirports[oIdx];
        const destApt = sortedAirports[dIdx];
        if (!origApt || !destApt) continue;
        const segSlot = recaptureOut.segAndSlots[cIdx] ?? 0;
        const segCode = segSlot < 84 ? 0 : segSlot < 168 ? 1 : 2;
        const slotIdx = segSlot - segCode * 84;
        segment = decodeSegmentCode(segCode);
        const winIdx = slotIdx >>> 1;
        const anchorIdx = (slotIdx & 1) as 0 | 1;
        cohortId = deriveCohortId({
          originId: origApt.id,
          destinationId: destApt.id,
          segment,
          localWeekIndex: recaptureOut.localWeeks[cIdx] ?? 0,
          windowIndex: winIdx,
          anchorIndex: anchorIdx,
        });
        lastCachedCohortIdx = cIdx;
        lastCachedCohortId = cohortId;
        lastCachedSegment = segment;
      }

      let tpl = offerTemplateCache.get(offer);
      if (!tpl) {
        const prorateInputs = offer.legOccurrenceIds.map((occId, idx) => {
          const occ = nextOccurrences[occId];
          const svcId = offer.legServiceIds[idx];
          const svc = svcId ? materializedState.services[svcId] : undefined;
          if (!occ || !svc) {
            throw new Error(`Missing occurrence "${occId}" or service for revenue proration`);
          }
          return {
            occurrenceId: occId,
            standaloneFareCents: svc.fareCents,
            distanceMeters: catalog.getPairDistanceMeters(occ.originId, occ.destinationId),
          };
        });
        tpl = {
          itinerary: toPassengerItineraryState(offer),
          prorateInputs,
        };
        offerTemplateCache.set(offer, tpl);
      }

      const legRevenueCents = computeLockedItineraryLegRevenuesCents({
        totalFareCents: offer.totalFareCents,
        passengerCount: paxCount,
        legs: tpl.prorateInputs,
        ticketUnits: offer.ticketUnits,
      });

      const bookingId = deriveBookingId(bookingEpochMinute, cohortId, offer.id);
      if (nextBookings[bookingId] !== undefined) {
        throw new Error(
          `Duplicate bookingId "${bookingId}" generated in epoch ${String(bookingEpochMinute)}`,
        );
      }

      const manifest: BookingManifestState = {
        id: bookingId,
        cohortId,
        itinerary: tpl.itinerary,
        passengerCount: paxCount,
        segment,
        legRevenueCents,
        settledLegOccurrenceIds: EMPTY_SETTLED_LEGS,
        status: 'booked',
      };

      nextBookings[bookingId] = manifest;
      newBookings.push(manifest);
    }
    stopManifests?.();
    profiler?.recordCounter?.('newBookings', newBookings.length);

    const nextState: WorldState = {
      ...materializedState,
      ...(onlyOdKeys ? { fleet: state.fleet } : {}),
      cohortGenerationWatermarkMinute: recaptureOut.nextWatermarkMinute,
      occurrences: nextOccurrences,
      bookings: nextBookings,
    };

    return {
      state: nextState,
      newBookings,
      summary: {
        bookingEpochMinute,
        roundsExecuted: recaptureOut.roundsExecuted,
        generatedCohortCount: recaptureOut.generatedCohortCount,
        newBookingsCount: newBookings.length,
        totals: recaptureOut.totals,
      },
    };
  }

  const stopCohorts = profiler?.startStage('cohortGeneration');
  const generated = generateCohortsForBookingEpoch({
    catalog,
    bookingEpochMinute,
    cohortGenerationWatermarkMinute: materializedState.cohortGenerationWatermarkMinute,
    reachableOdPairKeys: scopedReachableOdKeys,
    ...(!onlyOdKeys && pool.reachableOdIndices ? { reachableOdIndices: pool.reachableOdIndices } : {}),
    ...(onlyOdKeys ? { onlyOdKeys } : {}),
    ...(params.minOdWeeklyDemandThreshold !== undefined
      ? { minOdWeeklyDemandThreshold: params.minOdWeeklyDemandThreshold }
      : {}),
  });
  stopCohorts?.();
  profiler?.recordCounter?.('generatedCohorts', generated.cohorts.length);
  profiler?.recordCounter?.('reachableOdPairs', scopedReachableOdKeys.size);

  const initialLegCapacities = new Map<OccurrenceId, number>();
  for (const occ of Object.values(materializedState.occurrences)) {
    if (occ.departureMinute >= bookingEpochMinute) {
      initialLegCapacities.set(occ.id, Math.max(0, occ.capacity - occ.reservedSeats));
    }
  }

  interface WorldRecaptureAlt extends RecaptureAlternativeSpec {
    readonly offer: CandidateItineraryOffer;
    readonly segment: PassengerSegment;
  }

  const cohortById = new Map<CohortId, DemandCohort>();
  const cohortSpecs: RecaptureCohortSpec<WorldRecaptureAlt>[] = generated.cohorts.map((cohort) => {
    cohortById.set(cohort.id, cohort);
    return {
      cohortId: cohort.id,
      potentialDemand: cohort.potentialTravelers,
      enumerateCandidates: (roundStartRem) => {
        const scored = enumerateCohortCandidates({
          cohort,
          pool,
          remainingSeatsAtRoundStart: roundStartRem,
          catalog,
        });
        return scored.map(
          (item): WorldRecaptureAlt => ({
            id: item.offer.id,
            nestOwnerAirlineId: item.offer.nestOwnerAirlineId,
            generalizedCost: item.generalizedCost,
            legOccurrenceIds: item.offer.legOccurrenceIds,
            offer: item.offer,
            segment: cohort.segment,
          }),
        );
      },
    };
  });

  const stopRecapture = profiler?.startStage('recaptureAllocation');
  const allocation = allocateCohortDemandRounds<WorldRecaptureAlt>({
    cohorts: cohortSpecs,
    initialLegCapacities,
    seed: materializedState.seed,
    bookingEpochMinute,
    ...(params.nestedLogitParams ? { nestedLogitParams: params.nestedLogitParams } : {}),
    unreachableDemand: generated.unreachableDemand,
    ...(params.enableEqualCostCapacitySplit !== undefined
      ? { enableEqualCostCapacitySplit: params.enableEqualCostCapacitySplit }
      : {}),
  });
  stopRecapture?.();

  const stopManifests = profiler?.startStage('manifestCreation');

  // Update reservedSeats and freeze booked occurrences + their sibling rotation legs for physical continuity!
  const nextOccurrences: Record<string, ScheduledLegState> = { ...materializedState.occurrences };
  const newlyBookedRotations = new Set<string>();

  for (const [occId, finalRemaining] of allocation.remainingSeatsByOccurrence.entries()) {
    const prevOcc = nextOccurrences[occId];
    if (!prevOcc) continue;
    const newReserved = prevOcc.capacity - finalRemaining;
    if (newReserved < prevOcc.reservedSeats || newReserved > prevOcc.capacity) {
      throw new Error(`Invalid seat reservation update on "${occId}"`);
    }
    if (newReserved > prevOcc.reservedSeats) {
      nextOccurrences[occId] = {
        ...prevOcc,
        reservedSeats: newReserved,
        frozen: true,
      };
      newlyBookedRotations.add(
        `${prevOcc.aircraftId}|${prevOcc.revisionId}|${prevOcc.rotationId}|${String(prevOcc.absoluteRotationStartWeek)}`,
      );
    }
  }

  // Freeze all legs belonging to any newly booked rotation instance so aircraft continuity is preserved.
  if (newlyBookedRotations.size > 0) {
    for (const [occId, occ] of Object.entries(nextOccurrences)) {
      if (occ.frozen) continue;
      const rotKey = `${occ.aircraftId}|${occ.revisionId}|${occ.rotationId}|${String(occ.absoluteRotationStartWeek)}`;
      if (newlyBookedRotations.has(rotKey)) {
        nextOccurrences[occId] = { ...occ, frozen: true };
      }
    }
  }

  // Create aggregate BookingManifestState records with locked per-leg revenue splits.
  const nextBookings: Record<string, BookingManifestState> = { ...materializedState.bookings };
  const newBookings: BookingManifestState[] = [];

  for (const res of allocation.reservations) {
    const cohort = cohortById.get(res.cohortId);
    if (!cohort) continue;

    const offer = res.alternative.offer;
    const prorateInputs = offer.legOccurrenceIds.map((occId, idx) => {
      const occ = nextOccurrences[occId];
      const svcId = offer.legServiceIds[idx];
      const svc = svcId ? materializedState.services[svcId] : undefined;
      if (!occ || !svc) {
        throw new Error(`Missing occurrence "${occId}" or service for revenue proration`);
      }
      return {
        occurrenceId: occId,
        standaloneFareCents: svc.fareCents,
        distanceMeters: catalog.getPairDistanceMeters(occ.originId, occ.destinationId),
      };
    });

    const legRevenueCents = computeLockedItineraryLegRevenuesCents({
      totalFareCents: offer.totalFareCents,
      passengerCount: res.passengerCount,
      legs: prorateInputs,
      ticketUnits: offer.ticketUnits,
    });

    const bookingId = deriveBookingId(bookingEpochMinute, res.cohortId, offer.id);
    if (nextBookings[bookingId] !== undefined) {
      throw new Error(`Duplicate bookingId "${bookingId}" generated in epoch ${String(bookingEpochMinute)}`);
    }

    const manifest: BookingManifestState = {
      id: bookingId,
      cohortId: res.cohortId,
      itinerary: toPassengerItineraryState(offer),
      passengerCount: res.passengerCount,
      segment: cohort.segment,
      legRevenueCents,
      settledLegOccurrenceIds: [],
      status: 'booked',
    };

    nextBookings[bookingId] = manifest;
    newBookings.push(manifest);
  }
  stopManifests?.();
  profiler?.recordCounter?.('newBookings', newBookings.length);

  const nextState: WorldState = {
    ...materializedState,
    ...(onlyOdKeys ? { fleet: state.fleet } : {}),
    cohortGenerationWatermarkMinute: generated.nextWatermarkMinute,
    occurrences: nextOccurrences,
    bookings: nextBookings,
  };

  return {
    state: nextState,
    newBookings,
    summary: {
      bookingEpochMinute,
      roundsExecuted: allocation.roundsExecuted,
      generatedCohortCount: generated.cohorts.length,
      newBookingsCount: newBookings.length,
      totals: allocation.totals,
    },
  };
}
