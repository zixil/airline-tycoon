import {
  CABIN_CLASS4_ORDER,
  asBatchId,
  asCommandId,
  asRevisionId,
  asServiceId,
  asThroughServiceId,
  cabinFaresNumberToStringRecord,
  compareCodepoint,
  normalizeCabinFaresNumber,
  resolvePrimaryFareFromCabinFares,
  shouldEmitCabinReconfiguration,
  type AircraftCabinConfig,
  type AircraftId,
  type AircraftRef,
  type AircraftTypeFixture,
  type AirlineId,
  type AirportId,
  type BatchId,
  type CabinClass4,
  type CabinFaresCents,
  type CommandBatch,
  type CommandEnvelope,
  type FlightLineTemplate,
  type FlightLineView,
  type PendingPlanSummaryView,
  type PlannedAircraftView,
  type RotationTemplate,
  type RouteServiceView,
  type RouteThroughServiceView,
  type WorldClockMode,
  type WorldId,
} from '@airline-tycoon/shared';
import { MAX_THROUGH_DWELL_MINUTES } from './scheduleHelpers.js';
import {
  buildFlightLineDayRotations,
  computeFlightLineCycleUtcDeparture,
  rotationBelongsToFlightLine,
  type ApexSafeThroughOffer,
  type ComputedFlightLineLeg,
  type EffectiveTailSnapshot,
} from './flightLineHelpers.js';

export interface EligibleBasesForPlanResult {
  readonly ownedBaseIds: readonly AirportId[];
  readonly plannedOnlyBaseIds: readonly AirportId[];
  readonly allEligibleBaseIds: readonly AirportId[];
}

/**
 * Computes which operating bases are legally owned at the point where `targetPlanId`
 * executes (or at the tail of the queue when `targetPlanId === null`), respecting
 * `EstablishBase` and `CloseBase` commands ordered by `(queueOrder ASC, batchId ASC)`.
 */
export function computeEligibleBaseIdsForPlan(params: {
  readonly committedOperatingBaseIds: readonly AirportId[];
  readonly homeAirportId: AirportId;
  readonly pendingPlans: readonly PendingPlanSummaryView[];
  readonly targetPlanId: BatchId | null;
}): EligibleBasesForPlanResult {
  const committed =
    params.committedOperatingBaseIds.length > 0
      ? [...params.committedOperatingBaseIds]
      : [params.homeAirportId];
  const committedSet = new Set<AirportId>(committed);
  const workingSet = new Set<AirportId>(committed);

  const orderedPlans = [...params.pendingPlans].sort((a, b) =>
    a.queueOrder !== b.queueOrder
      ? a.queueOrder - b.queueOrder
      : compareCodepoint(a.batchId, b.batchId),
  );

  for (const plan of orderedPlans) {
    if (params.targetPlanId !== null && plan.batchId === params.targetPlanId) {
      // Include EstablishBase commands that appear before BuyAircraft inside the target plan itself
      for (const env of plan.batch.commands) {
        if (env.command.kind === 'EstablishBase') {
          workingSet.add(env.command.airportId);
        } else if (env.command.kind === 'BuyAircraft') {
          break;
        }
      }
      break;
    }
    for (const env of plan.batch.commands) {
      if (env.command.kind === 'EstablishBase') {
        workingSet.add(env.command.airportId);
      } else if (env.command.kind === 'CloseBase') {
        workingSet.delete(env.command.airportId);
      }
    }
  }

  const ownedBaseIds: AirportId[] = [];
  const plannedOnlyBaseIds: AirportId[] = [];
  for (const baseId of workingSet) {
    if (committedSet.has(baseId)) {
      ownedBaseIds.push(baseId);
    } else {
      plannedOnlyBaseIds.push(baseId);
    }
  }

  return {
    ownedBaseIds,
    plannedOnlyBaseIds,
    allEligibleBaseIds: [...ownedBaseIds, ...plannedOnlyBaseIds],
  };
}

export function getCanonicalCommandRank(env: CommandEnvelope): number {
  switch (env.command.kind) {
    case 'SetAirlinePolicy':
      return 5;
    case 'EstablishBase':
      return 10;
    case 'BuyAircraft':
      return 20;
    case 'ReconfigureAircraftCabin':
      return 30;
    case 'UpsertService':
      return 40;
    case 'UpsertFlightLine':
      return 45;
    case 'UpsertThroughService':
      return 50;
    case 'SetAircraftSchedule':
      return 60;
    case 'DeleteFlightLine':
      return 65;
    case 'CancelThroughService':
      return 70;
    case 'CancelService':
      return 75;
    default:
      return 80;
  }
}

export interface AmendPendingAircraftBatchParams {
  readonly parentPlan: PendingPlanSummaryView;
  readonly batchRef: string;
  readonly aircraftType: AircraftTypeFixture;
  readonly worldId: WorldId;
  readonly airlineId: AirlineId;
  readonly expectedVersion: number;
  readonly commandTag: string;
  /** When defined, updates `BuyAircraft.baseId` for `batchRef`. */
  readonly nextBaseId?: AirportId;
  /**
   * When defined:
   * - If `shouldEmitCabinReconfiguration(aircraftType, nextCabinConfig, undefined)` is true,
   *   replaces/inserts `ReconfigureAircraftCabin({ batchRef })` immediately after `BuyAircraft`.
   * - Otherwise omits `ReconfigureAircraftCabin` for `batchRef`.
   */
  readonly nextCabinConfig?: AircraftCabinConfig | null;
  /**
   * When defined, replaces `SetAircraftSchedule({ batchRef })` and deduplicates overlapping
   * `UpsertService` / `UpsertThroughService` commands from `parentPlan`.
   */
  readonly nextRouteCommands?: readonly CommandEnvelope[];
}

/**
 * Compiles an amended atomic `CommandBatch` for a pending aircraft purchase in strict canonical order:
 * `[EstablishBase?] -> BuyAircraft(ref, typeId, baseId) -> [ReconfigureAircraftCabin({ batchRef: ref }) iff shouldEmitCabinReconfiguration] -> UpsertService[] -> UpsertThroughService[] -> [SetAircraftSchedule({ batchRef: ref })?]`.
 */
