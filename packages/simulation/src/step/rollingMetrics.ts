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

interface AirlineRollingAcc {
  commercialDepartures: number;
  ferryDepartures: number;
  offeredSeats: bigint;
  boardedPassengers: bigint;
  legRevenueCents: bigint;
  ticketRevenueCents: bigint;
  ancillaryRevenueCents: bigint;
  legOperatingCostCents: bigint;
  ferryOperatingCostCents: bigint;
}

interface ServiceRollingAcc {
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
  cabinLegCount: number;
  readonly offeredSeatsByCabin: Record<CabinClass4, bigint>;
  readonly boardedPassengersByCabin: Record<CabinClass4, bigint>;
  readonly legRevenueCentsByCabin: Record<CabinClass4, bigint>;
}

interface DirectedCorridorCarrierAcc {
  readonly airlineId: AirlineId;
  departures: number;
  offeredSeats: bigint;
  boardedPassengers: bigint;
  legRevenueCents: bigint;
  ticketRevenueCents: bigint;
  ancillaryRevenueCents: bigint;
  legOperatingCostCents: bigint;
}

interface Rolling7dWindowIndex {
  readonly isMonotonic: boolean;
  readonly byAirline: ReadonlyMap<AirlineId, Readonly<AirlineRollingAcc>>;
  /** Commercial (`isFerry !== true`) service accumulators grouped by `airlineId -> serviceId`. */
  readonly commercialServicesByAirline: ReadonlyMap<
    AirlineId,
    ReadonlyMap<ServiceId, Readonly<ServiceRollingAcc>>
  >;
  /** Directed commercial corridor accumulators keyed by `"${originId}:${destinationId}" -> airlineId`. */
  readonly byDirectedCorridor: ReadonlyMap<
    string,
    ReadonlyMap<AirlineId, Readonly<DirectedCorridorCarrierAcc>>
  >;
}

const rolling7dIndexCache = new WeakMap<readonly RollingSettledLegRecord[], Rolling7dWindowIndex>();

function cloneAirlineAcc(src?: Readonly<AirlineRollingAcc>): AirlineRollingAcc {
  if (!src) {
    return {
      commercialDepartures: 0,
      ferryDepartures: 0,
      offeredSeats: 0n,
      boardedPassengers: 0n,
      legRevenueCents: 0n,
      ticketRevenueCents: 0n,
      ancillaryRevenueCents: 0n,
      legOperatingCostCents: 0n,
      ferryOperatingCostCents: 0n,
    };
  }
  return { ...src };
}

function cloneServiceAcc(
  meta: Pick<RollingSettledLegRecord, 'serviceId' | 'airlineId' | 'originId' | 'destinationId'>,
  src?: Readonly<ServiceRollingAcc>,
): ServiceRollingAcc {
  if (!src) {
    return {
      serviceId: meta.serviceId,
      airlineId: meta.airlineId,
      originId: meta.originId,
      destinationId: meta.destinationId,
      departures: 0,
      offeredSeats: 0n,
      boardedPassengers: 0n,
      legRevenueCents: 0n,
      ticketRevenueCents: 0n,
      ancillaryRevenueCents: 0n,
      legOperatingCostCents: 0n,
      cabinLegCount: 0,
      offeredSeatsByCabin: { economy: 0n, premiumEconomy: 0n, business: 0n, first: 0n },
      boardedPassengersByCabin: { economy: 0n, premiumEconomy: 0n, business: 0n, first: 0n },
      legRevenueCentsByCabin: { economy: 0n, premiumEconomy: 0n, business: 0n, first: 0n },
    };
  }
  return {
    ...src,
    offeredSeatsByCabin: { ...src.offeredSeatsByCabin },
    boardedPassengersByCabin: { ...src.boardedPassengersByCabin },
    legRevenueCentsByCabin: { ...src.legRevenueCentsByCabin },
  };
}

function cloneCorridorAcc(
  airlineId: AirlineId,
  src?: Readonly<DirectedCorridorCarrierAcc>,
): DirectedCorridorCarrierAcc {
  if (!src) {
    return {
      airlineId,
      departures: 0,
      offeredSeats: 0n,
      boardedPassengers: 0n,
      legRevenueCents: 0n,
      ticketRevenueCents: 0n,
      ancillaryRevenueCents: 0n,
      legOperatingCostCents: 0n,
    };
  }
  return { ...src };
}

function applyLegToAirlineAcc(
  acc: AirlineRollingAcc,
  rec: RollingSettledLegRecord,
  sign: 1 | -1,
): void {
  const sBig = BigInt(sign);
  if (rec.isFerry === true) {
    acc.ferryDepartures += sign;
    acc.ferryOperatingCostCents += sBig * rec.legOperatingCostCents;
  } else {
    const anc = rec.ancillaryRevenueCents ?? 0n;
    const tkt = rec.legRevenueCents > anc ? rec.legRevenueCents - anc : 0n;
    acc.commercialDepartures += sign;
    acc.offeredSeats += sBig * BigInt(rec.offeredSeats);
    acc.boardedPassengers += sBig * BigInt(rec.boardedPassengers);
    acc.legRevenueCents += sBig * rec.legRevenueCents;
    acc.ticketRevenueCents += sBig * tkt;
    acc.ancillaryRevenueCents += sBig * anc;
    acc.legOperatingCostCents += sBig * rec.legOperatingCostCents;
  }
}

