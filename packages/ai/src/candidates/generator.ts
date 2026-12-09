import {
  asBatchId,
  asCommandId,
  asRevisionId,
  asServiceId,
  asThroughServiceId,
  compareCodepoint,
  divRoundHalfAwayFromZero,
  mulDivRoundHalfAwayFromZero,
  type AircraftId,
  type AircraftRef,
  type AircraftTypeFixture,
  type AirlineId,
  type AirportId,
  type Command,
  type CommandBatch,
  type CommandEnvelope,
  type RotationTemplate,
  type SeededRng,
  type ServiceId,
  type ThroughServiceId,
} from '@airline-tycoon/shared';
import {
  MAX_THROUGH_DETOUR_DENOMINATOR,
  MAX_THROUGH_DETOUR_NUMERATOR,
  MAX_THROUGH_DWELL_MINUTES,
  MAX_THROUGH_ELAPSED_MINUTES,
  computeEarliestUnfrozenTransitionMinute,
  computeReferenceFareCents,
  getOrderedAircraftRevisions,
  getStaticCatalogOdDemandTable,
  validateAirportAircraftCompatibility,
  validatePhysicalLegFeasibility,
  type AircraftState,
  type CatalogIndex,
  type CommercialServiceState,
  type WorldState,
} from '@airline-tycoon/simulation';
import {
  classifyAircraftCategory,
  type AiDifficultyBudget,
  type AiPersonalityProfile,
} from '../policy/personalities.js';
import type { AiPlanningSnapshot } from '../policy/snapshot.js';
import {
  AI_LOCAL_DEPARTURE_ANCHOR_MINUTES,
  AI_SCHEDULE_PATTERNS,
  getPatternLocalDays,
  localDayAndMinuteToUtcMinuteOfWeek,
  proposeNonDestructiveNearestSlotRotations,
  type AiSchedulePattern,
  type ProposedPhysicalLegSpec,
} from './slots.js';

export type AiCandidateKind =
  | 'fare_adjustment'
  | 'schedule_addition'
  | 'schedule_removal'
  | 'route_exit'
  | 'fleet_downsize'
  | 'atomic_investment_plan';

export type AiRotationTopology = 'out_and_back' | 'triangle';

export interface AiCandidatePlan {
  readonly candidateId: string;
  readonly kind: AiCandidateKind;
  readonly description: string;
  readonly batch: CommandBatch;
  readonly topology?: AiRotationTopology;
  readonly touchedOdMarkets: readonly string[];
  readonly effectiveFromMinute: number;
  /** Deterministic tie-break draw assigned in canonical candidateId order. */
  readonly tieBreakDraw: number;
}

export interface GenerateAiCandidatesParams {
  readonly snapshot: AiPlanningSnapshot;
  readonly workingState: WorldState;
  readonly catalog: CatalogIndex;
  readonly personality: AiPersonalityProfile;
  readonly budget: AiDifficultyBudget;
  readonly rng: SeededRng;
  readonly roundIndex: number;
  /**
   * Aircraft IDs that existed in the airline's fleet at the start of this planning week.
   * Subsequent action rounds in the same week only target these pre-existing IDs so separate
   * batches never depend on cross-carrier aircraft ID allocation order at phase 40.
   */
  readonly preExistingOwnAircraftIds: ReadonlySet<AircraftId>;
  readonly isDistressed: boolean;
  /** Optional airports to exclude from destination selection (used only during initial world seeding to avoid crowding player's home hub). */
  readonly excludedAirportIds?: ReadonlySet<AirportId>;
}

function sanitizeIdToken(raw: string): string {
  return raw.replace(/[^A-Za-z0-9._:-]/g, '_');
}

function compactIdSlug(raw: string, maxLen = 24): string {
  const clean = sanitizeIdToken(raw);
  if (clean.length <= maxLen) {
    return clean;
  }
  let hash = 0x811c_9dc5;
  for (let i = 0; i < clean.length; i += 1) {
    hash ^= clean.charCodeAt(i);
    hash = Math.imul(hash, 0x0100_0193) >>> 0;
  }
  const hex = hash.toString(16).padStart(8, '0');
  return `${clean.slice(0, Math.max(1, maxLen - 9))}_${hex}`;
}

function makeBatchFromCommands(params: {
  readonly batchIdRaw: string;
  readonly worldId: WorldState['worldId'];
  readonly airlineId: AirlineId;
  readonly expectedVersion: number;
  readonly commands: readonly Command[];
}): CommandBatch {
  const batchId = asBatchId(compactIdSlug(params.batchIdRaw, 84));
  const envelopes: CommandEnvelope[] = params.commands.map((command, idx) => ({
    id: asCommandId(
      compactIdSlug(`cmd:${batchId}:${String(idx + 1)}`, 112),
    ),
    worldId: params.worldId,
    airlineId: params.airlineId,
    expectedVersion: params.expectedVersion,
    command,
  }));
  return {
    id: batchId,
    commands: envelopes,
  };
}

function resolveOrDraftServiceForPair(params: {
  readonly state: WorldState;
  readonly airlineId: AirlineId;
  readonly originId: AirportId;
  readonly destinationId: AirportId;
  readonly defaultFareCents: number;
  readonly weekIndex: number;
}): {
  readonly serviceId: ServiceId;
  readonly fareCents: number;
  readonly needsUpsert: boolean;
} {
  const { state, airlineId, originId, destinationId, defaultFareCents, weekIndex } = params;

  // Reuse active owned service on exact (originId, destinationId) if available.
  const existingActive = Object.values(state.services)
    .filter(
      (s) =>
        s.airlineId === airlineId &&
        s.originId === originId &&
        s.destinationId === destinationId &&
        s.lifecycle === 'active' &&
        s.discontinueEffectiveMinute === null,
    )
    .sort((a, b) => compareCodepoint(a.id, b.id))[0];

  if (existingActive) {
    return {
      serviceId: existingActive.id,
      fareCents: Number(existingActive.fareCents),
      needsUpsert: false,
    };
  }

  const baseId = sanitizeIdToken(`svc:${airlineId}:${originId}:${destinationId}`);
  let candidateId = baseId;
  if (state.services[candidateId] !== undefined) {
    let suffix = weekIndex;
    candidateId = `${baseId}:w${String(suffix)}`;
    while (state.services[candidateId] !== undefined) {
      suffix += 1;
      candidateId = `${baseId}:w${String(suffix)}`;
    }
  }

  return {
    serviceId: asServiceId(candidateId.slice(0, 120)),
    fareCents: defaultFareCents,
    needsUpsert: true,
  };
}

function resolveOrDraftThroughServiceForLegs(params: {
  readonly state: WorldState;
  readonly airlineId: AirlineId;
  readonly legServiceIds: readonly [ServiceId, ServiceId];
  readonly originId: AirportId;
  readonly destinationId: AirportId;
  readonly defaultFareCents: number;
  readonly weekIndex: number;
}): {
  readonly throughServiceId: ThroughServiceId;
  readonly fareCents: number;
  readonly needsUpsert: boolean;
} {
  const {
    state,
    airlineId,
    legServiceIds,
    originId,
    destinationId,
    defaultFareCents,
    weekIndex,
  } = params;

  const existingActive = Object.values(state.throughServices)
    .filter(
      (ts) =>
        ts.airlineId === airlineId &&
        ts.lifecycle === 'active' &&
        ts.discontinueEffectiveMinute === null &&
        ts.legServiceIds.length === 2 &&
        ts.legServiceIds[0] === legServiceIds[0] &&
        ts.legServiceIds[1] === legServiceIds[1],
    )
    .sort((a, b) => compareCodepoint(a.id, b.id))[0];

  if (existingActive) {
    return {
      throughServiceId: existingActive.id,
      fareCents: Number(existingActive.fareCents),
      needsUpsert: false,
    };
  }

  const baseId = sanitizeIdToken(`tsvc:${airlineId}:${originId}:${destinationId}`);
  let candidateId = baseId;
  if (state.throughServices[candidateId] !== undefined) {
    let suffix = weekIndex;
    candidateId = `${baseId}:w${String(suffix)}`;
    while (state.throughServices[candidateId] !== undefined) {
      suffix += 1;
      candidateId = `${baseId}:w${String(suffix)}`;
    }
  }

  return {
    throughServiceId: asThroughServiceId(candidateId.slice(0, 120)),
    fareCents: defaultFareCents,
    needsUpsert: true,
  };
}

