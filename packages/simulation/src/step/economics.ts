import {
  COST_SCALE_BIGINT,
  DAYS_PER_WEEK,
  DEFAULT_AIRLINE_POLICY,
  MINUTES_PER_WEEK,
  compareCodepoint,
  computeBlockFuelBurnKg,
  computeConfiguredCabinStats,
  divRoundHalfAwayFromZero,
  hasRealAircraftPhysics,
  resolveAircraftCabinConfig,
  type AircraftCabinConfig,
  type AircraftTypeFixture,
  type AirlineId,
  type AirlinePolicyState,
  type AirportFixture,
  type CabinClass4,
  type CarrierPositioningMode,
  type DistanceMeters,
  type SimMinute,
} from '@airline-tycoon/shared';
import {
  SALARY_TIER_PHYSICS,
  computeLegHandlingAndCateringCostCents,
} from './brandReputation.js';
import {
  DEFAULT_EXTRA_BASE_WEEKLY_OVERHEAD_CENTS,
  DEFAULT_WEEKLY_OVERHEAD_CENTS,
  computeTotalEquityCents,
} from '../ledger/index.js';
import type {
  AirlineStatus,
  WeeklyAirlineMetricsBucket,
  WeeklyMetricsAccumulator,
  WorldState,
} from '../world/index.js';

/** Default jet fuel price in cents per kg (GAME_DESIGN.md §7 provisional gameplay default). */
export const DEFAULT_FUEL_PRICE_CENTS_PER_KG = 90n;

/** Default passenger service cost in cents per boarded passenger (GAME_DESIGN.md §7). */
export const DEFAULT_PASSENGER_SERVICE_CENTS = 1_500n;

export interface SimulationEconomicConfig {
  readonly fuelPriceCentsPerKg: bigint;
  readonly passengerServiceCents: bigint;
  readonly weeklyOverheadCents: bigint;
  readonly extraBaseWeeklyOverheadCents: bigint;
  readonly permittedFinancingCents: bigint;
}

export const DEFAULT_ECONOMIC_CONFIG: SimulationEconomicConfig = {
  fuelPriceCentsPerKg: DEFAULT_FUEL_PRICE_CENTS_PER_KG,
  passengerServiceCents: DEFAULT_PASSENGER_SERVICE_CENTS,
  weeklyOverheadCents: DEFAULT_WEEKLY_OVERHEAD_CENTS,
  extraBaseWeeklyOverheadCents: DEFAULT_EXTRA_BASE_WEEKLY_OVERHEAD_CENTS,
  permittedFinancingCents: 0n,
} as const;

export interface LegOperatingCostBreakdown {
  readonly totalFuelMicroKg: bigint;
  readonly fuelCostCents: bigint;
  readonly crewCostCents: bigint;
  readonly maintenanceCostCents: bigint;
  readonly airportFeeCents: bigint;
  readonly passengerServiceCostCents: bigint;
  readonly totalOperatingCostCents: bigint;
}

/**
 * Computes exact deterministic integer leg operating costs (GAME_DESIGN.md §7):
 * - Fuel: fixedFuelKg + distanceKm * burnKgPerKm, priced at fuelPriceCentsPerKg
 * - Crew & maintenance: round(blockMinutes * hourlyRateCents / 60)
 * - Airport fees: origin.departureFeeCents + destination.arrivalFeeCents
 * - Passenger service: boardedPassengers * passengerServiceCents
 * Empty flights (boardedPassengers = 0) still pay fuel, crew, maintenance, and airport fees.
 */
