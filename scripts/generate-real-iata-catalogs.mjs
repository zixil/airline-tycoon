#!/usr/bin/env node
/**
 * Standalone Windows/macOS/Linux Real-World IATA & Commercial Aircraft Catalog Generator
 * Zero external dependencies (requires Node.js 20+).
 *
 * Usage (PowerShell / CMD from repo root):
 *   node scripts\generate-real-iata-catalogs.mjs
 *   node scripts\generate-real-iata-catalogs.mjs --tiers=100,300,1000,3000,5000
 *   node scripts\generate-real-iata-catalogs.mjs --aircraft-set=all
 *   node scripts\generate-real-iata-catalogs.mjs --aircraft-set=modern
 *   node scripts\generate-real-iata-catalogs.mjs --force-extended-fields
 *   node scripts\generate-real-iata-catalogs.mjs --refresh --with-zh
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const CACHE_DIR = path.join(REPO_ROOT, '.cache', 'open-data');
const OUT_DIR = path.join(REPO_ROOT, 'data', 'fixtures');

const USER_AGENT = 'AirlineTycoonCatalogBuilder/2.0 (offline-fixture-prep)';

const DATA_URLS = {
  airportsCsv: 'https://davidmegginson.github.io/ourairports-data/airports.csv',
  runwaysCsv: 'https://davidmegginson.github.io/ourairports-data/runways.csv',
  cities15000Zip: 'https://download.geonames.org/export/dump/cities15000.zip',
  timeZonesTxt: 'https://download.geonames.org/export/dump/timeZones.txt',
  wbCountriesJson: 'https://api.worldbank.org/v2/country?format=json&per_page=500',
  wbGdpPppJson:
    'https://api.worldbank.org/v2/country/all/indicator/NY.GDP.PCAP.PP.CD?format=json&mrv=5&per_page=5000',
  wbTourismJson:
    'https://api.worldbank.org/v2/country/all/indicator/ST.INT.ARVL?format=json&mrv=5&per_page=5000',
};

const MIDDLE_EAST_ISO2 = new Set([
  'AE', 'BH', 'IL', 'IQ', 'IR', 'JO', 'KW', 'LB', 'OM', 'PS', 'QA', 'SA', 'SY', 'YE',
]);

// Priority world hubs to guarantee flagship global representation in Top 100
const GLOBAL_FLAGSHIP_IATA = new Set([
  'ATL', 'LAX', 'ORD', 'DFW', 'DEN', 'JFK', 'SFO', 'SEA', 'MIA', 'EWR', 'BOS', 'IAD', 'YYZ', 'YVR', 'MEX',
  'GRU', 'BOG', 'SCL', 'LIM', 'EZE', 'PTY',
  'LHR', 'CDG', 'AMS', 'FRA', 'MAD', 'BCN', 'FCO', 'MUC', 'IST', 'ZRH', 'VIE', 'CPH', 'ARN', 'OSL', 'DUB', 'LIS', 'ATH', 'WAW', 'BRU',
  'DXB', 'DOH', 'AUH', 'JED', 'RUH', 'TLV', 'AMM',
  'HND', 'NRT', 'KIX', 'ICN', 'PVG', 'PEK', 'PKX', 'CAN', 'SZX', 'CTU', 'HKG', 'TPE', 'SIN', 'KUL', 'BKK', 'CGK', 'MNL', 'SGN', 'HAN', 'DEL', 'BOM', 'BLR',
  'JNB', 'CPT', 'CAI', 'ADD', 'CMN', 'NBO', 'LOS', 'ALG',
  'SYD', 'MEL', 'BNE', 'PER', 'AKL', 'NAN',
]);

// ---------------------------------------------------------------------------
// Seat Classes & Cabin / Payload-Range / Runway-Elevation Physics Reference
// ---------------------------------------------------------------------------

/**
 * Seat hardware mass, average passenger + carry-on + checked baggage mass (zero cargo),
 * row pitch, lateral seat envelope width, and cabin comfort multiplier.
 */
export const SEAT_CLASS_SPECS = Object.freeze({
  slimline_economy: Object.freeze({
    id: 'slimline_economy',
    cabinBucket: 'economy',
    seatMassKg: 11,
    paxPlusBagMassKg: 94,
    pitchCm: 72,
    lateralEnvelopeCm: 47,
    comfortMultiplierBps: 9300,
  }),
  standard_economy: Object.freeze({
    id: 'standard_economy',
    cabinBucket: 'economy',
    seatMassKg: 15,
    paxPlusBagMassKg: 100,
    pitchCm: 79,
    lateralEnvelopeCm: 50,
    comfortMultiplierBps: 10000,
  }),
  premium_economy: Object.freeze({
    id: 'premium_economy',
    cabinBucket: 'premium_economy',
    seatMassKg: 26,
    paxPlusBagMassKg: 108,
    pitchCm: 97,
    lateralEnvelopeCm: 56,
    comfortMultiplierBps: 11600,
  }),
  regional_business: Object.freeze({
    id: 'regional_business',
    cabinBucket: 'business',
    seatMassKg: 46,
    paxPlusBagMassKg: 115,
    pitchCm: 114,
    lateralEnvelopeCm: 63,
    comfortMultiplierBps: 13500,
  }),
  lie_flat_business: Object.freeze({
    id: 'lie_flat_business',
    cabinBucket: 'business',
    seatMassKg: 85,
    paxPlusBagMassKg: 118,
    pitchCm: 152,
    lateralEnvelopeCm: 78,
    comfortMultiplierBps: 16500,
  }),
  first_suite: Object.freeze({
    id: 'first_suite',
    cabinBucket: 'first',
    seatMassKg: 145,
    paxPlusBagMassKg: 126,
    pitchCm: 208,
    lateralEnvelopeCm: 102,
    comfortMultiplierBps: 20500,
  }),
});

/**
 * 144 multi-decade commercial passenger aircraft specifications (1970s-2020s):
 * [code, icaoTypeCode, manufacturer, family, name, category, introYear, inProduction,
 *  engineCount, engType ('TP'|'TF'|'SS'), stdSeats, maxExitSeats, designRangeKm,
 *  cruiseKmh, turnaroundMinutes, marketPriceMUsd, takeoffRunwayMtowSlMeters,
 *  landingRunwayMlwSlMeters, operatingEmptyWeightKg, maxZeroFuelWeightKg,
 *  maxLandingWeightKg, maxTakeoffWeightKg, maxFuelCapacityKg, cabinWidthCm,
 *  aisleCount, standardEconomyAbreast, maxEconomyAbreast, serviceCeilingMeters,
 *  highPlateauCertified]
 */
const AIRCRAFT_SPECS_CSV_PATH = path.join(__dirname, 'real-aircraft-specs.csv');

function loadRawRealAircraftSpecs(csvPath = AIRCRAFT_SPECS_CSV_PATH) {
  const rawText = fs
    .readFileSync(csvPath, 'utf8')
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith('#'))
    .join('\n');

  const records = parseCsvObjects(rawText);
  if (records.length === 0) {
    throw new Error(`No aircraft rows found in ${csvPath}`);
  }

  return records.map((row, index) => {
    const rowLabel = row.code?.trim() || `row ${index + 2}`;

    const reqStr = (key) => {
      const val = (row[key] ?? '').trim();
      if (!val) throw new Error(`[real-aircraft-specs.csv:rowLabel]Missing"{key}"`);
      return val;
    };
    const reqInt = (key) => {
      const val = Number.parseInt((row[key] ?? '').trim(), 10);
      if (!Number.isFinite(val)) {
        throw new Error(`[real-aircraft-specs.csv:rowLabel]Invalidinteger"{key}": "${row[key]}"`);
      }
      return val;
    };
    const reqFloat = (key) => {
      const val = Number.parseFloat((row[key] ?? '').trim());
      if (!Number.isFinite(val)) {
        throw new Error(`[real-aircraft-specs.csv:rowLabel]Invalidnumber"{key}": "${row[key]}"`);
      }
      return val;
    };
    const reqBool = (key) => {
      const raw = (row[key] ?? '').trim().toLowerCase();
      if (raw === 'true' || raw === '1') return true;
      if (raw === 'false' || raw === '0') return false;
      throw new Error(`[real-aircraft-specs.csv:rowLabel]Invalidboolean"{key}": "${row[key]}"`);
    };

    return [
      reqStr('code'),
      reqStr('icaoTypeCode'),
      reqStr('manufacturer'),
      reqStr('family'),
      reqStr('name'),
      reqStr('category'),
      reqInt('introYear'),
      reqBool('inProduction'),
      reqInt('engineCount'),
      reqStr('engType'),
      reqInt('economySeats'),
      reqInt('maxExitSeats'),
      reqInt('designRangeKm'),
      reqInt('cruiseKmh'),
      reqInt('turnaroundMinutes'),
      reqFloat('marketPriceMUsd'),
      reqInt('takeoffRunwayMtowSlMeters'),
      reqInt('landingRunwayMlwSlMeters'),
      reqInt('operatingEmptyWeightKg'),
      reqInt('maxZeroFuelWeightKg'),
      reqInt('maxLandingWeightKg'),
      reqInt('maxTakeoffWeightKg'),
      reqInt('maxFuelCapacityKg'),
      reqInt('cabinWidthCm'),
      reqInt('aisleCount'),
      reqInt('standardEconomyAbreast'),
      reqInt('maxEconomyAbreast'),
      reqInt('serviceCeilingMeters'),
      reqBool('highPlateauCertified'),
    ];
  });
}

