import {
  CABIN_CLASS4_ORDER,
  MINUTES_PER_WEEK,
  WEIGHT_SCALE_BIGINT,
  allocateLargestRemainder,
  asBookingId,
  asCohortId,
  asWeightFixed,
  compareCodepoint,
  computeCabinReferenceFareBigInt,
  createSeededRng,
  divRoundHalfAwayFromZero,
  floorDiv,
  resolveEffectiveCabinClass4Capacities,
  type AircraftId,
  type AirlineId,
  type BookingId,
  type CabinClass4,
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
  getOrGrowArenaTypedArray,
  type DemandCohort,
} from '../demand/index.js';
import { refreshMaterializedOccurrences } from '../fleet/commands.js';
import { getOccurrencesForAircraft } from '../fleet/schedule.js';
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
  MAX_CANDIDATES_PER_COHORT,
  buildEpochItineraryPool,
  enumerateCohortCandidates,
  getOrBuildCachedEpochItineraryPool,
  toPassengerItineraryState,
  type CandidateItineraryOffer,
} from './candidates.js';
import {
  DEFAULT_NESTED_LOGIT_PARAMS,
  evaluateNestedLogit,
  type NestedLogitAlternative,
  type NestedLogitParams,
} from './nestedLogit.js';
import {
  ROUND_OUTCOME_EMPTY,
  ROUND_OUTCOME_INVARIANT_ERROR,
  ROUND_OUTCOME_SINGLE_OFFER,
  ROUND_OUTCOME_ZERO_FLY,
  ROUND_OUTCOME_ZERO_RETAINED,
  RecaptureSliceScratchWorkspace,
  clearPackedEpochPoolCache,
  evaluateRecaptureRoundSlice,
  getOrPackEpochPoolBuffers,
  serializeNestedLogitParams,
  type ParallelEpochExecutor,
  type RoundSliceEvaluationResult,
  type SharedRoundOutputBuffers,
} from './parallelKernel.js';
import { computeLockedItineraryLegRevenuesCents, type ProrateLegInput } from './revenue.js';

export const MAX_RECAPTURE_ROUNDS = 5;
const ROUND_BATCH_SIZE = 262_144;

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