export function computeLegOperatingCost(params: {
  readonly aircraftType: AircraftTypeFixture;
  readonly origin: AirportFixture;
  readonly destination: AirportFixture;
  readonly distanceMeters: DistanceMeters;
  readonly blockMinutes: number;
  readonly boardedPassengers: number;
  readonly cabinConfig?: AircraftCabinConfig | undefined;
  readonly fuelPriceCentsPerKg?: bigint;
  readonly passengerServiceCents?: bigint;
  readonly carrierPositioningMode?: CarrierPositioningMode | undefined;
  readonly maintCommonalityMultiplierBps?: number | undefined;
  readonly crewCommonalityMultiplierBps?: number | undefined;
  readonly policy?: AirlinePolicyState | undefined;
  readonly boardedPassengersByCabin?: Partial<Readonly<Record<CabinClass4, number>>> | undefined;
}): LegOperatingCostBreakdown {
  const {
    aircraftType,
    origin,
    destination,
    distanceMeters,
    blockMinutes,
    boardedPassengers,
    cabinConfig,
  } = params;

  if (!Number.isSafeInteger(blockMinutes) || blockMinutes <= 0) {
    throw new RangeError(`blockMinutes must be a positive safe integer, received ${String(blockMinutes)}`);
  }
  if (!Number.isSafeInteger(boardedPassengers) || boardedPassengers < 0) {
    throw new RangeError(
      `boardedPassengers must be a nonnegative safe integer, received ${String(boardedPassengers)}`,
    );
  }

  const fuelPrice = params.fuelPriceCentsPerKg ?? DEFAULT_FUEL_PRICE_CENTS_PER_KG;
  const paxServiceRate = params.passengerServiceCents ?? DEFAULT_PASSENGER_SERVICE_CENTS;

  let totalFuelMicroKg: bigint;
  if (hasRealAircraftPhysics(aircraftType)) {
    // Deterministic Breguet mission fuel burn from actual boarded passengers' Zero-Fuel Weight.
    const effectiveConfig = resolveAircraftCabinConfig(aircraftType, cabinConfig);
    const cabinStats = computeConfiguredCabinStats(
      aircraftType,
      effectiveConfig.sections,
      boardedPassengers,
    );
    const burn = computeBlockFuelBurnKg(aircraftType, cabinStats.zeroFuelWeightKg, distanceMeters);
    totalFuelMicroKg = BigInt(burn.tripFuelBurnKg) * 1_000_000n;
  } else {
    // Legacy linear fuel fallback for catalogs without Breguet physics:
    // fixedFuelKgMilli [10^-3 kg] * 1000 = [10^-6 kg]; distanceMeters [m] * fuelBurnKgPerKmMilli [10^-3 kg / 10^3 m] = [10^-6 kg].
    totalFuelMicroKg =
      BigInt(aircraftType.fixedFuelKgMilli) * 1_000n +
      BigInt(distanceMeters) * BigInt(aircraftType.fuelBurnKgPerKmMilli);
  }

  const fuelCostCents = divRoundHalfAwayFromZero(totalFuelMicroKg * fuelPrice, 1_000_000n);
  const isV1 = params.carrierPositioningMode === 'v1';
  let crewCostCents: bigint;
  let maintenanceCostCents: bigint;
  let passengerServiceCostCents: bigint;

  if (isV1) {
    const effPolicy = params.policy ?? DEFAULT_AIRLINE_POLICY;
    const maintMultBps = BigInt(params.maintCommonalityMultiplierBps ?? 10_000);
    const crewMultBps = BigInt(params.crewCommonalityMultiplierBps ?? 10_000);
    const salaryMultBps = BigInt(
      SALARY_TIER_PHYSICS[effPolicy.salaryTier].salaryTierMultiplierBps,
    );
    const effectiveCrewPerBlockHour = divRoundHalfAwayFromZero(
      BigInt(aircraftType.crewCentsPerBlockHour) * crewMultBps * salaryMultBps,
      100_000_000n,
    );
    const effectiveMaintPerBlockHour = divRoundHalfAwayFromZero(
      BigInt(aircraftType.maintenanceCentsPerBlockHour) * maintMultBps,
      10_000n,
    );
    crewCostCents = divRoundHalfAwayFromZero(
      BigInt(blockMinutes) * effectiveCrewPerBlockHour,
      60n,
    );
    maintenanceCostCents = divRoundHalfAwayFromZero(
      BigInt(blockMinutes) * effectiveMaintPerBlockHour,
      60n,
    );
    passengerServiceCostCents = computeLegHandlingAndCateringCostCents({
      policy: effPolicy,
      blockMinutes,
      boardedPassengers,
      ...(params.boardedPassengersByCabin !== undefined
        ? { boardedPassengersByCabin: params.boardedPassengersByCabin }
        : {}),
      aircraftType,
      ...(cabinConfig !== undefined ? { cabinConfig } : {}),
    });
  } else {
    crewCostCents = divRoundHalfAwayFromZero(
      BigInt(blockMinutes) * BigInt(aircraftType.crewCentsPerBlockHour),
      60n,
    );
    maintenanceCostCents = divRoundHalfAwayFromZero(
      BigInt(blockMinutes) * BigInt(aircraftType.maintenanceCentsPerBlockHour),
      60n,
    );
    passengerServiceCostCents = BigInt(boardedPassengers) * paxServiceRate;
  }
  const airportFeeCents = BigInt(origin.departureFeeCents) + BigInt(destination.arrivalFeeCents);

  const totalOperatingCostCents =
    fuelCostCents +
    crewCostCents +
    maintenanceCostCents +
    airportFeeCents +
    passengerServiceCostCents;

  return {
    totalFuelMicroKg,
    fuelCostCents,
    crewCostCents,
    maintenanceCostCents,
    airportFeeCents,
    passengerServiceCostCents,
    totalOperatingCostCents,
  };
}

