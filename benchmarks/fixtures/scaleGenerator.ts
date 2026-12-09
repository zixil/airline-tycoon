import {
  MINUTES_PER_DAY,
  MINUTES_PER_WEEK,
  asAircraftId,
  asAircraftTypeId,
  asAirlineId,
  asAirportId,
  asCatalogId,
  asPartnershipId,
  asRevisionId,
  asRotationId,
  asServiceId,
  asSimMinute,
  asThroughServiceId,
  asWorldId,
  compareCodepoint,
  createSeededRng,
  floorMod,
  type AircraftId,
  type AircraftTypeFixture,
  type AirlineId,
  type AirportFixture,
  type AirportId,
  type CatalogBundle,
  type RotationLegTemplate,
  type RotationTemplate,
  type ScheduleRevision,
  type SeededRng,
  type ServiceId,
} from '@airline-tycoon/shared';
import {
  MAX_THROUGH_DETOUR_DENOMINATOR,
  MAX_THROUGH_DETOUR_NUMERATOR,
  MAX_THROUGH_DWELL_MINUTES,
  SLOT_WINDOW_15_MINUTES,
  SLOT_WINDOW_60_MINUTES,
  computeLegBlockMinutes,
  computeReferenceFareCents,
  createCatalogIndex,
  createInitialWorldState,
  estimateAirportRunwayCapacity,
  postAircraftPurchase,
  refreshMaterializedOccurrences,
  validatePhysicalLegFeasibility,
  validateWorldStateInvariants,
  type AircraftScheduleState,
  type AircraftState,
  type AirlineState,
  type CatalogIndex,
  type CommercialServiceState,
  type InitialAirlineSeed,
  type PartnershipState,
  type SimulationLedgerEntry,
  type ThroughServiceState,
  type WorldState,
} from '@airline-tycoon/simulation';

export type ScaleBenchmarkTierId = 'S' | 'M' | 'L';

export interface ScaleBenchmarkTierSpec {
  readonly tier: ScaleBenchmarkTierId;
  readonly airportCount: number;
  readonly airlineCount: number;
  readonly targetDirectedServices: number;
  readonly basesPerAirline: number;
}

export const SCALE_BENCHMARK_TIERS: Readonly<Record<ScaleBenchmarkTierId, ScaleBenchmarkTierSpec>> = {
  S: {
    tier: 'S',
    airportCount: 100,
    airlineCount: 6,
    targetDirectedServices: 500,
    basesPerAirline: 2,
  },
  M: {
    tier: 'M',
    airportCount: 1_000,
    airlineCount: 30,
    targetDirectedServices: 5_000,
    basesPerAirline: 3,
  },
  L: {
    tier: 'L',
    airportCount: 3_000,
    airlineCount: 100,
    targetDirectedServices: 30_000,
    basesPerAirline: 3,
  },
};

interface SyntheticRegionBand {
  readonly code: string;
  readonly countryPrefix: string;
  readonly minLatMicrodeg: number;
  readonly maxLatMicrodeg: number;
  readonly minLonMicrodeg: number;
  readonly maxLonMicrodeg: number;
  readonly halfHourUtcChancePct: number;
}

const SYNTHETIC_REGION_BANDS: readonly SyntheticRegionBand[] = [
  {
    code: 'NA',
    countryPrefix: 'Northland',
    minLatMicrodeg: 25_000_000,
    maxLatMicrodeg: 53_000_000,
    minLonMicrodeg: -124_000_000,
    maxLonMicrodeg: -70_000_000,
    halfHourUtcChancePct: 4,
  },
  {
    code: 'EU',
    countryPrefix: 'Europia',
    minLatMicrodeg: 36_500_000,
    maxLatMicrodeg: 60_500_000,
    minLonMicrodeg: -9_000_000,
    maxLonMicrodeg: 32_000_000,
    halfHourUtcChancePct: 0,
  },
  {
    code: 'APAC',
    countryPrefix: 'Asiana',
    minLatMicrodeg: 2_000_000,
    maxLatMicrodeg: 44_000_000,
    minLonMicrodeg: 73_000_000,
    maxLonMicrodeg: 142_000_000,
    halfHourUtcChancePct: 18,
  },
  {
    code: 'LATAM',
    countryPrefix: 'Australis',
    minLatMicrodeg: -35_000_000,
    maxLatMicrodeg: 19_000_000,
    minLonMicrodeg: -80_000_000,
    maxLonMicrodeg: -36_000_000,
    halfHourUtcChancePct: 0,
  },
  {
    code: 'MEA',
    countryPrefix: 'Levantia',
    minLatMicrodeg: -26_000_000,
    maxLatMicrodeg: 34_000_000,
    minLonMicrodeg: 15_000_000,
    maxLonMicrodeg: 58_000_000,
    halfHourUtcChancePct: 8,
  },
  {
    code: 'OC',
    countryPrefix: 'Oceania',
    minLatMicrodeg: -43_000_000,
    maxLatMicrodeg: -12_000_000,
    minLonMicrodeg: 115_000_000,
    maxLonMicrodeg: 176_000_000,
    halfHourUtcChancePct: 15,
  },
];