export function compilePendingAircraftBatchAmendment(
  params: AmendPendingAircraftBatchParams,
): CommandBatch {
  const {
    parentPlan,
    batchRef,
    aircraftType,
    worldId,
    airlineId,
    expectedVersion,
    commandTag,
    nextBaseId,
    nextCabinConfig,
    nextRouteCommands,
  } = params;

  const replacingRoute = nextRouteCommands !== undefined;
  const replacingCabin = nextCabinConfig !== undefined;

  const incomingServiceIds = new Set<string>();
  const incomingThroughIds = new Set<string>();
  const incomingFlightLineIds = new Set<string>();
  if (nextRouteCommands) {
    for (const env of nextRouteCommands) {
      if (env.command.kind === 'UpsertService') {
        incomingServiceIds.add(env.command.serviceId);
      } else if (env.command.kind === 'UpsertThroughService') {
        incomingThroughIds.add(env.command.throughServiceId);
      } else if (env.command.kind === 'UpsertFlightLine') {
        incomingFlightLineIds.add(env.command.flightLine.id);
      } else if (env.command.kind === 'DeleteFlightLine') {
        incomingFlightLineIds.add(env.command.flightLineId);
      }
    }
  }

  const workingCommands: CommandEnvelope[] = [];

  for (const env of parentPlan.batch.commands) {
    const cmd = env.command;

    // Update BuyAircraft.baseId if requested
    if (cmd.kind === 'BuyAircraft' && cmd.ref === batchRef) {
      workingCommands.push({
        ...env,
        expectedVersion,
        command: {
          ...cmd,
          ...(nextBaseId !== undefined ? { baseId: nextBaseId } : {}),
        },
      });
      continue;
    }

    // Replace or omit ReconfigureAircraftCabin for this batchRef when cabin amendment is requested
    if (
      replacingCabin &&
      cmd.kind === 'ReconfigureAircraftCabin' &&
      'batchRef' in cmd.aircraft &&
      cmd.aircraft.batchRef === batchRef
    ) {
      continue;
    }

    // Replace schedule / overlapping services when route amendment is requested
    if (replacingRoute) {
      if (
        cmd.kind === 'SetAircraftSchedule' &&
        'batchRef' in cmd.aircraft &&
        cmd.aircraft.batchRef === batchRef
      ) {
        continue;
      }
      if (cmd.kind === 'UpsertService' && incomingServiceIds.has(cmd.serviceId)) {
        continue;
      }
      if (cmd.kind === 'UpsertThroughService' && incomingThroughIds.has(cmd.throughServiceId)) {
        continue;
      }
      if (cmd.kind === 'UpsertFlightLine' && incomingFlightLineIds.has(cmd.flightLine.id)) {
        continue;
      }
      if (cmd.kind === 'DeleteFlightLine' && incomingFlightLineIds.has(cmd.flightLineId)) {
        continue;
      }
    }

    workingCommands.push({
      ...env,
      expectedVersion,
    });
  }

  if (
    replacingCabin &&
    nextCabinConfig !== null &&
    shouldEmitCabinReconfiguration(aircraftType, nextCabinConfig, undefined)
  ) {
    workingCommands.push({
      id: asCommandId(`cmd-cabin-${commandTag}`),
      worldId,
      airlineId,
      expectedVersion,
      command: {
        kind: 'ReconfigureAircraftCabin',
        aircraft: { batchRef },
        cabinConfig: nextCabinConfig,
      },
    });
  }

  if (nextRouteCommands && nextRouteCommands.length > 0) {
    for (const env of nextRouteCommands) {
      workingCommands.push({
        ...env,
        expectedVersion,
      });
    }
  }

  // Prune any orphaned UpsertThroughService left over from parentPlan that is no longer
  // matched by a contiguous <= 180m-dwell leg chain in this plan (or external active rotations).
  const finalCommands = replacingRoute
    ? pruneOrphanedThroughServiceEnvelopes(workingCommands, [])
    : workingCommands;

  // Stable sort into canonical intra-batch execution order
  const indexed = finalCommands.map((env, index) => ({
    env,
    rank: getCanonicalCommandRank(env),
    index,
  }));
  indexed.sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.index - b.index));

  return {
    id: parentPlan.batch.id,
    commands: indexed.map((entry) => entry.env),
  };
}

/**
 * Verifies whether `legServiceIds` appears as a contiguous sub-sequence inside any rotation in
 * `rotations` with all intermediate dwells `<= maxThroughDwellMinutes` (default `180m`),
 * matching authoritative `validateThroughServiceHasMatchingSchedule`.
 */
export function hasMatchingThroughLegChainInRotations(
  legServiceIds: readonly string[],
  rotations: readonly RotationTemplate[],
  maxThroughDwellMinutes = MAX_THROUGH_DWELL_MINUTES,
): boolean {
  if (legServiceIds.length < 2) return false;
  const k = legServiceIds.length;
  for (const rot of rotations) {
    if (rot.legs.length < k) continue;
    for (let start = 0; start + k <= rot.legs.length; start += 1) {
      let match = true;
      for (let offset = 0; offset < k; offset += 1) {
        const leg = rot.legs[start + offset];
        if (!leg || leg.serviceId !== legServiceIds[offset]) {
          match = false;
          break;
        }
        if (offset + 1 < k && leg.dwellAfterArrivalMinutes > maxThroughDwellMinutes) {
          match = false;
          break;
        }
      }
      if (match) return true;
    }
  }
  return false;
}

function pruneOrphanedThroughServiceEnvelopes(
  commands: readonly CommandEnvelope[],
  externalRotations: readonly RotationTemplate[],
): CommandEnvelope[] {
  const planRotations: RotationTemplate[] = [];
  for (const env of commands) {
    if (env.command.kind === 'SetAircraftSchedule') {
      planRotations.push(...env.command.revision.rotations);
    }
  }
  const availableRotations = [...externalRotations, ...planRotations];
  return commands.filter((env) => {
    if (env.command.kind !== 'UpsertThroughService') {
      return true;
    }
    return hasMatchingThroughLegChainInRotations(
      env.command.legServiceIds,
      availableRotations,
      MAX_THROUGH_DWELL_MINUTES,
    );
  });
}

export interface PendingCommittedScheduleMatch {
  readonly plan: PendingPlanSummaryView;
  readonly rotations: readonly RotationTemplate[];
  readonly effectiveFromMinute: number;
}

/**
 * Finds the latest unclaimed `PENDING` plan (in `(queueOrder ASC, batchId ASC)`) that sets a
 * schedule on committed `aircraftId`.
 */
export function findPendingSchedulePlanForCommittedTail(
  aircraftId: string,
  pendingPlans: readonly PendingPlanSummaryView[],
): PendingCommittedScheduleMatch | null {
  const ordered = [...pendingPlans].sort((a, b) =>
    a.queueOrder !== b.queueOrder
      ? a.queueOrder - b.queueOrder
      : compareCodepoint(a.batchId, b.batchId),
  );
  let latest: PendingCommittedScheduleMatch | null = null;
  for (const plan of ordered) {
    for (const env of plan.batch.commands) {
      if (
        env.command.kind === 'SetAircraftSchedule' &&
        'aircraftId' in env.command.aircraft &&
        env.command.aircraft.aircraftId === aircraftId
      ) {
        latest = {
          plan,
          rotations: env.command.revision.rotations,
          effectiveFromMinute: env.command.revision.effectiveFromMinute,
        };
      }
    }
  }
  return latest;
}

export interface EffectiveOwnServiceView extends RouteServiceView {
  readonly isQueuedOnly: boolean;
  readonly hasPendingUpdate: boolean;
  readonly sourcePlanId: BatchId | null;
}

export interface EffectiveOwnThroughServiceView extends RouteThroughServiceView {
  readonly isQueuedOnly: boolean;
  readonly hasPendingUpdate: boolean;
  readonly sourcePlanId: BatchId | null;
}

/**
 * Projects committed own services & through-services forward across `pendingPlans`
 * (`queueOrder ASC`) so routes saved via "Save to Route Book only" (`0` aircraft) or
 * modified mid-turn appear immediately across `Routes`, `SinglePairModal`, and `Schedule`.
 */
