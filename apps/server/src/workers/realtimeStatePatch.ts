import type { RngStateSnapshot, WorldStatus } from '@airline-tycoon/shared';
import {
  advanceRolling7dWindowIndex,
  firstRollingLegIndexAtOrAfter,
  type AircraftScheduleState,
  type AircraftState,
  type AirlineState,
  type BookingManifestState,
  type CommercialServiceState,
  type PartnershipOfferState,
  type PartnershipState,
  type QueuedSimulationEvent,
  type RollingSettledLegRecord,
  type ScheduledLegState,
  type SimulationClockCursor,
  type ThroughServiceState,
  type WeeklyMetricsAccumulator,
  type WorldOperationalMeta,
  type WorldSettings,
  type WorldState,
} from '@airline-tycoon/simulation';

export interface RecordMapDelta<V> {
  readonly upserted: Readonly<Record<string, V>>;
  readonly deletedIds: readonly string[];
}

export type RollingSettledLegsDelta =
  | { readonly mode: 'clear' }
  | {
      readonly mode: 'slice_append';
      readonly dropPrefixCount: number;
      readonly appended: readonly RollingSettledLegRecord[];
    }
  | {
      readonly mode: 'replace';
      readonly legs: readonly RollingSettledLegRecord[];
    };

/**
 * Compact V8-structured-clone delta between consecutive `WorldState`s inside `WorldWorker`
 * (`ADR 0017 §2.3.3 #1`), eliminating `10 Hz` full-`WorldState` canonical JSON serialization and
 * host `deserializeWorldStateFromJson` on non-checkpoint ticks while keeping host `liveState`
 * 100% bit-identical to the worker's authoritative `slot.state`.
 */
export interface WorkerRealtimeStatePatch {
  readonly baseVersion: number;
  readonly liveVersion: number;
  readonly status: WorldStatus;
  readonly clock: SimulationClockCursor;
  readonly rng: RngStateSnapshot;
  readonly settings?: WorldSettings;
  readonly cohortGenerationWatermarkMinute: WorldState['cohortGenerationWatermarkMinute'];
  readonly eventSequenceCounter: number | null;
  readonly pausedForBankruptcy: boolean | null;
  readonly weekAccumulator: WeeklyMetricsAccumulator | null;
  readonly airlines?: RecordMapDelta<AirlineState>;
  readonly fleet?: RecordMapDelta<AircraftState>;
  readonly services?: RecordMapDelta<CommercialServiceState>;
  readonly throughServices?: RecordMapDelta<ThroughServiceState>;
  readonly schedules?: RecordMapDelta<AircraftScheduleState>;
  readonly occurrences?: RecordMapDelta<ScheduledLegState>;
  readonly bookings?: RecordMapDelta<BookingManifestState>;
  readonly partnershipOffers?: RecordMapDelta<PartnershipOfferState>;
  readonly partnerships?: RecordMapDelta<PartnershipState>;
  readonly eventQueue?: readonly QueuedSimulationEvent[];
  readonly appendedSettledIds?: readonly string[];
  readonly replacedSettledIds?: readonly string[];
  readonly rollingSettledLegsDelta?: RollingSettledLegsDelta;
  readonly operationalMeta?: WorldOperationalMeta | null;
}

function diffRecordMap<V>(
  preMap: Readonly<Record<string, V>>,
  postMap: Readonly<Record<string, V>>,
): RecordMapDelta<V> | undefined {
  if (preMap === postMap) {
    return undefined;
  }
  const upserted: Record<string, V> = {};
  const deletedIds: string[] = [];
  let upsertedCount = 0;

  for (const key in postMap) {
    if (!Object.prototype.hasOwnProperty.call(postMap, key)) continue;
    const postVal = postMap[key];
    if (postVal !== undefined && preMap[key] !== postVal) {
      upserted[key] = postVal;
      upsertedCount += 1;
    }
  }
  for (const key in preMap) {
    if (!Object.prototype.hasOwnProperty.call(preMap, key)) continue;
    if (!Object.prototype.hasOwnProperty.call(postMap, key)) {
      deletedIds.push(key);
    }
  }

  if (upsertedCount === 0 && deletedIds.length === 0) {
    return undefined;
  }
  return { upserted, deletedIds };
}

function applyRecordMapDelta<V>(
  preMap: Readonly<Record<string, V>>,
  delta: RecordMapDelta<V> | undefined,
): Readonly<Record<string, V>> {
  if (!delta) {
    return preMap;
  }
  const deletedSet = delta.deletedIds.length > 0 ? new Set<string>(delta.deletedIds) : null;
  const next: Record<string, V> = {};
  for (const [k, val] of Object.entries(preMap)) {
    if (!deletedSet?.has(k)) {
      next[k] = val;
    }
  }
  for (const [k, val] of Object.entries(delta.upserted)) {
    next[k] = val;
  }
  return next;
}

