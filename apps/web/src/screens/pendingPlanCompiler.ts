import {
  asCommandId,
  compareCodepoint,
  shouldEmitCabinReconfiguration,
  type AircraftCabinConfig,
  type AircraftTypeFixture,
  type AirlineId,
  type AirportId,
  type BatchId,
  type CommandBatch,
  type CommandEnvelope,
  type PendingPlanSummaryView,
  type WorldId,
} from '@airline-tycoon/shared';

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

function getCanonicalCommandRank(env: CommandEnvelope): number {
  switch (env.command.kind) {
    case 'EstablishBase':
      return 10;
    case 'BuyAircraft':
      return 20;
    case 'ReconfigureAircraftCabin':
      return 30;
    case 'UpsertService':
      return 40;
    case 'UpsertThroughService':
      return 50;
    case 'SetAircraftSchedule':
      return 60;
    default:
      return 70;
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
  if (nextRouteCommands) {
    for (const env of nextRouteCommands) {
      if (env.command.kind === 'UpsertService') {
        incomingServiceIds.add(env.command.serviceId);
      } else if (env.command.kind === 'UpsertThroughService') {
        incomingThroughIds.add(env.command.throughServiceId);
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

  // Stable sort into canonical intra-batch execution order
  const indexed = workingCommands.map((env, index) => ({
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
