import {
  CABIN_CLASS4_ORDER,
  MINUTES_PER_WEEK,
  asSimMinute,
  compareCodepoint,
  divRoundHalfAwayFromZero,
  type AirlineId,
  type AirportId,
  type CabinClass4,
  type ServiceId,
  type SimMinute,
} from '@airline-tycoon/shared';
import type { RollingSettledLegRecord, WorldState } from '../world/index.js';

export interface Rolling7dServiceTrafficSummary {
  readonly serviceId: ServiceId;
  readonly airlineId: AirlineId;
  readonly originId: AirportId;
  readonly destinationId: AirportId;
  readonly departures: number;
  readonly offeredSeats: bigint;
  readonly boardedPassengers: bigint;
  readonly loadFactorBps: number | null;
  readonly legRevenueCents: bigint;
  readonly ticketRevenueCents: bigint;
  readonly ancillaryRevenueCents: bigint;
  readonly legOperatingCostCents: bigint;
  readonly legContributionCents: bigint;
  readonly offeredSeatsByCabin?: Partial<Readonly<Record<CabinClass4, bigint>>>;
  readonly boardedPassengersByCabin?: Partial<Readonly<Record<CabinClass4, bigint>>>;
  readonly loadFactorBpsByCabin?: Partial<Readonly<Record<CabinClass4, number | null>>>;
  /** Strictly actor-only when `actorAirlineId` is provided; omitted on non-actor summaries. */
  readonly legRevenueCentsByCabin?: Partial<Readonly<Record<CabinClass4, bigint>>>;
}

export interface Rolling7dReport {
  readonly windowStartMinute: SimMinute;
  readonly windowEndMinute: SimMinute;
  readonly byAirline: Readonly<Record<string, readonly Rolling7dServiceTrafficSummary[]>>;
}

export interface Rolling7dCorridorCarrierMetrics {
  readonly airlineId: AirlineId;
  readonly departures: number;
  readonly offeredSeats: bigint;
  readonly boardedPassengers: bigint;
  readonly loadFactorBps: number | null;
  readonly legRevenueCents: bigint;
  readonly ticketRevenueCents: bigint;
  readonly ancillaryRevenueCents: bigint;
  readonly legOperatingCostCents: bigint;
  readonly legContributionCents: bigint;
  readonly offeredSeatsByCabin?: Partial<Readonly<Record<CabinClass4, bigint>>>;
  readonly boardedPassengersByCabin?: Partial<Readonly<Record<CabinClass4, bigint>>>;
  readonly loadFactorBpsByCabin?: Partial<Readonly<Record<CabinClass4, number | null>>>;
  /** Strictly actor-only when `actorAirlineId` is provided; omitted on non-actor summaries. */
  readonly legRevenueCentsByCabin?: Partial<Readonly<Record<CabinClass4, bigint>>>;
}

export interface Rolling7dAirlineFinancialSummary {
  readonly airlineId: AirlineId;
  readonly windowStartMinute: SimMinute;
  readonly windowEndMinute: SimMinute;
  readonly commercialDepartures: number;
  readonly ferryDepartures: number;
  readonly offeredSeats: bigint;
  readonly boardedPassengers: bigint;
  readonly loadFactorBps: number | null;
  readonly legRevenueCents: bigint;
  readonly ticketRevenueCents: bigint;
  readonly ancillaryRevenueCents: bigint;
  readonly legOperatingCostCents: bigint;
  readonly ferryOperatingCostCents: bigint;
  readonly totalOperatingCostCents: bigint;
  readonly flightContributionCents: bigint;
}

function collectRollingWindowRecords(
  state: WorldState,
  windowStartNum: number,
  windowEndNum: number,
): readonly RollingSettledLegRecord[] {
  const source = state.rollingSettledLegs;
  if (!source || source.length === 0 || windowEndNum <= windowStartNum) {
    return [];
  }
  return source.filter((rec) => {
    const arr = Number(rec.arrivalMinute);
    return arr >= windowStartNum && arr < windowEndNum;
  });
}

/**
 * Aggregates completed commercial flight traffic and per-service leg contribution across the
 * trailing 7-day (`10,080m`) window `[max(0, asOfMinute - 10080), asOfMinute)` (`ADR 0015 §5`).
 *
 * When `actorAirlineId` is provided, private financial fields (`legRevenueCents`,
 * `legOperatingCostCents`, `legContributionCents`) are strictly zeroed (`0n`) for all non-actor
 * carriers per the DOT T-100 public market redaction boundary.
 */
