import type { AirportId, PlateauCategory } from '@airline-tycoon/shared';
import type { SupportedLocale } from '../i18n/index.js';
import { getOfflineCountryLabels, normalizeIso2CountryCode } from '../map/offlineBasemap.js';

export interface SearchableAirportRecord {
  readonly id: AirportId;
  readonly iataCode: string;
  readonly icaoCode?: string | undefined;
  readonly name: string;
  readonly localizedNames?: Readonly<Record<string, string>> | undefined;
  readonly city: string;
  readonly country?: string | undefined;
  readonly region?: string | undefined;
  readonly movementsPerHour?: number | undefined;
  readonly movementsPer15Minutes?: number | undefined;
  readonly populationCatchment?: number | undefined;
  readonly runwayCount?: number | undefined;
  readonly longestRunwayMeters?: number | undefined;
  readonly elevationMeters?: number | undefined;
  readonly plateauCategory?: PlateauCategory | undefined;
  readonly utcOffsetMinutes?: number | undefined;
}

interface CountryNameEntry {
  readonly en: string;
  readonly zh: string;
}

interface PreparedAirportEntry {
  readonly airport: SearchableAirportRecord;
  readonly hubRankIndex: number;
  readonly iata: string;
  readonly icao: string;
  readonly name: string;
  readonly localActive: string;
  readonly localEn: string;
  readonly localZh: string;
  readonly city: string;
  readonly countryIso: string;
  readonly countryEn: string;
  readonly countryZh: string;
  readonly region: string;
  readonly idLower: string;
}

interface PreparedAirportIndex {
  readonly byId: ReadonlyMap<string, SearchableAirportRecord>;
  readonly entriesByHubRank: readonly PreparedAirportEntry[];
}

let cachedOfflineCountryNames: ReadonlyMap<string, CountryNameEntry> | null = null;
const displayNamesCache = new Map<string, Intl.DisplayNames | null>();
const localizedCountryNameCache = new Map<string, string>();
const airportByIdMapCache = new WeakMap<
  readonly SearchableAirportRecord[],
  ReadonlyMap<string, SearchableAirportRecord>
>();
const preparedAirportIndexCache = new WeakMap<
  readonly SearchableAirportRecord[],
  Map<SupportedLocale, PreparedAirportIndex>
>();

function getOfflineCountryNameMap(): ReadonlyMap<string, CountryNameEntry> {
  if (cachedOfflineCountryNames !== null) {
    return cachedOfflineCountryNames;
  }
  const map = new Map<string, CountryNameEntry>();
  for (const label of getOfflineCountryLabels()) {
    const iso2 = normalizeIso2CountryCode(label.countryCode);
    if (!iso2) continue;
    if (!map.has(iso2)) {
      map.set(iso2, { en: label.nameEn, zh: label.nameZh });
    }
  }
  cachedOfflineCountryNames = map;
  return map;
}

function getRegionDisplayNames(locale: SupportedLocale): Intl.DisplayNames | null {
  const cacheKey = `${locale}:region`;
  if (displayNamesCache.has(cacheKey)) {
    return displayNamesCache.get(cacheKey) ?? null;
  }
  let instance: Intl.DisplayNames | null = null;
  try {
    if (typeof Intl !== 'undefined' && typeof Intl.DisplayNames === 'function') {
      instance = new Intl.DisplayNames([locale], { type: 'region' });
    }
  } catch {
    instance = null;
  }
  displayNamesCache.set(cacheKey, instance);
  return instance;
}

/**
 * Resolves a localized country name for a raw 2-letter ISO-3166-1 alpha-2 country code
 * strictly in the presentation layer (ADR 0009), keeping domain ISO codes untouched.
 * Memoized per `locale:iso2` (~250 ISO codes max) so `Intl.DisplayNames.of` runs once per code.
 */
export function resolveLocalizedCountryName(
  countryCode: string | null | undefined,
  locale: SupportedLocale,
): string {
  const iso2 = normalizeIso2CountryCode(countryCode);
  if (!iso2) {
    return countryCode?.trim() ?? '';
  }
  const cacheKey = `${locale}:${iso2}`;
  const cached = localizedCountryNameCache.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }

  let resolvedName = iso2;
  const dn = getRegionDisplayNames(locale);
  if (dn) {
    try {
      const resolved = dn.of(iso2);
      if (resolved && resolved.length > 0 && resolved !== iso2) {
        resolvedName = resolved;
      }
    } catch {
      // Ignore unrecognized ISO region code
    }
  }
  if (resolvedName === iso2) {
    const offline = getOfflineCountryNameMap().get(iso2);
    if (offline) {
      const candidate = locale === 'zh-CN' ? offline.zh : offline.en;
      if (candidate.length > 0) {
        resolvedName = candidate;
      }
    }
  }
  localizedCountryNameCache.set(cacheKey, resolvedName);
  return resolvedName;
}