function computeTargetInitialFareCents(params: {
  readonly catalog: CatalogIndex;
  readonly originId: AirportId;
  readonly destinationId: AirportId;
  readonly personality: AiPersonalityProfile;
  readonly publicCompetitorMinFareCents?: bigint | null;
}): number {
  const dist = params.catalog.getPairDistanceMeters(params.originId, params.destinationId);
  const refFare = computeReferenceFareCents(dist);
  let target = mulDivRoundHalfAwayFromZero(
    refFare,
    BigInt(params.personality.initialFareMultiplierBps),
    10_000n,
  );
  if (
    params.publicCompetitorMinFareCents !== undefined &&
    params.publicCompetitorMinFareCents !== null &&
    params.publicCompetitorMinFareCents > 0n
  ) {
    // Anchor near public market pricing without extreme undercutting.
    const compAdjusted = mulDivRoundHalfAwayFromZero(
      params.publicCompetitorMinFareCents,
      9_800n,
      10_000n,
    );
    const floorRef = mulDivRoundHalfAwayFromZero(refFare, 7_500n, 10_000n);
    const blended = divRoundHalfAwayFromZero(target + compAdjusted, 2n);
    target = blended > floorRef ? blended : floorRef;
  }
  const clamped = target < 500n ? 500n : target > 50_000_000n ? 50_000_000n : target;
  return Number(clamped);
}

interface RawDraftCandidate {
  readonly candidateId: string;
  readonly kind: AiCandidateKind;
  readonly description: string;
  readonly batch: CommandBatch;
  readonly topology?: AiRotationTopology;
  readonly touchedOdMarkets: readonly string[];
  readonly effectiveFromMinute: number;
}

function buildPublicSeatsAndMinFareIndex(
  state: WorldState,
  catalog: CatalogIndex,
): {
  readonly publicSeatsByOd: ReadonlyMap<string, bigint>;
  readonly minFareByOd: ReadonlyMap<string, bigint>;
} {
  const seatsByOd = new Map<string, bigint>();
  const minFareByOd = new Map<string, bigint>();

  for (const svc of Object.values(state.services)) {
    if (svc.lifecycle === 'discontinued') continue;
    const odKey = `${svc.originId}:${svc.destinationId}`;
    const prevMin = minFareByOd.get(odKey);
    if (prevMin === undefined || svc.fareCents < prevMin) {
      minFareByOd.set(odKey, svc.fareCents);
    }
  }

  for (const ac of Object.values(state.fleet)) {
    if (ac.lifecycle !== 'active' || ac.retirementEffectiveMinute !== null) continue;
    const acType = catalog.aircraftTypes.get(ac.typeId);
    if (!acType) continue;
    const revs = getOrderedAircraftRevisions(state.schedules[ac.id]);
    const finalRev = revs[revs.length - 1];
    if (!finalRev) continue;
    for (const rot of finalRev.rotations) {
      for (const leg of rot.legs) {
        const svc = state.services[leg.serviceId];
        if (!svc || svc.lifecycle === 'discontinued') continue;
        const odKey = `${svc.originId}:${svc.destinationId}`;
        seatsByOd.set(odKey, (seatsByOd.get(odKey) ?? 0n) + BigInt(acType.economySeats));
      }
    }
  }

  return { publicSeatsByOd: seatsByOd, minFareByOd };
}

function rankAircraftTypesForRoute(params: {
  readonly catalog: CatalogIndex;
  readonly baseId: AirportId;
  readonly legPairs: readonly (readonly [AirportId, AirportId])[];
  readonly personality: AiPersonalityProfile;
  readonly weeklyTargetDemandPerLeg: bigint;
  readonly maxPurchasePriceCents?: bigint;
}): AircraftTypeFixture[] {
  const { catalog, baseId, legPairs, personality, weeklyTargetDemandPerLeg, maxPurchasePriceCents } =
    params;
  const baseAirport = catalog.airports.get(baseId);
  if (!baseAirport) return [];

  const feasible: AircraftTypeFixture[] = [];
  for (const acType of [...catalog.aircraftTypes.values()].sort((a, b) =>
    compareCodepoint(a.id, b.id),
  )) {
    if (
      maxPurchasePriceCents !== undefined &&
      BigInt(acType.purchasePriceCents) > maxPurchasePriceCents
    ) {
      continue;
    }
    if (validateAirportAircraftCompatibility(baseAirport, acType) !== null) {
      continue;
    }
    const allLegsOk = legPairs.every(([orig, dest]) =>
      validatePhysicalLegFeasibility({
        catalog,
        originId: orig,
        destinationId: dest,
        aircraftType: acType,
      }).ok,
    );
    if (allLegsOk) {
      feasible.push(acType);
    }
  }

  // Desired single-flight seats around weeklyDemand / 7 (daily equivalent), clamped to sensible range.
  const targetSeats = Number(
    weeklyTargetDemandPerLeg <= 350n
      ? 75n
      : weeklyTargetDemandPerLeg >= 3_000n
        ? 300n
        : divRoundHalfAwayFromZero(weeklyTargetDemandPerLeg, 7n),
  );

  return feasible.sort((a, b) => {
    const catA = classifyAircraftCategory(a);
    const catB = classifyAircraftCategory(b);
    const prefA = personality.preferredCategories.indexOf(catA);
    const prefB = personality.preferredCategories.indexOf(catB);
    if (prefA !== prefB) {
      return prefA - prefB;
    }
    const fitA = Math.abs(a.economySeats - targetSeats);
    const fitB = Math.abs(b.economySeats - targetSeats);
    if (fitA !== fitB) {
      return fitA - fitB;
    }
    return compareCodepoint(a.id, b.id);
  });
}

function allocateUniqueRevisionId(
  state: WorldState,
  aircraftIdOrTag: string,
  baseRevIdRaw: string,
): ReturnType<typeof asRevisionId> {
  const sched = state.schedules[aircraftIdOrTag];
  const usedIds = new Set<string>();
  if (sched) {
    if (sched.activeRevision) usedIds.add(sched.activeRevision.revisionId);
    for (const p of sched.pendingRevisions) usedIds.add(p.revisionId);
    for (const a of sched.archivedRevisions ?? []) usedIds.add(a.revisionId);
  }
  const cleanBase = compactIdSlug(baseRevIdRaw, 46);
  let candidate = cleanBase;
  let counter = 1;
  while (usedIds.has(candidate)) {
    counter += 1;
    candidate = `${cleanBase}_${String(counter)}`;
  }
  return asRevisionId(candidate);
}

/**
 * Generates bounded, deterministic, time-aware AI candidate `CommandBatch` plans across:
 * 1. `+10%` / `-10%` fare changes on active standalone and through-services
 * 2. Timetable removals, effective-dated route exits (`CancelThroughService` + `CancelService` + `SetAircraftSchedule`),
 *    and fleet downsizing (`SellAircraft` when idle/unassigned at base, or future-effective `RetireAircraft`)
 * 3. Out-and-back (`Base -> A -> Base`) and Triangle (`Base -> A -> B -> Base`) rotations on spare existing tails
 *    using local anchors `07:00, 09:30, 13:30, 17:30, 21:00` and `daily`/`weekday`/`three-day` patterns
 *    with non-destructive nearest-slot proposals
 * 4. Atomic Investment Plans (`BuyAircraft` `{ ref: batchRef }` + `UpsertService`s + optional `UpsertThroughService`
 *    + `SetAircraftSchedule` `{ batchRef }`).
 */