export function computeRolling7dServiceTraffic(params: {
  readonly state: WorldState;
  readonly asOfMinute?: SimMinute | number;
  readonly actorAirlineId?: AirlineId;
  readonly includeFerry?: boolean;
}): Rolling7dReport {
  const { state, actorAirlineId } = params;
  const includeFerry = params.includeFerry ?? false;
  const rawEnd = params.asOfMinute ?? state.clock.simMinute;
  const endNum = Math.max(0, Math.trunc(rawEnd));
  const rawStartNum = endNum - MINUTES_PER_WEEK;
  const clampedStartNum = Math.max(0, rawStartNum);

  const records = collectRollingWindowRecords(state, rawStartNum, endNum);

  interface MutableServiceAgg {
    readonly serviceId: ServiceId;
    readonly airlineId: AirlineId;
    readonly originId: AirportId;
    readonly destinationId: AirportId;
    departures: number;
    offeredSeats: bigint;
    boardedPassengers: bigint;
    legRevenueCents: bigint;
    ticketRevenueCents: bigint;
    ancillaryRevenueCents: bigint;
    legOperatingCostCents: bigint;
    hasCabinData: boolean;
    readonly offeredSeatsByCabin: Record<CabinClass4, bigint>;
    readonly boardedPassengersByCabin: Record<CabinClass4, bigint>;
    readonly legRevenueCentsByCabin: Record<CabinClass4, bigint>;
  }

  const byAirlineService = new Map<string, Map<string, MutableServiceAgg>>();

  for (const rec of records) {
    if (!includeFerry && rec.isFerry === true) {
      continue;
    }
    let airlineMap = byAirlineService.get(rec.airlineId);
    if (!airlineMap) {
      airlineMap = new Map<string, MutableServiceAgg>();
      byAirlineService.set(rec.airlineId, airlineMap);
    }
    let agg = airlineMap.get(rec.serviceId);
    if (!agg) {
      agg = {
        serviceId: rec.serviceId,
        airlineId: rec.airlineId,
        originId: rec.originId,
        destinationId: rec.destinationId,
        departures: 0,
        offeredSeats: 0n,
        boardedPassengers: 0n,
        legRevenueCents: 0n,
        ticketRevenueCents: 0n,
        ancillaryRevenueCents: 0n,
        legOperatingCostCents: 0n,
        hasCabinData: false,
        offeredSeatsByCabin: { economy: 0n, premiumEconomy: 0n, business: 0n, first: 0n },
        boardedPassengersByCabin: { economy: 0n, premiumEconomy: 0n, business: 0n, first: 0n },
        legRevenueCentsByCabin: { economy: 0n, premiumEconomy: 0n, business: 0n, first: 0n },
      };
      airlineMap.set(rec.serviceId, agg);
    }
    agg.departures += 1;
    agg.offeredSeats += BigInt(rec.offeredSeats);
    agg.boardedPassengers += BigInt(rec.boardedPassengers);
    const isOwnOrUnscoped = actorAirlineId === undefined || rec.airlineId === actorAirlineId;
    if (isOwnOrUnscoped) {
      const anc = rec.ancillaryRevenueCents ?? 0n;
      const tkt = rec.legRevenueCents > anc ? rec.legRevenueCents - anc : 0n;
      agg.legRevenueCents += rec.legRevenueCents;
      agg.ticketRevenueCents += tkt;
      agg.ancillaryRevenueCents += anc;
      agg.legOperatingCostCents += rec.legOperatingCostCents;
    }
    if (
      rec.offeredSeatsByCabin !== undefined ||
      rec.boardedPassengersByCabin !== undefined ||
      rec.legRevenueCentsByCabin !== undefined
    ) {
      agg.hasCabinData = true;
      for (const cls of CABIN_CLASS4_ORDER) {
        const off = rec.offeredSeatsByCabin?.[cls];
        if (off !== undefined && off > 0) {
          agg.offeredSeatsByCabin[cls] += BigInt(off);
        }
        const brd = rec.boardedPassengersByCabin?.[cls];
        if (brd !== undefined && brd > 0) {
          agg.boardedPassengersByCabin[cls] += BigInt(brd);
        }
        if (isOwnOrUnscoped) {
          const rev = rec.legRevenueCentsByCabin?.[cls];
          if (rev !== undefined && rev > 0n) {
            agg.legRevenueCentsByCabin[cls] += rev;
          }
        }
      }
    }
  }

  const byAirline: Record<string, readonly Rolling7dServiceTrafficSummary[]> = {};
  for (const airlineId of Object.keys(state.airlines).sort(compareCodepoint)) {
    const airlineMap = byAirlineService.get(airlineId);
    if (!airlineMap || airlineMap.size === 0) {
      byAirline[airlineId] = [];
      continue;
    }
    const items: Rolling7dServiceTrafficSummary[] = [];
    for (const svcId of [...airlineMap.keys()].sort(compareCodepoint)) {
      const agg = airlineMap.get(svcId);
      if (!agg) continue;
      const loadFactorBps =
        agg.offeredSeats === 0n
          ? null
          : Number(divRoundHalfAwayFromZero(agg.boardedPassengers * 10_000n, agg.offeredSeats));
      const isOwnOrUnscoped = actorAirlineId === undefined || agg.airlineId === actorAirlineId;
      let offeredSeatsByCabin: Partial<Record<CabinClass4, bigint>> | undefined;
      let boardedPassengersByCabin: Partial<Record<CabinClass4, bigint>> | undefined;
      let loadFactorBpsByCabin: Partial<Record<CabinClass4, number | null>> | undefined;
      let legRevenueCentsByCabin: Partial<Record<CabinClass4, bigint>> | undefined;
      if (agg.hasCabinData) {
        offeredSeatsByCabin = {};
        boardedPassengersByCabin = {};
        loadFactorBpsByCabin = {};
        if (isOwnOrUnscoped) {
          legRevenueCentsByCabin = {};
        }
        for (const cls of CABIN_CLASS4_ORDER) {
          const off = agg.offeredSeatsByCabin[cls];
          const brd = agg.boardedPassengersByCabin[cls];
          offeredSeatsByCabin[cls] = off;
          boardedPassengersByCabin[cls] = brd;
          loadFactorBpsByCabin[cls] =
            off === 0n ? null : Number(divRoundHalfAwayFromZero(brd * 10_000n, off));
          if (legRevenueCentsByCabin) {
            legRevenueCentsByCabin[cls] = agg.legRevenueCentsByCabin[cls];
          }
        }
      }
      items.push({
        serviceId: agg.serviceId,
        airlineId: agg.airlineId,
        originId: agg.originId,
        destinationId: agg.destinationId,
        departures: agg.departures,
        offeredSeats: agg.offeredSeats,
        boardedPassengers: agg.boardedPassengers,
        loadFactorBps,
        legRevenueCents: agg.legRevenueCents,
        ticketRevenueCents: agg.ticketRevenueCents,
        ancillaryRevenueCents: agg.ancillaryRevenueCents,
        legOperatingCostCents: agg.legOperatingCostCents,
        legContributionCents: agg.legRevenueCents - agg.legOperatingCostCents,
        ...(offeredSeatsByCabin !== undefined ? { offeredSeatsByCabin } : {}),
        ...(boardedPassengersByCabin !== undefined ? { boardedPassengersByCabin } : {}),
        ...(loadFactorBpsByCabin !== undefined ? { loadFactorBpsByCabin } : {}),
        ...(legRevenueCentsByCabin !== undefined ? { legRevenueCentsByCabin } : {}),
      });
    }
    byAirline[airlineId] = items;
  }

  return {
    windowStartMinute: asSimMinute(clampedStartNum),
    windowEndMinute: asSimMinute(endNum),
    byAirline,
  };
}