const RAW_REAL_AIRCRAFT_SPECS = loadRawRealAircraftSpecs();

function classifyAirportPlateauCategory(elevationMeters) {
  if (elevationMeters >= 2438) return 'high_plateau';
  if (elevationMeters >= 1524) return 'plateau';
  return 'standard';
}

/**
 * Computes maximum allowed seats abreast for a given seat class and fuselage geometry.
 */
export function computeMaxSeatsAbreastForClass(aircraft, seatClassId) {
  const seatSpec = SEAT_CLASS_SPECS[seatClassId];
  if (!seatSpec) throw new Error(`Unknown seat class: ${seatClassId}`);
  if (seatClassId === 'slimline_economy') return aircraft.maxEconomyAbreast;
  if (seatClassId === 'standard_economy') return aircraft.standardEconomyAbreast;

  const minAisleCm = aircraft.cabinWidthCm < 200 ? 34 : aircraft.aisleCount === 2 ? 88 : 46;
  const usableWidthCm = Math.max(50, aircraft.cabinWidthCm - minAisleCm);
  const geometricMax = Math.max(1, Math.floor(usableWidthCm / seatSpec.lateralEnvelopeCm));
  return Math.min(aircraft.maxEconomyAbreast, geometricMax);
}

/**
 * Evaluates configured Operating Empty Weight (OEW), floor-length validity,
 * and Zero-Fuel Weight (ZFW) for any cabin configuration and boarded/capped passenger count.
 *
 * layoutSections: Array<{ seatClassId: string, seats: number, abreast?: number, boardedPax?: number }>
 */
export function computeConfiguredCabinStats(aircraft, layoutSections) {
  let seatFixtureMassKg = 0;
  let boardedPaxMassKg = 0;
  let floorLengthUsedCm = 0;
  let totalSeats = 0;
  let totalBoardedPax = 0;

  for (const sec of layoutSections) {
    const count = Math.max(0, Math.trunc(sec.seats || 0));
    if (count === 0) continue;
    const spec = SEAT_CLASS_SPECS[sec.seatClassId];
    if (!spec) throw new Error(`Unknown seatClassId: ${sec.seatClassId}`);

    const maxAbreast = computeMaxSeatsAbreastForClass(aircraft, sec.seatClassId);
    const abreast = sec.abreast
      ? Math.max(1, Math.min(maxAbreast, Math.trunc(sec.abreast)))
      : maxAbreast;
    const rows = Math.ceil(count / abreast);
    const boarded =
      sec.boardedPax === undefined
        ? count
        : Math.max(0, Math.min(count, Math.trunc(sec.boardedPax)));

    totalSeats += count;
    totalBoardedPax += boarded;
    seatFixtureMassKg += count * spec.seatMassKg;
    boardedPaxMassKg += boarded * spec.paxPlusBagMassKg;
    floorLengthUsedCm += rows * spec.pitchCm;
  }

  const configuredOewKg = aircraft.bareEmptyWeightKg + seatFixtureMassKg;
  const zeroFuelWeightKg = configuredOewKg + boardedPaxMassKg;
  const validExitLimit = totalSeats <= aircraft.maxExitSeats;
  const validFloorLength = floorLengthUsedCm <= aircraft.cabinLengthCm;
  const validMzfw = zeroFuelWeightKg <= aircraft.maxZeroFuelWeightKg;

  return {
    totalSeats,
    totalBoardedPax,
    seatFixtureMassKg,
    boardedPaxMassKg,
    configuredOewKg,
    zeroFuelWeightKg,
    floorLengthUsedCm,
    valid: validExitLimit && validFloorLength && validMzfw,
    validExitLimit,
    validFloorLength,
    validMzfw,
  };
}

/**
 * Elevation runway multiplier K_to(h) and K_ldg(h) (altitude in meters).
 * Models air-density true-airspeed & thrust lapse (~7-8% per 305 m near sea level,
 * steepening at high-plateau elevations >= 2,438 m).
 */
export function computeTakeoffElevationMultiplier(elevationMeters) {
  const hKm = Math.max(0, elevationMeters) / 1000;
  return 1 + 0.23 * hKm + 0.025 * hKm * hKm;
}

export function computeLandingElevationMultiplier(elevationMeters) {
  const hKm = Math.max(0, elevationMeters) / 1000;
  return 1 + 0.14 * hKm + 0.012 * hKm * hKm;
}

/**
 * Computes required takeoff & landing runway lengths for a specific TOW, LW, and airport elevations.
 */
export function computeRequiredRunwayMeters(
  aircraft,
  takeoffWeightKg,
  landingWeightKg,
  originElevationMeters = 0,
  destElevationMeters = 0,
) {
  const towRatio = Math.min(1.25, Math.max(0.4, takeoffWeightKg / aircraft.maxTakeoffWeightKg));
  const lwRatio = Math.min(1.25, Math.max(0.4, landingWeightKg / aircraft.maxLandingWeightKg));

  const requiredTakeoffRunwayMeters = Math.ceil(
    aircraft.takeoffRunwayMtowSlMeters *
      (0.15 + 0.85 * towRatio * towRatio) *
      computeTakeoffElevationMultiplier(originElevationMeters),
  );
  const requiredLandingRunwayMeters = Math.ceil(
    aircraft.landingRunwayMlwSlMeters *
      (0.35 + 0.65 * lwRatio) *
      computeLandingElevationMultiplier(destElevationMeters),
  );

  return { requiredTakeoffRunwayMeters, requiredLandingRunwayMeters };
}

/**
 * Computes effective MTOW, effective MLW, and maximum allowed route distance (meters)
 * given Zero-Fuel Weight (from cabin seats + capped/boarded passengers) and origin/dest airports.
 */
export function computeAllowedFlightEnvelope(
  aircraft,
  zeroFuelWeightKg,
  originAirport = { elevationMeters: 0, longestRunwayMeters: 99999 },
  destAirport = { elevationMeters: 0, longestRunwayMeters: 99999 },
) {
  if (zeroFuelWeightKg > aircraft.maxZeroFuelWeightKg) {
    return { allowed: false, reason: 'mzfw_exceeded', maxAllowedDistanceMeters: 0 };
  }

  const origElev = Math.max(0, originAirport.elevationMeters || 0);
  const destElev = Math.max(0, destAirport.elevationMeters || 0);

  // Destination runway-limited & structural MLW
  const kLdg = computeLandingElevationMultiplier(destElev);
  const ldgRunwayRatio = (destAirport.longestRunwayMeters || 99999) / (aircraft.landingRunwayMlwSlMeters * kLdg);
  const mlwRunwayKg =
    ldgRunwayRatio >= 1
      ? aircraft.maxLandingWeightKg
      : ldgRunwayRatio <= 0.35
        ? 0
        : Math.floor(aircraft.maxLandingWeightKg * ((ldgRunwayRatio - 0.35) / 0.65));
  const effectiveMlwKg = Math.min(aircraft.maxLandingWeightKg, mlwRunwayKg);

  const reserveFuelKg = Math.ceil((zeroFuelWeightKg * aircraft.reserveFuelFractionPpm) / 1_000_000);
  const plannedLandingWeightKg = zeroFuelWeightKg + reserveFuelKg;
  if (plannedLandingWeightKg > effectiveMlwKg) {
    return {
      allowed: false,
      reason: 'mlw_or_dest_runway_exceeded',
      effectiveMlwKg,
      plannedLandingWeightKg,
      maxAllowedDistanceMeters: 0,
    };
  }

  // Origin runway-limited, WAT climb-limited, and structural MTOW
  const kTo = computeTakeoffElevationMultiplier(origElev);
  const toRunwayRatio = (originAirport.longestRunwayMeters || 99999) / (aircraft.takeoffRunwayMtowSlMeters * kTo);
  const mtowRunwayKg =
    toRunwayRatio >= 1
      ? aircraft.maxTakeoffWeightKg
      : toRunwayRatio <= 0.15
        ? 0
        : Math.floor(aircraft.maxTakeoffWeightKg * Math.sqrt((toRunwayRatio - 0.15) / 0.85));

  const excessWatAlt = Math.max(0, origElev - aircraft.watFlatRatedAltitudeMeters);
  const watPenaltyFraction = (excessWatAlt * aircraft.watClimbWeightLossPpmPerMeter) / 1_000_000;
  const mtowWatClimbKg = Math.floor(aircraft.maxTakeoffWeightKg * Math.max(0.45, 1 - watPenaltyFraction));

  const effectiveMtowKg = Math.min(aircraft.maxTakeoffWeightKg, mtowRunwayKg, mtowWatClimbKg);
  const maxBrakeReleaseTowKg = Math.min(
    effectiveMtowKg,
    zeroFuelWeightKg + aircraft.maxFuelCapacityKg - aircraft.taxiFuelKg,
  );

  const landingFuelKg = Math.ceil((plannedLandingWeightKg * aircraft.landingFuelFractionPpm) / 1_000_000);
  const weightTodKg = plannedLandingWeightKg + landingFuelKg;
  const weightTocMaxKg = maxBrakeReleaseTowKg * (1 - aircraft.climbFuelFractionPpm / 1_000_000);

  if (weightTocMaxKg <= weightTodKg) {
    return {
      allowed: false,
      reason: 'mtow_or_origin_runway_exceeded',
      effectiveMtowKg,
      effectiveMlwKg,
      maxAllowedDistanceMeters: 0,
    };
  }

  const maxAllowedDistanceMeters = Math.floor(
    aircraft.breguetRangeKm * 1000 * Math.log(weightTocMaxKg / weightTodKg),
  );

  return {
    allowed: true,
    effectiveMtowKg,
    effectiveMlwKg,
    maxBrakeReleaseTowKg,
    plannedLandingWeightKg,
    reserveFuelKg,
    maxAllowedDistanceMeters,
  };
}

