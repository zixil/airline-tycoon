import {
  asUtcOffsetMinutes,
  type AirportId,
  type DistanceMeters,
  type UtcOffsetMinutes,
} from '@airline-tycoon/shared';
import { RULES_VERSION } from '../clock/index.js';
import { makeAirportPairKey, type CatalogIndex } from '../network/catalog.js';
import type { PassengerSegment } from '../world/index.js';
import { splitSegmentInto84LocalAnchors } from './cohorts.js';
import { computeWeeklyOdDemand, splitDemandBySegment } from './gravity.js';

export interface CachedOdBaseDemandEntry {
  readonly originId: AirportId;
  readonly destinationId: AirportId;
  readonly pairKey: string;
  readonly originOffsetMinutes: UtcOffsetMinutes;
  readonly distanceMeters: DistanceMeters;
  readonly weeklyPotentialDemand: bigint;
  readonly segmentTotals: Readonly<Record<PassengerSegment, bigint>>;
  /** Lazily populated 84-anchor local-week split for a segment (identical to splitSegmentInto84LocalAnchors). */
  getSegment84Anchors(segment: PassengerSegment): readonly bigint[];
}

export interface StaticCatalogOdDemandTable {
  readonly cacheKey: string;
  readonly catalogId: string;
  readonly catalogVersion: string;
  readonly rulesVersion: string;
  /** Positive-demand ordered OD pairs sorted canonically by (originId, destinationId). */
  readonly activePairs: readonly CachedOdBaseDemandEntry[];
  readonly byPairKey: ReadonlyMap<string, CachedOdBaseDemandEntry>;
  getPairBaseDemand(originId: AirportId, destinationId: AirportId): CachedOdBaseDemandEntry | null;
}

const MAX_CACHED_DEMAND_TABLES = 16;
const staticDemandTableCache = new Map<string, StaticCatalogOdDemandTable>();

/**
 * Returns (and memoizes by `(catalog.cacheKey, rulesVersion)`) the static baseline weekly OD
 * gravity demand and segment splits for `catalog` per ARCHITECTURE.md §7.
 * Zero mutable simulation state is stored here; cached outputs are pure functions of static
 * catalog attributes and pinned demand rules.
 */
export function getStaticCatalogOdDemandTable(
  catalog: CatalogIndex,
  rulesVersion: string = RULES_VERSION,
): StaticCatalogOdDemandTable {
  const compositeKey = `${catalog.cacheKey}::${rulesVersion}`;
  const existing = staticDemandTableCache.get(compositeKey);
  if (existing) {
    return existing;
  }

  const activePairs: CachedOdBaseDemandEntry[] = [];
  const byPairKey = new Map<string, CachedOdBaseDemandEntry>();

  for (const origin of catalog.sortedAirports) {
    if (origin.populationCatchment <= 0 || origin.incomeIndexBps <= 0) {
      continue;
    }
    const originOffsetMinutes = asUtcOffsetMinutes(origin.utcOffsetMinutes);

    for (const destination of catalog.sortedAirports) {
      if (origin.id === destination.id) {
        continue;
      }
      if (destination.populationCatchment <= 0 || destination.incomeIndexBps <= 0) {
        continue;
      }

      const distanceMeters = catalog.getPairDistanceMeters(origin.id, destination.id);
      const weeklyPotentialDemand = computeWeeklyOdDemand({
        origin,
        destination,
        distanceMeters,
      });
      if (weeklyPotentialDemand <= 0n) {
        continue;
      }

      const segmentTotals = splitDemandBySegment(weeklyPotentialDemand);
      const pairKey = makeAirportPairKey(origin.id, destination.id);
      const anchorCache: Partial<Record<PassengerSegment, readonly bigint[]>> = {};

      const entry: CachedOdBaseDemandEntry = {
        originId: origin.id,
        destinationId: destination.id,
        pairKey,
        originOffsetMinutes,
        distanceMeters,
        weeklyPotentialDemand,
        segmentTotals,
        getSegment84Anchors(segment: PassengerSegment): readonly bigint[] {
          const cached = anchorCache[segment];
          if (cached) {
            return cached;
          }
          const computed = splitSegmentInto84LocalAnchors(segment, segmentTotals[segment]);
          anchorCache[segment] = computed;
          return computed;
        },
      };

      activePairs.push(entry);
      byPairKey.set(pairKey, entry);
    }
  }

  const table: StaticCatalogOdDemandTable = {
    cacheKey: compositeKey,
    catalogId: catalog.catalogId,
    catalogVersion: catalog.version,
    rulesVersion,
    activePairs,
    byPairKey,
    getPairBaseDemand(originId: AirportId, destinationId: AirportId): CachedOdBaseDemandEntry | null {
      if (originId === destinationId) {
        return null;
      }
      return byPairKey.get(makeAirportPairKey(originId, destinationId)) ?? null;
    },
  };

  if (staticDemandTableCache.size >= MAX_CACHED_DEMAND_TABLES) {
    const oldest = staticDemandTableCache.keys().next().value;
    if (oldest !== undefined) {
      staticDemandTableCache.delete(oldest);
    }
  }
  staticDemandTableCache.set(compositeKey, table);
  return table;
}

export function clearStaticCatalogDemandCacheForTesting(): void {
  staticDemandTableCache.clear();
}
