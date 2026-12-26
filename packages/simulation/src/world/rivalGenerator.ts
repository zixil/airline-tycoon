import {
  AIRLINE_DESIGNATOR_CODE_REGEX,
  asAirlineId,
  compareCodepoint,
  computeGoldenAngleBrandHex,
  computeSeedHueOffsetMicrodeg,
  createSeededRng,
  deriveTwoCharAirlineCodeFromName,
  divRoundHalfAwayFromZero,
  type AirlineId,
  type AirportFixture,
  type AirportId,
} from '@airline-tycoon/shared';
import { RULES_VERSION } from '../clock/index.js';
import { getStaticCatalogOdDemandTable } from '../demand/staticCache.js';
import { validateAirportAircraftCompatibility } from '../fleet/feasibility.js';
import { isqrtBigInt } from '../lut/index.js';
import type { CatalogIndex } from '../network/catalog.js';

export type GlobalMacroRegion = 'NA' | 'EU' | 'EA' | 'SEA_SA_OC' | 'MENA' | 'LATAM_AF';

export const GLOBAL_MACRO_REGIONS: readonly GlobalMacroRegion[] = [
  'NA',
  'EU',
  'EA',
  'SEA_SA_OC',
  'MENA',
  'LATAM_AF',
] as const;

export type RivalHubCapitalTier = 'mega_hub' | 'primary_hub' | 'regional_base';

export interface SeededRivalHubPlacement {
  readonly airportId: AirportId;
  readonly airport: AirportFixture;
  readonly macroRegion: GlobalMacroRegion;
  readonly hubTier: RivalHubCapitalTier;
  readonly startingCashCents: bigint;
  readonly outboundPotentialDemand: bigint;
}

export interface ProceduralRivalIdentity {
  readonly id: AirlineId;
  readonly name: string;
  readonly code: string;
  readonly brandColorHex: string;
  readonly homeAirportId: AirportId;
  readonly macroRegion: GlobalMacroRegion;
  readonly hubTier: RivalHubCapitalTier;
  readonly startingCashCents: bigint;
}

const NA_COUNTRIES = new Set(['US', 'CA', 'MX', 'GL', 'BM', 'PM']);
const EU_COUNTRIES = new Set([
  'GB', 'IE', 'FR', 'DE', 'NL', 'BE', 'LU', 'CH', 'AT', 'IT', 'ES', 'PT', 'AD', 'MC',
  'NO', 'SE', 'FI', 'DK', 'IS', 'FO', 'PL', 'CZ', 'SK', 'HU', 'RO', 'BG', 'GR', 'CY',
  'MT', 'HR', 'SI', 'RS', 'BA', 'ME', 'MK', 'AL', 'XK', 'EE', 'LV', 'LT', 'UA', 'BY', 'MD',
]);
const EA_COUNTRIES = new Set(['CN', 'HK', 'MO', 'TW', 'JP', 'KR', 'KP', 'MN']);
const MENA_COUNTRIES = new Set([
  'TR', 'AE', 'QA', 'SA', 'KW', 'BH', 'OM', 'YE', 'IQ', 'IR', 'IL', 'PS', 'JO', 'LB', 'SY',
  'EG', 'MA', 'DZ', 'TN', 'LY', 'GE', 'AM', 'AZ', 'KZ', 'UZ', 'TM', 'KG', 'TJ',
]);
const SEA_SA_OC_COUNTRIES = new Set([
  'SG', 'MY', 'TH', 'VN', 'ID', 'PH', 'KH', 'LA', 'MM', 'BN', 'TL',
  'IN', 'PK', 'BD', 'LK', 'NP', 'BT', 'MV', 'AF',
  'AU', 'NZ', 'PG', 'FJ', 'NC', 'PF', 'GU', 'MP', 'AS', 'WS', 'VU', 'SB', 'TO', 'PW', 'FM', 'MH', 'KI', 'TV', 'NR', 'CK',
]);

/**
 * Deterministically partitions an airport into one of 6 global continental macro-regions
 * using ISO-3166-1 alpha-2 country codes + integer coordinate bounds (`ADR 0017 §2.1.3`).
 */
