import { randomUUID } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import {
  CABIN_CLASS4_ORDER,
  asAircraftTypeId,
  asWorldId,
  compareCodepoint,
  divRoundHalfAwayFromZero,
  type AircraftId,
  type AircraftTypeId,
  type AirlineId,
  type CabinClass4,
  type CabinClass4BigIntString,
  type CabinClass4LoadFactorBps,
  type ClockState,
  type CommandBatch,
  type CompletedWeekReplaySnapshot,
  type ErrorCode,
  type OccurrenceId,
  type OwnServiceWeeklyTraffic,
  type PublicRivalRolling7dSummary,
  type PublicServiceWeeklyTraffic,
  type RealtimeFlightOccurrenceView,
  type RealtimeInvalidatedScope,
  type RealtimePlayerHudMetrics,
  type RealtimeSpeedMultiplier,
  type RealtimeStreamAlert,
  type RealtimeStreamClockEvent,
  type RealtimeStreamEvent,
  type RealtimeStreamMutationEvent,
  type RealtimeStreamSnapshotEvent,
  type RealtimeStreamTickEvent,
  type RealtimeTailStateView,
  type Rolling7dAirlineFinancialsView,
  type SetWorldClockResponse,
  type StagedTailTransitionReceipt,
  type SubmitCommandBatchResponse,
  type WorldId,
} from '@airline-tycoon/shared';
import {
  PersistenceConflictError,
  type PersistedBatchRecord,
  type PersistedLedgerEntryRecord,
  type PersistedWeeklyReportRecord,
  type Persistence,
  type WorldRecord,
} from '@airline-tycoon/database';
import {
  computeRolling7dAirlineFinancials,
  computeRolling7dServiceTraffic,
  computeTotalEquityCents,
  deserializeWorldStateFromJson,
  firstRollingLegIndexAtOrAfter,
  formatEventCursor,
  getAirlineOperatingBaseIds,
  isPartnershipActiveAt,
  resolveTailOperationalState,
  type AirlineState,
  type CatalogIndex,
  type ScheduledLegState,
  type WorldState,
} from '@airline-tycoon/simulation';
import type { ShadowVault } from '../persistence/shadowVault.js';
import type { FencedWorldAdvanceCoordinator, TurnCommittedHookContext } from '../workers/coordinator.js';
import type { WorkerRealtimeCheckpointPayload } from '../workers/protocol.js';
import { applyWorkerRealtimeStatePatch } from '../workers/realtimeStatePatch.js';
import { emitPerfLog, nowMs } from '../telemetry/perf.js';

export const REALTIME_BATCH_INTERVAL_MS = 100;
export const REALTIME_MAX_WALL_DT_SEC = 0.25;
export const REALTIME_CHECKPOINT_INTERVAL_MS = 5_000;
export const REALTIME_SSE_HEARTBEAT_INTERVAL_MS = 15_000;

export interface MarketIntelPolicyFn {
  (
    world: WorldState,
    actorAirlineId: AirlineId,
  ): {
    readonly rivalHistoricalRouteTraffic: boolean;
  };
}

export interface RealtimeHttpErrorShape {
  readonly statusCode: number;
  readonly code: ErrorCode;
  readonly message: string;
  readonly details?: Record<string, unknown>;
  readonly params?: Record<string, string | number | boolean>;
}

export interface SseStreamCallbacks {
  readonly writeFrame: (eventName: RealtimeStreamEvent['kind'], dataJson: string) => void;
  readonly writeComment: (comment: string) => void;
  readonly closeStream: () => void;
}

interface ActiveSseSubscriber {
  readonly id: string;
  readonly callbacks: SseStreamCallbacks;
  readonly heartbeatTimer: NodeJS.Timeout;
  closed: boolean;
}

interface RealtimeWorldSession {
  readonly worldId: WorldId;
  fencingToken: string;
  durableWorld: WorldRecord;
  catalog: CatalogIndex;
  liveState: WorldState;
  liveVersion: number;
  durableVersion: number;
  paused: boolean;
  speed: RealtimeSpeedMultiplier;
  lastActiveSpeed: RealtimeSpeedMultiplier;
  accumSimMinutes: number;
  lastWallPerfMs: number;
  lastCheckpointWallPerfMs: number;
  unflushedLedgerEntries: PersistedLedgerEntryRecord[];
  unflushedWeeklyReports: Map<string, PersistedWeeklyReportRecord>;
  latestInMemoryWeekReplay: CompletedWeekReplaySnapshot | null;
  prevTailStatesById: Map<AircraftId, RealtimeTailStateView>;
  activeFlightsById: Map<OccurrenceId, RealtimeFlightOccurrenceView>;
  timer: NodeJS.Timeout | null;
  tickScheduledOrInFlight: boolean;
  readonly subscribers: Set<ActiveSseSubscriber>;
}

export interface ResidentWorldView {
  readonly world: WorldRecord;
  readonly durableVersion: number;
  readonly state: WorldState;
  readonly catalog: CatalogIndex;
  readonly clock: ClockState;
  readonly unflushedLedgerEntries: readonly PersistedLedgerEntryRecord[];
  readonly unflushedWeeklyReports: readonly PersistedWeeklyReportRecord[];
  readonly latestInMemoryWeekReplay: CompletedWeekReplaySnapshot | null;
}

export interface RealtimeClockControllerOptions {
  readonly persistence: Persistence;
  readonly shadowVault: ShadowVault;
  readonly coordinator: FencedWorldAdvanceCoordinator;
  readonly marketIntelPolicy: MarketIntelPolicyFn;
  readonly createHttpError: (shape: RealtimeHttpErrorShape) => Error;
  readonly onLiveStateUpdated?: (params: {
    readonly worldId: WorldId;
    readonly liveVersion: number;
    readonly eventCursor: string;
    readonly state: WorldState;
    readonly catalog: CatalogIndex;
    readonly canonicalCheckpoint?: {
      readonly stateHash: string;
      readonly bytes: Uint8Array;
    };
  }) => void;
  readonly onWeekClosedCommitted?: (ctx: TurnCommittedHookContext) => Promise<void> | void;
  readonly logger?: FastifyBaseLogger;
  readonly batchIntervalMs?: number;
  readonly checkpointIntervalMs?: number;
  readonly sseHeartbeatIntervalMs?: number;
}

function findHumanPlayerAirline(state: WorldState): AirlineState {
  const player = Object.values(state.airlines).find((a) => a.isHuman);
  if (!player) {
    throw new Error(`World "${state.worldId}" has no human player airline`);
  }
  return player;
}

function buildActivePartnerIds(state: WorldState, actorAirlineId: AirlineId): Set<AirlineId> {
  const partners = new Set<AirlineId>();
  for (const p of Object.values(state.partnerships)) {
    if (!isPartnershipActiveAt(p, state.clock.simMinute)) continue;
    if (p.airlineAId === actorAirlineId) {
      partners.add(p.airlineBId);
    } else if (p.airlineBId === actorAirlineId) {
      partners.add(p.airlineAId);
    }
  }
  return partners;
}

function buildOwnServiceFlightNumberMap(playerAirline: AirlineState): Map<string, string> {
  const map = new Map<string, string>();
  const flightLines = playerAirline.flightLines;
  if (!flightLines) {
    return map;
  }
  for (const flId of Object.keys(flightLines).sort(compareCodepoint)) {
    const fl = flightLines[flId];
    if (!fl) continue;
    const count = Math.min(fl.legServiceIds.length, fl.legFlightNumbers.length);
    for (let i = 0; i < count; i += 1) {
      const svcId = fl.legServiceIds[i];
      const fn = fl.legFlightNumbers[i];
      if (svcId && fn && !map.has(svcId)) {
        map.set(svcId, fn);
      }
    }
  }
  return map;
}

export function formatRolling7dFinancialsView(
  state: WorldState,
  airlineId: AirlineId,
): Rolling7dAirlineFinancialsView {
  const summary = computeRolling7dAirlineFinancials({ state, airlineId });
  return {
    windowStartMinute: Number(summary.windowStartMinute),
    windowEndMinute: Number(summary.windowEndMinute),
    commercialDepartures: summary.commercialDepartures,
    ferryDepartures: summary.ferryDepartures,
    offeredSeats: summary.offeredSeats.toString(10),
    boardedPassengers: summary.boardedPassengers.toString(10),
    loadFactorBps: summary.loadFactorBps,
    legRevenueCents: summary.legRevenueCents.toString(10),
    ticketRevenueCents: summary.ticketRevenueCents.toString(10),
    ancillaryRevenueCents: summary.ancillaryRevenueCents.toString(10),
    legOperatingCostCents: summary.legOperatingCostCents.toString(10),
    ferryOperatingCostCents: summary.ferryOperatingCostCents.toString(10),
    totalOperatingCostCents: summary.totalOperatingCostCents.toString(10),
    flightContributionCents: summary.flightContributionCents.toString(10),
  };
}

function serializeCabinBigIntRecord(
  rec: Partial<Readonly<Record<CabinClass4, bigint>>> | undefined,
): CabinClass4BigIntString | undefined {
  if (!rec) return undefined;
  const out: Partial<Record<CabinClass4, string>> = {};
  let hasAny = false;
  for (const cls of CABIN_CLASS4_ORDER) {
    const val = rec[cls];
    if (val !== undefined) {
      out[cls] = val.toString(10);
      hasAny = true;
    }
  }
  return hasAny ? out : undefined;
}

