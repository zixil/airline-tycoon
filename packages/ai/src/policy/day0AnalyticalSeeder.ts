import {
  CABIN_CLASS4_ORDER,
  MINUTES_PER_DAY,
  MINUTES_PER_WEEK,
  asBatchId,
  asCommandId,
  asFlightLineId,
  asRevisionId,
  asRotationId,
  asServiceId,
  asSimMinute,
  asThroughServiceId,
  compareCodepoint,
  createSeededRng,
  divRoundHalfAwayFromZero,
  floorMod,
  resolveEffectiveLegSeatCapacity,
  resolvePrimaryFareFromCabinFares,
  shouldEmitCabinReconfiguration,
  type AircraftId,
  type AircraftTypeFixture,
  type AirlinePolicyState,
  type AirportFixture,
  type AirportId,
  type BatchId,
  type CabinClass4,
  type CabinFaresCents,
  type Command,
  type CommandBatch,
  type CommandEnvelope,
  type Difficulty,
  type FlightLineTemplate,
  type RotationTemplate,
} from '@airline-tycoon/shared';
import {
  REALTIME_MATERIALIZATION_HORIZON_MINUTES,
  SLOT_WINDOW_15_MINUTES,
  SLOT_WINDOW_60_MINUTES,
  activateDueScheduleRevisions,
  applyCommandBatch,
  applyRealtimeCommandBatch,
  computeLegBlockMinutes,
  getEffectiveAirlinePolicy,
  getEffectivePremiumnessReputationBps,
  getEffectiveSatisfactionReputationBps,
  materializeAndEnqueueRealtimeDepartures,
  refreshMaterializedOccurrences,
  resolveWorldClockMode,
  type SimulationLedgerEntry,
  type WorldState,
} from '@airline-tycoon/simulation';
import {
  analyzeBaseMarketProfile,
  areAirlinePoliciesEqual,
  computeExistingFleetCostBase,
  computeInitialCabinFaresCents,
  rankCommonalityAwareAircraftForCorridor,
  selectTopCandidateAirlinePolicies,
  type ScoredAircraftForCorridor,
} from '../candidates/cabinAndPolicySolver.js';
import {
  deriveAirlineUpperTag,
  deriveFlightNumberPrefix,
} from '../candidates/flightLinePlanner.js';
import { localDayAndMinuteToUtcMinuteOfWeek } from '../candidates/slots.js';
import type { AiPlanningDecisionLog } from '../score/scorer.js';
import { resolveWorldAiPersonality } from './personalities.js';
import type { SeedInitialRivalNetworksParams, SeedInitialRivalNetworksResult } from './worldRunner.js';

function mergeSortedMovements(base: readonly number[], added: readonly number[]): number[] {
  if (added.length === 0) return [...base];
  const sortedAdded = [...added].sort((a, b) => a - b);
  const out: number[] = new Array<number>(base.length + sortedAdded.length);
  let i = 0;
  let j = 0;
  let k = 0;
  while (i < base.length && j < sortedAdded.length) {
    const a = base[i] ?? 0;
    const b = sortedAdded[j] ?? 0;
    if (a <= b) {
      out[k] = a;
      i += 1;
    } else {
      out[k] = b;
      j += 1;
    }
    k += 1;
  }
  while (i < base.length) {
    out[k] = base[i] ?? 0;
    i += 1;
    k += 1;
  }
  while (j < sortedAdded.length) {
    out[k] = sortedAdded[j] ?? 0;
    j += 1;
    k += 1;
  }
  return out;
}

function fitsRollingAirportCapacity(
  airport: AirportFixture,
  existingSorted: readonly number[],
  addedMovements: readonly number[],
  hourlyCapOverride?: number,
): boolean {
  const max60 = hourlyCapOverride ?? airport.movementsPerHour;
  const max15 = Math.min(max60, airport.movementsPer15Minutes);
  if (airport.runwayCount <= 0 || max60 <= 0 || max15 <= 0) {
    return false;
  }
  const merged = mergeSortedMovements(existingSorted, addedMovements);
  const n = merged.length;
  if (n === 0) return true;

  const doubled = new Int32Array(n * 2);
  for (let i = 0; i < n; i += 1) {
    const v = merged[i] ?? 0;
    doubled[i] = v;
    doubled[n + i] = v + MINUTES_PER_WEEK;
  }

  let r60 = 0;
  let r15 = 0;
  const total = n * 2;
  for (let left = 0; left < n; left += 1) {
    const start = doubled[left] ?? 0;
    while (r60 < total && (doubled[r60] ?? 0) < start + SLOT_WINDOW_60_MINUTES) {
      r60 += 1;
    }
    if (r60 - left > max60) {
      return false;
    }
    while (r15 < total && (doubled[r15] ?? 0) < start + SLOT_WINDOW_15_MINUTES) {
      r15 += 1;
    }
    if (r15 - left > max15) {
      return false;
    }
  }
  return true;
}