/**
 * Aggregates rolling 7-day (`[asOfMinute - 10080, asOfMinute)`) completed commercial traffic
 * per carrier on a specific airport corridor (`airportA <-> airportB`, either directional or bidirectional),
 * redacting non-actor private financials when `actorAirlineId` is supplied.
 */
export function computeRolling7dCorridorMetrics(params: {
  readonly state: WorldState;
  readonly originId: AirportId;
  readonly destinationId: AirportId;
  readonly bidirectional?: boolean;
  readonly asOfMinute?: SimMinute | number;
  readonly actorAirlineId?: AirlineId;
}): readonly Rolling7dCorridorCarrierMetrics[] {
  const { state, originId, destinationId, actorAirlineId } = params;
  const bidirectional = params.bidirectional ?? false;
  const rawEnd = params.asOfMinute ?? state.clock.simMinute;
  const endNum = Math.max(0, Math.trunc(rawEnd));
  const rawStartNum = endNum - MINUTES_PER_WEEK;
  const records = collectRollingWindowRecords(state, rawStartNum, endNum);

  const byCarrier = new Map<
    AirlineId,
    {
      departures: number;
      offeredSeats: bigint;
      boardedPassengers: bigint;
      legRevenueCents: bigint;
      ticketRevenueCents: bigint;
      ancillaryRevenueCents: bigint;
      legOperatingCostCents: bigint;
    }
  >();

  for (const rec of records) {
    if (rec.isFerry === true) continue;
    const matchesForward = rec.originId === originId && rec.destinationId === destinationId;
    const matchesReverse =
      bidirectional && rec.originId === destinationId && rec.destinationId === originId;
    if (!matchesForward && !matchesReverse) continue;

    let agg = byCarrier.get(rec.airlineId);
    if (!agg) {
      agg = {
        departures: 0,
        offeredSeats: 0n,
        boardedPassengers: 0n,
        legRevenueCents: 0n,
        ticketRevenueCents: 0n,
        ancillaryRevenueCents: 0n,
        legOperatingCostCents: 0n,
      };
      byCarrier.set(rec.airlineId, agg);
    }
    agg.departures += 1;
    agg.offeredSeats += BigInt(rec.offeredSeats);
    agg.boardedPassengers += BigInt(rec.boardedPassengers);
    if (actorAirlineId === undefined || rec.airlineId === actorAirlineId) {
      const anc = rec.ancillaryRevenueCents ?? 0n;
      const tkt = rec.legRevenueCents > anc ? rec.legRevenueCents - anc : 0n;
      agg.legRevenueCents += rec.legRevenueCents;
      agg.ticketRevenueCents += tkt;
      agg.ancillaryRevenueCents += anc;
      agg.legOperatingCostCents += rec.legOperatingCostCents;
    }
  }

  return [...byCarrier.keys()].sort(compareCodepoint).map((airlineId) => {
    const agg = byCarrier.get(airlineId);
    if (!agg) {
      throw new Error(`Missing carrier accumulator for "${airlineId}"`);
    }
    const loadFactorBps =
      agg.offeredSeats === 0n
        ? null
        : Number(divRoundHalfAwayFromZero(agg.boardedPassengers * 10_000n, agg.offeredSeats));
    return {
      airlineId,
      departures: agg.departures,
      offeredSeats: agg.offeredSeats,
      boardedPassengers: agg.boardedPassengers,
      loadFactorBps,
      legRevenueCents: agg.legRevenueCents,
      ticketRevenueCents: agg.ticketRevenueCents,
      ancillaryRevenueCents: agg.ancillaryRevenueCents,
      legOperatingCostCents: agg.legOperatingCostCents,
      legContributionCents: agg.legRevenueCents - agg.legOperatingCostCents,
    };
  });
}