const SYNTHETIC_AIRCRAFT_TYPES: readonly AircraftTypeFixture[] = [
  {
    id: asAircraftTypeId('AC_TP_50'),
    modelCode: 'SYN-T50',
    manufacturer: 'AeroSynth',
    name: 'Commuter Prop 50',
    economySeats: 50,
    rangeMeters: 1_400_000,
    cruiseKmh: 510,
    turnaroundMinutes: 20,
    fuelBurnKgPerKmMilli: 1_400,
    fixedFuelKgMilli: 110_000,
    maintenanceCentsPerBlockHour: 72_000,
    crewCentsPerBlockHour: 56_000,
    purchasePriceCents: '1600000000',
    minRunwayLengthMeters: 1_250,
  },
  {
    id: asAircraftTypeId('AC_TP_78'),
    modelCode: 'SYN-T78',
    manufacturer: 'AeroSynth',
    name: 'Regional Prop 78',
    economySeats: 78,
    rangeMeters: 1_900_000,
    cruiseKmh: 550,
    turnaroundMinutes: 25,
    fuelBurnKgPerKmMilli: 1_750,
    fixedFuelKgMilli: 145_000,
    maintenanceCentsPerBlockHour: 94_000,
    crewCentsPerBlockHour: 70_000,
    purchasePriceCents: '2350000000',
    minRunwayLengthMeters: 1_450,
  },
  {
    id: asAircraftTypeId('AC_RJ_90'),
    modelCode: 'SYN-R90',
    manufacturer: 'AeroSynth',
    name: 'Regional Jet 90',
    economySeats: 96,
    rangeMeters: 3_400_000,
    cruiseKmh: 810,
    turnaroundMinutes: 30,
    fuelBurnKgPerKmMilli: 2_150,
    fixedFuelKgMilli: 220_000,
    maintenanceCentsPerBlockHour: 132_000,
    crewCentsPerBlockHour: 98_000,
    purchasePriceCents: '3400000000',
    minRunwayLengthMeters: 1_650,
  },
  {
    id: asAircraftTypeId('AC_NB_130'),
    modelCode: 'SYN-N130',
    manufacturer: 'AeroSynth',
    name: 'Compact Narrowbody 132',
    economySeats: 132,
    rangeMeters: 5_200_000,
    cruiseKmh: 830,
    turnaroundMinutes: 35,
    fuelBurnKgPerKmMilli: 2_350,
    fixedFuelKgMilli: 270_000,
    maintenanceCentsPerBlockHour: 158_000,
    crewCentsPerBlockHour: 118_000,
    purchasePriceCents: '4400000000',
    minRunwayLengthMeters: 1_850,
  },
  {
    id: asAircraftTypeId('AC_NB_180'),
    modelCode: 'SYN-N180',
    manufacturer: 'AeroSynth',
    name: 'Narrowbody 180',
    economySeats: 180,
    rangeMeters: 6_100_000,
    cruiseKmh: 840,
    turnaroundMinutes: 40,
    fuelBurnKgPerKmMilli: 2_650,
    fixedFuelKgMilli: 320_000,
    maintenanceCentsPerBlockHour: 185_000,
    crewCentsPerBlockHour: 135_000,
    purchasePriceCents: '5200000000',
    minRunwayLengthMeters: 2_050,
  },
  {
    id: asAircraftTypeId('AC_NB_220LR'),
    modelCode: 'SYN-N220LR',
    manufacturer: 'AeroSynth',
    name: 'Narrowbody 220 Long Range',
    economySeats: 220,
    rangeMeters: 8_400_000,
    cruiseKmh: 855,
    turnaroundMinutes: 45,
    fuelBurnKgPerKmMilli: 2_900,
    fixedFuelKgMilli: 365_000,
    maintenanceCentsPerBlockHour: 215_000,
    crewCentsPerBlockHour: 155_000,
    purchasePriceCents: '6800000000',
    minRunwayLengthMeters: 2_350,
  },
  {
    id: asAircraftTypeId('AC_WB_260'),
    modelCode: 'SYN-W260',
    manufacturer: 'Continental',
    name: 'Midsize Widebody 260',
    economySeats: 260,
    rangeMeters: 11_500_000,
    cruiseKmh: 885,
    turnaroundMinutes: 60,
    fuelBurnKgPerKmMilli: 4_450,
    fixedFuelKgMilli: 580_000,
    maintenanceCentsPerBlockHour: 330_000,
    crewCentsPerBlockHour: 215_000,
    purchasePriceCents: '10800000000',
    minRunwayLengthMeters: 2_650,
  },
  {
    id: asAircraftTypeId('AC_WB_320'),
    modelCode: 'SYN-W320',
    manufacturer: 'Continental',
    name: 'Long-Haul Widebody 320',
    economySeats: 320,
    rangeMeters: 13_800_000,
    cruiseKmh: 900,
    turnaroundMinutes: 70,
    fuelBurnKgPerKmMilli: 5_300,
    fixedFuelKgMilli: 710_000,
    maintenanceCentsPerBlockHour: 395_000,
    crewCentsPerBlockHour: 250_000,
    purchasePriceCents: '13800000000',
    minRunwayLengthMeters: 2_850,
  },
  {
    id: asAircraftTypeId('AC_WB_380ULR'),
    modelCode: 'SYN-W380ULR',
    manufacturer: 'Continental',
    name: 'Ultra Long Range 380',
    economySeats: 380,
    rangeMeters: 15_800_000,
    cruiseKmh: 910,
    turnaroundMinutes: 80,
    fuelBurnKgPerKmMilli: 6_150,
    fixedFuelKgMilli: 840_000,
    maintenanceCentsPerBlockHour: 465_000,
    crewCentsPerBlockHour: 285_000,
    purchasePriceCents: '16500000000',
    minRunwayLengthMeters: 3_050,
  },
  {
    id: asAircraftTypeId('AC_VL_460'),
    modelCode: 'SYN-V460',
    manufacturer: 'Continental',
    name: 'Flagship Double-Deck 460',
    economySeats: 460,
    rangeMeters: 14_500_000,
    cruiseKmh: 905,
    turnaroundMinutes: 90,
    fuelBurnKgPerKmMilli: 7_800,
    fixedFuelKgMilli: 1_050_000,
    maintenanceCentsPerBlockHour: 580_000,
    crewCentsPerBlockHour: 340_000,
    purchasePriceCents: '21000000000',
    minRunwayLengthMeters: 3_300,
  },
];

const CODE36 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

function formatCode3(index: number): string {
  const c2 = index % 36;
  const q1 = Math.floor(index / 36);
  const c1 = q1 % 36;
  const c0 = Math.floor(q1 / 36) % 26;
  return `${CODE36[c0] ?? 'A'}${CODE36[c1] ?? 'A'}${CODE36[c2] ?? '0'}`;
}

function randomIntInclusive(rng: SeededRng, min: number, max: number): number {
  if (max <= min) return min;
  return rng.nextInt(min, max + 1);
}

/**
 * Generates a 100% synthetic, license-clean multi-region `CatalogBundle` for Tier S (`100`),
 * Tier M (`1,000`), or Tier L (`3,000`) scale benchmarks.
 */