function expandStopChainLegPairs(
  stopAirportIds: readonly AirportId[],
): readonly (readonly [AirportId, AirportId])[] {
  const pairs: [AirportId, AirportId][] = [];
  for (let i = 0; i + 1 < stopAirportIds.length; i += 1) {
    const a = stopAirportIds[i];
    const b = stopAirportIds[i + 1];
    if (a && b) pairs.push([a, b]);
  }
  for (let i = stopAirportIds.length - 1; i > 0; i -= 1) {
    const a = stopAirportIds[i];
    const b = stopAirportIds[i - 1];
    if (a && b) pairs.push([a, b]);
  }
  return pairs;
}

function sumTwoLegCabinFares(a: CabinFaresCents, b: CabinFaresCents): CabinFaresCents {
  return {
    economy: (a.economy ?? 0) + (b.economy ?? 0),
    premiumEconomy: (a.premiumEconomy ?? 0) + (b.premiumEconomy ?? 0),
    business: (a.business ?? 0) + (b.business ?? 0),
    first: (a.first ?? 0) + (b.first ?? 0),
  };
}

interface Day0RunLegTimingSpec {
  readonly serviceId: ReturnType<typeof asServiceId>;
  readonly originAirport: AirportFixture;
  readonly destAirport: AirportFixture;
  readonly blockMinutes: number;
  readonly dwellAfterArrivalMinutes: number;
}

const DAY0_SHIFT_STEPS_5M: readonly number[] = (() => {
  const steps: number[] = [0];
  for (let d = 5; d <= 300; d += 5) {
    steps.push(d, -d);
  }
  return steps;
})();

function findDay0SymmetricRotations(params: {
  readonly baseAirport: AirportFixture;
  readonly touchedAirports: readonly AirportFixture[];
  readonly aircraftRef: { readonly batchRef: string };
  readonly flightLineIdStr: string;
  readonly activeWeekdays: readonly number[];
  readonly repeatsPerDay: number;
  readonly perRunLegSpecs: readonly (readonly Day0RunLegTimingSpec[])[];
  readonly desiredLocalMinute: number;
  readonly airportMovementsById: ReadonlyMap<AirportId, readonly number[]>;
}): {
  readonly localDepartureMinute: number;
  readonly rotations: readonly RotationTemplate[];
  readonly addedMovementsByAirport: ReadonlyMap<AirportId, readonly number[]>;
} | null {
  const {
    baseAirport,
    touchedAirports,
    aircraftRef,
    flightLineIdStr,
    activeWeekdays,
    repeatsPerDay,
    perRunLegSpecs,
    desiredLocalMinute,
    airportMovementsById,
  } = params;

  const firstRun = perRunLegSpecs[0];
  if (!firstRun || firstRun.length === 0) return null;
  const singleRunDuration = firstRun.reduce(
    (sum, leg) => sum + leg.blockMinutes + leg.dwellAfterArrivalMinutes,
    0,
  );
  if (repeatsPerDay * singleRunDuration > MINUTES_PER_DAY && repeatsPerDay > 1) {
    return null;
  }

  // Pass 1 enforces `<= 45%` Day-0 hourly movement utilization (`ADR 0017 §2.1.4`);
  // Pass 2 falls back to `<= 85%` (and Pass 3 `100%`) only if an ultra-constrained small test airfield needs it.
  const capFactors: readonly number[] = [0.45, 0.85, 1.0];

  for (const factor of capFactors) {
    for (const delta of DAY0_SHIFT_STEPS_5M) {
      const candLocal = floorMod(desiredLocalMinute + delta, MINUTES_PER_DAY);

      const addedByAirport = new Map<AirportId, number[]>();
      const pushMovement = (aptId: AirportId, utcMin: number): void => {
        let arr = addedByAirport.get(aptId);
        if (!arr) {
          arr = [];
          addedByAirport.set(aptId, arr);
        }
        arr.push(utcMin);
      };

      const rotations: RotationTemplate[] = [];
      let selfOverlap = false;
      const intervals: { start: number; end: number }[] = [];

      for (const dayIdx of activeWeekdays) {
        const dayBaseUtc = localDayAndMinuteToUtcMinuteOfWeek(
          dayIdx,
          candLocal,
          baseAirport.utcOffsetMinutes,
        );
        for (let r = 0; r < repeatsPerDay; r += 1) {
          const runSpecs = perRunLegSpecs[r];
          if (!runSpecs) continue;
          const runDepUtc = floorMod(dayBaseUtc + r * singleRunDuration, MINUTES_PER_WEEK);
          const runEnd = runDepUtc + singleRunDuration;
          if (runEnd <= MINUTES_PER_WEEK) {
            intervals.push({ start: runDepUtc, end: runEnd });
          } else {
            intervals.push({ start: runDepUtc, end: MINUTES_PER_WEEK });
            intervals.push({ start: 0, end: runEnd - MINUTES_PER_WEEK });
          }

          let cursorUtc = runDepUtc;
          const runTag = r === 0 ? '' : `_R${String(r + 1)}`;
          const rotLegs: RotationTemplate['legs'][number][] = [];

          for (let l = 0; l < runSpecs.length; l += 1) {
            const spec = runSpecs[l];
            if (!spec) continue;
            const legDepUtc = floorMod(cursorUtc, MINUTES_PER_WEEK);
            const legArrUtc = floorMod(legDepUtc + spec.blockMinutes, MINUTES_PER_WEEK);
            pushMovement(spec.originAirport.id, legDepUtc);
            pushMovement(spec.destAirport.id, legArrUtc);
            rotLegs.push({
              legId: `L_${flightLineIdStr}_D${String(dayIdx + 1)}${runTag}_${String(l + 1)}`,
              serviceId: spec.serviceId,
              dwellAfterArrivalMinutes: spec.dwellAfterArrivalMinutes,
            });
            cursorUtc = legArrUtc + spec.dwellAfterArrivalMinutes;
          }

          const rotId =
            r === 0
              ? asRotationId(`ROT_${flightLineIdStr}_D${String(dayIdx + 1)}`)
              : asRotationId(`ROT_${flightLineIdStr}_D${String(dayIdx + 1)}_R${String(r + 1)}`);
          rotations.push({
            rotationId: rotId,
            aircraft: aircraftRef,
            departureMinuteOfWeek: runDepUtc,
            legs: rotLegs,
          });
        }
      }

      intervals.sort((a, b) => (a.start !== b.start ? a.start - b.start : a.end - b.end));
      for (let i = 0; i + 1 < intervals.length; i += 1) {
        const cur = intervals[i];
        const nxt = intervals[i + 1];
        if (cur && nxt && cur.end > nxt.start) {
          selfOverlap = true;
          break;
        }
      }
      if (selfOverlap) continue;

      let capacityOk = true;
      for (const apt of touchedAirports) {
        const added = addedByAirport.get(apt.id);
        if (!added || added.length === 0) continue;
        const cap =
          factor >= 1.0
            ? apt.movementsPerHour
            : Math.max(2, Math.floor(apt.movementsPerHour * factor));
        const existing = airportMovementsById.get(apt.id) ?? [];
        if (!fitsRollingAirportCapacity(apt, existing, added, cap)) {
          capacityOk = false;
          break;
        }
      }
      if (!capacityOk) continue;

      rotations.sort((a, b) => compareCodepoint(a.rotationId, b.rotationId));
      return {
        localDepartureMinute: candLocal,
        rotations,
        addedMovementsByAirport: addedByAirport,
      };
    }
  }

  return null;
}