function computeRollingSettledLegsDelta(
  preLegs: readonly RollingSettledLegRecord[] | undefined,
  postLegs: readonly RollingSettledLegRecord[] | undefined,
): RollingSettledLegsDelta | undefined {
  if (preLegs === postLegs) {
    return undefined;
  }
  if (!postLegs || postLegs.length === 0) {
    return preLegs && preLegs.length > 0 ? { mode: 'clear' } : undefined;
  }
  if (!preLegs || preLegs.length === 0) {
    return { mode: 'slice_append', dropPrefixCount: 0, appended: postLegs };
  }

  const firstPost = postLegs[0];
  if (firstPost) {
    const startSearch = firstRollingLegIndexAtOrAfter(preLegs, Number(firstPost.arrivalMinute));
    let dropIdx = -1;
    for (let i = startSearch; i < preLegs.length; i += 1) {
      const cand = preLegs[i];
      if (!cand) continue;
      if (Number(cand.arrivalMinute) > Number(firstPost.arrivalMinute)) {
        break;
      }
      if (cand === firstPost || cand.occurrenceId === firstPost.occurrenceId) {
        dropIdx = i;
        break;
      }
    }

    if (dropIdx >= 0) {
      const keptCount = preLegs.length - dropIdx;
      if (keptCount <= postLegs.length) {
        const lastPre = preLegs[preLegs.length - 1];
        const matchingPost = postLegs[keptCount - 1];
        if (
          lastPre &&
          matchingPost &&
          (lastPre === matchingPost || lastPre.occurrenceId === matchingPost.occurrenceId)
        ) {
          return {
            mode: 'slice_append',
            dropPrefixCount: dropIdx,
            appended: postLegs.slice(keptCount),
          };
        }
      }
    }
  }

  // Also handle the case where 100% of `preLegs` dropped off the 7-day window and `postLegs` are all newly settled.
  const lastPre = preLegs[preLegs.length - 1];
  if (firstPost && lastPre && Number(firstPost.arrivalMinute) > Number(lastPre.arrivalMinute)) {
    return {
      mode: 'slice_append',
      dropPrefixCount: preLegs.length,
      appended: postLegs,
    };
  }

  return { mode: 'replace', legs: postLegs };
}

export function computeWorkerRealtimeStatePatch(
  preState: WorldState,
  postState: WorldState,
  baseVersion: number = preState.currentVersion,
): WorkerRealtimeStatePatch {
  const airlines = diffRecordMap(preState.airlines, postState.airlines);
  const fleet = diffRecordMap(preState.fleet, postState.fleet);
  const services = diffRecordMap(preState.services, postState.services);
  const throughServices = diffRecordMap(preState.throughServices, postState.throughServices);
  const schedules = diffRecordMap(preState.schedules, postState.schedules);
  const occurrences = diffRecordMap(preState.occurrences, postState.occurrences);
  const bookings = diffRecordMap(preState.bookings, postState.bookings);
  const partnershipOffers = diffRecordMap(
    preState.partnershipOffers,
    postState.partnershipOffers,
  );
  const partnerships = diffRecordMap(preState.partnerships, postState.partnerships);

  let appendedSettledIds: readonly string[] | undefined;
  let replacedSettledIds: readonly string[] | undefined;
  if (preState.settledIds !== postState.settledIds) {
    const preIds = preState.settledIds;
    const postIds = postState.settledIds;
    let isPrefix = postIds.length >= preIds.length;
    if (isPrefix) {
      for (let i = 0; i < preIds.length; i += 1) {
        if (preIds[i] !== postIds[i]) {
          isPrefix = false;
          break;
        }
      }
    }
    if (isPrefix) {
      if (postIds.length > preIds.length) {
        appendedSettledIds = postIds.slice(preIds.length);
      }
    } else {
      replacedSettledIds = postIds;
    }
  }

  const rollingSettledLegsDelta = computeRollingSettledLegsDelta(
    preState.rollingSettledLegs,
    postState.rollingSettledLegs,
  );

  return {
    baseVersion,
    liveVersion: postState.currentVersion,
    status: postState.status,
    clock: postState.clock,
    rng: postState.rng,
    ...(preState.settings !== postState.settings ? { settings: postState.settings } : {}),
    cohortGenerationWatermarkMinute: postState.cohortGenerationWatermarkMinute,
    eventSequenceCounter: postState.eventSequenceCounter ?? null,
    pausedForBankruptcy: postState.pausedForBankruptcy ?? null,
    weekAccumulator: postState.weekAccumulator ?? null,
    ...(airlines ? { airlines } : {}),
    ...(fleet ? { fleet } : {}),
    ...(services ? { services } : {}),
    ...(throughServices ? { throughServices } : {}),
    ...(schedules ? { schedules } : {}),
    ...(occurrences ? { occurrences } : {}),
    ...(bookings ? { bookings } : {}),
    ...(partnershipOffers ? { partnershipOffers } : {}),
    ...(partnerships ? { partnerships } : {}),
    ...(preState.eventQueue !== postState.eventQueue ? { eventQueue: postState.eventQueue } : {}),
    ...(appendedSettledIds ? { appendedSettledIds } : {}),
    ...(replacedSettledIds ? { replacedSettledIds } : {}),
    ...(rollingSettledLegsDelta ? { rollingSettledLegsDelta } : {}),
    ...(preState.operationalMeta !== postState.operationalMeta
      ? { operationalMeta: postState.operationalMeta ?? null }
      : {}),
  };
}