export function resolveSearchAirportName(
  airport: Pick<SearchableAirportRecord, 'name' | 'localizedNames'>,
  locale: SupportedLocale,
): string {
  return airport.localizedNames?.[locale] ?? airport.name;
}

/**
 * Returns a shared O(1) `id -> airport` lookup map cached via `WeakMap` on the `airports` array
 * reference so multiple mounted `AirportPicker` instances do not each rebuild a 3,436-entry Map.
 */
export function getAirportByIdMap<T extends SearchableAirportRecord>(
  airports: readonly T[],
): ReadonlyMap<string, T> {
  const existing = airportByIdMapCache.get(airports);
  if (existing) {
    return existing as ReadonlyMap<string, T>;
  }
  const map = new Map<string, T>();
  for (const ap of airports) {
    map.set(ap.id, ap);
  }
  airportByIdMapCache.set(airports, map);
  return map;
}

function getPreparedAirportIndex(
  airports: readonly SearchableAirportRecord[],
  locale: SupportedLocale,
): PreparedAirportIndex {
  let byLocale = preparedAirportIndexCache.get(airports);
  if (!byLocale) {
    byLocale = new Map<SupportedLocale, PreparedAirportIndex>();
    preparedAirportIndexCache.set(airports, byLocale);
  }
  const existing = byLocale.get(locale);
  if (existing) {
    return existing;
  }

  const byId = getAirportByIdMap(airports);
  const sorted = [...airports].sort((a, b) => {
    const mphDiff = (b.movementsPerHour ?? 0) - (a.movementsPerHour ?? 0);
    if (mphDiff !== 0) return mphDiff;
    const popDiff = (b.populationCatchment ?? 0) - (a.populationCatchment ?? 0);
    if (popDiff !== 0) return popDiff;
    return a.iataCode.localeCompare(b.iataCode) || a.id.localeCompare(b.id);
  });

  const entriesByHubRank: PreparedAirportEntry[] = new Array<PreparedAirportEntry>(sorted.length);
  for (let i = 0; i < sorted.length; i += 1) {
    const ap = sorted[i];
    if (!ap) continue;
    const countryIso = (ap.country ?? '').toLowerCase();
    entriesByHubRank[i] = {
      airport: ap,
      hubRankIndex: i,
      iata: ap.iataCode.toLowerCase(),
      icao: (ap.icaoCode ?? '').toLowerCase(),
      name: ap.name.toLowerCase(),
      localActive: resolveSearchAirportName(ap, locale).toLowerCase(),
      localEn: (ap.localizedNames?.en ?? '').toLowerCase(),
      localZh: (ap.localizedNames?.['zh-CN'] ?? '').toLowerCase(),
      city: ap.city.toLowerCase(),
      countryIso,
      countryEn: ap.country ? resolveLocalizedCountryName(ap.country, 'en').toLowerCase() : '',
      countryZh: ap.country ? resolveLocalizedCountryName(ap.country, 'zh-CN').toLowerCase() : '',
      region: (ap.region ?? '').toLowerCase(),
      idLower: ap.id.toLowerCase(),
    };
  }

  const index: PreparedAirportIndex = { byId, entriesByHubRank };
  byLocale.set(locale, index);
  return index;
}

export function isAirportOperationalForBase(airport: {
  readonly runwayCount?: number | undefined;
  readonly movementsPerHour?: number | undefined;
  readonly movementsPer15Minutes?: number | undefined;
}): boolean {
  if (airport.runwayCount !== undefined && airport.runwayCount <= 0) {
    return false;
  }
  if (airport.movementsPerHour !== undefined && airport.movementsPerHour <= 0) {
    return false;
  }
  if (airport.movementsPer15Minutes !== undefined && airport.movementsPer15Minutes <= 0) {
    return false;
  }
  return true;
}

export interface SearchAirportsOptions<T extends SearchableAirportRecord> {
  readonly query: string;
  readonly locale: SupportedLocale;
  readonly limit?: number;
  readonly priorityAirportIds?: ReadonlySet<string>;
  readonly excludeIds?: ReadonlySet<string>;
  readonly isEligible?: (airport: T) => boolean;
}

export interface SearchAirportsResult<T extends SearchableAirportRecord> {
  readonly items: readonly T[];
  readonly totalMatched: number;
}

/**
 * Ranks and caps airports by IATA, ICAO, airport name, localized name, city, ISO-2 country code,
 * and localized country name (both en and zh-CN) without mutating domain records.
 * Uses a `WeakMap` pre-indexed catalog per `(airports, locale)` and evaluates `isEligible` at most
 * once per candidate airport (never inside a `.sort()` comparator).
 */