export function generateSyntheticScaleCatalog(params: {
  readonly tier: ScaleBenchmarkTierId;
  readonly seed?: string;
}): CatalogBundle {
  const spec = SCALE_BENCHMARK_TIERS[params.tier];
  const seed = params.seed ?? `m5-scale-catalog-${params.tier}-v1`;
  const rng = createSeededRng(seed);

  const hubCount = Math.max(spec.airlineCount * 2, Math.ceil(spec.airportCount * 0.1));
  const focusCount = Math.ceil(spec.airportCount * 0.22);

  const airports: AirportFixture[] = [];
  const usedCoordKeys = new Set<string>();

  for (let idx = 0; idx < spec.airportCount; idx += 1) {
    const band = SYNTHETIC_REGION_BANDS[idx % SYNTHETIC_REGION_BANDS.length] ?? SYNTHETIC_REGION_BANDS[0];
    if (!band) {
      throw new Error('Missing synthetic region band');
    }

    let latMicro = 0;
    let lonMicro = 0;
    for (let attempt = 0; attempt < 16; attempt += 1) {
      latMicro = randomIntInclusive(rng, band.minLatMicrodeg, band.maxLatMicrodeg);
      lonMicro = randomIntInclusive(rng, band.minLonMicrodeg, band.maxLonMicrodeg);
      // Quantize to >= 0.05 deg cells so distinct airports never collide on identical coordinates.
      const cellKey = `${String(Math.round(latMicro / 50_000))}:${String(Math.round(lonMicro / 50_000))}`;
      if (!usedCoordKeys.has(cellKey)) {
        usedCoordKeys.add(cellKey);
        break;
      }
    }

    const approxHourOffset = Math.round(lonMicro / 15_000_000);
    let utcOffsetMinutes = approxHourOffset * 60;
    if (rng.nextInt(0, 100) < band.halfHourUtcChancePct) {
      utcOffsetMinutes += utcOffsetMinutes >= 0 ? 30 : -30;
    }
    if (utcOffsetMinutes < -720) utcOffsetMinutes = -720;
    if (utcOffsetMinutes > 840) utcOffsetMinutes = 840;

    const isMegaHub = idx < hubCount;
    const isFocus = !isMegaHub && idx < hubCount + focusCount;

    let runwayCount: number;
    let longestRunwayMeters: number;
    let runwayEfficiencyBps: number;
    let populationCatchment: number;
    let incomeIndexBps: number;
    let tourismIndexBps: number;
    let feeCents: number;

    if (isMegaHub) {
      runwayCount = randomIntInclusive(rng, 4, 6);
      longestRunwayMeters = randomIntInclusive(rng, 3_500, 4_200);
      runwayEfficiencyBps = randomIntInclusive(rng, 9_000, 10_000);
      populationCatchment = randomIntInclusive(rng, 3_200_000, 10_500_000);
      incomeIndexBps = randomIntInclusive(rng, 10_500, 13_800);
      tourismIndexBps = randomIntInclusive(rng, 10_000, 13_500);
      feeCents = randomIntInclusive(rng, 165_000, 230_000);
    } else if (isFocus) {
      runwayCount = randomIntInclusive(rng, 2, 4);
      longestRunwayMeters = randomIntInclusive(rng, 2_700, 3_550);
      runwayEfficiencyBps = randomIntInclusive(rng, 8_400, 9_500);
      populationCatchment = randomIntInclusive(rng, 900_000, 3_100_000);
      incomeIndexBps = randomIntInclusive(rng, 9_200, 12_600);
      tourismIndexBps = randomIntInclusive(rng, 9_000, 12_800);
      feeCents = randomIntInclusive(rng, 105_000, 165_000);
    } else {
      runwayCount = randomIntInclusive(rng, 1, 2);
      longestRunwayMeters = randomIntInclusive(rng, 1_850, 2_800);
      runwayEfficiencyBps = randomIntInclusive(rng, 7_800, 9_000);
      populationCatchment = randomIntInclusive(rng, 160_000, 950_000);
      incomeIndexBps = randomIntInclusive(rng, 8_000, 11_800);
      tourismIndexBps = randomIntInclusive(rng, 8_200, 12_400);
      feeCents = randomIntInclusive(rng, 55_000, 105_000);
    }

    const cap = estimateAirportRunwayCapacity({ runwayCount, runwayEfficiencyBps });
    const idNum = String(idx + 1).padStart(4, '0');
    const iataCode = formatCode3(idx);
    const icaoCode = `K${iataCode}`;

    airports.push({
      id: asAirportId(`APT_${idNum}`),
      iataCode,
      icaoCode,
      name: `Synthetic ${band.code} Airport ${idNum}`,
      city: `Metro ${idNum}`,
      country: `${band.countryPrefix}-${String((idx % 8) + 1)}`,
      region: band.code,
      latitudeMicrodeg: latMicro,
      longitudeMicrodeg: lonMicro,
      elevationMeters: randomIntInclusive(rng, 5, 650),
      populationCatchment,
      incomeIndexBps,
      tourismIndexBps,
      runwayCount,
      longestRunwayMeters,
      runwayEfficiencyBps,
      capacityProvenance: 'estimated',
      capacitySourceVersion: 'synthetic-m5-scale-v1',
      movementsPerHour: cap.movementsPerHour,
      movementsPer15Minutes: cap.movementsPer15Minutes,
      departureFeeCents: feeCents,
      arrivalFeeCents: feeCents,
      utcOffsetMinutes,
    });
  }

  return {
    catalogId: asCatalogId(`cat-m5-scale-${params.tier.toLowerCase()}-v1`),
    version: `1.0.0-m5-${params.tier.toLowerCase()}`,
    provenance: 'original-synthetic-m5-scale-benchmark-fixture',
    licenseId: 'PROJECT-SYNTHETIC-M5-BENCH',
    airports,
    aircraftTypes: [...SYNTHETIC_AIRCRAFT_TYPES],
  };
}

/**
 * Exact O(1)-amortized rolling 60-minute & 15-minute slot tracker across the 10,080-minute weekly ring.
 * Guarantees every scheduled rotation generated for Tier S / M / L complies strictly with
 * `validateGlobalAirportSlots` without post-hoc retries.
 */
class WeeklyRingSlotTracker {
  private readonly airportCount: number;
  private readonly counts: Uint16Array;
  private readonly cap60: Int32Array;
  private readonly cap15: Int32Array;

  public constructor(catalog: CatalogIndex) {
    this.airportCount = catalog.airportCount;
    this.counts = new Uint16Array(catalog.airportCount * MINUTES_PER_WEEK);
    this.cap60 = new Int32Array(catalog.airportCount);
    this.cap15 = new Int32Array(catalog.airportCount);
    for (let i = 0; i < catalog.airportCount; i += 1) {
      const apt = catalog.sortedAirports[i];
      this.cap60[i] = apt?.movementsPerHour ?? 0;
      this.cap15[i] = apt?.movementsPer15Minutes ?? 0;
    }
  }