export function applyWorkerRealtimeStatePatch(
  preState: WorldState,
  patch: WorkerRealtimeStatePatch,
): WorldState {
  if (preState.currentVersion !== patch.baseVersion) {
    throw new Error(
      `Realtime state patch version mismatch on world "${preState.worldId}": host=${String(preState.currentVersion)}, patchBase=${String(patch.baseVersion)}`,
    );
  }

  let nextSettledIds = preState.settledIds;
  if (patch.replacedSettledIds !== undefined) {
    nextSettledIds = patch.replacedSettledIds;
  } else if (patch.appendedSettledIds !== undefined && patch.appendedSettledIds.length > 0) {
    nextSettledIds = [...preState.settledIds, ...patch.appendedSettledIds];
  }

  let nextRollingLegs = preState.rollingSettledLegs;
  if (patch.rollingSettledLegsDelta !== undefined) {
    const delta = patch.rollingSettledLegsDelta;
    if (delta.mode === 'clear') {
      nextRollingLegs = undefined;
    } else if (delta.mode === 'replace') {
      nextRollingLegs = delta.legs.length > 0 ? delta.legs : undefined;
    } else {
      const src = preState.rollingSettledLegs ?? [];
      const drop = Math.min(delta.dropPrefixCount, src.length);
      const keptLen = src.length - drop;
      const appLen = delta.appended.length;
      if (keptLen + appLen === 0) {
        nextRollingLegs = undefined;
      } else if (drop === 0 && appLen === 0) {
        nextRollingLegs = preState.rollingSettledLegs;
      } else {
        const combined: RollingSettledLegRecord[] = [];
        for (let i = 0; i < keptLen; i += 1) {
          const item = src[drop + i];
          if (item) combined.push(item);
        }
        for (let j = 0; j < appLen; j += 1) {
          const item = delta.appended[j];
          if (item) combined.push(item);
        }
        advanceRolling7dWindowIndex({
          prevLegs: preState.rollingSettledLegs,
          nextLegs: combined,
          droppedPrefixCount: drop,
          appendedLegs: delta.appended,
        });
        nextRollingLegs = combined;
      }
    }
  }

  const nextOperationalMeta =
    patch.operationalMeta === undefined
      ? preState.operationalMeta
      : patch.operationalMeta === null
        ? undefined
        : patch.operationalMeta;

  return {
    worldId: preState.worldId,
    ownerId: preState.ownerId,
    name: preState.name,
    seed: preState.seed,
    rulesVersion: preState.rulesVersion,
    schemaVersion: preState.schemaVersion,
    catalogId: preState.catalogId,
    catalogVersion: preState.catalogVersion,
    currentVersion: patch.liveVersion,
    status: patch.status,
    clock: patch.clock,
    rng: patch.rng,
    settings: patch.settings ?? preState.settings,
    cohortGenerationWatermarkMinute: patch.cohortGenerationWatermarkMinute,
    airlines: applyRecordMapDelta(preState.airlines, patch.airlines),
    fleet: applyRecordMapDelta(preState.fleet, patch.fleet),
    services: applyRecordMapDelta(preState.services, patch.services),
    throughServices: applyRecordMapDelta(preState.throughServices, patch.throughServices),
    schedules: applyRecordMapDelta(preState.schedules, patch.schedules),
    occurrences: applyRecordMapDelta(preState.occurrences, patch.occurrences),
    bookings: applyRecordMapDelta(preState.bookings, patch.bookings),
    partnershipOffers: applyRecordMapDelta(preState.partnershipOffers, patch.partnershipOffers),
    partnerships: applyRecordMapDelta(preState.partnerships, patch.partnerships),
    eventQueue: patch.eventQueue ?? preState.eventQueue,
    settledIds: nextSettledIds,
    ...(patch.eventSequenceCounter !== null
      ? { eventSequenceCounter: patch.eventSequenceCounter }
      : {}),
    ...(patch.weekAccumulator !== null ? { weekAccumulator: patch.weekAccumulator } : {}),
    ...(nextRollingLegs !== undefined && nextRollingLegs.length > 0
      ? { rollingSettledLegs: nextRollingLegs }
      : {}),
    ...(patch.pausedForBankruptcy !== null
      ? { pausedForBankruptcy: patch.pausedForBankruptcy }
      : {}),
    ...(nextOperationalMeta !== undefined ? { operationalMeta: nextOperationalMeta } : {}),
  };
}