export function classifyAirportMacroRegion(airport: AirportFixture): GlobalMacroRegion {
  const cc = airport.country.trim().toUpperCase();
  const lat = airport.latitudeMicrodeg;
  const lon = airport.longitudeMicrodeg;

  if (cc === 'RU') {
    return lon >= 60_000_000 ? 'EA' : 'EU';
  }
  if (NA_COUNTRIES.has(cc)) return 'NA';
  if (EU_COUNTRIES.has(cc)) return 'EU';
  if (EA_COUNTRIES.has(cc)) return 'EA';
  if (MENA_COUNTRIES.has(cc)) return 'MENA';
  if (SEA_SA_OC_COUNTRIES.has(cc)) return 'SEA_SA_OC';
  if (cc.length === 2 && /^[A-Z]{2}$/.test(cc)) {
    // Remaining valid 2-letter ISO codes belong to Latin America / Caribbean or Sub-Saharan Africa
    // unless synthetic test fixtures use placeholder codes with explicit coordinates.
    if (lon < -30_000_000 && lat >= 15_000_000 && cc === 'XX') return 'NA';
    return 'LATAM_AF';
  }

  // Coordinate fallback for synthetic catalog fixtures
  if (lon < -30_000_000) {
    return lat >= 14_000_000 ? 'NA' : 'LATAM_AF';
  }
  if (lon <= 60_000_000) {
    if (lat >= 35_000_000) return 'EU';
    if (lat >= 12_000_000 && lon >= -18_000_000) return 'MENA';
    return 'LATAM_AF';
  }
  return lat >= 22_000_000 && lon >= 100_000_000 ? 'EA' : 'SEA_SA_OC';
}

const LETTERS_ALL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const LETTERS_UNAMBIGUOUS_WITH_DIGIT = 'ABCDEFGHJKLMNPQRSTUVWXYZ'; // Excludes I and O adjacent to digits
const DIGITS_UNAMBIGUOUS = '23456789'; // Excludes 0 and 1

function buildUnambiguousDesignatorPool(): readonly string[] {
  const codes: string[] = [];
  for (let i = 0; i < LETTERS_ALL.length; i += 1) {
    const a = LETTERS_ALL[i] ?? 'A';
    for (let j = 0; j < LETTERS_ALL.length; j += 1) {
      const b = LETTERS_ALL[j] ?? 'A';
      codes.push(`${a}${b}`);
    }
  }
  for (let i = 0; i < LETTERS_UNAMBIGUOUS_WITH_DIGIT.length; i += 1) {
    const ch = LETTERS_UNAMBIGUOUS_WITH_DIGIT[i] ?? 'A';
    for (let d = 0; d < DIGITS_UNAMBIGUOUS.length; d += 1) {
      const dig = DIGITS_UNAMBIGUOUS[d] ?? '2';
      codes.push(`${ch}${dig}`);
      codes.push(`${dig}${ch}`);
    }
  }
  return codes;
}

const UNAMBIGUOUS_IATA_CODE_POOL: readonly string[] = buildUnambiguousDesignatorPool();