  public tryReserveMovements(
    movements: readonly { readonly airportIdx: number; readonly ringMinute: number }[],
  ): boolean {
    for (let i = 0; i < movements.length; i += 1) {
      const m = movements[i];
      if (!m) continue;
      const idx = m.airportIdx * MINUTES_PER_WEEK + floorMod(m.ringMinute, MINUTES_PER_WEEK);
      this.counts[idx] = (this.counts[idx] ?? 0) + 1;
    }

    let ok = true;
    for (let i = 0; i < movements.length && ok; i += 1) {
      const m = movements[i];
      if (!m) continue;
      if (!this.verifyAround(m.airportIdx, floorMod(m.ringMinute, MINUTES_PER_WEEK))) {
        ok = false;
      }
    }

    if (!ok) {
      for (let i = 0; i < movements.length; i += 1) {
        const m = movements[i];
        if (!m) continue;
        const idx = m.airportIdx * MINUTES_PER_WEEK + floorMod(m.ringMinute, MINUTES_PER_WEEK);
        this.counts[idx] = (this.counts[idx] ?? 1) - 1;
      }
    }
    return ok;
  }

  private verifyAround(airportIdx: number, centerMin: number): boolean {
    const limit60 = this.cap60[airportIdx] ?? 0;
    const limit15 = this.cap15[airportIdx] ?? 0;
    if (limit60 <= 0 || limit15 <= 0) {
      return false;
    }
    const base = airportIdx * MINUTES_PER_WEEK;

    // Sliding 15-minute window across the 15 windows [centerMin - 14 .. centerMin] covering centerMin.
    let sum15 = 0;
    const start15 = centerMin - (SLOT_WINDOW_15_MINUTES - 1);
    for (let offset = 0; offset < SLOT_WINDOW_15_MINUTES; offset += 1) {
      sum15 += this.counts[base + floorMod(start15 + offset, MINUTES_PER_WEEK)] ?? 0;
    }
    if (sum15 > limit15) {
      return false;
    }
    for (let shift = 0; shift < SLOT_WINDOW_15_MINUTES - 1; shift += 1) {
      const outMin = floorMod(start15 + shift, MINUTES_PER_WEEK);
      const inMin = floorMod(start15 + SLOT_WINDOW_15_MINUTES + shift, MINUTES_PER_WEEK);
      sum15 += (this.counts[base + inMin] ?? 0) - (this.counts[base + outMin] ?? 0);
      if (sum15 > limit15) {
        return false;
      }
    }

    // Sliding 60-minute window across the 60 windows [centerMin - 59 .. centerMin] covering centerMin.
    let sum60 = 0;
    const start60 = centerMin - (SLOT_WINDOW_60_MINUTES - 1);
    for (let offset = 0; offset < SLOT_WINDOW_60_MINUTES; offset += 1) {
      sum60 += this.counts[base + floorMod(start60 + offset, MINUTES_PER_WEEK)] ?? 0;
    }
    if (sum60 > limit60) {
      return false;
    }
    for (let shift = 0; shift < SLOT_WINDOW_60_MINUTES - 1; shift += 1) {
      const outMin = floorMod(start60 + shift, MINUTES_PER_WEEK);
      const inMin = floorMod(start60 + SLOT_WINDOW_60_MINUTES + shift, MINUTES_PER_WEEK);
      sum60 += (this.counts[base + inMin] ?? 0) - (this.counts[base + outMin] ?? 0);
      if (sum60 > limit60) {
        return false;
      }
    }

    return true;
  }
}

interface TailPackingState {
  readonly aircraftId: AircraftId;
  readonly airlineId: AirlineId;
  readonly baseAirportId: AirportId;
  readonly aircraftType: AircraftTypeFixture;
  readonly intervals: { start: number; end: number }[];
  readonly rotations: RotationTemplate[];
}

export interface GeneratedScaleBenchmarkFixture {
  readonly tier: ScaleBenchmarkTierId;
  readonly catalogFixture: CatalogBundle;
  readonly catalog: CatalogIndex;
  readonly state: WorldState;
  readonly initialLedgerEntries: readonly SimulationLedgerEntry[];
  readonly metrics: {
    readonly airportCount: number;
    readonly airlineCount: number;
    readonly fleetCount: number;
    readonly directedServiceCount: number;
    readonly throughServiceCount: number;
    readonly partnershipCount: number;
    readonly weeklyRotationCount: number;
    readonly materializedOccurrenceCount: number;
  };
}

export interface GenerateScaleBenchmarkFixtureParams {
  readonly tier: ScaleBenchmarkTierId;
  readonly seed?: string;
  readonly pruneCompletedBookings?: boolean;
  readonly coalesceEpochManifests?: boolean;
  /** Optional prebuilt catalog & `SharedArrayBuffer`-backed `CatalogIndex` to avoid duplicate 36 MB distance matrix allocation at Tier L. */
  readonly prebuiltCatalog?: {
    readonly catalogFixture: CatalogBundle;
    readonly catalog: CatalogIndex;
  };
  /** Runs full `validateWorldStateInvariants` check after construction (defaults to `true`). */
  readonly verifyInvariants?: boolean;
}

function selectCompatibleAircraftType(params: {
  readonly catalog: CatalogIndex;
  readonly airportIndices: readonly number[];
  readonly maxLegDistanceMeters: number;
}): AircraftTypeFixture | null {
  const { catalog, airportIndices, maxLegDistanceMeters } = params;
  // Prefer realistic gauge matching sector length while ensuring runway + range feasibility on every stop.
  const orderedTypeIds: readonly string[] =
    maxLegDistanceMeters <= 1_300_000
      ? ['AC_RJ_90', 'AC_TP_78', 'AC_NB_130', 'AC_NB_180', 'AC_NB_220LR', 'AC_WB_260', 'AC_WB_320', 'AC_WB_380ULR']
      : maxLegDistanceMeters <= 3_200_000
        ? ['AC_NB_130', 'AC_RJ_90', 'AC_NB_180', 'AC_NB_220LR', 'AC_WB_260', 'AC_WB_320', 'AC_WB_380ULR']
        : maxLegDistanceMeters <= 5_900_000
          ? ['AC_NB_180', 'AC_NB_220LR', 'AC_WB_260', 'AC_WB_320', 'AC_WB_380ULR']
          : maxLegDistanceMeters <= 8_200_000
            ? ['AC_NB_220LR', 'AC_WB_260', 'AC_WB_320', 'AC_WB_380ULR']
            : ['AC_WB_260', 'AC_WB_320', 'AC_WB_380ULR'];

  for (const rawId of orderedTypeIds) {
    const acType = catalog.aircraftTypes.get(asAircraftTypeId(rawId));
    if (!acType || maxLegDistanceMeters > acType.rangeMeters) {
      continue;
    }
    let allStopsCompatible = true;
    for (const aptIdx of airportIndices) {
      const apt = catalog.sortedAirports[aptIdx];
      if (
        !apt ||
        apt.runwayCount <= 0 ||
        apt.longestRunwayMeters < acType.minRunwayLengthMeters
      ) {
        allStopsCompatible = false;
        break;
      }
    }
    if (allStopsCompatible) {
      return acType;
    }
  }
  return null;
}