export function generateAiCandidatePlans(
  params: GenerateAiCandidatesParams,
): readonly AiCandidatePlan[] {
  const {
    snapshot,
    workingState,
    catalog,
    personality,
    budget,
    rng,
    roundIndex,
    preExistingOwnAircraftIds,
    isDistressed,
  } = params;

  const airlineId = snapshot.self.airlineId;
  const airline = workingState.airlines[airlineId];
  if (!airline || airline.status === 'bankrupt') {
    return [];
  }

  const nextBoundaryMinute = snapshot.nextBoundaryMinute;
  const nextBoundaryNum = Number(nextBoundaryMinute);
  const weekIndex = snapshot.weekIndex;
  const homeAirportId = airline.homeAirportId;
  const homeAirport = catalog.airports.get(homeAirportId);
  if (!homeAirport) {
    return [];
  }

  const availableCashCents = airline.ledger.cash;
  const { publicSeatsByOd, minFareByOd } = buildPublicSeatsAndMinFareIndex(workingState, catalog);
  const staticDemand = getStaticCatalogOdDemandTable(catalog, workingState.rulesVersion);

  const fareDrafts: RawDraftCandidate[] = [];
  const downsizeAndExitDrafts: RawDraftCandidate[] = [];
  const existingScheduleAddDrafts: RawDraftCandidate[] = [];
  const investmentDrafts: RawDraftCandidate[] = [];

  // Gather active own fleet (restricted to pre-existing tails for per-tail schedule/downsize edits).
  const activeOwnPreExistingFleet: AircraftState[] = Object.keys(workingState.fleet)
    .sort(compareCodepoint)
    .map((id) => workingState.fleet[id])
    .filter(
      (ac): ac is AircraftState =>
        Boolean(
          ac &&
            ac.ownerAirlineId === airlineId &&
            ac.lifecycle === 'active' &&
            ac.retirementEffectiveMinute === null &&
            preExistingOwnAircraftIds.has(ac.id),
        ),
    );

  // Collect services currently referenced by any active non-retiring own tail's final revision.
  const activeScheduledServiceIds = new Set<ServiceId>();
  for (const ac of Object.values(workingState.fleet)) {
    if (
      ac.ownerAirlineId !== airlineId ||
      ac.lifecycle !== 'active' ||
      ac.retirementEffectiveMinute !== null
    ) {
      continue;
    }
    const revs = getOrderedAircraftRevisions(workingState.schedules[ac.id]);
    const finalRev = revs[revs.length - 1];
    if (!finalRev) continue;
    for (const rot of finalRev.rotations) {
      for (const leg of rot.legs) {
        activeScheduledServiceIds.add(leg.serviceId);
      }
    }
  }

  // -------------------------------------------------------------------------
  // 1. Fare Changes (+10% and -10% on active standalone & through-services)
  // -------------------------------------------------------------------------
  const activeOwnServices = Object.values(workingState.services)
    .filter(
      (s) =>
        s.airlineId === airlineId &&
        s.lifecycle === 'active' &&
        s.discontinueEffectiveMinute === null &&
        activeScheduledServiceIds.has(s.id),
    )
    .sort((a, b) => compareCodepoint(a.id, b.id));

  for (const svc of activeOwnServices) {
    const odKey = `${svc.originId}:${svc.destinationId}`;
    for (const [tag, factorNum] of [
      ['plus10', 110n],
      ['minus10', 90n],
    ] as const) {
      const nextFareBig = mulDivRoundHalfAwayFromZero(svc.fareCents, factorNum, 100n);
      const nextFare = Number(nextFareBig < 100n ? 100n : nextFareBig);
      if (BigInt(nextFare) === svc.fareCents) continue;

      const candId = `fare:svc:${svc.id}:${tag}:r${String(roundIndex)}`;
      const batch = makeBatchFromCommands({
        batchIdRaw: `b:${airlineId}:w${String(weekIndex)}:r${String(roundIndex)}:fsvc:${svc.id}:${tag}`,
        worldId: workingState.worldId,
        airlineId,
        expectedVersion: workingState.currentVersion,
        commands: [
          {
            kind: 'UpsertService',
            serviceId: svc.id,
            originId: svc.originId,
            destinationId: svc.destinationId,
            fareCents: nextFare,
          },
        ],
      });

      fareDrafts.push({
        candidateId: candId,
        kind: 'fare_adjustment',
        description: `Adjust standalone fare ${tag === 'plus10' ? '+10%' : '-10%'} on ${svc.id} (${odKey}) to ${String(nextFare)}c`,
        batch,
        touchedOdMarkets: [odKey],
        effectiveFromMinute: nextBoundaryNum,
      });
    }
  }

  const activeOwnThroughServices = Object.values(workingState.throughServices)
    .filter(
      (ts) =>
        ts.airlineId === airlineId &&
        ts.lifecycle === 'active' &&
        ts.discontinueEffectiveMinute === null &&
        ts.legServiceIds.every((id) => activeScheduledServiceIds.has(id)),
    )
    .sort((a, b) => compareCodepoint(a.id, b.id));

  for (const ts of activeOwnThroughServices) {
    const firstSvc = workingState.services[ts.legServiceIds[0] ?? ''];
    const lastSvc = workingState.services[ts.legServiceIds[ts.legServiceIds.length - 1] ?? ''];
    if (!firstSvc || !lastSvc) continue;
    const odKey = `${firstSvc.originId}:${lastSvc.destinationId}`;

    for (const [tag, factorNum] of [
      ['plus10', 110n],
      ['minus10', 90n],
    ] as const) {
      const nextFareBig = mulDivRoundHalfAwayFromZero(ts.fareCents, factorNum, 100n);
      const nextFare = Number(nextFareBig < 100n ? 100n : nextFareBig);
      if (BigInt(nextFare) === ts.fareCents) continue;

      const candId = `fare:tsvc:${ts.id}:${tag}:r${String(roundIndex)}`;
      const batch = makeBatchFromCommands({
        batchIdRaw: `b:${airlineId}:w${String(weekIndex)}:r${String(roundIndex)}:ftsvc:${ts.id}:${tag}`,
        worldId: workingState.worldId,
        airlineId,
        expectedVersion: workingState.currentVersion,
        commands: [
          {
            kind: 'UpsertThroughService',
            throughServiceId: ts.id,
            legServiceIds: [...ts.legServiceIds],
            fareCents: nextFare,
          },
        ],
      });

      fareDrafts.push({
        candidateId: candId,
        kind: 'fare_adjustment',
        description: `Adjust through-service fare ${tag === 'plus10' ? '+10%' : '-10%'} on ${ts.id} (${odKey}) to ${String(nextFare)}c`,
        batch,
        touchedOdMarkets: [odKey],
        effectiveFromMinute: nextBoundaryNum,
      });
    }
  }

  // -------------------------------------------------------------------------
  // 2. Fleet Downsizing (SellAircraft / RetireAircraft), Timetable Removals & Route Exit
  // -------------------------------------------------------------------------
  for (const ac of activeOwnPreExistingFleet) {
    const sched = workingState.schedules[ac.id];
    const orderedRevs = getOrderedAircraftRevisions(sched);
    const finalRev = orderedRevs[orderedRevs.length - 1] ?? null;
    const hasAssignedRotations =
      Boolean(sched?.activeRevision && sched.activeRevision.rotations.length > 0) ||
      Boolean(sched?.pendingRevisions.some((r) => r.rotations.length > 0));

    if (!hasAssignedRotations) {
      // Unassigned tail: immediate SellAircraft if idle at maintenanceBase, else future-effective RetireAircraft.
      const hasCommitments = Object.values(workingState.occurrences).some(
        (occ) =>
          occ.aircraftId === ac.id &&
          (Number(occ.departureMinute) >= nextBoundaryNum ||
            Number(occ.arrivalMinute) > nextBoundaryNum),
      );
      if (
        !hasCommitments &&
        ac.currentAirportId === ac.maintenanceBaseId &&
        Number(ac.groundOccupancyUntilMinute) <= nextBoundaryNum
      ) {
        const candId = `downsize:sell:${ac.id}:r${String(roundIndex)}`;
        downsizeAndExitDrafts.push({
          candidateId: candId,
          kind: 'fleet_downsize',
          description: `Immediately sell idle unassigned aircraft ${ac.id} at base ${ac.maintenanceBaseId}`,
          batch: makeBatchFromCommands({
            batchIdRaw: `b:${airlineId}:w${String(weekIndex)}:r${String(roundIndex)}:sell:${ac.id}`,
            worldId: workingState.worldId,
            airlineId,
            expectedVersion: workingState.currentVersion,
            commands: [{ kind: 'SellAircraft', aircraftId: ac.id }],
          }),
          touchedOdMarkets: [],
          effectiveFromMinute: nextBoundaryNum,
        });
      } else {
        const safeRetire = computeEarliestUnfrozenTransitionMinute({
          state: workingState,
          aircraftId: ac.id,
          nextBoundaryMinute,
          catalog,
          proposedRotations: [],
        });
        const effMin = Math.max(nextBoundaryNum, Number(safeRetire.earliestEffectiveMinute));
        const candId = `downsize:retire:${ac.id}:r${String(roundIndex)}`;
        downsizeAndExitDrafts.push({
          candidateId: candId,
          kind: 'fleet_downsize',
          description: `Stage future-effective RetireAircraft on ${ac.id} effective minute ${String(effMin)}`,
          batch: makeBatchFromCommands({
            batchIdRaw: `b:${airlineId}:w${String(weekIndex)}:r${String(roundIndex)}:retire:${ac.id}`,
            worldId: workingState.worldId,
            airlineId,
            expectedVersion: workingState.currentVersion,
            commands: [
              {
                kind: 'RetireAircraft',
                aircraftId: ac.id,
                effectiveFromMinute: effMin,
              },
            ],
          }),
          touchedOdMarkets: [],
          effectiveFromMinute: effMin,
        });
      }
      continue;
    }

    // Active scheduled tail:
    // (a) Future-effective RetireAircraft candidate after safe base return
    const safeRetire = computeEarliestUnfrozenTransitionMinute({
      state: workingState,
      aircraftId: ac.id,
      nextBoundaryMinute,
      catalog,
      proposedRotations: [],
    });
    const retireEffMin = Math.max(nextBoundaryNum, Number(safeRetire.earliestEffectiveMinute));
    const touchedByTail = new Set<string>();
    for (const rot of finalRev?.rotations ?? []) {
      for (const leg of rot.legs) {
        const svc = workingState.services[leg.serviceId];
        if (svc) touchedByTail.add(`${svc.originId}:${svc.destinationId}`);
      }
    }
    downsizeAndExitDrafts.push({
      candidateId: `downsize:retire:${ac.id}:r${String(roundIndex)}`,
      kind: 'fleet_downsize',
      description: `Retire scheduled aircraft ${ac.id} after safe base return at minute ${String(retireEffMin)}`,
      batch: makeBatchFromCommands({
        batchIdRaw: `b:${airlineId}:w${String(weekIndex)}:r${String(roundIndex)}:retire:${ac.id}`,
        worldId: workingState.worldId,
        airlineId,
        expectedVersion: workingState.currentVersion,
        commands: [
          {
            kind: 'RetireAircraft',
            aircraftId: ac.id,
            effectiveFromMinute: retireEffMin,
          },
        ],
      }),
      touchedOdMarkets: [...touchedByTail].sort(compareCodepoint),
      effectiveFromMinute: retireEffMin,
    });

    // (b) Timetable frequency reduction (thin self-contained Base -> ... -> Base loops when >= 4 exist)
    const allBaseClosed =
      Boolean(finalRev && finalRev.rotations.length >= 4) &&
      (finalRev?.rotations ?? []).every((rot) => {
        const firstSvc = workingState.services[rot.legs[0]?.serviceId ?? ''];
        const lastSvc =
          workingState.services[rot.legs[rot.legs.length - 1]?.serviceId ?? ''];
        return (
          firstSvc?.originId === ac.maintenanceBaseId &&
          lastSvc?.destinationId === ac.maintenanceBaseId
        );
      });
    if (finalRev && allBaseClosed) {
      const reducedRotations = finalRev.rotations.filter((_, idx) => idx % 2 === 0);
      if (reducedRotations.length > 0 && reducedRotations.length < finalRev.rotations.length) {
        const safeReduce = computeEarliestUnfrozenTransitionMinute({
          state: workingState,
          aircraftId: ac.id,
          nextBoundaryMinute,
          catalog,
          proposedRotations: reducedRotations,
        });
        const effMin = Math.max(nextBoundaryNum, Number(safeReduce.earliestEffectiveMinute));
        const revId = allocateUniqueRevisionId(
          workingState,
          ac.id,
          `rev:${airlineId}:w${String(weekIndex)}:r${String(roundIndex)}:trim:${ac.id}`,
        );
        downsizeAndExitDrafts.push({
          candidateId: `sched:trim:${ac.id}:r${String(roundIndex)}`,
          kind: 'schedule_removal',
          description: `Reduce weekly frequency on ${ac.id} from ${String(finalRev.rotations.length)} to ${String(reducedRotations.length)} rotations effective ${String(effMin)}`,
          batch: makeBatchFromCommands({
            batchIdRaw: `b:${airlineId}:w${String(weekIndex)}:r${String(roundIndex)}:trim:${ac.id}`,
            worldId: workingState.worldId,
            airlineId,
            expectedVersion: workingState.currentVersion,
            commands: [
              {
                kind: 'SetAircraftSchedule',
                aircraft: { aircraftId: ac.id },
                revision: {
                  revisionId: revId,
                  effectiveFromMinute: effMin,
                  rotations: reducedRotations,
                },
              },
            ],
          }),
          touchedOdMarkets: [...touchedByTail].sort(compareCodepoint),
          effectiveFromMinute: effMin,
        });
      }
    }
  }

  // (c) Route Exit candidates: group rotations by distinct unordered service-set signature so circular loops
  //     (Base->A->Base or Base->A->B->Base) exit cleanly together with dependent through-services.
  const routeLoopGroups = new Map<
    string,
    {
      readonly serviceIds: Set<ServiceId>;
      readonly touchedAircraftIds: Set<AircraftId>;
    }
  >();

  for (const ac of activeOwnPreExistingFleet) {
    const revs = getOrderedAircraftRevisions(workingState.schedules[ac.id]);
    const finalRev = revs[revs.length - 1];
    if (!finalRev || finalRev.rotations.length === 0) continue;

    for (const rot of finalRev.rotations) {
      const legSvcIds = [...new Set(rot.legs.map((l) => l.serviceId))].sort(compareCodepoint);
      if (legSvcIds.length === 0) continue;
      const sig = legSvcIds.join('+');
      const existing = routeLoopGroups.get(sig);
      if (existing) {
        for (const s of legSvcIds) existing.serviceIds.add(s);
        existing.touchedAircraftIds.add(ac.id);
      } else {
        routeLoopGroups.set(sig, {
          serviceIds: new Set(legSvcIds),
          touchedAircraftIds: new Set([ac.id]),
        });
      }
    }
  }

  for (const [sig, group] of [...routeLoopGroups.entries()].sort((a, b) =>
    compareCodepoint(a[0], b[0]),
  )) {
    // Only cancel services that will no longer be referenced by any OTHER kept rotation across own fleet.
    const removedSvcSet = group.serviceIds;
    const stillUsedElsewhere = new Set<ServiceId>();
    for (const ac of Object.values(workingState.fleet)) {
      if (
        ac.ownerAirlineId !== airlineId ||
        ac.lifecycle !== 'active' ||
        ac.retirementEffectiveMinute !== null
      ) {
        continue;
      }
      const revs = getOrderedAircraftRevisions(workingState.schedules[ac.id]);
      const finalRev = revs[revs.length - 1];
      if (!finalRev) continue;
      for (const rot of finalRev.rotations) {
        const usesGroup = rot.legs.some((l) => removedSvcSet.has(l.serviceId));
        if (!usesGroup) {
          for (const leg of rot.legs) {
            stillUsedElsewhere.add(leg.serviceId);
          }
        }
      }
    }

    // If non-pre-existing newly bought aircraft in this same week use this service, skip exiting it now.
    let usedByNewThisWeek = false;
    for (const ac of Object.values(workingState.fleet)) {
      if (ac.ownerAirlineId !== airlineId || preExistingOwnAircraftIds.has(ac.id)) continue;
      const revs = getOrderedAircraftRevisions(workingState.schedules[ac.id]);
      for (const rev of revs) {
        if (rev.rotations.some((rot) => rot.legs.some((l) => removedSvcSet.has(l.serviceId)))) {
          usedByNewThisWeek = true;
        }
      }
    }
    if (usedByNewThisWeek) continue;

    const scheduleCommands: Command[] = [];
    let maxCutoffMinute = nextBoundaryNum;

    for (const acId of [...group.touchedAircraftIds].sort(compareCodepoint)) {
      const revs = getOrderedAircraftRevisions(workingState.schedules[acId]);
      const finalRev = revs[revs.length - 1];
      if (!finalRev) continue;
      const remainingRotations = finalRev.rotations.filter(
        (rot) => !rot.legs.some((l) => removedSvcSet.has(l.serviceId)),
      );
      const safeInfo = computeEarliestUnfrozenTransitionMinute({
        state: workingState,
        aircraftId: acId,
        nextBoundaryMinute,
        catalog,
        proposedRotations: remainingRotations,
      });
      const effMin = Math.max(nextBoundaryNum, Number(safeInfo.earliestEffectiveMinute));
      if (effMin > maxCutoffMinute) {
        maxCutoffMinute = effMin;
      }
      const revId = allocateUniqueRevisionId(
        workingState,
        acId,
        `rev:${airlineId}:w${String(weekIndex)}:r${String(roundIndex)}:exit:${acId}:${sig.slice(0, 24)}`,
      );
      scheduleCommands.push({
        kind: 'SetAircraftSchedule',
        aircraft: { aircraftId: acId },
        revision: {
          revisionId: revId,
          effectiveFromMinute: effMin,
          rotations: remainingRotations,
        },
      });
    }

    const servicesToCancel = [...removedSvcSet]
      .filter((svcId) => {
        const svc = workingState.services[svcId];
        return (
          Boolean(svc && svc.lifecycle === 'active' && svc.discontinueEffectiveMinute === null) &&
          !stillUsedElsewhere.has(svcId)
        );
      })
      .sort(compareCodepoint);

    const cancelSvcSet = new Set(servicesToCancel);
    const dependentThroughToCancel = Object.values(workingState.throughServices)
      .filter(
        (ts) =>
          ts.airlineId === airlineId &&
          ts.lifecycle === 'active' &&
          ts.discontinueEffectiveMinute === null &&
          ts.legServiceIds.some((legId) => cancelSvcSet.has(legId)),
      )
      .map((ts) => ts.id)
      .sort(compareCodepoint);

    const exitCommands: Command[] = [
      ...scheduleCommands,
      ...dependentThroughToCancel.map(
        (throughServiceId): Command => ({
          kind: 'CancelThroughService',
          throughServiceId,
          effectiveFromMinute: maxCutoffMinute,
        }),
      ),
      ...servicesToCancel.map(
        (serviceId): Command => ({
          kind: 'CancelService',
          serviceId,
          effectiveFromMinute: maxCutoffMinute,
        }),
      ),
    ];

    if (exitCommands.length === 0) continue;

    const touchedOds = new Set<string>();
    for (const svcId of removedSvcSet) {
      const svc = workingState.services[svcId];
      if (svc) touchedOds.add(`${svc.originId}:${svc.destinationId}`);
    }
    for (const tsId of dependentThroughToCancel) {
      const ts = workingState.throughServices[tsId];
      if (!ts) continue;
      const f = workingState.services[ts.legServiceIds[0] ?? ''];
      const l = workingState.services[ts.legServiceIds[ts.legServiceIds.length - 1] ?? ''];
      if (f && l) touchedOds.add(`${f.originId}:${l.destinationId}`);
    }

    const slug = sanitizeIdToken(sig).slice(0, 36);
    downsizeAndExitDrafts.push({
      candidateId: `exit:${slug}:r${String(roundIndex)}`,
      kind: 'route_exit',
      description: `Exit route loop [${[...touchedOds].join(', ')}] effective minute ${String(maxCutoffMinute)}`,
      batch: makeBatchFromCommands({
        batchIdRaw: `b:${airlineId}:w${String(weekIndex)}:r${String(roundIndex)}:exit:${slug}`,
        worldId: workingState.worldId,
        airlineId,
        expectedVersion: workingState.currentVersion,
        commands: exitCommands,
      }),
      touchedOdMarkets: [...touchedOds].sort(compareCodepoint),
      effectiveFromMinute: maxCutoffMinute,
    });
  }

  // -------------------------------------------------------------------------
  // 3. Rank Candidate Out-and-Back Destinations & Triangle Pairs from Home Base
  // -------------------------------------------------------------------------
  // Determine preferred fleet category range envelope so regional specialists prioritize regional-range spokes
  // and long-haul flagship carriers prioritize medium/long-haul trunks before falling back to other markets.
  const primaryCategory = personality.preferredCategories[0];
  let primaryCategoryMaxRangeMeters = 0;
  for (const acType of catalog.aircraftTypes.values()) {
    if (
      classifyAircraftCategory(acType) === primaryCategory &&
      acType.rangeMeters > primaryCategoryMaxRangeMeters
    ) {
      primaryCategoryMaxRangeMeters = acType.rangeMeters;
    }
  }

  const fitsPrimaryRangeEnvelope = (maxLegDistanceMeters: number): boolean => {
    if (primaryCategoryMaxRangeMeters <= 0) return true;
    if (primaryCategory === 'widebody') {
      return (
        maxLegDistanceMeters >= 2_000_000 &&
        maxLegDistanceMeters <= primaryCategoryMaxRangeMeters
      );
    }
    return maxLegDistanceMeters <= primaryCategoryMaxRangeMeters;
  };

  interface RankedDestination {
    readonly airportId: AirportId;
    readonly fitsPrimaryEnvelope: boolean;
    readonly biDirectionalPotential: bigint;
    readonly underservedDemand: bigint;
  }

  const candidateDestinations: RankedDestination[] = [];
  for (const apt of catalog.sortedAirports) {
    if (
      apt.id === homeAirportId ||
      apt.runwayCount <= 0 ||
      apt.movementsPerHour <= 0 ||
      params.excludedAirportIds?.has(apt.id)
    ) {
      continue;
    }
    const outDemand =
      staticDemand.getPairBaseDemand(homeAirportId, apt.id)?.weeklyPotentialDemand ?? 0n;
    const backDemand =
      staticDemand.getPairBaseDemand(apt.id, homeAirportId)?.weeklyPotentialDemand ?? 0n;
    const biPotential = outDemand + backDemand;
    if (biPotential <= 0n) continue;

    const distMeters = catalog.getPairDistanceMeters(homeAirportId, apt.id);
    const outSeats = publicSeatsByOd.get(`${homeAirportId}:${apt.id}`) ?? 0n;
    const backSeats = publicSeatsByOd.get(`${apt.id}:${homeAirportId}`) ?? 0n;
    const unservedOut = outDemand > outSeats ? outDemand - outSeats : 0n;
    const unservedBack = backDemand > backSeats ? backDemand - backSeats : 0n;

    candidateDestinations.push({
      airportId: apt.id,
      fitsPrimaryEnvelope: fitsPrimaryRangeEnvelope(distMeters),
      biDirectionalPotential: biPotential,
      underservedDemand: unservedOut + unservedBack,
    });
  }

  candidateDestinations.sort((a, b) => {
    if (a.fitsPrimaryEnvelope !== b.fitsPrimaryEnvelope) {
      return a.fitsPrimaryEnvelope ? -1 : 1;
    }
    if (a.underservedDemand !== b.underservedDemand) {
      return a.underservedDemand > b.underservedDemand ? -1 : 1;
    }
    if (a.biDirectionalPotential !== b.biDirectionalPotential) {
      return a.biDirectionalPotential > b.biDirectionalPotential ? -1 : 1;
    }
    return compareCodepoint(a.airportId, b.airportId);
  });

  const selectedDestinations = candidateDestinations.slice(0, budget.maxMarketDestinations);

  // Build ranked Triangle pairs (Base -> A -> B -> Base) from top candidate destinations.
  interface RankedTriangle {
    readonly stopA: AirportId;
    readonly stopB: AirportId;
    readonly fitsPrimaryEnvelope: boolean;
    readonly throughBaseToBValid: boolean;
    readonly throughAToBaseValid: boolean;
    readonly combinedOpportunity: bigint;
  }

  const trianglePool = candidateDestinations.slice(
    0,
    Math.min(candidateDestinations.length, Math.max(6, budget.maxMarketDestinations)),
  );
  const candidateTriangles: RankedTriangle[] = [];

  for (const first of trianglePool) {
    for (const second of trianglePool) {
      if (first.airportId === second.airportId) continue;
      const stopA = first.airportId;
      const stopB = second.airportId;

      const dBaseA = catalog.getPairDistanceMeters(homeAirportId, stopA);
      const dAB = catalog.getPairDistanceMeters(stopA, stopB);
      const dBBase = catalog.getPairDistanceMeters(stopB, homeAirportId);
      const dBaseBDirect = catalog.getPairDistanceMeters(homeAirportId, stopB);
      const dABaseDirect = catalog.getPairDistanceMeters(stopA, homeAirportId);

      const throughBaseToBValid =
        BigInt(dBaseA + dAB) * MAX_THROUGH_DETOUR_DENOMINATOR <=
        BigInt(dBaseBDirect) * MAX_THROUGH_DETOUR_NUMERATOR;
      const throughAToBaseValid =
        BigInt(dAB + dBBase) * MAX_THROUGH_DETOUR_DENOMINATOR <=
        BigInt(dABaseDirect) * MAX_THROUGH_DETOUR_NUMERATOR;

      if (!throughBaseToBValid && !throughAToBaseValid) {
        continue;
      }

      const demBaseA =
        staticDemand.getPairBaseDemand(homeAirportId, stopA)?.weeklyPotentialDemand ?? 0n;
      const demAB = staticDemand.getPairBaseDemand(stopA, stopB)?.weeklyPotentialDemand ?? 0n;
      const demBBase =
        staticDemand.getPairBaseDemand(stopB, homeAirportId)?.weeklyPotentialDemand ?? 0n;
      if (demAB <= 0n) continue;

      const demBaseB = throughBaseToBValid
        ? (staticDemand.getPairBaseDemand(homeAirportId, stopB)?.weeklyPotentialDemand ?? 0n)
        : 0n;
      const demABase = throughAToBaseValid
        ? (staticDemand.getPairBaseDemand(stopA, homeAirportId)?.weeklyPotentialDemand ?? 0n)
        : 0n;

      const opp =
        (demBaseA > (publicSeatsByOd.get(`${homeAirportId}:${stopA}`) ?? 0n)
          ? demBaseA - (publicSeatsByOd.get(`${homeAirportId}:${stopA}`) ?? 0n)
          : 0n) +
        (demAB > (publicSeatsByOd.get(`${stopA}:${stopB}`) ?? 0n)
          ? demAB - (publicSeatsByOd.get(`${stopA}:${stopB}`) ?? 0n)
          : 0n) +
        (demBBase > (publicSeatsByOd.get(`${stopB}:${homeAirportId}`) ?? 0n)
          ? demBBase - (publicSeatsByOd.get(`${stopB}:${homeAirportId}`) ?? 0n)
          : 0n) +
        divRoundHalfAwayFromZero(demBaseB + demABase, 2n);

      const maxTriLegMeters = Math.max(dBaseA, dAB, dBBase);
      candidateTriangles.push({
        stopA,
        stopB,
        fitsPrimaryEnvelope: fitsPrimaryRangeEnvelope(maxTriLegMeters),
        throughBaseToBValid,
        throughAToBaseValid,
        combinedOpportunity: opp,
      });
    }
  }

  candidateTriangles.sort((a, b) => {
    if (a.fitsPrimaryEnvelope !== b.fitsPrimaryEnvelope) {
      return a.fitsPrimaryEnvelope ? -1 : 1;
    }
    if (a.combinedOpportunity !== b.combinedOpportunity) {
      return a.combinedOpportunity > b.combinedOpportunity ? -1 : 1;
    }
    const cmpA = compareCodepoint(a.stopA, b.stopA);
    return cmpA !== 0 ? cmpA : compareCodepoint(a.stopB, b.stopB);
  });

  const effectiveMaxTriangles = personality.prefersTriangles
    ? budget.maxTrianglePairs
    : selectedDestinations.length >= 2
      ? 0
      : Math.min(1, budget.maxTrianglePairs);
  const selectedTriangles = candidateTriangles.slice(0, effectiveMaxTriangles);

  // Select anchors and patterns within difficulty budget (seeded permutation of secondary anchors for diversity).
  const anchorChoices: number[] =
    budget.maxAnchorsPerPattern >= AI_LOCAL_DEPARTURE_ANCHOR_MINUTES.length
      ? [...AI_LOCAL_DEPARTURE_ANCHOR_MINUTES]
      : [
          AI_LOCAL_DEPARTURE_ANCHOR_MINUTES[0],
          ...rng
            .shuffle(AI_LOCAL_DEPARTURE_ANCHOR_MINUTES.slice(1))
            .slice(0, Math.max(0, budget.maxAnchorsPerPattern - 1)),
        ];

  const patternChoices: readonly AiSchedulePattern[] = AI_SCHEDULE_PATTERNS.slice(
    0,
    budget.maxPatternsPerRoute,
  );

  // Helper to assemble commands + nearest-slot schedule for either an existing tail or a BuyAircraft batchRef.
  const tryBuildRouteScheduleDraft = (opts: {
    readonly topology: AiRotationTopology;
    readonly legPairs: readonly (readonly [AirportId, AirportId])[];
    readonly enableThroughBaseToB: boolean;
    readonly enableThroughAToBase: boolean;
    readonly targetAircraft:
      | { readonly mode: 'existing'; readonly aircraft: AircraftState; readonly existingRotations: readonly RotationTemplate[] }
      | { readonly mode: 'buy'; readonly aircraftType: AircraftTypeFixture };
    readonly pattern: AiSchedulePattern;
    readonly localAnchorMinute: number;
    readonly tagSlug: string;
  }): RawDraftCandidate | null => {
    const aircraftType =
      opts.targetAircraft.mode === 'buy'
        ? opts.targetAircraft.aircraftType
        : catalog.aircraftTypes.get(opts.targetAircraft.aircraft.typeId);
    if (!aircraftType) return null;

    const baseId =
      opts.targetAircraft.mode === 'buy'
        ? homeAirportId
        : opts.targetAircraft.aircraft.maintenanceBaseId;
    const baseApt = catalog.airports.get(baseId);
    if (!baseApt) return null;

    // Validate physical feasibility for every leg on this aircraft type.
    const blockMinutesByLeg: number[] = [];
    for (const [orig, dest] of opts.legPairs) {
      const feas = validatePhysicalLegFeasibility({
        catalog,
        originId: orig,
        destinationId: dest,
        aircraftType,
      });
      if (!feas.ok) return null;
      blockMinutesByLeg.push(feas.value.blockMinutes);
    }

    const commands: Command[] = [];
    const batchRef = `buy_${opts.tagSlug}`.slice(0, 60);
    const aircraftRef: AircraftRef =
      opts.targetAircraft.mode === 'buy'
        ? { batchRef }
        : { aircraftId: opts.targetAircraft.aircraft.id };

    if (opts.targetAircraft.mode === 'buy') {
      commands.push({
        kind: 'BuyAircraft',
        ref: batchRef,
        typeId: aircraftType.id,
        baseId,
      });
    }

    // Draft or reuse standalone physical services.
    const servicesWithDrafts: Record<string, CommercialServiceState> = {
      ...workingState.services,
    };
    const draftedLegServices: ServiceId[] = [];
    const touchedOds = new Set<string>();
    const upsertedServiceIds = new Set<string>();

    for (const [orig, dest] of opts.legPairs) {
      const odKey = `${orig}:${dest}`;
      touchedOds.add(odKey);
      const defaultFare = computeTargetInitialFareCents({
        catalog,
        originId: orig,
        destinationId: dest,
        personality,
        publicCompetitorMinFareCents: minFareByOd.get(odKey) ?? null,
      });
      const resolved = resolveOrDraftServiceForPair({
        state: { ...workingState, services: servicesWithDrafts },
        airlineId,
        originId: orig,
        destinationId: dest,
        defaultFareCents: defaultFare,
        weekIndex,
      });
      draftedLegServices.push(resolved.serviceId);

      if (resolved.needsUpsert && !upsertedServiceIds.has(resolved.serviceId)) {
        upsertedServiceIds.add(resolved.serviceId);
        commands.push({
          kind: 'UpsertService',
          serviceId: resolved.serviceId,
          originId: orig,
          destinationId: dest,
          fareCents: resolved.fareCents,
        });
        servicesWithDrafts[resolved.serviceId] = {
          id: resolved.serviceId,
          airlineId,
          originId: orig,
          destinationId: dest,
          fareCents: BigInt(resolved.fareCents),
          fareHistory: [{ fareCents: BigInt(resolved.fareCents), effectiveAtMinute: nextBoundaryMinute }],
          lifecycle: 'active',
          discontinueEffectiveMinute: null,
        };
      }
    }

    // Optionally pair UpsertThroughService on eligible triangle legs where turnaround <= 180m and detour <= 2.5x.
    if (
      opts.topology === 'triangle' &&
      opts.legPairs.length === 3 &&
      aircraftType.turnaroundMinutes <= MAX_THROUGH_DWELL_MINUTES
    ) {
      const leg0Svc = draftedLegServices[0];
      const leg1Svc = draftedLegServices[1];
      const leg2Svc = draftedLegServices[2];
      const pair0 = opts.legPairs[0];
      const pair1 = opts.legPairs[1];
      const pair2 = opts.legPairs[2];
      const b0 = blockMinutesByLeg[0] ?? 0;
      const b1 = blockMinutesByLeg[1] ?? 0;
      const b2 = blockMinutesByLeg[2] ?? 0;

      if (
        opts.enableThroughBaseToB &&
        leg0Svc &&
        leg1Svc &&
        pair0 &&
        pair1 &&
        b0 + aircraftType.turnaroundMinutes + b1 <= MAX_THROUGH_ELAPSED_MINUTES
      ) {
        const thruOrig = pair0[0];
        const thruDest = pair1[1];
        const thruOd = `${thruOrig}:${thruDest}`;
        touchedOds.add(thruOd);
        const thruFare = computeTargetInitialFareCents({
          catalog,
          originId: thruOrig,
          destinationId: thruDest,
          personality,
          publicCompetitorMinFareCents: minFareByOd.get(thruOd) ?? null,
        });
        const tsDraft = resolveOrDraftThroughServiceForLegs({
          state: workingState,
          airlineId,
          legServiceIds: [leg0Svc, leg1Svc],
          originId: thruOrig,
          destinationId: thruDest,
          defaultFareCents: thruFare,
          weekIndex,
        });
        if (tsDraft.needsUpsert) {
          commands.push({
            kind: 'UpsertThroughService',
            throughServiceId: tsDraft.throughServiceId,
            legServiceIds: [leg0Svc, leg1Svc],
            fareCents: tsDraft.fareCents,
          });
        }
      }

      if (
        opts.enableThroughAToBase &&
        leg1Svc &&
        leg2Svc &&
        pair1 &&
        pair2 &&
        b1 + aircraftType.turnaroundMinutes + b2 <= MAX_THROUGH_ELAPSED_MINUTES
      ) {
        const thruOrig = pair1[0];
        const thruDest = pair2[1];
        const thruOd = `${thruOrig}:${thruDest}`;
        touchedOds.add(thruOd);
        const thruFare = computeTargetInitialFareCents({
          catalog,
          originId: thruOrig,
          destinationId: thruDest,
          personality,
          publicCompetitorMinFareCents: minFareByOd.get(thruOd) ?? null,
        });
        const tsDraft = resolveOrDraftThroughServiceForLegs({
          state: workingState,
          airlineId,
          legServiceIds: [leg1Svc, leg2Svc],
          originId: thruOrig,
          destinationId: thruDest,
          defaultFareCents: thruFare,
          weekIndex,
        });
        if (tsDraft.needsUpsert) {
          commands.push({
            kind: 'UpsertThroughService',
            throughServiceId: tsDraft.throughServiceId,
            legServiceIds: [leg1Svc, leg2Svc],
            fareCents: tsDraft.fareCents,
          });
        }
      }
    }

    const proposedLegSpecs: ProposedPhysicalLegSpec[] = opts.legPairs.map(([orig, dest], idx) => {
      const svcId = draftedLegServices[idx];
      const blockMin = blockMinutesByLeg[idx];
      if (!svcId || blockMin === undefined) {
        throw new Error('Missing leg service or block time');
      }
      return {
        serviceId: svcId,
        originId: orig,
        destinationId: dest,
        blockMinutes: blockMin,
        dwellAfterArrivalMinutes: aircraftType.turnaroundMinutes,
      };
    });

    // Try primary local days for pattern (and alternate Tue/Thu/Sat for three-day when primary collides on an existing tail).
    const dayVariants =
      opts.pattern === 'three-day' && opts.targetAircraft.mode === 'existing'
        ? [getPatternLocalDays(opts.pattern, false), getPatternLocalDays(opts.pattern, true)]
        : [getPatternLocalDays(opts.pattern, false)];

    let slotProposal: ReturnType<typeof proposeNonDestructiveNearestSlotRotations> = null;
    for (const localDays of dayVariants) {
      const desiredUtcDeps = localDays.map((day) =>
        localDayAndMinuteToUtcMinuteOfWeek(day, opts.localAnchorMinute, baseApt.utcOffsetMinutes),
      );
      slotProposal = proposeNonDestructiveNearestSlotRotations({
        state: workingState,
        catalog,
        aircraftRef,
        ...(opts.targetAircraft.mode === 'existing'
          ? { existingAircraftId: opts.targetAircraft.aircraft.id }
          : {}),
        aircraftType,
        maintenanceBaseId: baseId,
        servicesWithDrafts,
        existingKeptRotations:
          opts.targetAircraft.mode === 'existing' ? opts.targetAircraft.existingRotations : [],
        proposedLegSpecs,
        desiredUtcDepartures: desiredUtcDeps,
        maxShiftMinutes: budget.maxSlotShiftMinutes,
        rotationIdPrefix: compactIdSlug(
          `rt_w${String(weekIndex)}r${String(roundIndex)}_${opts.tagSlug}`,
          26,
        ),
        nextBoundaryMinute,
      });
      if (slotProposal) {
        break;
      }
    }

    if (!slotProposal) {
      return null;
    }

    let effectiveFromMinute = nextBoundaryNum;
    if (opts.targetAircraft.mode === 'existing') {
      const transition = computeEarliestUnfrozenTransitionMinute({
        state: workingState,
        aircraftId: opts.targetAircraft.aircraft.id,
        nextBoundaryMinute,
        catalog,
        proposedRotations: slotProposal.rotations,
      });
      effectiveFromMinute = Math.max(nextBoundaryNum, Number(transition.earliestEffectiveMinute));
    }

    const revOwnerKey =
      opts.targetAircraft.mode === 'existing' ? opts.targetAircraft.aircraft.id : batchRef;
    const revisionId = allocateUniqueRevisionId(
      workingState,
      revOwnerKey,
      `rev:${airlineId}:w${String(weekIndex)}:r${String(roundIndex)}:${opts.tagSlug}`,
    );

    commands.push({
      kind: 'SetAircraftSchedule',
      aircraft: aircraftRef,
      revision: {
        revisionId,
        effectiveFromMinute,
        rotations: [...slotProposal.rotations],
      },
    });

    const batch = makeBatchFromCommands({
      batchIdRaw: `b:${airlineId}:w${String(weekIndex)}:r${String(roundIndex)}:${opts.tagSlug}`,
      worldId: workingState.worldId,
      airlineId,
      expectedVersion: workingState.currentVersion,
      commands,
    });

    const isBuy = opts.targetAircraft.mode === 'buy';
    const routeLabel = opts.legPairs.map(([o, d], i) => (i === 0 ? `${o}->${d}` : d)).join('->');
    const anchorHH = String(Math.floor(opts.localAnchorMinute / 60)).padStart(2, '0');
    const anchorMM = String(opts.localAnchorMinute % 60).padStart(2, '0');

    return {
      candidateId: `${isBuy ? 'invest' : 'add'}:${opts.topology}:${opts.tagSlug}:r${String(roundIndex)}`,
      kind: isBuy ? 'atomic_investment_plan' : 'schedule_addition',
      topology: opts.topology,
      description: `${isBuy ? `Buy ${aircraftType.id} + schedule` : `Add schedule on ${opts.targetAircraft.aircraft.id}`} ${opts.topology} ${routeLabel} (${opts.pattern} @ ${anchorHH}:${anchorMM} local, shift=${String(slotProposal.totalAbsShiftMinutes)}m, eff=${String(effectiveFromMinute)})`,
      batch,
      touchedOdMarkets: [...touchedOds].sort(compareCodepoint),
      effectiveFromMinute,
    };
  };

  // -------------------------------------------------------------------------
  // 4. Timetable Additions on Spare / Under-Utilized Pre-Existing Own Tails
  // -------------------------------------------------------------------------
  const spareExistingTails: {
    readonly aircraft: AircraftState;
    readonly existingRotations: readonly RotationTemplate[];
  }[] = [];

  for (const ac of activeOwnPreExistingFleet) {
    const revs = getOrderedAircraftRevisions(workingState.schedules[ac.id]);
    const finalRev = revs[revs.length - 1] ?? null;
    const existingRots = finalRev?.rotations ?? [];
    if (existingRots.length <= 4 && ac.maintenanceBaseId === homeAirportId) {
      spareExistingTails.push({ aircraft: ac, existingRotations: existingRots });
    }
  }

  for (const spare of spareExistingTails.slice(0, 2)) {
    // Out-and-back additions on spare tail
    for (const dest of selectedDestinations.slice(0, 4)) {
      const legPairs: readonly (readonly [AirportId, AirportId])[] = [
        [homeAirportId, dest.airportId],
        [dest.airportId, homeAirportId],
      ];
      const pattern = spare.existingRotations.length === 0 ? 'daily' : 'three-day';
      for (const anchor of anchorChoices.slice(0, 2)) {
        const draft = tryBuildRouteScheduleDraft({
          topology: 'out_and_back',
          legPairs,
          enableThroughBaseToB: false,
          enableThroughAToBase: false,
          targetAircraft: {
            mode: 'existing',
            aircraft: spare.aircraft,
            existingRotations: spare.existingRotations,
          },
          pattern,
          localAnchorMinute: anchor,
          tagSlug: sanitizeIdToken(
            `ex_${spare.aircraft.id}_${dest.airportId}_${pattern}_${String(anchor)}`,
          ),
        });
        if (draft) {
          existingScheduleAddDrafts.push(draft);
          break;
        }
      }
    }

    // Triangle additions on spare tail
    for (const tri of selectedTriangles.slice(0, 2)) {
      const legPairs: readonly (readonly [AirportId, AirportId])[] = [
        [homeAirportId, tri.stopA],
        [tri.stopA, tri.stopB],
        [tri.stopB, homeAirportId],
      ];
      const pattern = spare.existingRotations.length === 0 ? 'daily' : 'three-day';
      for (const anchor of anchorChoices.slice(0, 2)) {
        const draft = tryBuildRouteScheduleDraft({
          topology: 'triangle',
          legPairs,
          enableThroughBaseToB: tri.throughBaseToBValid,
          enableThroughAToBase: tri.throughAToBaseValid,
          targetAircraft: {
            mode: 'existing',
            aircraft: spare.aircraft,
            existingRotations: spare.existingRotations,
          },
          pattern,
          localAnchorMinute: anchor,
          tagSlug: sanitizeIdToken(
            `extri_${spare.aircraft.id}_${tri.stopA}_${tri.stopB}_${pattern}_${String(anchor)}`,
          ),
        });
        if (draft) {
          existingScheduleAddDrafts.push(draft);
          break;
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // 5. Atomic Investment Plans (BuyAircraft + UpsertService + [UpsertThroughService] + SetAircraftSchedule)
  // -------------------------------------------------------------------------
  if (availableCashCents > 0n && !isDistressed) {
    // Out-and-back Atomic Investment Plans
    for (const dest of selectedDestinations) {
      const legPairs: readonly (readonly [AirportId, AirportId])[] = [
        [homeAirportId, dest.airportId],
        [dest.airportId, homeAirportId],
      ];
      const rankedTypes = rankAircraftTypesForRoute({
        catalog,
        baseId: homeAirportId,
        legPairs,
        personality,
        weeklyTargetDemandPerLeg: divRoundHalfAwayFromZero(dest.underservedDemand, 2n),
        maxPurchasePriceCents: availableCashCents,
      });

      for (const acType of rankedTypes.slice(0, 2)) {
        let addedForType = 0;
        for (const pattern of patternChoices) {
          for (const anchor of anchorChoices) {
            const draft = tryBuildRouteScheduleDraft({
              topology: 'out_and_back',
              legPairs,
              enableThroughBaseToB: false,
              enableThroughAToBase: false,
              targetAircraft: { mode: 'buy', aircraftType: acType },
              pattern,
              localAnchorMinute: anchor,
              tagSlug: sanitizeIdToken(
                `buy_${acType.id}_${dest.airportId}_${pattern}_${String(anchor)}`,
              ),
            });
            if (draft) {
              investmentDrafts.push(draft);
              addedForType += 1;
              break;
            }
          }
          if (addedForType >= 2) break;
        }
      }
    }

    // Triangle Atomic Investment Plans (Base -> A -> B -> Base + optional UpsertThroughService)
    for (const tri of selectedTriangles) {
      const legPairs: readonly (readonly [AirportId, AirportId])[] = [
        [homeAirportId, tri.stopA],
        [tri.stopA, tri.stopB],
        [tri.stopB, homeAirportId],
      ];
      const rankedTypes = rankAircraftTypesForRoute({
        catalog,
        baseId: homeAirportId,
        legPairs,
        personality,
        weeklyTargetDemandPerLeg: divRoundHalfAwayFromZero(tri.combinedOpportunity, 3n),
        maxPurchasePriceCents: availableCashCents,
      });

      for (const acType of rankedTypes.slice(0, 2)) {
        for (const pattern of patternChoices) {
          let built = false;
          for (const anchor of anchorChoices) {
            const draft = tryBuildRouteScheduleDraft({
              topology: 'triangle',
              legPairs,
              enableThroughBaseToB: tri.throughBaseToBValid,
              enableThroughAToBase: tri.throughAToBaseValid,
              targetAircraft: { mode: 'buy', aircraftType: acType },
              pattern,
              localAnchorMinute: anchor,
              tagSlug: sanitizeIdToken(
                `buytri_${acType.id}_${tri.stopA}_${tri.stopB}_${pattern}_${String(anchor)}`,
              ),
            });
            if (draft) {
              investmentDrafts.push(draft);
              built = true;
              break;
            }
          }
          if (built) break;
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // 6. Balanced Family Quota Selection Within Difficulty Evaluation Budget
  // -------------------------------------------------------------------------
  const maxTotal = budget.maxEvaluatedCandidatesPerRound;
  const selectedRaw: RawDraftCandidate[] = [];
  const seenIds = new Set<string>();

  const takeUpTo = (pool: readonly RawDraftCandidate[], limit: number) => {
    let taken = 0;
    for (const item of pool) {
      if (taken >= limit || selectedRaw.length >= maxTotal) break;
      if (seenIds.has(item.candidateId)) continue;
      seenIds.add(item.candidateId);
      selectedRaw.push(item);
      taken += 1;
    }
  };

  if (activeOwnPreExistingFleet.length === 0) {
    // Zero existing fleet: dedicate full budget to atomic investment plans (interleaving triangles & out-and-back).
    const triInvest = investmentDrafts.filter((c) => c.topology === 'triangle');
    const oabInvest = investmentDrafts.filter((c) => c.topology !== 'triangle');
    const triQuota = personality.prefersTriangles
      ? Math.max(2, Math.floor(maxTotal / 3))
      : Math.max(1, Math.floor(maxTotal / 4));
    takeUpTo(triInvest, triQuota);
    takeUpTo(oabInvest, maxTotal - selectedRaw.length);
    takeUpTo(triInvest, maxTotal - selectedRaw.length);
  } else if (isDistressed) {
    // Distressed airline: prioritize downsizing, route exits, and fare adjustments first.
    takeUpTo(downsizeAndExitDrafts, Math.ceil(maxTotal * 0.6));
    takeUpTo(fareDrafts, Math.ceil(maxTotal * 0.3));
    takeUpTo(existingScheduleAddDrafts, maxTotal - selectedRaw.length);
    takeUpTo(downsizeAndExitDrafts, maxTotal - selectedRaw.length);
  } else {
    const downQuota = Math.min(4, Math.max(2, Math.floor(maxTotal * 0.2)));
    const fareQuota = Math.max(2, Math.floor(maxTotal * 0.25));
    const addQuota = Math.max(2, Math.floor(maxTotal * 0.2));
    const invQuota = Math.max(4, maxTotal - downQuota - fareQuota - addQuota);

    // Rotate fare & downsize candidate lists deterministically by week when lists exceed their quota
    // so large networks sample different services/aircraft across weeks without flooding each round.
    const fareOffset =
      fareDrafts.length > fareQuota ? (weekIndex * 3 + roundIndex - 1) % fareDrafts.length : 0;
    const rotatedFares =
      fareOffset > 0
        ? [...fareDrafts.slice(fareOffset), ...fareDrafts.slice(0, fareOffset)]
        : fareDrafts;
    const downOffset =
      downsizeAndExitDrafts.length > downQuota
        ? (weekIndex * 2 + roundIndex - 1) % downsizeAndExitDrafts.length
        : 0;
    const rotatedDownsizes =
      downOffset > 0
        ? [
            ...downsizeAndExitDrafts.slice(downOffset),
            ...downsizeAndExitDrafts.slice(0, downOffset),
          ]
        : downsizeAndExitDrafts;

    takeUpTo(rotatedDownsizes, downQuota);
    takeUpTo(rotatedFares, fareQuota);
    takeUpTo(existingScheduleAddDrafts, addQuota);

    const triInvest = investmentDrafts.filter((c) => c.topology === 'triangle');
    const oabInvest = investmentDrafts.filter((c) => c.topology !== 'triangle');
    const triSubQuota = Math.max(1, Math.floor(invQuota / 3));
    takeUpTo(triInvest, triSubQuota);
    takeUpTo(oabInvest, invQuota - Math.min(triInvest.length, triSubQuota));

    // Roll over any remaining budget into expansion/schedule plans first, capping extra fare/downsize probes.
    takeUpTo(investmentDrafts, maxTotal - selectedRaw.length);
    takeUpTo(existingScheduleAddDrafts, maxTotal - selectedRaw.length);
    takeUpTo(rotatedFares, Math.min(fareQuota, maxTotal - selectedRaw.length));
    takeUpTo(rotatedDownsizes, Math.min(2, maxTotal - selectedRaw.length));
  }

  // Sort canonically by candidateId and assign deterministic seeded tie-break draws.
  const canonicalSorted = [...selectedRaw].sort((a, b) =>
    compareCodepoint(a.candidateId, b.candidateId),
  );

  return canonicalSorted.map((draft) => ({
    ...draft,
    tieBreakDraw: rng.nextUint32(),
  }));
}
