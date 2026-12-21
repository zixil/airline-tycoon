import {
  MINUTES_PER_WEEK,
  asAirlineId,
  asSimMinute,
  cabinFaresBigIntToStringRecord,
  compareCodepoint,
  computeCabinRefitCostCents,
  getAircraftConfiguredSeats,
  hasRealAircraftPhysics,
  resolveAircraftCabinConfig,
  type AircraftId,
  type AirlineId,
  type AirportId,
  type BatchId,
  type CommandBatch,
  type CommandId,
  type ErrorCode,
  type FlightLineView,
  type PendingPlanSummaryView,
  type PlanProjectionResponse,
  type PlannedAircraftView,
  type PlannedRoutePairSummary,
  type PublicScheduledLegView,
  type RouteServiceView,
  type ScheduleRevision,
} from '@airline-tycoon/shared';
import type { PersistedPendingPlanRecord } from '@airline-tycoon/database';
import {
  applyCommandBatch,
  computeEarliestUnfrozenTransitionMinute,
  getAirlineOperatingBaseIds,
  materializeAircraftOccurrences,
  normalizeDomainErrorDetails,
  stripHiddenRivalPendingRevisions,
  type CatalogIndex,
  type DomainValidationError,
  type SimulationLedgerEntry,
  type WorldState,
} from '@airline-tycoon/simulation';

function deepFreezeProjection<T>(value: T, visited = new WeakSet<object>()): T {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (visited.has(value)) {
    return value;
  }
  visited.add(value);
  for (const key of Reflect.ownKeys(value)) {
    const child = (value as Record<PropertyKey, unknown>)[key];
    if (child !== null && typeof child === 'object') {
      deepFreezeProjection(child, visited);
    }
  }
  return Object.freeze(value);
}

export class PlanQueueValidationError extends Error {
  public readonly code: ErrorCode;
  public readonly failedBatchId: BatchId;
  public readonly failedCommandId: CommandId | undefined;
  public readonly details: Record<string, unknown>;
  public readonly params: Record<string, string | number | boolean> | undefined;

  public constructor(params: {
    readonly error: DomainValidationError;
    readonly failedBatchId: BatchId;
    readonly failedCommandId?: CommandId;
    readonly extraDetails?: Readonly<Record<string, unknown>>;
  }) {
    super(params.error.message);
    this.name = 'PlanQueueValidationError';
    this.code = params.error.code;
    this.failedBatchId = params.failedBatchId;
    this.failedCommandId = params.failedCommandId;
    const extra: Record<string, unknown> = {
      failedBatchId: params.failedBatchId,
      ...(params.failedCommandId !== undefined ? { failedCommandId: params.failedCommandId } : {}),
      ...(params.extraDetails ?? {}),
    };
    this.details = normalizeDomainErrorDetails(params.error, extra);
    this.params = params.error.params ? { ...params.error.params } : undefined;
  }
}

function sumCashOutflowCents(
  entries: readonly SimulationLedgerEntry[],
  airlineId: AirlineId,
): bigint {
  let netOutflow = 0n;
  for (const entry of entries) {
    if (entry.airlineId !== airlineId || entry.account !== 'cash') {
      continue;
    }
    netOutflow += entry.creditCents - entry.debitCents;
  }
  return netOutflow > 0n ? netOutflow : 0n;
}

function collectTouchedAirportsFromBatch(
  batch: CommandBatch,
  stateAfter: WorldState,
): AirportId[] {
  const airports = new Set<AirportId>();
  for (const env of batch.commands) {
    const cmd = env.command;
    switch (cmd.kind) {
      case 'EstablishBase':
      case 'CloseBase':
        airports.add(cmd.airportId);
        break;
      case 'BuyAircraft':
        airports.add(cmd.baseId);
        break;
      case 'RebaseAircraft':
        airports.add(cmd.newBaseId);
        break;
      case 'UpsertService':
        airports.add(cmd.originId);
        airports.add(cmd.destinationId);
        break;
      case 'UpsertFlightLine':
        for (const stopId of cmd.flightLine.stopAirportIds) {
          airports.add(stopId);
        }
        break;
      case 'SetAircraftSchedule':
        for (const rot of cmd.revision.rotations) {
          for (const leg of rot.legs) {
            const svc = stateAfter.services[leg.serviceId];
            if (svc) {
              airports.add(svc.originId);
              airports.add(svc.destinationId);
            }
          }
        }
        break;
      default:
        break;
    }
  }
  return [...airports].sort(compareCodepoint);
}