export function resolveEffectiveOwnServicesFromPlans(params: {
  readonly committedServices: readonly RouteServiceView[];
  readonly committedThroughServices: readonly RouteThroughServiceView[];
  readonly pendingPlans: readonly PendingPlanSummaryView[];
  readonly airlineId: AirlineId;
}): {
  readonly services: readonly EffectiveOwnServiceView[];
  readonly throughServices: readonly EffectiveOwnThroughServiceView[];
} {
  const serviceMap = new Map<string, EffectiveOwnServiceView>();
  for (const svc of params.committedServices) {
    serviceMap.set(svc.id, {
      ...svc,
      isQueuedOnly: false,
      hasPendingUpdate: false,
      sourcePlanId: null,
    });
  }

  const throughMap = new Map<string, EffectiveOwnThroughServiceView>();
  for (const ts of params.committedThroughServices) {
    throughMap.set(ts.id, {
      ...ts,
      isQueuedOnly: false,
      hasPendingUpdate: false,
      sourcePlanId: null,
    });
  }

  const orderedPlans = [...params.pendingPlans].sort((a, b) =>
    a.queueOrder !== b.queueOrder
      ? a.queueOrder - b.queueOrder
      : compareCodepoint(a.batchId, b.batchId),
  );

  for (const plan of orderedPlans) {
    for (const env of plan.batch.commands) {
      const cmd = env.command;
      if (cmd.kind === 'UpsertService') {
        const prev = serviceMap.get(cmd.serviceId);
        const cabinFaresStr = cabinFaresNumberToStringRecord(cmd.cabinFaresCents);
        serviceMap.set(cmd.serviceId, {
          id: cmd.serviceId,
          airlineId: params.airlineId,
          originId: cmd.originId,
          destinationId: cmd.destinationId,
          fareCents: String(cmd.fareCents),
          ...(cabinFaresStr !== undefined ? { cabinFaresCents: cabinFaresStr } : {}),
          maxBoardedPassengers:
            cmd.maxBoardedPassengers !== undefined
              ? cmd.maxBoardedPassengers
              : (prev?.maxBoardedPassengers ?? null),
          lifecycle: 'active',
          discontinueEffectiveMinute: null,
          ...(prev?.fareHistory !== undefined ? { fareHistory: prev.fareHistory } : {}),
          isQueuedOnly: prev ? prev.isQueuedOnly : true,
          hasPendingUpdate: true,
          sourcePlanId: plan.batchId,
        });
      } else if (cmd.kind === 'CancelService') {
        const prev = serviceMap.get(cmd.serviceId);
        if (prev) {
          serviceMap.set(cmd.serviceId, {
            ...prev,
            lifecycle: 'discontinuing',
            discontinueEffectiveMinute: cmd.effectiveFromMinute,
            hasPendingUpdate: true,
            sourcePlanId: plan.batchId,
          });
        }
      } else if (cmd.kind === 'UpsertThroughService') {
        const prev = throughMap.get(cmd.throughServiceId);
        const cabinFaresStr = cabinFaresNumberToStringRecord(cmd.cabinFaresCents);
        throughMap.set(cmd.throughServiceId, {
          id: cmd.throughServiceId,
          airlineId: params.airlineId,
          legServiceIds: [...cmd.legServiceIds],
          fareCents: String(cmd.fareCents),
          ...(cabinFaresStr !== undefined ? { cabinFaresCents: cabinFaresStr } : {}),
          maxBoardedPassengers: prev?.maxBoardedPassengers ?? null,
          lifecycle: 'active',
          discontinueEffectiveMinute: null,
          isQueuedOnly: prev ? prev.isQueuedOnly : true,
          hasPendingUpdate: true,
          sourcePlanId: plan.batchId,
        });
      } else if (cmd.kind === 'CancelThroughService') {
        const prev = throughMap.get(cmd.throughServiceId);
        if (prev) {
          throughMap.set(cmd.throughServiceId, {
            ...prev,
            lifecycle: 'discontinuing',
            discontinueEffectiveMinute: cmd.effectiveFromMinute,
            hasPendingUpdate: true,
            sourcePlanId: plan.batchId,
          });
        }
      }
    }
  }

  return {
    services: [...serviceMap.values()],
    throughServices: [...throughMap.values()],
  };
}

function aircraftRefEquals(a: AircraftRef, b: AircraftRef): boolean {
  if ('aircraftId' in a && 'aircraftId' in b) {
    return a.aircraftId === b.aircraftId;
  }
  if ('batchRef' in a && 'batchRef' in b) {
    return a.batchRef === b.batchRef;
  }
  return false;
}

export interface PlanScheduleAircraftReplacement {
  readonly aircraftRef: AircraftRef;
  readonly rotations: readonly RotationTemplate[];
  readonly effectiveFromMinute: number;
  readonly revisionTag: string;
}

/**
 * Amends an existing `PendingPlanSummaryView` in-place (for `1+` committed tails and/or `batchRef`
 * pending purchases belonging to `parentPlan`), embedding required `UpsertService[]` and
 * schedule-matched `UpsertThroughService[]` in canonical intra-batch execution order and
 * pruning orphaned `UpsertThroughService` commands.
 */
export function compilePlanScheduleAmendment(params: {
  readonly parentPlan: PendingPlanSummaryView;
  readonly worldId: WorldId;
  readonly airlineId: AirlineId;
  readonly expectedVersion: number;
  readonly commandTag: string;
  readonly replacements: readonly PlanScheduleAircraftReplacement[];
  readonly serviceEnvelopes: readonly CommandEnvelope[];
  readonly throughServiceEnvelopes: readonly CommandEnvelope[];
  readonly externalActiveRotations?: readonly RotationTemplate[];
}): CommandBatch {
  const incomingServiceIds = new Set<string>();
  for (const env of params.serviceEnvelopes) {
    if (env.command.kind === 'UpsertService') {
      incomingServiceIds.add(env.command.serviceId);
    }
  }
  const incomingThroughIds = new Set<string>();
  for (const env of params.throughServiceEnvelopes) {
    if (env.command.kind === 'UpsertThroughService') {
      incomingThroughIds.add(env.command.throughServiceId);
    }
  }

  const working: CommandEnvelope[] = [];
  for (const env of params.parentPlan.batch.commands) {
    const cmd = env.command;
    if (
      cmd.kind === 'SetAircraftSchedule' &&
      params.replacements.some((r) => aircraftRefEquals(r.aircraftRef, cmd.aircraft))
    ) {
      continue;
    }
    if (cmd.kind === 'UpsertService' && incomingServiceIds.has(cmd.serviceId)) {
      continue;
    }
    if (cmd.kind === 'UpsertThroughService' && incomingThroughIds.has(cmd.throughServiceId)) {
      continue;
    }
    working.push({
      ...env,
      expectedVersion: params.expectedVersion,
    });
  }

  for (let i = 0; i < params.serviceEnvelopes.length; i += 1) {
    const env = params.serviceEnvelopes[i];
    if (!env) continue;
    working.push({
      ...env,
      id: asCommandId(`cmd-${params.commandTag}-svc-${String(i + 1)}`),
      expectedVersion: params.expectedVersion,
    });
  }

  for (let i = 0; i < params.replacements.length; i += 1) {
    const rep = params.replacements[i];
    if (!rep) continue;
    working.push({
      id: asCommandId(`cmd-${params.commandTag}-sched-${String(i + 1)}`),
      worldId: params.worldId,
      airlineId: params.airlineId,
      expectedVersion: params.expectedVersion,
      command: {
        kind: 'SetAircraftSchedule',
        aircraft: rep.aircraftRef,
        revision: {
          revisionId: asRevisionId(`rev-${rep.revisionTag}`),
          effectiveFromMinute: rep.effectiveFromMinute,
          rotations: [...rep.rotations],
        },
      },
    });
  }

  for (let i = 0; i < params.throughServiceEnvelopes.length; i += 1) {
    const env = params.throughServiceEnvelopes[i];
    if (!env) continue;
    working.push({
      ...env,
      id: asCommandId(`cmd-${params.commandTag}-thru-${String(i + 1)}`),
      expectedVersion: params.expectedVersion,
    });
  }

  const pruned = pruneOrphanedThroughServiceEnvelopes(
    working,
    params.externalActiveRotations ?? [],
  );

  const indexed = pruned.map((env, index) => ({
    env,
    rank: getCanonicalCommandRank(env),
    index,
  }));
  indexed.sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.index - b.index));

  return {
    id: params.parentPlan.batch.id,
    commands: indexed.map((entry) => entry.env),
  };
}