export function deriveCoalescedBookingId(
  bookingEpochMinute: SimMinute,
  itineraryId: string,
): BookingId {
  const digest = sha256Hex(`${String(bookingEpochMinute)}|coalesced|${itineraryId}`).slice(0, 24);
  return asBookingId(`bkg:e${String(bookingEpochMinute)}:c:${digest}`);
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
interface ServiceUnitGraphIndex {
  readonly outNeighbors: ReadonlyMap<string, ReadonlySet<string>>;
  readonly inNeighbors: ReadonlyMap<string, ReadonlySet<string>>;
  readonly serviceIdsByUnitPair: ReadonlyMap<string, readonly string[]>;
}

const serviceUnitGraphCache = new WeakMap<
  WorldState['services'],
  WeakMap<WorldState['throughServices'], ServiceUnitGraphIndex>
>();

function getServiceUnitGraphIndex(
  services: WorldState['services'],
  throughServices: WorldState['throughServices'],
): ServiceUnitGraphIndex {
  let byTs = serviceUnitGraphCache.get(services);
  const hit = byTs?.get(throughServices);
  if (hit) {
    return hit;
  }

  const outNeighbors = new Map<string, Set<string>>();
  const inNeighbors = new Map<string, Set<string>>();
  const svcSetsByPair = new Map<string, Set<string>>();

  const recordUnitEdge = (orig: string, dest: string, legServiceIds: readonly string[]): void => {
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

    const pairKey = `${orig}:${dest}`;
    let set = svcSetsByPair.get(pairKey);
    if (!set) {
      set = new Set<string>();
      svcSetsByPair.set(pairKey, set);
    }
    for (const svcId of legServiceIds) {
      set.add(svcId);
    }
  };

  for (const svc of Object.values(services)) {
    recordUnitEdge(svc.originId, svc.destinationId, [svc.id]);
  }
  for (const ts of Object.values(throughServices)) {
    const firstSvc = services[ts.legServiceIds[0] ?? ''];
    const lastSvc = services[ts.legServiceIds[ts.legServiceIds.length - 1] ?? ''];
    if (firstSvc && lastSvc) {
      recordUnitEdge(firstSvc.originId, lastSvc.destinationId, ts.legServiceIds);
    }
  }

  const serviceIdsByUnitPair = new Map<string, readonly string[]>();
  for (const [pairKey, set] of svcSetsByPair.entries()) {
    serviceIdsByUnitPair.set(pairKey, [...set]);
  }

  const built: ServiceUnitGraphIndex = {
    outNeighbors,
    inNeighbors,
    serviceIdsByUnitPair,
  };
  if (!byTs) {
    byTs = new WeakMap<WorldState['throughServices'], ServiceUnitGraphIndex>();
    serviceUnitGraphCache.set(services, byTs);
  }
  byTs.set(throughServices, built);
  return built;
}

const aircraftIdsByServiceCache = new WeakMap<
  WorldState['schedules'],
  ReadonlyMap<string, readonly AircraftId[]>
>();

function getAircraftIdsByService(
  schedules: WorldState['schedules'],
): ReadonlyMap<string, readonly AircraftId[]> {
  const hit = aircraftIdsByServiceCache.get(schedules);
  if (hit) {
    return hit;
  }
  const sets = new Map<string, Set<AircraftId>>();
  for (const [acIdStr, sched] of Object.entries(schedules)) {
    const acId = acIdStr as AircraftId;
    const revs = [
      ...(sched.activeRevision ? [sched.activeRevision] : []),
      ...sched.pendingRevisions,
    ];
    for (const rev of revs) {
      for (const rot of rev.rotations) {
        for (const leg of rot.legs) {
          let set = sets.get(leg.serviceId);
          if (!set) {
            set = new Set<AircraftId>();
            sets.set(leg.serviceId, set);
          }
          set.add(acId);
        }
      }
    }
  }
  const built = new Map<string, readonly AircraftId[]>();
  for (const [svcId, set] of sets.entries()) {
    built.set(svcId, [...set]);
  }
  aircraftIdsByServiceCache.set(schedules, built);
  return built;
}

const occurrencesByServiceCache = new WeakMap<
  WorldState['occurrences'],
  ReadonlyMap<string, readonly ScheduledLegState[]>
>();

function getOccurrencesByService(
  occurrences: WorldState['occurrences'],
): ReadonlyMap<string, readonly ScheduledLegState[]> {
  const hit = occurrencesByServiceCache.get(occurrences);
  if (hit) {
    return hit;
  }
  const map = new Map<string, ScheduledLegState[]>();
  for (const occ of Object.values(occurrences)) {
    let list = map.get(occ.serviceId);
    if (!list) {
      list = [];
      map.set(occ.serviceId, list);
    }
    list.push(occ);
  }
  occurrencesByServiceCache.set(occurrences, map);
  return map;
}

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
  /**
   * When `true`, caller guarantees `state.occurrences` already has uncommitted occurrences materialized
   * across the booking epoch search horizon, allowing `allocateBookingEpoch` to skip re-materialization.
   */
  readonly preMaterialized?: boolean;
  /**
   * Optional lazy per-aircraft materializer on `state` when `preMaterialized` is `true`, avoiding
   * upfront materialization of thousands of untouched unrelated aircraft across the world.
   */
  readonly lazyAircraftOccurrences?: (aircraftId: AircraftId) => readonly ScheduledLegState[];
  /**
   * Optional delta descriptor when `state` is a localized candidate mutation over a pre-materialized
   * baseline state (`state.occurrences === baselineMaterialized.occurrences`), avoiding O(|World|)
   * re-indexing of unchanged services, schedules, and occurrences at Tier M / Tier L.
   */
  readonly preMaterializedDelta?: {
    readonly baseServices: WorldState['services'];
    readonly baseThroughServices: WorldState['throughServices'];
    readonly baseSchedules: WorldState['schedules'];
    readonly changedServiceIds: ReadonlySet<string>;
    readonly changedThroughServiceIds: ReadonlySet<string>;
    readonly changedAircraftIds: ReadonlySet<AircraftId>;
    readonly occurrenceOverridesByAircraft: ReadonlyMap<AircraftId, readonly ScheduledLegState[]>;
  };
  /** Defaults to `true` for full-epoch allocations and `false` for `onlyOdKeys` isolated forecasts. */
  readonly useItineraryPoolCache?: boolean;
  /** Optional sparse weekly OD demand threshold (default `0` = 100% lossless). */
  readonly minOdWeeklyDemandThreshold?: number;
  /** Defaults to `true` (flat `TypedArray` cohort allocator); `false` uses object-based reference path. */
  readonly usePackedCohortAllocator?: boolean;
  /**
   * When `true` (or `state.settings.coalesceEpochManifests === true`), coalesces accepted bookings
   * into at most one `BookingManifestState` per active `(bookingEpochMinute, itineraryId)`,
   * summing `passengerCount` and exact per-cohort largest-remainder `legRevenueCents[k]`.
   */
  readonly coalesceEpochManifests?: boolean;
  /** Optional multi-worker `SharedArrayBuffer` round evaluator (`ARCHITECTURE.md` §3 & §7). */
  readonly parallelExecutor?: ParallelEpochExecutor;
  /** Booking epoch duration in UTC minutes (`10_080` weekly default, `360` for real-time 6h waves). */
  readonly epochDurationMinutes?: number;
  /** Optional wall-clock-free dependency-inverted stage profiler (`ARCHITECTURE.md` §7). */
  readonly profiler?: SimulationProfiler;
}): AllocateBookingEpochResult {
  const { state, catalog, bookingEpochMinute, onlyOdKeys, profiler } = params;
  const allowTransfers = params.allowTransfers ?? true;
  const preMaterialized = params.preMaterialized ?? false;
  const usePoolCache = params.useItineraryPoolCache ?? !onlyOdKeys;
  const usePackedAllocator = params.usePackedCohortAllocator ?? true;
  const coalesceManifests =
    params.coalesceEpochManifests ?? Boolean(state.settings.coalesceEpochManifests);
  const parallelExecutor = params.parallelExecutor;
  const epochDurationMinutes = params.epochDurationMinutes ?? MINUTES_PER_WEEK;

  if (
    !Number.isSafeInteger(epochDurationMinutes) ||
    epochDurationMinutes <= 0 ||
    MINUTES_PER_WEEK % epochDurationMinutes !== 0
  ) {
    throw new RangeError(
      `epochDurationMinutes (${String(epochDurationMinutes)}) must be a positive divisor of ${String(MINUTES_PER_WEEK)}`,
    );
  }
  if (bookingEpochMinute % epochDurationMinutes !== 0) {
    throw new RangeError(
      `bookingEpochMinute (${String(bookingEpochMinute)}) must be aligned to epochDurationMinutes (${String(epochDurationMinutes)})`,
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

  // Max UTC anchor in epoch E is < E + epochDurationMinutes + maxDisp; max departure is + maxDisp beyond anchor.
  const maxDepartureSearchMinute =
    Number(bookingEpochMinute) + epochDurationMinutes + 2 * maxDisp;
  const horizonDurationMinutes =
    epochDurationMinutes < MINUTES_PER_WEEK
      ? Math.max(4_320, epochDurationMinutes + 2 * maxDisp + MAX_THROUGH_ELAPSED_MINUTES)
      : MINUTES_PER_WEEK + 2 * maxDisp + MAX_THROUGH_ELAPSED_MINUTES + MINUTES_PER_WEEK;

  // When `onlyOdKeys` is supplied (isolated forecast / AI candidate evaluation), restrict
  // materialization strictly to aircraft operating at least one unit that serves `onlyOdKeys`
  // directly (0-transfer) OR bridges `(O -> X)` + `(X -> D)` for some `(O:D)` in `onlyOdKeys`.
  let stateForMaterialization = state;
  if (onlyOdKeys) {
    const delta = params.preMaterializedDelta;
    const unitGraph = delta
      ? getServiceUnitGraphIndex(delta.baseServices, delta.baseThroughServices)
      : getServiceUnitGraphIndex(state.services, state.throughServices);

    // Layer any 0..4 candidate-added/updated service unit edges on top of the cached base graph.
    let extraOut: Map<string, Set<string>> | null = null;
    let extraIn: Map<string, Set<string>> | null = null;
    let extraSvcByPair: Map<string, string[]> | null = null;
    if (
      delta &&
      (delta.changedServiceIds.size > 0 || delta.changedThroughServiceIds.size > 0)
    ) {
      extraOut = new Map<string, Set<string>>();
      extraIn = new Map<string, Set<string>>();
      extraSvcByPair = new Map<string, string[]>();
      const addExtra = (orig: string, dest: string, legServiceIds: readonly string[]): void => {
        let outs = extraOut?.get(orig);
        if (!outs && extraOut) {
          outs = new Set<string>();
          extraOut.set(orig, outs);
        }
        outs?.add(dest);
        let ins = extraIn?.get(dest);
        if (!ins && extraIn) {
          ins = new Set<string>();
          extraIn.set(dest, ins);
        }
        ins?.add(orig);
        const pk = `${orig}:${dest}`;
        let svcs = extraSvcByPair?.get(pk);
        if (!svcs && extraSvcByPair) {
          svcs = [];
          extraSvcByPair.set(pk, svcs);
        }
        svcs?.push(...legServiceIds);
      };
      for (const svcId of delta.changedServiceIds) {
        const svc = state.services[svcId];
        if (svc) addExtra(svc.originId, svc.destinationId, [svc.id]);
      }
      for (const tsId of delta.changedThroughServiceIds) {
        const ts = state.throughServices[tsId];
        if (!ts) continue;
        const f = state.services[ts.legServiceIds[0] ?? ''];
        const l = state.services[ts.legServiceIds[ts.legServiceIds.length - 1] ?? ''];
        if (f && l) addExtra(f.originId, l.destinationId, ts.legServiceIds);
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
      const baseOuts = unitGraph.outNeighbors.get(orig);
      const extOuts = extraOut?.get(orig);
      const baseIns = unitGraph.inNeighbors.get(dest);
      const extIns = extraIn?.get(dest);
      if (!baseOuts && !extOuts) continue;
      if (!baseIns && !extIns) continue;
      const hasIn = (hub: string): boolean =>
        Boolean(baseIns?.has(hub)) || Boolean(extIns?.has(hub));
      if (baseOuts) {
        for (const hub of baseOuts) {
          if (hub !== orig && hub !== dest && hasIn(hub)) {
            relevantUnitPairs.add(`${orig}:${hub}`);
            relevantUnitPairs.add(`${hub}:${dest}`);
          }
        }
      }
      if (extOuts) {
        for (const hub of extOuts) {
          if (hub !== orig && hub !== dest && hasIn(hub)) {
            relevantUnitPairs.add(`${orig}:${hub}`);
            relevantUnitPairs.add(`${hub}:${dest}`);
          }
        }
      }
    }

    const relevantServiceIds = new Set<string>();
    for (const pairKey of relevantUnitPairs) {
      const svcIds = unitGraph.serviceIdsByUnitPair.get(pairKey);
      if (svcIds) {
        for (const svcId of svcIds) {
          relevantServiceIds.add(svcId);
        }
      }
      const extSvcs = extraSvcByPair?.get(pairKey);
      if (extSvcs) {
        for (const svcId of extSvcs) {
          relevantServiceIds.add(svcId);
        }
      }
    }

    const acByService = getAircraftIdsByService(delta ? delta.baseSchedules : state.schedules);
    const relevantFleet: Record<string, (typeof state.fleet)[string]> = {};
    for (const svcId of relevantServiceIds) {
      const acIds = acByService.get(svcId);
      if (!acIds) continue;
      for (const acId of acIds) {
        if (delta?.changedAircraftIds.has(acId)) continue;
        const ac = state.fleet[acId];
        if (ac && ac.lifecycle !== 'sold') {
          relevantFleet[acId] = ac;
        }
      }
    }
    if (delta && delta.changedAircraftIds.size > 0) {
      for (const acId of delta.changedAircraftIds) {
        const ac = state.fleet[acId];
        if (!ac || ac.lifecycle === 'sold') continue;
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
    }

    const overrides = delta?.occurrenceOverridesByAircraft;
    const lazyAcOccs = params.lazyAircraftOccurrences;
    const relevantOccurrences: Record<string, ScheduledLegState> = {};
    for (const acIdStr of Object.keys(relevantFleet)) {
      const acId = acIdStr as AircraftId;
      const list =
        overrides?.get(acId) ??
        (lazyAcOccs ? lazyAcOccs(acId) : getOccurrencesForAircraft(state.occurrences, acId));
      for (const occ of list) {
        relevantOccurrences[occ.id] = occ;
      }
    }
    const occByService = getOccurrencesByService(state.occurrences);
    for (const svcId of relevantServiceIds) {
      const list = occByService.get(svcId);
      if (list) {
        for (const occ of list) {
          if (overrides?.has(occ.aircraftId)) continue;
          relevantOccurrences[occ.id] = occ;
        }
      }
    }
    if (overrides && overrides.size > 0) {
      for (const list of overrides.values()) {
        for (const occ of list) {
          if (relevantServiceIds.has(occ.serviceId)) {
            relevantOccurrences[occ.id] = occ;
          }
        }
      }
    }

    stateForMaterialization = {
      ...state,
      fleet: relevantFleet,
      occurrences: relevantOccurrences,
    };
  }

  const stopMat = profiler?.startStage('occurrenceMaterialization');
  const materializedState = preMaterialized
    ? stateForMaterialization
    : refreshMaterializedOccurrences({
        state: stateForMaterialization,
        catalog,
        nextBoundaryMinute: bookingEpochMinute,
        horizonDurationMinutes,
      });
  stopMat?.();

  const stopPool = profiler?.startStage('itineraryPoolBuild');
  // Full-epoch simulation ticks on large catalogs (> 250 airports, no `onlyOdKeys`) advance monotonically
  // by bookingEpochMinute so prior-week pools can never hit again; skipping pool cache retention avoids
  // both O(|occurrences|) hash-key string assembly and cross-step heap retention.
  const effectiveUsePoolCache = usePoolCache && (Boolean(onlyOdKeys) || catalog.airportCount <= 250);
  const poolRes = effectiveUsePoolCache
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

  const resolveStandaloneFareForOffer = (
    svc: WorldState['services'][string],
    cabinClass: CabinClass4 | undefined,
  ): bigint => {
    if (cabinClass !== undefined && svc.cabinFaresCents !== undefined) {
      return (
        svc.cabinFaresCents[cabinClass] ??
        (cabinClass === 'economy'
          ? svc.fareCents
          : computeCabinReferenceFareBigInt(svc.fareCents, cabinClass))
      );
    }
    return svc.fareCents;
  };

  const computeInitialSlotRemaining = (
    seatSlots: NonNullable<typeof pool.poolSeatSlots>,
  ): Int32Array => {
    const out = new Int32Array(seatSlots.length);
    const cabinRemByOcc = new Map<OccurrenceId, Record<CabinClass4, number>>();
    for (let i = 0; i < seatSlots.length; i += 1) {
      const slot = seatSlots[i];
      if (!slot) continue;
      const occ = materializedState.occurrences[slot.occurrenceId];
      if (!occ) {
        out[i] = 0;
        continue;
      }
      if (slot.cabinClass === undefined) {
        out[i] = Math.max(0, occ.capacity - occ.reservedSeats);
        continue;
      }
      let remRecord = cabinRemByOcc.get(slot.occurrenceId);
      if (!remRecord) {
        const ac = materializedState.fleet[occ.aircraftId];
        const acType = ac ? catalog.aircraftTypes.get(ac.typeId) : undefined;
        const caps =
          ac && acType
            ? resolveEffectiveCabinClass4Capacities(acType, ac.cabinConfig, occ.capacity)
            : { economy: occ.capacity, premiumEconomy: 0, business: 0, first: 0 };
        const totalRem = Math.max(0, occ.capacity - occ.reservedSeats);
        remRecord = {
          economy: Math.max(0, caps.economy - (occ.reservedSeatsByCabin?.economy ?? 0)),
          premiumEconomy: Math.max(
            0,
            caps.premiumEconomy - (occ.reservedSeatsByCabin?.premiumEconomy ?? 0),
          ),
          business: Math.max(0, caps.business - (occ.reservedSeatsByCabin?.business ?? 0)),
          first: Math.max(0, caps.first - (occ.reservedSeatsByCabin?.first ?? 0)),
        };
        let excess =
          remRecord.economy + remRecord.premiumEconomy + remRecord.business + remRecord.first - totalRem;
        if (excess > 0) {
          for (const cabin of CABIN_CLASS4_ORDER) {
            if (excess <= 0) break;
            const take = Math.min(remRecord[cabin], excess);
            remRecord[cabin] -= take;
            excess -= take;
          }
        }
        cabinRemByOcc.set(slot.occurrenceId, remRecord);
      }
      out[i] = remRecord[slot.cabinClass];
    }
    return out;
  };

  if (usePackedAllocator && pool.byOdCell && pool.poolOccurrenceIds) {
    const scopedKeysForPacked = onlyOdKeys
      ? new Set([...pool.reachableOdPairKeys].filter((k) => onlyOdKeys.has(k)))
      : undefined;
    const poolOccIds = pool.poolOccurrenceIds;
    const poolSeatSlots = pool.poolSeatSlots;
    const EMPTY_SETTLED_LEGS: readonly OccurrenceId[] = [];
    const useSharedMem = Boolean(
      parallelExecutor && parallelExecutor.useSharedMemory && parallelExecutor.workerCount > 1,
    );
    const packedPool = getOrPackEpochPoolBuffers(pool, catalog.airportCount, useSharedMem);
    const poolShared = packedPool.shared;
    const offersByGlobalIdx = packedPool.offersByGlobalIdx;
    const totalOffers = poolShared.totalOffers;

    // Fast proration metadata for coalesced mode (`0` = 1-leg nonstop, `1` = 1+1 self-transfer, `2` = 2-leg closed-form prorated, `3` = general multi-leg).
    interface FastOfferProrateMeta {
      readonly mode: 0 | 1 | 2 | 3;
      readonly fare0: bigint;
      readonly fare1: bigint;
      readonly w0: bigint;
      readonly wTotal: bigint;
      readonly leg0WinsTie: boolean;
      readonly prorateInputs: readonly ProrateLegInput[];
    }
    const fastProrateByOffer = coalesceManifests
      ? new Map<number, FastOfferProrateMeta>()
      : null;

    const getFastProrateMeta = (oGlobal: number): FastOfferProrateMeta => {
      const hit = fastProrateByOffer?.get(oGlobal);
      if (hit) return hit;
      const offer = offersByGlobalIdx[oGlobal];
      if (!offer) {
        throw new Error(`Invalid global offer index ${String(oGlobal)}`);
      }
      const legs = offer.legOccurrenceIds;
      if (legs.length === 1) {
        const meta: FastOfferProrateMeta = {
          mode: 0,
          fare0: offer.totalFareCents,
          fare1: 0n,
          w0: 1n,
          wTotal: 1n,
          leg0WinsTie: true,
          prorateInputs: [],
        };
        fastProrateByOffer?.set(oGlobal, meta);
        return meta;
      }
      if (
        legs.length === 2 &&
        offer.ticketUnits.length === 2 &&
        offer.ticketUnits[0]?.legCount === 1 &&
        offer.ticketUnits[1]?.legCount === 1
      ) {
        const meta: FastOfferProrateMeta = {
          mode: 1,
          fare0: offer.ticketUnits[0].unitFareCents,
          fare1: offer.ticketUnits[1].unitFareCents,
          w0: 1n,
          wTotal: 1n,
          leg0WinsTie: true,
          prorateInputs: [],
        };
        fastProrateByOffer?.set(oGlobal, meta);
        return meta;
      }

      const prorateInputs: ProrateLegInput[] = legs.map((occId, idx) => {
        const occ = materializedState.occurrences[occId];
        const svcId = offer.legServiceIds[idx];
        const svc = svcId ? materializedState.services[svcId] : undefined;
        if (!occ || !svc) {
          throw new Error(`Missing occurrence "${occId}" or service for revenue proration`);
        }
        return {
          occurrenceId: occId,
          standaloneFareCents: resolveStandaloneFareForOffer(svc, offer.cabinClass),
          distanceMeters: catalog.getPairDistanceMeters(occ.originId, occ.destinationId),
        };
      });

      if (legs.length === 2 && offer.ticketUnits.length <= 1) {
        const leg0 = prorateInputs[0];
        const leg1 = prorateInputs[1];
        if (leg0 && leg1) {
          const sumFares = leg0.standaloneFareCents + leg1.standaloneFareCents;
          const w0 = sumFares === 0n ? BigInt(leg0.distanceMeters) : leg0.standaloneFareCents;
          const w1 = sumFares === 0n ? BigInt(leg1.distanceMeters) : leg1.standaloneFareCents;
          const meta: FastOfferProrateMeta = {
            mode: 2,
            fare0: offer.totalFareCents,
            fare1: 0n,
            w0,
            wTotal: w0 + w1,
            leg0WinsTie: compareCodepoint(leg0.occurrenceId, leg1.occurrenceId) < 0,
            prorateInputs,
          };
          fastProrateByOffer?.set(oGlobal, meta);
          return meta;
        }
      }

      const meta: FastOfferProrateMeta = {
        mode: 3,
        fare0: offer.totalFareCents,
        fare1: 0n,
        w0: 0n,
        wTotal: 1n,
        leg0WinsTie: true,
        prorateInputs,
      };
      fastProrateByOffer?.set(oGlobal, meta);
      return meta;
    };

    // Isolate packed TypedArray generation & 5-round recapture buffers inside a scoped helper
    // so scratch & round TypedArrays become GC-reclaimable BEFORE `manifestCreation` runs!
    const recaptureOut = (() => {
      const stopCohorts = profiler?.startStage('cohortGeneration');
      const packed = generatePackedCohortsForBookingEpoch({
        catalog,
        bookingEpochMinute,
        cohortGenerationWatermarkMinute: materializedState.cohortGenerationWatermarkMinute,
        epochDurationMinutes,
        ...(scopedKeysForPacked
          ? { reachableOdPairKeys: scopedKeysForPacked }
          : !pool.reachableOdIndices
            ? { reachableOdPairKeys: pool.reachableOdPairKeys }
            : {}),
        ...(!onlyOdKeys && pool.reachableOdIndices ? { reachableOdIndices: pool.reachableOdIndices } : {}),
        ...(onlyOdKeys ? { onlyOdKeys } : {}),
        ...(params.minOdWeeklyDemandThreshold !== undefined
          ? { minOdWeeklyDemandThreshold: params.minOdWeeklyDemandThreshold }
          : {}),
        useSharedMemory: useSharedMem,
        reuseArena: true,
      });
      stopCohorts?.();
      const reachablePairCount = scopedKeysForPacked
        ? scopedKeysForPacked.size
        : (pool.reachableOdIndices?.length ?? pool.reachableOdPairKeys.size);
      profiler?.recordCounter?.('generatedCohorts', packed.count);
      profiler?.recordCounter?.('reachableOdPairs', reachablePairCount);

      const stopRecapture = profiler?.startStage('recaptureAllocation');
      const logitParams = params.nestedLogitParams ?? DEFAULT_NESTED_LOGIT_PARAMS;
      const serializedLogit = serializeNestedLogitParams(logitParams);
      const enableEqualCostCapacitySplit = params.enableEqualCostCapacitySplit ?? true;

      const initialSlotRemaining = poolSeatSlots ? computeInitialSlotRemaining(poolSeatSlots) : null;
      const seatSlotCount = poolSeatSlots ? poolSeatSlots.length : poolOccIds.length;
      const liveSeats = new Int32Array(seatSlotCount);
      if (initialSlotRemaining) {
        liveSeats.set(initialSlotRemaining);
      } else {
        for (let i = 0; i < poolOccIds.length; i += 1) {
          const occId = poolOccIds[i];
          const occ = occId ? materializedState.occurrences[occId] : undefined;
          liveSeats[i] = occ ? Math.max(0, occ.capacity - occ.reservedSeats) : 0;
        }
      }
      const roundStartSeats = getOrGrowArenaTypedArray(
        'recap.roundStartSeats',
        Int32Array,
        seatSlotCount,
        useSharedMem,
      );

      const N = packed.count;
      const activePerm = getOrGrowArenaTypedArray('recap.activePerm', Uint32Array, N, useSharedMem);
      for (let i = 0; i < N; i += 1) {
        activePerm[i] = i;
      }
      const rng = createSeededRng(`${materializedState.seed}:booking:${String(bookingEpochMinute)}`);
      for (let i = N - 1; i > 0; i -= 1) {
        const j = rng.nextInt(0, i + 1);
        const tmp = activePerm[i] ?? 0;
        activePerm[i] = activePerm[j] ?? 0;
        activePerm[j] = tmp;
      }

      // Reuse `packed.demands` in-place as `spilled` (zero 4*N byte duplicate copy).
      const spilled = packed.demands;
      const spilledOverflow = new Map<number, bigint>(packed.overflowDemands);

      let activeCount = 0;
      for (let p = 0; p < N; p += 1) {
        const cIdx = activePerm[p] ?? 0;
        if ((spilled[cIdx] ?? 0) > 0) {
          activePerm[activeCount] = cIdx;
          activeCount += 1;
        }
      }

      const batchCap = Math.max(1, Math.min(ROUND_BATCH_SIZE, activeCount));
      const roundOutputs: SharedRoundOutputBuffers = {
        outKind: getOrGrowArenaTypedArray('recap.outKind', Uint8Array, batchCap, useSharedMem),
        outFNew: getOrGrowArenaTypedArray('recap.outFNew', Float64Array, batchCap, useSharedMem),
        outDropLo: getOrGrowArenaTypedArray('recap.outDropLo', Uint32Array, batchCap, useSharedMem),
        outSingleOfferIdx: getOrGrowArenaTypedArray(
          'recap.outSingleOfferIdx',
          Int32Array,
          batchCap,
          useSharedMem,
        ),
        outSingleProposed: getOrGrowArenaTypedArray(
          'recap.outSingleProposed',
          Uint32Array,
          batchCap,
          useSharedMem,
        ),
        outSliceIdx: getOrGrowArenaTypedArray('recap.outSliceIdx', Uint8Array, batchCap, useSharedMem),
        outVarOffset: getOrGrowArenaTypedArray(
          'recap.outVarOffset',
          Uint32Array,
          batchCap,
          useSharedMem,
        ),
      };

      const dummyRound1FPrev = getOrGrowArenaTypedArray(
        'recap.dummyFPrev',
        Float64Array,
        1,
        useSharedMem,
      );
      dummyRound1FPrev[0] = Number(WEIGHT_SCALE_BIGINT);

      const initialFPrevCap = Math.max(1, Math.min(activeCount, Math.max(4096, Math.ceil(activeCount / 16))));
      let fPrevByPos = getOrGrowArenaTypedArray(
        'recap.fPrevByPos',
        Float64Array,
        initialFPrevCap,
        useSharedMem,
      );

      const localScratch = new RecaptureSliceScratchWorkspace(
        poolShared.totalPhysGroups,
        poolShared.maxOffersPerOd,
        poolShared.airlineCount,
      );

      let totalInitialOutside = 0n;
      let totalRecaptureAbandonment = 0n;
      let totalCapacityUnserved = 0n;
      let totalBooked = 0n;
      let roundsExecuted = 0;

      // Uncoalesced booking map (`coalesceManifests === false`).
      const reservationMap = coalesceManifests
        ? null
        : new Map<
            string,
            { readonly cohortIdx: number; readonly offer: CandidateItineraryOffer; count: number }
          >();

      // Coalesced booking accumulators (`coalesceManifests === true`): <= 1 manifest per booked offer!
      const coalescedPaxByOffer = coalesceManifests ? new Uint32Array(totalOffers) : null;
      const coalescedSegPaxByOffer = coalesceManifests ? new Uint32Array(totalOffers * 3) : null;
      const coalescedProratedRevs = coalesceManifests ? new Map<number, bigint[]>() : null;
      // Deferred `(cIdx << 32) | oGlobal -> count` ONLY for prorated offers that spilled or ran in round > 1,
      // guaranteeing 0-cent identity with uncoalesced multi-round `(cohort, offer)` proration!
      const deferredProrationCounts = coalesceManifests ? new Map<bigint, number>() : null;

      const accumulateImmediateProration = (oGlobal: number, paxCount: number): void => {
        if (!coalescedProratedRevs || paxCount <= 0) return;
        const meta = getFastProrateMeta(oGlobal);
        if (meta.mode === 0 || meta.mode === 1) return;
        let acc = coalescedProratedRevs.get(oGlobal);
        const offer = offersByGlobalIdx[oGlobal];
        if (!offer) return;
        if (!acc) {
          acc = new Array<bigint>(offer.legOccurrenceIds.length).fill(0n);
          coalescedProratedRevs.set(oGlobal, acc);
        }
        if (meta.mode === 2) {
          const totalRev = meta.fare0 * BigInt(paxCount);
          if (totalRev === 0n) return;
          const prod0 = totalRev * meta.w0;
          const base0 = prod0 / meta.wTotal;
          const rem0 = prod0 % meta.wTotal;
          let rev0 = base0;
          if (rem0 > 0n) {
            const rem1 = meta.wTotal - rem0;
            if (rem0 > rem1 || (rem0 === rem1 && meta.leg0WinsTie)) {
              rev0 = base0 + 1n;
            }
          }
          acc[0] = (acc[0] ?? 0n) + rev0;
          acc[1] = (acc[1] ?? 0n) + (totalRev - rev0);
          return;
        }
        const splits = computeLockedItineraryLegRevenuesCents({
          totalFareCents: offer.totalFareCents,
          passengerCount: paxCount,
          legs: meta.prorateInputs,
          ticketUnits: offer.ticketUnits,
        });
        for (let k = 0; k < splits.length; k += 1) {
          acc[k] = (acc[k] ?? 0n) + (splits[k] ?? 0n);
        }
      };

      const recordDeferredCase3Proration = (cIdx: number, oGlobal: number, paxCount: number): void => {
        if (!deferredProrationCounts || paxCount <= 0) return;
        const meta = getFastProrateMeta(oGlobal);
        if (meta.mode === 0 || meta.mode === 1) return;
        const key = (BigInt(cIdx) << 32n) | BigInt(oGlobal);
        deferredProrationCounts.set(key, (deferredProrationCounts.get(key) ?? 0) + paxCount);
      };

      const offerLegOffsets = poolShared.offerLegOffsets;
      const offerLegDenseOccs = poolShared.offerLegDenseOccs;

      const getBottleneckGlobalOffer = (oGlobal: number): number => {
        const lStart = offerLegOffsets[oGlobal] ?? 0;
        const lEnd = offerLegOffsets[oGlobal + 1] ?? 0;
        if (lEnd <= lStart) return 0;
        let minS = Number.MAX_SAFE_INTEGER;
        for (let l = lStart; l < lEnd; l += 1) {
          const rem = liveSeats[offerLegDenseOccs[l] ?? 0] ?? 0;
          if (rem < minS) {
            minS = rem;
          }
        }
        return minS === Number.MAX_SAFE_INTEGER ? 0 : minS;
      };

      const decrementGlobalOfferSeats = (oGlobal: number, accepted: number): void => {
        const lStart = offerLegOffsets[oGlobal] ?? 0;
        const lEnd = offerLegOffsets[oGlobal + 1] ?? 0;
        for (let l = lStart; l < lEnd; l += 1) {
          const denseIdx = offerLegDenseOccs[l] ?? 0;
          const nextRem = (liveSeats[denseIdx] ?? 0) - accepted;
          if (nextRem < 0) {
            throw new Error(`Negative seat invariant violation on dense occurrence #${String(denseIdx)}`);
          }
          liveSeats[denseIdx] = nextRem;
        }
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

      const recordAcceptedOfferBooking = (
        cIdx: number,
        oGlobal: number,
        accepted: number,
        canImmediateProrate: boolean,
      ): void => {
        if (coalesceManifests && coalescedPaxByOffer && coalescedSegPaxByOffer) {
          coalescedPaxByOffer[oGlobal] = (coalescedPaxByOffer[oGlobal] ?? 0) + accepted;
          const segSlot = packed.segAndSlots[cIdx] ?? 0;
          const segCode = segSlot < 84 ? 0 : segSlot < 168 ? 1 : 2;
          const segOff = oGlobal * 3 + segCode;
          coalescedSegPaxByOffer[segOff] = (coalescedSegPaxByOffer[segOff] ?? 0) + accepted;

          if (canImmediateProrate) {
            accumulateImmediateProration(oGlobal, accepted);
          } else {
            recordDeferredCase3Proration(cIdx, oGlobal, accepted);
          }
          return;
        }

        const offer = offersByGlobalIdx[oGlobal];
        if (!offer || !reservationMap) return;
        const resKey = `${String(cIdx)}|${offer.id}`;
        const existingRes = reservationMap.get(resKey);
        if (existingRes) {
          existingRes.count += accepted;
        } else {
          reservationMap.set(resKey, {
            cohortIdx: cIdx,
            offer,
            count: accepted,
          });
        }
      };

      const cohortsSharedView = {
        count: N,
        bookingEpochMinuteNum: Number(bookingEpochMinute),
        originIndices: packed.originIndices,
        destIndices: packed.destIndices,
        segAndSlots: packed.segAndSlots,
        utcAnchors: packed.utcAnchors,
      };

      const {
        outKind,
        outFNew,
        outDropLo,
        outSingleOfferIdx,
        outSingleProposed,
        outSliceIdx,
        outVarOffset,
      } = roundOutputs;

      for (let round = 1; round <= MAX_RECAPTURE_ROUNDS; round += 1) {
        if (activeCount <= 0) {
          break;
        }

        roundsExecuted = round;
        roundStartSeats.set(liveSeats);
        let roundReservedPassengers = 0;
        let nextActiveCount = 0;

        const recordSpilledCohort = (cIdx: number, fNewVal: number): void => {
          if (nextActiveCount >= fPrevByPos.length) {
            const preserveLen = Math.min(
              fPrevByPos.length,
              round === 1 ? nextActiveCount : Math.max(activeCount, nextActiveCount),
            );
            const preserved = new Float64Array(preserveLen);
            preserved.set(fPrevByPos.subarray(0, preserveLen));
            const nextCap = Math.min(
              Math.max(activeCount, nextActiveCount + 1),
              Math.max(4096, fPrevByPos.length * 2),
            );
            fPrevByPos = getOrGrowArenaTypedArray(
              'recap.fPrevByPos',
              Float64Array,
              nextCap,
              useSharedMem,
            );
            fPrevByPos.set(preserved, 0);
          }
          activePerm[nextActiveCount] = cIdx;
          fPrevByPos[nextActiveCount] = fNewVal;
          nextActiveCount += 1;
        };

        for (let bStart = 0; bStart < activeCount; bStart += ROUND_BATCH_SIZE) {
          const batchCount = Math.min(ROUND_BATCH_SIZE, activeCount - bStart);
          const batchActivePerm = activePerm.subarray(bStart, bStart + batchCount);
          const batchFPrev =
            round === 1 ? dummyRound1FPrev : fPrevByPos.subarray(bStart, bStart + batchCount);

          const overflowEntries: [number, string][] = [];
          if (spilledOverflow.size > 0) {
            for (const [k, v] of spilledOverflow.entries()) {
              overflowEntries.push([k, v.toString(10)]);
            }
          }

          let sliceResults: readonly RoundSliceEvaluationResult[];
          if (parallelExecutor && parallelExecutor.workerCount > 1 && batchCount >= 512) {
            sliceResults = parallelExecutor.evaluateRecaptureRound({
              poolShared,
              cohortsShared: cohortsSharedView,
              round,
              activeCount: batchCount,
              activePerm: batchActivePerm,
              spilled,
              spilledOverflowEntries: overflowEntries,
              fPrevArr: batchFPrev,
              roundStartSeats,
              logitParams: serializedLogit,
              maxCandidates: MAX_CANDIDATES_PER_COHORT,
              outputs: roundOutputs,
            });
          } else {
            sliceResults = [
              evaluateRecaptureRoundSlice({
                sliceIndex: 0,
                pStart: 0,
                pEnd: batchCount,
                poolShared,
                cohortsShared: cohortsSharedView,
                round,
                activePerm: batchActivePerm,
                spilled,
                spilledOverflowMap: spilledOverflow,
                fPrevArr: batchFPrev,
                roundStartSeats,
                logitParams: serializedLogit,
                maxCandidates: MAX_CANDIDATES_PER_COHORT,
                outputs: roundOutputs,
                scratch: localScratch,
              }),
            ];
          }

          let overflowDropMap: Map<number, bigint> | null = null;
          const overflowVarBySlice: (Map<number, bigint> | null)[] = new Array<
            Map<number, bigint> | null
          >(sliceResults.length).fill(null);
          for (let s = 0; s < sliceResults.length; s += 1) {
            const sr = sliceResults[s];
            if (!sr) continue;
            if (sr.overflowDrops.length > 0) {
              if (!overflowDropMap) overflowDropMap = new Map();
              for (const [pos, dec] of sr.overflowDrops) {
                overflowDropMap.set(pos, BigInt(dec));
              }
            }
            if (sr.overflowVarProposed.length > 0) {
              const m = new Map<number, bigint>();
              for (const [slabOff, dec] of sr.overflowVarProposed) {
                m.set(slabOff, BigInt(dec));
              }
              overflowVarBySlice[s] = m;
            }
          }

          for (let pos = 0; pos < batchCount; pos += 1) {
            const cIdx = activePerm[bStart + pos] ?? 0;
            const kind = outKind[pos] ?? ROUND_OUTCOME_EMPTY;

            if (kind === ROUND_OUTCOME_INVARIANT_ERROR) {
              const activeDemand = getSpilledBig(cIdx);
              throw new Error(
                `Recapture invariant violation: packed cohort #${String(cIdx)} has Fprev=0 with positive spill=${activeDemand.toString()}`,
              );
            }

            const rawDrop = outDropLo[pos] ?? 0;
            const dropBig =
              rawDrop === PACKED_DEMAND_OVERFLOW_SENTINEL
                ? (overflowDropMap?.get(pos) ?? 0n)
                : BigInt(rawDrop);

            if (kind === ROUND_OUTCOME_EMPTY) {
              if (round === 1) {
                totalInitialOutside += dropBig;
              } else {
                totalCapacityUnserved += dropBig;
              }
              setSpilledBig(cIdx, 0n);
              continue;
            }

            if (kind === ROUND_OUTCOME_ZERO_FLY) {
              if (round === 1) {
                totalInitialOutside += dropBig;
              } else {
                totalRecaptureAbandonment += dropBig;
              }
              setSpilledBig(cIdx, 0n);
              continue;
            }

            const fNewVal = outFNew[pos] ?? 0;
            if (round === 1) {
              totalInitialOutside += dropBig;
            } else {
              totalRecaptureAbandonment += dropBig;
            }

            if (kind === ROUND_OUTCOME_ZERO_RETAINED) {
              setSpilledBig(cIdx, 0n);
              continue;
            }

            if (kind === ROUND_OUTCOME_SINGLE_OFFER) {
              const oGlobal = outSingleOfferIdx[pos] ?? 0;
              const proposedNum = outSingleProposed[pos] ?? 0;
              const bottleneck = getBottleneckGlobalOffer(oGlobal);
              const accepted = proposedNum < bottleneck ? proposedNum : bottleneck;
              const rejected = proposedNum - accepted;

              if (accepted > 0) {
                decrementGlobalOfferSeats(oGlobal, accepted);
                recordAcceptedOfferBooking(
                  cIdx,
                  oGlobal,
                  accepted,
                  round === 1 && rejected === 0,
                );
                totalBooked += BigInt(accepted);
                roundReservedPassengers += accepted;
              }

              if (rejected > 0) {
                setSpilledBig(cIdx, BigInt(rejected));
                recordSpilledCohort(cIdx, fNewVal);
              } else {
                setSpilledBig(cIdx, 0n);
              }
              continue;
            }

            // ROUND_OUTCOME_MULTI_SLAB
            const sIdx = outSliceIdx[pos] ?? 0;
            const sliceRes = sliceResults[sIdx];
            if (!sliceRes) {
              setSpilledBig(cIdx, 0n);
              continue;
            }
            const slab = sliceRes.varSlab;
            const ovVarMap = overflowVarBySlice[sIdx] ?? null;
            let cursor = outVarOffset[pos] ?? 0;
            const numGroups = slab[cursor] ?? 0;
            cursor += 1;

            let nextSpill = 0n;

            for (let g = 0; g < numGroups; g += 1) {
              const memberCount = slab[cursor] ?? 0;
              const rawProp = slab[cursor + 1] ?? 0;
              const proposedGroupSeats =
                rawProp === -1 ? (ovVarMap?.get(cursor + 1) ?? 0n) : BigInt(rawProp);
              const membersOffset = cursor + 2;
              cursor = membersOffset + memberCount;

              if (proposedGroupSeats <= 0n || memberCount <= 0) {
                continue;
              }

              if (memberCount === 1) {
                const oGlobal = slab[membersOffset] ?? 0;
                const bottleneck = getBottleneckGlobalOffer(oGlobal);
                const proposedNum =
                  proposedGroupSeats > BigInt(Number.MAX_SAFE_INTEGER)
                    ? Number.MAX_SAFE_INTEGER
                    : Number(proposedGroupSeats);
                const accepted = Math.min(proposedNum, bottleneck);
                const rejected = proposedGroupSeats - BigInt(accepted);

                if (accepted > 0) {
                  decrementGlobalOfferSeats(oGlobal, accepted);
                  recordAcceptedOfferBooking(cIdx, oGlobal, accepted, false);
                  totalBooked += BigInt(accepted);
                  roundReservedPassengers += accepted;
                }
                nextSpill += rejected;
                continue;
              }

              let memberAllocations: { readonly oGlobal: number; readonly proposed: bigint }[];
              if (enableEqualCostCapacitySplit) {
                const memberCaps: { readonly oGlobal: number; readonly id: string; readonly cap: number }[] = [];
                let totalCap = 0;
                for (let m = 0; m < memberCount; m += 1) {
                  const oGlobal = slab[membersOffset + m] ?? 0;
                  const cap = getBottleneckGlobalOffer(oGlobal);
                  totalCap += cap;
                  memberCaps.push({
                    oGlobal,
                    id: offersByGlobalIdx[oGlobal]?.id ?? String(oGlobal),
                    cap,
                  });
                }
                if (totalCap <= 0) {
                  nextSpill += proposedGroupSeats;
                  continue;
                }
                const byCap = allocateLargestRemainder(
                  proposedGroupSeats,
                  memberCaps.map((row) => ({ id: row.id, weight: BigInt(row.cap) })),
                );
                memberAllocations = memberCaps.map((row, idx) => ({
                  oGlobal: row.oGlobal,
                  proposed: byCap[idx]?.allocated ?? 0n,
                }));
              } else {
                const memberIds: { readonly oGlobal: number; readonly id: string }[] = [];
                for (let m = 0; m < memberCount; m += 1) {
                  const oGlobal = slab[membersOffset + m] ?? 0;
                  memberIds.push({
                    oGlobal,
                    id: offersByGlobalIdx[oGlobal]?.id ?? String(oGlobal),
                  });
                }
                const equalSplit = allocateLargestRemainder(
                  proposedGroupSeats,
                  memberIds.map((row) => ({ id: row.id, weight: 1n })),
                );
                memberAllocations = memberIds.map((row, idx) => ({
                  oGlobal: row.oGlobal,
                  proposed: equalSplit[idx]?.allocated ?? 0n,
                }));
              }

              for (const item of memberAllocations) {
                if (item.proposed <= 0n) continue;
                const bottleneck = getBottleneckGlobalOffer(item.oGlobal);
                const proposedNum =
                  item.proposed > BigInt(Number.MAX_SAFE_INTEGER)
                    ? Number.MAX_SAFE_INTEGER
                    : Number(item.proposed);
                const accepted = Math.min(proposedNum, bottleneck);
                const rejected = item.proposed - BigInt(accepted);

                if (accepted > 0) {
                  decrementGlobalOfferSeats(item.oGlobal, accepted);
                  recordAcceptedOfferBooking(cIdx, item.oGlobal, accepted, false);
                  totalBooked += BigInt(accepted);
                  roundReservedPassengers += accepted;
                }
                nextSpill += rejected;
              }
            }

            if (nextSpill > 0n) {
              setSpilledBig(cIdx, nextSpill);
              recordSpilledCohort(cIdx, fNewVal);
            } else {
              setSpilledBig(cIdx, 0n);
            }
          }
        }

        activeCount = nextActiveCount;

        if (roundReservedPassengers === 0) {
          break;
        }
      }

      // Any residual spill remaining in `activePerm[0..activeCount-1]` becomes `capacityUnserved`.
      for (let pos = 0; pos < activeCount; pos += 1) {
        const cIdx = activePerm[pos] ?? 0;
        if ((spilled[cIdx] ?? 0) > 0) {
          totalCapacityUnserved += getSpilledBig(cIdx);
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

      if (coalesceManifests && deferredProrationCounts && deferredProrationCounts.size > 0) {
        for (const [key, totalPax] of deferredProrationCounts.entries()) {
          const oGlobal = Number(key & 0xffff_ffffn);
          accumulateImmediateProration(oGlobal, totalPax);
        }
        deferredProrationCounts.clear();
      }

      if (coalesceManifests && coalescedPaxByOffer && coalescedSegPaxByOffer) {
        stopRecapture?.();
        return {
          coalesced: true as const,
          coalescedPaxByOffer,
          coalescedSegPaxByOffer,
          coalescedProratedRevs,
          nextWatermarkMinute: packed.nextWatermarkMinute,
          generatedCohortCount: N,
          roundsExecuted,
          liveSeats,
          initialSlotRemaining,
          totals: {
            potentialDemand: packed.totalPotentialDemand,
            unreachable: packed.unreachableDemand,
            initialOutside: totalInitialOutside,
            recaptureAbandonment: totalRecaptureAbandonment,
            capacityUnserved: totalCapacityUnserved,
            booked: totalBooked,
          },
        };
      }

      // Pack sorted uncoalesced reservations into compact parallel arrays so `reservationMap` is freed immediately!
      const sortedEntries = [...(reservationMap?.values() ?? [])].sort((a, b) =>
        a.cohortIdx !== b.cohortIdx
          ? a.cohortIdx - b.cohortIdx
          : compareCodepoint(a.offer.id, b.offer.id),
      );
      reservationMap?.clear();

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
        coalesced: false as const,
        resLen,
        resCohortIndices,
        resCounts,
        resOffers,
        originIndices: packed.originIndices,
        destIndices: packed.destIndices,
        segAndSlots: packed.segAndSlots,
        utcAnchors: packed.utcAnchors,
        nextWatermarkMinute: packed.nextWatermarkMinute,
        generatedCohortCount: N,
        roundsExecuted,
        liveSeats,
        initialSlotRemaining,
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

    if (poolSeatSlots && recaptureOut.initialSlotRemaining) {
      const deltaTotalByOcc = new Map<OccurrenceId, number>();
      const deltaCabinByOcc = new Map<OccurrenceId, Partial<Record<CabinClass4, number>>>();
      for (let i = 0; i < poolSeatSlots.length; i += 1) {
        const slot = poolSeatSlots[i];
        if (!slot) continue;
        const initRem = recaptureOut.initialSlotRemaining[i] ?? 0;
        const finalRem = recaptureOut.liveSeats[i] ?? 0;
        const booked = initRem - finalRem;
        if (booked < 0) {
          throw new Error(`Invalid seat reservation update on "${slot.slotKey}"`);
        }
        if (booked === 0) continue;
        deltaTotalByOcc.set(
          slot.occurrenceId,
          (deltaTotalByOcc.get(slot.occurrenceId) ?? 0) + booked,
        );
        if (slot.cabinClass !== undefined) {
          let cabinRec = deltaCabinByOcc.get(slot.occurrenceId);
          if (!cabinRec) {
            cabinRec = {};
            deltaCabinByOcc.set(slot.occurrenceId, cabinRec);
          }
          cabinRec[slot.cabinClass] = (cabinRec[slot.cabinClass] ?? 0) + booked;
        }
      }
      for (const [occId, deltaTotal] of deltaTotalByOcc.entries()) {
        const prevOcc = nextOccurrences[occId];
        if (!prevOcc) continue;
        const newReserved = prevOcc.reservedSeats + deltaTotal;
        if (newReserved < prevOcc.reservedSeats || newReserved > prevOcc.capacity) {
          throw new Error(`Invalid seat reservation update on "${occId}"`);
        }
        const cabinDeltas = deltaCabinByOcc.get(occId);
        let mergedCabinReserved: Partial<Record<CabinClass4, number>> | undefined =
          prevOcc.reservedSeatsByCabin;
        if (cabinDeltas) {
          const nextCabin: Partial<Record<CabinClass4, number>> = {
            ...(prevOcc.reservedSeatsByCabin ?? {}),
          };
          for (const cabin of CABIN_CLASS4_ORDER) {
            const add = cabinDeltas[cabin];
            if (add !== undefined && add > 0) {
              nextCabin[cabin] = (nextCabin[cabin] ?? 0) + add;
            }
          }
          mergedCabinReserved = nextCabin;
        }
        nextOccurrences[occId] = {
          ...prevOcc,
          reservedSeats: newReserved,
          ...(mergedCabinReserved !== undefined
            ? { reservedSeatsByCabin: mergedCabinReserved }
            : {}),
          frozen: true,
        };
        newlyBookedRotations.add(
          `${prevOcc.aircraftId}|${prevOcc.revisionId}|${prevOcc.rotationId}|${String(prevOcc.absoluteRotationStartWeek)}`,
        );
      }
    } else {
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

    if (recaptureOut.coalesced) {
      const { coalescedPaxByOffer, coalescedSegPaxByOffer, coalescedProratedRevs } = recaptureOut;
      for (let oGlobal = 0; oGlobal < totalOffers; oGlobal += 1) {
        const totalPax = coalescedPaxByOffer[oGlobal] ?? 0;
        if (totalPax <= 0) continue;
        const offer = offersByGlobalIdx[oGlobal];
        if (!offer) continue;

        const meta = getFastProrateMeta(oGlobal);
        let legRevenueCents: readonly bigint[];
        if (meta.mode === 0) {
          legRevenueCents = [meta.fare0 * BigInt(totalPax)];
        } else if (meta.mode === 1) {
          const paxBig = BigInt(totalPax);
          legRevenueCents = [meta.fare0 * paxBig, meta.fare1 * paxBig];
        } else {
          legRevenueCents =
            coalescedProratedRevs?.get(oGlobal) ??
            new Array<bigint>(offer.legOccurrenceIds.length).fill(0n);
        }

        const pLeisure = coalescedSegPaxByOffer[oGlobal * 3] ?? 0;
        const pBusiness = coalescedSegPaxByOffer[oGlobal * 3 + 1] ?? 0;
        const pPremium = coalescedSegPaxByOffer[oGlobal * 3 + 2] ?? 0;
        const dominantSegment: PassengerSegment =
          pLeisure >= pBusiness && pLeisure >= pPremium
            ? 'leisure'
            : pBusiness >= pPremium
              ? 'business'
              : 'premium';

        const bookingId = deriveCoalescedBookingId(bookingEpochMinute, offer.id);
        if (nextBookings[bookingId] !== undefined) {
          throw new Error(
            `Duplicate coalesced bookingId "${bookingId}" generated in epoch ${String(bookingEpochMinute)}`,
          );
        }
        const cohortId = asCohortId(
          `coalesced:e${String(bookingEpochMinute)}:${offer.originId}:${offer.destinationId}`,
        );

        const manifest: BookingManifestState = {
          id: bookingId,
          cohortId,
          itinerary: toPassengerItineraryState(offer),
          passengerCount: totalPax,
          segment: dominantSegment,
          legRevenueCents,
          settledLegOccurrenceIds: EMPTY_SETTLED_LEGS,
          status: 'booked',
        };

        nextBookings[bookingId] = manifest;
        newBookings.push(manifest);
      }
    } else {
      const sortedAirports = catalog.sortedAirports;
      let lastCachedCohortIdx = -1;
      let lastCachedCohortId: CohortId | null = null;
      let lastCachedSegment: PassengerSegment = 'leisure';

      const offerTemplateCache = new Map<
        CandidateItineraryOffer,
        {
          readonly itinerary: ReturnType<typeof toPassengerItineraryState>;
          readonly prorateInputs: readonly ProrateLegInput[];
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
          const localWeekIndex = floorDiv(
            (recaptureOut.utcAnchors[cIdx] ?? 0) + origApt.utcOffsetMinutes,
            MINUTES_PER_WEEK,
          );
          cohortId = deriveCohortId({
            originId: origApt.id,
            destinationId: destApt.id,
            segment,
            localWeekIndex,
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
              standaloneFareCents: resolveStandaloneFareForOffer(svc, offer.cabinClass),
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
    }
    stopManifests?.();
    profiler?.recordCounter?.('newBookings', newBookings.length);

    if (!effectiveUsePoolCache) {
      clearPackedEpochPoolCache();
    }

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

  const scopedReachableOdKeys = onlyOdKeys
    ? new Set([...pool.reachableOdPairKeys].filter((k) => onlyOdKeys.has(k)))
    : pool.reachableOdPairKeys;

  const stopCohorts = profiler?.startStage('cohortGeneration');
  const generated = generateCohortsForBookingEpoch({
    catalog,
    bookingEpochMinute,
    cohortGenerationWatermarkMinute: materializedState.cohortGenerationWatermarkMinute,
    epochDurationMinutes,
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
  const refSeatSlots = pool.poolSeatSlots;
  const refInitialSlotRemaining = refSeatSlots ? computeInitialSlotRemaining(refSeatSlots) : null;
  if (refSeatSlots && refInitialSlotRemaining) {
    for (let i = 0; i < refSeatSlots.length; i += 1) {
      const slot = refSeatSlots[i];
      if (!slot) continue;
      initialLegCapacities.set(slot.slotKey, refInitialSlotRemaining[i] ?? 0);
    }
  } else {
    for (const occ of Object.values(materializedState.occurrences)) {
      if (occ.departureMinute >= bookingEpochMinute) {
        initialLegCapacities.set(occ.id, Math.max(0, occ.capacity - occ.reservedSeats));
      }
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
            legOccurrenceIds: item.offer.legSlotKeys ?? item.offer.legOccurrenceIds,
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

  if (refSeatSlots && refInitialSlotRemaining) {
    const deltaTotalByOcc = new Map<OccurrenceId, number>();
    const deltaCabinByOcc = new Map<OccurrenceId, Partial<Record<CabinClass4, number>>>();
    for (let i = 0; i < refSeatSlots.length; i += 1) {
      const slot = refSeatSlots[i];
      if (!slot) continue;
      const initRem = refInitialSlotRemaining[i] ?? 0;
      const finalRem = allocation.remainingSeatsByOccurrence.get(slot.slotKey) ?? 0;
      const booked = initRem - finalRem;
      if (booked < 0) {
        throw new Error(`Invalid seat reservation update on "${slot.slotKey}"`);
      }
      if (booked === 0) continue;
      deltaTotalByOcc.set(
        slot.occurrenceId,
        (deltaTotalByOcc.get(slot.occurrenceId) ?? 0) + booked,
      );
      if (slot.cabinClass !== undefined) {
        let cabinRec = deltaCabinByOcc.get(slot.occurrenceId);
        if (!cabinRec) {
          cabinRec = {};
          deltaCabinByOcc.set(slot.occurrenceId, cabinRec);
        }
        cabinRec[slot.cabinClass] = (cabinRec[slot.cabinClass] ?? 0) + booked;
      }
    }
    for (const [occId, deltaTotal] of deltaTotalByOcc.entries()) {
      const prevOcc = nextOccurrences[occId];
      if (!prevOcc) continue;
      const newReserved = prevOcc.reservedSeats + deltaTotal;
      if (newReserved < prevOcc.reservedSeats || newReserved > prevOcc.capacity) {
        throw new Error(`Invalid seat reservation update on "${occId}"`);
      }
      const cabinDeltas = deltaCabinByOcc.get(occId);
      let mergedCabinReserved: Partial<Record<CabinClass4, number>> | undefined =
        prevOcc.reservedSeatsByCabin;
      if (cabinDeltas) {
        const nextCabin: Partial<Record<CabinClass4, number>> = {
          ...(prevOcc.reservedSeatsByCabin ?? {}),
        };
        for (const cabin of CABIN_CLASS4_ORDER) {
          const add = cabinDeltas[cabin];
          if (add !== undefined && add > 0) {
            nextCabin[cabin] = (nextCabin[cabin] ?? 0) + add;
          }
        }
        mergedCabinReserved = nextCabin;
      }
      nextOccurrences[occId] = {
        ...prevOcc,
        reservedSeats: newReserved,
        ...(mergedCabinReserved !== undefined
          ? { reservedSeatsByCabin: mergedCabinReserved }
          : {}),
        frozen: true,
      };
      newlyBookedRotations.add(
        `${prevOcc.aircraftId}|${prevOcc.revisionId}|${prevOcc.rotationId}|${String(prevOcc.absoluteRotationStartWeek)}`,
      );
    }
  } else {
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
        standaloneFareCents: resolveStandaloneFareForOffer(svc, offer.cabinClass),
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