export interface ValidateAndProjectQueueInput {
  readonly committedState: WorldState;
  readonly catalog: CatalogIndex;
  readonly actorAirlineId: AirlineId;
  readonly planQueueRevision: number;
  readonly pendingPlans: readonly PersistedPendingPlanRecord[];
}

export interface ValidatedQueueResult {
  readonly terminalState: WorldState;
  readonly projection: PlanProjectionResponse;
}

/**
 * Dedicated sequential plan-queue validator & actor-isolated projection builder (`ADR 0012 §2.3 & §2.5`).
 *
 * Correctness-first in `P0-1`:
 * - Strips all hidden rival future pending revisions, discontinuations, retirements, and priority-40 AI batches.
 * - Re-validates the entire ordered player queue `[P_1 .. P_N]` sequentially with `materializeOccurrences: true`.
 * - Encapsulates the queue replay seam cleanly so prefix checkpointing (`O(N^2) -> O(N)`) can be enabled
 *   behind this interface if measured `bench:planning` latencies ever cross the ADR 0012 threshold.
 */
function validateQueueOnly(params: {
  readonly committedState: WorldState;
  readonly catalog: CatalogIndex;
  readonly actorAirlineId: AirlineId;
  readonly pendingPlans: readonly Pick<PersistedPendingPlanRecord, 'batchId' | 'batch'>[];
}): WorldState {
  const { committedState, catalog, actorAirlineId, pendingPlans } = params;
  const nextBoundaryMinute = asSimMinute(
    Math.ceil(Number(committedState.clock.simMinute) / MINUTES_PER_WEEK) * MINUTES_PER_WEEK,
  );
  let workingState = stripHiddenRivalPendingRevisions(committedState, actorAirlineId);

  for (const plan of pendingPlans) {
    const normalizedBatch: CommandBatch = {
      id: plan.batch.id,
      commands: plan.batch.commands.map((env) => ({
        ...env,
        expectedVersion: workingState.currentVersion,
      })),
    };
    const res = applyCommandBatch({
      state: workingState,
      batch: normalizedBatch,
      catalog,
      nextBoundaryMinute,
      materializeOccurrences: true,
    });
    if (!res.ok) {
      const extraDetails: Record<string, unknown> = {};
      const errAcId =
        typeof res.error.details?.aircraftId === 'string'
          ? (res.error.details.aircraftId as AircraftId)
          : undefined;
      const errAc = errAcId ? workingState.fleet[errAcId] : undefined;
      if (errAc && errAc.lifecycle !== 'sold') {
        const info = computeEarliestUnfrozenTransitionMinute({
          state: workingState,
          aircraftId: errAc.id,
          nextBoundaryMinute,
          catalog,
        });
        extraDetails.earliestSafeMinute = Number(info.earliestEffectiveMinute);
      }
      throw new PlanQueueValidationError({
        error: res.error,
        failedBatchId: plan.batchId,
        ...(res.failedCommandId !== undefined ? { failedCommandId: res.failedCommandId } : {}),
        extraDetails,
      });
    }
    workingState = res.state;
  }

  return workingState;
}