export interface MultiAircraftSubmissionTarget {
  readonly kind: 'committed' | 'planned';
  readonly aircraftId?: AircraftId;
  readonly plannedAircraft?: PlannedAircraftView;
  readonly rotations: readonly RotationTemplate[];
  readonly effectiveFromMinute: number;
}

export interface CompiledPlanAmendmentItem {
  readonly batchId: BatchId;
  readonly queueOrder: number;
  readonly expectedPlanRevision: number;
  readonly label: string | null;
  readonly batch: CommandBatch;
}

export interface CompiledMultiAircraftSubmissionPlan {
  /** Amended existing PENDING plans sorted in `(queueOrder ASC, batchId ASC)` order. */
  readonly amendItems: readonly CompiledPlanAmendmentItem[];
  /** Single atomic trailing `POST /commands` batch for committed tails without a prior PENDING schedule plan. */
  readonly trailingBatch: CommandBatch | null;
}

/**
 * Compiles a Multi-Aircraft Assignment into `ADR 0012`-compliant `queueOrder ASC` plan amendments
 * plus at most one atomic trailing `CommandBatch`:
 * - Every amended `plannedFleet` or existing-`PENDING` schedule plan embeds required `UpsertService[]`
 *   (and matched `UpsertThroughService[]`) in canonical intra-batch order so early `queue_order` plans
 *   never fail with `UNKNOWN_SERVICE`.
 * - Committed tails that already have an unclaimed `PENDING` schedule plan this turn amend that plan
 *   in-place instead of double-queuing conflicting schedule batches.
 * - Committed tails without a prior `PENDING` schedule plan are bundled into one atomic trailing batch.
 */
export function compileMultiAircraftSubmissionPlan(params: {
  readonly targets: readonly MultiAircraftSubmissionTarget[];
  readonly pendingPlans: readonly PendingPlanSummaryView[];
  readonly serviceEnvelopes: readonly CommandEnvelope[];
  readonly throughServiceEnvelopes: readonly CommandEnvelope[];
  readonly externalActiveRotations?: readonly RotationTemplate[];
  readonly worldId: WorldId;
  readonly airlineId: AirlineId;
  readonly expectedVersion: number;
  readonly batchTag: string;
}): CompiledMultiAircraftSubmissionPlan {
  const planById = new Map<string, PendingPlanSummaryView>();
  for (const plan of params.pendingPlans) {
    planById.set(plan.batchId, plan);
  }

  const replacementsByPlanId = new Map<string, PlanScheduleAircraftReplacement[]>();
  const trailingTargets: PlanScheduleAircraftReplacement[] = [];

  for (let i = 0; i < params.targets.length; i += 1) {
    const t = params.targets[i];
    if (!t) continue;
    if (t.kind === 'planned' && t.plannedAircraft) {
      const parentPlan = planById.get(t.plannedAircraft.planId);
      if (parentPlan) {
        const list = replacementsByPlanId.get(parentPlan.batchId) ?? [];
        list.push({
          aircraftRef: { batchRef: t.plannedAircraft.batchRef },
          rotations: t.rotations,
          effectiveFromMinute: t.effectiveFromMinute,
          revisionTag: `${params.batchTag}-p${String(i + 1)}`,
        });
        replacementsByPlanId.set(parentPlan.batchId, list);
      }
      continue;
    }

    if (t.kind === 'committed' && t.aircraftId) {
      const existingPlanMatch = findPendingSchedulePlanForCommittedTail(
        t.aircraftId,
        params.pendingPlans,
      );
      if (existingPlanMatch) {
        const list = replacementsByPlanId.get(existingPlanMatch.plan.batchId) ?? [];
        list.push({
          aircraftRef: { aircraftId: t.aircraftId },
          rotations: t.rotations,
          effectiveFromMinute: t.effectiveFromMinute,
          revisionTag: `${params.batchTag}-c${String(i + 1)}`,
        });
        replacementsByPlanId.set(existingPlanMatch.plan.batchId, list);
      } else {
        trailingTargets.push({
          aircraftRef: { aircraftId: t.aircraftId },
          rotations: t.rotations,
          effectiveFromMinute: t.effectiveFromMinute,
          revisionTag: `${params.batchTag}-n${String(i + 1)}`,
        });
      }
    }
  }

  // Sort amended plans strictly by (queueOrder ASC, batchId ASC) and accumulate prior rotations
  const plansToAmend = [...replacementsByPlanId.keys()]
    .flatMap((id) => {
      const found = planById.get(id);
      return found ? [found] : [];
    })
    .sort((a, b) =>
      a.queueOrder !== b.queueOrder
        ? a.queueOrder - b.queueOrder
        : compareCodepoint(a.batchId, b.batchId),
    );

  const runningActiveRotations: RotationTemplate[] = [
    ...(params.externalActiveRotations ?? []),
  ];
  const amendItems: CompiledPlanAmendmentItem[] = [];

  for (let idx = 0; idx < plansToAmend.length; idx += 1) {
    const parentPlan = plansToAmend[idx];
    if (!parentPlan) continue;
    const replacements = replacementsByPlanId.get(parentPlan.batchId) ?? [];
    const amendedBatch = compilePlanScheduleAmendment({
      parentPlan,
      worldId: params.worldId,
      airlineId: params.airlineId,
      expectedVersion: params.expectedVersion,
      commandTag: `${params.batchTag}-am${String(idx + 1)}`,
      replacements,
      serviceEnvelopes: params.serviceEnvelopes,
      throughServiceEnvelopes: params.throughServiceEnvelopes,
      externalActiveRotations: runningActiveRotations,
    });
    for (const rep of replacements) {
      runningActiveRotations.push(...rep.rotations);
    }
    amendItems.push({
      batchId: parentPlan.batchId,
      queueOrder: parentPlan.queueOrder,
      expectedPlanRevision: parentPlan.planRevision,
      label: parentPlan.label,
      batch: amendedBatch,
    });
  }

  let trailingBatch: CommandBatch | null = null;
  if (trailingTargets.length > 0) {
    const trailingRotations = trailingTargets.flatMap((t) => t.rotations);
    const availableForTrailing = [...runningActiveRotations, ...trailingRotations];
    const commands: CommandEnvelope[] = [];

    for (let i = 0; i < params.serviceEnvelopes.length; i += 1) {
      const env = params.serviceEnvelopes[i];
      if (!env) continue;
      commands.push({
        ...env,
        id: asCommandId(`cmd-${params.batchTag}-tsvc-${String(i + 1)}`),
        expectedVersion: params.expectedVersion,
      });
    }

    for (let i = 0; i < params.throughServiceEnvelopes.length; i += 1) {
      const env = params.throughServiceEnvelopes[i];
      if (!env) continue;
      if (
        env.command.kind === 'UpsertThroughService' &&
        hasMatchingThroughLegChainInRotations(
          env.command.legServiceIds,
          availableForTrailing,
          MAX_THROUGH_DWELL_MINUTES,
        )
      ) {
        commands.push({
          ...env,
          id: asCommandId(`cmd-${params.batchTag}-tthru-${String(i + 1)}`),
          expectedVersion: params.expectedVersion,
        });
      }
    }

    for (let i = 0; i < trailingTargets.length; i += 1) {
      const rep = trailingTargets[i];
      if (!rep) continue;
      commands.push({
        id: asCommandId(`cmd-${params.batchTag}-tsched-${String(i + 1)}`),
        worldId: params.worldId,
        airlineId: params.airlineId,
        expectedVersion: params.expectedVersion,
        command: {
          kind: 'SetAircraftSchedule',
          aircraft: rep.aircraftRef,
          revision: {
            revisionId: asRevisionId(`rev-${rep.revisionTag}`),
            effectiveFromMinute: rep.effectiveFromMinute,
            rotations: [...rep.rotations],
          },
        },
      });
    }

    trailingBatch = {
      id: asBatchId(`batch-${params.batchTag}-multi`),
      commands,
    };
  }

  return {
    amendItems,
    trailingBatch,
  };
}