/**
 * Computes an airline's own rolling 7-day (`[asOfMinute - 10080, asOfMinute)`) flight traffic and
 * flight-level P&L contribution summary (separating commercial legs from positioning ferry costs).
 */
export function computeRolling7dAirlineFinancials(params: {
  readonly state: WorldState;
  readonly airlineId: AirlineId;
  readonly asOfMinute?: SimMinute | number;
}): Rolling7dAirlineFinancialSummary {
  const { state, airlineId } = params;
  const rawEnd = params.asOfMinute ?? state.clock.simMinute;
  const endNum = Math.max(0, Math.trunc(rawEnd));
  const rawStartNum = endNum - MINUTES_PER_WEEK;
  const clampedStartNum = Math.max(0, rawStartNum);
  const records = collectRollingWindowRecords(state, rawStartNum, endNum);

  let commercialDepartures = 0;
  let ferryDepartures = 0;
  let offeredSeats = 0n;
  let boardedPassengers = 0n;
  let legRevenueCents = 0n;
  let ticketRevenueCents = 0n;
  let ancillaryRevenueCents = 0n;
  let legOperatingCostCents = 0n;
  let ferryOperatingCostCents = 0n;

  for (const rec of records) {
    if (rec.airlineId !== airlineId) continue;
    if (rec.isFerry === true) {
      ferryDepartures += 1;
      ferryOperatingCostCents += rec.legOperatingCostCents;
    } else {
      const anc = rec.ancillaryRevenueCents ?? 0n;
      const tkt = rec.legRevenueCents > anc ? rec.legRevenueCents - anc : 0n;
      commercialDepartures += 1;
      offeredSeats += BigInt(rec.offeredSeats);
      boardedPassengers += BigInt(rec.boardedPassengers);
      legRevenueCents += rec.legRevenueCents;
      ticketRevenueCents += tkt;
      ancillaryRevenueCents += anc;
      legOperatingCostCents += rec.legOperatingCostCents;
    }
  }

  const totalOperatingCostCents = legOperatingCostCents + ferryOperatingCostCents;
  const loadFactorBps =
    offeredSeats === 0n
      ? null
      : Number(divRoundHalfAwayFromZero(boardedPassengers * 10_000n, offeredSeats));

  return {
    airlineId,
    windowStartMinute: asSimMinute(clampedStartNum),
    windowEndMinute: asSimMinute(endNum),
    commercialDepartures,
    ferryDepartures,
    offeredSeats,
    boardedPassengers,
    loadFactorBps,
    legRevenueCents,
    ticketRevenueCents,
    ancillaryRevenueCents,
    legOperatingCostCents,
    ferryOperatingCostCents,
    totalOperatingCostCents,
    flightContributionCents: legRevenueCents - totalOperatingCostCents,
  };
}
