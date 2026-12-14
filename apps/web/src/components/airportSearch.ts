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

let cachedOfflineCountryNames: ReadonlyMap<string, CountryNameEntry> | null = null;
const displayNamesCache = new Map<string, Intl.DisplayNames | null>();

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
 */
export function resolveLocalizedCountryName(
  countryCode: string | null | undefined,
  locale: SupportedLocale,
): string {
  const iso2 = normalizeIso2CountryCode(countryCode);
  if (!iso2) {
    return countryCode?.trim() ?? '';
  }
  const dn = getRegionDisplayNames(locale);
  if (dn) {
    try {
      const resolved = dn.of(iso2);
      if (resolved && resolved.length > 0 && resolved !== iso2) {
        return resolved;
      }
    } catch {
      // Ignore unrecognized ISO region code
    }
  }
  const offline = getOfflineCountryNameMap().get(iso2);
  if (offline) {
    const candidate = locale === 'zh-CN' ? offline.zh : offline.en;
    if (candidate.length > 0) {
      return candidate;
    }
  }
  return iso2;
}

export function resolveSearchAirportName(
  airport: Pick<SearchableAirportRecord, 'name' | 'localizedNames'>,
  locale: SupportedLocale,
): string {
  return airport.localizedNames?.[locale] ?? airport.name;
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
  readonly isEligible?: (airport: T) => boolean;
}

export interface SearchAirportsResult<T extends SearchableAirportRecord> {
  readonly items: readonly T[];
  readonly totalMatched: number;
}

/**
 * Ranks and caps airports by IATA, ICAO, airport name, localized name, city, ISO-2 country code,
 * and localized country name (both en and zh-CN) without mutating domain records.
 */
export function searchAirports<T extends SearchableAirportRecord>(
  airports: readonly T[],
  options: SearchAirportsOptions<T>,
): SearchAirportsResult<T> {
  const { query, locale, limit = 40, priorityAirportIds, isEligible } = options;
  const q = query.trim().toLowerCase();

  if (q.length === 0) {
    const sorted = [...airports].sort((a, b) => {
      if (isEligible) {
        const ea = isEligible(a) ? 0 : 1;
        const eb = isEligible(b) ? 0 : 1;
        if (ea !== eb) return ea - eb;
      }
      if (priorityAirportIds) {
        const pa = priorityAirportIds.has(a.id) ? 0 : 1;
        const pb = priorityAirportIds.has(b.id) ? 0 : 1;
        if (pa !== pb) return pa - pb;
      }
      const mphDiff = (b.movementsPerHour ?? 0) - (a.movementsPerHour ?? 0);
      if (mphDiff !== 0) return mphDiff;
      const popDiff = (b.populationCatchment ?? 0) - (a.populationCatchment ?? 0);
      if (popDiff !== 0) return popDiff;
      return a.iataCode.localeCompare(b.iataCode) || a.id.localeCompare(b.id);
    });
    return {
      items: sorted.slice(0, limit),
      totalMatched: sorted.length,
    };
  }

  const scored: { readonly airport: T; readonly rank: number; readonly eligibleRank: number }[] = [];

  for (const ap of airports) {
    const iata = ap.iataCode.toLowerCase();
    const icao = (ap.icaoCode ?? '').toLowerCase();
    const name = ap.name.toLowerCase();
    const localActive = resolveSearchAirportName(ap, locale).toLowerCase();
    const localEn = (ap.localizedNames?.en ?? '').toLowerCase();
    const localZh = (ap.localizedNames?.['zh-CN'] ?? '').toLowerCase();
    const city = ap.city.toLowerCase();
    const countryIso = (ap.country ?? '').toLowerCase();
    const countryEn = ap.country ? resolveLocalizedCountryName(ap.country, 'en').toLowerCase() : '';
    const countryZh = ap.country
      ? resolveLocalizedCountryName(ap.country, 'zh-CN').toLowerCase()
      : '';
    const region = (ap.region ?? '').toLowerCase();
    const idLower = ap.id.toLowerCase();

    let rank = -1;
    if (iata === q) {
      rank = 0;
    } else if (iata.startsWith(q)) {
      rank = 1;
    } else if (icao.length > 0 && (icao === q || icao.startsWith(q))) {
      rank = 2;
    } else if (
      city.startsWith(q) ||
      name.startsWith(q) ||
      localActive.startsWith(q) ||
      (localEn.length > 0 && localEn.startsWith(q)) ||
      (localZh.length > 0 && localZh.startsWith(q))
    ) {
      rank = 3;
    } else if (
      (countryIso.length > 0 && countryIso === q) ||
      (countryEn.length > 0 && countryEn.startsWith(q)) ||
      (countryZh.length > 0 && countryZh.startsWith(q))
    ) {
      rank = 4;
    } else if (
      city.includes(q) ||
      name.includes(q) ||
      localActive.includes(q) ||
      (localEn.length > 0 && localEn.includes(q)) ||
      (localZh.length > 0 && localZh.includes(q)) ||
      iata.includes(q) ||
      (icao.length > 0 && icao.includes(q)) ||
      (countryEn.length > 0 && countryEn.includes(q)) ||
      (countryZh.length > 0 && countryZh.includes(q)) ||
      (region.length > 0 && region.includes(q)) ||
      idLower.includes(q)
    ) {
      rank = 5;
    }

    if (rank >= 0) {
      scored.push({
        airport: ap,
        rank,
        eligibleRank: isEligible ? (isEligible(ap) ? 0 : 1) : 0,
      });
    }
  }

  scored.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    if (a.eligibleRank !== b.eligibleRank) return a.eligibleRank - b.eligibleRank;
    if (priorityAirportIds) {
      const pa = priorityAirportIds.has(a.airport.id) ? 0 : 1;
      const pb = priorityAirportIds.has(b.airport.id) ? 0 : 1;
      if (pa !== pb) return pa - pb;
    }
    const mphDiff = (b.airport.movementsPerHour ?? 0) - (a.airport.movementsPerHour ?? 0);
    if (mphDiff !== 0) return mphDiff;
    const popDiff = (b.airport.populationCatchment ?? 0) - (a.airport.populationCatchment ?? 0);
    if (popDiff !== 0) return popDiff;
    return a.airport.iataCode.localeCompare(b.airport.iataCode) || a.airport.id.localeCompare(b.airport.id);
  });

  return {
    items: scored.slice(0, limit).map((entry) => entry.airport),
    totalMatched: scored.length,
  };
}