/**
 * Computes exact mission takeoff, cruise, landing, and reserve fuel (in kg) for distanceMeters
 * and actual boarded Zero-Fuel Weight.
 */
export function computeBlockFuelBurnKg(aircraft, zeroFuelWeightKg, distanceMeters) {
  const reserveFuelKg = Math.ceil((zeroFuelWeightKg * aircraft.reserveFuelFractionPpm) / 1_000_000);
  const landingWeightKg = zeroFuelWeightKg + reserveFuelKg;
  const landingFuelKg = Math.ceil((landingWeightKg * aircraft.landingFuelFractionPpm) / 1_000_000);
  const weightTodKg = landingWeightKg + landingFuelKg;

  const distKm = Math.max(0, distanceMeters) / 1000;
  const weightTocKg = weightTodKg * Math.exp(distKm / aircraft.breguetRangeKm);
  const cruiseFuelKg = Math.ceil(weightTocKg - weightTodKg);

  const brakeReleaseTowKg = Math.ceil(weightTocKg / (1 - aircraft.climbFuelFractionPpm / 1_000_000));
  const climbFuelKg = Math.max(0, brakeReleaseTowKg - Math.floor(weightTocKg));
  const takeoffAndLandingFuelKg = aircraft.taxiFuelKg + climbFuelKg + landingFuelKg;
  const tripFuelBurnKg = takeoffAndLandingFuelKg + cruiseFuelKg;
  const upliftFuelKg = tripFuelBurnKg + reserveFuelKg;

  return {
    brakeReleaseTowKg,
    landingWeightKg,
    takeoffAndLandingFuelKg,
    cruiseFuelKg,
    tripFuelBurnKg,
    reserveFuelKg,
    upliftFuelKg,
  };
}

/**
 * Builds the calibrated real-world aircraft catalog entries.
 */
export function buildRealAircraftCatalog(options = {}) {
  const {
    idPrefix = 'AC_',
    onlyInProduction = false,
    templateSample = null,
  } = options;

  const propulsionLabelByCode = {
    TP: 'turboprop',
    TF: 'turbofan',
    SS: 'supersonic',
  };

  const specs = onlyInProduction
    ? RAW_REAL_AIRCRAFT_SPECS.filter((row) => row[7] === true)
    : RAW_REAL_AIRCRAFT_SPECS;

  return specs.map((row) => {
    const [
      code,
      icaoTypeCode,
      manufacturer,
      family,
      name,
      category,
      introYear,
      inProduction,
      engineCount,
      engType,
      economySeats,
      maxExitSeats,
      designRangeKm,
      cruiseKmh,
      turnaroundMinutes,
      marketPriceMUsd,
      takeoffRunwayMtowSlMeters,
      landingRunwayMlwSlMeters,
      operatingEmptyWeightKg,
      maxZeroFuelWeightKg,
      maxLandingWeightKg,
      maxTakeoffWeightKg,
      maxFuelCapacityKg,
      cabinWidthCm,
      aisleCount,
      standardEconomyAbreast,
      maxEconomyAbreast,
      serviceCeilingMeters,
      highPlateauCertified,
    ] = row;

    const defaultSeatFixtureKg = economySeats * SEAT_CLASS_SPECS.standard_economy.seatMassKg;
    const bareEmptyWeightKg = operatingEmptyWeightKg - defaultSeatFixtureKg;

    const stdRows = Math.ceil(economySeats / standardEconomyAbreast);
    const maxRows = Math.ceil(maxExitSeats / maxEconomyAbreast);
    const cabinLengthCm = Math.max(
      stdRows * SEAT_CLASS_SPECS.standard_economy.pitchCm,
      maxRows * SEAT_CLASS_SPECS.slimline_economy.pitchCm,
    );

    let taxiFuelKg;
    let climbFuelFractionPpm;
    let landingFuelFractionPpm;
    let reserveFuelFractionPpm;
    if (engType === 'TP') {
      taxiFuelKg = Math.max(12, Math.round(maxTakeoffWeightKg * 0.003));
      climbFuelFractionPpm = 15000;
      landingFuelFractionPpm = 4500;
      reserveFuelFractionPpm = 35000;
    } else if (engType === 'SS') {
      taxiFuelKg = 950;
      climbFuelFractionPpm = 65000;
      landingFuelFractionPpm = 12000;
      reserveFuelFractionPpm = 65000;
    } else {
      taxiFuelKg = Math.max(55, Math.round(maxTakeoffWeightKg * 0.0024));
      climbFuelFractionPpm = 22000;
      landingFuelFractionPpm = 6000;
      reserveFuelFractionPpm = 42000;
    }

    const designPaxMassKg = economySeats * SEAT_CLASS_SPECS.standard_economy.paxPlusBagMassKg;
    const zfwDesignKg = Math.min(maxZeroFuelWeightKg, operatingEmptyWeightKg + designPaxMassKg);
    const wLandDesignKg = zfwDesignKg * (1 + reserveFuelFractionPpm / 1_000_000);
    const wTodDesignKg = wLandDesignKg * (1 + landingFuelFractionPpm / 1_000_000);
    const towDesignKg = Math.min(maxTakeoffWeightKg, zfwDesignKg + maxFuelCapacityKg - taxiFuelKg);
    const wTocDesignKg = towDesignKg * (1 - climbFuelFractionPpm / 1_000_000);

    const breguetRangeKm = Math.round(designRangeKm / Math.log(wTocDesignKg / wTodDesignKg));

    // Max-fuel ferry / minimum-payload range ceiling (with 0 passengers)
    const wTodEmptyKg =
      operatingEmptyWeightKg *
      (1 + reserveFuelFractionPpm / 1_000_000) *
      (1 + landingFuelFractionPpm / 1_000_000);
    const towEmptyMaxFuelKg = Math.min(
      maxTakeoffWeightKg,
      operatingEmptyWeightKg + maxFuelCapacityKg - taxiFuelKg,
    );
    const wTocEmptyKg = towEmptyMaxFuelKg * (1 - climbFuelFractionPpm / 1_000_000);
    const maxFuelRangeMeters = Math.floor(
      breguetRangeKm * 1000 * Math.log(wTocEmptyKg / wTodEmptyKg),
    );

    // High-altitude WAT (Weight-Altitude-Temperature) climb-limit curve
    const watFlatRatedAltitudeMeters = highPlateauCertified
      ? 1850
      : engType === 'TP'
        ? 1100
        : engineCount >= 4
          ? 1250
          : 1450;
    const watClimbWeightLossPpmPerMeter = highPlateauCertified
      ? 68
      : engType === 'TP'
        ? 95
        : engineCount === 4
          ? 105
          : 85;

    // Linear legacy fuel rates calibrated directly to the mid-cruise Breguet curve
    const midCruiseWeightKg = 0.5 * (wTocDesignKg + wTodDesignKg);
    const fuelBurnKgPerKmMilli = Math.max(
      120,
      Math.round((midCruiseWeightKg / breguetRangeKm) * 1000),
    );
    // Excess fixed takeoff + climb + taxi + approach fuel above horizontal cruise burn
    const fixedFuelKgMilli = Math.max(
      25000,
      Math.round((taxiFuelKg + maxTakeoffWeightKg * (engType === 'SS' ? 0.018 : 0.0022)) * 1000),
    );

    // Calibrated maintenance & crew block-hour costs matching catalog-mvp-100-v1 economics
    const oewTons = operatingEmptyWeightKg / 1000;
    const engineFactor = engineCount === 1 ? 0.82 : engineCount === 2 ? 1.0 : engineCount === 3 ? 1.14 : 1.24;
    const eraMaintFactor = introYear < 1985 ? 1.18 : introYear < 2000 ? 1.09 : introYear < 2014 ? 1.0 : 0.94;
    const rawMaintCents =
      (26000 + Math.pow(oewTons, 0.82) * 5300 + economySeats * 220) *
      engineFactor *
      eraMaintFactor *
      (engType === 'SS' ? 2.4 : 1.0);
    const maintenanceCentsPerBlockHour = Math.round(rawMaintCents / 500) * 500;

    const cabinCrewCount = economySeats <= 19 ? 0 : Math.ceil(economySeats / 50);
    const flightEngineerFactor = introYear < 1984 && economySeats >= 140 ? 1.15 : 1.0;
    const pilotBaseCents =
      category === 'light'
        ? 34000
        : category === 'regional'
          ? 52000
          : category === 'narrowbody'
            ? 88000
            : category === 'widebody'
              ? 148000
              : 185000;
    const rawCrewCents = (pilotBaseCents * flightEngineerFactor) + cabinCrewCount * 12500;
    const crewCentsPerBlockHour = Math.round(rawCrewCents / 500) * 500;

    const purchasePriceCents = (BigInt(Math.round(marketPriceMUsd * 1000)) * 100000n).toString();

    const entry = {
      id: `${idPrefix}${code}`,
      modelCode: code.replace(/_/g, '-'),
      icaoTypeCode,
      manufacturer,
      family,
      name,
      category,
      introYear,
      inProduction,
      engineCount,
      propulsionType: propulsionLabelByCode[engType],
      economySeats,
      maxExitSeats,
      rangeMeters: designRangeKm * 1000,
      maxFuelRangeMeters,
      cruiseKmh,
      turnaroundMinutes,
      fuelBurnKgPerKmMilli,
      fixedFuelKgMilli,
      maintenanceCentsPerBlockHour,
      crewCentsPerBlockHour,
      purchasePriceCents,
      minRunwayLengthMeters: takeoffRunwayMtowSlMeters,
      takeoffRunwayMtowSlMeters,
      landingRunwayMlwSlMeters,
      bareEmptyWeightKg,
      operatingEmptyWeightKg,
      maxZeroFuelWeightKg,
      maxLandingWeightKg,
      maxTakeoffWeightKg,
      maxFuelCapacityKg,
      cabinLengthCm,
      cabinWidthCm,
      aisleCount,
      standardEconomyAbreast,
      maxEconomyAbreast,
      defaultCabinLayout: {
        slimline_economy: 0,
        standard_economy: economySeats,
        premium_economy: 0,
        regional_business: 0,
        lie_flat_business: 0,
        first_suite: 0,
      },
      breguetRangeKm,
      taxiFuelKg,
      climbFuelFractionPpm,
      landingFuelFractionPpm,
      reserveFuelFractionPpm,
      watFlatRatedAltitudeMeters,
      watClimbWeightLossPpmPerMeter,
      serviceCeilingMeters,
      highPlateauCertified,
    };

    // Backfill any unanticipated required keys if present on the repo's template fixture
    if (templateSample && typeof templateSample === 'object') {
      for (const [k, v] of Object.entries(templateSample)) {
        if (!(k in entry)) {
          entry[k] = v;
        }
      }
    }

    return entry;
  });
}