function applyLegToServiceAcc(
  acc: ServiceRollingAcc,
  rec: RollingSettledLegRecord,
  sign: 1 | -1,
): void {
  const sBig = BigInt(sign);
  const anc = rec.ancillaryRevenueCents ?? 0n;
  const tkt = rec.legRevenueCents > anc ? rec.legRevenueCents - anc : 0n;
  acc.departures += sign;
  acc.offeredSeats += sBig * BigInt(rec.offeredSeats);
  acc.boardedPassengers += sBig * BigInt(rec.boardedPassengers);
  acc.legRevenueCents += sBig * rec.legRevenueCents;
  acc.ticketRevenueCents += sBig * tkt;
  acc.ancillaryRevenueCents += sBig * anc;
  acc.legOperatingCostCents += sBig * rec.legOperatingCostCents;

  if (
    rec.offeredSeatsByCabin !== undefined ||
    rec.boardedPassengersByCabin !== undefined ||
    rec.legRevenueCentsByCabin !== undefined
  ) {
    acc.cabinLegCount += sign;
    for (const cls of CABIN_CLASS4_ORDER) {
      const off = rec.offeredSeatsByCabin?.[cls];
      if (off !== undefined && off > 0) {
        acc.offeredSeatsByCabin[cls] += sBig * BigInt(off);
      }
      const brd = rec.boardedPassengersByCabin?.[cls];
      if (brd !== undefined && brd > 0) {
        acc.boardedPassengersByCabin[cls] += sBig * BigInt(brd);
      }
      const rev = rec.legRevenueCentsByCabin?.[cls];
      if (rev !== undefined && rev > 0n) {
        acc.legRevenueCentsByCabin[cls] += sBig * rev;
      }
    }
  }
}

function applyLegToCorridorAcc(
  acc: DirectedCorridorCarrierAcc,
  rec: RollingSettledLegRecord,
  sign: 1 | -1,
): void {
  const sBig = BigInt(sign);
  const anc = rec.ancillaryRevenueCents ?? 0n;
  const tkt = rec.legRevenueCents > anc ? rec.legRevenueCents - anc : 0n;
  acc.departures += sign;
  acc.offeredSeats += sBig * BigInt(rec.offeredSeats);
  acc.boardedPassengers += sBig * BigInt(rec.boardedPassengers);
  acc.legRevenueCents += sBig * rec.legRevenueCents;
  acc.ticketRevenueCents += sBig * tkt;
  acc.ancillaryRevenueCents += sBig * anc;
  acc.legOperatingCostCents += sBig * rec.legOperatingCostCents;
}

function buildRolling7dWindowIndexFull(legs: readonly RollingSettledLegRecord[]): Rolling7dWindowIndex {
  const byAirline = new Map<AirlineId, AirlineRollingAcc>();
  const commercialServicesByAirline = new Map<AirlineId, Map<ServiceId, ServiceRollingAcc>>();
  const byDirectedCorridor = new Map<string, Map<AirlineId, DirectedCorridorCarrierAcc>>();
  let isMonotonic = true;
  let prevArr = Number.NEGATIVE_INFINITY;

  for (let i = 0; i < legs.length; i += 1) {
    const rec = legs[i];
    if (!rec) continue;
    const arr = Number(rec.arrivalMinute);
    if (arr < prevArr) {
      isMonotonic = false;
    } else {
      prevArr = arr;
    }

    let airAcc = byAirline.get(rec.airlineId);
    if (!airAcc) {
      airAcc = cloneAirlineAcc();
      byAirline.set(rec.airlineId, airAcc);
    }
    applyLegToAirlineAcc(airAcc, rec, 1);

    if (rec.isFerry !== true) {
      let svcMap = commercialServicesByAirline.get(rec.airlineId);
      if (!svcMap) {
        svcMap = new Map<ServiceId, ServiceRollingAcc>();
        commercialServicesByAirline.set(rec.airlineId, svcMap);
      }
      let svcAcc = svcMap.get(rec.serviceId);
      if (!svcAcc) {
        svcAcc = cloneServiceAcc(rec);
        svcMap.set(rec.serviceId, svcAcc);
      }
      applyLegToServiceAcc(svcAcc, rec, 1);

      const dirKey = `${rec.originId}:${rec.destinationId}`;
      let corrMap = byDirectedCorridor.get(dirKey);
      if (!corrMap) {
        corrMap = new Map<AirlineId, DirectedCorridorCarrierAcc>();
        byDirectedCorridor.set(dirKey, corrMap);
      }
      let corrAcc = corrMap.get(rec.airlineId);
      if (!corrAcc) {
        corrAcc = cloneCorridorAcc(rec.airlineId);
        corrMap.set(rec.airlineId, corrAcc);
      }
      applyLegToCorridorAcc(corrAcc, rec, 1);
    }
  }

  return {
    isMonotonic,
    byAirline,
    commercialServicesByAirline,
    byDirectedCorridor,
  };
}