function serializeCabinLoadFactorRecord(
  rec: Partial<Readonly<Record<CabinClass4, number | null>>> | undefined,
): CabinClass4LoadFactorBps | undefined {
  if (!rec) return undefined;
  const out: Partial<Record<CabinClass4, number | null>> = {};
  let hasAny = false;
  for (const cls of CABIN_CLASS4_ORDER) {
    if (cls in rec) {
      out[cls] = rec[cls] ?? null;
      hasAny = true;
    }
  }
  return hasAny ? out : undefined;
}

export function buildRolling7dReportViews(params: {
  readonly state: WorldState;
  readonly playerAirlineId: AirlineId;
  readonly allowRivalHistoricalTraffic: boolean;
}): {
  readonly rolling7d: Rolling7dAirlineFinancialsView;
  readonly rolling7dServiceTraffic: OwnServiceWeeklyTraffic[];
  readonly rivalRolling7d: PublicRivalRolling7dSummary[];
} {
  const { state, playerAirlineId, allowRivalHistoricalTraffic } = params;
  const rolling7d = formatRolling7dFinancialsView(state, playerAirlineId);
  const serviceReport = computeRolling7dServiceTraffic({
    state,
    actorAirlineId: playerAirlineId,
  });

  const ownRaw = serviceReport.byAirline[playerAirlineId] ?? [];
  const rolling7dServiceTraffic: OwnServiceWeeklyTraffic[] = ownRaw.map((item) => {
    const offeredSeatsByCabin = serializeCabinBigIntRecord(item.offeredSeatsByCabin);
    const boardedPassengersByCabin = serializeCabinBigIntRecord(item.boardedPassengersByCabin);
    const loadFactorBpsByCabin = serializeCabinLoadFactorRecord(item.loadFactorBpsByCabin);
    const ownRevenueCentsByCabin = serializeCabinBigIntRecord(item.legRevenueCentsByCabin);
    return {
      serviceId: item.serviceId,
      airlineId: item.airlineId,
      originId: item.originId,
      destinationId: item.destinationId,
      departures: item.departures,
      offeredSeats: item.offeredSeats.toString(10),
      boardedPassengers: item.boardedPassengers.toString(10),
      loadFactorBps: item.loadFactorBps,
      ...(offeredSeatsByCabin !== undefined ? { offeredSeatsByCabin } : {}),
      ...(boardedPassengersByCabin !== undefined ? { boardedPassengersByCabin } : {}),
      ...(loadFactorBpsByCabin !== undefined ? { loadFactorBpsByCabin } : {}),
      legRevenueCents: item.legRevenueCents.toString(10),
      ticketRevenueCents: item.ticketRevenueCents.toString(10),
      ancillaryRevenueCents: item.ancillaryRevenueCents.toString(10),
      legOperatingCostCents: item.legOperatingCostCents.toString(10),
      legContributionCents: item.legContributionCents.toString(10),
      ...(ownRevenueCentsByCabin !== undefined ? { ownRevenueCentsByCabin } : {}),
    };
  });

  let totalBoardedAcrossAllAirlines = 0n;
  const boardedByAirline = new Map<AirlineId, bigint>();
  const offeredByAirline = new Map<AirlineId, bigint>();
  const departuresByAirline = new Map<AirlineId, number>();

  for (const airline of Object.values(state.airlines)) {
    const items = serviceReport.byAirline[airline.id] ?? [];
    let boarded = 0n;
    let offered = 0n;
    let deps = 0;
    for (const item of items) {
      boarded += item.boardedPassengers;
      offered += item.offeredSeats;
      deps += item.departures;
    }
    boardedByAirline.set(airline.id, boarded);
    offeredByAirline.set(airline.id, offered);
    departuresByAirline.set(airline.id, deps);
    totalBoardedAcrossAllAirlines += boarded;
  }

  const rivalRolling7d: PublicRivalRolling7dSummary[] = Object.values(state.airlines)
    .filter((a) => !a.isHuman)
    .sort((a, b) => compareCodepoint(a.id, b.id))
    .map((rival) => {
      const items = serviceReport.byAirline[rival.id] ?? [];
      const deps = departuresByAirline.get(rival.id) ?? 0;
      const offered = offeredByAirline.get(rival.id) ?? 0n;
      const boarded = boardedByAirline.get(rival.id) ?? 0n;
      const lfBps =
        allowRivalHistoricalTraffic && offered > 0n
          ? Number(divRoundHalfAwayFromZero(boarded * 10_000n, offered))
          : null;
      const marketShareBps =
        allowRivalHistoricalTraffic && totalBoardedAcrossAllAirlines > 0n
          ? Math.min(
              10_000,
              Math.max(
                0,
                Number(divRoundHalfAwayFromZero(boarded * 10_000n, totalBoardedAcrossAllAirlines)),
              ),
            )
          : null;
      const publicServiceTraffic: PublicServiceWeeklyTraffic[] | undefined =
        allowRivalHistoricalTraffic
          ? items.map((item) => {
              const offeredSeatsByCabin = serializeCabinBigIntRecord(item.offeredSeatsByCabin);
              const boardedPassengersByCabin = serializeCabinBigIntRecord(
                item.boardedPassengersByCabin,
              );
              const loadFactorBpsByCabin = serializeCabinLoadFactorRecord(
                item.loadFactorBpsByCabin,
              );
              return {
                serviceId: item.serviceId,
                airlineId: item.airlineId,
                originId: item.originId,
                destinationId: item.destinationId,
                departures: item.departures,
                offeredSeats: item.offeredSeats.toString(10),
                boardedPassengers: item.boardedPassengers.toString(10),
                loadFactorBps: item.loadFactorBps,
                ...(offeredSeatsByCabin !== undefined ? { offeredSeatsByCabin } : {}),
                ...(boardedPassengersByCabin !== undefined ? { boardedPassengersByCabin } : {}),
                ...(loadFactorBpsByCabin !== undefined ? { loadFactorBpsByCabin } : {}),
              };
            })
          : undefined;

      return {
        airlineId: rival.id,
        airlineName: rival.name,
        status: rival.status,
        departures: allowRivalHistoricalTraffic ? deps : 0,
        offeredSeats: allowRivalHistoricalTraffic ? offered.toString(10) : null,
        boardedPassengers: allowRivalHistoricalTraffic ? boarded.toString(10) : null,
        loadFactorBps: lfBps,
        marketShareBps,
        ...(publicServiceTraffic !== undefined ? { serviceTraffic: publicServiceTraffic } : {}),
      };
    });

  return {
    rolling7d,
    rolling7dServiceTraffic,
    rivalRolling7d,
  };
}

export function buildRealtimePlayerHudMetrics(
  state: WorldState,
  playerAirline: AirlineState,
): RealtimePlayerHudMetrics {
  const rollingFin = computeRolling7dAirlineFinancials({
    state,
    airlineId: playerAirline.id,
  });
  let fleetCount = 0;
  let pendingTransitionCount = 0;
  for (const ac of Object.values(state.fleet)) {
    if (ac.ownerAirlineId === playerAirline.id && ac.lifecycle !== 'sold') {
      fleetCount += 1;
      if (ac.pendingTransition !== undefined) {
        pendingTransitionCount += 1;
      }
    }
  }
  let activeServiceCount = 0;
  for (const svc of Object.values(state.services)) {
    if (svc.airlineId === playerAirline.id && svc.lifecycle !== 'discontinued') {
      activeServiceCount += 1;
    }
  }
  return {
    cashCents: playerAirline.ledger.cash.toString(10),
    equityCents: computeTotalEquityCents(playerAirline.ledger).toString(10),
    rolling7dProfitCents: rollingFin.flightContributionCents.toString(10),
    fleetCount,
    activeServiceCount,
    operatingBaseIds: [...getAirlineOperatingBaseIds(playerAirline)],
    pendingTransitionCount,
    pausedForBankruptcy: Boolean(state.pausedForBankruptcy),
  };
}

export function buildRealtimeTailStates(
  state: WorldState,
  playerAirline: AirlineState,
): RealtimeTailStateView[] {
  const simMin = state.clock.simMinute;
  return Object.values(state.fleet)
    .filter((ac) => ac.ownerAirlineId === playerAirline.id && ac.lifecycle !== 'sold')
    .sort((a, b) => compareCodepoint(a.id, b.id))
    .map((ac) => ({
      aircraftId: ac.id,
      typeId: ac.typeId,
      operationalState: resolveTailOperationalState(ac, simMin),
      currentAirportId: ac.currentAirportId,
      maintenanceBaseId: ac.maintenanceBaseId,
      groundOccupancyUntilMinute: Number(ac.groundOccupancyUntilMinute),
      inFlightOccurrenceId: ac.inFlightOccurrenceId ?? null,
      pendingTransition: ac.pendingTransition ?? null,
    }));
}

function areTailStateViewsEqual(a: RealtimeTailStateView, b: RealtimeTailStateView): boolean {
  return (
    a.aircraftId === b.aircraftId &&
    a.typeId === b.typeId &&
    a.operationalState === b.operationalState &&
    a.currentAirportId === b.currentAirportId &&
    a.maintenanceBaseId === b.maintenanceBaseId &&
    a.groundOccupancyUntilMinute === b.groundOccupancyUntilMinute &&
    a.inFlightOccurrenceId === b.inFlightOccurrenceId &&
    JSON.stringify(a.pendingTransition) === JSON.stringify(b.pendingTransition)
  );
}

function resolveOccurrenceAircraftTypeId(
  state: WorldState,
  catalog: CatalogIndex,
  aircraftId: AircraftId,
): AircraftTypeId {
  const ac = state.fleet[aircraftId];
  if (ac) {
    return ac.typeId;
  }
  const fallback = [...catalog.aircraftTypes.keys()].sort(compareCodepoint)[0];
  return fallback ?? asAircraftTypeId('AT_UNKNOWN');
}