// ---------------------------------------------------------------------------
// CLI Arguments
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  let tiers = [5000];
  let refresh = false;
  let withZh = false;
  let outDir = OUT_DIR;
  let aircraftSet = 'all';
  let forceExtendedFields = false;

  for (const arg of argv) {
    if (arg === '--refresh') refresh = true;
    else if (arg === '--with-zh') withZh = true;
    else if (arg === '--force-extended-fields') forceExtendedFields = true;
    else if (arg.startsWith('--aircraft-set=')) {
      const val = arg.slice('--aircraft-set='.length).trim().toLowerCase();
      if (['all', 'modern', 'template'].includes(val)) {
        aircraftSet = val;
      } else {
        throw new Error(`Invalid --aircraft-set="${val}". Expected all, modern, or template.`);
      }
    } else if (arg.startsWith('--tiers=')) {
      tiers = arg
        .slice('--tiers='.length)
        .split(',')
        .map((v) => Number.parseInt(v.trim(), 10))
        .filter((n) => Number.isFinite(n) && n >= 10 && n <= 5000);
    } else if (arg.startsWith('--out-dir=')) {
      outDir = path.resolve(process.cwd(), arg.slice('--out-dir='.length));
    }
  }
  tiers = Array.from(new Set(tiers)).sort((a, b) => a - b);
  if (tiers.length === 0) throw new Error('No valid --tiers specified.');
  return { tiers, refresh, withZh, outDir, aircraftSet, forceExtendedFields };
}

// ---------------------------------------------------------------------------
// Download Cache & Pure-Node PKZIP Extractor
// ---------------------------------------------------------------------------

async function fetchCachedBuffer(filename, url, refresh = false) {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const filePath = path.join(CACHE_DIR, filename);
  if (!refresh && fs.existsSync(filePath) && fs.statSync(filePath).size > 0) {
    console.log(`  [cache] ${filename}`);
    return fs.readFileSync(filePath);
  }

  console.log(`  [fetch] ${url}`);
  let lastErr = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': USER_AGENT, Accept: '*/*' },
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} ${res.statusText} for ${url}`);
      }
      const buf = Buffer.from(await res.arrayBuffer());
      fs.writeFileSync(filePath, buf);
      return buf;
    } catch (err) {
      lastErr = err;
      if (attempt < 3) {
        await new Promise((r) => setTimeout(r, 1000 * attempt));
      }
    }
  }
  throw lastErr;
}

/**
 * Extracts a file from a standard PKZIP archive buffer using the Central Directory
 * and Node's built-in zlib.inflateRawSync (zero external dependencies on Windows).
 */
function extractSingleFileFromZip(zipBuf, targetEntryName) {
  let eocdOffset = -1;
  const minSearch = Math.max(0, zipBuf.length - 65558);
  for (let i = zipBuf.length - 22; i >= minSearch; i--) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('Invalid ZIP archive: End of Central Directory not found.');
  }

  const totalEntries = zipBuf.readUInt16LE(eocdOffset + 10);
  let cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);

  for (let e = 0; e < totalEntries; e++) {
    if (zipBuf.readUInt32LE(cdOffset) !== 0x02014b50) {
      throw new Error('Invalid ZIP Central Directory entry signature.');
    }
    const compressionMethod = zipBuf.readUInt16LE(cdOffset + 10);
    const compressedSize = zipBuf.readUInt32LE(cdOffset + 20);
    const fileNameLen = zipBuf.readUInt16LE(cdOffset + 28);
    const extraLen = zipBuf.readUInt16LE(cdOffset + 30);
    const commentLen = zipBuf.readUInt16LE(cdOffset + 32);
    const localHeaderOffset = zipBuf.readUInt32LE(cdOffset + 42);
    const entryName = zipBuf.toString('utf8', cdOffset + 46, cdOffset + 46 + fileNameLen);

    if (entryName === targetEntryName || entryName.endsWith('/' + targetEntryName)) {
      if (zipBuf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
        throw new Error('Invalid ZIP Local File Header signature.');
      }
      const localNameLen = zipBuf.readUInt16LE(localHeaderOffset + 26);
      const localExtraLen = zipBuf.readUInt16LE(localHeaderOffset + 28);
      const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
      const slice = zipBuf.subarray(dataStart, dataStart + compressedSize);

      if (compressionMethod === 0) return slice;
      if (compressionMethod === 8) return zlib.inflateRawSync(slice);
      throw new Error(`Unsupported ZIP compression method: ${compressionMethod}`);
    }

    cdOffset += 46 + fileNameLen + extraLen + commentLen;
  }
  throw new Error(`Entry "${targetEntryName}" not found inside ZIP archive.`);
}

// ---------------------------------------------------------------------------
// RFC 4180 CSV Parser (handles quoted commas, escaped quotes, embedded CRLF)
// ---------------------------------------------------------------------------