const REGION_QUALIFIERS: Readonly<Record<GlobalMacroRegion, readonly string[]>> = Object.freeze({
  NA: [
    'Pacific', 'Atlantic', 'Cascadia', 'Hudson', 'Laurentian', 'Rockies', 'Chesapeake',
    'Great Lakes', 'Sonoran', 'Yukon', 'Columbia', 'Appalachian', 'Sierra', 'Superior',
    'Prairie', 'keystone', 'Frontier', 'Redwood', 'Canyon', 'Glacier', 'Bering', 'Sunbelt',
    'Heartland', 'Tidewater', 'Allegheny', 'Piedmont', 'Ozark', 'Chinook', 'Monterey', 'Acadia',
  ],
  EU: [
    'Nordic', 'Baltic', 'Alpine', 'Iberian', 'Aegean', 'Adriatic', 'Caledonian', 'Danube',
    'Rhine', 'Boreal', 'Celtic', 'Thames', 'Loire', 'Saxon', 'Helvetic', 'Lusitania',
    'Dalmatian', 'Carpathian', 'Jutland', 'Fennic', 'Tyrrhenian', 'Biscay', 'Vistula',
    'Savoie', 'Hanseatic', 'arden', 'Pyrenean', 'Pennine', 'Bothnia', 'Ionian',
  ],
  EA: [
    'Yangtze', 'Bohai', 'East Sea', 'Pearl River', 'Kanto', 'Hokkaido', 'Kansai', 'Chosen',
    'Yellow River', 'Qinling', 'Taihu', 'Minjiang', 'Qiantang', 'Shandong', 'Liaodong',
    'Ryukyu', 'Seto', 'Shinano', 'jeju', 'Han River', 'Taishan', 'Kunlun', 'Songhua',
    'Donghai', 'Nanhai', 'Huashan', 'Tianshan', 'Xijiang', 'Sakura', 'Gobi',
  ],
  SEA_SA_OC: [
    'Archipelago', 'Mekong', 'Malacca', 'Tasman', 'Coral', 'Bengal', 'Deccan', 'Malabar',
    'Sunda', 'Borneo', 'Andaman', 'timor', 'Arafura', 'Southern Cross', 'Outback', 'Waikato',
    'Canterbury', 'Kimberley', 'monsoon', 'Indus', 'Ganges', 'Nilgiri', 'Ceylon', 'Chao Phraya',
    'Luzon', 'Mindanao', 'Sulawesi', 'Java', 'flores', 'Capricorn',
  ],
  MENA: [
    'Anatolian', 'Levantine', 'Bosphorus', 'Caspian', 'Gulf', 'Arabian', 'Red Sea', 'Atlas',
    'Maghreb', 'Sinai', 'Phoenician', 'Euphrates', 'Tigris', 'Zagros', 'Taurus', 'Marmara',
    'Pamir', 'Steppe', 'Oasis', 'Crescent', 'Caravan', 'Nile', 'Qashqai', 'Hejaz',
    'Dhofar', 'Hormuz', 'Samarkand', 'Caucasus', 'Pontic', 'Cyrenaica',
  ],
  LATAM_AF: [
    'Andean', 'Patagonian', 'Amazonia', 'Magellan', 'Pampas', 'Austral', 'Carioca', 'Antilles',
    'Carib', 'Altiplano', 'Orinoco', 'Parana', 'Atacama', 'Cortez', 'Savanna', 'Kilimanjaro',
    'Zambezi', 'Serengeti', 'Kalahari', 'Victoria', 'Rift Valley', 'Sahel', 'Benguela',
    'Agulhas', 'Limpopo', 'Rwenzori', 'Tanganyika', 'Table Bay', 'Gold Coast', 'Horn',
  ],
});

const UNIVERSAL_QUALIFIERS: readonly string[] = [
  'Meridian', 'Horizon', 'Solstice', 'Equinox', 'Zenith', 'Vanguard', 'Aurora', 'Polaris',
  'Summit', 'Crest', 'Compass', 'Beacon', 'Vector', 'Apex', 'Halcyon', 'Sovereign',
  'Sterling', 'stratus', 'Cirrus', 'Nimbus', 'Tradewind', 'Jetstream', 'Skyline', 'Orion',
  'Pegasus', 'Phoenix', 'Falcon', 'Osprey', 'Albatross', 'Condor', 'Mariner', 'Voyager',
];

const AVIATION_NOUNS: readonly string[] = [
  'Airways', 'Air', 'Airlines', 'Lines', 'Express', 'Jet', 'Wings', 'Connect',
  'Aviation', 'Shuttle', 'Skyways', 'Aero', 'Link', 'Flyer', 'Sky', 'Transit',
];

function titleCaseStem(raw: string): string {
  return raw
    .trim()
    .split(/\s+/)
    .filter((p) => p.length > 0)
    .map((p) => `${(p[0] ?? '').toUpperCase()}${p.slice(1)}`)
    .join(' ');
}