function projectAirborneFlightOccurrence(params: {
  readonly occ: ScheduledLegState;
  readonly state: WorldState;
  readonly catalog: CatalogIndex;
  readonly playerAirlineId: AirlineId;
  readonly activePartnerIds: ReadonlySet<AirlineId>;
  readonly ownFlightNumberByService: ReadonlyMap<string, string>;
  readonly simMinute: number;
}): RealtimeFlightOccurrenceView | null {
  const {
    occ,
    state,
    catalog,
    playerAirlineId,
    activePartnerIds,
    ownFlightNumberByService,
    simMinute,
  } = params;
  const depMin = Number(occ.departureMinute);
  const arrMin = Number(occ.arrivalMinute);
  if (!(depMin <= simMinute && simMinute < arrMin)) {
    return null;
  }
  const isOwn = occ.operatingAirlineId === playerAirlineId;
  if (!isOwn && occ.isFerry === true) {
    // Strictly hide non-own positioning ferry flights so rival `isFerry` never leaks.
    return null;
  }
  const relationship = isOwn
    ? 'own'
    : activePartnerIds.has(occ.operatingAirlineId)
      ? 'partner'
      : 'rival';
  const airlineName = state.airlines[occ.operatingAirlineId]?.name ?? occ.operatingAirlineId;
  const aircraftTypeId = resolveOccurrenceAircraftTypeId(state, catalog, occ.aircraftId);

  if (isOwn) {
    const flightNumber = ownFlightNumberByService.get(occ.serviceId);
    const lfBps =
      occ.capacity > 0
        ? Math.min(10_000, Math.round((occ.reservedSeats * 10_000) / occ.capacity))
        : null;
    return {
      occurrenceId: occ.id,
      airlineId: occ.operatingAirlineId,
      airlineName,
      relationship: 'own',
      serviceId: occ.serviceId,
      ...(flightNumber !== undefined ? { flightNumber } : {}),
      originId: occ.originId,
      destinationId: occ.destinationId,
      aircraftTypeId,
      departureMinute: depMin,
      arrivalMinute: arrMin,
      capacity: occ.capacity,
      status: 'airborne',
      aircraftId: occ.aircraftId,
      isFerry: Boolean(occ.isFerry),
      boardedPassengers: occ.reservedSeats,
      loadFactorBps: lfBps,
    };
  }

  return {
    occurrenceId: occ.id,
    airlineId: occ.operatingAirlineId,
    airlineName,
    relationship,
    serviceId: occ.serviceId,
    originId: occ.originId,
    destinationId: occ.destinationId,
    aircraftTypeId,
    departureMinute: depMin,
    arrivalMinute: arrMin,
    capacity: occ.capacity,
    status: 'airborne',
  };
}

/**
 * Projects currently airborne flights (`departureMinute <= simMinute < arrivalMinute`) across
 * `own | partner | rival` carriers with strict `ADR 0015 §2.2` / `ADR 0012 §2.4` actor isolation:
 * - Own flights expose `aircraftId`, `isFerry`, `flightNumber`, `boardedPassengers`, and `loadFactorBps`.
 * - Partner and rival flights strictly omit non-own ferry legs, `aircraftId`, `isFerry`,
 *   forward/in-flight `boardedPassengers` / `loadFactorBps`, `reservedSeats`, and private financials.
 */
export function buildRealtimeActiveFlights(params: {
  readonly state: WorldState;
  readonly catalog: CatalogIndex;
  readonly playerAirline: AirlineState;
}): RealtimeFlightOccurrenceView[] {
  const { state, catalog, playerAirline } = params;
  const simMinute = Number(state.clock.simMinute);
  const activePartnerIds = buildActivePartnerIds(state, playerAirline.id);
  const ownFlightNumberByService = buildOwnServiceFlightNumberMap(playerAirline);

  const flights: RealtimeFlightOccurrenceView[] = [];
  for (const occ of Object.values(state.occurrences)) {
    const projected = projectAirborneFlightOccurrence({
      occ,
      state,
      catalog,
      playerAirlineId: playerAirline.id,
      activePartnerIds,
      ownFlightNumberByService,
      simMinute,
    });
    if (projected) {
      flights.push(projected);
    }
  }

  flights.sort((a, b) =>
    a.departureMinute !== b.departureMinute
      ? a.departureMinute - b.departureMinute
      : compareCodepoint(a.occurrenceId, b.occurrenceId),
  );
  return flights;
}

function buildRealtimeLandedFlights(params: {
  readonly preState: WorldState;
  readonly postState: WorldState;
  readonly catalog: CatalogIndex;
  readonly prevSimMinute: number;
  readonly postSimMinute: number;
  readonly playerAirline: AirlineState;
  readonly allowRivalHistoricalTraffic: boolean;
}): {
  readonly landedOccurrenceIds: OccurrenceId[];
  readonly landedFlights: RealtimeFlightOccurrenceView[];
} {
  const {
    preState,
    postState,
    catalog,
    prevSimMinute,
    postSimMinute,
    playerAirline,
    allowRivalHistoricalTraffic,
  } = params;
  if (postSimMinute <= prevSimMinute) {
    return { landedOccurrenceIds: [], landedFlights: [] };
  }

  const activePartnerIds = buildActivePartnerIds(postState, playerAirline.id);
  const ownFlightNumberByService = buildOwnServiceFlightNumberMap(playerAirline);
  const settledRecords = postState.rollingSettledLegs ?? [];
  const landedFlights: RealtimeFlightOccurrenceView[] = [];
  const seenOccIds = new Set<OccurrenceId>();
  const startIdx = firstRollingLegIndexAtOrAfter(settledRecords, prevSimMinute + 1);

  for (let i = startIdx; i < settledRecords.length; i += 1) {
    const rec = settledRecords[i];
    if (!rec) continue;
    const arrMin = Number(rec.arrivalMinute);
    if (arrMin > postSimMinute) {
      break;
    }
    if (arrMin <= prevSimMinute) {
      continue;
    }
    if (seenOccIds.has(rec.occurrenceId)) {
      continue;
    }
    const isOwn = rec.airlineId === playerAirline.id;
    if (!isOwn && rec.isFerry === true) {
      continue;
    }
    seenOccIds.add(rec.occurrenceId);

    const occ = postState.occurrences[rec.occurrenceId] ?? preState.occurrences[rec.occurrenceId];
    const aircraftTypeId =
      rec.aircraftTypeId ??
      (occ
        ? resolveOccurrenceAircraftTypeId(postState, catalog, occ.aircraftId)
        : ([...catalog.aircraftTypes.keys()].sort(compareCodepoint)[0] ??
            asAircraftTypeId('AT_UNKNOWN')));
    const airlineName = postState.airlines[rec.airlineId]?.name ?? rec.airlineId;
    const relationship = isOwn
      ? 'own'
      : activePartnerIds.has(rec.airlineId)
        ? 'partner'
        : 'rival';
    const lfBps =
      rec.offeredSeats > 0
        ? Math.min(10_000, Math.round((rec.boardedPassengers * 10_000) / rec.offeredSeats))
        : null;

    if (isOwn) {
      const flightNumber = ownFlightNumberByService.get(rec.serviceId);
      landedFlights.push({
        occurrenceId: rec.occurrenceId,
        airlineId: rec.airlineId,
        airlineName,
        relationship: 'own',
        serviceId: rec.serviceId,
        ...(flightNumber !== undefined ? { flightNumber } : {}),
        originId: rec.originId,
        destinationId: rec.destinationId,
        aircraftTypeId,
        departureMinute: Number(rec.departureMinute),
        arrivalMinute: arrMin,
        capacity: rec.offeredSeats,
        status: 'landed',
        ...(occ ? { aircraftId: occ.aircraftId } : rec.aircraftId ? { aircraftId: rec.aircraftId } : {}),
        isFerry: Boolean(rec.isFerry),
        boardedPassengers: rec.boardedPassengers,
        loadFactorBps: lfBps,
      });
    } else {
      landedFlights.push({
        occurrenceId: rec.occurrenceId,
        airlineId: rec.airlineId,
        airlineName,
        relationship,
        serviceId: rec.serviceId,
        originId: rec.originId,
        destinationId: rec.destinationId,
        aircraftTypeId,
        departureMinute: Number(rec.departureMinute),
        arrivalMinute: arrMin,
        capacity: rec.offeredSeats,
        status: 'landed',
        ...(allowRivalHistoricalTraffic
          ? {
              boardedPassengers: rec.boardedPassengers,
              loadFactorBps: lfBps,
            }
          : {}),
      });
    }
  }

  landedFlights.sort((a, b) =>
    a.arrivalMinute !== b.arrivalMinute
      ? a.arrivalMinute - b.arrivalMinute
      : compareCodepoint(a.occurrenceId, b.occurrenceId),
  );
  return {
    landedOccurrenceIds: landedFlights.map((f) => f.occurrenceId),
    landedFlights,
  };
}

function mapDomainErrorStatusCode(code: ErrorCode): number {
  if (code === 'STALE_VERSION' || code === 'WORLD_BUSY') {
    return 409;
  }
  if (code === 'FORBIDDEN') {
    return 403;
  }
  if (code === 'NOT_FOUND') {
    return 404;
  }
  return 422;
}