function parseCsvObjects(csvText) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < csvText.length; i++) {
    const ch = csvText[i];
    if (inQuotes) {
      if (ch === '"') {
        if (csvText[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      if (csvText[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  if (rows.length === 0) return [];

  const headers = rows[0].map((h) => h.trim().replace(/^\uFEFF/, ''));
  const out = [];
  for (let r = 1; r < rows.length; r++) {
    const cols = rows[r];
    if (cols.length === 1 && cols[0] === '') continue;
    const obj = {};
    for (let c = 0; c < headers.length; c++) {
      obj[headers[c]] = cols[c] ?? '';
    }
    out.push(obj);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Geography & Math Helpers
// ---------------------------------------------------------------------------

function haversineKm(lat1Deg, lon1Deg, lat2Deg, lon2Deg) {
  const toRad = Math.PI / 180;
  const dLat = (lat2Deg - lat1Deg) * toRad;
  const dLon = (lon2Deg - lon1Deg) * toRad;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1Deg * toRad) * Math.cos(lat2Deg * toRad) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.min(1, Math.sqrt(a)));
}

function clampInt(val, min, max) {
  return Math.max(min, Math.min(max, Math.round(val)));
}

function isPavedCommercialSurface(surfaceRaw, lengthFt, airportType) {
  const s = (surfaceRaw || '').trim().toUpperCase();
  if (!s) {
    return (airportType === 'large_airport' || airportType === 'medium_airport') && lengthFt >= 6000;
  }
  const unpavedTokens = [
    'TURF', 'GRS', 'GRASS', 'GRV', 'GRAVEL', 'DIRT', 'SAND', 'WATER',
    'CLAY', 'ICE', 'SNOW', 'UNPAV', 'EARTH', 'CORAL', 'MAT', 'SOIL', 'SILT', 'MUD',
  ];
  for (const bad of unpavedTokens) {
    if (s.includes(bad)) return false;
  }
  const pavedTokens = ['ASP', 'CON', 'BIT', 'PEM', 'PAV', 'TAR', 'MAC', 'SEAL', 'BRI', 'CEM'];
  for (const good of pavedTokens) {
    if (s.includes(good)) return true;
  }
  return false;
}

/**
 * Deterministic largest-remainder integer partitioning so co-terminal metro
 * populations sum to the exact same metro total across 100 / 300 / 1000 / 3000 / 5000 slices.
 */
function allocateMetroCatchment(totalPopulation, members) {
  if (members.length === 1) {
    return new Map([[members[0].iataCode, totalPopulation]]);
  }
  const weightSum = members.reduce((acc, m) => acc + m.hubWeight, 0);
  const provisional = members.map((m) => {
    const exact = (totalPopulation * m.hubWeight) / weightSum;
    const floorVal = Math.max(25000, Math.floor(exact));
    return { iataCode: m.iataCode, floorVal, frac: exact - Math.floor(exact) };
  });

  let currentSum = provisional.reduce((acc, p) => acc + p.floorVal, 0);
  if (currentSum <= totalPopulation) {
    let rem = totalPopulation - currentSum;
    provisional.sort((a, b) => b.frac - a.frac || a.iataCode.localeCompare(b.iataCode));
    for (let i = 0; i < provisional.length && rem > 0; i++) {
      provisional[i].floorVal += 1;
      rem--;
    }
  } else {
    const scale = totalPopulation / currentSum;
    for (const p of provisional) {
      p.floorVal = Math.max(10000, Math.round(p.floorVal * scale));
    }
  }

  return new Map(provisional.map((p) => [p.iataCode, p.floorVal]));
}

// ---------------------------------------------------------------------------
// Repo Inspection & Strict-Schema Auto-Adaptation
// ---------------------------------------------------------------------------

async function loadRepoConventions(aircraftSet = 'all') {
  let templateAircraftTypes = null;
  let idPrefix = 'AC_';
  let supportsMiddleEastRegion = false;
  let allowNegativeElevation = false;

  const mvpPath = path.join(REPO_ROOT, 'data', 'fixtures', 'catalog-mvp-100-v1.json');
  const m0Path = path.join(REPO_ROOT, 'data', 'fixtures', 'catalog-m0-v1.json');
  const templatePath = fs.existsSync(mvpPath) ? mvpPath : fs.existsSync(m0Path) ? m0Path : null;

  if (templatePath) {
    const parsed = JSON.parse(fs.readFileSync(templatePath, 'utf8'));
    if (Array.isArray(parsed.aircraftTypes) && parsed.aircraftTypes.length > 0) {
      templateAircraftTypes = parsed.aircraftTypes;
      const sampleId = String(parsed.aircraftTypes[0]?.id || '');
      if (sampleId.startsWith('ACT_')) idPrefix = 'ACT_';
      else if (sampleId.startsWith('AC_')) idPrefix = 'AC_';
    }
    if (Array.isArray(parsed.airports)) {
      const regions = new Set(parsed.airports.map((a) => a.region));
      if (regions.has('ME')) supportsMiddleEastRegion = true;
      if (parsed.airports.some((a) => a.elevationMeters < 0)) allowNegativeElevation = true;
    }
  }

  const fullRealAircraftTypes = buildRealAircraftCatalog({
    idPrefix,
    onlyInProduction: aircraftSet === 'modern',
    templateSample: templateAircraftTypes?.[0] ?? null,
  });

  let aircraftTypes;
  if (aircraftSet === 'template' && templateAircraftTypes) {
    aircraftTypes = templateAircraftTypes;
    console.log(`  [aircraft] Using ${aircraftTypes.length} legacy template aircraftTypes`);
  } else {
    aircraftTypes = fullRealAircraftTypes;
    console.log(
      `  [aircraft] Generated ${aircraftTypes.length} real commercial aircraft (${aircraftSet} set, prefix=${idPrefix})`,
    );
  }

  let CatalogBundleSchema = null;
  let estimateCapacityFn = null;

  const sharedDist = path.join(REPO_ROOT, 'packages', 'shared', 'dist', 'index.js');
  if (fs.existsSync(sharedDist)) {
    try {
      const sharedMod = await import(pathToFileURL(sharedDist).href);
      if (sharedMod.CatalogBundleSchema) {
        CatalogBundleSchema = sharedMod.CatalogBundleSchema;
      }
      if (sharedMod.RegionSchema?.options && Array.isArray(sharedMod.RegionSchema.options)) {
        supportsMiddleEastRegion = sharedMod.RegionSchema.options.includes('ME');
      }
    } catch {
      // Proceed without dist schema if packages/shared is not built yet
    }
  }

  const simDist = path.join(REPO_ROOT, 'packages', 'simulation', 'dist', 'index.js');
  if (fs.existsSync(simDist)) {
    try {
      const simMod = await import(pathToFileURL(simDist).href);
      if (typeof simMod.estimateAirportRunwayCapacity === 'function') {
        estimateCapacityFn = simMod.estimateAirportRunwayCapacity;
      }
    } catch {
      // Proceed with built-in capacity formula
    }
  }

  return {
    aircraftTypes,
    fullRealAircraftTypes,
    supportsMiddleEastRegion,
    allowNegativeElevation,
    CatalogBundleSchema,
    estimateCapacityFn,
  };
}

/**
 * Validates bundle against CatalogBundleSchema if built. If the repo's Zod schema currently
 * uses .strict() and rejects newly added extended physics keys before packages/shared is updated,
 * strips only the unrecognized keys (unless forceExtendedFields is set) and returns the list of
 * stripped keys so a sidecar physics file can be emitted cleanly.
 */
function validateAndAdaptBundle(bundle, CatalogBundleSchema, forceExtendedFields = false) {
  if (!CatalogBundleSchema || forceExtendedFields) {
    return { bundle, strippedAircraftKeys: [], strippedAirportKeys: [] };
  }

  const probe = {
    ...bundle,
    airports: bundle.airports.slice(0, 1),
    aircraftTypes: bundle.aircraftTypes.slice(0, 1),
  };
  const check = CatalogBundleSchema.safeParse(probe);
  if (check.success) {
    CatalogBundleSchema.parse(bundle);
    return { bundle, strippedAircraftKeys: [], strippedAirportKeys: [] };
  }

  const strippedAircraftSet = new Set();
  const strippedAirportSet = new Set();
  for (const issue of check.error.issues) {
    if (issue.code === 'unrecognized_keys' && Array.isArray(issue.keys)) {
      if (issue.path[0] === 'aircraftTypes') {
        for (const k of issue.keys) strippedAircraftSet.add(k);
      } else if (issue.path[0] === 'airports') {
        for (const k of issue.keys) strippedAirportSet.add(k);
      }
    }
  }

  if (strippedAircraftSet.size === 0 && strippedAirportSet.size === 0) {
    // Genuine validation failure on a core field — throw full Zod error
    CatalogBundleSchema.parse(bundle);
  }

  const adaptedAirports =
    strippedAirportSet.size > 0
      ? bundle.airports.map((a) => {
          const copy = { ...a };
          for (const k of strippedAirportSet) delete copy[k];
          return copy;
        })
      : bundle.airports;

  const adaptedAircraftTypes =
    strippedAircraftSet.size > 0
      ? bundle.aircraftTypes.map((ac) => {
          const copy = { ...ac };
          for (const k of strippedAircraftSet) delete copy[k];
          return copy;
        })
      : bundle.aircraftTypes;

  const adaptedBundle = {
    ...bundle,
    airports: adaptedAirports,
    aircraftTypes: adaptedAircraftTypes,
  };
  CatalogBundleSchema.parse(adaptedBundle);

  return {
    bundle: adaptedBundle,
    strippedAircraftKeys: Array.from(strippedAircraftSet),
    strippedAirportKeys: Array.from(strippedAirportSet),
  };
}

// ---------------------------------------------------------------------------
// World Bank Indicator Parsing
// ---------------------------------------------------------------------------

async function fetchWorldBankIndicatorByIso2(filenamePrefix, baseUrl, iso3ToIso2, refresh) {
  const firstBuf = await fetchCachedBuffer(`${filenamePrefix}-p1.json`, `${baseUrl}&page=1`, refresh);
  const firstJson = JSON.parse(firstBuf.toString('utf8'));
  const meta = firstJson[0] || { pages: 1 };
  const allRows = Array.isArray(firstJson[1]) ? [...firstJson[1]] : [];

  for (let p = 2; p <= (meta.pages || 1); p++) {
    const buf = await fetchCachedBuffer(`${filenamePrefix}-p${p}.json`, `${baseUrl}&page=${p}`, refresh);
    const parsed = JSON.parse(buf.toString('utf8'));
    if (Array.isArray(parsed[1])) allRows.push(...parsed[1]);
  }

  const byIso2 = new Map();
  for (const row of allRows) {
    if (row == null || row.value == null || !Number.isFinite(Number(row.value))) continue;
    const iso3 = String(row.countryiso3code || '').trim().toUpperCase();
    const rawId = String(row.country?.id || '').trim().toUpperCase();
    const iso2 = iso3ToIso2.get(iso3) || (/^[A-Z]{2}$/.test(rawId) ? rawId : null);
    if (!iso2) continue;

    const year = Number.parseInt(String(row.date || '0'), 10) || 0;
    const prev = byIso2.get(iso2);
    if (!prev || year > prev.year) {
      byIso2.set(iso2, { year, value: Number(row.value) });
    }
  }
  return new Map(Array.from(byIso2.entries()).map(([k, v]) => [k, v.value]));
}

// ---------------------------------------------------------------------------
// Optional Wikidata zh-CN Airport & City Lookup (--with-zh)
// ---------------------------------------------------------------------------

async function buildZhGeographyFile(selectedAirports, refresh) {
  const query = `
    SELECT ?iata ?airportLabelZh ?cityLabelZh WHERE {
      ?airport wdt:P238 ?iata .
      OPTIONAL { ?airport rdfs:label ?airportLabelZh FILTER(LANG(?airportLabelZh) = "zh-hans" || LANG(?airportLabelZh) = "zh-cn" || LANG(?airportLabelZh) = "zh") }
      OPTIONAL {
        ?airport wdt:P931 ?city .
        ?city rdfs:label ?cityLabelZh FILTER(LANG(?cityLabelZh) = "zh-hans" || LANG(?cityLabelZh) = "zh-cn" || LANG(?cityLabelZh) = "zh")
      }
    }
  `;
  const url = `https://query.wikidata.org/sparql?format=json&query=${encodeURIComponent(query)}`;
  const buf = await fetchCachedBuffer('wikidata-iata-zh.json', url, refresh);
  const json = JSON.parse(buf.toString('utf8'));

  const neededIata = new Set(selectedAirports.map((a) => a.iataCode));
  const airportsZh = {};

  for (const b of json.results?.bindings ?? []) {
    const iata = b.iata?.value?.trim().toUpperCase();
    if (iata && neededIata.has(iata)) {
      const entry = airportsZh[iata] || {};
      if (!entry.name && b.airportLabelZh?.value) entry.name = b.airportLabelZh.value;
      if (!entry.city && b.cityLabelZh?.value) entry.city = b.cityLabelZh.value;
      if (Object.keys(entry).length > 0) airportsZh[iata] = entry;
    }
  }

  const zhOutPath = path.join(REPO_ROOT, 'apps', 'web', 'src', 'i18n', 'locales', 'zh-CN', 'geography.json');
  fs.mkdirSync(path.dirname(zhOutPath), { recursive: true });
  fs.writeFileSync(zhOutPath, JSON.stringify({ airports: airportsZh }, null, 2) + '\n', 'utf8');
  console.log(`  [zh-CN] Wrote ${Object.keys(airportsZh).length} localized airports to ${zhOutPath}`);
}

// ---------------------------------------------------------------------------
// Main Pipeline
// ---------------------------------------------------------------------------

async function main() {
  const { tiers, refresh, withZh, outDir, aircraftSet, forceExtendedFields } = parseArgs(
    process.argv.slice(2),
  );
  const maxTier = Math.max(...tiers);

  console.log('1. Inspecting repository conventions & building real aircraft catalog...');
  const repo = await loadRepoConventions(aircraftSet);

  console.log('2. Fetching / reading cached open datasets...');
  const [
    airportsBuf,
    runwaysBuf,
    citiesZipBuf,
    timeZonesBuf,
    wbCountriesBuf,
  ] = await Promise.all([
    fetchCachedBuffer('ourairports-airports.csv', DATA_URLS.airportsCsv, refresh),
    fetchCachedBuffer('ourairports-runways.csv', DATA_URLS.runwaysCsv, refresh),
    fetchCachedBuffer('geonames-cities15000.zip', DATA_URLS.cities15000Zip, refresh),
    fetchCachedBuffer('geonames-timeZones.txt', DATA_URLS.timeZonesTxt, refresh),
    fetchCachedBuffer('worldbank-countries.json', DATA_URLS.wbCountriesJson, refresh),
  ]);

  const wbCountriesJson = JSON.parse(wbCountriesBuf.toString('utf8'));
  const iso3ToIso2 = new Map();
  for (const c of wbCountriesJson[1] ?? []) {
    if (c?.id && c?.iso2Code) {
      iso3ToIso2.set(String(c.id).toUpperCase(), String(c.iso2Code).toUpperCase());
    }
  }

  const [gdpByIso2, tourismByIso2] = await Promise.all([
    fetchWorldBankIndicatorByIso2('worldbank-gdp-ppp', DATA_URLS.wbGdpPppJson, iso3ToIso2, refresh),
    fetchWorldBankIndicatorByIso2('worldbank-tourism', DATA_URLS.wbTourismJson, iso3ToIso2, refresh),
  ]);

  console.log('3. Parsing timezones, cities15000, and paved runways...');
  const tzOffsetMinutesById = new Map();
  const tzLines = timeZonesBuf.toString('utf8').split(/\r?\n/);
  for (let i = 1; i < tzLines.length; i++) {
    const line = tzLines[i].trim();
    if (!line || line.startsWith('#')) continue;
    const cols = line.split('\t');
    if (cols.length >= 3) {
      const tzId = cols[1].trim();
      const janOffsetHours = Number.parseFloat(cols[2]);
      if (tzId && Number.isFinite(janOffsetHours)) {
        tzOffsetMinutesById.set(tzId, clampInt(janOffsetHours * 60, -720, 840));
      }
    }
  }

  const citiesTxt = extractSingleFileFromZip(citiesZipBuf, 'cities15000.txt').toString('utf8');
  const citiesByCountry = new Map();
  const countryPopTotals = new Map();
  for (const line of citiesTxt.split(/\r?\n/)) {
    if (!line) continue;
    const cols = line.split('\t');
    if (cols.length < 18) continue;
    const lat = Number.parseFloat(cols[4]);
    const lon = Number.parseFloat(cols[5]);
    const iso2 = (cols[8] || '').trim().toUpperCase();
    const pop = Number.parseInt(cols[14], 10) || 0;
    const tzId = (cols[17] || '').trim();
    if (!iso2 || !Number.isFinite(lat) || !Number.isFinite(lon)) continue;

    const city = {
      name: (cols[2] || cols[1] || '').trim(),
      utfName: (cols[1] || cols[2] || '').trim(),
      lat,
      lon,
      iso2,
      population: Math.max(0, pop),
      utcOffsetMinutes: tzOffsetMinutesById.get(tzId) ?? null,
    };
    let list = citiesByCountry.get(iso2);
    if (!list) {
      list = [];
      citiesByCountry.set(iso2, list);
    }
    list.push(city);
    countryPopTotals.set(iso2, (countryPopTotals.get(iso2) || 0) + city.population);
  }

  const runwaysRows = parseCsvObjects(runwaysBuf.toString('utf8'));
  const runwaysByAirportId = new Map();
  const runwaysByIdent = new Map();
  for (const rw of runwaysRows) {
    if (rw.closed === '1' || String(rw.closed).toLowerCase() === 'true') continue;
    const leIdent = (rw.le_ident || '').trim().toUpperCase();
    if (/^H\d/.test(leIdent) || leIdent.endsWith('W')) continue;

    const entry = {
      surface: rw.surface || '',
      lengthFt: Number.parseFloat(rw.length_ft) || 0,
    };
    if (rw.airport_ref) {
      const list = runwaysByAirportId.get(rw.airport_ref) || [];
      list.push(entry);
      runwaysByAirportId.set(rw.airport_ref, list);
    }
    if (rw.airport_ident) {
      const list = runwaysByIdent.get(rw.airport_ident) || [];
      list.push(entry);
      runwaysByIdent.set(rw.airport_ident, list);
    }
  }

  console.log('4. Filtering & deduplicating commercial IATA airports...');
  const airportRows = parseCsvObjects(airportsBuf.toString('utf8'));
  const bestByIata = new Map();

  for (const row of airportRows) {
    const type = (row.type || '').trim();
    if (type !== 'large_airport' && type !== 'medium_airport' && type !== 'small_airport') continue;

    const scheduled = (row.scheduled_service || '').trim().toLowerCase() === 'yes';
    const iata = (row.iata_code || '').trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(iata)) continue;
    if (!scheduled && type !== 'large_airport') continue;

    const lat = Number.parseFloat(row.latitude_deg);
    const lon = Number.parseFloat(row.longitude_deg);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < -85 || lat > 85) continue;

    const iso2 = (row.iso_country || '').trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(iso2)) continue;

    const rawRunways = runwaysByAirportId.get(row.id) || runwaysByIdent.get(row.ident) || [];
    const pavedLengthsMeters = [];
    for (const rw of rawRunways) {
      if (isPavedCommercialSurface(rw.surface, rw.lengthFt, type)) {
        const meters = rw.lengthFt > 0 ? Math.round(rw.lengthFt * 0.3048) : 0;
        if (meters >= 1100 || (meters === 0 && type !== 'small_airport')) {
          pavedLengthsMeters.push(meters);
        }
      }
    }

    if (type === 'small_airport') {
      const maxSmallMeters = pavedLengthsMeters.length ? Math.max(...pavedLengthsMeters) : 0;
      if (!scheduled || maxSmallMeters < 1400) continue;
    }

    let physicalPavedCount = pavedLengthsMeters.length;
    let longestRunwayMeters = pavedLengthsMeters.length ? Math.max(...pavedLengthsMeters) : 0;
    if (physicalPavedCount === 0) {
      if (type === 'small_airport') continue;
      physicalPavedCount = 1;
      longestRunwayMeters = type === 'large_airport' ? 3200 : 2100;
    } else if (longestRunwayMeters < 1200) {
      longestRunwayMeters = type === 'large_airport' ? 3200 : 2000;
    }

    const runwayCount = clampInt(physicalPavedCount, 1, 5);
    const dedupeScore =
      (scheduled ? 1_000_000 : 0) +
      (type === 'large_airport' ? 500_000 : type === 'medium_airport' ? 200_000 : 0) +
      runwayCount * 20_000 +
      longestRunwayMeters;

    const prev = bestByIata.get(iata);
    if (!prev || dedupeScore > prev.dedupeScore || (dedupeScore === prev.dedupeScore && row.ident < prev.ident)) {
      bestByIata.set(iata, {
        rawId: row.id,
        ident: (row.ident || '').trim().toUpperCase(),
        type,
        scheduled,
        iataCode: iata,
        rawIcao: (row.icao_code || '').trim().toUpperCase(),
        rawGps: (row.gps_code || '').trim().toUpperCase(),
        name: (row.name || `${iata} Airport`).trim(),
        municipality: (row.municipality || '').trim(),
        iso2,
        continent: (row.continent || 'AS').trim().toUpperCase(),
        lat,
        lon,
        elevationFt: Number.parseFloat(row.elevation_ft) || 0,
        runwayCount,
        longestRunwayMeters,
        dedupeScore,
      });
    }
  }

  const candidates = Array.from(bestByIata.values());
  console.log(`  [airports] Eligible unique commercial IATA candidates: ${candidates.length}`);
  const effectiveMaxTier = Math.min(candidates.length, maxTier);

  // Assign unique 4-letter uppercase ICAO codes
  const usedIcao = new Set();
  candidates.sort((a, b) => b.dedupeScore - a.dedupeScore || a.iataCode.localeCompare(b.iataCode));
  for (const apt of candidates) {
    const probes = [apt.rawIcao, apt.rawGps, apt.ident, `X${apt.iataCode}`, `Z${apt.iataCode}`];
    let chosen = null;
    for (const p of probes) {
      if (/^[A-Z]{4}$/.test(p) && !usedIcao.has(p)) {
        chosen = p;
        break;
      }
    }
    if (!chosen) {
      for (const ch of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') {
        const synth = `${ch}${apt.iataCode}`;
        if (!usedIcao.has(synth)) {
          chosen = synth;
          break;
        }
      }
    }
    usedIcao.add(chosen);
    apt.icaoCode = chosen;
  }

  console.log('5. Building same-country 75 km metro clusters & matching cities/timezones...');
  const airportsByCountry = new Map();
  for (const apt of candidates) {
    const list = airportsByCountry.get(apt.iso2) || [];
    list.push(apt);
    airportsByCountry.set(apt.iso2, list);
  }

  const metroClusters = new Map();
  for (const [iso2, list] of airportsByCountry.entries()) {
    list.sort((a, b) => b.dedupeScore - a.dedupeScore || a.iataCode.localeCompare(b.iataCode));
    const countryClusters = [];
    for (const apt of list) {
      let bestCluster = null;
      let bestDist = Infinity;
      for (const cl of countryClusters) {
        const d = haversineKm(apt.lat, apt.lon, cl.anchorLat, cl.anchorLon);
        if (d <= 75 && d < bestDist) {
          bestDist = d;
          bestCluster = cl;
        }
      }
      if (!bestCluster) {
        bestCluster = {
          clusterId: `METRO_${iso2}_${apt.iataCode}`,
          iso2,
          anchorLat: apt.lat,
          anchorLon: apt.lon,
          cityPopulationSum: 0,
          members: [],
        };
        countryClusters.push(bestCluster);
        metroClusters.set(bestCluster.clusterId, bestCluster);
      }
      apt.clusterId = bestCluster.clusterId;
      bestCluster.members.push(apt);
    }

    const countryCities = citiesByCountry.get(iso2) || [];
    for (const city of countryCities) {
      let nearestApt = null;
      let nearestKm = Infinity;
      for (const apt of list) {
        const d = haversineKm(city.lat, city.lon, apt.lat, apt.lon);
        if (d < nearestKm) {
          nearestKm = d;
          nearestApt = apt;
        }
      }
      if (nearestApt && nearestKm <= 85) {
        const cl = metroClusters.get(nearestApt.clusterId);
        cl.cityPopulationSum += city.population;
      }
    }

    for (const apt of list) {
      let nearestCity = null;
      let nearestKm = Infinity;
      for (const city of countryCities) {
        const d = haversineKm(apt.lat, apt.lon, city.lat, city.lon);
        if (d < nearestKm) {
          nearestKm = d;
          nearestCity = city;
        }
      }
      apt.city =
        apt.municipality ||
        (nearestCity && nearestKm <= 120 ? nearestCity.utfName : '') ||
        apt.name.replace(/\s+(International\s+)?Airport$/i, '').trim() ||
        apt.iataCode;

      const fallbackLonOffset = clampInt(Math.round(apt.lon / 15) * 60, -720, 840);
      apt.utcOffsetMinutes =
        nearestCity && nearestCity.utcOffsetMinutes !== null ? nearestCity.utcOffsetMinutes : fallbackLonOffset;
    }
  }

  for (const cl of metroClusters.values()) {
    const maxMemberFloor = cl.members.some((m) => m.type === 'large_airport') ? 350_000 : 120_000;
    cl.pooledPopulation = clampInt(Math.max(cl.cityPopulationSum, maxMemberFloor), 100_000, 42_000_000);
  }

  console.log('6. Calibrating economic multipliers, runway capacities & globally stratified ranking...');
  for (const apt of candidates) {
    let region = apt.continent;
    if (region === 'AN') region = 'SA';
    if (repo.supportsMiddleEastRegion && MIDDLE_EAST_ISO2.has(apt.iso2)) {
      region = 'ME';
    } else if (!['NA', 'SA', 'EU', 'AF', 'AS', 'OC'].includes(region)) {
      region = 'AS';
    }
    apt.region = region;

    const gdpPpp = gdpByIso2.get(apt.iso2) ?? 22_000;
    apt.incomeIndexBps = clampInt(10000 + 1350 * Math.log2(Math.max(2500, gdpPpp) / 24_000), 7000, 14000);

    const arrivals = tourismByIso2.get(apt.iso2);
    const urbanPop = Math.max(250_000, countryPopTotals.get(apt.iso2) || 2_000_000);
    let tourismBps = 10200;
    if (arrivals && arrivals > 0) {
      const ratio = arrivals / urbanPop;
      tourismBps = 10300 + 850 * Math.log2(Math.max(0.03, ratio) / 0.4);
    }
    if (apt.region === 'OC' && urbanPop < 2_000_000) tourismBps += 1200;
    apt.tourismIndexBps = clampInt(tourismBps, 8500, 14500);

    apt.runwayEfficiencyBps =
      apt.type === 'large_airport' && apt.longestRunwayMeters >= 3300
        ? 9000
        : apt.longestRunwayMeters >= 2100
          ? 8500
          : 8000;

    if (repo.estimateCapacityFn) {
      const cap = repo.estimateCapacityFn({
        runwayCount: apt.runwayCount,
        longestRunwayMeters: apt.longestRunwayMeters,
        runwayEfficiencyBps: apt.runwayEfficiencyBps,
      });
      apt.movementsPerHour = cap.movementsPerHour ?? cap.c60 ?? Math.round((apt.runwayCount * 40 * apt.runwayEfficiencyBps) / 10000);
      apt.movementsPer15Minutes = cap.movementsPer15Minutes ?? cap.c15 ?? Math.ceil(apt.movementsPerHour / 3);
    } else {
      apt.movementsPerHour = Math.max(1, Math.round((apt.runwayCount * 40 * apt.runwayEfficiencyBps) / 10000));
      apt.movementsPer15Minutes = Math.max(1, Math.ceil(apt.movementsPerHour / 3));
    }

    const rawFee =
      (45_000 + apt.movementsPerHour * 1450 + (apt.type === 'large_airport' ? 28_000 : 0)) *
      (apt.incomeIndexBps / 10500);
    const feeCents = clampInt(Math.round(rawFee / 5000) * 5000, 55_000, 250_000);
    apt.departureFeeCents = feeCents;
    apt.arrivalFeeCents = feeCents;

    apt.hubWeight =
      (apt.type === 'large_airport' ? 2.2 : apt.type === 'medium_airport' ? 1.0 : 0.45) *
      apt.movementsPerHour *
      Math.sqrt(Math.max(1200, apt.longestRunwayMeters) / 2500);
  }

  for (const cl of metroClusters.values()) {
    const alloc = allocateMetroCatchment(cl.pooledPopulation, cl.members);
    for (const m of cl.members) {
      m.baseSharePop = alloc.get(m.iataCode) || 100_000;
    }
  }

  const primaryGatewayIataByCountry = new Set();
  for (const list of airportsByCountry.values()) {
    list.sort((a, b) => b.baseSharePop * b.hubWeight - a.baseSharePop * a.hubWeight);
    if (list[0]) primaryGatewayIataByCountry.add(list[0].iataCode);
  }

  for (const apt of candidates) {
    const demandTerm = (apt.baseSharePop / 1_000_000) * (apt.incomeIndexBps / 10000);
    const gatewayMult = primaryGatewayIataByCountry.has(apt.iataCode) ? 1.38 : 1.0;
    const flagshipBoost = GLOBAL_FLAGSHIP_IATA.has(apt.iataCode) ? 250 : 0;
    const typeMult = apt.type === 'large_airport' ? 2.4 : apt.type === 'medium_airport' ? 1.0 : 0.25;
    apt.globalScore =
      flagshipBoost +
      gatewayMult * typeMult * (demandTerm * 14 + apt.movementsPerHour * 0.55 + apt.longestRunwayMeters / 400);
  }

  const quotaWeights = repo.supportsMiddleEastRegion
    ? { NA: 0.24, EU: 0.23, AS: 0.24, ME: 0.06, SA: 0.09, AF: 0.08, OC: 0.06 }
    : { NA: 0.24, EU: 0.24, AS: 0.29, SA: 0.09, AF: 0.08, OC: 0.06 };

  const queuesByRegion = new Map();
  for (const r of Object.keys(quotaWeights)) queuesByRegion.set(r, []);
  for (const apt of candidates) {
    const q = queuesByRegion.get(apt.region) || queuesByRegion.get('AS');
    q.push(apt);
  }
  for (const q of queuesByRegion.values()) {
    q.sort((a, b) => b.globalScore - a.globalScore || a.iataCode.localeCompare(b.iataCode));
  }

  const ranked = [];
  const cursors = new Map(Array.from(queuesByRegion.keys()).map((r) => [r, 0]));
  while (ranked.length < effectiveMaxTier) {
    let bestRegion = null;
    let bestDeficit = -Infinity;
    const nextRank = ranked.length + 1;

    for (const [region, weight] of Object.entries(quotaWeights)) {
      const q = queuesByRegion.get(region);
      const idx = cursors.get(region);
      if (idx >= q.length) continue;
      const targetCount = nextRank * weight;
      const deficit = targetCount - idx;
      if (deficit > bestDeficit) {
        bestDeficit = deficit;
        bestRegion = region;
      }
    }
    if (!bestRegion) break;
    const idx = cursors.get(bestRegion);
    ranked.push(queuesByRegion.get(bestRegion)[idx]);
    cursors.set(bestRegion, idx + 1);
  }

  console.log('7. Emitting nested CatalogBundle fixtures with ISO country codes & real aircraft...');
  fs.mkdirSync(outDir, { recursive: true });

  let loggedStrictStripNotice = false;
  let wroteSidecarPhysics = false;

  for (const tier of tiers) {
    const slice = ranked.slice(0, tier);
    const sliceByCluster = new Map();
    for (const apt of slice) {
      const list = sliceByCluster.get(apt.clusterId) || [];
      list.push(apt);
      sliceByCluster.set(apt.clusterId, list);
    }

    const tierPopByIata = new Map();
    for (const [clusterId, members] of sliceByCluster.entries()) {
      const cl = metroClusters.get(clusterId);
      const alloc = allocateMetroCatchment(cl.pooledPopulation, members);
      for (const [iata, pop] of alloc.entries()) tierPopByIata.set(iata, pop);
    }

    const formattedAirports = slice.map((apt) => {
      const rawElevMeters = Math.round(apt.elevationFt * 0.3048);
      const elevationMeters = repo.allowNegativeElevation ? rawElevMeters : Math.max(0, rawElevMeters);
      return {
        id: `APT_${apt.iataCode}`,
        iataCode: apt.iataCode,
        icaoCode: apt.icaoCode,
        name: apt.name,
        city: apt.city,
        country: apt.iso2,
        region: apt.region,
        latitudeMicrodeg: clampInt(apt.lat * 1_000_000, -90_000_000, 90_000_000),
        longitudeMicrodeg: clampInt(apt.lon * 1_000_000, -180_000_000, 180_000_000),
        elevationMeters,
        plateauCategory: classifyAirportPlateauCategory(elevationMeters),
        populationCatchment: tierPopByIata.get(apt.iataCode),
        incomeIndexBps: apt.incomeIndexBps,
        tourismIndexBps: apt.tourismIndexBps,
        runwayCount: apt.runwayCount,
        longestRunwayMeters: apt.longestRunwayMeters,
        runwayEfficiencyBps: apt.runwayEfficiencyBps,
        capacityProvenance: 'estimated',
        capacitySourceVersion: 'ourairports-paved-est-v1',
        movementsPerHour: apt.movementsPerHour,
        movementsPer15Minutes: apt.movementsPer15Minutes,
        departureFeeCents: apt.departureFeeCents,
        arrivalFeeCents: apt.arrivalFeeCents,
        utcOffsetMinutes: apt.utcOffsetMinutes,
      };
    });

    const rawBundle = {
      catalogId: `cat-real-iata-${tier}-v1`,
      version: '1.1.0-real-iata-aircraft',
      provenance: 'ourairports-public-domain+geonames-cc-by-4.0+worldbank-cc-by-4.0+open-aircraft-specs-v1',
      licenseId: 'PUBLIC-DOMAIN-AND-CC-BY-4.0',
      airports: formattedAirports,
      aircraftTypes: repo.aircraftTypes,
    };

    const { bundle, strippedAircraftKeys, strippedAirportKeys } = validateAndAdaptBundle(
      rawBundle,
      repo.CatalogBundleSchema,
      forceExtendedFields,
    );

    if ((strippedAircraftKeys.length > 0 || strippedAirportKeys.length > 0) && !loggedStrictStripNotice) {
      loggedStrictStripNotice = true;
      console.log(
        `  [schema] Current strict CatalogBundleSchema stripped ${strippedAircraftKeys.length} extended aircraft keys and ${strippedAirportKeys.length} extended airport keys (re-run after extending packages/shared or pass --force-extended-fields).`,
      );
    }

    if ((strippedAircraftKeys.length > 0 || strippedAirportKeys.length > 0) && !wroteSidecarPhysics) {
      wroteSidecarPhysics = true;
      const sidecarPath = path.join(outDir, 'aircraft-physics-v1.json');
      fs.writeFileSync(
        sidecarPath,
        JSON.stringify(
          {
            version: '1.0.0',
            seatClasses: SEAT_CLASS_SPECS,
            aircraftTypes: repo.fullRealAircraftTypes,
          },
          null,
          2,
        ) + '\n',
        'utf8',
      );
      console.log(`  [wrote] ${path.relative(REPO_ROOT, sidecarPath)} (full seat + mass/Breguet/plateau physics)`);
    }

    const outPath = path.join(outDir, `catalog-real-iata-${tier}-v1.json`);
    fs.writeFileSync(outPath, JSON.stringify(bundle, null, 2) + '\n', 'utf8');

    const regionCounts = {};
    for (const a of bundle.airports) {
      regionCounts[a.region] = (regionCounts[a.region] || 0) + 1;
    }
    console.log(
      `  [wrote] ${path.relative(REPO_ROOT, outPath)} (${bundle.airports.length} airports, ${bundle.aircraftTypes.length} aircraft) regions=${JSON.stringify(regionCounts)}`,
    );
  }

  if (withZh) {
    console.log('8. Building zh-CN airport/city localization dictionary from Wikidata...');
    await buildZhGeographyFile(ranked.slice(0, maxTier), refresh);
  }

  console.log('Done.');
}

function isExecutedDirectly() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(__filename);
  } catch {
    return path.resolve(process.argv[1]) === __filename;
  }
}

if (isExecutedDirectly()) {
  main().catch((err) => {
    console.error('\n[ERROR] Failed to build real-IATA catalogs:', err);
    process.exit(1);
  });
}