export function createEmptyWeeklyBucket(): WeeklyAirlineMetricsBucket {
  return {
    offeredSeats: 0n,
    boardedSeats: 0n,
    rpkMeters: 0n,
    askMeters: 0n,
    legRevenueCents: 0n,
    ancillaryRevenueCents: 0n,
    legOperatingCostCents: 0n,
    disposalGainOrLossCents: 0n,
    blockMinutesFlown: 0,
    flightsCompleted: 0,
    baseReturns: 0,
    localPassengers: 0n,
    throughPassengers: 0n,
    transferPassengers: 0n,
    completedOdTrips: 0n,
    departuresByAirport: {},
    completedOdTripsByMarket: {},
  };
}

export function createEmptyWeekAccumulator(weekIndex: number): WeeklyMetricsAccumulator {
  return {
    weekIndex,
    byAirline: {},
  };
}

export function getOrCreateWeekAccumulator(
  state: WorldState,
  weekIndex: number,
): WeeklyMetricsAccumulator {
  if (state.weekAccumulator && state.weekAccumulator.weekIndex === weekIndex) {
    return state.weekAccumulator;
  }
  return createEmptyWeekAccumulator(weekIndex);
}

export function updateAirlineWeekBucket(
  accumulator: WeeklyMetricsAccumulator,
  airlineId: AirlineId,
  updater: (prev: WeeklyAirlineMetricsBucket) => WeeklyAirlineMetricsBucket,
): WeeklyMetricsAccumulator {
  const prev = accumulator.byAirline[airlineId] ?? createEmptyWeeklyBucket();
  return {
    ...accumulator,
    byAirline: {
      ...accumulator.byAirline,
      [airlineId]: updater(prev),
    },
  };
}

/**
 * Airline-level KPI report emitted at weekly accounting close (GAME_DESIGN.md §7).
 * All ratio fields use deterministic integer/fixed-point units and return null on zero denominators.
 * Operational CASK explicitly excludes one-off aircraft disposal gain/loss.
 */