function validateAndProjectQueue(input: ValidateAndProjectQueueInput): ValidatedQueueResult {
    const { committedState, catalog, actorAirlineId, planQueueRevision, pendingPlans } = input;
    const nextBoundaryMinute = asSimMinute(
      Math.ceil(Number(committedState.clock.simMinute) / MINUTES_PER_WEEK) * MINUTES_PER_WEEK,
    );
    const horizonStartMin = Number(nextBoundaryMinute);
    const horizonEndMin = horizonStartMin + MINUTES_PER_WEEK;

    let workingState = stripHiddenRivalPendingRevisions(committedState, actorAirlineId);
    const orderedPlans = [...pendingPlans]
      .filter((p) => p.airlineId === actorAirlineId)
      .sort((a, b) =>
        a.queueOrder !== b.queueOrder
          ? a.queueOrder - b.queueOrder
          : compareCodepoint(a.batchId, b.batchId),
      );

    const pendingPlanViews: PendingPlanSummaryView[] = [];
    const projectedRefBindings: {
      readonly planId: BatchId;
      readonly batchRef: string;
      readonly projectedAircraftId: AircraftId;
      readonly plannedScheduleRevision: ScheduleRevision | null;
      readonly cabinRefitCostCents: bigint;
    }[] = [];

    const pairBatches = new Map<string, { a: AirportId; b: AirportId; batchIds: Set<BatchId> }>();
    let totalQueuedOutflowCents = 0n;

    for (const plan of orderedPlans) {
      const normalizedBatch: CommandBatch = {
        id: plan.batch.id,
        commands: plan.batch.commands.map((env) => ({
          ...env,
          expectedVersion: workingState.currentVersion,
        })),
      };
      const res = applyCommandBatch({
        state: workingState,
        batch: normalizedBatch,
        catalog,
        nextBoundaryMinute,
        materializeOccurrences: true,
      });

      if (!res.ok) {
        const extraDetails: Record<string, unknown> = {};
        const errAcId =
          typeof res.error.details?.aircraftId === 'string'
            ? (res.error.details.aircraftId as AircraftId)
            : undefined;
        const errAc = errAcId ? workingState.fleet[errAcId] : undefined;
        if (errAc && errAc.lifecycle !== 'sold') {
          const info = computeEarliestUnfrozenTransitionMinute({
            state: workingState,
            aircraftId: errAc.id,
            nextBoundaryMinute,
            catalog,
          });
          extraDetails.earliestSafeMinute = Number(info.earliestEffectiveMinute);
        }
        throw new PlanQueueValidationError({
          error: res.error,
          failedBatchId: plan.batchId,
          ...(res.failedCommandId !== undefined ? { failedCommandId: res.failedCommandId } : {}),
          extraDetails,
        });
      }

      const planOutflowCents = sumCashOutflowCents(res.ledgerEntries, actorAirlineId);
      totalQueuedOutflowCents += planOutflowCents;
      workingState = res.state;

      // Record batch-local schedule & cabin refit details for any aircraft bought in this plan.
      const scheduleByRef = new Map<string, ScheduleRevision>();
      for (const env of plan.batch.commands) {
        if (
          env.command.kind === 'SetAircraftSchedule' &&
          'batchRef' in env.command.aircraft
        ) {
          scheduleByRef.set(env.command.aircraft.batchRef, env.command.revision);
        }
        if (env.command.kind === 'SetAircraftSchedule') {
          for (const rot of env.command.revision.rotations) {
            for (const leg of rot.legs) {
              const svc = workingState.services[leg.serviceId];
              if (!svc) continue;
              const a =
                compareCodepoint(svc.originId, svc.destinationId) <= 0
                  ? svc.originId
                  : svc.destinationId;
              const b = a === svc.originId ? svc.destinationId : svc.originId;
              if (a !== b) {
                const key = `${a}:${b}`;
                let entry = pairBatches.get(key);
                if (!entry) {
                  entry = { a, b, batchIds: new Set<BatchId>() };
                  pairBatches.set(key, entry);
                }
                entry.batchIds.add(plan.batchId);
              }
            }
          }
        }
      }

      const createdRefs = Object.keys(res.resolvedAircraftRefs).sort(compareCodepoint);
      for (const batchRef of createdRefs) {
        const projectedAcId = res.resolvedAircraftRefs[batchRef];
        if (!projectedAcId) continue;
        const ac = workingState.fleet[projectedAcId];
        const acType = ac ? catalog.aircraftTypes.get(ac.typeId) : undefined;
        let refitCost = 0n;
        if (ac && acType && hasRealAircraftPhysics(acType) && ac.cabinConfig) {
          const defaultCfg = resolveAircraftCabinConfig(acType, undefined);
          refitCost = computeCabinRefitCostCents(defaultCfg, ac.cabinConfig, acType);
        }
        projectedRefBindings.push({
          planId: plan.batchId,
          batchRef,
          projectedAircraftId: projectedAcId,
          plannedScheduleRevision: scheduleByRef.get(batchRef) ?? null,
          cabinRefitCostCents: refitCost,
        });
      }

      pendingPlanViews.push({
        batchId: plan.batchId,
        queueOrder: plan.queueOrder,
        planRevision: plan.planRevision,
        expectedVersion: plan.expectedVersion,
        label: plan.label,
        batch: plan.batch,
        estimatedOutflowCents: planOutflowCents.toString(10),
        createdAircraftRefs: createdRefs,
        touchedAirportIds: collectTouchedAirportsFromBatch(plan.batch, workingState),
      });
    }

    const plannedFleet: PlannedAircraftView[] = [];
    for (const binding of projectedRefBindings) {
      const ac = workingState.fleet[binding.projectedAircraftId];
      if (!ac || ac.lifecycle === 'sold') continue;
      const acType = catalog.aircraftTypes.get(ac.typeId);
      if (!acType) continue;

      const legs = materializeAircraftOccurrences({
        state: workingState,
        aircraftId: ac.id,
        catalog,
        fromMinute: horizonStartMin,
        toMinute: horizonEndMin,
        includeCarryIn: false,
        committedBeforeMinute: horizonStartMin,
      });

      const plannedOccurrences: PublicScheduledLegView[] = legs.map((leg) => ({
        id: leg.id,
        rotationId: leg.rotationId,
        serviceId: leg.serviceId,
        operatingAirlineId: leg.operatingAirlineId,
        originId: leg.originId,
        destinationId: leg.destinationId,
        departureMinute: Number(leg.departureMinute),
        arrivalMinute: Number(leg.arrivalMinute),
        capacity: leg.capacity,
        aircraftTypeId: ac.typeId,
        reservedSeats: leg.reservedSeats,
        frozen: leg.frozen,
      }));

      plannedFleet.push({
        planId: binding.planId,
        batchRef: binding.batchRef,
        planningKey: `${binding.planId}:${binding.batchRef}`,
        typeId: ac.typeId,
        plannedBaseId: ac.maintenanceBaseId,
        ...(ac.cabinConfig !== undefined ? { cabinConfig: ac.cabinConfig } : {}),
        configuredSeats: getAircraftConfiguredSeats(acType, ac.cabinConfig),
        purchasePriceCents: ac.purchasePriceCents.toString(10),
        cabinRefitCostCents: binding.cabinRefitCostCents.toString(10),
        plannedScheduleRevision: binding.plannedScheduleRevision,
        effectiveFromMinute:
          binding.plannedScheduleRevision?.effectiveFromMinute ?? Number(nextBoundaryMinute),
        plannedOccurrences,
      });
    }

    const actorState = workingState.airlines[actorAirlineId];
    const plannedOperatingBaseIds = actorState
      ? [...getAirlineOperatingBaseIds(actorState)]
      : [];
    const projectedRemainingCashCents = actorState
      ? actorState.ledger.cash.toString(10)
      : '0';

    const plannedServices: RouteServiceView[] = Object.values(workingState.services)
      .filter((svc) => svc.airlineId === actorAirlineId && svc.lifecycle !== 'discontinued')
      .sort((a, b) => compareCodepoint(a.id, b.id))
      .map((svc) => {
        const cabinFaresStr = cabinFaresBigIntToStringRecord(svc.cabinFaresCents);
        return {
          id: svc.id,
          airlineId: asAirlineId(svc.airlineId),
          originId: svc.originId,
          destinationId: svc.destinationId,
          fareCents: svc.fareCents.toString(10),
          ...(cabinFaresStr !== undefined ? { cabinFaresCents: cabinFaresStr } : {}),
          ...(svc.maxBoardedPassengers !== undefined
            ? { maxBoardedPassengers: svc.maxBoardedPassengers }
            : {}),
          lifecycle: svc.lifecycle,
          discontinueEffectiveMinute:
            svc.discontinueEffectiveMinute !== null
              ? Number(svc.discontinueEffectiveMinute)
              : null,
          fareHistory: svc.fareHistory.map((snap) => ({
            fareCents: snap.fareCents.toString(10),
            effectiveAtMinute: Number(snap.effectiveAtMinute),
          })),
        };
      });

    // Count projected weekly flights per queued own route pair in [horizonStartMin, horizonEndMin),
    // falling back to scheduled leg counts in active/pending revisions if effectiveFromMinute > horizonStartMin.
    const weeklyFlightsByPair = new Map<string, number>();
    for (const occ of Object.values(workingState.occurrences)) {
      if (occ.operatingAirlineId !== actorAirlineId) continue;
      if (occ.departureMinute < horizonStartMin || occ.departureMinute >= horizonEndMin) continue;
      const a =
        compareCodepoint(occ.originId, occ.destinationId) <= 0 ? occ.originId : occ.destinationId;
      const b = a === occ.originId ? occ.destinationId : occ.originId;
      const key = `${a}:${b}`;
      weeklyFlightsByPair.set(key, (weeklyFlightsByPair.get(key) ?? 0) + 1);
    }

    const scheduledLegFallbackByPair = new Map<string, number>();
    for (const plan of orderedPlans) {
      for (const env of plan.batch.commands) {
        if (env.command.kind !== 'SetAircraftSchedule') continue;
        for (const rot of env.command.revision.rotations) {
          for (const leg of rot.legs) {
            const svc = workingState.services[leg.serviceId];
            if (!svc || svc.originId === svc.destinationId) continue;
            const a =
              compareCodepoint(svc.originId, svc.destinationId) <= 0
                ? svc.originId
                : svc.destinationId;
            const b = a === svc.originId ? svc.destinationId : svc.originId;
            const key = `${a}:${b}`;
            scheduledLegFallbackByPair.set(key, (scheduledLegFallbackByPair.get(key) ?? 0) + 1);
          }
        }
      }
    }

    const queuedOwnRoutePairs: PlannedRoutePairSummary[] = [...pairBatches.entries()]
      .sort((a, b) => compareCodepoint(a[0], b[0]))
      .map(([key, item]) => ({
        airportAId: item.a,
        airportBId: item.b,
        batchIds: [...item.batchIds].sort(compareCodepoint),
        weeklyFlights: weeklyFlightsByPair.get(key) ?? scheduledLegFallbackByPair.get(key) ?? 0,
      }))
      .filter((item) => item.weeklyFlights > 0);

    const plannedFlightLines: FlightLineView[] = actorState?.flightLines
      ? Object.values(actorState.flightLines)
          .sort((a, b) => compareCodepoint(a.id, b.id))
          .map((fl) => ({
            id: fl.id,
            airlineId: actorAirlineId,
            flightNumberPrefix: fl.flightNumberPrefix,
            legFlightNumbers: [...fl.legFlightNumbers],
            baseId: fl.baseId,
            stopAirportIds: [...fl.stopAirportIds],
            aircraftTypeId: fl.aircraftTypeId,
            timeReference: fl.timeReference,
            departureMinute: fl.departureMinute,
            legDwellMinutes: [...fl.legDwellMinutes],
            ...(fl.legExtraFlightMinutes && fl.legExtraFlightMinutes.some((m) => m > 0)
              ? { legExtraFlightMinutes: [...fl.legExtraFlightMinutes] }
              : {}),
            ...(fl.repeatsPerDay !== undefined && fl.repeatsPerDay > 1
              ? { repeatsPerDay: fl.repeatsPerDay }
              : {}),
            activeWeekdays: [...fl.activeWeekdays],
            legServiceIds: [...fl.legServiceIds],
            ...(fl.cabinFaresCents !== undefined ? { cabinFaresCents: { ...fl.cabinFaresCents } } : {}),
            throughDraftFares: fl.throughDraftFares.map((draft) => ({
              chainKey: draft.chainKey,
              throughServiceId: draft.throughServiceId,
              legServiceIds: [...draft.legServiceIds],
              fareCents: draft.fareCents,
              ...(draft.cabinFaresCents !== undefined
                ? { cabinFaresCents: { ...draft.cabinFaresCents } }
                : {}),
              enabled: draft.enabled,
            })),
          }))
      : [];

    const projection = deepFreezeProjection<PlanProjectionResponse>({
      stateVersion: committedState.currentVersion,
      planQueueRevision,
      airlineId: actorAirlineId,
      nextBoundaryMinute: Number(nextBoundaryMinute),
      pendingPlans: pendingPlanViews,
      plannedFleet,
      plannedOperatingBaseIds,
      plannedServices,
      plannedFlightLines,
      queuedOutflowCents: totalQueuedOutflowCents.toString(10),
      projectedRemainingCashCents,
      queuedOwnRoutePairs,
    });

    return {
      terminalState: workingState,
      projection,
    };
}