export interface EffectiveOwnFlightLineView extends FlightLineView {
  readonly isQueuedOnly: boolean;
  readonly hasPendingUpdate: boolean;
  readonly sourcePlanId: BatchId | null;
}

/**
 * Projects committed own Flight Lines forward across `pendingPlans` (`queueOrder ASC`),
 * supporting `UpsertFlightLine` and `DeleteFlightLine` so Flight Lines created, edited,
 * or deleted mid-turn appear immediately across `Routes`, `Schedule`, and `FlightLineEditorModal`.
 */
export function resolveEffectiveOwnFlightLinesFromPlans(params: {
  readonly committedFlightLines: readonly FlightLineView[];
  readonly pendingPlans: readonly PendingPlanSummaryView[];
  readonly airlineId: AirlineId;
}): readonly EffectiveOwnFlightLineView[] {
  const map = new Map<string, EffectiveOwnFlightLineView>();
  for (const fl of params.committedFlightLines) {
    map.set(fl.id, {
      ...fl,
      isQueuedOnly: false,
      hasPendingUpdate: false,
      sourcePlanId: null,
    });
  }

  const orderedPlans = [...params.pendingPlans].sort((a, b) =>
    a.queueOrder !== b.queueOrder
      ? a.queueOrder - b.queueOrder
      : compareCodepoint(a.batchId, b.batchId),
  );

  for (const plan of orderedPlans) {
    for (const env of plan.batch.commands) {
      const cmd = env.command;
      if (cmd.kind === 'UpsertFlightLine') {
        const prev = map.get(cmd.flightLine.id);
        const hasExtra =
          cmd.flightLine.legExtraFlightMinutes !== undefined &&
          cmd.flightLine.legExtraFlightMinutes.some((m) => m > 0);
        map.set(cmd.flightLine.id, {
          ...cmd.flightLine,
          ...(hasExtra && cmd.flightLine.legExtraFlightMinutes
            ? { legExtraFlightMinutes: [...cmd.flightLine.legExtraFlightMinutes] }
            : {}),
          airlineId: params.airlineId,
          throughDraftFares: [...(cmd.flightLine.throughDraftFares ?? [])],
          isQueuedOnly: prev ? prev.isQueuedOnly : true,
          hasPendingUpdate: true,
          sourcePlanId: plan.batchId,
        });
      } else if (cmd.kind === 'DeleteFlightLine') {
        map.delete(cmd.flightLineId);
      }
    }
  }

  return [...map.values()].sort((a, b) => compareCodepoint(a.id, b.id));
}

function areRotationArraysEqual(
  a: readonly RotationTemplate[],
  b: readonly RotationTemplate[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const ra = a[i];
    const rb = b[i];
    if (
      !ra ||
      !rb ||
      ra.rotationId !== rb.rotationId ||
      ra.departureMinuteOfWeek !== rb.departureMinuteOfWeek ||
      ra.legs.length !== rb.legs.length
    ) {
      return false;
    }
    for (let j = 0; j < ra.legs.length; j += 1) {
      const la = ra.legs[j];
      const lb = rb.legs[j];
      if (
        !la ||
        !lb ||
        la.legId !== lb.legId ||
        la.serviceId !== lb.serviceId ||
        la.dwellAfterArrivalMinutes !== lb.dwellAfterArrivalMinutes ||
        (la.extraFlightMinutes ?? 0) !== (lb.extraFlightMinutes ?? 0)
      ) {
        return false;
      }
    }
  }
  return true;
}

function appendAndSortCanonicalBatch(
  batch: CommandBatch,
  extraCommands: readonly CommandEnvelope[],
  expectedVersion: number,
  dedupFlightLineIds?: ReadonlySet<string>,
): CommandBatch {
  const dedupCancelServiceIds = new Set<string>();
  const dedupCancelThroughIds = new Set<string>();
  for (const env of extraCommands) {
    if (env.command.kind === 'CancelService') {
      dedupCancelServiceIds.add(env.command.serviceId);
    } else if (env.command.kind === 'CancelThroughService') {
      dedupCancelThroughIds.add(env.command.throughServiceId);
    }
  }

  const kept = batch.commands
    .filter((env) => {
      if (
        dedupFlightLineIds &&
        env.command.kind === 'UpsertFlightLine' &&
        dedupFlightLineIds.has(env.command.flightLine.id)
      ) {
        return false;
      }
      if (
        dedupFlightLineIds &&
        env.command.kind === 'DeleteFlightLine' &&
        dedupFlightLineIds.has(env.command.flightLineId)
      ) {
        return false;
      }
      if (
        env.command.kind === 'CancelService' &&
        dedupCancelServiceIds.has(env.command.serviceId)
      ) {
        return false;
      }
      if (
        env.command.kind === 'CancelThroughService' &&
        dedupCancelThroughIds.has(env.command.throughServiceId)
      ) {
        return false;
      }
      return true;
    })
    .map((env) => ({ ...env, expectedVersion }));

  const combined = [
    ...kept,
    ...extraCommands.map((env) => ({ ...env, expectedVersion })),
  ];
  const indexed = combined.map((env, index) => ({
    env,
    rank: getCanonicalCommandRank(env),
    index,
  }));
  indexed.sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.index - b.index));
  return {
    id: batch.id,
    commands: indexed.map((entry) => entry.env),
  };
}

function isRealtimeTailDeferredToTouchdown(
  tail: EffectiveTailSnapshot,
  nextBoundaryMinute: number,
): boolean {
  if (tail.operationalState !== undefined) {
    return tail.operationalState !== 'idle_at_base';
  }
  if (tail.inFlightOccurrence != null) {
    return true;
  }
  if (tail.currentAirportId !== undefined && tail.currentAirportId !== tail.baseId) {
    return true;
  }
  return tail.groundOccupancyUntilMinute > nextBoundaryMinute;
}

/**
 * Compiles creating or editing a Flight Line (including 0-tail route-only saves, single-tail,
 * or multi-tail per-weekday assignments, unassigning removed/incompatible tails, apex-safe
 * `ThroughService` activation/pruning, and safe frozen-clamped discontinuation of superseded legs).
 */