/**
 * Authoritative server-side real-time clock controller & resident world serializer (`ADR 0015 §2.2 & §2.4`).
 *
 * Guarantees:
 * - Single per-world FIFO serialization queue across `100 ms` tick batches, `POST /clock`, `POST /commands`,
 *   SSE initial snapshots, and durable SQL + `ShadowVault` flushes.
 * - Newly created and loaded `'realtime'` worlds always start `paused: true, speed: 1`.
 * - Coalesced durable SQL + `ShadowVault` checkpoints flush with fenced `AckRealtimeCheckpoint` worker
 *   acknowledgements on all 5 `ADR 0015` triggers:
 *   1. Transitioning to `paused: true` (or bankruptcy auto-pause),
 *   2. Immediately after every committed player command mutation,
 *   3. Crossing a `10,080m` weekly accounting close boundary,
 *   4. Every `~5,000 ms` of real wall-clock time while unpaused and dirty,
 *   5. Before manual Save, Load/world switch, Export, or Server Shutdown.
 */
export class RealtimeClockController {
  private readonly persistence: Persistence;
  private readonly shadowVault: ShadowVault;
  private readonly coordinator: FencedWorldAdvanceCoordinator;
  private readonly marketIntelPolicy: MarketIntelPolicyFn;
  private readonly createHttpError: (shape: RealtimeHttpErrorShape) => Error;
  private readonly onLiveStateUpdated: RealtimeClockControllerOptions['onLiveStateUpdated'];
  private readonly onWeekClosedCommitted: RealtimeClockControllerOptions['onWeekClosedCommitted'];
  private readonly logger: FastifyBaseLogger | undefined;
  private readonly batchIntervalMs: number;
  private readonly checkpointIntervalMs: number;
  private readonly sseHeartbeatIntervalMs: number;

  private readonly sessions = new Map<WorldId, RealtimeWorldSession>();
  private readonly worldQueues = new Map<WorldId, Promise<unknown>>();
  private closing = false;
  private closePromise: Promise<void> | null = null;

  public constructor(options: RealtimeClockControllerOptions) {
    this.persistence = options.persistence;
    this.shadowVault = options.shadowVault;
    this.coordinator = options.coordinator;
    this.marketIntelPolicy = options.marketIntelPolicy;
    this.createHttpError = options.createHttpError;
    this.onLiveStateUpdated = options.onLiveStateUpdated;
    this.onWeekClosedCommitted = options.onWeekClosedCommitted;
    this.logger = options.logger;
    this.batchIntervalMs = Math.max(10, Math.trunc(options.batchIntervalMs ?? REALTIME_BATCH_INTERVAL_MS));
    this.checkpointIntervalMs = Math.max(
      50,
      Math.trunc(options.checkpointIntervalMs ?? REALTIME_CHECKPOINT_INTERVAL_MS),
    );
    this.sseHeartbeatIntervalMs = Math.max(
      500,
      Math.trunc(options.sseHeartbeatIntervalMs ?? REALTIME_SSE_HEARTBEAT_INTERVAL_MS),
    );
  }