export const PlanQueueValidator = Object.freeze({
  validateQueueOnly,
  validateAndProjectQueue,
});

export interface PlanProjectionCacheStats {
  readonly hits: number;
  readonly misses: number;
  readonly size: number;
}

/**
 * Versioned LRU cache for actor-isolated `PlanProjectionResponse` (`ADR 0012 §2.5`),
 * keyed strictly by `(worldId, stateVersion, planQueueRevision)`.
 */
export class PlanProjectionCache {
  private readonly maxEntries: number;
  private readonly entries = new Map<string, PlanProjectionResponse>();
  private hits = 0;
  private misses = 0;

  public constructor(maxEntries = 32) {
    this.maxEntries = Math.max(1, Math.trunc(maxEntries));
  }

  private static buildKey(
    worldId: string,
    stateVersion: number,
    planQueueRevision: number,
  ): string {
    return `${worldId}:${String(stateVersion)}:${String(planQueueRevision)}`;
  }

  public get(
    worldId: string,
    stateVersion: number,
    planQueueRevision: number,
  ): PlanProjectionResponse | null {
    const key = PlanProjectionCache.buildKey(worldId, stateVersion, planQueueRevision);
    const found = this.entries.get(key);
    if (!found) {
      this.misses += 1;
      return null;
    }
    this.hits += 1;
    // Refresh LRU order
    this.entries.delete(key);
    this.entries.set(key, found);
    return found;
  }

  public set(
    worldId: string,
    stateVersion: number,
    planQueueRevision: number,
    projection: PlanProjectionResponse,
  ): void {
    // Evict any older versions/revisions of the same worldId immediately so at most 1 entry per world lives in cache.
    this.invalidateWorld(worldId);
    if (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) {
        this.entries.delete(oldest);
      }
    }
    const key = PlanProjectionCache.buildKey(worldId, stateVersion, planQueueRevision);
    this.entries.set(key, deepFreezeProjection(projection));
  }

  public invalidateWorld(worldId: string): void {
    const prefix = `${worldId}:`;
    for (const key of [...this.entries.keys()]) {
      if (key.startsWith(prefix)) {
        this.entries.delete(key);
      }
    }
  }

  public clear(): void {
    this.entries.clear();
  }

  public stats(): PlanProjectionCacheStats {
    return {
      hits: this.hits,
      misses: this.misses,
      size: this.entries.size,
    };
  }
}