export function compileFlightLineSubmissionPlan(params: {
  readonly flightLine: FlightLineTemplate;
  readonly previousFlightLine: FlightLineView | null;
  readonly legs: readonly ComputedFlightLineLeg[];
  readonly throughOffers: readonly ApexSafeThroughOffer[];
  readonly allTails: readonly EffectiveTailSnapshot[];
  readonly ownerTailKeyByWeekday: Readonly<Record<number, string | null>>;
  readonly pendingPlans: readonly PendingPlanSummaryView[];
  readonly existingThroughServices: readonly RouteThroughServiceView[];
  readonly baseUtcOffsetMinutes: number;
  readonly nextBoundaryMinute: number;
  readonly worldId: WorldId;
  readonly airlineId: AirlineId;
  readonly expectedVersion: number;
  readonly batchTag: string;
  readonly clockMode?: WorldClockMode;
}): CompiledMultiAircraftSubmissionPlan {
  const {
    flightLine,
    previousFlightLine,
    legs,
    throughOffers,
    allTails,
    ownerTailKeyByWeekday,
    pendingPlans,
    existingThroughServices,
    baseUtcOffsetMinutes,
    nextBoundaryMinute,
    worldId,
    airlineId,
    expectedVersion,
    batchTag,
  } = params;

  const weekdaysByTailKey = new Map<string, number[]>();
  let totalAssignedCycles = 0;
  for (const day of flightLine.activeWeekdays) {
    const ownerKey = ownerTailKeyByWeekday[day] ?? null;
    if (ownerKey) {
      const list = weekdaysByTailKey.get(ownerKey) ?? [];
      list.push(day);
      weekdaysByTailKey.set(ownerKey, list);
      totalAssignedCycles += 1;
    }
  }

  const isRealtime = params.clockMode === 'realtime';
  const targets: MultiAircraftSubmissionTarget[] = [];
  const untouchedExternalRotations: RotationTemplate[] = [];
  const resultingAllRotations: RotationTemplate[] = [];
  const deferredActiveRotationsInRealtime: RotationTemplate[] = [];
  let maxAffectedEffectiveMinute = nextBoundaryMinute;

  const repeatsPerDay = Math.max(1, Math.trunc(flightLine.repeatsPerDay ?? 1));
  const legsPerRun = 2 * Math.max(0, flightLine.stopAirportIds.length - 1);
  const isExpandedRuns =
    repeatsPerDay > 1 && legsPerRun > 0 && flightLine.legServiceIds.length === repeatsPerDay * legsPerRun;
  const runStartOffsetsMinutes: number[] = [];
  if (isExpandedRuns) {
    for (let r = 0; r < repeatsPerDay; r += 1) {
      runStartOffsetsMinutes.push(legs[r * legsPerRun]?.depOffsetMinutes ?? 0);
    }
  }
  const singleCycleMinutes = isExpandedRuns
    ? legs
        .slice(0, legsPerRun)
        .reduce((sum, leg) => sum + leg.blockMinutes + leg.dwellAfterArrivalMinutes, 0)
    : legs.reduce((sum, leg) => sum + leg.blockMinutes + leg.dwellAfterArrivalMinutes, 0);

  for (const tail of allTails) {
    const keptRotations = tail.rotations.filter((rot) => {
      if (rotationBelongsToFlightLine({ rotation: rot, flightLine })) return false;
      if (
        previousFlightLine &&
        rotationBelongsToFlightLine({ rotation: rot, flightLine: previousFlightLine })
      ) {
        return false;
      }
      return true;
    });

    const assignedDays = (weekdaysByTailKey.get(tail.tailKey) ?? []).sort((a, b) => a - b);
    const addedRotations: RotationTemplate[] = assignedDays.flatMap((day) =>
      buildFlightLineDayRotations({
        flightLineId: flightLine.id,
        weekdayIndex: day,
        aircraftRef: tail.aircraftRef,
        firstDepartureMinuteOfWeek: computeFlightLineCycleUtcDeparture({
          weekdayIndex: day,
          departureMinute: flightLine.departureMinute,
          timeReference: flightLine.timeReference,
          baseUtcOffsetMinutes,
        }),
        singleCycleMinutes,
        repeatsPerDay,
        ...(runStartOffsetsMinutes.length > 0 ? { runStartOffsetsMinutes } : {}),
        legsPerRun: legsPerRun > 0 ? legsPerRun : flightLine.legServiceIds.length,
        legServiceIds: flightLine.legServiceIds,
        legDwellMinutes: flightLine.legDwellMinutes,
        legExtraFlightMinutes: flightLine.legExtraFlightMinutes,
      }),
    );

    const nextRotations = [...keptRotations, ...addedRotations].sort(
      (a, b) =>
        a.departureMinuteOfWeek - b.departureMinuteOfWeek ||
        compareCodepoint(a.rotationId, b.rotationId),
    );
    resultingAllRotations.push(...nextRotations);

    const changed = !areRotationArraysEqual(tail.rotations, nextRotations);
    if (changed) {
      const effectiveFromMinute =
        !isRealtime && tail.kind === 'committed'
          ? Math.max(nextBoundaryMinute, tail.earliestUnfrozenTransitionMinute ?? nextBoundaryMinute)
          : nextBoundaryMinute;
      if (effectiveFromMinute > maxAffectedEffectiveMinute) {
        maxAffectedEffectiveMinute = effectiveFromMinute;
      }
      if (isRealtime && isRealtimeTailDeferredToTouchdown(tail, nextBoundaryMinute)) {
        deferredActiveRotationsInRealtime.push(...(tail.activeCommittedRotations ?? tail.rotations));
      }
      targets.push({
        kind: tail.kind,
        ...(tail.aircraftId ? { aircraftId: tail.aircraftId } : {}),
        ...(tail.plannedAircraft ? { plannedAircraft: tail.plannedAircraft } : {}),
        rotations: nextRotations,
        effectiveFromMinute,
      });
    } else {
      untouchedExternalRotations.push(...tail.rotations);
      if (isRealtime && isRealtimeTailDeferredToTouchdown(tail, nextBoundaryMinute)) {
        deferredActiveRotationsInRealtime.push(...(tail.activeCommittedRotations ?? tail.rotations));
      }
    }
  }

  const serviceEnvelopes: CommandEnvelope[] = legs.map((leg, idx) => ({
    id: asCommandId(`cmd-${batchTag}-svc-${String(idx + 1)}`),
    worldId,
    airlineId,
    expectedVersion,
    command: {
      kind: 'UpsertService',
      serviceId: leg.serviceId,
      originId: leg.originId,
      destinationId: leg.destinationId,
      fareCents: leg.fareCents,
      ...(leg.activeCabinFaresCents !== undefined
        ? { cabinFaresCents: leg.activeCabinFaresCents }
        : {}),
      ...(leg.maxBoardedPassengers !== null
        ? { maxBoardedPassengers: leg.maxBoardedPassengers }
        : leg.clearsExistingCap
          ? { maxBoardedPassengers: null }
          : {}),
    },
  }));

  // P1-1.6c + P1-1.7: Auto-sum component leg fares (and per-cabin fares) for every eligible
  // same-direction through-service (detour <= 2.5x and intermediate dwell <= 180m) whenever >= 1 cycle is assigned.
  const legByServiceId = new Map<string, ComputedFlightLineLeg>();
  for (const leg of legs) {
    legByServiceId.set(String(leg.serviceId), leg);
  }
  const activeThroughOffers =
    totalAssignedCycles > 0
      ? throughOffers.filter((o) => o.detourValid && o.dwellValid)
      : [];
  const activeThroughIds = new Set<string>(activeThroughOffers.map((o) => String(o.throughServiceId)));

  const throughServiceEnvelopes: CommandEnvelope[] = activeThroughOffers.map((offer, idx) => {
    const matchedLegs = offer.serviceIds
      .map((sid) => legByServiceId.get(String(sid)))
      .filter((l): l is ComputedFlightLineLeg => l !== undefined);
    const autoSumFareCents = matchedLegs.reduce((sum, l) => sum + l.fareCents, 0);
    let autoSumCabinFares: CabinFaresCents | undefined = offer.cabinFaresCents;
    if (matchedLegs.some((l) => l.activeCabinFaresCents !== undefined)) {
      const summed: Partial<Record<CabinClass4, number>> = {};
      for (const cabin of CABIN_CLASS4_ORDER) {
        if (!matchedLegs.some((l) => l.activeCabinFaresCents?.[cabin] !== undefined)) continue;
        summed[cabin] = matchedLegs.reduce(
          (sum, l) => sum + (l.activeCabinFaresCents?.[cabin] ?? l.cabinFaresCents[cabin]),
          0,
        );
      }
      autoSumCabinFares = normalizeCabinFaresNumber(summed);
    }
    const resolvedThroughFareCents = autoSumCabinFares
      ? resolvePrimaryFareFromCabinFares(
          autoSumCabinFares,
          autoSumFareCents > 0 ? autoSumFareCents : offer.fareCents,
        )
      : autoSumFareCents > 0
        ? autoSumFareCents
        : offer.fareCents;
    return {
      id: asCommandId(`cmd-${batchTag}-thru-${String(idx + 1)}`),
      worldId,
      airlineId,
      expectedVersion,
      command: {
        kind: 'UpsertThroughService',
        throughServiceId: offer.throughServiceId,
        legServiceIds: [...offer.serviceIds],
        fareCents: resolvedThroughFareCents,
        ...(autoSumCabinFares !== undefined ? { cabinFaresCents: autoSumCabinFares } : {}),
      },
    };
  });

  const upsertFlightLineEnv: CommandEnvelope = {
    id: asCommandId(`cmd-${batchTag}-fl`),
    worldId,
    airlineId,
    expectedVersion,
    command: {
      kind: 'UpsertFlightLine',
      flightLine,
    },
  };

  // Detect any active through-services previously associated with this Flight Line that must now be cancelled
  const ownedServiceSet = new Set<string>([
    ...flightLine.legServiceIds.map(String),
    ...(previousFlightLine?.legServiceIds.map(String) ?? []),
  ]);
  const cleanupEnvelopes: CommandEnvelope[] = [];
  let cancelThruSeq = 1;
  for (const ts of existingThroughServices) {
    if (ts.lifecycle !== 'active') continue;
    const belongsToThisFl = ts.legServiceIds.every((id) => ownedServiceSet.has(String(id)));
    if (!belongsToThisFl) continue;
    if (activeThroughIds.has(String(ts.id))) continue;
    // Also skip if still matched by another rotation outside this Flight Line (or an airborne activeRevision)
    if (
      hasMatchingThroughLegChainInRotations(
        ts.legServiceIds,
        [...resultingAllRotations, ...deferredActiveRotationsInRealtime],
        MAX_THROUGH_DWELL_MINUTES,
      )
    ) {
      continue;
    }
    cleanupEnvelopes.push({
      id: asCommandId(`cmd-${batchTag}-cthru-${String(cancelThruSeq)}`),
      worldId,
      airlineId,
      expectedVersion,
      command: {
        kind: 'CancelThroughService',
        throughServiceId: asThroughServiceId(ts.id),
        effectiveFromMinute: maxAffectedEffectiveMinute,
      },
    });
    cancelThruSeq += 1;
  }

  // Safely discontinue any superseded leg ServiceIds from previousFlightLine no longer used anywhere
  const newServiceSet = new Set<string>(flightLine.legServiceIds.map(String));
  const referencedServiceIdsAfter = new Set<string>();
  for (const rot of [...resultingAllRotations, ...deferredActiveRotationsInRealtime]) {
    for (const leg of rot.legs) {
      referencedServiceIdsAfter.add(String(leg.serviceId));
    }
  }
  let cancelSvcSeq = 1;
  for (const oldSvcId of previousFlightLine?.legServiceIds ?? []) {
    if (newServiceSet.has(String(oldSvcId))) continue;
    if (referencedServiceIdsAfter.has(String(oldSvcId))) continue;
    cleanupEnvelopes.push({
      id: asCommandId(`cmd-${batchTag}-csvc-${String(cancelSvcSeq)}`),
      worldId,
      airlineId,
      expectedVersion,
      command: {
        kind: 'CancelService',
        serviceId: asServiceId(oldSvcId),
        effectiveFromMinute: maxAffectedEffectiveMinute,
      },
    });
    cancelSvcSeq += 1;
  }

  const basePlan = compileMultiAircraftSubmissionPlan({
    targets,
    pendingPlans,
    serviceEnvelopes,
    throughServiceEnvelopes,
    externalActiveRotations: untouchedExternalRotations,
    worldId,
    airlineId,
    expectedVersion,
    batchTag,
  });

  const finalExtra = [upsertFlightLineEnv, ...cleanupEnvelopes];
  const dedupFlSet = new Set<string>([String(flightLine.id)]);

  if (basePlan.trailingBatch) {
    return {
      amendItems: basePlan.amendItems,
      trailingBatch: appendAndSortCanonicalBatch(
        basePlan.trailingBatch,
        finalExtra,
        expectedVersion,
        dedupFlSet,
      ),
    };
  }

  if (basePlan.amendItems.length > 0) {
    const lastIdx = basePlan.amendItems.length - 1;
    const nextAmends = basePlan.amendItems.map((item, idx) =>
      idx === lastIdx
        ? {
            ...item,
            batch: appendAndSortCanonicalBatch(
              item.batch,
              finalExtra,
              expectedVersion,
              dedupFlSet,
            ),
          }
        : item,
    );
    return {
      amendItems: nextAmends,
      trailingBatch: null,
    };
  }

  // 0-tail save (or template-only update where no tail rotation changed): single clean trailing batch
  const standaloneCommands = [...serviceEnvelopes, ...finalExtra];
  const indexed = standaloneCommands.map((env, index) => ({
    env,
    rank: getCanonicalCommandRank(env),
    index,
  }));
  indexed.sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.index - b.index));

  return {
    amendItems: [],
    trailingBatch: {
      id: asBatchId(`batch-${batchTag}-fl`),
      commands: indexed.map((entry) => entry.env),
    },
  };
}