/**
 * Deterministically builds a complete, invariant-validated `WorldState` for Tier S (`100` airports /
 * `6` airlines / `~500` services), Tier M (`1,000` / `30` / `~5,000`), or Tier L (`3,000` / `100` / `~30,000`)
 * including multi-leg through-services, banked hub-wave 1-transfer connections, and bilateral partnerships.
 */
export function generateScaleBenchmarkFixture(
  params: GenerateScaleBenchmarkFixtureParams,
): GeneratedScaleBenchmarkFixture {
  const spec = SCALE_BENCHMARK_TIERS[params.tier];
  const worldSeed = params.seed ?? `m5-scale-world-${params.tier}-v1`;
  const catalogFixture =
    params.prebuiltCatalog?.catalogFixture ??
    generateSyntheticScaleCatalog({
      tier: params.tier,
      seed: `${worldSeed}:catalog`,
    });
  const catalog = params.prebuiltCatalog?.catalog ?? createCatalogIndex(catalogFixture);

  const rng = createSeededRng(`${worldSeed}:network`);
  const hubPoolCount = Math.max(spec.airlineCount * 2, Math.ceil(spec.airportCount * 0.1));

  // 1. Assign airlines & operating bases (including shared mega-hubs for cross-carrier connections).
  const airlineIds: AirlineId[] = [];
  const basesByAirline: number[][] = [];
  for (let a = 0; a < spec.airlineCount; a += 1) {
    const idStr = `AIR_${String(a + 1).padStart(3, '0')}`;
    airlineIds.push(asAirlineId(idStr));
    const primaryHubIdx = a % hubPoolCount;
    const airlineBases = [primaryHubIdx];
    for (let b = 1; b < spec.basesPerAirline; b += 1) {
      // Share hubs across airlines intentionally so bilateral partner & self-transfer banks meet at common hubs.
      const candidateHub = (a + b * 7) % hubPoolCount;
      if (!airlineBases.includes(candidateHub)) {
        airlineBases.push(candidateHub);
      } else {
        const fallbackHub = (candidateHub + 1) % hubPoolCount;
        if (!airlineBases.includes(fallbackHub)) {
          airlineBases.push(fallbackHub);
        }
      }
    }
    basesByAirline.push(airlineBases);
  }

  // 2. Build active bilateral partnerships (degree <= 2 <= maxPartnersPerAirline = 3, strictly nontransitive).
  const partnerships: Record<string, PartnershipState> = {};
  const partnerDegree = new Int32Array(spec.airlineCount);
  let partnershipSeq = 0;

  for (let a = 0; a + 1 < spec.airlineCount; a += 1) {
    const partnerCandidates = [a + 1, (a + 7) % spec.airlineCount];
    for (const b of partnerCandidates) {
      if (a === b || (partnerDegree[a] ?? 0) >= 2 || (partnerDegree[b] ?? 0) >= 2) {
        continue;
      }
      const idA = airlineIds[a];
      const idB = airlineIds[b];
      if (!idA || !idB) continue;
      const [firstId, secondId] =
        compareCodepoint(idA, idB) <= 0 ? [idA, idB] : [idB, idA];
      const pairPartnershipId = asPartnershipId(`PART_${firstId}_${secondId}`);
      if (partnerships[pairPartnershipId] !== undefined) {
        continue;
      }
      partnershipSeq += 1;
      partnerships[pairPartnershipId] = {
        id: pairPartnershipId,
        airlineAId: firstId,
        airlineBId: secondId,
        effectiveFromMinute: asSimMinute(0),
        effectiveUntilMinute: null,
      };
      partnerDegree[a] = (partnerDegree[a] ?? 0) + 1;
      partnerDegree[b] = (partnerDegree[b] ?? 0) + 1;
      if (partnershipSeq >= spec.airlineCount) {
        break;
      }
    }
  }

  // 3. Generate directed commercial services, through-services, and slot-verified circular rotations.
  const services: Record<string, CommercialServiceState> = {};
  const throughServices: Record<string, ThroughServiceState> = {};
  const serviceIdByAirlineAndOd = new Map<string, ServiceId>();
  const slotTracker = new WeeklyRingSlotTracker(catalog);
  const tailsByBucket = new Map<string, TailPackingState[]>();
  const allTails: TailPackingState[] = [];

  let directedServiceCount = 0;
  let weeklyRotationCount = 0;
  let aircraftSeq = 0;
  let rotationSeq = 0;

  // Reserve Sunday [9540, 10080) (540m >= 420m base maintenance) idle at base on every tail.
  const MAX_ROTATION_END_MINUTE = MINUTES_PER_WEEK - 540;

  const draftDirectedService = (
    airlineId: AirlineId,
    originIdx: number,
    destIdx: number,
  ): { readonly svc: CommercialServiceState; readonly isNew: boolean; readonly key: string } | null => {
    const origin = catalog.sortedAirports[originIdx];
    const dest = catalog.sortedAirports[destIdx];
    if (!origin || !dest || originIdx === destIdx) {
      return null;
    }
    const key = `${airlineId}|${String(originIdx)}|${String(destIdx)}`;
    const existingId = serviceIdByAirlineAndOd.get(key);
    if (existingId !== undefined) {
      const existing = services[existingId];
      return existing ? { svc: existing, isNew: false, key } : null;
    }
    const dist = catalog.getPairDistanceByIndex(originIdx, destIdx);
    const fareCents = computeReferenceFareCents(dist);
    const svcId = asServiceId(`SVC_${airlineId}_${origin.iataCode}_${dest.iataCode}`);
    const created: CommercialServiceState = {
      id: svcId,
      airlineId,
      originId: origin.id,
      destinationId: dest.id,
      fareCents,
      fareHistory: [{ fareCents, effectiveAtMinute: asSimMinute(0) }],
      lifecycle: 'active',
      discontinueEffectiveMinute: null,
    };
    return { svc: created, isNew: true, key };
  };

  const commitDraftServices = (
    drafts: readonly { readonly svc: CommercialServiceState; readonly isNew: boolean; readonly key: string }[],
  ): void => {
    for (const d of drafts) {
      if (d.isNew && !serviceIdByAirlineAndOd.has(d.key)) {
        services[d.svc.id] = d.svc;
        serviceIdByAirlineAndOd.set(d.key, d.svc.id);
        directedServiceCount += 1;
      }
    }
  };

  const tryScheduleRotationOnTail = (paramsRot: {
    readonly airlineId: AirlineId;
    readonly baseIdx: number;
    readonly stopIndices: readonly number[]; // closed path [base, s1, ..., base]
    readonly legServices: readonly CommercialServiceState[];
    readonly acType: AircraftTypeFixture;
    readonly preferredDays: readonly number[];
    readonly preferredMinuteOfDay: number;
  }): number => {
    const {
      airlineId,
      baseIdx,
      stopIndices,
      legServices,
      acType,
      preferredDays,
      preferredMinuteOfDay,
    } = paramsRot;
    const baseApt = catalog.sortedAirports[baseIdx];
    if (!baseApt) return 0;

    // Precompute leg block durations and intermediate dwell (<= 180m for through-service eligibility).
    const intermediateDwell = Math.min(MAX_THROUGH_DWELL_MINUTES, acType.turnaroundMinutes + 15);
    const finalDwell = acType.turnaroundMinutes;
    const legBlockMinutes: number[] = [];
    const legDwells: number[] = [];
    let totalDuration = 0;

    for (let i = 0; i < legServices.length; i += 1) {
      const oIdx = stopIndices[i];
      const dIdx = stopIndices[i + 1];
      if (oIdx === undefined || dIdx === undefined) return 0;
      const dist = catalog.getPairDistanceByIndex(oIdx, dIdx);
      const block = computeLegBlockMinutes(dist, acType.cruiseKmh);
      const dwell = i + 1 < legServices.length ? intermediateDwell : finalDwell;
      legBlockMinutes.push(block);
      legDwells.push(dwell);
      totalDuration += block + dwell;
    }

    if (totalDuration >= MINUTES_PER_DAY * 2 || totalDuration >= MAX_ROTATION_END_MINUTE) {
      return 0;
    }

    const bucketKey = `${airlineId}|${baseApt.id}|${acType.id}`;
    let bucket = tailsByBucket.get(bucketKey);
    if (!bucket) {
      bucket = [];
      tailsByBucket.set(bucketKey, bucket);
    }

    let placedDays = 0;
    for (const day of preferredDays) {
      // Search candidate departure offsets in 13-minute / 17-minute staggered steps around the hub wave anchor
      // so banked arrivals/departures cluster inside [60, 240]m transfer windows without overflowing 15m slots.
      for (let probe = 0; probe < 28; probe += 1) {
        const shift = probe === 0 ? 0 : (probe % 2 === 1 ? 1 : -1) * Math.ceil(probe / 2) * 15;
        const depInDay = preferredMinuteOfDay + shift;
        if (depInDay < 30 || depInDay >= MINUTES_PER_DAY - 30) {
          continue;
        }
        const depOfWeek = day * MINUTES_PER_DAY + depInDay;
        const endOfWeek = depOfWeek + totalDuration;
        if (endOfWeek > MAX_ROTATION_END_MINUTE) {
          continue;
        }

        // Find an existing tail with no interval overlap, or prepare a new tail if slots allow.
        let chosenTail: TailPackingState | null = null;
        for (const tail of bucket) {
          let overlaps = false;
          for (const iv of tail.intervals) {
            if (depOfWeek < iv.end && endOfWeek > iv.start) {
              overlaps = true;
              break;
            }
          }
          if (!overlaps) {
            chosenTail = tail;
            break;
          }
        }

        // Verify airport rolling 60m & 15m slot limits across every departure and arrival of this rotation.
        const movements: { airportIdx: number; ringMinute: number }[] = [];
        let cursor = depOfWeek;
        for (let i = 0; i < legServices.length; i += 1) {
          const oIdx = stopIndices[i];
          const dIdx = stopIndices[i + 1];
          const block = legBlockMinutes[i] ?? 0;
          const dwell = legDwells[i] ?? finalDwell;
          if (oIdx === undefined || dIdx === undefined) break;
          movements.push({ airportIdx: oIdx, ringMinute: cursor });
          movements.push({ airportIdx: dIdx, ringMinute: cursor + block });
          cursor += block + dwell;
        }

        if (!slotTracker.tryReserveMovements(movements)) {
          continue;
        }

        if (!chosenTail) {
          aircraftSeq += 1;
          const newTail: TailPackingState = {
            aircraftId: asAircraftId(`AC_${String(aircraftSeq).padStart(5, '0')}`),
            airlineId,
            baseAirportId: baseApt.id,
            aircraftType: acType,
            intervals: [],
            rotations: [],
          };
          bucket.push(newTail);
          allTails.push(newTail);
          chosenTail = newTail;
        }

        rotationSeq += 1;
        const rotId = asRotationId(`ROT_${String(rotationSeq).padStart(6, '0')}`);
        const legs: RotationLegTemplate[] = legServices.map((svc, idx) => ({
          legId: `L${String(idx + 1)}`,
          serviceId: svc.id,
          dwellAfterArrivalMinutes: legDwells[idx] ?? finalDwell,
        }));

        chosenTail.intervals.push({ start: depOfWeek, end: endOfWeek });
        chosenTail.rotations.push({
          rotationId: rotId,
          aircraft: { aircraftId: chosenTail.aircraftId },
          departureMinuteOfWeek: depOfWeek,
          legs,
        });
        weeklyRotationCount += 1;
        placedDays += 1;
        break;
      }
    }

    return placedDays;
  };

  // Coordinated hub-wave local/UTC departure banks (morning wave ~06:30, midday wave ~12:45, afternoon ~17:15).
  const WAVE_DEPARTURE_MINUTES = [390, 765, 1_035] as const;
  const DAY_PATTERNS: readonly (readonly number[])[] = [
    [0, 2, 4], // Mon/Wed/Fri
    [1, 3, 5], // Tue/Thu/Sat
    [0, 3], // Mon/Thu
    [1, 4], // Tue/Fri
    [2, 5], // Wed/Sat
  ];

  // Distribute target directed services across airlines in round-robin passes until targetDirectedServices is reached.
  const spokeCursorByAirline = new Int32Array(spec.airlineCount);
  for (let a = 0; a < spec.airlineCount; a += 1) {
    spokeCursorByAirline[a] = (a * 29) % spec.airportCount;
  }

  let safetyRounds = 0;
  const maxRounds = spec.targetDirectedServices * 6;

  while (directedServiceCount < spec.targetDirectedServices && safetyRounds < maxRounds) {
    const airlineIdx = safetyRounds % spec.airlineCount;
    safetyRounds += 1;

    const airlineId = airlineIds[airlineIdx];
    const airlineBases = basesByAirline[airlineIdx];
    if (!airlineId || !airlineBases || airlineBases.length === 0) {
      continue;
    }

    const baseIdx = airlineBases[Math.floor(safetyRounds / spec.airlineCount) % airlineBases.length] ?? 0;
    const stepStride = 1 + ((airlineIdx * 7 + Math.floor(safetyRounds / (spec.airlineCount * 3))) % Math.max(1, spec.airportCount - 1));
    const prevCursor = spokeCursorByAirline[airlineIdx] ?? 0;
    const spoke1Idx = (prevCursor + stepStride) % spec.airportCount;
    spokeCursorByAirline[airlineIdx] = spoke1Idx;

    if (spoke1Idx === baseIdx) {
      continue;
    }

    // Attempt a 3-airport triangle + marketed ThroughService every 4th candidate when budget permits >= 3 new services.
    const wantTriangle =
      safetyRounds % 4 === 0 &&
      spec.targetDirectedServices - directedServiceCount >= 3;

    if (wantTriangle) {
      const spoke2Idx = (spoke1Idx + 13) % spec.airportCount;
      if (spoke2Idx !== baseIdx && spoke2Idx !== spoke1Idx) {
        const d1 = Number(catalog.getPairDistanceByIndex(baseIdx, spoke1Idx));
        const d2 = Number(catalog.getPairDistanceByIndex(spoke1Idx, spoke2Idx));
        const d3 = Number(catalog.getPairDistanceByIndex(spoke2Idx, baseIdx));
        const maxLeg = Math.max(d1, d2, d3);
        const detourOk =
          BigInt(d1 + d2) * MAX_THROUGH_DETOUR_DENOMINATOR <=
          BigInt(d3) * MAX_THROUGH_DETOUR_NUMERATOR;
        const acType = detourOk
          ? selectCompatibleAircraftType({
              catalog,
              airportIndices: [baseIdx, spoke1Idx, spoke2Idx],
              maxLegDistanceMeters: maxLeg,
            })
          : null;

        if (acType) {
          const baseApt = catalog.sortedAirports[baseIdx];
          const s1Apt = catalog.sortedAirports[spoke1Idx];
          const s2Apt = catalog.sortedAirports[spoke2Idx];
          if (
            baseApt &&
            s1Apt &&
            s2Apt &&
            validatePhysicalLegFeasibility({
              catalog,
              originId: baseApt.id,
              destinationId: s1Apt.id,
              aircraftType: acType,
            }).ok &&
            validatePhysicalLegFeasibility({
              catalog,
              originId: s1Apt.id,
              destinationId: s2Apt.id,
              aircraftType: acType,
            }).ok &&
            validatePhysicalLegFeasibility({
              catalog,
              originId: s2Apt.id,
              destinationId: baseApt.id,
              aircraftType: acType,
            }).ok
          ) {
            const key1 = `${airlineId}|${String(baseIdx)}|${String(spoke1Idx)}`;
            const key2 = `${airlineId}|${String(spoke1Idx)}|${String(spoke2Idx)}`;
            const key3 = `${airlineId}|${String(spoke2Idx)}|${String(baseIdx)}`;
            if (
              !serviceIdByAirlineAndOd.has(key1) ||
              !serviceIdByAirlineAndOd.has(key2) ||
              !serviceIdByAirlineAndOd.has(key3)
            ) {
              const d1Draft = draftDirectedService(airlineId, baseIdx, spoke1Idx);
              const d2Draft = draftDirectedService(airlineId, spoke1Idx, spoke2Idx);
              const d3Draft = draftDirectedService(airlineId, spoke2Idx, baseIdx);
              if (d1Draft && d2Draft && d3Draft) {
                const days = DAY_PATTERNS[rng.nextInt(0, DAY_PATTERNS.length)] ?? [0, 3];
                const waveMin =
                  WAVE_DEPARTURE_MINUTES[rng.nextInt(0, WAVE_DEPARTURE_MINUTES.length)] ?? 390;
                const placed = tryScheduleRotationOnTail({
                  airlineId,
                  baseIdx,
                  stopIndices: [baseIdx, spoke1Idx, spoke2Idx, baseIdx],
                  legServices: [d1Draft.svc, d2Draft.svc, d3Draft.svc],
                  acType,
                  preferredDays: days,
                  preferredMinuteOfDay: waveMin,
                });

                if (placed > 0) {
                  commitDraftServices([d1Draft, d2Draft, d3Draft]);
                  // Register marketed 2-leg through-service Base -> Spoke2 via Spoke1!
                  const tsId = asThroughServiceId(
                    `TSVC_${airlineId}_${baseApt.iataCode}_${s1Apt.iataCode}_${s2Apt.iataCode}`,
                  );
                  if (throughServices[tsId] === undefined) {
                    const directDist = catalog.getPairDistanceByIndex(baseIdx, spoke2Idx);
                    const tsFare = computeReferenceFareCents(directDist);
                    throughServices[tsId] = {
                      id: tsId,
                      airlineId,
                      legServiceIds: [d1Draft.svc.id, d2Draft.svc.id],
                      fareCents: tsFare,
                      fareHistory: [{ fareCents: tsFare, effectiveAtMinute: asSimMinute(0) }],
                      lifecycle: 'active',
                      discontinueEffectiveMinute: null,
                    };
                  }
                  continue;
                }
              }
            }
          }
        }
      }
    }

    // Standard banked hub-and-spoke out-and-back rotation: Base -> Spoke1 -> Base (2 directed services).
    const keyOut = `${airlineId}|${String(baseIdx)}|${String(spoke1Idx)}`;
    const keyBack = `${airlineId}|${String(spoke1Idx)}|${String(baseIdx)}`;
    if (serviceIdByAirlineAndOd.has(keyOut) && serviceIdByAirlineAndOd.has(keyBack)) {
      continue;
    }

    const distMeters = Number(catalog.getPairDistanceByIndex(baseIdx, spoke1Idx));
    const acType = selectCompatibleAircraftType({
      catalog,
      airportIndices: [baseIdx, spoke1Idx],
      maxLegDistanceMeters: distMeters,
    });
    if (!acType) {
      continue;
    }

    const baseApt = catalog.sortedAirports[baseIdx];
    const spokeApt = catalog.sortedAirports[spoke1Idx];
    if (
      !baseApt ||
      !spokeApt ||
      !validatePhysicalLegFeasibility({
        catalog,
        originId: baseApt.id,
        destinationId: spokeApt.id,
        aircraftType: acType,
      }).ok
    ) {
      continue;
    }

    const outDraft = draftDirectedService(airlineId, baseIdx, spoke1Idx);
    const backDraft = draftDirectedService(airlineId, spoke1Idx, baseIdx);
    if (!outDraft || !backDraft) {
      continue;
    }

    const days = DAY_PATTERNS[rng.nextInt(0, DAY_PATTERNS.length)] ?? [0, 2, 4];
    const waveMin =
      WAVE_DEPARTURE_MINUTES[rng.nextInt(0, WAVE_DEPARTURE_MINUTES.length)] ?? 390;
    const placed = tryScheduleRotationOnTail({
      airlineId,
      baseIdx,
      stopIndices: [baseIdx, spoke1Idx, baseIdx],
      legServices: [outDraft.svc, backDraft.svc],
      acType,
      preferredDays: days,
      preferredMinuteOfDay: waveMin,
    });
    if (placed > 0) {
      commitDraftServices([outDraft, backDraft]);
    }
  }

  // 4. Compute per-airline fleet purchase totals & fund balanced initial double-entry ledgers.
  const fleetCostByAirline = new Map<AirlineId, bigint>();
  for (const tail of allTails) {
    fleetCostByAirline.set(
      tail.airlineId,
      (fleetCostByAirline.get(tail.airlineId) ?? 0n) + BigInt(tail.aircraftType.purchasePriceCents),
    );
  }

  const airlineSeeds: InitialAirlineSeed[] = airlineIds.map((airlineId, idx) => {
    const primaryHubIdx = basesByAirline[idx]?.[0] ?? 0;
    const homeApt = catalog.sortedAirports[primaryHubIdx] ?? catalog.sortedAirports[0];
    if (!homeApt) {
      throw new Error('Catalog has no airports');
    }
    const fleetCost = fleetCostByAirline.get(airlineId) ?? 0n;
    // Fund fleet purchase cost + $5B cash cushion so all carriers operate solvently across 35+ static benchmark steps.
    return {
      id: airlineId,
      name: idx === 0 ? 'Player Scale Carrier' : `Synthetic Rival ${String(idx + 1).padStart(3, '0')}`,
      isHuman: idx === 0,
      homeAirportId: homeApt.id,
      startingCashCents: fleetCost + 500_000_000_000n,
    };
  });

  const initial = createInitialWorldState({
    worldId: asWorldId(`world-m5-scale-${params.tier.toLowerCase()}`),
    ownerId: 'bench-owner',
    name: `M5 Scale Benchmark Tier ${params.tier}`,
    seed: worldSeed,
    catalogId: catalogFixture.catalogId,
    catalogVersion: catalogFixture.version,
    maxPartnersPerAirline: 3,
    difficulty: 'normal',
    ...(params.pruneCompletedBookings !== undefined
      ? { pruneCompletedBookings: params.pruneCompletedBookings }
      : {}),
    ...(params.coalesceEpochManifests !== undefined
      ? { coalesceEpochManifests: params.coalesceEpochManifests }
      : {}),
    airlines: airlineSeeds,
  });

  const airlines: Record<string, AirlineState> = { ...initial.state.airlines };
  const fleet: Record<string, AircraftState> = {};
  const schedules: Record<string, AircraftScheduleState> = {};
  const ledgerEntries: SimulationLedgerEntry[] = [...initial.ledgerEntries];
  const settledIds: string[] = [...initial.state.settledIds];
  const settledSet = new Set<string>(settledIds);

  for (const tail of allTails) {
    const airline = airlines[tail.airlineId];
    if (!airline) continue;
    const settlementId = `buy:${tail.aircraftId}`;
    const purchasePriceCents = BigInt(tail.aircraftType.purchasePriceCents);
    const purchase = postAircraftPurchase({
      airlineId: tail.airlineId,
      balances: airline.ledger,
      purchasePriceCents,
      settlementId,
      settledIds: settledSet,
    });
    if (!purchase.ok) {
      throw new Error(`Unexpected fleet purchase failure on "${tail.aircraftId}"`);
    }
    settledSet.add(settlementId);
    settledIds.push(settlementId);
    ledgerEntries.push(...purchase.entries);

    airlines[tail.airlineId] = {
      ...airline,
      ledger: purchase.balances,
    };

    fleet[tail.aircraftId] = {
      id: tail.aircraftId,
      ownerAirlineId: tail.airlineId,
      typeId: tail.aircraftType.id,
      maintenanceBaseId: tail.baseAirportId,
      currentAirportId: tail.baseAirportId,
      lifecycle: 'active',
      purchasePriceCents,
      accumulatedDepreciationCents: 0n,
      purchasedAtMinute: asSimMinute(0),
      groundOccupancyUntilMinute: asSimMinute(0),
      retirementEffectiveMinute: null,
      saleSettlementId: null,
      inFlightOccurrenceId: null,
      ageWeeks: 0,
    };

    const sortedRotations = [...tail.rotations].sort(
      (a, b) => a.departureMinuteOfWeek - b.departureMinuteOfWeek,
    );
    const activeRevision: ScheduleRevision = {
      revisionId: asRevisionId(`REV_${tail.aircraftId}_0`),
      effectiveFromMinute: 0,
      rotations: sortedRotations,
    };
    schedules[tail.aircraftId] = {
      aircraftId: tail.aircraftId,
      activeRevision,
      pendingRevisions: [],
    };
  }

  let state: WorldState = {
    ...initial.state,
    airlines,
    fleet,
    services,
    throughServices,
    schedules,
    partnerships,
    settledIds,
  };

  state = refreshMaterializedOccurrences({
    state,
    catalog,
    nextBoundaryMinute: asSimMinute(0),
  });

  if (params.verifyInvariants ?? true) {
    const inv = validateWorldStateInvariants({ state, catalog });
    if (!inv.ok) {
      throw new Error(
        `Generated Tier ${params.tier} benchmark fixture failed invariant ${inv.violation.category}: ${inv.violation.message}`,
      );
    }
  }

  return {
    tier: params.tier,
    catalogFixture,
    catalog,
    state,
    initialLedgerEntries: ledgerEntries,
    metrics: {
      airportCount: catalog.airportCount,
      airlineCount: airlineIds.length,
      fleetCount: allTails.length,
      directedServiceCount: Object.keys(services).length,
      throughServiceCount: Object.keys(throughServices).length,
      partnershipCount: Object.keys(partnerships).length,
      weeklyRotationCount,
      materializedOccurrenceCount: Object.keys(state.occurrences).length,
    },
  };
}