export function searchAirports<T extends SearchableAirportRecord>(
  airports: readonly T[],
  options: SearchAirportsOptions<T>,
): SearchAirportsResult<T> {
  const { query, locale, limit = 40, priorityAirportIds, excludeIds, isEligible } = options;
  const q = query.trim().toLowerCase();
  const index = getPreparedAirportIndex(airports, locale);
  const hasPriority = priorityAirportIds !== undefined && priorityAirportIds.size > 0;

  if (q.length === 0) {
    let excludedInCatalog = 0;
    if (excludeIds && excludeIds.size > 0) {
      for (const exId of excludeIds) {
        if (index.byId.has(exId)) {
          excludedInCatalog += 1;
        }
      }
    }
    const totalMatched = Math.max(0, airports.length - excludedInCatalog);
    if (limit <= 0 || totalMatched === 0) {
      return { items: [], totalMatched };
    }

    // Single linear pass over pre-sorted hubRank entries:
    // bucket0 = eligible + priority
    // bucket1 = eligible + non-priority
    // bucket2 = ineligible + priority
    // bucket3 = ineligible + non-priority
    const bucket0: T[] = [];
    const bucket1: T[] = [];
    const bucket2: T[] = [];
    const bucket3: T[] = [];

    for (const entry of index.entriesByHubRank) {
      const ap = entry.airport as T;
      if (excludeIds?.has(ap.id)) continue;

      const eligible = isEligible ? isEligible(ap) : true;
      const priority = hasPriority ? priorityAirportIds.has(ap.id) : false;

      if (eligible) {
        if (priority) {
          bucket0.push(ap);
          if (bucket0.length >= limit) {
            break;
          }
        } else if (bucket0.length + bucket1.length < limit) {
          bucket1.push(ap);
          if (!hasPriority && bucket1.length >= limit) {
            break;
          }
        }
      } else if (priority) {
        if (bucket0.length + bucket1.length + bucket2.length < limit) {
          bucket2.push(ap);
        }
      } else if (bucket0.length + bucket1.length + bucket2.length + bucket3.length < limit) {
        bucket3.push(ap);
      }
    }

    const combined: T[] = [];
    for (const bucket of [bucket0, bucket1, bucket2, bucket3]) {
      for (const ap of bucket) {
        combined.push(ap);
        if (combined.length >= limit) {
          return { items: combined, totalMatched };
        }
      }
    }
    return { items: combined, totalMatched };
  }

  const scored: {
    readonly airport: T;
    readonly rank: number;
    readonly eligibleRank: number;
    readonly priorityRank: number;
    readonly hubRankIndex: number;
  }[] = [];

  for (const entry of index.entriesByHubRank) {
    const ap = entry.airport as T;
    if (excludeIds?.has(ap.id)) continue;

    let rank = -1;
    if (entry.iata === q) {
      rank = 0;
    } else if (entry.iata.startsWith(q)) {
      rank = 1;
    } else if (entry.icao.length > 0 && (entry.icao === q || entry.icao.startsWith(q))) {
      rank = 2;
    } else if (
      entry.city.startsWith(q) ||
      entry.name.startsWith(q) ||
      entry.localActive.startsWith(q) ||
      (entry.localEn.length > 0 && entry.localEn.startsWith(q)) ||
      (entry.localZh.length > 0 && entry.localZh.startsWith(q))
    ) {
      rank = 3;
    } else if (
      (entry.countryIso.length > 0 && entry.countryIso === q) ||
      (entry.countryEn.length > 0 && entry.countryEn.startsWith(q)) ||
      (entry.countryZh.length > 0 && entry.countryZh.startsWith(q))
    ) {
      rank = 4;
    } else if (
      entry.city.includes(q) ||
      entry.name.includes(q) ||
      entry.localActive.includes(q) ||
      (entry.localEn.length > 0 && entry.localEn.includes(q)) ||
      (entry.localZh.length > 0 && entry.localZh.includes(q)) ||
      entry.iata.includes(q) ||
      (entry.icao.length > 0 && entry.icao.includes(q)) ||
      (entry.countryEn.length > 0 && entry.countryEn.includes(q)) ||
      (entry.countryZh.length > 0 && entry.countryZh.includes(q)) ||
      (entry.region.length > 0 && entry.region.includes(q)) ||
      entry.idLower.includes(q)
    ) {
      rank = 5;
    }

    if (rank >= 0) {
      scored.push({
        airport: ap,
        rank,
        eligibleRank: isEligible ? (isEligible(ap) ? 0 : 1) : 0,
        priorityRank: hasPriority ? (priorityAirportIds.has(ap.id) ? 0 : 1) : 0,
        hubRankIndex: entry.hubRankIndex,
      });
    }
  }

  scored.sort(
    (a, b) =>
      a.rank - b.rank ||
      a.eligibleRank - b.eligibleRank ||
      a.priorityRank - b.priorityRank ||
      a.hubRankIndex - b.hubRankIndex,
  );

  return {
    items: scored.slice(0, limit).map((entry) => entry.airport),
    totalMatched: scored.length,
  };
}