/**
 * Compiles deleting a Flight Line: removes all its rotations from affected tails (clamped to
 * `Math.max(nextBoundaryMinute, earliestUnfrozenTransitionMinute)`), cancels dependent active
 * `ThroughService`s and unused Flight-Line-scoped `ServiceId`s safely, and emits `DeleteFlightLine`.
 */
export function compileDeleteFlightLineSubmissionPlan(params: {
  readonly flightLine: FlightLineView;
  readonly isPersisted: boolean;
  readonly otherFlightLines: readonly FlightLineView[];
  readonly allTails: readonly EffectiveTailSnapshot[];
  readonly pendingPlans: readonly PendingPlanSummaryView[];
  readonly existingThroughServices: readonly RouteThroughServiceView[];
  readonly nextBoundaryMinute: number;
  readonly worldId: WorldId;
  readonly airlineId: AirlineId;
  readonly expectedVersion: number;
  readonly batchTag: string;
  readonly clockMode?: WorldClockMode;
}): CompiledMultiAircraftSubmissionPlan {
  const {
    flightLine,
    isPersisted,
    otherFlightLines,
    allTails,
    pendingPlans,
    existingThroughServices,
    nextBoundaryMinute,
    worldId,
    airlineId,
    expectedVersion,
    batchTag,
  } = params;

  const isRealtime = params.clockMode === 'realtime';
  const targets: MultiAircraftSubmissionTarget[] = [];
  const untouchedExternalRotations: RotationTemplate[] = [];
  const resultingAllRotations: RotationTemplate[] = [];
  const deferredActiveRotationsInRealtime: RotationTemplate[] = [];
  let maxAffectedEffectiveMinute = nextBoundaryMinute;

  for (const tail of allTails) {
    const keptRotations = tail.rotations.filter(
      (rot) => !rotationBelongsToFlightLine({ rotation: rot, flightLine }),
    );
    resultingAllRotations.push(...keptRotations);
    const activeRots = tail.activeCommittedRotations ?? tail.rotations;
    const activeHadDeletedFl = activeRots.some((rot) =>
      rotationBelongsToFlightLine({ rotation: rot, flightLine }),
    );
    if (keptRotations.length !== tail.rotations.length || (isRealtime && activeHadDeletedFl)) {
      if (isRealtime && isPersisted && keptRotations.length === 0) {
        continue;
      }
      const effectiveFromMinute =
        !isRealtime && tail.kind === 'committed'
          ? Math.max(nextBoundaryMinute, tail.earliestUnfrozenTransitionMinute ?? nextBoundaryMinute)
          : nextBoundaryMinute;
      if (effectiveFromMinute > maxAffectedEffectiveMinute) {
        maxAffectedEffectiveMinute = effectiveFromMinute;
      }
      if (isRealtime && isRealtimeTailDeferredToTouchdown(tail, nextBoundaryMinute)) {
        deferredActiveRotationsInRealtime.push(...activeRots);
      }
      targets.push({
        kind: tail.kind,
        ...(tail.aircraftId ? { aircraftId: tail.aircraftId } : {}),
        ...(tail.plannedAircraft ? { plannedAircraft: tail.plannedAircraft } : {}),
        rotations: keptRotations,
        effectiveFromMinute,
      });
    } else {
      untouchedExternalRotations.push(...tail.rotations);
    }
  }

  const flServiceSet = new Set<string>(flightLine.legServiceIds.map(String));
  const otherReferencedServices = new Set<string>();
  for (const otherFl of otherFlightLines) {
    if (otherFl.id === flightLine.id) continue;
    for (const sid of otherFl.legServiceIds) {
      otherReferencedServices.add(String(sid));
    }
  }
  for (const rot of [...resultingAllRotations, ...deferredActiveRotationsInRealtime]) {
    for (const leg of rot.legs) {
      otherReferencedServices.add(String(leg.serviceId));
    }
  }

  const cleanupCommands: CommandEnvelope[] = [];
  if (isPersisted) {
    cleanupCommands.push({
      id: asCommandId(`cmd-${batchTag}-delfl`),
      worldId,
      airlineId,
      expectedVersion,
      command: {
        kind: 'DeleteFlightLine',
        flightLineId: flightLine.id,
      },
    });
  }

  let ctSeq = 1;
  for (const ts of existingThroughServices) {
    if (ts.lifecycle !== 'active') continue;
    const belongs = ts.legServiceIds.every((id) => flServiceSet.has(String(id)));
    if (!belongs) continue;
    if (
      hasMatchingThroughLegChainInRotations(
        ts.legServiceIds,
        [...resultingAllRotations, ...deferredActiveRotationsInRealtime],
        MAX_THROUGH_DWELL_MINUTES,
      )
    ) {
      continue;
    }
    cleanupCommands.push({
      id: asCommandId(`cmd-${batchTag}-cthru-${String(ctSeq)}`),
      worldId,
      airlineId,
      expectedVersion,
      command: {
        kind: 'CancelThroughService',
        throughServiceId: asThroughServiceId(ts.id),
        effectiveFromMinute: maxAffectedEffectiveMinute,
      },
    });
    ctSeq += 1;
  }

  let csSeq = 1;
  for (const svcId of flightLine.legServiceIds) {
    if (otherReferencedServices.has(String(svcId))) continue;
    cleanupCommands.push({
      id: asCommandId(`cmd-${batchTag}-csvc-${String(csSeq)}`),
      worldId,
      airlineId,
      expectedVersion,
      command: {
        kind: 'CancelService',
        serviceId: asServiceId(svcId),
        effectiveFromMinute: maxAffectedEffectiveMinute,
      },
    });
    csSeq += 1;
  }

  const basePlan = compileMultiAircraftSubmissionPlan({
    targets,
    pendingPlans,
    serviceEnvelopes: [],
    throughServiceEnvelopes: [],
    externalActiveRotations: untouchedExternalRotations,
    worldId,
    airlineId,
    expectedVersion,
    batchTag,
  });

  if (basePlan.trailingBatch) {
    return {
      amendItems: basePlan.amendItems,
      trailingBatch: appendAndSortCanonicalBatch(
        basePlan.trailingBatch,
        cleanupCommands,
        expectedVersion,
      ),
    };
  }

  if (basePlan.amendItems.length > 0 && cleanupCommands.length > 0) {
    // Emit cleanupCommands (DeleteFlightLine + CancelThroughService + CancelService) in a trailing batch
    // so if an earlier amended plan also created the Flight Line or services, queue order stays crisp.
    const indexed = cleanupCommands.map((env, index) => ({
      env,
      rank: getCanonicalCommandRank(env),
      index,
    }));
    indexed.sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.index - b.index));
    return {
      amendItems: basePlan.amendItems,
      trailingBatch: {
        id: asBatchId(`batch-${batchTag}-del`),
        commands: indexed.map((entry) => entry.env),
      },
    };
  }

  if (cleanupCommands.length === 0) {
    return basePlan;
  }

  const indexed = cleanupCommands.map((env, index) => ({
    env,
    rank: getCanonicalCommandRank(env),
    index,
  }));
  indexed.sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.index - b.index));
  return {
    amendItems: [],
    trailingBatch: {
      id: asBatchId(`batch-${batchTag}-del`),
      commands: indexed.map((entry) => entry.env),
    },
  };
}