function sanitizeCityStem(city: string): string | null {
  // Normalize basic Latin diacritics and extract clean ASCII letters/spaces (`3..18` chars).
  const ascii = city
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Za-z\s-]/g, ' ')
    .replace(/[-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (ascii.length < 3) return null;
  const words = ascii.split(' ').filter((w) => w.length >= 2);
  if (words.length === 0) return null;
  const stem = words.slice(0, 2).join(' ');
  if (stem.length < 3 || stem.length > 18) {
    return words[0] && words[0].length >= 3 && words[0].length <= 18
      ? titleCaseStem(words[0])
      : null;
  }
  return titleCaseStem(stem);
}

/**
 * Computes the maximum co-located home carriers permitted at airport `a` under normal global
 * seeding (`ADR 0017 §2.1.3`): `min(6, max(1, floor(movementsPerHour / 28)))`.
 */
export function computeAirportMaxHomeCarriers(airport: Pick<AirportFixture, 'movementsPerHour'>): number {
  return Math.min(6, Math.max(1, Math.floor(Math.max(0, airport.movementsPerHour) / 28)));
}

/**
 * Deterministically selects `aiCount` (`0..200`) home hub airports and right-sized starter capital
 * in `carrierPositioningMode === 'v1'` worlds (`ADR 0017 §2.1.3`):
 * - Admits `longestRunwayMeters >= 1,400 m` operational airports with viable OD demand (`deg >= 3`)
 *   and at least 1 compatible in-production aircraft model (respecting High-Plateau certification).
 * - Permits multi-carrier co-location (`<= 6` home carriers at Tier-1 mega-hubs, counting the
 *   player's home airport as `1` occupied slot so mega-hub players face realistic domestic rivals).
 * - Stratifies a regional floor across all 6 global macro-regions, then draws via demand- and
 *   slot-capacity-weighted integer roulette with diminishing marginal co-location weight.
 * - Scales AI `startingCashCents` by home-hub catchment & runway tier (`Tier 1`: `1.50..2.10x`,
 *   `Tier 2`: `0.85..1.30x`, `Tier 3`: `0.40..0.70x` clamped above minimum compatible aircraft floor).
 */
interface PrecomputedHubCandidate {
  readonly airport: AirportFixture;
  readonly index: number;
  readonly macroRegion: GlobalMacroRegion;
  readonly outboundDemand: bigint;
  readonly sqrtDemand: bigint;
  readonly degree: number;
  readonly minAircraftPriceCents: bigint;
  readonly hasCompatibleAircraft: boolean;
  readonly baseMaxHomeSlots: number;
}

interface CachedCatalogHubPools {
  readonly strictPool: readonly PrecomputedHubCandidate[];
  readonly relaxedDegPool: readonly PrecomputedHubCandidate[];
  readonly anyOperationalPool: readonly PrecomputedHubCandidate[];
}

const catalogHubPoolsCache = new WeakMap<CatalogIndex, Map<string, CachedCatalogHubPools>>();

function getOrBuildCatalogHubPools(
  catalog: CatalogIndex,
  rulesVersion: string,
): CachedCatalogHubPools {
  let byRules = catalogHubPoolsCache.get(catalog);
  const hit = byRules?.get(rulesVersion);
  if (hit) {
    return hit;
  }

  const staticDemand = getStaticCatalogOdDemandTable(catalog, rulesVersion);
  const A = catalog.airportCount;
  const sortedAirports = catalog.sortedAirports;
  const weeklyMatrix = staticDemand.weeklyDemandMatrix;
  const overflowByCell =
    staticDemand.overflowCells.length > 0
      ? new Map<number, bigint>(staticDemand.overflowCells.map((c) => [c.cellIndex, c.weekly]))
      : null;

  const inProdAircraft = [...catalog.aircraftTypes.values()].filter(
    (ac) => ac.inProduction !== false,
  );
  const candidateAircraft = (
    inProdAircraft.length > 0 ? inProdAircraft : [...catalog.aircraftTypes.values()]
  )
    .map((ac) => ({ ac, price: BigInt(ac.purchasePriceCents) }))
    .sort((a, b) => (a.price !== b.price ? (a.price < b.price ? -1 : 1) : compareCodepoint(a.ac.id, b.ac.id)));

  const strictPool: PrecomputedHubCandidate[] = [];
  const relaxedDegPool: PrecomputedHubCandidate[] = [];
  const anyOperationalPool: PrecomputedHubCandidate[] = [];

  for (let i = 0; i < A; i += 1) {
    const apt = sortedAirports[i];
    if (!apt || apt.runwayCount <= 0 || apt.movementsPerHour <= 0) {
      continue;
    }

    // Aircraft are sorted ascending by price: first compatible aircraft gives exact minPrice!
    let minPrice: bigint | null = null;
    for (let k = 0; k < candidateAircraft.length; k += 1) {
      const entry = candidateAircraft[k];
      if (entry && validateAirportAircraftCompatibility(apt, entry.ac) === null) {
        minPrice = entry.price;
        break;
      }
    }

    // Fast Int32Array row accumulation with BigInt fallback only on overflow sentinels (< 0).
    const rowBase = i * A;
    let rowSumSafe = 0;
    let rowOverflowBig = 0n;
    let degree = 0;
    for (let j = 0; j < A; j += 1) {
      if (i === j) continue;
      const cellIdx = rowBase + j;
      const raw = weeklyMatrix[cellIdx] ?? 0;
      if (raw > 0) {
        rowSumSafe += raw;
        degree += 1;
        if (rowSumSafe > 4_000_000_000_000) {
          rowOverflowBig += BigInt(rowSumSafe);
          rowSumSafe = 0;
        }
      } else if (raw < 0) {
        const ov = overflowByCell?.get(cellIdx) ?? staticDemand.getPairDemandByIndex(i, j);
        if (ov > 0n) {
          rowOverflowBig += ov;
          degree += 1;
        }
      }
    }
    const outboundDemand = rowOverflowBig + BigInt(rowSumSafe);

    const info: PrecomputedHubCandidate = {
      airport: apt,
      index: i,
      macroRegion: classifyAirportMacroRegion(apt),
      outboundDemand,
      sqrtDemand: outboundDemand > 0n ? isqrtBigInt(outboundDemand) : 1n,
      degree,
      minAircraftPriceCents: minPrice ?? 0n,
      hasCompatibleAircraft: minPrice !== null,
      baseMaxHomeSlots: computeAirportMaxHomeCarriers(apt),
    };

    anyOperationalPool.push(info);
    if (
      apt.movementsPer15Minutes > 0 &&
      apt.longestRunwayMeters >= 1_400 &&
      outboundDemand > 0n &&
      minPrice !== null
    ) {
      relaxedDegPool.push(info);
      if (degree >= 3) {
        strictPool.push(info);
      }
    }
  }

  const built: CachedCatalogHubPools = {
    strictPool,
    relaxedDegPool,
    anyOperationalPool,
  };
  if (!byRules) {
    byRules = new Map<string, CachedCatalogHubPools>();
    catalogHubPoolsCache.set(catalog, byRules);
  }
  byRules.set(rulesVersion, built);
  return built;
}

export function selectGlobalRivalHubsAndCapital(params: {
  readonly seed: string;
  readonly aiCount: number;
  readonly playerHomeAirportId: AirportId;
  readonly baseStartingCashCents: bigint;
  readonly catalog: CatalogIndex;
  readonly rulesVersion?: string;
}): readonly SeededRivalHubPlacement[] {
  const count = Math.max(0, Math.trunc(params.aiCount));
  if (count === 0) {
    return [];
  }

  const { catalog, playerHomeAirportId, baseStartingCashCents } = params;
  const rulesVersion = params.rulesVersion ?? RULES_VERSION;
  const cachedPools = getOrBuildCatalogHubPools(catalog, rulesVersion);

  interface CandidateHubInfo extends PrecomputedHubCandidate {
    maxHomeSlots: number;
  }

  const sourcePool =
    cachedPools.strictPool.length >= Math.min(count, 6) && cachedPools.strictPool.length > 0
      ? cachedPools.strictPool
      : cachedPools.relaxedDegPool.length > 0
        ? cachedPools.relaxedDegPool
        : cachedPools.anyOperationalPool;

  const pool: CandidateHubInfo[] = sourcePool.map((item) => ({
    ...item,
    maxHomeSlots: item.baseMaxHomeSlots,
  }));

  if (pool.length === 0) {
    return [];
  }

  const assignedById = new Map<AirportId, number>();
  assignedById.set(playerHomeAirportId, 1);

  const countRemainingSlots = (): number => {
    let rem = 0;
    for (const item of pool) {
      const used = assignedById.get(item.airport.id) ?? 0;
      if (item.maxHomeSlots > used) {
        rem += item.maxHomeSlots - used;
      }
    }
    return rem;
  };

  // Small-catalog fallback (`ADR 0017 §2.1.3 #2`): relax co-location cap if requested count exceeds base slots.
  if (countRemainingSlots() < count) {
    for (const item of pool) {
      item.maxHomeSlots = Math.max(
        item.maxHomeSlots,
        Math.max(1, Math.floor(item.airport.movementsPerHour / 10)),
      );
    }
  }
  if (countRemainingSlots() < count) {
    const minPerAirport = Math.ceil((count + 2) / pool.length) + 1;
    for (const item of pool) {
      item.maxHomeSlots = Math.max(item.maxHomeSlots, minPerAirport);
    }
  }

  // Demand thresholds for Tier-1 / Tier-2 / Tier-3 starter capital classification
  const sortedDemandsDesc = pool
    .map((p) => p.outboundDemand)
    .sort((a, b) => (a === b ? 0 : a > b ? -1 : 1));
  const top60Idx = Math.min(
    sortedDemandsDesc.length - 1,
    pool.length >= 120 ? 59 : Math.max(0, Math.floor(pool.length * 0.2) - 1),
  );
  const top60DemandFloor = sortedDemandsDesc[top60Idx] ?? 0n;
  const medianDemand =
    sortedDemandsDesc[Math.floor(sortedDemandsDesc.length * 0.5)] ?? 0n;

  const computeWeight = (item: CandidateHubInfo): number => {
    const used = assignedById.get(item.airport.id) ?? 0;
    if (used >= item.maxHomeSlots) return 0;
    // W(a) = clamp(floor(sqrt(D(a)) * (movementsPerHour / 60) / (1 + 0.65 * c_assigned)), 1, 1_000_000)
    const numer = item.sqrtDemand * BigInt(Math.max(1, item.airport.movementsPerHour)) * 100n;
    const denom = 60n * (100n + 65n * BigInt(used));
    const raw = Number(numer / denom);
    return Math.max(1, Math.min(1_000_000, raw));
  };

  const rng = createSeededRng(`${params.seed}:v1-global-hubs`);

  const drawWeightedFromSubset = (subset: readonly CandidateHubInfo[]): CandidateHubInfo | null => {
    let totalWeight = 0;
    const weights: number[] = new Array<number>(subset.length);
    for (let i = 0; i < subset.length; i += 1) {
      const candidate = subset[i];
      const w = candidate ? computeWeight(candidate) : 0;
      weights[i] = w;
      totalWeight += w;
    }
    if (totalWeight <= 0) return null;
    const target = rng.nextInt(0, totalWeight - 1);
    let acc = 0;
    for (let i = 0; i < subset.length; i += 1) {
      acc += weights[i] ?? 0;
      if (target < acc) {
        return subset[i] ?? null;
      }
    }
    for (let i = subset.length - 1; i >= 0; i -= 1) {
      if ((weights[i] ?? 0) > 0) {
        return subset[i] ?? null;
      }
    }
    return null;
  };

  const chosenHubs: CandidateHubInfo[] = [];

  // Phase 1: Guaranteed continental macro-region floor across every non-empty macro-region
  const byRegion = new Map<GlobalMacroRegion, CandidateHubInfo[]>();
  for (const reg of GLOBAL_MACRO_REGIONS) {
    const items = pool.filter(
      (item) => item.macroRegion === reg && (assignedById.get(item.airport.id) ?? 0) < item.maxHomeSlots,
    );
    if (items.length > 0) {
      byRegion.set(reg, items);
    }
  }

  const activeRegions = [...byRegion.keys()];
  if (activeRegions.length > 0 && count >= activeRegions.length) {
    const floorPerRegion = Math.max(
      1,
      Math.min(5, Math.floor(count / (activeRegions.length * 3))),
    );
    for (let pass = 0; pass < floorPerRegion && chosenHubs.length < count; pass += 1) {
      for (const reg of activeRegions) {
        if (chosenHubs.length >= count) break;
        const regList = byRegion.get(reg);
        if (!regList) continue;
        const picked = drawWeightedFromSubset(regList);
        if (picked) {
          chosenHubs.push(picked);
          assignedById.set(picked.airport.id, (assignedById.get(picked.airport.id) ?? 0) + 1);
        }
      }
    }
  }

  // Phase 2: Global demand- & slot-weighted roulette selection with diminishing co-location weight
  while (chosenHubs.length < count) {
    const picked = drawWeightedFromSubset(pool);
    if (!picked) {
      // Defensive fallback if all weights hit 0
      const fallback = pool[chosenHubs.length % pool.length];
      if (!fallback) break;
      chosenHubs.push(fallback);
    } else {
      chosenHubs.push(picked);
      assignedById.set(picked.airport.id, (assignedById.get(picked.airport.id) ?? 0) + 1);
    }
  }

  // Shuffle assignment order deterministically so AIRLINE_AI_1..N span continents evenly
  const orderedHubs = rng.shuffle(chosenHubs);
  const capitalQuantum = 10_000_000n; // $100,000 rounding quantum

  return orderedHubs.map((hub): SeededRivalHubPlacement => {
    let hubTier: RivalHubCapitalTier;
    let multBps: number;

    if (
      hub.airport.longestRunwayMeters >= 3_000 &&
      hub.outboundDemand >= top60DemandFloor &&
      hub.outboundDemand > 0n
    ) {
      hubTier = 'mega_hub';
      multBps = 15_000 + rng.nextInt(0, 12) * 500; // 1.50x .. 2.10x
    } else if (
      hub.airport.longestRunwayMeters >= 2_200 &&
      hub.outboundDemand >= medianDemand
    ) {
      hubTier = 'primary_hub';
      multBps = 8_500 + rng.nextInt(0, 9) * 500; // 0.85x .. 1.30x
    } else {
      hubTier = 'regional_base';
      multBps = 4_000 + rng.nextInt(0, 6) * 500; // 0.40x .. 0.70x
    }

    const rawScaled = divRoundHalfAwayFromZero(baseStartingCashCents * BigInt(multBps), 10_000n);
    const quantized =
      baseStartingCashCents >= capitalQuantum * 10n
        ? divRoundHalfAwayFromZero(rawScaled, capitalQuantum) * capitalQuantum
        : rawScaled;

    // Ensure every seeded carrier can purchase at least 1 compatible starter aircraft + working reserve
    let minViableForCatalog = 0n;
    if (hub.minAircraftPriceCents > 0n) {
      const planeWithReserve = divRoundHalfAwayFromZero(hub.minAircraftPriceCents * 160n, 100n);
      minViableForCatalog =
        planeWithReserve < baseStartingCashCents ? planeWithReserve : baseStartingCashCents;
    }

    const startingCashCents =
      quantized >= minViableForCatalog
        ? quantized > 0n
          ? quantized
          : baseStartingCashCents
        : minViableForCatalog > 0n
          ? minViableForCatalog
          : baseStartingCashCents;

    return {
      airportId: hub.airport.id,
      airport: hub.airport,
      macroRegion: hub.macroRegion,
      hubTier,
      startingCashCents,
      outboundPotentialDemand: hub.outboundDemand,
    };
  });
}

function extractNaturalCodeCandidates(carrierName: string): readonly string[] {
  const words = carrierName
    .toUpperCase()
    .split(/\s+/)
    .map((w) => w.replace(/[^A-Z]/g, ''))
    .filter((w) => w.length > 0);
  const candidates: string[] = [];
  const push = (c: string): void => {
    if (c.length === 2 && AIRLINE_DESIGNATOR_CODE_REGEX.test(c) && !candidates.includes(c)) {
      candidates.push(c);
    }
  };
  const w0 = words[0] ?? '';
  const w1 = words[1] ?? '';
  if (w0.length >= 1 && w1.length >= 1) {
    push(`${w0.slice(0, 1)}${w1.slice(0, 1)}`);
  }
  if (w0.length >= 2) {
    push(w0.slice(0, 2));
  }
  if (w0.length >= 3) {
    push(`${w0.slice(0, 1)}${w0.slice(2, 3)}`);
  }
  if (w0.length >= 1) {
    const ch = w0[0] ?? 'A';
    if (LETTERS_UNAMBIGUOUS_WITH_DIGIT.includes(ch)) {
      for (let d = 0; d < DIGITS_UNAMBIGUOUS.length; d += 1) {
        const dig = DIGITS_UNAMBIGUOUS[d] ?? '2';
        push(`${ch}${dig}`);
        push(`${dig}${ch}`);
      }
    }
  }
  return candidates;
}

/**
 * Generates `placements.length` (`0..200+`) deterministic, 100% collision-free AI carrier identities:
 * - Stable IDs `AIRLINE_AI_1 .. AIRLINE_AI_N`
 * - Region-aware aviation names (zero hardcoded `"LCC"` / `"Full-Service"` strategy tags)
 * - Unambiguous 2-character `[A-Z0-9]{2}` IATA-style designators avoiding `playerAirlineCode`
 * - Accessible Graphite-Dark golden-angle perceptual hex colors (`ADR 0017 §2.1.2`).
 */
export function generateProceduralRivalIdentities(params: {
  readonly seed: string;
  readonly placements: readonly SeededRivalHubPlacement[];
  readonly playerAirlineName: string;
  readonly playerAirlineCode?: string;
}): readonly ProceduralRivalIdentity[] {
  const { placements } = params;
  if (placements.length === 0) {
    return [];
  }

  const rng = createSeededRng(`${params.seed}:v1-rival-identities`);
  const seedHueOffset = computeSeedHueOffsetMicrodeg(params.seed);

  const usedNamesLower = new Set<string>([params.playerAirlineName.trim().toLowerCase()]);
  const playerCode = deriveTwoCharAirlineCodeFromName(
    params.playerAirlineName,
    params.playerAirlineCode,
  );
  const usedCodes = new Set<string>([playerCode]);
  const shuffledFallbackCodes = rng.shuffle(UNAMBIGUOUS_IATA_CODE_POOL);
  const availablePoolSet = new Set<string>(UNAMBIGUOUS_IATA_CODE_POOL);
  let fallbackCursor = 0;

  const results: ProceduralRivalIdentity[] = [];

  for (let idx = 0; idx < placements.length; idx += 1) {
    const placement = placements[idx];
    if (!placement) continue;

    const id = asAirlineId(`AIRLINE_AI_${String(idx + 1)}`);
    const regionPool = REGION_QUALIFIERS[placement.macroRegion];
    const cityStem = sanitizeCityStem(placement.airport.city);

    let chosenName = '';
    // Try natural city-anchored or region-anchored aviation names without collision
    for (let attempt = 0; attempt < 96; attempt += 1) {
      const useCity = cityStem !== null && attempt < 6 && rng.nextInt(0, 99) < 34;
      const useUniversal = !useCity && (attempt >= 28 || rng.nextInt(0, 99) < 22);
      const rawQual = useCity
        ? cityStem
        : useUniversal
          ? (UNIVERSAL_QUALIFIERS[rng.nextInt(0, UNIVERSAL_QUALIFIERS.length - 1)] ?? 'Meridian')
          : (regionPool[rng.nextInt(0, regionPool.length - 1)] ?? 'Pacific');
      const qual = titleCaseStem(rawQual);
      const noun = AVIATION_NOUNS[rng.nextInt(0, AVIATION_NOUNS.length - 1)] ?? 'Airways';
      const candidate = `${qual} ${noun}`.trim();
      const lower = candidate.toLowerCase();
      if (!usedNamesLower.has(lower)) {
        chosenName = candidate;
        usedNamesLower.add(lower);
        break;
      }
    }

    if (!chosenName) {
      // Deterministic multi-word fallback guaranteed unique for any N <= 10,000
      for (let seq = 0; seq < 10_000; seq += 1) {
        const q1 = titleCaseStem(
          regionPool[(idx + seq) % regionPool.length] ?? 'Meridian',
        );
        const q2 = titleCaseStem(
          UNIVERSAL_QUALIFIERS[(idx * 7 + seq) % UNIVERSAL_QUALIFIERS.length] ?? 'Horizon',
        );
        const noun = AVIATION_NOUNS[(idx * 3 + seq) % AVIATION_NOUNS.length] ?? 'Airways';
        const candidate = `${q1} ${q2} ${noun}`;
        const lower = candidate.toLowerCase();
        if (!usedNamesLower.has(lower)) {
          chosenName = candidate;
          usedNamesLower.add(lower);
          break;
        }
      }
    }

    // Select unambiguous 2-character `[A-Z0-9]{2}` IATA designator (`~22%` realistic alphanumeric like B6/U2/9W/6E)
    const naturalCandidates = extractNaturalCodeCandidates(chosenName);
    const preferAlphanumeric = rng.nextInt(0, 99) < 22;
    const orderedNaturals = preferAlphanumeric
      ? [
          ...naturalCandidates.filter((c) => /[2-9]/.test(c)),
          ...naturalCandidates.filter((c) => !/[2-9]/.test(c)),
        ]
      : naturalCandidates;

    let chosenCode = '';
    for (const cand of orderedNaturals) {
      if (availablePoolSet.has(cand) && !usedCodes.has(cand)) {
        chosenCode = cand;
        usedCodes.add(cand);
        break;
      }
    }

    if (!chosenCode) {
      while (fallbackCursor < shuffledFallbackCodes.length) {
        const cand = shuffledFallbackCodes[fallbackCursor] ?? '';
        fallbackCursor += 1;
        if (cand && !usedCodes.has(cand)) {
          chosenCode = cand;
          usedCodes.add(cand);
          break;
        }
      }
    }

    if (!chosenCode) {
      throw new Error(`Exhausted 2-character designator pool at carrier index ${String(idx)}`);
    }

    const brandColorHex = computeGoldenAngleBrandHex(idx + 1, seedHueOffset);

    results.push({
      id,
      name: chosenName,
      code: chosenCode,
      brandColorHex,
      homeAirportId: placement.airportId,
      macroRegion: placement.macroRegion,
      hubTier: placement.hubTier,
      startingCashCents: placement.startingCashCents,
    });
  }

  return results;
}