export interface AirlineWeekReport {
  readonly airlineId: AirlineId;
  readonly weekIndex: number;
  readonly status: AirlineStatus;
  readonly offeredSeats: bigint;
  readonly boardedSeats: bigint;
  /** Load factor in basis points (0..10000), null when offeredSeats === 0. */
  readonly loadFactorBps: number | null;
  readonly rpkMeters: bigint;
  readonly askMeters: bigint;
  /** Rounded Revenue Passenger Kilometers (km). */
  readonly rpk: bigint;
  /** Rounded Available Seat Kilometers (km). */
  readonly ask: bigint;
  /** Yield = ticketRevenueCents / RPK(km) scaled by COST_SCALE (10^6), null when RPK === 0. */
  readonly yield: bigint | null;
  /** RASK = ticketRevenueCents / ASK(km) scaled by COST_SCALE (10^6), null when ASK === 0. */
  readonly rask: bigint | null;
  /**
   * Operational CASK = (legOperatingCostCents + weeklyOverheadCents + weeklyDepreciationCents) / ASK(km)
   * scaled by COST_SCALE (10^6), excluding one-off aircraft disposal gain/loss; null when ASK === 0.
   */
  readonly cask: bigint | null;
  readonly ticketRevenueCents: bigint;
  readonly ancillaryRevenueCents: bigint;
  readonly legOperatingCostCents: bigint;
  readonly weeklyOverheadCents: bigint;
  readonly weeklyDepreciationCents: bigint;
  readonly operationalCostCents: bigint;
  readonly disposalGainOrLossCents: bigint;
  readonly operationalProfitCents: bigint;
  readonly netProfitCents: bigint;
  readonly endingCashCents: bigint;
  readonly endingEquityCents: bigint;
  readonly completedOdTrips: bigint;
  /** Overall network market share on completed OD trips in bps (0..10000), null when total completed OD trips === 0. */
  readonly marketShareBps: number | null;
  /** Per-OD-market share on completed OD trips in bps (0..10000) keyed by "originId:destinationId". */
  readonly marketShareByOdBps: Readonly<Record<string, number>>;
  readonly localPassengers: bigint;
  readonly throughPassengers: bigint;
  readonly transferPassengers: bigint;
  readonly localPassengerShareBps: number | null;
  readonly throughPassengerShareBps: number | null;
  readonly transferPassengerShareBps: number | null;
  readonly activeAircraftCount: number;
  readonly blockMinutesFlown: number;
  /** Fleet utilization in bps (blockMinutesFlown / (activeAircraftCount * 10080)), null when activeAircraftCount === 0. */
  readonly aircraftUtilizationBps: number | null;
  readonly flightsCompleted: number;
  readonly baseReturns: number;
  /** Revenue per active aircraft day in cents, null when activeAircraftCount === 0. */
  readonly revenuePerAircraftDayCents: bigint | null;
  /** Herfindahl-Hirschman Index (0..10000 bps) over completed departures by origin airport, null when flightsCompleted === 0. */
  readonly airportConcentrationHhiBps: number | null;
  /** Share of departures at the busiest origin airport in bps (0..10000), null when flightsCompleted === 0. */
  readonly topAirportShareBps: number | null;
  readonly departuresByAirport: Readonly<Record<string, number>>;
}

export interface WeekReport {
  readonly weekIndex: number;
  readonly weekStartMinute: SimMinute;
  readonly weekEndMinute: SimMinute;
  readonly totalCompletedOdTrips: bigint;
  readonly bankruptAirlineIds: readonly AirlineId[];
  readonly airlines: Readonly<Record<string, AirlineWeekReport>>;
}