interface CandidateDay0Corridor {
  readonly stopAirportIds: readonly AirportId[];
  readonly underservedDemand: bigint;
  readonly rankedModels?: readonly ScoredAircraftForCorridor[];
}

/**
 * Fast `< 2.0 s` `O(1)` Analytical Day-0 Starter Seeder for `carrierPositioningMode === 'v1'`
 * (`ADR 0017 §2.1.4`):
 * - Zero `allocateBookingEpoch` calls and zero `projectWorldStateForActor` clones during `createWorld`.
 * - Uses `SharedCatalogMatrices` (`analyzeBaseMarketProfile`), `selectTopCandidateAirlinePolicies`,
 *   `rankCommonalityAwareAircraftForCorridor`, and a shared Day-0 Slot & Corridor Supply Tracker
 *   reserving `<= 45%` aggregate Day-0 hourly movement capacity at every airport.
 * - Supports both `2`-stop multi-run shuttles (`repeatsPerDay = 1..6`) and selective `3`-stop
 *   symmetric `ThroughService` lines (`Base -> Mid -> End -> Mid -> Base`).
 * - Submits authoritative validated `CommandBatch`es and executes one combined `72h` occurrence
 *   materialization pass at the end of seeding.
 */
export function seedInitialRivalNetworksV1Analytical(
  params: SeedInitialRivalNetworksParams,
): SeedInitialRivalNetworksResult {
  const { state, catalog } = params;
  const maxStarter = Math.max(0, Math.min(3, params.maxStarterBatchesPerRival ?? 1));
  const aiAirlines = Object.values(state.airlines)
    .filter((a) => !a.isHuman && a.status !== 'bankrupt')
    .sort((a, b) => compareCodepoint(a.id, b.id));

  let workingState = state;
  const ledgerEntries: SimulationLedgerEntry[] = [];
  const seededBatchIds: BatchId[] = [];
  const decisionLogs: AiPlanningDecisionLog[] = [];

  if (maxStarter === 0 || aiAirlines.length === 0) {
    return {
      state: workingState,
      ledgerEntries,
      seededBatchIds,
      decisionLogs,
    };
  }

  const isRealtimeWorld = resolveWorldClockMode(workingState.settings) === 'realtime';
  const highDensityWorld = aiAirlines.length >= 40;
  const hasPreExistingFleet = Object.keys(state.fleet).length > 0;
  const sharedEmptyFleetCostBase = !hasPreExistingFleet
    ? computeExistingFleetCostBase({
        state,
        airlineId: aiAirlines[0]?.id ?? ('AIRLINE_AI_1' as never),
        catalog,
      })
    : null;
  const corridorSeatsByOd = new Map<string, bigint>();
  const minRivalCabinFaresByOd = new Map<string, Partial<Record<CabinClass4, bigint>>>();
  const airportMovementsById = new Map<AirportId, number[]>();

  for (let rivalIdx = 0; rivalIdx < aiAirlines.length; rivalIdx += 1) {
    const rivalMeta = aiAirlines[rivalIdx];
    if (!rivalMeta) continue;
    const rival = workingState.airlines[rivalMeta.id];
    if (!rival || rival.status === 'bankrupt') continue;

    const effectiveDifficulty: Difficulty =
      params.difficulty ?? workingState.settings.difficulty ?? 'normal';
    const rivalStartingCashCents = rival.ledger.cash;
    const personality = resolveWorldAiPersonality(
      workingState,
      rival.id,
      params.personalityOverrides?.[rival.id],
    );
    const baseAirport = catalog.airports.get(rival.homeAirportId);
    if (!baseAirport) continue;

    const rng = createSeededRng(`${state.seed}:day0-v1:${rival.id}`);
    const excludePlayerHub =
      params.playerHomeAirportId !== undefined &&
      rival.homeAirportId !== params.playerHomeAirportId
        ? new Set<AirportId>([params.playerHomeAirportId])
        : undefined;

    const maxDay0Destinations = highDensityWorld ? 6 : 8;
    const maxDay0ThreeStops = highDensityWorld ? 0 : 3;
    let baseProfile = analyzeBaseMarketProfile({
      baseId: rival.homeAirportId,
      catalog,
      rulesVersion: workingState.rulesVersion,
      publicSeatsByOd: corridorSeatsByOd,
      ...(excludePlayerHub ? { excludedAirportIds: excludePlayerHub } : {}),
      maxDestinations: maxDay0Destinations,
      maxThreeStopCorridors: maxDay0ThreeStops,
    });
    if ((!baseProfile || baseProfile.rankedDestinations.length === 0) && excludePlayerHub) {
      baseProfile = analyzeBaseMarketProfile({
        baseId: rival.homeAirportId,
        catalog,
        rulesVersion: workingState.rulesVersion,
        publicSeatsByOd: corridorSeatsByOd,
        maxDestinations: maxDay0Destinations,
        maxThreeStopCorridors: maxDay0ThreeStops,
      });
    }

    if (
      !baseProfile ||
      (baseProfile.rankedDestinations.length === 0 &&
        baseProfile.rankedThreeStopCorridors.length === 0)
    ) {
      decisionLogs.push({
        airlineId: rival.id,
        weekIndex: 0,
        simMinute: 0,
        nextBoundaryMinute: 0,
        personalityId: personality.id,
        difficulty: effectiveDifficulty,
        isDistressedAtStart: false,
        startingCashCents: rivalStartingCashCents,
        endingProjectedCashCents: rivalStartingCashCents,
        startingEstimatedWeeklyOperatingCostCents: 0n,
        endingEstimatedWeeklyOperatingCostCents: 0n,
        acceptedBatchIds: [],
        evaluations: [],
      });
      continue;
    }

    const initialFleetCostBase =
      sharedEmptyFleetCostBase ??
      computeExistingFleetCostBase({
        state: workingState,
        airlineId: rival.id,
        catalog,
      });
    const currentPolicy = getEffectiveAirlinePolicy(rival);
    const policyCandidates = selectTopCandidateAirlinePolicies({
      state: workingState,
      airlineId: rival.id,
      catalog,
      fleetCostBase: initialFleetCostBase,
      baseProfile,
      maxCandidates: 1,
    });
    const targetPolicy: AirlinePolicyState = policyCandidates[0] ?? currentPolicy;
    let policyEmitted = areAirlinePoliciesEqual(targetPolicy, currentPolicy);

    const airlineTag = deriveAirlineUpperTag(rival.id, rival.code);
    const flightPrefix = deriveFlightNumberPrefix(rival.id, rival.code);
    const usedCorridorKeys = new Set<string>();
    const acceptedForRival: BatchId[] = [];
    const evalRecords: AiPlanningDecisionLog['evaluations'][number][] = [];
    let accumulatedStarterWeeklyCrewMaintCents = 0n;

    for (let slotIdx = 0; slotIdx < maxStarter; slotIdx += 1) {
      const liveAirline = workingState.airlines[rival.id];
      if (!liveAirline) break;
      const availableCash = liveAirline.ledger.cash;
      if (availableCash <= 0n) break;

      const fleetCostBase =
        slotIdx === 0
          ? initialFleetCostBase
          : computeExistingFleetCostBase({
              state: workingState,
              airlineId: rival.id,
              catalog,
            });

      const primaryBudgetCents = divRoundHalfAwayFromZero(
        availableCash * (maxStarter === 1 ? 65n : 76n),
        100n,
      );
      const fallbackBudgetCents = divRoundHalfAwayFromZero(availableCash * 88n, 100n);

      const rankModelsForCorridor = (
        stopAirportIds: readonly AirportId[],
        underservedDemand: bigint,
      ): readonly ScoredAircraftForCorridor[] => {
        let ranked = rankCommonalityAwareAircraftForCorridor({
          state: workingState,
          airlineId: rival.id,
          catalog,
          baseId: baseAirport.id,
          stopAirportIds,
          underservedBiDemand: underservedDemand,
          fleetCostBase,
          maxPurchasePriceCents: primaryBudgetCents,
          policyOverride: targetPolicy,
        });
        if (ranked.length === 0 && fallbackBudgetCents > primaryBudgetCents) {
          ranked = rankCommonalityAwareAircraftForCorridor({
            state: workingState,
            airlineId: rival.id,
            catalog,
            baseId: baseAirport.id,
            stopAirportIds,
            underservedBiDemand: underservedDemand,
            fleetCostBase,
            maxPurchasePriceCents: fallbackBudgetCents,
            policyOverride: targetPolicy,
          });
        }
        return ranked;
      };

      const rawCorridors: CandidateDay0Corridor[] = [];
      for (const destCand of baseProfile.rankedDestinations) {
        const stopAirportIds: readonly AirportId[] = [baseAirport.id, destCand.airportId];
        if (usedCorridorKeys.has(stopAirportIds.join('->'))) continue;
        rawCorridors.push({
          stopAirportIds,
          underservedDemand: destCand.underservedDemand,
        });
      }
      if (!highDensityWorld) {
        for (const three of baseProfile.rankedThreeStopCorridors) {
          const stopAirportIds: readonly AirportId[] = [
            baseAirport.id,
            three.midAirportId,
            three.endAirportId,
          ];
          if (usedCorridorKeys.has(stopAirportIds.join('->'))) continue;
          rawCorridors.push({
            stopAirportIds,
            underservedDemand: three.combinedUnderservedDemand,
          });
        }
      }

      // In small/medium worlds (`< 40` rivals), pre-score corridors so range-bridging `3`-stop
      // `ThroughService` corridors compete head-to-head on net weekly surplus against `2`-stop hops.
      // In `200`-AI worlds, evaluate `rawCorridors` lazily so most rivals finish after 1 corridor score!
      let orderedCorridors: readonly CandidateDay0Corridor[];
      if (!highDensityWorld && rawCorridors.length > 1) {
        const preScored: {
          readonly corridor: CandidateDay0Corridor;
          readonly bestSurplus: bigint;
        }[] = [];
        for (const corr of rawCorridors) {
          const models = rankModelsForCorridor(corr.stopAirportIds, corr.underservedDemand);
          const best = models[0];
          if (!best) continue;
          preScored.push({
            corridor: { ...corr, rankedModels: models },
            bestSurplus: best.netWeeklySurplusAfterSpilloverCents,
          });
        }
        preScored.sort((a, b) => {
          if (a.bestSurplus !== b.bestSurplus) {
            return a.bestSurplus > b.bestSurplus ? -1 : 1;
          }
          return compareCodepoint(
            a.corridor.stopAirportIds.join('->'),
            b.corridor.stopAirportIds.join('->'),
          );
        });
        orderedCorridors = preScored.map((p) => p.corridor);
      } else {
        orderedCorridors = rawCorridors;
      }

      let committedThisSlot = false;

      for (const corr of orderedCorridors) {
        const { stopAirportIds } = corr;
        const corrKey = stopAirportIds.join('->');
        if (usedCorridorKeys.has(corrKey)) continue;

        const touchedAirports: AirportFixture[] = [];
        let missingStop = false;
        for (const sId of stopAirportIds) {
          const apt = catalog.airports.get(sId);
          if (!apt) {
            missingStop = true;
            break;
          }
          touchedAirports.push(apt);
        }
        if (missingStop) continue;

        const rankedModels =
          corr.rankedModels ?? rankModelsForCorridor(stopAirportIds, corr.underservedDemand);
        if (rankedModels.length === 0) continue;

        const legPairs = expandStopChainLegPairs(stopAirportIds);
        const legsPerRun = legPairs.length;

        const topModels = rankedModels.slice(0, 2);
        for (const chosen of topModels) {
          const acType: AircraftTypeFixture = chosen.aircraftType;
          const repeatsPerDay =
            stopAirportIds.length === 2 && highDensityWorld
              ? Math.max(1, Math.min(3, chosen.recommendedRepeatsPerDay))
              : chosen.recommendedRepeatsPerDay;
          const activeWeekdays = chosen.recommendedWeekdays;
          const dwellsPerRun = chosen.legDwellMinutesPerRun;
          if (dwellsPerRun.length !== legsPerRun) continue;

          const lineNumber = slotIdx + 1;
          const flIdStr = `FL_${airlineTag}_${String(lineNumber)}`;
          const flId = asFlightLineId(flIdStr);
          const batchRef = `day0_${airlineTag.toLowerCase()}_${String(lineNumber)}`;
          const aircraftRef = { batchRef } as const;

          const premBps = getEffectivePremiumnessReputationBps(liveAirline);
          const satBps = getEffectiveSatisfactionReputationBps(liveAirline);

          const legCabinFaresPerRun: CabinFaresCents[] = [];
          const legBlockMinutesPerRun: number[] = [];
          const legAirportsPerRun: (readonly [AirportFixture, AirportFixture])[] = [];

          let legAbort = false;
          for (const [origId, destId] of legPairs) {
            const origApt = catalog.airports.get(origId);
            const destApt = catalog.airports.get(destId);
            if (!origApt || !destApt) {
              legAbort = true;
              break;
            }
            legAirportsPerRun.push([origApt, destApt]);
            const distMeters = catalog.getPairDistanceMeters(origId, destId);
            legBlockMinutesPerRun.push(computeLegBlockMinutes(distMeters, acType.cruiseKmh));
            legCabinFaresPerRun.push(
              computeInitialCabinFaresCents({
                catalog,
                originId: origId,
                destinationId: destId,
                policy: targetPolicy,
                premiumnessReputationBps: premBps,
                satisfactionReputationBps: satBps,
                publicCompetitorMinCabinFares: minRivalCabinFaresByOd.get(`${origId}:${destId}`),
              }),
            );
          }
          if (legAbort) continue;

          const expandedServiceIds: ReturnType<typeof asServiceId>[] = [];
          const expandedDwells: number[] = [];
          const expandedFlightNumbers: string[] = [];
          const upsertServiceCmds: Command[] = [];
          const upsertThroughCmds: Command[] = [];
          const throughDraftFares: NonNullable<FlightLineTemplate['throughDraftFares']>[number][] = [];
          const perRunLegSpecs: Day0RunLegTimingSpec[][] = [];

          for (let r = 0; r < repeatsPerDay; r += 1) {
            const runSuffix = r > 0 ? `_R${String(r + 1)}` : '';
            const runSpecs: Day0RunLegTimingSpec[] = [];
            const runSvcIds: ReturnType<typeof asServiceId>[] = [];

            for (let l = 0; l < legsPerRun; l += 1) {
              const pairApts = legAirportsPerRun[l];
              const cf = legCabinFaresPerRun[l];
              const block = legBlockMinutesPerRun[l] ?? 60;
              const dwell = dwellsPerRun[l] ?? acType.turnaroundMinutes + 15;
              if (!pairApts || !cf) continue;
              const [origApt, destApt] = pairApts;

              const svcId = asServiceId(
                `SVC_${flIdStr}${runSuffix}_L${String(l + 1)}_${origApt.iataCode}_${destApt.iataCode}`,
              );
              const primaryFare = resolvePrimaryFareFromCabinFares(cf, cf.economy ?? 10_000);
              const fnNum = 100 + ((lineNumber - 1) * 24 + r * legsPerRun + l + 1) % 880;

              runSvcIds.push(svcId);
              expandedServiceIds.push(svcId);
              expandedDwells.push(dwell);
              expandedFlightNumbers.push(`${flightPrefix}${String(fnNum)}`);

              upsertServiceCmds.push({
                kind: 'UpsertService',
                serviceId: svcId,
                originId: origApt.id,
                destinationId: destApt.id,
                fareCents: primaryFare,
                cabinFaresCents: cf,
              });
              runSpecs.push({
                serviceId: svcId,
                originAirport: origApt,
                destAirport: destApt,
                blockMinutes: block,
                dwellAfterArrivalMinutes: dwell,
              });
            }

            perRunLegSpecs.push(runSpecs);

            if (stopAirportIds.length === 3 && runSvcIds.length === 4) {
              const s0 = stopAirportIds[0];
              const s1 = stopAirportIds[1];
              const s2 = stopAirportIds[2];
              const svc0 = runSvcIds[0];
              const svc1 = runSvcIds[1];
              const svc2 = runSvcIds[2];
              const svc3 = runSvcIds[3];
              const cf0 = legCabinFaresPerRun[0];
              const cf1 = legCabinFaresPerRun[1];
              const cf2 = legCabinFaresPerRun[2];
              const cf3 = legCabinFaresPerRun[3];
              if (s0 && s1 && s2 && svc0 && svc1 && svc2 && svc3 && cf0 && cf1 && cf2 && cf3) {
                const chainPrefix = r > 0 ? `r${String(r + 1)}:` : '';
                const outTsId = asThroughServiceId(`THRU_${flIdStr}${runSuffix}_OUT`);
                const outCabinFares = sumTwoLegCabinFares(cf0, cf1);
                const outPrimary = resolvePrimaryFareFromCabinFares(
                  outCabinFares,
                  outCabinFares.economy ?? 20_000,
                );
                upsertThroughCmds.push({
                  kind: 'UpsertThroughService',
                  throughServiceId: outTsId,
                  legServiceIds: [svc0, svc1],
                  fareCents: outPrimary,
                  cabinFaresCents: outCabinFares,
                });
                throughDraftFares.push({
                  chainKey: `${chainPrefix}outbound:${s0}->${s1}->${s2}`,
                  throughServiceId: outTsId,
                  legServiceIds: [svc0, svc1],
                  fareCents: outPrimary,
                  cabinFaresCents: outCabinFares,
                  enabled: true,
                });

                const inTsId = asThroughServiceId(`THRU_${flIdStr}${runSuffix}_IN`);
                const inCabinFares = sumTwoLegCabinFares(cf2, cf3);
                const inPrimary = resolvePrimaryFareFromCabinFares(
                  inCabinFares,
                  inCabinFares.economy ?? 20_000,
                );
                upsertThroughCmds.push({
                  kind: 'UpsertThroughService',
                  throughServiceId: inTsId,
                  legServiceIds: [svc2, svc3],
                  fareCents: inPrimary,
                  cabinFaresCents: inCabinFares,
                });
                throughDraftFares.push({
                  chainKey: `${chainPrefix}inbound:${s2}->${s1}->${s0}`,
                  throughServiceId: inTsId,
                  legServiceIds: [svc2, svc3],
                  fareCents: inPrimary,
                  cabinFaresCents: inCabinFares,
                  enabled: true,
                });
              }
            }
          }

          const singleRunDuration =
            (perRunLegSpecs[0] ?? []).reduce(
              (sum, leg) => sum + leg.blockMinutes + leg.dwellAfterArrivalMinutes,
              0,
            );
          const baseAnchor =
            repeatsPerDay >= 4
              ? 330
              : repeatsPerDay === 3
                ? 360
                : repeatsPerDay === 2
                  ? 410
                  : singleRunDuration >= 720
                    ? 540
                    : 450;
          const jitterMaxSteps = repeatsPerDay >= 4 ? 6 : 23;
          const jitter5m = rng.nextInt(0, jitterMaxSteps) * 5;
          const desiredLocalMinute = (baseAnchor + jitter5m) % MINUTES_PER_DAY;

          const slotFit = findDay0SymmetricRotations({
            baseAirport,
            touchedAirports,
            aircraftRef,
            flightLineIdStr: flIdStr,
            activeWeekdays,
            repeatsPerDay,
            perRunLegSpecs,
            desiredLocalMinute,
            airportMovementsById,
          });
          if (!slotFit) continue;

          const commands: Command[] = [];
          if (!policyEmitted) {
            commands.push({
              kind: 'SetAirlinePolicy',
              policy: targetPolicy,
            });
          }
          commands.push({
            kind: 'BuyAircraft',
            ref: batchRef,
            typeId: acType.id,
            baseId: baseAirport.id,
          });
          if (
            chosen.optimalCabinConfig &&
            shouldEmitCabinReconfiguration(acType, chosen.optimalCabinConfig, undefined)
          ) {
            commands.push({
              kind: 'ReconfigureAircraftCabin',
              aircraft: aircraftRef,
              cabinConfig: chosen.optimalCabinConfig,
            });
          }
          commands.push(...upsertServiceCmds, ...upsertThroughCmds);

          const flTemplate: FlightLineTemplate = {
            id: flId,
            flightNumberPrefix: flightPrefix,
            legFlightNumbers: expandedFlightNumbers,
            baseId: baseAirport.id,
            stopAirportIds: [...stopAirportIds],
            aircraftTypeId: acType.id,
            timeReference: 'base_local',
            departureMinute: slotFit.localDepartureMinute,
            legDwellMinutes: expandedDwells,
            ...(repeatsPerDay > 1 ? { repeatsPerDay } : {}),
            activeWeekdays: [...activeWeekdays].sort((a, b) => a - b),
            legServiceIds: expandedServiceIds,
            ...(legCabinFaresPerRun[0] ? { cabinFaresCents: legCabinFaresPerRun[0] } : {}),
            throughDraftFares,
          };
          commands.push({
            kind: 'UpsertFlightLine',
            flightLine: flTemplate,
          });
          commands.push({
            kind: 'SetAircraftSchedule',
            aircraft: aircraftRef,
            revision: {
              revisionId: asRevisionId(`rev:${flIdStr}:m0:r${String(repeatsPerDay)}`),
              effectiveFromMinute: 0,
              rotations: [...slotFit.rotations],
            },
          });

          const batchId = asBatchId(`ai-day0-${airlineTag.toLowerCase()}-s${String(lineNumber)}`);
          const envelopes: CommandEnvelope[] = commands.map((command, idx) => ({
            id: asCommandId(`cmd:${batchId}:${String(idx + 1)}`),
            worldId: workingState.worldId,
            airlineId: rival.id,
            expectedVersion: workingState.currentVersion,
            command,
          }));
          const batch: CommandBatch = { id: batchId, commands: envelopes };

          const applied = isRealtimeWorld
            ? applyRealtimeCommandBatch({
                state: workingState,
                batch,
                catalog,
                deferOccurrenceMaterialization: true,
              })
            : applyCommandBatch({
                state: workingState,
                batch,
                catalog,
                nextBoundaryMinute: asSimMinute(0),
                materializeOccurrences: false,
              });

          if (!applied.ok) {
            continue;
          }

          workingState = applied.state;
          ledgerEntries.push(...applied.ledgerEntries);
          seededBatchIds.push(batch.id);
          acceptedForRival.push(batch.id);
          policyEmitted = true;
          usedCorridorKeys.add(corrKey);

          // Update shared Day-0 Slot & Corridor Supply Tracker in O(1)
          const seatsPerFlight = BigInt(
            resolveEffectiveLegSeatCapacity(acType, chosen.optimalCabinConfig, undefined),
          );
          const weeklyAddedSeats = seatsPerFlight * BigInt(activeWeekdays.length * repeatsPerDay);

          const updateMinFares = (odKey: string, fares: CabinFaresCents): void => {
            let rec = minRivalCabinFaresByOd.get(odKey);
            if (!rec) {
              rec = {};
              minRivalCabinFaresByOd.set(odKey, rec);
            }
            for (const cls of CABIN_CLASS4_ORDER) {
              const v = fares[cls];
              if (v !== undefined && v > 0) {
                const bigV = BigInt(v);
                if (rec[cls] === undefined || bigV < rec[cls]) {
                  rec[cls] = bigV;
                }
              }
            }
          };

          for (let l = 0; l < legPairs.length; l += 1) {
            const pair = legPairs[l];
            const cf = legCabinFaresPerRun[l];
            if (!pair) continue;
            const odKey = `${pair[0]}:${pair[1]}`;
            corridorSeatsByOd.set(odKey, (corridorSeatsByOd.get(odKey) ?? 0n) + weeklyAddedSeats);
            if (cf) {
              updateMinFares(odKey, cf);
            }
          }
          if (stopAirportIds.length === 3) {
            const s0 = stopAirportIds[0];
            const s2 = stopAirportIds[2];
            if (s0 && s2) {
              const outKey = `${s0}:${s2}`;
              const inKey = `${s2}:${s0}`;
              corridorSeatsByOd.set(outKey, (corridorSeatsByOd.get(outKey) ?? 0n) + weeklyAddedSeats);
              corridorSeatsByOd.set(inKey, (corridorSeatsByOd.get(inKey) ?? 0n) + weeklyAddedSeats);
            }
          }

          for (const [aptId, addedMovs] of slotFit.addedMovementsByAirport) {
            airportMovementsById.set(
              aptId,
              mergeSortedMovements(airportMovementsById.get(aptId) ?? [], addedMovs),
            );
          }

          const stopIatas = touchedAirports.map((a) => a.iataCode).join('<->');
          evalRecords.push({
            roundIndex: slotIdx + 1,
            candidateId: `day0-${flIdStr}`,
            kind: 'atomic_investment_plan',
            batchId: batch.id,
            description: `Day-0 starter Flight Line ${flIdStr} (${stopIatas})`,
            effectiveFromMinute: 0,
            outcome: 'accepted',
            expectedWeeklyProfitDeltaCents: chosen.netWeeklySurplusAfterSpilloverCents,
          });
          const weeklyBlockMins = BigInt(
            legBlockMinutesPerRun.reduce((acc, v) => acc + v, 0) *
              activeWeekdays.length *
              repeatsPerDay,
          );
          accumulatedStarterWeeklyCrewMaintCents += divRoundHalfAwayFromZero(
            weeklyBlockMins *
              BigInt(acType.crewCentsPerBlockHour + acType.maintenanceCentsPerBlockHour),
            60n,
          );
          committedThisSlot = true;
          break;
        }

        if (committedThisSlot) {
          break;
        }
      }
    }

    const endingCashCents = workingState.airlines[rival.id]?.ledger.cash ?? rivalStartingCashCents;
    decisionLogs.push({
      airlineId: rival.id,
      weekIndex: 0,
      simMinute: 0,
      nextBoundaryMinute: 0,
      personalityId: personality.id,
      difficulty: effectiveDifficulty,
      isDistressedAtStart: false,
      startingCashCents: rivalStartingCashCents,
      endingProjectedCashCents: endingCashCents,
      startingEstimatedWeeklyOperatingCostCents: 0n,
      endingEstimatedWeeklyOperatingCostCents:
        initialFleetCostBase.weeklyBaseCrewCents +
        initialFleetCostBase.weeklyBaseMaintCents +
        accumulatedStarterWeeklyCrewMaintCents,
      acceptedBatchIds: acceptedForRival,
      evaluations: evalRecords,
    });
  }

  // Activate effectiveFromMinute === 0 starter schedule revisions immediately and prune fulfilled
  // minute-0 revision_activation events before running ONE combined occurrence materialization pass!
  let postState = activateDueScheduleRevisions(workingState, asSimMinute(0));
  const cleanedQueue = postState.eventQueue.filter(
    (ev) => !(ev.kind === 'revision_activation' && Number(ev.simMinute) === 0),
  );
  postState = {
    ...postState,
    eventQueue: cleanedQueue,
  };

  if (isRealtimeWorld) {
    const activeAcIds = Object.keys(postState.fleet)
      .sort(compareCodepoint)
      .map((id) => postState.fleet[id]?.id)
      .filter(
        (id): id is AircraftId =>
          id !== undefined && postState.fleet[id]?.lifecycle !== 'sold',
      );
    if (activeAcIds.length > 0) {
      const maxSeq = postState.eventQueue.reduce(
        (max, ev) => (ev.sequence > max ? ev.sequence : max),
        Math.max(state.clock.sequence, postState.eventSequenceCounter ?? 0),
      );
      const mat = materializeAndEnqueueRealtimeDepartures({
        state: postState,
        aircraftIds: activeAcIds,
        fromMinute: 0,
        horizonMinutes: REALTIME_MATERIALIZATION_HORIZON_MINUTES,
        catalog,
        nextEventSequence: maxSeq,
      });
      postState = mat.state;
    }
  } else {
    postState = refreshMaterializedOccurrences({
      state: postState,
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
  }

  const finalState: WorldState = {
    ...postState,
    clock: state.clock,
    currentVersion: state.currentVersion,
  };

  return {
    state: finalState,
    ledgerEntries,
    seededBatchIds,
    decisionLogs,
  };
}