  private enqueueWorldOp<T>(worldId: WorldId, fn: () => Promise<T>): Promise<T> {
    const prev = this.worldQueues.get(worldId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const settled = next.then(
      () => undefined,
      () => undefined,
    );
    this.worldQueues.set(worldId, settled);
    void settled.finally(() => {
      if (this.worldQueues.get(worldId) === settled) {
        this.worldQueues.delete(worldId);
      }
    });
    return next;
  }

  private buildSyntheticWorldRecord(session: RealtimeWorldSession): WorldRecord {
    return {
      ...session.durableWorld,
      currentVersion: session.liveVersion,
      simMinute: session.liveState.clock.simMinute,
      eventCursor: formatEventCursor(session.liveState.clock),
    };
  }

  public getClockState(
    worldId: WorldId,
    fallbackSimMinute: number,
    fallbackStateVersion: number,
  ): ClockState {
    const session = this.sessions.get(worldId);
    if (!session) {
      return {
        paused: true,
        speed: 1,
        simMinute: fallbackSimMinute,
        stateVersion: fallbackStateVersion,
      };
    }
    return {
      paused: session.paused,
      speed: session.speed,
      simMinute: Number(session.liveState.clock.simMinute),
      stateVersion: session.liveVersion,
    };
  }

  public getResidentView(worldId: WorldId): ResidentWorldView | null {
    const session = this.sessions.get(worldId);
    if (!session) {
      return null;
    }
    return {
      world: this.buildSyntheticWorldRecord(session),
      durableVersion: session.durableVersion,
      state: session.liveState,
      catalog: session.catalog,
      clock: {
        paused: session.paused,
        speed: session.speed,
        simMinute: Number(session.liveState.clock.simMinute),
        stateVersion: session.liveVersion,
      },
      unflushedLedgerEntries: [...session.unflushedLedgerEntries],
      unflushedWeeklyReports: [...session.unflushedWeeklyReports.values()],
      latestInMemoryWeekReplay: session.latestInMemoryWeekReplay,
    };
  }

  public updateResidentAutosaveEnabled(worldId: WorldId, autosaveEnabled: boolean): void {
    const session = this.sessions.get(worldId);
    if (session) {
      session.durableWorld = {
        ...session.durableWorld,
        autosaveEnabled,
      };
    }
  }

  private stopSessionTimer(session: RealtimeWorldSession): void {
    if (session.timer !== null) {
      clearInterval(session.timer);
      session.timer = null;
    }
  }

  private startSessionTimer(session: RealtimeWorldSession): void {
    if (session.timer !== null || session.paused || this.closing) {
      return;
    }
    session.lastWallPerfMs = nowMs();
    const timer = setInterval(() => {
      if (this.closing || session.paused || session.tickScheduledOrInFlight) {
        return;
      }
      session.tickScheduledOrInFlight = true;
      void this.enqueueWorldOp(session.worldId, async () => {
        try {
          await this.runTimerStepLocked(session);
        } catch (err) {
          this.logger?.error(
            {
              worldId: session.worldId,
              err: err instanceof Error ? err.message : String(err),
            },
            'RealtimeClockController tick batch failed; pausing clock safely',
          );
          session.paused = true;
          session.accumSimMinutes = 0;
          this.stopSessionTimer(session);
        } finally {
          session.tickScheduledOrInFlight = false;
        }
      });
    }, this.batchIntervalMs);
    session.timer = timer;
  }

  private broadcastToSession(session: RealtimeWorldSession, event: RealtimeStreamEvent): void {
    if (session.subscribers.size === 0) {
      return;
    }
    const dataJson = JSON.stringify(event);
    for (const sub of [...session.subscribers]) {
      if (sub.closed) {
        session.subscribers.delete(sub);
        continue;
      }
      try {
        sub.callbacks.writeFrame(event.kind, dataJson);
      } catch {
        this.removeSubscriber(session, sub);
      }
    }
  }

  private removeSubscriber(session: RealtimeWorldSession, sub: ActiveSseSubscriber): void {
    if (sub.closed) {
      return;
    }
    sub.closed = true;
    clearInterval(sub.heartbeatTimer);
    session.subscribers.delete(sub);
  }

  private async ensureSessionLocked(
    worldId: WorldId,
    catalog: CatalogIndex,
    seedState?: WorldState,
  ): Promise<RealtimeWorldSession> {
    const existing = this.sessions.get(worldId);
    if (existing) {
      return existing;
    }

    const fencingToken = `rt-${worldId}-${randomUUID().slice(0, 12)}`;
    const hydrated = await this.coordinator.hydrateRealtimeWorld(worldId, fencingToken);
    const durableWorld = hydrated.world;

    let initialState = seedState;
    if (
      !initialState ||
      initialState.currentVersion !== durableWorld.currentVersion ||
      formatEventCursor(initialState.clock) !== durableWorld.eventCursor
    ) {
      const cp = await this.persistence.worlds.loadCheckpoint(worldId);
      initialState = deserializeWorldStateFromJson(cp.stateJson);
      if (initialState.currentVersion !== durableWorld.currentVersion) {
        initialState = {
          ...initialState,
          currentVersion: durableWorld.currentVersion,
        };
      }
    }

    const playerAirline = findHumanPlayerAirline(initialState);
    const initialTailStates = buildRealtimeTailStates(initialState, playerAirline);
    const initialActiveFlights = buildRealtimeActiveFlights({
      state: initialState,
      catalog,
      playerAirline,
    });
    const nowPerf = nowMs();

    const session: RealtimeWorldSession = {
      worldId,
      fencingToken,
      durableWorld,
      catalog,
      liveState: initialState,
      liveVersion: durableWorld.currentVersion,
      durableVersion: durableWorld.currentVersion,
      paused: true,
      speed: 1,
      lastActiveSpeed: 1,
      accumSimMinutes: 0,
      lastWallPerfMs: nowPerf,
      lastCheckpointWallPerfMs: nowPerf,
      unflushedLedgerEntries: [],
      unflushedWeeklyReports: new Map<string, PersistedWeeklyReportRecord>(),
      latestInMemoryWeekReplay: null,
      prevTailStatesById: new Map(initialTailStates.map((t) => [t.aircraftId, t])),
      activeFlightsById: new Map(initialActiveFlights.map((f) => [f.occurrenceId, f])),
      timer: null,
      tickScheduledOrInFlight: false,
      subscribers: new Set<ActiveSseSubscriber>(),
    };

    this.sessions.set(worldId, session);
    this.onLiveStateUpdated?.({
      worldId,
      liveVersion: session.liveVersion,
      eventCursor: formatEventCursor(session.liveState.clock),
      state: session.liveState,
      catalog: session.catalog,
    });
    return session;
  }

  private async commitWorkerCheckpointLocked(
    session: RealtimeWorldSession,
    checkpoint: WorkerRealtimeCheckpointPayload,
  ): Promise<void> {
    const ckptStart = nowMs();
    const workerClient = this.coordinator.getWorkerClient();
    let committedWorld: WorldRecord;
    const sqlStart = nowMs();
    try {
      committedWorld = await this.persistence.worlds.commitRealtimeCheckpoint({
        worldId: session.worldId,
        expectedDurableVersion: checkpoint.expectedDurableVersion,
        newVersion: checkpoint.newVersion,
        simMinute: checkpoint.simMinute,
        eventCursor: checkpoint.eventCursor,
        snapshot: {
          schemaVersion: checkpoint.schemaVersion,
          stateJson: checkpoint.stateJson,
          stateHash: checkpoint.stateHash,
        },
        events: checkpoint.events,
        ledgerEntries: checkpoint.ledgerEntries.map((e) => ({
          version: e.version,
          entryId: e.entryId,
          airlineId: e.airlineId,
          account: e.account,
          debitCents: BigInt(e.debitCents),
          creditCents: BigInt(e.creditCents),
          transactionId: e.transactionId,
          settlementId: e.settlementId,
        })),
        weeklyReports: checkpoint.weeklyReports,
        appliedBatches: checkpoint.appliedBatches,
        ...(checkpoint.lastCompletedWeekReplay !== null
          ? {
              lastWeekReplay: {
                weekIndex: checkpoint.lastCompletedWeekReplay.weekIndex,
                payloadJson: checkpoint.lastCompletedWeekReplay,
              },
            }
          : {}),
      });
    } catch (commitErr) {
      this.stopSessionTimer(session);
      try {
        await workerClient.request(
          {
            kind: 'RejectRealtimeCheckpoint',
            worldId: session.worldId,
            checkpointId: checkpoint.checkpointId,
            fencingToken: session.fencingToken,
            reason: commitErr instanceof Error ? commitErr.message : String(commitErr),
          },
          2_000,
        );
      } catch {
        await this.coordinator.evictWorkerWorld(session.worldId);
      }
      this.sessions.delete(session.worldId);
      throw commitErr;
    }

    const sqlCommitMs = nowMs() - sqlStart;
    const vaultStart = nowMs();
    await this.shadowVault.writeWorldSnapshot({
      worldId: session.worldId,
      version: committedWorld.currentVersion,
      stateHash: checkpoint.stateHash,
      canonicalStateBytes: checkpoint.canonicalStateBytes,
      ...(checkpoint.lastCompletedWeekReplay !== null
        ? { lastWeekReplay: checkpoint.lastCompletedWeekReplay }
        : session.latestInMemoryWeekReplay !== null
          ? { lastWeekReplay: session.latestInMemoryWeekReplay }
          : {}),
    });

    const shadowVaultMs = nowMs() - vaultStart;
    const ackStart = nowMs();
    const ack = await workerClient.request({
      kind: 'AckRealtimeCheckpoint',
      worldId: session.worldId,
      checkpointId: checkpoint.checkpointId,
      committedVersion: committedWorld.currentVersion,
      fencingToken: session.fencingToken,
    });
    if (ack.kind !== 'RealtimeCheckpointAcked') {
      this.stopSessionTimer(session);
      await this.coordinator.evictWorkerWorld(session.worldId);
      this.sessions.delete(session.worldId);
      throw new Error(
        `Worker failed to acknowledge realtime checkpoint "${checkpoint.checkpointId}" on world "${session.worldId}"`,
      );
    }

    session.durableWorld = committedWorld;
    session.durableVersion = committedWorld.currentVersion;
    session.unflushedLedgerEntries = [];
    session.unflushedWeeklyReports.clear();
    session.lastCheckpointWallPerfMs = nowMs();

    this.onLiveStateUpdated?.({
      worldId: session.worldId,
      liveVersion: session.liveVersion,
      eventCursor: committedWorld.eventCursor,
      state: session.liveState,
      catalog: session.catalog,
      canonicalCheckpoint: {
        stateHash: checkpoint.stateHash,
        bytes: checkpoint.canonicalStateBytes,
      },
    });

    if (checkpoint.crossedWeekClose && this.onWeekClosedCommitted) {
      await this.onWeekClosedCommitted({
        world: committedWorld,
        stateHash: checkpoint.stateHash,
        canonicalStateBytes: checkpoint.canonicalStateBytes,
        ...(checkpoint.playerSaveSummary
          ? { playerSaveSummary: checkpoint.playerSaveSummary }
          : {}),
      });
    }

    emitPerfLog({
      logger: this.logger,
      perfOp: 'world.realtimeCheckpoint',
      totalMs: nowMs() - ckptStart,
      stagesMs: {
        sqlCommitMs,
        shadowVaultMs,
        workerAckMs: nowMs() - ackStart,
      },
      meta: {
        worldId: session.worldId,
        version: committedWorld.currentVersion,
        simMinute: Number(checkpoint.simMinute),
        crossedWeekClose: checkpoint.crossedWeekClose,
      },
    });
  }

  private async flushSessionIfDirtyLocked(session: RealtimeWorldSession): Promise<boolean> {
    if (session.liveVersion <= session.durableVersion) {
      return false;
    }
    const workerClient = this.coordinator.getWorkerClient();
    const flushed = await workerClient.request({
      kind: 'FlushRealtimeCheckpoint',
      worldId: session.worldId,
      fencingToken: session.fencingToken,
      expectedLiveVersion: session.liveVersion,
    });
    if (flushed.kind !== 'RealtimeCheckpointFlushed') {
      this.stopSessionTimer(session);
      await this.coordinator.evictWorkerWorld(session.worldId);
      this.sessions.delete(session.worldId);
      throw new Error(
        `Failed to flush realtime checkpoint on world "${session.worldId}": ${flushed.kind === 'WorkerError' ? flushed.message : flushed.kind}`,
      );
    }
    if (flushed.checkpoint === null) {
      return false;
    }
    await this.commitWorkerCheckpointLocked(session, flushed.checkpoint);
    return true;
  }

  private async runTimerStepLocked(session: RealtimeWorldSession): Promise<void> {
    if (this.closing || session.paused || !this.sessions.has(session.worldId)) {
      return;
    }

    const nowPerf = nowMs();
    const dtSec = Math.min(
      Math.max(0, (nowPerf - session.lastWallPerfMs) / 1000),
      REALTIME_MAX_WALL_DT_SEC,
    );
    session.lastWallPerfMs = nowPerf;
    session.accumSimMinutes += dtSec * (session.speed * 15);
    const ticksToRun = Math.floor(session.accumSimMinutes / 5);

    const periodicFlushDue =
      nowPerf - session.lastCheckpointWallPerfMs >= this.checkpointIntervalMs;

    if (ticksToRun <= 0) {
      if (periodicFlushDue && session.liveVersion > session.durableVersion) {
        await this.flushSessionIfDirtyLocked(session);
      }
      return;
    }

    session.accumSimMinutes -= ticksToRun * 5;
    await this.executeTickBatchLocked(session, ticksToRun, periodicFlushDue, periodicFlushDue);
  }

  private async executeTickBatchLocked(
    session: RealtimeWorldSession,
    ticksToRun: number,
    emitCheckpoint: boolean,
    deferCheckpointOnHeavyWave = false,
  ): Promise<void> {
    const batchStart = nowMs();
    const preState = session.liveState;
    const prevSimMinute = Number(preState.clock.simMinute);
    const workerClient = this.coordinator.getWorkerClient();

    const workerStart = nowMs();
    const advanced = await workerClient.request({
      kind: 'AdvanceRealtimeTicks',
      worldId: session.worldId,
      fencingToken: session.fencingToken,
      expectedLiveVersion: session.liveVersion,
      tickCount: ticksToRun,
      emitCheckpoint,
      ...(deferCheckpointOnHeavyWave ? { deferCheckpointOnHeavyWave: true } : {}),
    });

    if (advanced.kind !== 'RealtimeTicksAdvanced') {
      this.stopSessionTimer(session);
      await this.coordinator.evictWorkerWorld(session.worldId);
      this.sessions.delete(session.worldId);
      throw new Error(
        `AdvanceRealtimeTicks failed on world "${session.worldId}": ${advanced.kind === 'WorkerError' ? `${advanced.code}: ${advanced.message}` : advanced.kind}`,
      );
    }

    const workerTickMs = nowMs() - workerStart;
    const deserStart = nowMs();
    const syncedState: WorldState = applyWorkerRealtimeStatePatch(preState, advanced.statePatch);

    session.liveState = syncedState;
    session.liveVersion = advanced.liveVersion;

    for (const e of advanced.batchLedgerEntries) {
      session.unflushedLedgerEntries.push({
        worldId: asWorldId(session.worldId),
        version: e.version,
        entryId: e.entryId,
        airlineId: e.airlineId,
        account: e.account,
        debitCents: BigInt(e.debitCents),
        creditCents: BigInt(e.creditCents),
        transactionId: e.transactionId,
        settlementId: e.settlementId,
      });
    }
    for (const wr of advanced.batchWeeklyReports) {
      session.unflushedWeeklyReports.set(`${String(wr.week)}:${wr.airlineId}`, {
        worldId: session.worldId,
        week: wr.week,
        airlineId: wr.airlineId,
        metricsJson: wr.metricsJson,
      });
    }
    if (advanced.lastCompletedWeekReplay !== undefined && advanced.lastCompletedWeekReplay !== null) {
      session.latestInMemoryWeekReplay = advanced.lastCompletedWeekReplay;
    }

    if (advanced.stoppedByBankruptcy || syncedState.pausedForBankruptcy) {
      session.paused = true;
      session.accumSimMinutes = 0;
      this.stopSessionTimer(session);
    }

    const hostDeserializeMs = nowMs() - deserStart;
    let checkpointCommitMs = 0;
    if (advanced.checkpoint) {
      const ckptCallStart = nowMs();
      await this.commitWorkerCheckpointLocked(session, advanced.checkpoint);
      checkpointCommitMs = nowMs() - ckptCallStart;
    } else {
      this.onLiveStateUpdated?.({
        worldId: session.worldId,
        liveVersion: session.liveVersion,
        eventCursor: advanced.eventCursor,
        state: session.liveState,
        catalog: session.catalog,
      });
    }

    const projStart = nowMs();
    const playerAirline = findHumanPlayerAirline(syncedState);
    const playerHud = buildRealtimePlayerHudMetrics(syncedState, playerAirline);
    const tailStates = buildRealtimeTailStates(syncedState, playerAirline);

    const tailStatesChanged: RealtimeTailStateView[] = [];
    const nextTailMap = new Map<AircraftId, RealtimeTailStateView>();
    for (const ts of tailStates) {
      nextTailMap.set(ts.aircraftId, ts);
      const prevTs = session.prevTailStatesById.get(ts.aircraftId);
      if (!prevTs || !areTailStateViewsEqual(prevTs, ts)) {
        tailStatesChanged.push(ts);
      }
    }
    const removedTailIds: AircraftId[] = [];
    for (const prevId of session.prevTailStatesById.keys()) {
      if (!nextTailMap.has(prevId)) {
        removedTailIds.push(prevId);
      }
    }
    const hadRemovedTail = removedTailIds.length > 0;
    session.prevTailStatesById = nextTailMap;

    const postSimMinute = Number(syncedState.clock.simMinute);
    const marketIntel = this.marketIntelPolicy(syncedState, playerAirline.id);
    const { landedOccurrenceIds: settledLandedIds, landedFlights } = buildRealtimeLandedFlights({
      preState,
      postState: syncedState,
      catalog: session.catalog,
      prevSimMinute,
      postSimMinute,
      playerAirline,
      allowRivalHistoricalTraffic: marketIntel.rivalHistoricalRouteTraffic,
    });

    const requiresFullAirborneReconcile =
      advanced.crossedWeekClose ||
      advanced.stoppedByBankruptcy ||
      advanced.statePatch.occurrences !== undefined ||
      advanced.statePatch.partnerships !== undefined ||
      advanced.batchEvents.some(
        (ev) =>
          ev.type === 'demand_refresh' ||
          ev.type === 'ai_planning' ||
          ev.type === 'tail_transition' ||
          ev.type === 'service_discontinuation',
      );

    const departedFlights: RealtimeFlightOccurrenceView[] = [];
    const removedAirborneIds = new Set<OccurrenceId>(settledLandedIds);

    if (requiresFullAirborneReconcile) {
      const rebuilt = buildRealtimeActiveFlights({
        state: syncedState,
        catalog: session.catalog,
        playerAirline,
      });
      const nextAirborneMap = new Map<OccurrenceId, RealtimeFlightOccurrenceView>();
      for (const flt of rebuilt) {
        nextAirborneMap.set(flt.occurrenceId, flt);
        if (!session.activeFlightsById.has(flt.occurrenceId)) {
          departedFlights.push(flt);
        }
      }
      for (const prevOccId of session.activeFlightsById.keys()) {
        if (!nextAirborneMap.has(prevOccId)) {
          removedAirborneIds.add(prevOccId);
        }
      }
      session.activeFlightsById = nextAirborneMap;
    } else {
      for (const [occId, flt] of session.activeFlightsById) {
        if (flt.arrivalMinute <= postSimMinute || removedAirborneIds.has(occId)) {
          session.activeFlightsById.delete(occId);
          removedAirborneIds.add(occId);
        }
      }
      const upsertedFleet = advanced.statePatch.fleet?.upserted;
      if (upsertedFleet) {
        const activePartnerIds = buildActivePartnerIds(syncedState, playerAirline.id);
        const ownFlightNumberByService = buildOwnServiceFlightNumberMap(playerAirline);
        for (const ac of Object.values(upsertedFleet)) {
          const inFlightId = ac.inFlightOccurrenceId;
          if (!inFlightId || session.activeFlightsById.has(inFlightId)) {
            continue;
          }
          const occ = syncedState.occurrences[inFlightId];
          if (!occ) continue;
          const projected = projectAirborneFlightOccurrence({
            occ,
            state: syncedState,
            catalog: session.catalog,
            playerAirlineId: playerAirline.id,
            activePartnerIds,
            ownFlightNumberByService,
            simMinute: postSimMinute,
          });
          if (projected) {
            session.activeFlightsById.set(projected.occurrenceId, projected);
            departedFlights.push(projected);
          }
        }
        if (departedFlights.length > 1) {
          departedFlights.sort((a, b) =>
            a.departureMinute !== b.departureMinute
              ? a.departureMinute - b.departureMinute
              : compareCodepoint(a.occurrenceId, b.occurrenceId),
          );
        }
      }
    }

    const landedOccurrenceIds = [...removedAirborneIds];

    const scopeSet = new Set<RealtimeInvalidatedScope>();
    if (
      tailStatesChanged.length > 0 ||
      hadRemovedTail ||
      departedFlights.some((f) => f.relationship === 'own') ||
      landedFlights.some((f) => f.relationship === 'own')
    ) {
      scopeSet.add('fleet');
    }
    if (
      advanced.batchLedgerEntries.some((e) => e.airlineId === playerAirline.id) ||
      advanced.crossedWeekClose
    ) {
      scopeSet.add('world');
      scopeSet.add('finance');
    }
    // `ADR 0017 §2.3.3 #3`: Routine flight landings update Rolling 7d `'routes'` metrics,
    // NOT geographic `'routePairs'` topology!
    if (landedFlights.length > 0 || advanced.crossedWeekClose) {
      scopeSet.add('routes');
    }
    if (advanced.crossedWeekClose) {
      scopeSet.add('routePairs');
    }
    for (const ev of advanced.batchEvents) {
      if (ev.type === 'demand_refresh') {
        scopeSet.add('world');
        scopeSet.add('routes');
        scopeSet.add('fleet');
        scopeSet.add('rivals');
      } else if (ev.type === 'ai_planning') {
        scopeSet.add('rivals');
        scopeSet.add('routes');
        scopeSet.add('routePairs');
      } else if (ev.type === 'service_discontinuation' || ev.type === 'revision_activation') {
        scopeSet.add('routes');
        scopeSet.add('routePairs');
      } else if (ev.type === 'tail_transition') {
        scopeSet.add('world');
        scopeSet.add('fleet');
        scopeSet.add('routes');
        scopeSet.add('routePairs');
      }
    }
    if (advanced.crossedWeekClose) {
      scopeSet.add('rivals');
    }

    const alerts: RealtimeStreamAlert[] = [];
    if (advanced.crossedWeekClose) {
      const weekNum = Math.floor(Number(syncedState.clock.simMinute) / 10_080);
      alerts.push({
        kind: 'week_closed',
        simMinute: Number(syncedState.clock.simMinute),
        message: `Week ${String(weekNum)} accounting closed`,
      });
    }
    if (advanced.stoppedByBankruptcy || syncedState.pausedForBankruptcy) {
      alerts.push({
        kind: 'bankruptcy_paused',
        simMinute: Number(syncedState.clock.simMinute),
        message: 'Simulation paused due to airline bankruptcy',
      });
    }

    if (advanced.ticksAdvanced > 0 && session.subscribers.size > 0) {
      const tickFrame: RealtimeStreamTickEvent = {
        kind: 'tick',
        worldId: session.worldId,
        stateVersion: session.liveVersion,
        simMinute: postSimMinute,
        paused: session.paused,
        speed: session.speed,
        ticksAdvanced: advanced.ticksAdvanced,
        playerHud,
        tailStatesChanged,
        ...(hadRemovedTail ? { removedTailIds } : {}),
        departedFlights,
        landedOccurrenceIds,
        landedFlights,
        invalidatedScopes: [...scopeSet],
        alerts,
      };
      this.broadcastToSession(session, tickFrame);
    }

    const aiRivalsLen = advanced.chunkPerf?.aiRivals.length ?? 0;
    emitPerfLog({
      logger: this.logger,
      perfOp: 'world.realtimeTickBatch',
      totalMs: nowMs() - batchStart,
      stagesMs: {
        workerTickMs,
        aiPlanningMs: advanced.chunkPerf?.aiPlanningTotalMs ?? 0,
        hostDeserializeMs,
        checkpointCommitMs,
        projectionAndSseMs: nowMs() - projStart,
      },
      meta: {
        worldId: session.worldId,
        speed: session.speed,
        ticksAdvanced: advanced.ticksAdvanced,
        simMinute: Number(syncedState.clock.simMinute),
        crossedWeekClose: advanced.crossedWeekClose,
        ...(aiRivalsLen > 0 ? { aiRivalsEvaluated: aiRivalsLen } : {}),
      },
    });
  }

  public async setClock(params: {
    readonly worldId: WorldId;
    readonly catalog: CatalogIndex;
    readonly seedState?: WorldState;
    readonly paused?: boolean;
    readonly speed?: RealtimeSpeedMultiplier;
  }): Promise<SetWorldClockResponse> {
    if (this.closing) {
      throw this.createHttpError({
        statusCode: 409,
        code: 'WORLD_BUSY',
        message: 'Server is shutting down and cannot change world clock state',
        details: { worldId: params.worldId, reason: 'SERVER_SHUTTING_DOWN' },
        params: { worldId: params.worldId },
      });
    }

    return this.enqueueWorldOp(params.worldId, async () => {
      const session = await this.ensureSessionLocked(
        params.worldId,
        params.catalog,
        params.seedState,
      );

      const nextSpeed = params.speed ?? session.speed;
      const nextPaused = params.paused ?? session.paused;

      if (!nextPaused && session.liveState.pausedForBankruptcy) {
        throw this.createHttpError({
          statusCode: 422,
          code: 'INVALID_INPUT',
          message: `World "${params.worldId}" is paused due to airline bankruptcy; restart or load a save`,
          details: { reason: 'BANKRUPTCY_PAUSED', worldId: params.worldId },
        });
      }

      const wasUnpaused = !session.paused;
      session.speed = nextSpeed;
      session.lastActiveSpeed = nextSpeed;

      let checkpointFlushed = false;
      if (nextPaused) {
        session.paused = true;
        session.accumSimMinutes = 0;
        this.stopSessionTimer(session);
        if (wasUnpaused || session.liveVersion > session.durableVersion) {
          checkpointFlushed = await this.flushSessionIfDirtyLocked(session);
        }
      } else {
        session.paused = false;
        if (!wasUnpaused) {
          session.accumSimMinutes = 0;
          session.lastWallPerfMs = nowMs();
          session.lastCheckpointWallPerfMs = nowMs();
        } else {
          session.lastWallPerfMs = nowMs();
        }
        this.startSessionTimer(session);
      }

      const playerAirline = findHumanPlayerAirline(session.liveState);
      const clockEvent: RealtimeStreamClockEvent = {
        kind: 'clock',
        worldId: session.worldId,
        stateVersion: session.liveVersion,
        simMinute: Number(session.liveState.clock.simMinute),
        paused: session.paused,
        speed: session.speed,
        playerHud: buildRealtimePlayerHudMetrics(session.liveState, playerAirline),
      };
      this.broadcastToSession(session, clockEvent);

      return {
        worldId: session.worldId,
        paused: session.paused,
        speed: session.speed,
        simMinute: Number(session.liveState.clock.simMinute),
        stateVersion: session.liveVersion,
        checkpointFlushed,
      };
    });
  }

  public async submitCommandBatch(params: {
    readonly worldId: WorldId;
    readonly catalog: CatalogIndex;
    readonly seedState?: WorldState;
    readonly batch: CommandBatch;
    readonly idempotencyKey?: string;
    readonly label?: string | null;
  }): Promise<SubmitCommandBatchResponse> {
    if (this.closing) {
      throw this.createHttpError({
        statusCode: 409,
        code: 'WORLD_BUSY',
        message: 'Server is shutting down and cannot execute commands',
        details: { worldId: params.worldId, reason: 'SERVER_SHUTTING_DOWN' },
        params: { worldId: params.worldId },
      });
    }

    const firstEnv = params.batch.commands[0];
    if (!firstEnv) {
      throw this.createHttpError({
        statusCode: 400,
        code: 'INVALID_INPUT',
        message: 'CommandBatch must contain at least one command',
      });
    }

    return this.enqueueWorldOp(params.worldId, async () => {
      const session = await this.ensureSessionLocked(
        params.worldId,
        params.catalog,
        params.seedState,
      );

      // Idempotency check against durable command_batches.
      let existingBatch: PersistedBatchRecord | null = null;
      if (params.idempotencyKey !== undefined) {
        existingBatch = await this.persistence.worlds.findCommandBatchByIdempotencyKey(
          params.worldId,
          params.idempotencyKey,
        );
      }
      if (!existingBatch) {
        const byId = await this.persistence.worlds.getCommandBatch(
          params.worldId,
          params.batch.id,
        );
        if (byId) {
          if (
            params.idempotencyKey !== undefined &&
            byId.idempotencyKey === params.idempotencyKey
          ) {
            existingBatch = byId;
          } else {
            throw this.createHttpError({
              statusCode: 409,
              code: 'INVALID_INPUT',
              message: `Command batch "${params.batch.id}" already exists on world "${params.worldId}"`,
              details: { worldId: params.worldId, reason: 'DUPLICATE_ID', batchId: params.batch.id },
            });
          }
        }
      }

      if (existingBatch) {
        const prevOutcome =
          typeof existingBatch.outcomeJson === 'object' &&
          existingBatch.outcomeJson !== null &&
          !Array.isArray(existingBatch.outcomeJson)
            ? (existingBatch.outcomeJson as Record<string, unknown>)
            : {};
        return {
          stateVersion: existingBatch.appliedVersion ?? session.liveVersion,
          planQueueRevision: 0,
          batchId: existingBatch.batchId,
          queueOrder: existingBatch.queueOrder,
          planRevision: existingBatch.planRevision,
          status: existingBatch.status,
          expectedVersion: existingBatch.expectedVersion,
          deduplicated: true,
          simMinute:
            typeof prevOutcome.simMinute === 'number'
              ? prevOutcome.simMinute
              : Number(session.liveState.clock.simMinute),
          appliedImmediately: true,
          ...(Array.isArray(prevOutcome.immediatelyAppliedCommandIds)
            ? {
                immediatelyAppliedCommandIds:
                  prevOutcome.immediatelyAppliedCommandIds as SubmitCommandBatchResponse['immediatelyAppliedCommandIds'],
              }
            : {}),
          ...(Array.isArray(prevOutcome.stagedTransitionCommandIds)
            ? {
                stagedTransitionCommandIds:
                  prevOutcome.stagedTransitionCommandIds as SubmitCommandBatchResponse['stagedTransitionCommandIds'],
              }
            : {}),
          ...(typeof prevOutcome.resolvedAircraftRefs === 'object' &&
          prevOutcome.resolvedAircraftRefs !== null
            ? {
                resolvedAircraftRefs:
                  prevOutcome.resolvedAircraftRefs as Record<string, AircraftId>,
              }
            : {}),
          ...(Array.isArray(prevOutcome.stagedTransitions)
            ? {
                stagedTransitions:
                  prevOutcome.stagedTransitions as StagedTailTransitionReceipt[],
              }
            : {}),
        };
      }

      if (session.liveState.pausedForBankruptcy) {
        throw this.createHttpError({
          statusCode: 422,
          code: 'INVALID_INPUT',
          message: `World "${params.worldId}" is paused due to airline bankruptcy; restart or load a save`,
          details: { reason: 'BANKRUPTCY_PAUSED', worldId: params.worldId },
        });
      }

      const workerClient = this.coordinator.getWorkerClient();
      const applied = await workerClient.request({
        kind: 'ApplyRealtimeCommands',
        worldId: params.worldId,
        fencingToken: session.fencingToken,
        expectedLiveVersion: session.liveVersion,
        batch: params.batch,
        ...(params.idempotencyKey !== undefined ? { idempotencyKey: params.idempotencyKey } : {}),
        ...(params.label !== undefined ? { label: params.label } : {}),
      });

      if (applied.kind === 'RealtimeCommandsRejected') {
        throw this.createHttpError({
          statusCode: mapDomainErrorStatusCode(applied.error.code),
          code: applied.error.code,
          message: applied.error.message,
          details: {
            ...(applied.error.details ?? {}),
            ...(applied.failedCommandId !== undefined
              ? { failedCommandId: applied.failedCommandId }
              : {}),
          },
          ...(applied.error.params !== undefined ? { params: applied.error.params } : {}),
        });
      }

      if (applied.kind !== 'RealtimeCommandsApplied') {
        this.stopSessionTimer(session);
        await this.coordinator.evictWorkerWorld(params.worldId);
        this.sessions.delete(params.worldId);
        throw new Error(
          `ApplyRealtimeCommands failed on world "${params.worldId}": ${applied.kind === 'WorkerError' ? `${applied.code}: ${applied.message}` : applied.kind}`,
        );
      }

      const nextState = deserializeWorldStateFromJson(applied.liveStateJson);
      const syncedState: WorldState =
        nextState.currentVersion === applied.liveVersion
          ? nextState
          : { ...nextState, currentVersion: applied.liveVersion };

      session.liveState = syncedState;
      session.liveVersion = applied.liveVersion;

      // Trigger #2: Every committed player command mutation flushes a durable checkpoint immediately.
      try {
        await this.commitWorkerCheckpointLocked(session, applied.checkpoint);
      } catch (err) {
        if (err instanceof PersistenceConflictError && err.code === 'DUPLICATE_ID') {
          throw this.createHttpError({
            statusCode: 409,
            code: 'INVALID_INPUT',
            message: err.message,
            details: { worldId: params.worldId, reason: 'DUPLICATE_ID' },
          });
        }
        throw err;
      }

      const playerAirline = findHumanPlayerAirline(syncedState);
      const tailStates = buildRealtimeTailStates(syncedState, playerAirline);
      const activeFlights = buildRealtimeActiveFlights({
        state: syncedState,
        catalog: session.catalog,
        playerAirline,
      });
      session.prevTailStatesById = new Map(tailStates.map((t) => [t.aircraftId, t]));
      session.activeFlightsById = new Map(activeFlights.map((f) => [f.occurrenceId, f]));

      const hasPartnershipOrPolicyCmd = params.batch.commands.some(
        (c) =>
          c.command.kind === 'OfferPartnership' ||
          c.command.kind === 'AcceptPartnership' ||
          c.command.kind === 'EndPartnership' ||
          c.command.kind === 'SetPartnerLimit' ||
          c.command.kind === 'SetAirlinePolicy',
      );
      const invalidatedScopes: RealtimeInvalidatedScope[] = [
        'world',
        'fleet',
        'routes',
        'routePairs',
        'finance',
        ...(hasPartnershipOrPolicyCmd ? (['rivals'] as const) : []),
      ];

      const mutationFrame: RealtimeStreamMutationEvent = {
        kind: 'mutation',
        worldId: session.worldId,
        stateVersion: session.liveVersion,
        simMinute: Number(syncedState.clock.simMinute),
        paused: session.paused,
        speed: session.speed,
        batchId: params.batch.id,
        playerHud: buildRealtimePlayerHudMetrics(syncedState, playerAirline),
        tailStates,
        activeFlights,
        stagedTransitions: [...applied.stagedTransitions],
        invalidatedScopes,
      };
      this.broadcastToSession(session, mutationFrame);

      return {
        stateVersion: session.liveVersion,
        planQueueRevision: 0,
        batchId: params.batch.id,
        queueOrder: 0,
        planRevision: 1,
        status: 'APPLIED',
        expectedVersion: firstEnv.expectedVersion,
        deduplicated: false,
        simMinute: Number(syncedState.clock.simMinute),
        appliedImmediately: true,
        immediatelyAppliedCommandIds: [...applied.immediatelyAppliedCommandIds],
        stagedTransitionCommandIds: [...applied.stagedTransitionCommandIds],
        resolvedAircraftRefs: { ...applied.resolvedAircraftRefs },
        stagedTransitions: [...applied.stagedTransitions],
      };
    });
  }

  public async subscribeStream(params: {
    readonly worldId: WorldId;
    readonly catalog: CatalogIndex;
    readonly seedState?: WorldState;
    readonly callbacks: SseStreamCallbacks;
  }): Promise<{ readonly unsubscribe: () => void }> {
    if (this.closing) {
      throw this.createHttpError({
        statusCode: 409,
        code: 'WORLD_BUSY',
        message: 'Server is shutting down and cannot open SSE streams',
        details: { worldId: params.worldId, reason: 'SERVER_SHUTTING_DOWN' },
        params: { worldId: params.worldId },
      });
    }

    return this.enqueueWorldOp(params.worldId, async () => {
      const session = await this.ensureSessionLocked(
        params.worldId,
        params.catalog,
        params.seedState,
      );
      const playerAirline = findHumanPlayerAirline(session.liveState);
      const snapshotEvent: RealtimeStreamSnapshotEvent = {
        kind: 'snapshot',
        worldId: session.worldId,
        stateVersion: session.liveVersion,
        simMinute: Number(session.liveState.clock.simMinute),
        paused: session.paused,
        speed: session.speed,
        playerHud: buildRealtimePlayerHudMetrics(session.liveState, playerAirline),
        tailStates: buildRealtimeTailStates(session.liveState, playerAirline),
        activeFlights: [...session.activeFlightsById.values()].sort((a, b) =>
          a.departureMinute !== b.departureMinute
            ? a.departureMinute - b.departureMinute
            : compareCodepoint(a.occurrenceId, b.occurrenceId),
        ),
      };

      params.callbacks.writeFrame('snapshot', JSON.stringify(snapshotEvent));

      const heartbeatTimer = setInterval(() => {
        if (this.closing || subscriber.closed) {
          return;
        }
        try {
          params.callbacks.writeComment('heartbeat');
        } catch {
          this.removeSubscriber(session, subscriber);
        }
      }, this.sseHeartbeatIntervalMs);
      heartbeatTimer.unref();

      const subscriber: ActiveSseSubscriber = {
        id: randomUUID(),
        callbacks: params.callbacks,
        heartbeatTimer,
        closed: false,
      };
      session.subscribers.add(subscriber);

      return {
        unsubscribe: () => {
          this.removeSubscriber(session, subscriber);
        },
      };
    });
  }

  public async flushWorldIfDirty(worldId: WorldId): Promise<boolean> {
    if (!this.sessions.has(worldId)) {
      return false;
    }
    return this.enqueueWorldOp(worldId, async () => {
      const session = this.sessions.get(worldId);
      if (!session) {
        return false;
      }
      return this.flushSessionIfDirtyLocked(session);
    });
  }

  public async pauseAndFlushWorld(worldId: WorldId): Promise<boolean> {
    if (!this.sessions.has(worldId)) {
      return false;
    }
    return this.enqueueWorldOp(worldId, async () => {
      const session = this.sessions.get(worldId);
      if (!session) {
        return false;
      }
      session.paused = true;
      session.accumSimMinutes = 0;
      this.stopSessionTimer(session);
      const flushed = await this.flushSessionIfDirtyLocked(session);
      if (session.subscribers.size > 0) {
        const playerAirline = findHumanPlayerAirline(session.liveState);
        this.broadcastToSession(session, {
          kind: 'clock',
          worldId: session.worldId,
          stateVersion: session.liveVersion,
          simMinute: Number(session.liveState.clock.simMinute),
          paused: true,
          speed: session.speed,
          playerHud: buildRealtimePlayerHudMetrics(session.liveState, playerAirline),
        });
      }
      return flushed;
    });
  }

  public async pauseAndFlushOtherWorlds(keepWorldId?: WorldId): Promise<void> {
    const worldIds = [...this.sessions.keys()].filter((id) => id !== keepWorldId);
    for (const id of worldIds) {
      await this.pauseAndFlushWorld(id);
    }
  }

  /**
   * Resets an existing real-time session after `POST /api/v1/saves/:saveId/load` so the restored
   * world always resumes `paused: true, speed: 1` at the loaded save's exact state & version.
   */
  public async resetWorldAfterRestore(params: {
    readonly worldId: WorldId;
    readonly restoredWorld: WorldRecord;
    readonly restoredState: WorldState;
    readonly catalog: CatalogIndex;
  }): Promise<void> {
    await this.enqueueWorldOp(params.worldId, async () => {
      const prev = this.sessions.get(params.worldId);
      const retainedSubscribers = prev ? [...prev.subscribers] : [];
      if (prev) {
        prev.paused = true;
        prev.accumSimMinutes = 0;
        this.stopSessionTimer(prev);
        this.sessions.delete(params.worldId);
      }

      const fencingToken = `rt-restore-${params.worldId}-${randomUUID().slice(0, 12)}`;
      await this.coordinator.hydrateRealtimeWorld(params.worldId, fencingToken);

      const playerAirline = findHumanPlayerAirline(params.restoredState);
      const tailStates = buildRealtimeTailStates(params.restoredState, playerAirline);
      const activeFlights = buildRealtimeActiveFlights({
        state: params.restoredState,
        catalog: params.catalog,
        playerAirline,
      });
      const nowPerf = nowMs();

      const nextSession: RealtimeWorldSession = {
        worldId: params.worldId,
        fencingToken,
        durableWorld: params.restoredWorld,
        catalog: params.catalog,
        liveState: params.restoredState,
        liveVersion: params.restoredWorld.currentVersion,
        durableVersion: params.restoredWorld.currentVersion,
        paused: true,
        speed: 1,
        lastActiveSpeed: 1,
        accumSimMinutes: 0,
        lastWallPerfMs: nowPerf,
        lastCheckpointWallPerfMs: nowPerf,
        unflushedLedgerEntries: [],
        unflushedWeeklyReports: new Map(),
        latestInMemoryWeekReplay: null,
        prevTailStatesById: new Map(tailStates.map((t) => [t.aircraftId, t])),
        activeFlightsById: new Map(activeFlights.map((f) => [f.occurrenceId, f])),
        timer: null,
        tickScheduledOrInFlight: false,
        subscribers: new Set(retainedSubscribers.filter((s) => !s.closed)),
      };
      this.sessions.set(params.worldId, nextSession);

      if (nextSession.subscribers.size > 0) {
        const snapshotEvent: RealtimeStreamSnapshotEvent = {
          kind: 'snapshot',
          worldId: nextSession.worldId,
          stateVersion: nextSession.liveVersion,
          simMinute: Number(nextSession.liveState.clock.simMinute),
          paused: true,
          speed: 1,
          playerHud: buildRealtimePlayerHudMetrics(nextSession.liveState, playerAirline),
          tailStates,
          activeFlights,
        };
        this.broadcastToSession(nextSession, snapshotEvent);
      }
    });
  }

  public hasActiveUnpausedWorlds(): boolean {
    for (const session of this.sessions.values()) {
      if (!session.paused) {
        return true;
      }
    }
    return false;
  }

  public getSubscriberCount(worldId: WorldId): number {
    return this.sessions.get(worldId)?.subscribers.size ?? 0;
  }

  public async pauseAndFlushAllWorlds(): Promise<void> {
    const worldIds = [...this.sessions.keys()];
    for (const id of worldIds) {
      await this.pauseAndFlushWorld(id);
    }
  }

  public async close(): Promise<void> {
    if (this.closePromise !== null) {
      return this.closePromise;
    }
    this.closing = true;
    this.closePromise = (async () => {
      for (const session of this.sessions.values()) {
        session.paused = true;
        session.accumSimMinutes = 0;
        this.stopSessionTimer(session);
      }

      const activeWorldIds = [...new Set([...this.sessions.keys(), ...this.worldQueues.keys()])];
      for (const worldId of activeWorldIds) {
        try {
          await this.enqueueWorldOp(worldId, async () => {
            const session = this.sessions.get(worldId);
            if (!session) {
              return;
            }
            session.paused = true;
            this.stopSessionTimer(session);
            await this.flushSessionIfDirtyLocked(session);
            for (const sub of [...session.subscribers]) {
              this.removeSubscriber(session, sub);
              try {
                sub.callbacks.closeStream();
              } catch {
                // Ignore socket close error during shutdown.
              }
            }
          });
        } catch (err) {
          this.logger?.warn(
            {
              worldId,
              err: err instanceof Error ? err.message : String(err),
            },
            'Failed to flush realtime world checkpoint during shutdown',
          );
        }
      }

      this.sessions.clear();
    })();
    return this.closePromise;
  }
}