function getOrBuildRolling7dWindowIndex(
  legs: readonly RollingSettledLegRecord[],
): Rolling7dWindowIndex {
  const hit = rolling7dIndexCache.get(legs);
  if (hit) {
    return hit;
  }
  const built = buildRolling7dWindowIndexFull(legs);
  rolling7dIndexCache.set(legs, built);
  return built;
}

/**
 * Binary-searches a monotonically `arrivalMinute`-sorted `rollingSettledLegs` array for the
 * first index `i` with `Number(legs[i].arrivalMinute) >= cutoffMinute` (`O(1)` head check,
 * `O(log N)` binary search).
 */
export function firstRollingLegIndexAtOrAfter(
  legs: readonly RollingSettledLegRecord[],
  cutoffMinute: number,
): number {
  const len = legs.length;
  if (len === 0) {
    return 0;
  }
  const first = legs[0];
  if (first && Number(first.arrivalMinute) >= cutoffMinute) {
    return 0;
  }
  const last = legs[len - 1];
  if (last && Number(last.arrivalMinute) < cutoffMinute) {
    return len;
  }
  let lo = 0;
  let hi = len;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const item = legs[mid];
    if (item && Number(item.arrivalMinute) < cutoffMinute) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

/**
 * Incrementally advances the `WeakMap`-cached `Rolling7dWindowIndex` from `prevLegs` to `nextLegs`
 * in `O(droppedPrefixCount + appendedLegs.length)` using copy-on-write accumulators (`ADR 0017 §2.3.2`).
 */
export function advanceRolling7dWindowIndex(params: {
  readonly prevLegs: readonly RollingSettledLegRecord[] | undefined;
  readonly nextLegs: readonly RollingSettledLegRecord[] | undefined;
  readonly droppedPrefixCount: number;
  readonly appendedLegs: readonly RollingSettledLegRecord[];
}): void {
  const { prevLegs, nextLegs, droppedPrefixCount, appendedLegs } = params;
  if (!nextLegs || nextLegs.length === 0) {
    return;
  }
  if (prevLegs === nextLegs || rolling7dIndexCache.has(nextLegs)) {
    return;
  }
  const prevIndex = prevLegs ? rolling7dIndexCache.get(prevLegs) : undefined;
  if (!prevIndex || !prevIndex.isMonotonic || !prevLegs) {
    return;
  }

  // Verify appended tail preserves monotonic `arrivalMinute` order.
  let lastArr =
    nextLegs.length > appendedLegs.length
      ? Number(nextLegs[nextLegs.length - appendedLegs.length - 1]?.arrivalMinute ?? 0)
      : Number.NEGATIVE_INFINITY;
  for (let i = 0; i < appendedLegs.length; i += 1) {
    const arr = Number(appendedLegs[i]?.arrivalMinute ?? 0);
    if (arr < lastArr) {
      return;
    }
    lastArr = arr;
  }

  const nextByAirline = new Map<AirlineId, Readonly<AirlineRollingAcc>>(prevIndex.byAirline);
  const clonedAirlines = new Map<AirlineId, AirlineRollingAcc>();
  const getMutAirline = (airlineId: AirlineId): AirlineRollingAcc => {
    let mut = clonedAirlines.get(airlineId);
    if (!mut) {
      mut = cloneAirlineAcc(nextByAirline.get(airlineId));
      clonedAirlines.set(airlineId, mut);
      nextByAirline.set(airlineId, mut);
    }
    return mut;
  };

  const nextServicesByAirline = new Map<
    AirlineId,
    ReadonlyMap<ServiceId, Readonly<ServiceRollingAcc>>
  >(prevIndex.commercialServicesByAirline);
  const clonedServiceMaps = new Map<AirlineId, Map<ServiceId, Readonly<ServiceRollingAcc>>>();
  const clonedServices = new Map<string, ServiceRollingAcc>();
  const getMutService = (rec: RollingSettledLegRecord): ServiceRollingAcc => {
    let svcMap = clonedServiceMaps.get(rec.airlineId);
    if (!svcMap) {
      svcMap = new Map<ServiceId, Readonly<ServiceRollingAcc>>(
        nextServicesByAirline.get(rec.airlineId),
      );
      clonedServiceMaps.set(rec.airlineId, svcMap);
      nextServicesByAirline.set(rec.airlineId, svcMap);
    }
    const compositeKey = `${rec.airlineId}\0${rec.serviceId}`;
    let mut = clonedServices.get(compositeKey);
    if (!mut) {
      mut = cloneServiceAcc(rec, svcMap.get(rec.serviceId));
      clonedServices.set(compositeKey, mut);
      svcMap.set(rec.serviceId, mut);
    }
    return mut;
  };

  const nextByCorridor = new Map<
    string,
    ReadonlyMap<AirlineId, Readonly<DirectedCorridorCarrierAcc>>
  >(prevIndex.byDirectedCorridor);
  const clonedCorridorMaps = new Map<string, Map<AirlineId, Readonly<DirectedCorridorCarrierAcc>>>();
  const clonedCorridors = new Map<string, DirectedCorridorCarrierAcc>();
  const getMutCorridor = (rec: RollingSettledLegRecord): DirectedCorridorCarrierAcc => {
    const dirKey = `${rec.originId}:${rec.destinationId}`;
    let corrMap = clonedCorridorMaps.get(dirKey);
    if (!corrMap) {
      corrMap = new Map<AirlineId, Readonly<DirectedCorridorCarrierAcc>>(
        nextByCorridor.get(dirKey),
      );
      clonedCorridorMaps.set(dirKey, corrMap);
      nextByCorridor.set(dirKey, corrMap);
    }
    const compositeKey = `${dirKey}\0${rec.airlineId}`;
    let mut = clonedCorridors.get(compositeKey);
    if (!mut) {
      mut = cloneCorridorAcc(rec.airlineId, corrMap.get(rec.airlineId));
      clonedCorridors.set(compositeKey, mut);
      corrMap.set(rec.airlineId, mut);
    }
    return mut;
  };

  const applyDelta = (rec: RollingSettledLegRecord, sign: 1 | -1): void => {
    applyLegToAirlineAcc(getMutAirline(rec.airlineId), rec, sign);
    if (rec.isFerry !== true) {
      applyLegToServiceAcc(getMutService(rec), rec, sign);
      applyLegToCorridorAcc(getMutCorridor(rec), rec, sign);
    }
  };

  const dropEnd = Math.min(droppedPrefixCount, prevLegs.length);
  for (let i = 0; i < dropEnd; i += 1) {
    const rec = prevLegs[i];
    if (rec) applyDelta(rec, -1);
  }
  for (let i = 0; i < appendedLegs.length; i += 1) {
    const rec = appendedLegs[i];
    if (rec) applyDelta(rec, 1);
  }

  for (const [aid, mut] of clonedAirlines) {
    if (mut.commercialDepartures <= 0 && mut.ferryDepartures <= 0) {
      nextByAirline.delete(aid);
    }
  }
  for (const [compKey, mut] of clonedServices) {
    if (mut.departures <= 0) {
      const sep = compKey.indexOf('\0');
      const aid = compKey.slice(0, sep) as AirlineId;
      const sid = compKey.slice(sep + 1) as ServiceId;
      const svcMap = clonedServiceMaps.get(aid);
      if (svcMap) {
        svcMap.delete(sid);
        if (svcMap.size === 0) {
          nextServicesByAirline.delete(aid);
        }
      }
    }
  }
  for (const [compKey, mut] of clonedCorridors) {
    if (mut.departures <= 0) {
      const sep = compKey.indexOf('\0');
      const dirKey = compKey.slice(0, sep);
      const aid = compKey.slice(sep + 1) as AirlineId;
      const corrMap = clonedCorridorMaps.get(dirKey);
      if (corrMap) {
        corrMap.delete(aid);
        if (corrMap.size === 0) {
          nextByCorridor.delete(dirKey);
        }
      }
    }
  }

  rolling7dIndexCache.set(nextLegs, {
    isMonotonic: true,
    byAirline: nextByAirline,
    commercialServicesByAirline: nextServicesByAirline,
    byDirectedCorridor: nextByCorridor,
  });
}

/**
 * Chronologically slices `baseLegs` at `cutoffMinute` and appends `appendedLegs` (`ADR 0017 §2.3.2`),
 * reusing `baseLegs` with zero allocation when `droppedPrefixCount === 0 && appendedLegs.length === 0`,
 * and incrementally advancing the `Rolling7dWindowIndex`.
 */
export function sliceAndAppendRollingSettledLegs(params: {
  readonly baseLegs: readonly RollingSettledLegRecord[] | undefined;
  readonly appendedLegs: readonly RollingSettledLegRecord[];
  readonly cutoffMinute: number;
}): readonly RollingSettledLegRecord[] | undefined {
  const { baseLegs, appendedLegs, cutoffMinute } = params;
  const src = baseLegs ?? [];
  if (src.length === 0 && appendedLegs.length === 0) {
    return undefined;
  }

  // Check monotonic ordering using cached index when available.
  const cachedIdx = baseLegs ? rolling7dIndexCache.get(baseLegs) : undefined;
  let isMonotonic = cachedIdx ? cachedIdx.isMonotonic : true;
  if (!cachedIdx && src.length > 1) {
    for (let i = 1; i < src.length; i += 1) {
      if (Number(src[i]?.arrivalMinute ?? 0) < Number(src[i - 1]?.arrivalMinute ?? 0)) {
        isMonotonic = false;
        break;
      }
    }
  }

  if (!isMonotonic) {
    const combined = appendedLegs.length > 0 ? [...src, ...appendedLegs] : src;
    const filtered = combined.filter((rec) => Number(rec.arrivalMinute) >= cutoffMinute);
    return filtered.length > 0 ? filtered : undefined;
  }

  const baseDropIdx = firstRollingLegIndexAtOrAfter(src, cutoffMinute);
  const appDropIdx =
    appendedLegs.length > 0 ? firstRollingLegIndexAtOrAfter(appendedLegs, cutoffMinute) : 0;
  const keptBaseLen = src.length - baseDropIdx;
  const keptAppLen = appendedLegs.length - appDropIdx;

  if (keptBaseLen + keptAppLen === 0) {
    return undefined;
  }
  if (baseDropIdx === 0 && appendedLegs.length === 0 && baseLegs !== undefined) {
    return baseLegs;
  }

  let nextLegs: RollingSettledLegRecord[];
  if (keptAppLen === 0) {
    nextLegs = src.slice(baseDropIdx);
  } else if (keptBaseLen === 0) {
    nextLegs = appDropIdx === 0 ? [...appendedLegs] : appendedLegs.slice(appDropIdx);
  } else {
    nextLegs = [];
    for (let i = 0; i < keptBaseLen; i += 1) {
      const item = src[baseDropIdx + i];
      if (item) nextLegs.push(item);
    }
    for (let j = 0; j < keptAppLen; j += 1) {
      const item = appendedLegs[appDropIdx + j];
      if (item) nextLegs.push(item);
    }
  }

  if (appDropIdx === 0) {
    advanceRolling7dWindowIndex({
      prevLegs: baseLegs,
      nextLegs,
      droppedPrefixCount: baseDropIdx,
      appendedLegs,
    });
  }

  return nextLegs;
}

/**
 * Returns commercial (`isFerry !== true`) settled legs in `[asOfMinute - 10_080, asOfMinute)`
 * grouped by `airlineId` using binary-searched monotonic bounds (`ADR 0017 §2.3.2`).
 */
export function getRolling7dCommercialLegsByAirline(
  state: WorldState,
  asOfMinute?: SimMinute | number,
): ReadonlyMap<string, readonly RollingSettledLegRecord[]> {
  const source = state.rollingSettledLegs;
  const result = new Map<string, RollingSettledLegRecord[]>();
  if (!source || source.length === 0) {
    return result;
  }
  const rawEnd = asOfMinute ?? state.clock.simMinute;
  const endNum = Math.max(0, Math.trunc(rawEnd));
  const startNum = endNum - MINUTES_PER_WEEK;
  if (endNum <= startNum) {
    return result;
  }
  const idx = getOrBuildRolling7dWindowIndex(source);
  if (idx.isMonotonic) {
    const lo = firstRollingLegIndexAtOrAfter(source, startNum);
    const hi = firstRollingLegIndexAtOrAfter(source, endNum);
    for (let i = lo; i < hi; i += 1) {
      const rec = source[i];
      if (!rec || rec.isFerry === true) continue;
      let list = result.get(rec.airlineId);
      if (!list) {
        list = [];
        result.set(rec.airlineId, list);
      }
      list.push(rec);
    }
    return result;
  }

  for (const rec of source) {
    if (rec.isFerry === true) continue;
    const arr = Number(rec.arrivalMinute);
    if (arr < startNum || arr >= endNum) continue;
    let list = result.get(rec.airlineId);
    if (!list) {
      list = [];
      result.set(rec.airlineId, list);
    }
    list.push(rec);
  }
  return result;
}

function collectRollingWindowRecordsFallback(
  source: readonly RollingSettledLegRecord[],
  windowStartNum: number,
  windowEndNum: number,
  isMonotonic: boolean,
): readonly RollingSettledLegRecord[] {
  if (source.length === 0 || windowEndNum <= windowStartNum) {
    return [];
  }
  if (isMonotonic) {
    const lo = firstRollingLegIndexAtOrAfter(source, windowStartNum);
    const hi = firstRollingLegIndexAtOrAfter(source, windowEndNum);
    if (lo >= hi) return [];
    if (lo === 0 && hi === source.length) return source;
    return source.slice(lo, hi);
  }
  return source.filter((rec) => {
    const arr = Number(rec.arrivalMinute);
    return arr >= windowStartNum && arr < windowEndNum;
  });
}

function formatServiceTrafficSummary(
  agg: Readonly<ServiceRollingAcc>,
  actorAirlineId: AirlineId | undefined,
): Rolling7dServiceTrafficSummary {
  const isOwnOrUnscoped = actorAirlineId === undefined || agg.airlineId === actorAirlineId;
  const loadFactorBps =
    agg.offeredSeats === 0n
      ? null
      : Number(divRoundHalfAwayFromZero(agg.boardedPassengers * 10_000n, agg.offeredSeats));
  const legRevenueCents = isOwnOrUnscoped ? agg.legRevenueCents : 0n;
  const ticketRevenueCents = isOwnOrUnscoped ? agg.ticketRevenueCents : 0n;
  const ancillaryRevenueCents = isOwnOrUnscoped ? agg.ancillaryRevenueCents : 0n;
  const legOperatingCostCents = isOwnOrUnscoped ? agg.legOperatingCostCents : 0n;

  let offeredSeatsByCabin: Partial<Record<CabinClass4, bigint>> | undefined;
  let boardedPassengersByCabin: Partial<Record<CabinClass4, bigint>> | undefined;
  let loadFactorBpsByCabin: Partial<Record<CabinClass4, number | null>> | undefined;
  let legRevenueCentsByCabin: Partial<Record<CabinClass4, bigint>> | undefined;
  if (agg.cabinLegCount > 0) {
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

  return {
    serviceId: agg.serviceId,
    airlineId: agg.airlineId,
    originId: agg.originId,
    destinationId: agg.destinationId,
    departures: agg.departures,
    offeredSeats: agg.offeredSeats,
    boardedPassengers: agg.boardedPassengers,
    loadFactorBps,
    legRevenueCents,
    ticketRevenueCents,
    ancillaryRevenueCents,
    legOperatingCostCents,
    legContributionCents: legRevenueCents - legOperatingCostCents,
    ...(offeredSeatsByCabin !== undefined ? { offeredSeatsByCabin } : {}),
    ...(boardedPassengersByCabin !== undefined ? { boardedPassengersByCabin } : {}),
    ...(loadFactorBpsByCabin !== undefined ? { loadFactorBpsByCabin } : {}),
    ...(legRevenueCentsByCabin !== undefined ? { legRevenueCentsByCabin } : {}),
  };
}

/**
 * Aggregates completed commercial flight traffic and per-service leg contribution across the
 * trailing 7-day (`10,080m`) window `[max(0, asOfMinute - 10080), asOfMinute)` (`ADR 0015 §5`,
 * `ADR 0017 §2.3.2` incremental `O(1)`-delta Rolling 7d index).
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
  const source = state.rollingSettledLegs ?? [];

  if (source.length === 0 || endNum <= rawStartNum) {
    const emptyByAirline: Record<string, readonly Rolling7dServiceTrafficSummary[]> = {};
    for (const airlineId of Object.keys(state.airlines).sort(compareCodepoint)) {
      emptyByAirline[airlineId] = [];
    }
    return {
      windowStartMinute: asSimMinute(clampedStartNum),
      windowEndMinute: asSimMinute(endNum),
      byAirline: emptyByAirline,
    };
  }

  const idx = getOrBuildRolling7dWindowIndex(source);
  if (!includeFerry && idx.isMonotonic) {
    const lo = firstRollingLegIndexAtOrAfter(source, rawStartNum);
    const hi = firstRollingLegIndexAtOrAfter(source, endNum);
    const excludedCount = lo + (source.length - hi);
    if (lo <= hi && excludedCount <= 512) {
      const adjustedServices = new Map<AirlineId, Map<ServiceId, Readonly<ServiceRollingAcc>>>();
      const subtractExcluded = (rec: RollingSettledLegRecord | undefined): void => {
        if (!rec || rec.isFerry === true) return;
        let airMap = adjustedServices.get(rec.airlineId);
        if (!airMap) {
          const baseMap = idx.commercialServicesByAirline.get(rec.airlineId);
          if (!baseMap) return;
          airMap = new Map<ServiceId, Readonly<ServiceRollingAcc>>(baseMap);
          adjustedServices.set(rec.airlineId, airMap);
        }
        const cur = airMap.get(rec.serviceId);
        if (!cur) return;
        const mut = cloneServiceAcc(rec, cur);
        applyLegToServiceAcc(mut, rec, -1);
        if (mut.departures <= 0) {
          airMap.delete(rec.serviceId);
        } else {
          airMap.set(rec.serviceId, mut);
        }
      };

      for (let i = 0; i < lo; i += 1) {
        subtractExcluded(source[i]);
      }
      for (let i = hi; i < source.length; i += 1) {
        subtractExcluded(source[i]);
      }

      const byAirline: Record<string, readonly Rolling7dServiceTrafficSummary[]> = {};
      for (const rawAirlineId of Object.keys(state.airlines).sort(compareCodepoint)) {
        const aid = rawAirlineId as AirlineId;
        const svcMap = adjustedServices.get(aid) ?? idx.commercialServicesByAirline.get(aid);
        if (!svcMap || svcMap.size === 0) {
          byAirline[rawAirlineId] = [];
          continue;
        }
        const items: Rolling7dServiceTrafficSummary[] = [];
        for (const svcId of [...svcMap.keys()].sort(compareCodepoint)) {
          const agg = svcMap.get(svcId);
          if (agg && agg.departures > 0) {
            items.push(formatServiceTrafficSummary(agg, actorAirlineId));
          }
        }
        byAirline[rawAirlineId] = items;
      }

      return {
        windowStartMinute: asSimMinute(clampedStartNum),
        windowEndMinute: asSimMinute(endNum),
        byAirline,
      };
    }
  }

  const records = collectRollingWindowRecordsFallback(source, rawStartNum, endNum, idx.isMonotonic);
  const byAirlineService = new Map<string, Map<ServiceId, ServiceRollingAcc>>();

  for (const rec of records) {
    if (!includeFerry && rec.isFerry === true) {
      continue;
    }
    let airlineMap = byAirlineService.get(rec.airlineId);
    if (!airlineMap) {
      airlineMap = new Map<ServiceId, ServiceRollingAcc>();
      byAirlineService.set(rec.airlineId, airlineMap);
    }
    let agg = airlineMap.get(rec.serviceId);
    if (!agg) {
      agg = cloneServiceAcc(rec);
      airlineMap.set(rec.serviceId, agg);
    }
    applyLegToServiceAcc(agg, rec, 1);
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
      if (agg && agg.departures > 0) {
        items.push(formatServiceTrafficSummary(agg, actorAirlineId));
      }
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
  const source = state.rollingSettledLegs ?? [];
  if (source.length === 0 || endNum <= rawStartNum) {
    return [];
  }

  const idx = getOrBuildRolling7dWindowIndex(source);
  const byCarrier = new Map<AirlineId, DirectedCorridorCarrierAcc>();

  if (idx.isMonotonic) {
    const lo = firstRollingLegIndexAtOrAfter(source, rawStartNum);
    const hi = firstRollingLegIndexAtOrAfter(source, endNum);
    if (lo >= hi) {
      return [];
    }
    const excludedCount = lo + (source.length - hi);
    if (excludedCount <= 512) {
      const mergeDir = (dirKey: string): void => {
        const dirMap = idx.byDirectedCorridor.get(dirKey);
        if (!dirMap) return;
        for (const [aid, acc] of dirMap) {
          let dst = byCarrier.get(aid);
          if (!dst) {
            dst = cloneCorridorAcc(aid, acc);
            byCarrier.set(aid, dst);
          } else {
            dst.departures += acc.departures;
            dst.offeredSeats += acc.offeredSeats;
            dst.boardedPassengers += acc.boardedPassengers;
            dst.legRevenueCents += acc.legRevenueCents;
            dst.ticketRevenueCents += acc.ticketRevenueCents;
            dst.ancillaryRevenueCents += acc.ancillaryRevenueCents;
            dst.legOperatingCostCents += acc.legOperatingCostCents;
          }
        }
      };

      mergeDir(`${originId}:${destinationId}`);
      if (bidirectional && originId !== destinationId) {
        mergeDir(`${destinationId}:${originId}`);
      }

      if (byCarrier.size === 0) {
        return [];
      }

      const subtractIfCorridor = (rec: RollingSettledLegRecord | undefined): void => {
        if (!rec || rec.isFerry === true) return;
        const matchesForward = rec.originId === originId && rec.destinationId === destinationId;
        const matchesReverse =
          bidirectional && rec.originId === destinationId && rec.destinationId === originId;
        if (!matchesForward && !matchesReverse) return;
        const dst = byCarrier.get(rec.airlineId);
        if (!dst) return;
        applyLegToCorridorAcc(dst, rec, -1);
        if (dst.departures <= 0) {
          byCarrier.delete(rec.airlineId);
        }
      };

      for (let i = 0; i < lo; i += 1) {
        subtractIfCorridor(source[i]);
      }
      for (let i = hi; i < source.length; i += 1) {
        subtractIfCorridor(source[i]);
      }

      const sortedFastResults: Rolling7dCorridorCarrierMetrics[] = [];
      for (const airlineId of [...byCarrier.keys()].sort(compareCodepoint)) {
        const agg = byCarrier.get(airlineId);
        if (!agg) continue;
        const isOwnOrUnscoped = actorAirlineId === undefined || airlineId === actorAirlineId;
        const legRevenueCents = isOwnOrUnscoped ? agg.legRevenueCents : 0n;
        const ticketRevenueCents = isOwnOrUnscoped ? agg.ticketRevenueCents : 0n;
        const ancillaryRevenueCents = isOwnOrUnscoped ? agg.ancillaryRevenueCents : 0n;
        const legOperatingCostCents = isOwnOrUnscoped ? agg.legOperatingCostCents : 0n;
        const loadFactorBps =
          agg.offeredSeats === 0n
            ? null
            : Number(divRoundHalfAwayFromZero(agg.boardedPassengers * 10_000n, agg.offeredSeats));
        sortedFastResults.push({
          airlineId,
          departures: agg.departures,
          offeredSeats: agg.offeredSeats,
          boardedPassengers: agg.boardedPassengers,
          loadFactorBps,
          legRevenueCents,
          ticketRevenueCents,
          ancillaryRevenueCents,
          legOperatingCostCents,
          legContributionCents: legRevenueCents - legOperatingCostCents,
        });
      }
      return sortedFastResults;
    }
  }

  const records = collectRollingWindowRecordsFallback(source, rawStartNum, endNum, idx.isMonotonic);
  for (const rec of records) {
    if (rec.isFerry === true) continue;
    const matchesForward = rec.originId === originId && rec.destinationId === destinationId;
    const matchesReverse =
      bidirectional && rec.originId === destinationId && rec.destinationId === originId;
    if (!matchesForward && !matchesReverse) continue;

    let agg = byCarrier.get(rec.airlineId);
    if (!agg) {
      agg = cloneCorridorAcc(rec.airlineId);
      byCarrier.set(rec.airlineId, agg);
    }
    applyLegToCorridorAcc(agg, rec, 1);
  }

  const fallbackResults: Rolling7dCorridorCarrierMetrics[] = [];
  for (const airlineId of [...byCarrier.keys()].sort(compareCodepoint)) {
    const agg = byCarrier.get(airlineId);
    if (!agg) continue;
    const isOwnOrUnscoped = actorAirlineId === undefined || airlineId === actorAirlineId;
    const legRevenueCents = isOwnOrUnscoped ? agg.legRevenueCents : 0n;
    const ticketRevenueCents = isOwnOrUnscoped ? agg.ticketRevenueCents : 0n;
    const ancillaryRevenueCents = isOwnOrUnscoped ? agg.ancillaryRevenueCents : 0n;
    const legOperatingCostCents = isOwnOrUnscoped ? agg.legOperatingCostCents : 0n;
    const loadFactorBps =
      agg.offeredSeats === 0n
        ? null
        : Number(divRoundHalfAwayFromZero(agg.boardedPassengers * 10_000n, agg.offeredSeats));
    fallbackResults.push({
      airlineId,
      departures: agg.departures,
      offeredSeats: agg.offeredSeats,
      boardedPassengers: agg.boardedPassengers,
      loadFactorBps,
      legRevenueCents,
      ticketRevenueCents,
      ancillaryRevenueCents,
      legOperatingCostCents,
      legContributionCents: legRevenueCents - legOperatingCostCents,
    });
  }
  return fallbackResults;
}

/**
 * Computes an airline's own rolling 7-day (`[asOfMinute - 10080, asOfMinute)`) flight traffic and
 * flight-level P&L contribution summary in `O(1)` via the incremental `Rolling7dWindowIndex`
 * (separating commercial legs from positioning ferry costs).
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
  const source = state.rollingSettledLegs ?? [];

  if (source.length > 0 && endNum > rawStartNum) {
    const idx = getOrBuildRolling7dWindowIndex(source);
    if (idx.isMonotonic) {
      const lo = firstRollingLegIndexAtOrAfter(source, rawStartNum);
      const hi = firstRollingLegIndexAtOrAfter(source, endNum);
      const excludedCount = lo + (source.length - hi);
      if (lo <= hi && excludedCount <= 512) {
        const acc = cloneAirlineAcc(idx.byAirline.get(airlineId));
        if (acc.commercialDepartures > 0 || acc.ferryDepartures > 0) {
          for (let i = 0; i < lo; i += 1) {
            const rec = source[i];
            if (rec && rec.airlineId === airlineId) {
              applyLegToAirlineAcc(acc, rec, -1);
            }
          }
          for (let i = hi; i < source.length; i += 1) {
            const rec = source[i];
            if (rec && rec.airlineId === airlineId) {
              applyLegToAirlineAcc(acc, rec, -1);
            }
          }
        }
        const totalOperatingCostCents = acc.legOperatingCostCents + acc.ferryOperatingCostCents;
        const loadFactorBps =
          acc.offeredSeats === 0n
            ? null
            : Number(divRoundHalfAwayFromZero(acc.boardedPassengers * 10_000n, acc.offeredSeats));
        return {
          airlineId,
          windowStartMinute: asSimMinute(clampedStartNum),
          windowEndMinute: asSimMinute(endNum),
          commercialDepartures: acc.commercialDepartures,
          ferryDepartures: acc.ferryDepartures,
          offeredSeats: acc.offeredSeats,
          boardedPassengers: acc.boardedPassengers,
          loadFactorBps,
          legRevenueCents: acc.legRevenueCents,
          ticketRevenueCents: acc.ticketRevenueCents,
          ancillaryRevenueCents: acc.ancillaryRevenueCents,
          legOperatingCostCents: acc.legOperatingCostCents,
          ferryOperatingCostCents: acc.ferryOperatingCostCents,
          totalOperatingCostCents,
          flightContributionCents: acc.legRevenueCents - totalOperatingCostCents,
        };
      }
    }

    const records = collectRollingWindowRecordsFallback(
      source,
      rawStartNum,
      endNum,
      idx.isMonotonic,
    );
    const acc = cloneAirlineAcc();
    for (const rec of records) {
      if (rec.airlineId === airlineId) {
        applyLegToAirlineAcc(acc, rec, 1);
      }
    }
    const totalOperatingCostCents = acc.legOperatingCostCents + acc.ferryOperatingCostCents;
    const loadFactorBps =
      acc.offeredSeats === 0n
        ? null
        : Number(divRoundHalfAwayFromZero(acc.boardedPassengers * 10_000n, acc.offeredSeats));
    return {
      airlineId,
      windowStartMinute: asSimMinute(clampedStartNum),
      windowEndMinute: asSimMinute(endNum),
      commercialDepartures: acc.commercialDepartures,
      ferryDepartures: acc.ferryDepartures,
      offeredSeats: acc.offeredSeats,
      boardedPassengers: acc.boardedPassengers,
      loadFactorBps,
      legRevenueCents: acc.legRevenueCents,
      ticketRevenueCents: acc.ticketRevenueCents,
      ancillaryRevenueCents: acc.ancillaryRevenueCents,
      legOperatingCostCents: acc.legOperatingCostCents,
      ferryOperatingCostCents: acc.ferryOperatingCostCents,
      totalOperatingCostCents,
      flightContributionCents: acc.legRevenueCents - totalOperatingCostCents,
    };
  }

  return {
    airlineId,
    windowStartMinute: asSimMinute(clampedStartNum),
    windowEndMinute: asSimMinute(endNum),
    commercialDepartures: 0,
    ferryDepartures: 0,
    offeredSeats: 0n,
    boardedPassengers: 0n,
    loadFactorBps: null,
    legRevenueCents: 0n,
    ticketRevenueCents: 0n,
    ancillaryRevenueCents: 0n,
    legOperatingCostCents: 0n,
    ferryOperatingCostCents: 0n,
    totalOperatingCostCents: 0n,
    flightContributionCents: 0n,
  };
}