export function extractPendingRotationsByAircraftId(
  pendingPlans: readonly PendingPlanSummaryView[],
): ReadonlyMap<string, readonly RotationTemplate[]> {
  const map = new Map<string, readonly RotationTemplate[]>();
  const ordered = [...pendingPlans].sort((a, b) =>
    a.queueOrder !== b.queueOrder
      ? a.queueOrder - b.queueOrder
      : compareCodepoint(a.batchId, b.batchId),
  );
  for (const plan of ordered) {
    for (const env of plan.batch.commands) {
      if (
        env.command.kind === 'SetAircraftSchedule' &&
        'aircraftId' in env.command.aircraft
      ) {
        map.set(env.command.aircraft.aircraftId, env.command.revision.rotations);
      }
    }
  }
  return map;
}

export function extractPendingBaseByAircraftId(
  pendingPlans: readonly PendingPlanSummaryView[],
): ReadonlyMap<string, AirportId> {
  const map = new Map<string, AirportId>();
  const ordered = [...pendingPlans].sort((a, b) =>
    a.queueOrder !== b.queueOrder
      ? a.queueOrder - b.queueOrder
      : compareCodepoint(a.batchId, b.batchId),
  );
  for (const plan of ordered) {
    for (const env of plan.batch.commands) {
      if (env.command.kind === 'RebaseAircraft') {
        map.set(env.command.aircraftId, env.command.newBaseId);
      }
    }
  }
  return map;
}