export function buildWeekReport(params: {
  readonly state: WorldState;
  readonly weekIndex: number;
  readonly weekStartMinute: SimMinute;
  readonly weekEndMinute: SimMinute;
  readonly accumulator: WeeklyMetricsAccumulator;
  readonly overheadByAirlineCents: Readonly<Record<string, bigint>>;
  readonly depreciationByAirlineCents: Readonly<Record<string, bigint>>;
}): WeekReport {
  const {
    state,
    weekIndex,
    weekStartMinute,
    weekEndMinute,
    accumulator,
    overheadByAirlineCents,
    depreciationByAirlineCents,
  } = params;

  const sortedAirlineIds = Object.keys(state.airlines).sort(compareCodepoint);

  // Aggregate total completed OD trips globally and per-OD market across all airlines (attributed to nestOwnerAirlineId).
  let totalCompletedOdTrips = 0n;
  const totalOdTripsByMarket = new Map<string, bigint>();

  for (const airlineId of sortedAirlineIds) {
    const bucket = accumulator.byAirline[airlineId];
    if (!bucket) continue;
    totalCompletedOdTrips += bucket.completedOdTrips;
    for (const [odKey, count] of Object.entries(bucket.completedOdTripsByMarket)) {
      totalOdTripsByMarket.set(odKey, (totalOdTripsByMarket.get(odKey) ?? 0n) + count);
    }
  }

  // Count non-sold aircraft owned per airline at close.
  const activeFleetCountByAirline = new Map<string, number>();
  for (const aircraft of Object.values(state.fleet)) {
    if (aircraft.lifecycle === 'sold') continue;
    activeFleetCountByAirline.set(
      aircraft.ownerAirlineId,
      (activeFleetCountByAirline.get(aircraft.ownerAirlineId) ?? 0) + 1,
    );
  }

  const airlineReports: Record<string, AirlineWeekReport> = {};
  const bankruptAirlineIds: AirlineId[] = [];

  for (const rawId of sortedAirlineIds) {
    const airline = state.airlines[rawId];
    if (!airline) continue;
    const bucket = accumulator.byAirline[rawId] ?? createEmptyWeeklyBucket();
    const weeklyOverheadCents = overheadByAirlineCents[rawId] ?? 0n;
    const weeklyDepreciationCents = depreciationByAirlineCents[rawId] ?? 0n;

    if (airline.status === 'bankrupt') {
      bankruptAirlineIds.push(airline.id);
    }

    const loadFactorBps =
      bucket.offeredSeats === 0n
        ? null
        : Number(divRoundHalfAwayFromZero(bucket.boardedSeats * 10_000n, bucket.offeredSeats));

    const rpk = divRoundHalfAwayFromZero(bucket.rpkMeters, 1_000n);
    const ask = divRoundHalfAwayFromZero(bucket.askMeters, 1_000n);

    const ancillaryRevenueCents = bucket.ancillaryRevenueCents ?? 0n;
    const totalOperatingRevenueCents = bucket.legRevenueCents + ancillaryRevenueCents;

    // Operational cost for CASK excludes one-off aircraft disposal gain/loss.
    const operationalCostCents =
      bucket.legOperatingCostCents + weeklyOverheadCents + weeklyDepreciationCents;

    const yieldFixed =
      bucket.rpkMeters === 0n
        ? null
        : divRoundHalfAwayFromZero(
            bucket.legRevenueCents * 1_000n * COST_SCALE_BIGINT,
            bucket.rpkMeters,
          );
    const raskFixed =
      bucket.askMeters === 0n
        ? null
        : divRoundHalfAwayFromZero(
            totalOperatingRevenueCents * 1_000n * COST_SCALE_BIGINT,
            bucket.askMeters,
          );
    const caskFixed =
      bucket.askMeters === 0n
        ? null
        : divRoundHalfAwayFromZero(
            operationalCostCents * 1_000n * COST_SCALE_BIGINT,
            bucket.askMeters,
          );

    const operationalProfitCents = totalOperatingRevenueCents - operationalCostCents;
    const netProfitCents = operationalProfitCents + bucket.disposalGainOrLossCents;

    const marketShareBps =
      totalCompletedOdTrips === 0n
        ? null
        : Number(divRoundHalfAwayFromZero(bucket.completedOdTrips * 10_000n, totalCompletedOdTrips));

    const marketShareByOdBps: Record<string, number> = {};
    const sortedOdKeys = Object.keys(bucket.completedOdTripsByMarket).sort(compareCodepoint);
    for (const odKey of sortedOdKeys) {
      const ownCount = bucket.completedOdTripsByMarket[odKey] ?? 0n;
      const marketTotal = totalOdTripsByMarket.get(odKey) ?? 0n;
      if (marketTotal > 0n) {
        marketShareByOdBps[odKey] = Number(divRoundHalfAwayFromZero(ownCount * 10_000n, marketTotal));
      }
    }

    const localPassengerShareBps =
      bucket.completedOdTrips === 0n
        ? null
        : Number(divRoundHalfAwayFromZero(bucket.localPassengers * 10_000n, bucket.completedOdTrips));
    const throughPassengerShareBps =
      bucket.completedOdTrips === 0n
        ? null
        : Number(divRoundHalfAwayFromZero(bucket.throughPassengers * 10_000n, bucket.completedOdTrips));
    const transferPassengerShareBps =
      bucket.completedOdTrips === 0n
        ? null
        : Number(
            divRoundHalfAwayFromZero(bucket.transferPassengers * 10_000n, bucket.completedOdTrips),
          );

    const activeAircraftCount = activeFleetCountByAirline.get(rawId) ?? 0;
    const aircraftUtilizationBps =
      activeAircraftCount === 0
        ? null
        : Number(
            divRoundHalfAwayFromZero(
              BigInt(bucket.blockMinutesFlown) * 10_000n,
              BigInt(activeAircraftCount) * BigInt(MINUTES_PER_WEEK),
            ),
          );

    const revenuePerAircraftDayCents =
      activeAircraftCount === 0
        ? null
        : divRoundHalfAwayFromZero(
            totalOperatingRevenueCents,
            BigInt(activeAircraftCount) * BigInt(DAYS_PER_WEEK),
          );

    let airportConcentrationHhiBps: number | null = null;
    let topAirportShareBps: number | null = null;
    const sortedDepAirports = Object.keys(bucket.departuresByAirport).sort(compareCodepoint);
    const sortedDeparturesRecord: Record<string, number> = {};

    if (bucket.flightsCompleted > 0) {
      const totalDeps = BigInt(bucket.flightsCompleted);
      let sumSq = 0n;
      let maxDeps = 0n;
      for (const aptId of sortedDepAirports) {
        const count = bucket.departuresByAirport[aptId] ?? 0;
        sortedDeparturesRecord[aptId] = count;
        const countBig = BigInt(count);
        sumSq += countBig * countBig;
        if (countBig > maxDeps) {
          maxDeps = countBig;
        }
      }
      airportConcentrationHhiBps = Number(
        divRoundHalfAwayFromZero(sumSq * 10_000n, totalDeps * totalDeps),
      );
      topAirportShareBps = Number(divRoundHalfAwayFromZero(maxDeps * 10_000n, totalDeps));
    }

    airlineReports[rawId] = {
      airlineId: airline.id,
      weekIndex,
      status: airline.status,
      offeredSeats: bucket.offeredSeats,
      boardedSeats: bucket.boardedSeats,
      loadFactorBps,
      rpkMeters: bucket.rpkMeters,
      askMeters: bucket.askMeters,
      rpk,
      ask,
      yield: yieldFixed,
      rask: raskFixed,
      cask: caskFixed,
      ticketRevenueCents: bucket.legRevenueCents,
      ancillaryRevenueCents,
      legOperatingCostCents: bucket.legOperatingCostCents,
      weeklyOverheadCents,
      weeklyDepreciationCents,
      operationalCostCents,
      disposalGainOrLossCents: bucket.disposalGainOrLossCents,
      operationalProfitCents,
      netProfitCents,
      endingCashCents: airline.ledger.cash,
      endingEquityCents: computeTotalEquityCents(airline.ledger),
      completedOdTrips: bucket.completedOdTrips,
      marketShareBps,
      marketShareByOdBps,
      localPassengers: bucket.localPassengers,
      throughPassengers: bucket.throughPassengers,
      transferPassengers: bucket.transferPassengers,
      localPassengerShareBps,
      throughPassengerShareBps,
      transferPassengerShareBps,
      activeAircraftCount,
      blockMinutesFlown: bucket.blockMinutesFlown,
      aircraftUtilizationBps,
      flightsCompleted: bucket.flightsCompleted,
      baseReturns: bucket.baseReturns,
      revenuePerAircraftDayCents,
      airportConcentrationHhiBps,
      topAirportShareBps,
      departuresByAirport: sortedDeparturesRecord,
    };
  }

  return {
    weekIndex,
    weekStartMinute,
    weekEndMinute,
    totalCompletedOdTrips,
    bankruptAirlineIds,
    airlines: airlineReports,
  };
}
