import {
  MINUTES_PER_DAY,
  asBatchId,
  asCommandId,
  asRevisionId,
  asServiceId,
  asThroughServiceId,
  computeConfiguredCabinStats,
  compareCodepoint,
  divRoundHalfAwayFromZero,
  floorMod,
  getDefaultAircraftCabinConfig,
  hasRealAircraftPhysics,
  mulDivRoundHalfAwayFromZero,
  resolveCarrierPositioningMode,
  resolveEffectiveLegSeatCapacity,
  type AircraftId,
  type AircraftRef,
  type AircraftTypeFixture,
  type AirlineId,
  type AirportFixture,
  type AirportId,
  type Command,
  type CommandBatch,
  type CommandEnvelope,
  type RotationTemplate,
  type SeededRng,
  type ServiceId,
  type ThroughServiceId,
} from '@airline-tycoon/shared';
import {
  DEFAULT_BASE_ESTABLISHMENT_COST_CENTS,
  MAX_THROUGH_DETOUR_DENOMINATOR,
  MAX_THROUGH_DETOUR_NUMERATOR,
  MAX_THROUGH_DWELL_MINUTES,
  MAX_THROUGH_ELAPSED_MINUTES,
  areAirlinesPartnersAt,
  canonicalizeAirlinePair,
  computeEarliestUnfrozenTransitionMinute,
  computeEffectivePartnerCap,
  computeLegBlockMinutes,
  computeReferenceFareCents,
  countActivePartnershipsForAirline,
  getAirlineOperatingBaseIds,
  getOccurrencesForAircraft,
  getOrderedAircraftRevisions,
  getStaticCatalogOdDemandTable,
  isPartnershipOccupyingSlotAt,
  validateAirportAircraftCompatibility,
  validatePhysicalLegFeasibility,
  type AircraftState,
  type CatalogIndex,
  type CommercialServiceState,
  type ThroughServiceState,
  type WorldState,
} from '@airline-tycoon/simulation';
import {
  DISCRETIONARY_CASH_RESERVE_WEEKS,
  classifyAircraftCategory,
  type AiDifficultyBudget,
  type AiPersonalityProfile,
} from '../policy/personalities.js';
import { inferLastBaseEstablishmentWeek } from '../policy/cooldowns.js';
import type { AiPlanningSnapshot } from '../policy/snapshot.js';
import {
  evaluateBilateralPartnershipSynergy,
  type BilateralPartnershipSynergyReport,
} from './partnerships.js';
import {
  AI_LOCAL_DEPARTURE_ANCHOR_MINUTES,
  AI_SCHEDULE_PATTERNS,
  getPatternLocalDays,
  localDayAndMinuteToUtcMinuteOfWeek,
  proposeNonDestructiveNearestSlotRotations,
  type AiSchedulePattern,
  type ProposedPhysicalLegSpec,
} from './slots.js';
import { generateV1FlightLineCandidatePlans } from './flightLinePlanner.js';

export type AiCandidateKind =
  | 'fare_adjustment'
  | 'cabin_refit'
  | 'policy_update'
  | 'schedule_addition'
  | 'schedule_removal'
  | 'route_exit'
  | 'fleet_downsize'
  | 'atomic_investment_plan'
  | 'base_expansion'
  | 'partnership_offer'
  | 'partnership_accept'
  | 'partnership_end';

export type AiRotationTopology = 'out_and_back' | 'triangle' | 'hub_wave';

export interface AiCandidatePlan {
  readonly candidateId: string;
  readonly kind: AiCandidateKind;
  readonly description: string;
  readonly batch: CommandBatch;
  readonly topology?: AiRotationTopology;
  readonly touchedOdMarkets: readonly string[];
  readonly effectiveFromMinute: number;
  /** Deterministic tie-break draw assigned in canonical candidateId order. */
  readonly tieBreakDraw: number;
  /** Optional bilateral partnership synergy breakdown for partnership diplomacy candidates. */
  readonly partnershipSynergy?: BilateralPartnershipSynergyReport;
  /** Target hub-wave bank layover in minutes (typically 90m within 60..150m) for `hub_wave` candidates. */
  readonly hubWaveTargetLayoverMinutes?: number;
}

export interface GenerateAiCandidatesParams {
  readonly snapshot: AiPlanningSnapshot;
  readonly workingState: WorldState;
  readonly catalog: CatalogIndex;
  readonly personality: AiPersonalityProfile;
  readonly budget: AiDifficultyBudget;
  readonly rng: SeededRng;
  readonly roundIndex: number;
  /**
   * Aircraft IDs that existed in the airline's fleet at the start of this planning week.
   * Subsequent action rounds in the same week only target these pre-existing IDs so separate
   * batches never depend on cross-carrier aircraft ID allocation order at phase 40.
   */
  readonly preExistingOwnAircraftIds: ReadonlySet<AircraftId>;
  readonly isDistressed: boolean;
  /** Optional airports to exclude from destination selection (used only during initial world seeding to avoid crowding player's home hub). */
  readonly excludedAirportIds?: ReadonlySet<AirportId>;
  /** True when the acting airline already accepted an `EstablishBase` batch earlier in this planning week. */
  readonly baseExpandedThisWeek?: boolean;
  /** Optional current estimated weekly operating cost override for liquidity pre-checks. */
  readonly currentWeeklyOperatingCostCents?: bigint;
}

function sanitizeIdToken(raw: string): string {
  return raw.replace(/[^A-Za-z0-9._:-]/g, '_');
}

function compactIdSlug(raw: string, maxLen = 24): string {
  const clean = sanitizeIdToken(raw);
  if (clean.length <= maxLen) {
    return clean;
  }
  let hash = 0x811c_9dc5;
  for (let i = 0; i < clean.length; i += 1) {
    hash ^= clean.charCodeAt(i);
    hash = Math.imul(hash, 0x0100_0193) >>> 0;
  }
  const hex = hash.toString(16).padStart(8, '0');
  return `${clean.slice(0, Math.max(1, maxLen - 9))}_${hex}`;
}

function makeBatchFromCommands(params: {
  readonly batchIdRaw: string;
  readonly worldId: WorldState['worldId'];
  readonly airlineId: AirlineId;
  readonly expectedVersion: number;
  readonly commands: readonly Command[];
}): CommandBatch {
  const batchId = asBatchId(compactIdSlug(params.batchIdRaw, 84));
  const envelopes: CommandEnvelope[] = params.commands.map((command, idx) => ({
    id: asCommandId(
      compactIdSlug(`cmd:${batchId}:${String(idx + 1)}`, 112),
    ),
    worldId: params.worldId,
    airlineId: params.airlineId,
    expectedVersion: params.expectedVersion,
    command,
  }));
  return {
    id: batchId,
    commands: envelopes,
  };
}

function resolveOrDraftServiceForPair(params: {
  readonly stateServices: Readonly<Record<string, CommercialServiceState>>;
  readonly ownActiveServiceByOd: ReadonlyMap<string, CommercialServiceState>;
  readonly draftServicesByOd: ReadonlyMap<string, CommercialServiceState>;
  readonly draftServicesById: ReadonlyMap<string, CommercialServiceState>;
  readonly airlineId: AirlineId;
  readonly originId: AirportId;
  readonly destinationId: AirportId;
  readonly defaultFareCents: number;
  readonly weekIndex: number;
}): {
  readonly serviceId: ServiceId;
  readonly fareCents: number;
  readonly needsUpsert: boolean;
} {
  const {
    stateServices,
    ownActiveServiceByOd,
    draftServicesByOd,
    draftServicesById,
    airlineId,
    originId,
    destinationId,
    defaultFareCents,
    weekIndex,
  } = params;

  const odKey = `${originId}:${destinationId}`;
  const existingDraft = draftServicesByOd.get(odKey);
  if (existingDraft) {
    return {
      serviceId: existingDraft.id,
      fareCents: Number(existingDraft.fareCents),
      needsUpsert: false,
    };
  }

  // Reuse active owned service on exact (originId, destinationId) if available.
  const existingActive = ownActiveServiceByOd.get(odKey);
  if (existingActive) {
    return {
      serviceId: existingActive.id,
      fareCents: Number(existingActive.fareCents),
      needsUpsert: false,
    };
  }

  const baseId = sanitizeIdToken(`svc:${airlineId}:${originId}:${destinationId}`);
  let candidateId = baseId;
  if (stateServices[candidateId] !== undefined || draftServicesById.has(candidateId)) {
    let suffix = weekIndex;
    candidateId = `${baseId}:w${String(suffix)}`;
    while (stateServices[candidateId] !== undefined || draftServicesById.has(candidateId)) {
      suffix += 1;
      candidateId = `${baseId}:w${String(suffix)}`;
    }
  }

  return {
    serviceId: asServiceId(candidateId.slice(0, 120)),
    fareCents: defaultFareCents,
    needsUpsert: true,
  };
}

function resolveOrDraftThroughServiceForLegs(params: {
  readonly stateThroughServices: Readonly<Record<string, ThroughServiceState>>;
  readonly ownActiveThroughByLegs: ReadonlyMap<string, ThroughServiceState>;
  readonly airlineId: AirlineId;
  readonly legServiceIds: readonly [ServiceId, ServiceId];
  readonly originId: AirportId;
  readonly destinationId: AirportId;
  readonly defaultFareCents: number;
  readonly weekIndex: number;
}): {
  readonly throughServiceId: ThroughServiceId;
  readonly fareCents: number;
  readonly needsUpsert: boolean;
} {
  const {
    stateThroughServices,
    ownActiveThroughByLegs,
    airlineId,
    legServiceIds,
    originId,
    destinationId,
    defaultFareCents,
    weekIndex,
  } = params;

  const legPairKey = `${legServiceIds[0]}>${legServiceIds[1]}`;
  const existingActive = ownActiveThroughByLegs.get(legPairKey);
  if (existingActive) {
    return {
      throughServiceId: existingActive.id,
      fareCents: Number(existingActive.fareCents),
      needsUpsert: false,
    };
  }

  const baseId = sanitizeIdToken(`tsvc:${airlineId}:${originId}:${destinationId}`);
  let candidateId = baseId;
  if (stateThroughServices[candidateId] !== undefined) {
    let suffix = weekIndex;
    candidateId = `${baseId}:w${String(suffix)}`;
    while (stateThroughServices[candidateId] !== undefined) {
      suffix += 1;
      candidateId = `${baseId}:w${String(suffix)}`;
    }
  }

  return {
    throughServiceId: asThroughServiceId(candidateId.slice(0, 120)),
    fareCents: defaultFareCents,
    needsUpsert: true,
  };
}

function computeTargetInitialFareCents(params: {
  readonly catalog: CatalogIndex;
  readonly originId: AirportId;
  readonly destinationId: AirportId;
  readonly personality: AiPersonalityProfile;
  readonly publicCompetitorMinFareCents?: bigint | null;
}): number {
  const dist = params.catalog.getPairDistanceMeters(params.originId, params.destinationId);
  const refFare = computeReferenceFareCents(dist);
  let target = mulDivRoundHalfAwayFromZero(
    refFare,
    BigInt(params.personality.initialFareMultiplierBps),
    10_000n,
  );
  if (
    params.publicCompetitorMinFareCents !== undefined &&
    params.publicCompetitorMinFareCents !== null &&
    params.publicCompetitorMinFareCents > 0n
  ) {
    // Anchor near public market pricing without extreme undercutting.
    const compAdjusted = mulDivRoundHalfAwayFromZero(
      params.publicCompetitorMinFareCents,
      9_800n,
      10_000n,
    );
    const floorRef = mulDivRoundHalfAwayFromZero(refFare, 7_500n, 10_000n);
    const blended = divRoundHalfAwayFromZero(target + compAdjusted, 2n);
    target = blended > floorRef ? blended : floorRef;
  }
  const clamped = target < 500n ? 500n : target > 50_000_000n ? 50_000_000n : target;
  return Number(clamped);
}

interface RawDraftCandidate {
  readonly candidateId: string;
  readonly kind: AiCandidateKind;
  readonly description: string;
  readonly batch: CommandBatch;
  readonly topology?: AiRotationTopology;
  readonly touchedOdMarkets: readonly string[];
  readonly effectiveFromMinute: number;
  readonly partnershipSynergy?: BilateralPartnershipSynergyReport;
  readonly hubWaveTargetLayoverMinutes?: number;
}

const publicMarketIndexCache = new WeakMap<
  WorldState,
  {
    readonly publicSeatsByOd: ReadonlyMap<string, bigint>;
    readonly minFareByOd: ReadonlyMap<string, bigint>;
  }
>();

function buildPublicSeatsAndMinFareIndex(
  state: WorldState,
  catalog: CatalogIndex,
): {
  readonly publicSeatsByOd: ReadonlyMap<string, bigint>;
  readonly minFareByOd: ReadonlyMap<string, bigint>;
} {
  const hit = publicMarketIndexCache.get(state);
  if (hit) {
    return hit;
  }
  const seatsByOd = new Map<string, bigint>();
  const minFareByOd = new Map<string, bigint>();

  for (const svc of Object.values(state.services)) {
    if (svc.lifecycle === 'discontinued') continue;
    const odKey = `${svc.originId}:${svc.destinationId}`;
    const prevMin = minFareByOd.get(odKey);
    if (prevMin === undefined || svc.fareCents < prevMin) {
      minFareByOd.set(odKey, svc.fareCents);
    }
  }

  for (const ac of Object.values(state.fleet)) {
    if (ac.lifecycle !== 'active' || ac.retirementEffectiveMinute !== null) continue;
    const acType = catalog.aircraftTypes.get(ac.typeId);
    if (!acType) continue;
    const revs = getOrderedAircraftRevisions(state.schedules[ac.id]);
    const finalRev = revs[revs.length - 1];
    if (!finalRev) continue;
    for (const rot of finalRev.rotations) {
      for (const leg of rot.legs) {
        const svc = state.services[leg.serviceId];
        if (!svc || svc.lifecycle === 'discontinued') continue;
        const odKey = `${svc.originId}:${svc.destinationId}`;
        const effSeats = resolveEffectiveLegSeatCapacity(
          acType,
          ac.cabinConfig,
          svc.maxBoardedPassengers,
        );
        seatsByOd.set(odKey, (seatsByOd.get(odKey) ?? 0n) + BigInt(effSeats));
      }
    }
  }

  const built = { publicSeatsByOd: seatsByOd, minFareByOd };
  publicMarketIndexCache.set(state, built);
  return built;
}

const aiShortlistCache = new WeakMap<CatalogIndex, readonly AircraftTypeFixture[]>();

/** Maximum top-ranked operational hubs pre-indexed per catalog for bounded AI base expansion (ADR 0008 / 0010). */
export const AI_CANDIDATE_HUB_SHORTLIST_SIZE = 16;

const AI_SECONDARY_HUB_DEST_POOL_SIZE = 64;

const aiHubShortlistCache = new WeakMap<
  CatalogIndex,
  {
    readonly topHubs: readonly AirportFixture[];
    readonly topDemandAirports: readonly AirportFixture[];
  }
>();

function scoreOperationalHubAirport(apt: AirportFixture): bigint {
  // Deterministic integer hub-attractiveness score combining catchment population, slot throughput, and runway length.
  return (
    BigInt(apt.populationCatchment) +
    BigInt(apt.movementsPerHour) * 120_000n +
    BigInt(apt.movementsPer15Minutes) * 200_000n +
    BigInt(apt.longestRunwayMeters) * 500n
  );
}

function getOrBuildAiHubShortlistEntry(catalog: CatalogIndex): {
  readonly topHubs: readonly AirportFixture[];
  readonly topDemandAirports: readonly AirportFixture[];
} {
  const cached = aiHubShortlistCache.get(catalog);
  if (cached) {
    return cached;
  }

  const operational = catalog.sortedAirports.filter(
    (apt) =>
      apt.runwayCount > 0 &&
      apt.movementsPerHour > 0 &&
      apt.movementsPer15Minutes > 0 &&
      apt.populationCatchment > 0,
  );
  const scored = operational
    .map((apt) => ({ apt, score: scoreOperationalHubAirport(apt) }))
    .sort((a, b) => {
      if (a.score !== b.score) {
        return a.score > b.score ? -1 : 1;
      }
      return compareCodepoint(a.apt.id, b.apt.id);
    })
    .map((entry) => entry.apt);

  const built = {
    topHubs: scored.slice(0, AI_CANDIDATE_HUB_SHORTLIST_SIZE),
    topDemandAirports: scored.slice(0, AI_SECONDARY_HUB_DEST_POOL_SIZE),
  };
  aiHubShortlistCache.set(catalog, built);
  return built;
}

/**
 * Returns the deterministic, WeakMap-cached top-16 operational hub shortlist for bounded AI
 * secondary-base expansion (guarantees Phase-30 AI never scans all 3,436 airports per candidate).
 */
export function getAiCandidateHubShortlist(catalog: CatalogIndex): readonly AirportFixture[] {
  return getOrBuildAiHubShortlistEntry(catalog).topHubs;
}

function isDefaultLayoutMzfwValid(acType: AircraftTypeFixture): boolean {
  if (!hasRealAircraftPhysics(acType)) {
    return true;
  }
  const defConfig = getDefaultAircraftCabinConfig(acType);
  return computeConfiguredCabinStats(acType, defConfig.sections).validMzfw;
}

function isParetoDominated(a: AircraftTypeFixture, b: AircraftTypeFixture): boolean {
  // b strictly dominates a if b has <= fuel/seat, <= price/seat, <= runway, >= range (with at least one strict).
  const fuelA = BigInt(a.fuelBurnKgPerKmMilli) * BigInt(b.economySeats);
  const fuelB = BigInt(b.fuelBurnKgPerKmMilli) * BigInt(a.economySeats);
  const priceA = BigInt(a.purchasePriceCents) * BigInt(b.economySeats);
  const priceB = BigInt(b.purchasePriceCents) * BigInt(a.economySeats);
  const rwyA = a.takeoffRunwayMtowSlMeters ?? a.minRunwayLengthMeters;
  const rwyB = b.takeoffRunwayMtowSlMeters ?? b.minRunwayLengthMeters;
  const noWorse =
    fuelB <= fuelA &&
    priceB <= priceA &&
    rwyB <= rwyA &&
    b.rangeMeters >= a.rangeMeters;
  const strictlyBetter =
    fuelB < fuelA ||
    priceB < priceA ||
    rwyB < rwyA ||
    b.rangeMeters > a.rangeMeters;
  return noWorse && strictlyBetter;
}

function scoreShortlistCandidate(
  ac: AircraftTypeFixture,
  mode: 'efficiency' | 'short_runway' | 'long_range',
): bigint {
  // Pure integer efficiency metric (lower is better): fuel/seat-km + amortized price/seat + mode term
  const seats = BigInt(Math.max(1, ac.economySeats));
  const fuelPerSeat = (BigInt(ac.fuelBurnKgPerKmMilli) * 1_000n) / seats; // micro-kg / seat-km
  const pricePerSeatM = BigInt(ac.purchasePriceCents) / (seats * 100_000n); // $1k per seat
  const rwy = BigInt(ac.takeoffRunwayMtowSlMeters ?? ac.minRunwayLengthMeters);
  if (mode === 'short_runway') {
    return rwy * 50n + fuelPerSeat + pricePerSeatM * 2n;
  }
  if (mode === 'long_range') {
    const rangeKm = BigInt(Math.floor(ac.rangeMeters / 1_000));
    return fuelPerSeat + pricePerSeatM * 2n - rangeKm * 4n;
  }
  return fuelPerSeat * 2n + pricePerSeatM * 4n + rwy / 4n;
}

/**
 * Pre-indexes a deterministic Pareto-efficient shortlist of ~10-12 in-production aircraft across
 * size, range, and runway tiers when `catalog.aircraftTypes.size > 20` (preventing Phase-30 AI from
 * scanning all 144 multi-decade models on every candidate route).
 * For compact catalogs (`<= 20` types, e.g., M0/MVP-100), returns all catalog aircraft unchanged.
 */
export function getAiCandidateAircraftShortlist(
  catalog: CatalogIndex,
): readonly AircraftTypeFixture[] {
  const cached = aiShortlistCache.get(catalog);
  if (cached) {
    return cached;
  }

  const allSorted = [...catalog.aircraftTypes.values()].sort((a, b) =>
    compareCodepoint(a.id, b.id),
  );
  if (allSorted.length <= 20) {
    aiShortlistCache.set(catalog, allSorted);
    return allSorted;
  }

  const inProd = allSorted.filter((ac) => ac.inProduction !== false && isDefaultLayoutMzfwValid(ac));
  const pool = inProd.length > 0 ? inProd : allSorted.filter(isDefaultLayoutMzfwValid);
  const effectivePool = pool.length > 0 ? pool : allSorted;

  interface ShortlistTier {
    readonly mode: 'efficiency' | 'short_runway' | 'long_range';
    readonly match: (ac: AircraftTypeFixture) => boolean;
  }

  const tiers: readonly ShortlistTier[] = [
    {
      mode: 'short_runway',
      match: (ac) => ac.economySeats <= 50,
    },
    {
      mode: 'short_runway',
      match: (ac) =>
        ac.economySeats >= 51 &&
        ac.economySeats <= 85 &&
        (ac.propulsionType === 'turboprop' || (ac.takeoffRunwayMtowSlMeters ?? ac.minRunwayLengthMeters) <= 1_500),
    },
    {
      mode: 'short_runway',
      match: (ac) =>
        ac.economySeats >= 70 &&
        ac.economySeats <= 125 &&
        ac.propulsionType !== 'turboprop' &&
        (ac.takeoffRunwayMtowSlMeters ?? ac.minRunwayLengthMeters) <= 1_750,
    },
    {
      mode: 'efficiency',
      match: (ac) => ac.economySeats >= 70 && ac.economySeats <= 120 && ac.propulsionType !== 'turboprop',
    },
    {
      mode: 'efficiency',
      match: (ac) => ac.economySeats >= 121 && ac.economySeats <= 165,
    },
    {
      mode: 'efficiency',
      match: (ac) => ac.economySeats >= 166 && ac.economySeats <= 195,
    },
    {
      mode: 'efficiency',
      match: (ac) => ac.economySeats >= 196 && ac.economySeats <= 240 && ac.rangeMeters < 7_200_000,
    },
    {
      mode: 'long_range',
      match: (ac) => ac.economySeats >= 160 && ac.economySeats <= 240 && ac.rangeMeters >= 7_200_000,
    },
    {
      mode: 'efficiency',
      match: (ac) => ac.economySeats >= 241 && ac.economySeats <= 315 && ac.rangeMeters < 14_500_000,
    },
    {
      mode: 'long_range',
      match: (ac) => ac.economySeats >= 241 && ac.economySeats <= 340 && ac.rangeMeters >= 14_500_000,
    },
    {
      mode: 'long_range',
      match: (ac) => ac.economySeats >= 241 && ac.rangeMeters >= 16_000_000,
    },
    {
      mode: 'efficiency',
      match: (ac) => ac.economySeats >= 341,
    },
  ];

  const chosenIds = new Set<string>();
  const shortlist: AircraftTypeFixture[] = [];

  for (const tier of tiers) {
    const bucket = effectivePool.filter(tier.match);
    if (bucket.length === 0) continue;
    const pareto = bucket.filter(
      (cand) => !bucket.some((other) => other.id !== cand.id && isParetoDominated(cand, other)),
    );
    const candidates = pareto.length > 0 ? pareto : bucket;
    const ranked = [...candidates].sort((a, b) => {
      const sa = scoreShortlistCandidate(a, tier.mode);
      const sb = scoreShortlistCandidate(b, tier.mode);
      if (sa !== sb) return sa < sb ? -1 : 1;
      return compareCodepoint(a.id, b.id);
    });
    for (const pick of ranked) {
      if (!chosenIds.has(pick.id)) {
        chosenIds.add(pick.id);
        shortlist.push(pick);
        break;
      }
    }
  }

  shortlist.sort((a, b) => compareCodepoint(a.id, b.id));
  const result = shortlist.length > 0 ? shortlist : effectivePool.slice(0, 12);
  aiShortlistCache.set(catalog, result);
  return result;
}

function rankAircraftTypesForRoute(params: {
  readonly catalog: CatalogIndex;
  readonly baseId: AirportId;
  readonly legPairs: readonly (readonly [AirportId, AirportId])[];
  readonly personality: AiPersonalityProfile;
  readonly weeklyTargetDemandPerLeg: bigint;
  readonly maxPurchasePriceCents?: bigint;
}): AircraftTypeFixture[] {
  const { catalog, baseId, legPairs, personality, weeklyTargetDemandPerLeg, maxPurchasePriceCents } =
    params;
  const baseAirport = catalog.airports.get(baseId);
  if (!baseAirport) return [];

  const candidateTypes = getAiCandidateAircraftShortlist(catalog);
  const feasible: AircraftTypeFixture[] = [];
  for (const acType of candidateTypes) {
    if (
      maxPurchasePriceCents !== undefined &&
      BigInt(acType.purchasePriceCents) > maxPurchasePriceCents
    ) {
      continue;
    }
    if (validateAirportAircraftCompatibility(baseAirport, acType) !== null) {
      continue;
    }
    const allLegsOk = legPairs.every(([orig, dest]) =>
      validatePhysicalLegFeasibility({
        catalog,
        originId: orig,
        destinationId: dest,
        aircraftType: acType,
      }).ok,
    );
    if (allLegsOk) {
      feasible.push(acType);
    }
  }

  // Desired single-flight seats around weeklyDemand / 7 (daily equivalent), clamped to sensible range.
  const targetSeats = Number(
    weeklyTargetDemandPerLeg <= 350n
      ? 75n
      : weeklyTargetDemandPerLeg >= 3_000n
        ? 300n
        : divRoundHalfAwayFromZero(weeklyTargetDemandPerLeg, 7n),
  );

  return feasible.sort((a, b) => {
    const catA = classifyAircraftCategory(a);
    const catB = classifyAircraftCategory(b);
    const prefA = personality.preferredCategories.indexOf(catA);
    const prefB = personality.preferredCategories.indexOf(catB);
    if (prefA !== prefB) {
      return prefA - prefB;
    }
    const fitA = Math.abs(a.economySeats - targetSeats);
    const fitB = Math.abs(b.economySeats - targetSeats);
    if (fitA !== fitB) {
      return fitA - fitB;
    }
    return compareCodepoint(a.id, b.id);
  });
}

function allocateUniqueRevisionId(
  state: WorldState,
  aircraftIdOrTag: string,
  baseRevIdRaw: string,
): ReturnType<typeof asRevisionId> {
  const sched = state.schedules[aircraftIdOrTag];
  const usedIds = new Set<string>();
  if (sched) {
    if (sched.activeRevision) usedIds.add(sched.activeRevision.revisionId);
    for (const p of sched.pendingRevisions) usedIds.add(p.revisionId);
    for (const a of sched.archivedRevisions ?? []) usedIds.add(a.revisionId);
  }
  const cleanBase = compactIdSlug(baseRevIdRaw, 46);
  let candidate = cleanBase;
  let counter = 1;
  while (usedIds.has(candidate)) {
    counter += 1;
    candidate = `${cleanBase}_${String(counter)}`;
  }
  return asRevisionId(candidate);
}

/**
 * Generates bounded, deterministic, time-aware AI candidate `CommandBatch` plans across:
 * 1. `+10%` / `-10%` fare changes on active standalone and through-services
 * 2. Timetable removals, effective-dated route exits (`CancelThroughService` + `CancelService` + `SetAircraftSchedule`),
 *    and fleet downsizing (`SellAircraft` when idle/unassigned at base, or future-effective `RetireAircraft`)
 * 3. Out-and-back (`Base -> A -> Base`) and Triangle (`Base -> A -> B -> Base`) rotations on spare existing tails
 *    using local anchors `07:00, 09:30, 13:30, 17:30, 21:00` and `daily`/`weekday`/`three-day` patterns
 *    with non-destructive nearest-slot proposals
 * 4. Atomic Investment Plans (`BuyAircraft` `{ ref: batchRef }` + `UpsertService`s + optional `UpsertThroughService`
 *    + `SetAircraftSchedule` `{ batchRef }`).
 */
export function generateAiCandidatePlans(
  params: GenerateAiCandidatesParams,
): readonly AiCandidatePlan[] {
  const {
    snapshot,
    workingState,
    catalog,
    personality,
    budget,
    rng,
    roundIndex,
    preExistingOwnAircraftIds,
    isDistressed,
  } = params;

  const airlineId = snapshot.self.airlineId;
  if (resolveCarrierPositioningMode(workingState.settings) === 'v1') {
    return generateV1FlightLineCandidatePlans(params);
  }
  const airline = workingState.airlines[airlineId];
  if (!airline || airline.status === 'bankrupt') {
    return [];
  }

  const nextBoundaryMinute = snapshot.nextBoundaryMinute;
  const nextBoundaryNum = Number(nextBoundaryMinute);
  const weekIndex = snapshot.weekIndex;
  const homeAirportId = airline.homeAirportId;
  const rawOperatingBases = getAirlineOperatingBaseIds(airline);
  const orderedOperatingBaseIds: AirportId[] = [];
  if (rawOperatingBases.includes(homeAirportId) && catalog.airports.has(homeAirportId)) {
    orderedOperatingBaseIds.push(homeAirportId);
  }
  for (const bId of [...rawOperatingBases].sort(compareCodepoint)) {
    if (bId !== homeAirportId && catalog.airports.has(bId)) {
      orderedOperatingBaseIds.push(bId);
    }
  }
  if (orderedOperatingBaseIds.length === 0) {
    return [];
  }
  const operatingBaseSet = new Set<AirportId>(orderedOperatingBaseIds);

  const availableCashCents = airline.ledger.cash;
  const { publicSeatsByOd, minFareByOd } = buildPublicSeatsAndMinFareIndex(workingState, catalog);
  const staticDemand = getStaticCatalogOdDemandTable(catalog, workingState.rulesVersion);

  interface LazyDraftCandidate {
    readonly candidateId: string;
    build(): RawDraftCandidate;
  }

  const makeLazyDraft = (
    candidateId: string,
    factory: () => RawDraftCandidate,
  ): LazyDraftCandidate => {
    let cached: RawDraftCandidate | null = null;
    return {
      candidateId,
      build(): RawDraftCandidate {
        if (!cached) {
          cached = factory();
        }
        return cached;
      },
    };
  };

  const fareDrafts: LazyDraftCandidate[] = [];
  const downsizeAndExitDrafts: LazyDraftCandidate[] = [];
  const existingScheduleAddDrafts: RawDraftCandidate[] = [];
  const investmentDrafts: RawDraftCandidate[] = [];
  const baseExpansionDrafts: RawDraftCandidate[] = [];
  const partnershipDrafts: RawDraftCandidate[] = [];

  // Gather active own fleet (restricted to pre-existing tails for per-tail schedule/downsize edits).
  const activeOwnPreExistingFleet: AircraftState[] = Object.keys(workingState.fleet)
    .sort(compareCodepoint)
    .map((id) => workingState.fleet[id])
    .filter(
      (ac): ac is AircraftState =>
        Boolean(
          ac &&
            ac.ownerAirlineId === airlineId &&
            ac.lifecycle === 'active' &&
            ac.retirementEffectiveMinute === null &&
            preExistingOwnAircraftIds.has(ac.id),
        ),
    );

  // Collect services currently referenced by any active non-retiring own tail's final revision.
  const activeScheduledServiceIds = new Set<ServiceId>();
  for (const ac of Object.values(workingState.fleet)) {
    if (
      ac.ownerAirlineId !== airlineId ||
      ac.lifecycle !== 'active' ||
      ac.retirementEffectiveMinute !== null
    ) {
      continue;
    }
    const revs = getOrderedAircraftRevisions(workingState.schedules[ac.id]);
    const finalRev = revs[revs.length - 1];
    if (!finalRev) continue;
    for (const rot of finalRev.rotations) {
      for (const leg of rot.legs) {
        activeScheduledServiceIds.add(leg.serviceId);
      }
    }
  }

  // Index active owned services & 2-leg through-services once per round (zero O(|Services|) scan per draft).
  const ownActiveServiceByOd = new Map<string, CommercialServiceState>();
  const allOwnActiveServices: CommercialServiceState[] = [];
  for (const s of Object.values(workingState.services)) {
    if (
      s.airlineId === airlineId &&
      s.lifecycle === 'active' &&
      s.discontinueEffectiveMinute === null
    ) {
      allOwnActiveServices.push(s);
    }
  }
  allOwnActiveServices.sort((a, b) => compareCodepoint(a.id, b.id));
  for (const s of allOwnActiveServices) {
    const odKey = `${s.originId}:${s.destinationId}`;
    if (!ownActiveServiceByOd.has(odKey)) {
      ownActiveServiceByOd.set(odKey, s);
    }
  }

  const ownActiveThroughByLegs = new Map<string, ThroughServiceState>();
  const allOwnActiveThroughServices: ThroughServiceState[] = [];
  for (const ts of Object.values(workingState.throughServices)) {
    if (
      ts.airlineId === airlineId &&
      ts.lifecycle === 'active' &&
      ts.discontinueEffectiveMinute === null
    ) {
      allOwnActiveThroughServices.push(ts);
    }
  }
  allOwnActiveThroughServices.sort((a, b) => compareCodepoint(a.id, b.id));
  for (const ts of allOwnActiveThroughServices) {
    if (ts.legServiceIds.length === 2) {
      const legPairKey = `${ts.legServiceIds[0] ?? ''}>${ts.legServiceIds[1] ?? ''}`;
      if (!ownActiveThroughByLegs.has(legPairKey)) {
        ownActiveThroughByLegs.set(legPairKey, ts);
      }
    }
  }

  // -------------------------------------------------------------------------
  // 1. Fare Changes (+10% and -10% on active standalone & through-services)
  // -------------------------------------------------------------------------
  const activeOwnServices = allOwnActiveServices.filter((s) =>
    activeScheduledServiceIds.has(s.id),
  );

  for (const svc of activeOwnServices) {
    const odKey = `${svc.originId}:${svc.destinationId}`;
    for (const [tag, factorNum] of [
      ['plus10', 110n],
      ['minus10', 90n],
    ] as const) {
      const nextFareBig = mulDivRoundHalfAwayFromZero(svc.fareCents, factorNum, 100n);
      const nextFare = Number(nextFareBig < 100n ? 100n : nextFareBig);
      if (BigInt(nextFare) === svc.fareCents) continue;

      const candId = `fare:svc:${svc.id}:${tag}:r${String(roundIndex)}`;
      fareDrafts.push(
        makeLazyDraft(candId, () => ({
          candidateId: candId,
          kind: 'fare_adjustment',
          description: `Adjust standalone fare ${tag === 'plus10' ? '+10%' : '-10%'} on ${svc.id} (${odKey}) to ${String(nextFare)}c`,
          batch: makeBatchFromCommands({
            batchIdRaw: `b:${airlineId}:w${String(weekIndex)}:r${String(roundIndex)}:fsvc:${svc.id}:${tag}`,
            worldId: workingState.worldId,
            airlineId,
            expectedVersion: workingState.currentVersion,
            commands: [
              {
                kind: 'UpsertService',
                serviceId: svc.id,
                originId: svc.originId,
                destinationId: svc.destinationId,
                fareCents: nextFare,
              },
            ],
          }),
          touchedOdMarkets: [odKey],
          effectiveFromMinute: nextBoundaryNum,
        })),
      );
    }
  }

  const activeOwnThroughServices = allOwnActiveThroughServices.filter((ts) =>
    ts.legServiceIds.every((id) => activeScheduledServiceIds.has(id)),
  );

  for (const ts of activeOwnThroughServices) {
    const firstSvc = workingState.services[ts.legServiceIds[0] ?? ''];
    const lastSvc = workingState.services[ts.legServiceIds[ts.legServiceIds.length - 1] ?? ''];
    if (!firstSvc || !lastSvc) continue;
    const odKey = `${firstSvc.originId}:${lastSvc.destinationId}`;

    for (const [tag, factorNum] of [
      ['plus10', 110n],
      ['minus10', 90n],
    ] as const) {
      const nextFareBig = mulDivRoundHalfAwayFromZero(ts.fareCents, factorNum, 100n);
      const nextFare = Number(nextFareBig < 100n ? 100n : nextFareBig);
      if (BigInt(nextFare) === ts.fareCents) continue;

      const candId = `fare:tsvc:${ts.id}:${tag}:r${String(roundIndex)}`;
      fareDrafts.push(
        makeLazyDraft(candId, () => ({
          candidateId: candId,
          kind: 'fare_adjustment',
          description: `Adjust through-service fare ${tag === 'plus10' ? '+10%' : '-10%'} on ${ts.id} (${odKey}) to ${String(nextFare)}c`,
          batch: makeBatchFromCommands({
            batchIdRaw: `b:${airlineId}:w${String(weekIndex)}:r${String(roundIndex)}:ftsvc:${ts.id}:${tag}`,
            worldId: workingState.worldId,
            airlineId,
            expectedVersion: workingState.currentVersion,
            commands: [
              {
                kind: 'UpsertThroughService',
                throughServiceId: ts.id,
                legServiceIds: [...ts.legServiceIds],
                fareCents: nextFare,
              },
            ],
          }),
          touchedOdMarkets: [odKey],
          effectiveFromMinute: nextBoundaryNum,
        })),
      );
    }
  }

  // -------------------------------------------------------------------------
  // 2. Fleet Downsizing (SellAircraft / RetireAircraft), Timetable Removals & Route Exit
  // -------------------------------------------------------------------------
  for (const ac of activeOwnPreExistingFleet) {
    const sched = workingState.schedules[ac.id];
    const orderedRevs = getOrderedAircraftRevisions(sched);
    const finalRev = orderedRevs[orderedRevs.length - 1] ?? null;
    const hasAssignedRotations =
      Boolean(sched?.activeRevision && sched.activeRevision.rotations.length > 0) ||
      Boolean(sched?.pendingRevisions.some((r) => r.rotations.length > 0));

    if (!hasAssignedRotations) {
      // Unassigned tail: immediate SellAircraft if idle at maintenanceBase, else future-effective RetireAircraft.
      const hasCommitments = getOccurrencesForAircraft(workingState.occurrences, ac.id).some(
        (occ) =>
          Number(occ.departureMinute) >= nextBoundaryNum ||
          Number(occ.arrivalMinute) > nextBoundaryNum,
      );
      if (
        !hasCommitments &&
        ac.currentAirportId === ac.maintenanceBaseId &&
        Number(ac.groundOccupancyUntilMinute) <= nextBoundaryNum
      ) {
        const candId = `downsize:sell:${ac.id}:r${String(roundIndex)}`;
        downsizeAndExitDrafts.push(
          makeLazyDraft(candId, () => ({
            candidateId: candId,
            kind: 'fleet_downsize',
            description: `Immediately sell idle unassigned aircraft ${ac.id} at base ${ac.maintenanceBaseId}`,
            batch: makeBatchFromCommands({
              batchIdRaw: `b:${airlineId}:w${String(weekIndex)}:r${String(roundIndex)}:sell:${ac.id}`,
              worldId: workingState.worldId,
              airlineId,
              expectedVersion: workingState.currentVersion,
              commands: [{ kind: 'SellAircraft', aircraftId: ac.id }],
            }),
            touchedOdMarkets: [],
            effectiveFromMinute: nextBoundaryNum,
          })),
        );
      } else {
        const candId = `downsize:retire:${ac.id}:r${String(roundIndex)}`;
        downsizeAndExitDrafts.push(
          makeLazyDraft(candId, () => {
            const safeRetire = computeEarliestUnfrozenTransitionMinute({
              state: workingState,
              aircraftId: ac.id,
              nextBoundaryMinute,
              catalog,
              proposedRotations: [],
            });
            const effMin = Math.max(nextBoundaryNum, Number(safeRetire.earliestEffectiveMinute));
            return {
              candidateId: candId,
              kind: 'fleet_downsize',
              description: `Stage future-effective RetireAircraft on ${ac.id} effective minute ${String(effMin)}`,
              batch: makeBatchFromCommands({
                batchIdRaw: `b:${airlineId}:w${String(weekIndex)}:r${String(roundIndex)}:retire:${ac.id}`,
                worldId: workingState.worldId,
                airlineId,
                expectedVersion: workingState.currentVersion,
                commands: [
                  {
                    kind: 'RetireAircraft',
                    aircraftId: ac.id,
                    effectiveFromMinute: effMin,
                  },
                ],
              }),
              touchedOdMarkets: [],
              effectiveFromMinute: effMin,
            };
          }),
        );
      }
      continue;
    }

    // Active scheduled tail:
    // (a) Future-effective RetireAircraft candidate after safe base return (evaluated lazily on quota selection)
    const touchedByTail = new Set<string>();
    for (const rot of finalRev?.rotations ?? []) {
      for (const leg of rot.legs) {
        const svc = workingState.services[leg.serviceId];
        if (svc) touchedByTail.add(`${svc.originId}:${svc.destinationId}`);
      }
    }
    const sortedTouchedByTail = [...touchedByTail].sort(compareCodepoint);
    const retireCandId = `downsize:retire:${ac.id}:r${String(roundIndex)}`;
    downsizeAndExitDrafts.push(
      makeLazyDraft(retireCandId, () => {
        const safeRetire = computeEarliestUnfrozenTransitionMinute({
          state: workingState,
          aircraftId: ac.id,
          nextBoundaryMinute,
          catalog,
          proposedRotations: [],
        });
        const retireEffMin = Math.max(nextBoundaryNum, Number(safeRetire.earliestEffectiveMinute));
        return {
          candidateId: retireCandId,
          kind: 'fleet_downsize',
          description: `Retire scheduled aircraft ${ac.id} after safe base return at minute ${String(retireEffMin)}`,
          batch: makeBatchFromCommands({
            batchIdRaw: `b:${airlineId}:w${String(weekIndex)}:r${String(roundIndex)}:retire:${ac.id}`,
            worldId: workingState.worldId,
            airlineId,
            expectedVersion: workingState.currentVersion,
            commands: [
              {
                kind: 'RetireAircraft',
                aircraftId: ac.id,
                effectiveFromMinute: retireEffMin,
              },
            ],
          }),
          touchedOdMarkets: sortedTouchedByTail,
          effectiveFromMinute: retireEffMin,
        };
      }),
    );

    // (b) Timetable frequency reduction (thin self-contained Base -> ... -> Base loops when >= 4 exist)
    const allBaseClosed =
      Boolean(finalRev && finalRev.rotations.length >= 4) &&
      (finalRev?.rotations ?? []).every((rot) => {
        const firstSvc = workingState.services[rot.legs[0]?.serviceId ?? ''];
        const lastSvc =
          workingState.services[rot.legs[rot.legs.length - 1]?.serviceId ?? ''];
        return (
          firstSvc?.originId === ac.maintenanceBaseId &&
          lastSvc?.destinationId === ac.maintenanceBaseId
        );
      });
    if (finalRev && allBaseClosed) {
      const reducedRotations = finalRev.rotations.filter((_, idx) => idx % 2 === 0);
      if (reducedRotations.length > 0 && reducedRotations.length < finalRev.rotations.length) {
        const trimCandId = `sched:trim:${ac.id}:r${String(roundIndex)}`;
        const origRotLen = finalRev.rotations.length;
        downsizeAndExitDrafts.push(
          makeLazyDraft(trimCandId, () => {
            const safeReduce = computeEarliestUnfrozenTransitionMinute({
              state: workingState,
              aircraftId: ac.id,
              nextBoundaryMinute,
              catalog,
              proposedRotations: reducedRotations,
            });
            const effMin = Math.max(nextBoundaryNum, Number(safeReduce.earliestEffectiveMinute));
            const revId = allocateUniqueRevisionId(
              workingState,
              ac.id,
              `rev:${airlineId}:w${String(weekIndex)}:r${String(roundIndex)}:trim:${ac.id}`,
            );
            return {
              candidateId: trimCandId,
              kind: 'schedule_removal',
              description: `Reduce weekly frequency on ${ac.id} from ${String(origRotLen)} to ${String(reducedRotations.length)} rotations effective ${String(effMin)}`,
              batch: makeBatchFromCommands({
                batchIdRaw: `b:${airlineId}:w${String(weekIndex)}:r${String(roundIndex)}:trim:${ac.id}`,
                worldId: workingState.worldId,
                airlineId,
                expectedVersion: workingState.currentVersion,
                commands: [
                  {
                    kind: 'SetAircraftSchedule',
                    aircraft: { aircraftId: ac.id },
                    revision: {
                      revisionId: revId,
                      effectiveFromMinute: effMin,
                      rotations: reducedRotations,
                    },
                  },
                ],
              }),
              touchedOdMarkets: sortedTouchedByTail,
              effectiveFromMinute: effMin,
            };
          }),
        );
      }
    }
  }

  // (c) Route Exit candidates: group rotations by distinct unordered service-set signature so circular loops
  //     (Base->A->Base or Base->A->B->Base) exit cleanly together with dependent through-services.
  const routeLoopGroups = new Map<
    string,
    {
      readonly serviceIds: Set<ServiceId>;
      readonly touchedAircraftIds: Set<AircraftId>;
    }
  >();

  for (const ac of activeOwnPreExistingFleet) {
    const revs = getOrderedAircraftRevisions(workingState.schedules[ac.id]);
    const finalRev = revs[revs.length - 1];
    if (!finalRev || finalRev.rotations.length === 0) continue;

    for (const rot of finalRev.rotations) {
      const legSvcIds = [...new Set(rot.legs.map((l) => l.serviceId))].sort(compareCodepoint);
      if (legSvcIds.length === 0) continue;
      const sig = legSvcIds.join('+');
      const existing = routeLoopGroups.get(sig);
      if (existing) {
        for (const s of legSvcIds) existing.serviceIds.add(s);
        existing.touchedAircraftIds.add(ac.id);
      } else {
        routeLoopGroups.set(sig, {
          serviceIds: new Set(legSvcIds),
          touchedAircraftIds: new Set([ac.id]),
        });
      }
    }
  }

  // Pre-index own active fleet rotations and services used by newly bought aircraft this week
  // so routeLoopGroups checks run in O(|ownRotations|) instead of O(|routeLoops| * |worldFleet|).
  const ownActiveRotationServiceLists: (readonly ServiceId[])[] = [];
  const servicesUsedByNewThisWeek = new Set<ServiceId>();
  for (const ac of Object.values(workingState.fleet)) {
    if (ac.ownerAirlineId !== airlineId) continue;
    const revs = getOrderedAircraftRevisions(workingState.schedules[ac.id]);
    if (!preExistingOwnAircraftIds.has(ac.id)) {
      for (const rev of revs) {
        for (const rot of rev.rotations) {
          for (const leg of rot.legs) {
            servicesUsedByNewThisWeek.add(leg.serviceId);
          }
        }
      }
    }
    if (ac.lifecycle === 'active' && ac.retirementEffectiveMinute === null) {
      const finalRev = revs[revs.length - 1];
      if (finalRev) {
        for (const rot of finalRev.rotations) {
          ownActiveRotationServiceLists.push(rot.legs.map((l) => l.serviceId));
        }
      }
    }
  }

  for (const [sig, group] of [...routeLoopGroups.entries()].sort((a, b) =>
    compareCodepoint(a[0], b[0]),
  )) {
    // Only cancel services that will no longer be referenced by any OTHER kept rotation across own fleet.
    const removedSvcSet = group.serviceIds;
    let usedByNewThisWeek = false;
    for (const svcId of removedSvcSet) {
      if (servicesUsedByNewThisWeek.has(svcId)) {
        usedByNewThisWeek = true;
        break;
      }
    }
    if (usedByNewThisWeek) continue;

    const stillUsedElsewhere = new Set<ServiceId>();
    for (const rotSvcs of ownActiveRotationServiceLists) {
      const usesGroup = rotSvcs.some((svcId) => removedSvcSet.has(svcId));
      if (!usesGroup) {
        for (const svcId of rotSvcs) {
          stillUsedElsewhere.add(svcId);
        }
      }
    }

    const sortedTouchedAircraftIds = [...group.touchedAircraftIds]
      .filter((acId) => {
        const revs = getOrderedAircraftRevisions(workingState.schedules[acId]);
        return revs.length > 0;
      })
      .sort(compareCodepoint);

    const servicesToCancel = [...removedSvcSet]
      .filter((svcId) => {
        const svc = workingState.services[svcId];
        return (
          Boolean(svc && svc.lifecycle === 'active' && svc.discontinueEffectiveMinute === null) &&
          !stillUsedElsewhere.has(svcId)
        );
      })
      .sort(compareCodepoint);

    const cancelSvcSet = new Set(servicesToCancel);
    const dependentThroughToCancel = allOwnActiveThroughServices
      .filter((ts) => ts.legServiceIds.some((legId) => cancelSvcSet.has(legId)))
      .map((ts) => ts.id);

    if (
      sortedTouchedAircraftIds.length === 0 &&
      dependentThroughToCancel.length === 0 &&
      servicesToCancel.length === 0
    ) {
      continue;
    }

    const slug = sanitizeIdToken(sig).slice(0, 36);
    const exitCandId = `exit:${slug}:r${String(roundIndex)}`;
    downsizeAndExitDrafts.push(
      makeLazyDraft(exitCandId, () => {
        const scheduleCommands: Command[] = [];
        let maxCutoffMinute = nextBoundaryNum;

        for (const acId of sortedTouchedAircraftIds) {
          const revs = getOrderedAircraftRevisions(workingState.schedules[acId]);
          const finalRev = revs[revs.length - 1];
          if (!finalRev) continue;
          const remainingRotations = finalRev.rotations.filter(
            (rot) => !rot.legs.some((l) => removedSvcSet.has(l.serviceId)),
          );
          const safeInfo = computeEarliestUnfrozenTransitionMinute({
            state: workingState,
            aircraftId: acId,
            nextBoundaryMinute,
            catalog,
            proposedRotations: remainingRotations,
          });
          const effMin = Math.max(nextBoundaryNum, Number(safeInfo.earliestEffectiveMinute));
          if (effMin > maxCutoffMinute) {
            maxCutoffMinute = effMin;
          }
          const revId = allocateUniqueRevisionId(
            workingState,
            acId,
            `rev:${airlineId}:w${String(weekIndex)}:r${String(roundIndex)}:exit:${acId}:${sig.slice(0, 24)}`,
          );
          scheduleCommands.push({
            kind: 'SetAircraftSchedule',
            aircraft: { aircraftId: acId },
            revision: {
              revisionId: revId,
              effectiveFromMinute: effMin,
              rotations: remainingRotations,
            },
          });
        }

        const exitCommands: Command[] = [
          ...scheduleCommands,
          ...dependentThroughToCancel.map(
            (throughServiceId): Command => ({
              kind: 'CancelThroughService',
              throughServiceId,
              effectiveFromMinute: maxCutoffMinute,
            }),
          ),
          ...servicesToCancel.map(
            (serviceId): Command => ({
              kind: 'CancelService',
              serviceId,
              effectiveFromMinute: maxCutoffMinute,
            }),
          ),
        ];

        const touchedOds = new Set<string>();
        for (const svcId of removedSvcSet) {
          const svc = workingState.services[svcId];
          if (svc) touchedOds.add(`${svc.originId}:${svc.destinationId}`);
        }
        for (const tsId of dependentThroughToCancel) {
          const ts = workingState.throughServices[tsId];
          if (!ts) continue;
          const f = workingState.services[ts.legServiceIds[0] ?? ''];
          const l = workingState.services[ts.legServiceIds[ts.legServiceIds.length - 1] ?? ''];
          if (f && l) touchedOds.add(`${f.originId}:${l.destinationId}`);
        }

        return {
          candidateId: exitCandId,
          kind: 'route_exit',
          description: `Exit route loop [${[...touchedOds].join(', ')}] effective minute ${String(maxCutoffMinute)}`,
          batch: makeBatchFromCommands({
            batchIdRaw: `b:${airlineId}:w${String(weekIndex)}:r${String(roundIndex)}:exit:${slug}`,
            worldId: workingState.worldId,
            airlineId,
            expectedVersion: workingState.currentVersion,
            commands: exitCommands,
          }),
          touchedOdMarkets: [...touchedOds].sort(compareCodepoint),
          effectiveFromMinute: maxCutoffMinute,
        };
      }),
    );
  }

  // -------------------------------------------------------------------------
  // 3 & 3b. Rank Candidate Destinations, Triangle Pairs & Hub-Wave Bank Anchors Per Operating Base
  // -------------------------------------------------------------------------
  // Determine preferred fleet category range envelope so regional specialists prioritize regional-range spokes
  // and long-haul flagship carriers prioritize medium/long-haul trunks before falling back to other markets.
  const primaryCategory = personality.preferredCategories[0];
  let primaryCategoryMaxRangeMeters = 0;
  for (const acType of getAiCandidateAircraftShortlist(catalog)) {
    if (
      classifyAircraftCategory(acType) === primaryCategory &&
      acType.rangeMeters > primaryCategoryMaxRangeMeters
    ) {
      primaryCategoryMaxRangeMeters = acType.rangeMeters;
    }
  }

  const fitsPrimaryRangeEnvelope = (maxLegDistanceMeters: number): boolean => {
    if (primaryCategoryMaxRangeMeters <= 0) return true;
    if (primaryCategory === 'widebody') {
      return (
        maxLegDistanceMeters >= 2_000_000 &&
        maxLegDistanceMeters <= primaryCategoryMaxRangeMeters
      );
    }
    return maxLegDistanceMeters <= primaryCategoryMaxRangeMeters;
  };

  interface RankedDestination {
    readonly airportId: AirportId;
    readonly fitsPrimaryEnvelope: boolean;
    readonly biDirectionalPotential: bigint;
    readonly underservedDemand: bigint;
  }

  interface RankedTriangle {
    readonly stopA: AirportId;
    readonly stopB: AirportId;
    readonly fitsPrimaryEnvelope: boolean;
    readonly throughBaseToBValid: boolean;
    readonly throughAToBaseValid: boolean;
    readonly combinedOpportunity: bigint;
  }

  interface BaseNetworkContext {
    readonly baseId: AirportId;
    readonly selectedDestinations: readonly RankedDestination[];
    readonly selectedTriangles: readonly RankedTriangle[];
    readonly existingHubSpokes: ReadonlySet<AirportId>;
    readonly computeHubWaveAnchorsForSpoke: (
      destId: AirportId,
      aircraftType: AircraftTypeFixture,
    ) => readonly { readonly localAnchorMinute: number; readonly targetLayoverMinutes: number }[];
    readonly buildCrossSpokeConnectingOds: (destId: AirportId) => readonly string[];
  }

  // Select anchors and patterns within difficulty budget (seeded permutation of secondary anchors for diversity).
  const anchorChoices: number[] =
    budget.maxAnchorsPerPattern >= AI_LOCAL_DEPARTURE_ANCHOR_MINUTES.length
      ? [...AI_LOCAL_DEPARTURE_ANCHOR_MINUTES]
      : [
          AI_LOCAL_DEPARTURE_ANCHOR_MINUTES[0],
          ...rng
            .shuffle(AI_LOCAL_DEPARTURE_ANCHOR_MINUTES.slice(1))
            .slice(0, Math.max(0, budget.maxAnchorsPerPattern - 1)),
        ];

  const patternChoices: readonly AiSchedulePattern[] = AI_SCHEDULE_PATTERNS.slice(
    0,
    budget.maxPatternsPerRoute,
  );

  const TARGET_HUB_WAVE_LAYOVER_MINUTES = 90;

  const buildBaseNetworkContext = (baseId: AirportId): BaseNetworkContext => {
    const candidateDestinations: RankedDestination[] = [];
    for (const apt of catalog.sortedAirports) {
      if (
        apt.id === baseId ||
        apt.runwayCount <= 0 ||
        apt.movementsPerHour <= 0 ||
        params.excludedAirportIds?.has(apt.id)
      ) {
        continue;
      }
      const outDemand =
        staticDemand.getPairBaseDemand(baseId, apt.id)?.weeklyPotentialDemand ?? 0n;
      const backDemand =
        staticDemand.getPairBaseDemand(apt.id, baseId)?.weeklyPotentialDemand ?? 0n;
      const biPotential = outDemand + backDemand;
      if (biPotential <= 0n) continue;

      const distMeters = catalog.getPairDistanceMeters(baseId, apt.id);
      const outSeats = publicSeatsByOd.get(`${baseId}:${apt.id}`) ?? 0n;
      const backSeats = publicSeatsByOd.get(`${apt.id}:${baseId}`) ?? 0n;
      const unservedOut = outDemand > outSeats ? outDemand - outSeats : 0n;
      const unservedBack = backDemand > backSeats ? backDemand - backSeats : 0n;

      candidateDestinations.push({
        airportId: apt.id,
        fitsPrimaryEnvelope: fitsPrimaryRangeEnvelope(distMeters),
        biDirectionalPotential: biPotential,
        underservedDemand: unservedOut + unservedBack,
      });
    }

    candidateDestinations.sort((a, b) => {
      if (a.fitsPrimaryEnvelope !== b.fitsPrimaryEnvelope) {
        return a.fitsPrimaryEnvelope ? -1 : 1;
      }
      if (a.underservedDemand !== b.underservedDemand) {
        return a.underservedDemand > b.underservedDemand ? -1 : 1;
      }
      if (a.biDirectionalPotential !== b.biDirectionalPotential) {
        return a.biDirectionalPotential > b.biDirectionalPotential ? -1 : 1;
      }
      return compareCodepoint(a.airportId, b.airportId);
    });

    const selectedDestinations = candidateDestinations.slice(0, budget.maxMarketDestinations);

    const trianglePool = candidateDestinations.slice(
      0,
      Math.min(candidateDestinations.length, Math.max(6, budget.maxMarketDestinations)),
    );
    const candidateTriangles: RankedTriangle[] = [];

    for (const first of trianglePool) {
      for (const second of trianglePool) {
        if (first.airportId === second.airportId) continue;
        const stopA = first.airportId;
        const stopB = second.airportId;

        const dBaseA = catalog.getPairDistanceMeters(baseId, stopA);
        const dAB = catalog.getPairDistanceMeters(stopA, stopB);
        const dBBase = catalog.getPairDistanceMeters(stopB, baseId);
        const dBaseBDirect = catalog.getPairDistanceMeters(baseId, stopB);
        const dABaseDirect = catalog.getPairDistanceMeters(stopA, baseId);

        const throughBaseToBValid =
          BigInt(dBaseA + dAB) * MAX_THROUGH_DETOUR_DENOMINATOR <=
          BigInt(dBaseBDirect) * MAX_THROUGH_DETOUR_NUMERATOR;
        const throughAToBaseValid =
          BigInt(dAB + dBBase) * MAX_THROUGH_DETOUR_DENOMINATOR <=
          BigInt(dABaseDirect) * MAX_THROUGH_DETOUR_NUMERATOR;

        if (!throughBaseToBValid && !throughAToBaseValid) {
          continue;
        }

        const demBaseA =
          staticDemand.getPairBaseDemand(baseId, stopA)?.weeklyPotentialDemand ?? 0n;
        const demAB = staticDemand.getPairBaseDemand(stopA, stopB)?.weeklyPotentialDemand ?? 0n;
        const demBBase =
          staticDemand.getPairBaseDemand(stopB, baseId)?.weeklyPotentialDemand ?? 0n;
        if (demAB <= 0n) continue;

        const demBaseB = throughBaseToBValid
          ? (staticDemand.getPairBaseDemand(baseId, stopB)?.weeklyPotentialDemand ?? 0n)
          : 0n;
        const demABase = throughAToBaseValid
          ? (staticDemand.getPairBaseDemand(stopA, baseId)?.weeklyPotentialDemand ?? 0n)
          : 0n;

        const opp =
          (demBaseA > (publicSeatsByOd.get(`${baseId}:${stopA}`) ?? 0n)
            ? demBaseA - (publicSeatsByOd.get(`${baseId}:${stopA}`) ?? 0n)
            : 0n) +
          (demAB > (publicSeatsByOd.get(`${stopA}:${stopB}`) ?? 0n)
            ? demAB - (publicSeatsByOd.get(`${stopA}:${stopB}`) ?? 0n)
            : 0n) +
          (demBBase > (publicSeatsByOd.get(`${stopB}:${baseId}`) ?? 0n)
            ? demBBase - (publicSeatsByOd.get(`${stopB}:${baseId}`) ?? 0n)
            : 0n) +
          divRoundHalfAwayFromZero(demBaseB + demABase, 2n);

        const maxTriLegMeters = Math.max(dBaseA, dAB, dBBase);
        candidateTriangles.push({
          stopA,
          stopB,
          fitsPrimaryEnvelope: fitsPrimaryRangeEnvelope(maxTriLegMeters),
          throughBaseToBValid,
          throughAToBaseValid,
          combinedOpportunity: opp,
        });
      }
    }

    candidateTriangles.sort((a, b) => {
      if (a.fitsPrimaryEnvelope !== b.fitsPrimaryEnvelope) {
        return a.fitsPrimaryEnvelope ? -1 : 1;
      }
      if (a.combinedOpportunity !== b.combinedOpportunity) {
        return a.combinedOpportunity > b.combinedOpportunity ? -1 : 1;
      }
      const cmpA = compareCodepoint(a.stopA, b.stopA);
      return cmpA !== 0 ? cmpA : compareCodepoint(a.stopB, b.stopB);
    });

    const effectiveMaxTriangles = personality.prefersTriangles
      ? budget.maxTrianglePairs
      : selectedDestinations.length >= 2
        ? 0
        : Math.min(1, budget.maxTrianglePairs);
    const selectedTriangles = candidateTriangles.slice(0, effectiveMaxTriangles);

    // Hub-Wave Bank Anchor Discovery (Targeting 60..150m Protected Transfers at this Operating Base)
    const baseAptForWaves = catalog.airports.get(baseId);
    const existingHubSpokes = new Set<AirportId>();
    const existingHubArrivalLocalMinutes: number[] = [];
    const existingHubDepartureLocalMinutes: number[] = [];

    if (baseAptForWaves) {
      const arrSet = new Set<number>();
      const depSet = new Set<number>();
      for (const ac of activeOwnPreExistingFleet) {
        const acType = catalog.aircraftTypes.get(ac.typeId);
        if (!acType) continue;
        const revs = getOrderedAircraftRevisions(workingState.schedules[ac.id]);
        const finalRev = revs[revs.length - 1];
        if (!finalRev) continue;
        for (const rot of finalRev.rotations) {
          let cursorUtc = rot.departureMinuteOfWeek;
          for (const leg of rot.legs) {
            const svc = workingState.services[leg.serviceId];
            if (!svc) {
              cursorUtc += leg.dwellAfterArrivalMinutes;
              continue;
            }
            const dist = catalog.getPairDistanceMeters(svc.originId, svc.destinationId);
            const block = computeLegBlockMinutes(dist, acType.cruiseKmh);
            if (svc.originId === baseId) {
              existingHubSpokes.add(svc.destinationId);
              const depLocal = floorMod(
                cursorUtc + baseAptForWaves.utcOffsetMinutes,
                MINUTES_PER_DAY,
              );
              depSet.add(depLocal);
            }
            if (svc.destinationId === baseId) {
              existingHubSpokes.add(svc.originId);
              const arrLocal = floorMod(
                cursorUtc + block + baseAptForWaves.utcOffsetMinutes,
                MINUTES_PER_DAY,
              );
              arrSet.add(arrLocal);
            }
            cursorUtc += block + leg.dwellAfterArrivalMinutes;
          }
        }
      }
      existingHubArrivalLocalMinutes.push(...[...arrSet].sort((a, b) => a - b));
      existingHubDepartureLocalMinutes.push(...[...depSet].sort((a, b) => a - b));
    }

    const computeHubWaveAnchorsForSpoke = (
      destId: AirportId,
      aircraftType: AircraftTypeFixture,
    ): readonly { readonly localAnchorMinute: number; readonly targetLayoverMinutes: number }[] => {
      if (existingHubSpokes.size === 0 || existingHubSpokes.has(destId)) {
        return [];
      }
      const dOut = catalog.getPairDistanceMeters(baseId, destId);
      const dRet = catalog.getPairDistanceMeters(destId, baseId);
      const bOut = computeLegBlockMinutes(dOut, aircraftType.cruiseKmh);
      const bRet = computeLegBlockMinutes(dRet, aircraftType.cruiseKmh);
      const roundTripMin = bOut + aircraftType.turnaroundMinutes + bRet;

      const results: { readonly localAnchorMinute: number; readonly targetLayoverMinutes: number }[] = [];
      const seen = new Set<number>();
      const pushIfDaytime = (candMin: number) => {
        const normalized = floorMod(candMin, MINUTES_PER_DAY);
        // Prefer 05:30..22:30 local departures to avoid red-eye departure penalties while staying wave-aligned.
        if (normalized >= 330 && normalized <= 1_350 && !seen.has(normalized)) {
          seen.add(normalized);
          results.push({
            localAnchorMinute: normalized,
            targetLayoverMinutes: TARGET_HUB_WAVE_LAYOVER_MINUTES,
          });
        }
      };

      // Outbound wave: depart base 90m after an existing inbound spoke arrival at base.
      for (const arrLocal of existingHubArrivalLocalMinutes) {
        pushIfDaytime(arrLocal + TARGET_HUB_WAVE_LAYOVER_MINUTES);
        if (results.length >= 2) break;
      }
      // Inbound wave: time departure so return leg arrives at base 90m before an existing outbound departure.
      for (const depLocal of existingHubDepartureLocalMinutes) {
        pushIfDaytime(depLocal - TARGET_HUB_WAVE_LAYOVER_MINUTES - roundTripMin);
        if (results.length >= 3) break;
      }

      return results.slice(0, personality.id === 'hub_connector' ? 2 : 1);
    };

    const buildCrossSpokeConnectingOds = (destId: AirportId): readonly string[] => {
      const out: string[] = [];
      const sortedSpokes = [...existingHubSpokes].sort(compareCodepoint);
      for (const spoke of sortedSpokes) {
        if (spoke === destId) continue;
        out.push(`${spoke}:${destId}`, `${destId}:${spoke}`);
        if (out.length >= 8) break;
      }
      return out;
    };

    return {
      baseId,
      selectedDestinations,
      selectedTriangles,
      existingHubSpokes,
      computeHubWaveAnchorsForSpoke,
      buildCrossSpokeConnectingOds,
    };
  };

  const baseContextById = new Map<AirportId, BaseNetworkContext>();
  for (const baseId of orderedOperatingBaseIds) {
    baseContextById.set(baseId, buildBaseNetworkContext(baseId));
  }

  // Helper to assemble commands + nearest-slot schedule for either an existing tail or a BuyAircraft batchRef.
  const tryBuildRouteScheduleDraft = (opts: {
    readonly topology: AiRotationTopology;
    readonly legPairs: readonly (readonly [AirportId, AirportId])[];
    readonly enableThroughBaseToB: boolean;
    readonly enableThroughAToBase: boolean;
    readonly targetAircraft:
      | { readonly mode: 'existing'; readonly aircraft: AircraftState; readonly existingRotations: readonly RotationTemplate[] }
      | { readonly mode: 'buy'; readonly aircraftType: AircraftTypeFixture; readonly baseId: AirportId };
    readonly pattern: AiSchedulePattern;
    readonly localAnchorMinute: number;
    readonly tagSlug: string;
    readonly extraTouchedOds?: readonly string[];
    readonly hubWaveTargetLayoverMinutes?: number;
    /** When set alongside `targetAircraft.mode === 'buy'`, prepends `EstablishBase` atomically before `BuyAircraft`. */
    readonly establishBaseAirportId?: AirportId;
  }): RawDraftCandidate | null => {
    const aircraftType =
      opts.targetAircraft.mode === 'buy'
        ? opts.targetAircraft.aircraftType
        : catalog.aircraftTypes.get(opts.targetAircraft.aircraft.typeId);
    if (!aircraftType) return null;

    const baseId =
      opts.targetAircraft.mode === 'buy'
        ? opts.targetAircraft.baseId
        : opts.targetAircraft.aircraft.maintenanceBaseId;
    const baseApt = catalog.airports.get(baseId);
    if (!baseApt) return null;

    // Validate physical feasibility for every leg on this aircraft type.
    const blockMinutesByLeg: number[] = [];
    const targetCabinConfig =
      opts.targetAircraft.mode === 'existing' ? opts.targetAircraft.aircraft.cabinConfig : undefined;
    for (const [orig, dest] of opts.legPairs) {
      const existingSvc = ownActiveServiceByOd.get(`${orig}:${dest}`);
      const feas = validatePhysicalLegFeasibility({
        catalog,
        originId: orig,
        destinationId: dest,
        aircraftType,
        cabinConfig: targetCabinConfig,
        maxBoardedPassengers: existingSvc?.maxBoardedPassengers,
      });
      if (!feas.ok) return null;
      blockMinutesByLeg.push(feas.value.blockMinutes);
    }

    const commands: Command[] = [];
    const batchRef = `buy_${opts.tagSlug}`.slice(0, 60);
    const aircraftRef: AircraftRef =
      opts.targetAircraft.mode === 'buy'
        ? { batchRef }
        : { aircraftId: opts.targetAircraft.aircraft.id };

    if (opts.targetAircraft.mode === 'buy') {
      if (opts.establishBaseAirportId !== undefined) {
        commands.push({
          kind: 'EstablishBase',
          airportId: opts.establishBaseAirportId,
        });
      }
      commands.push({
        kind: 'BuyAircraft',
        ref: batchRef,
        typeId: aircraftType.id,
        baseId,
      });
    }

    // Draft or reuse standalone physical services without cloning the 30,000-entry world services map.
    const draftServicesByOd = new Map<string, CommercialServiceState>();
    const draftServicesById = new Map<string, CommercialServiceState>();
    const draftedLegServices: ServiceId[] = [];
    const touchedOds = new Set<string>();
    const upsertedServiceIds = new Set<string>();

    for (const [orig, dest] of opts.legPairs) {
      const odKey = `${orig}:${dest}`;
      touchedOds.add(odKey);
      const defaultFare = computeTargetInitialFareCents({
        catalog,
        originId: orig,
        destinationId: dest,
        personality,
        publicCompetitorMinFareCents: minFareByOd.get(odKey) ?? null,
      });
      const resolved = resolveOrDraftServiceForPair({
        stateServices: workingState.services,
        ownActiveServiceByOd,
        draftServicesByOd,
        draftServicesById,
        airlineId,
        originId: orig,
        destinationId: dest,
        defaultFareCents: defaultFare,
        weekIndex,
      });
      draftedLegServices.push(resolved.serviceId);

      if (resolved.needsUpsert && !upsertedServiceIds.has(resolved.serviceId)) {
        upsertedServiceIds.add(resolved.serviceId);
        commands.push({
          kind: 'UpsertService',
          serviceId: resolved.serviceId,
          originId: orig,
          destinationId: dest,
          fareCents: resolved.fareCents,
        });
        const draftSvc: CommercialServiceState = {
          id: resolved.serviceId,
          airlineId,
          originId: orig,
          destinationId: dest,
          fareCents: BigInt(resolved.fareCents),
          fareHistory: [{ fareCents: BigInt(resolved.fareCents), effectiveAtMinute: nextBoundaryMinute }],
          lifecycle: 'active',
          discontinueEffectiveMinute: null,
        };
        draftServicesByOd.set(odKey, draftSvc);
        draftServicesById.set(resolved.serviceId, draftSvc);
      }
    }

    // Optionally pair UpsertThroughService on eligible triangle legs where turnaround <= 180m and detour <= 2.5x.
    if (
      opts.topology === 'triangle' &&
      opts.legPairs.length === 3 &&
      aircraftType.turnaroundMinutes <= MAX_THROUGH_DWELL_MINUTES
    ) {
      const leg0Svc = draftedLegServices[0];
      const leg1Svc = draftedLegServices[1];
      const leg2Svc = draftedLegServices[2];
      const pair0 = opts.legPairs[0];
      const pair1 = opts.legPairs[1];
      const pair2 = opts.legPairs[2];
      const b0 = blockMinutesByLeg[0] ?? 0;
      const b1 = blockMinutesByLeg[1] ?? 0;
      const b2 = blockMinutesByLeg[2] ?? 0;

      if (
        opts.enableThroughBaseToB &&
        leg0Svc &&
        leg1Svc &&
        pair0 &&
        pair1 &&
        b0 + aircraftType.turnaroundMinutes + b1 <= MAX_THROUGH_ELAPSED_MINUTES
      ) {
        const thruOrig = pair0[0];
        const thruDest = pair1[1];
        const thruOd = `${thruOrig}:${thruDest}`;
        touchedOds.add(thruOd);
        const thruFare = computeTargetInitialFareCents({
          catalog,
          originId: thruOrig,
          destinationId: thruDest,
          personality,
          publicCompetitorMinFareCents: minFareByOd.get(thruOd) ?? null,
        });
        const tsDraft = resolveOrDraftThroughServiceForLegs({
          stateThroughServices: workingState.throughServices,
          ownActiveThroughByLegs,
          airlineId,
          legServiceIds: [leg0Svc, leg1Svc],
          originId: thruOrig,
          destinationId: thruDest,
          defaultFareCents: thruFare,
          weekIndex,
        });
        if (tsDraft.needsUpsert) {
          commands.push({
            kind: 'UpsertThroughService',
            throughServiceId: tsDraft.throughServiceId,
            legServiceIds: [leg0Svc, leg1Svc],
            fareCents: tsDraft.fareCents,
          });
        }
      }

      if (
        opts.enableThroughAToBase &&
        leg1Svc &&
        leg2Svc &&
        pair1 &&
        pair2 &&
        b1 + aircraftType.turnaroundMinutes + b2 <= MAX_THROUGH_ELAPSED_MINUTES
      ) {
        const thruOrig = pair1[0];
        const thruDest = pair2[1];
        const thruOd = `${thruOrig}:${thruDest}`;
        touchedOds.add(thruOd);
        const thruFare = computeTargetInitialFareCents({
          catalog,
          originId: thruOrig,
          destinationId: thruDest,
          personality,
          publicCompetitorMinFareCents: minFareByOd.get(thruOd) ?? null,
        });
        const tsDraft = resolveOrDraftThroughServiceForLegs({
          stateThroughServices: workingState.throughServices,
          ownActiveThroughByLegs,
          airlineId,
          legServiceIds: [leg1Svc, leg2Svc],
          originId: thruOrig,
          destinationId: thruDest,
          defaultFareCents: thruFare,
          weekIndex,
        });
        if (tsDraft.needsUpsert) {
          commands.push({
            kind: 'UpsertThroughService',
            throughServiceId: tsDraft.throughServiceId,
            legServiceIds: [leg1Svc, leg2Svc],
            fareCents: tsDraft.fareCents,
          });
        }
      }
    }

    const servicesForExistingRotations =
      opts.targetAircraft.mode === 'existing' &&
      opts.targetAircraft.existingRotations.length > 0 &&
      draftServicesById.size > 0
        ? { ...workingState.services, ...Object.fromEntries(draftServicesById) }
        : workingState.services;

    const proposedLegSpecs: ProposedPhysicalLegSpec[] = opts.legPairs.map(([orig, dest], idx) => {
      const svcId = draftedLegServices[idx];
      const blockMin = blockMinutesByLeg[idx];
      if (!svcId || blockMin === undefined) {
        throw new Error('Missing leg service or block time');
      }
      return {
        serviceId: svcId,
        originId: orig,
        destinationId: dest,
        blockMinutes: blockMin,
        dwellAfterArrivalMinutes: aircraftType.turnaroundMinutes,
      };
    });

    // Try primary local days for pattern (and alternate Tue/Thu/Sat for three-day when primary collides on an existing tail).
    const dayVariants =
      opts.pattern === 'three-day' && opts.targetAircraft.mode === 'existing'
        ? [getPatternLocalDays(opts.pattern, false), getPatternLocalDays(opts.pattern, true)]
        : [getPatternLocalDays(opts.pattern, false)];

    let slotProposal: ReturnType<typeof proposeNonDestructiveNearestSlotRotations> = null;
    for (const localDays of dayVariants) {
      const desiredUtcDeps = localDays.map((day) =>
        localDayAndMinuteToUtcMinuteOfWeek(day, opts.localAnchorMinute, baseApt.utcOffsetMinutes),
      );
      slotProposal = proposeNonDestructiveNearestSlotRotations({
        state: workingState,
        catalog,
        aircraftRef,
        ...(opts.targetAircraft.mode === 'existing'
          ? { existingAircraftId: opts.targetAircraft.aircraft.id }
          : {}),
        aircraftType,
        maintenanceBaseId: baseId,
        servicesWithDrafts: servicesForExistingRotations,
        existingKeptRotations:
          opts.targetAircraft.mode === 'existing' ? opts.targetAircraft.existingRotations : [],
        proposedLegSpecs,
        desiredUtcDepartures: desiredUtcDeps,
        maxShiftMinutes: budget.maxSlotShiftMinutes,
        rotationIdPrefix: compactIdSlug(
          `rt_w${String(weekIndex)}r${String(roundIndex)}_${opts.tagSlug}`,
          26,
        ),
        nextBoundaryMinute,
      });
      if (slotProposal) {
        break;
      }
    }

    if (!slotProposal) {
      return null;
    }

    let effectiveFromMinute = nextBoundaryNum;
    if (opts.targetAircraft.mode === 'existing') {
      const transition = computeEarliestUnfrozenTransitionMinute({
        state: workingState,
        aircraftId: opts.targetAircraft.aircraft.id,
        nextBoundaryMinute,
        catalog,
        proposedRotations: slotProposal.rotations,
      });
      effectiveFromMinute = Math.max(nextBoundaryNum, Number(transition.earliestEffectiveMinute));
    }

    const revOwnerKey =
      opts.targetAircraft.mode === 'existing' ? opts.targetAircraft.aircraft.id : batchRef;
    const revisionId = allocateUniqueRevisionId(
      workingState,
      revOwnerKey,
      `rev:${airlineId}:w${String(weekIndex)}:r${String(roundIndex)}:${opts.tagSlug}`,
    );

    commands.push({
      kind: 'SetAircraftSchedule',
      aircraft: aircraftRef,
      revision: {
        revisionId,
        effectiveFromMinute,
        rotations: [...slotProposal.rotations],
      },
    });

    const isBaseExpansion = opts.establishBaseAirportId !== undefined;
    const batch = makeBatchFromCommands({
      batchIdRaw: isBaseExpansion
        ? `b:w${String(weekIndex)}:r${String(roundIndex)}:bxp:${airlineId}:${opts.tagSlug}`
        : `b:${airlineId}:w${String(weekIndex)}:r${String(roundIndex)}:${opts.tagSlug}`,
      worldId: workingState.worldId,
      airlineId,
      expectedVersion: workingState.currentVersion,
      commands,
    });

    const isBuy = opts.targetAircraft.mode === 'buy';
    const routeLabel = opts.legPairs.map(([o, d], i) => (i === 0 ? `${o}->${d}` : d)).join('->');
    const anchorHH = String(Math.floor(opts.localAnchorMinute / 60)).padStart(2, '0');
    const anchorMM = String(opts.localAnchorMinute % 60).padStart(2, '0');

    if (opts.extraTouchedOds) {
      for (const extraOd of opts.extraTouchedOds) {
        touchedOds.add(extraOd);
      }
    }

    return {
      candidateId: isBaseExpansion
        ? `expandbase:${baseId}:${opts.tagSlug}:r${String(roundIndex)}`
        : `${isBuy ? 'invest' : 'add'}:${opts.topology}:${opts.tagSlug}:r${String(roundIndex)}`,
      kind: isBaseExpansion
        ? 'base_expansion'
        : isBuy
          ? 'atomic_investment_plan'
          : 'schedule_addition',
      topology: opts.topology,
      description: isBaseExpansion
        ? `Establish base ${baseId} + buy ${aircraftType.id} + schedule ${routeLabel} (${opts.pattern} @ ${anchorHH}:${anchorMM} local, shift=${String(slotProposal.totalAbsShiftMinutes)}m, eff=${String(effectiveFromMinute)})`
        : `${isBuy ? `Buy ${aircraftType.id} + schedule` : `Add schedule on ${opts.targetAircraft.aircraft.id}`} ${opts.topology} ${routeLabel} (${opts.pattern} @ ${anchorHH}:${anchorMM} local, shift=${String(slotProposal.totalAbsShiftMinutes)}m, eff=${String(effectiveFromMinute)})`,
      batch,
      touchedOdMarkets: [...touchedOds].sort(compareCodepoint),
      effectiveFromMinute,
      ...(opts.hubWaveTargetLayoverMinutes !== undefined
        ? { hubWaveTargetLayoverMinutes: opts.hubWaveTargetLayoverMinutes }
        : {}),
    };
  };

  // -------------------------------------------------------------------------
  // 4. Timetable Additions on Spare / Under-Utilized Pre-Existing Own Tails
  // -------------------------------------------------------------------------
  interface SpareTailEntry {
    readonly aircraft: AircraftState;
    readonly existingRotations: readonly RotationTemplate[];
  }
  const spareTailsByBase = new Map<AirportId, SpareTailEntry[]>();

  for (const ac of activeOwnPreExistingFleet) {
    const revs = getOrderedAircraftRevisions(workingState.schedules[ac.id]);
    const finalRev = revs[revs.length - 1] ?? null;
    const existingRots = finalRev?.rotations ?? [];
    if (existingRots.length <= 4 && operatingBaseSet.has(ac.maintenanceBaseId)) {
      let list = spareTailsByBase.get(ac.maintenanceBaseId);
      if (!list) {
        list = [];
        spareTailsByBase.set(ac.maintenanceBaseId, list);
      }
      list.push({ aircraft: ac, existingRotations: existingRots });
    }
  }

  const interleavePools = <T>(pools: readonly (readonly T[])[]): T[] => {
    if (pools.length <= 1) {
      return pools[0] ? [...pools[0]] : [];
    }
    const out: T[] = [];
    let maxLen = 0;
    for (const p of pools) {
      if (p.length > maxLen) maxLen = p.length;
    }
    for (let i = 0; i < maxLen; i += 1) {
      for (const p of pools) {
        const item = p[i];
        if (item !== undefined) {
          out.push(item);
        }
      }
    }
    return out;
  };

  const perBaseScheduleAddPools: RawDraftCandidate[][] = [];
  for (const baseId of orderedOperatingBaseIds) {
    const baseCtx = baseContextById.get(baseId);
    const baseSpares = spareTailsByBase.get(baseId);
    if (!baseCtx || !baseSpares || baseSpares.length === 0) continue;

    const baseAddDrafts: RawDraftCandidate[] = [];
    for (const spare of baseSpares.slice(0, 2)) {
      const spareAcType = catalog.aircraftTypes.get(spare.aircraft.typeId);
      // Out-and-back & Hub-Wave Bank additions on spare tail
      for (const dest of baseCtx.selectedDestinations.slice(0, 4)) {
        const legPairs: readonly (readonly [AirportId, AirportId])[] = [
          [baseId, dest.airportId],
          [dest.airportId, baseId],
        ];
        const pattern = spare.existingRotations.length === 0 ? 'daily' : 'three-day';

        if (spareAcType && baseCtx.existingHubSpokes.size >= 1) {
          const waveAnchors = baseCtx.computeHubWaveAnchorsForSpoke(dest.airportId, spareAcType);
          const crossOds = baseCtx.buildCrossSpokeConnectingOds(dest.airportId);
          for (const wave of waveAnchors) {
            const waveDraft = tryBuildRouteScheduleDraft({
              topology: 'hub_wave',
              legPairs,
              enableThroughBaseToB: false,
              enableThroughAToBase: false,
              targetAircraft: {
                mode: 'existing',
                aircraft: spare.aircraft,
                existingRotations: spare.existingRotations,
              },
              pattern,
              localAnchorMinute: wave.localAnchorMinute,
              tagSlug: sanitizeIdToken(
                `exwv_${spare.aircraft.id}_${dest.airportId}_${pattern}_${String(wave.localAnchorMinute)}`,
              ),
              extraTouchedOds: crossOds,
              hubWaveTargetLayoverMinutes: wave.targetLayoverMinutes,
            });
            if (waveDraft) {
              baseAddDrafts.push(waveDraft);
              break;
            }
          }
        }

        for (const anchor of anchorChoices.slice(0, 2)) {
          const draft = tryBuildRouteScheduleDraft({
            topology: 'out_and_back',
            legPairs,
            enableThroughBaseToB: false,
            enableThroughAToBase: false,
            targetAircraft: {
              mode: 'existing',
              aircraft: spare.aircraft,
              existingRotations: spare.existingRotations,
            },
            pattern,
            localAnchorMinute: anchor,
            tagSlug: sanitizeIdToken(
              `ex_${spare.aircraft.id}_${dest.airportId}_${pattern}_${String(anchor)}`,
            ),
          });
          if (draft) {
            baseAddDrafts.push(draft);
            break;
          }
        }
      }

      // Triangle additions on spare tail
      for (const tri of baseCtx.selectedTriangles.slice(0, 2)) {
        const legPairs: readonly (readonly [AirportId, AirportId])[] = [
          [baseId, tri.stopA],
          [tri.stopA, tri.stopB],
          [tri.stopB, baseId],
        ];
        const pattern = spare.existingRotations.length === 0 ? 'daily' : 'three-day';
        for (const anchor of anchorChoices.slice(0, 2)) {
          const draft = tryBuildRouteScheduleDraft({
            topology: 'triangle',
            legPairs,
            enableThroughBaseToB: tri.throughBaseToBValid,
            enableThroughAToBase: tri.throughAToBaseValid,
            targetAircraft: {
              mode: 'existing',
              aircraft: spare.aircraft,
              existingRotations: spare.existingRotations,
            },
            pattern,
            localAnchorMinute: anchor,
            tagSlug: sanitizeIdToken(
              `extri_${spare.aircraft.id}_${tri.stopA}_${tri.stopB}_${pattern}_${String(anchor)}`,
            ),
          });
          if (draft) {
            baseAddDrafts.push(draft);
            break;
          }
        }
      }
    }
    if (baseAddDrafts.length > 0) {
      perBaseScheduleAddPools.push(baseAddDrafts);
    }
  }
  existingScheduleAddDrafts.push(...interleavePools(perBaseScheduleAddPools));

  // -------------------------------------------------------------------------
  // 5. Atomic Investment Plans (BuyAircraft + UpsertService + [UpsertThroughService] + SetAircraftSchedule)
  // -------------------------------------------------------------------------
  if (availableCashCents > 0n && !isDistressed) {
    const perBaseInvestmentPools: RawDraftCandidate[][] = [];

    for (const baseId of orderedOperatingBaseIds) {
      const baseCtx = baseContextById.get(baseId);
      if (!baseCtx) continue;
      const baseTagPrefix = baseId === homeAirportId ? '' : `${baseId}_`;
      const baseInvDrafts: RawDraftCandidate[] = [];

      // Out-and-back Atomic Investment Plans
      for (const dest of baseCtx.selectedDestinations) {
        const legPairs: readonly (readonly [AirportId, AirportId])[] = [
          [baseId, dest.airportId],
          [dest.airportId, baseId],
        ];
        const rankedTypes = rankAircraftTypesForRoute({
          catalog,
          baseId,
          legPairs,
          personality,
          weeklyTargetDemandPerLeg: divRoundHalfAwayFromZero(dest.underservedDemand, 2n),
          maxPurchasePriceCents: availableCashCents,
        });

        for (const acType of rankedTypes.slice(0, 2)) {
          // Hub-Wave Bank Atomic Investment Plan when carrier already operates >= 1 hub spoke at this base
          if (baseCtx.existingHubSpokes.size >= 1) {
            const waveAnchors = baseCtx.computeHubWaveAnchorsForSpoke(dest.airportId, acType);
            const crossOds = baseCtx.buildCrossSpokeConnectingOds(dest.airportId);
            for (const wave of waveAnchors) {
              const waveDraft = tryBuildRouteScheduleDraft({
                topology: 'hub_wave',
                legPairs,
                enableThroughBaseToB: false,
                enableThroughAToBase: false,
                targetAircraft: { mode: 'buy', aircraftType: acType, baseId },
                pattern: patternChoices[0] ?? 'daily',
                localAnchorMinute: wave.localAnchorMinute,
                tagSlug: sanitizeIdToken(
                  `buywv_${baseTagPrefix}${acType.id}_${dest.airportId}_${String(wave.localAnchorMinute)}`,
                ),
                extraTouchedOds: crossOds,
                hubWaveTargetLayoverMinutes: wave.targetLayoverMinutes,
              });
              if (waveDraft) {
                baseInvDrafts.push(waveDraft);
                break;
              }
            }
          }

          let addedForType = 0;
          for (const pattern of patternChoices) {
            for (const anchor of anchorChoices) {
              const draft = tryBuildRouteScheduleDraft({
                topology: 'out_and_back',
                legPairs,
                enableThroughBaseToB: false,
                enableThroughAToBase: false,
                targetAircraft: { mode: 'buy', aircraftType: acType, baseId },
                pattern,
                localAnchorMinute: anchor,
                tagSlug: sanitizeIdToken(
                  `buy_${baseTagPrefix}${acType.id}_${dest.airportId}_${pattern}_${String(anchor)}`,
                ),
              });
              if (draft) {
                baseInvDrafts.push(draft);
                addedForType += 1;
                break;
              }
            }
            if (addedForType >= 2) break;
          }
        }
      }

      // Triangle Atomic Investment Plans (Base -> A -> B -> Base + optional UpsertThroughService)
      for (const tri of baseCtx.selectedTriangles) {
        const legPairs: readonly (readonly [AirportId, AirportId])[] = [
          [baseId, tri.stopA],
          [tri.stopA, tri.stopB],
          [tri.stopB, baseId],
        ];
        const rankedTypes = rankAircraftTypesForRoute({
          catalog,
          baseId,
          legPairs,
          personality,
          weeklyTargetDemandPerLeg: divRoundHalfAwayFromZero(tri.combinedOpportunity, 3n),
          maxPurchasePriceCents: availableCashCents,
        });

        for (const acType of rankedTypes.slice(0, 2)) {
          for (const pattern of patternChoices) {
            let built = false;
            for (const anchor of anchorChoices) {
              const draft = tryBuildRouteScheduleDraft({
                topology: 'triangle',
                legPairs,
                enableThroughBaseToB: tri.throughBaseToBValid,
                enableThroughAToBase: tri.throughAToBaseValid,
                targetAircraft: { mode: 'buy', aircraftType: acType, baseId },
                pattern,
                localAnchorMinute: anchor,
                tagSlug: sanitizeIdToken(
                  `buytri_${baseTagPrefix}${acType.id}_${tri.stopA}_${tri.stopB}_${pattern}_${String(anchor)}`,
                ),
              });
              if (draft) {
                baseInvDrafts.push(draft);
                built = true;
                break;
              }
            }
            if (built) break;
          }
        }
      }

      if (baseInvDrafts.length > 0) {
        perBaseInvestmentPools.push(baseInvDrafts);
      }
    }

    investmentDrafts.push(...interleavePools(perBaseInvestmentPools));
  }

  // -------------------------------------------------------------------------
  // 5a. Bounded Autonomous Secondary-Base Expansion (Opt-in via WorldSettings.allowAiBaseExpansion)
  // -------------------------------------------------------------------------
  if (
    workingState.settings.allowAiBaseExpansion === true &&
    !isDistressed &&
    !params.baseExpandedThisWeek &&
    activeOwnPreExistingFleet.length >= 1 &&
    orderedOperatingBaseIds.length < personality.maxOperatingBases
  ) {
    const baseEstCost =
      workingState.settings.baseEstablishmentCostCents ?? DEFAULT_BASE_ESTABLISHMENT_COST_CENTS;
    const estWeeklyOpCost =
      params.currentWeeklyOperatingCostCents ?? snapshot.self.estimatedWeeklyOperatingCostCents;
    const requiredReserve = DISCRETIONARY_CASH_RESERVE_WEEKS * estWeeklyOpCost;
    const maxAcSpendAfterBase = availableCashCents - baseEstCost - requiredReserve;

    const shortlistTypes = getAiCandidateAircraftShortlist(catalog);
    let minShortlistAcPrice: bigint | null = null;
    for (const acType of shortlistTypes) {
      const price = BigInt(acType.purchasePriceCents);
      if (minShortlistAcPrice === null || price < minShortlistAcPrice) {
        minShortlistAcPrice = price;
      }
    }

    const lastBaseWeek = inferLastBaseEstablishmentWeek({ state: workingState, airlineId });
    const cooldownCleared =
      lastBaseWeek === null || weekIndex - lastBaseWeek >= personality.baseExpansionCooldownWeeks;

    if (
      cooldownCleared &&
      minShortlistAcPrice !== null &&
      maxAcSpendAfterBase >= minShortlistAcPrice
    ) {
      const { topHubs, topDemandAirports } = getOrBuildAiHubShortlistEntry(catalog);
      const unownedHubs = topHubs.filter(
        (hub) => !operatingBaseSet.has(hub.id) && !params.excludedAirportIds?.has(hub.id),
      );
      const distinctRegionHubs = unownedHubs.filter((hub) =>
        orderedOperatingBaseIds.every(
          (ownedId) => catalog.getPairDistanceMeters(ownedId, hub.id) >= 400_000,
        ),
      );
      const candidateHubPool = distinctRegionHubs.length > 0 ? distinctRegionHubs : unownedHubs;
      const selectedHubs = candidateHubPool.slice(0, 2);
      const destSearchPool =
        catalog.sortedAirports.length <= AI_SECONDARY_HUB_DEST_POOL_SIZE
          ? catalog.sortedAirports
          : topDemandAirports;

      for (const hub of selectedHubs) {
        const hubDestinations: RankedDestination[] = [];
        for (const apt of destSearchPool) {
          if (
            apt.id === hub.id ||
            apt.runwayCount <= 0 ||
            apt.movementsPerHour <= 0 ||
            params.excludedAirportIds?.has(apt.id)
          ) {
            continue;
          }
          const outDemand =
            staticDemand.getPairBaseDemand(hub.id, apt.id)?.weeklyPotentialDemand ?? 0n;
          const backDemand =
            staticDemand.getPairBaseDemand(apt.id, hub.id)?.weeklyPotentialDemand ?? 0n;
          const biPotential = outDemand + backDemand;
          if (biPotential <= 0n) continue;

          const distMeters = catalog.getPairDistanceMeters(hub.id, apt.id);
          const outSeats = publicSeatsByOd.get(`${hub.id}:${apt.id}`) ?? 0n;
          const backSeats = publicSeatsByOd.get(`${apt.id}:${hub.id}`) ?? 0n;
          const unservedOut = outDemand > outSeats ? outDemand - outSeats : 0n;
          const unservedBack = backDemand > backSeats ? backDemand - backSeats : 0n;

          hubDestinations.push({
            airportId: apt.id,
            fitsPrimaryEnvelope: fitsPrimaryRangeEnvelope(distMeters),
            biDirectionalPotential: biPotential,
            underservedDemand: unservedOut + unservedBack,
          });
        }

        hubDestinations.sort((a, b) => {
          if (a.fitsPrimaryEnvelope !== b.fitsPrimaryEnvelope) {
            return a.fitsPrimaryEnvelope ? -1 : 1;
          }
          if (a.underservedDemand !== b.underservedDemand) {
            return a.underservedDemand > b.underservedDemand ? -1 : 1;
          }
          if (a.biDirectionalPotential !== b.biDirectionalPotential) {
            return a.biDirectionalPotential > b.biDirectionalPotential ? -1 : 1;
          }
          return compareCodepoint(a.airportId, b.airportId);
        });

        let builtForHub = false;
        for (const dest of hubDestinations.slice(0, 2)) {
          if (builtForHub) break;
          const legPairs: readonly (readonly [AirportId, AirportId])[] = [
            [hub.id, dest.airportId],
            [dest.airportId, hub.id],
          ];
          const rankedTypes = rankAircraftTypesForRoute({
            catalog,
            baseId: hub.id,
            legPairs,
            personality,
            weeklyTargetDemandPerLeg: divRoundHalfAwayFromZero(dest.underservedDemand, 2n),
            maxPurchasePriceCents: maxAcSpendAfterBase,
          });

          for (const acType of rankedTypes.slice(0, 1)) {
            for (const anchor of anchorChoices.slice(0, 2)) {
              const draft = tryBuildRouteScheduleDraft({
                topology: 'out_and_back',
                legPairs,
                enableThroughBaseToB: false,
                enableThroughAToBase: false,
                targetAircraft: { mode: 'buy', aircraftType: acType, baseId: hub.id },
                establishBaseAirportId: hub.id,
                pattern: patternChoices[0] ?? 'daily',
                localAnchorMinute: anchor,
                tagSlug: sanitizeIdToken(
                  `${hub.id}_${acType.id}_${dest.airportId}_${String(anchor)}`,
                ),
              });
              if (draft) {
                baseExpansionDrafts.push(draft);
                builtForHub = true;
                break;
              }
            }
            if (builtForHub) break;
          }
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // 5b. Mutual Bilateral Partnership Diplomacy (Accept / Offer / End)
  // -------------------------------------------------------------------------
  const effectivePartnerCap = computeEffectivePartnerCap(workingState);
  const selfActivePartnerCount = countActivePartnershipsForAirline(
    workingState,
    airlineId,
    nextBoundaryMinute,
  );

  // Track pairs with a pending offer in either direction (only visible for actor's own offers on sandboxState).
  const pendingOfferPairs = new Set<string>();
  const incomingPendingOffers = Object.values(workingState.partnershipOffers)
    .filter((o) => o.status === 'pending')
    .sort((a, b) => compareCodepoint(a.id, b.id));
  for (const offer of incomingPendingOffers) {
    const [pA, pB] = canonicalizeAirlinePair(offer.fromAirlineId, offer.toAirlineId);
    pendingOfferPairs.add(`${pA}:${pB}`);
  }

  // A. Evaluate incoming pending bilateral offers addressed to this AI airline.
  if (effectivePartnerCap > 0 && selfActivePartnerCount < effectivePartnerCap && !isDistressed) {
    for (const offer of incomingPendingOffers) {
      if (offer.toAirlineId !== airlineId) continue;
      const partnerAirline = workingState.airlines[offer.fromAirlineId];
      if (!partnerAirline || partnerAirline.status === 'bankrupt') continue;
      const partnerCount = countActivePartnershipsForAirline(
        workingState,
        offer.fromAirlineId,
        nextBoundaryMinute,
      );
      if (partnerCount >= effectivePartnerCap) continue;
      if (areAirlinesPartnersAt(workingState, airlineId, offer.fromAirlineId, nextBoundaryMinute)) {
        continue;
      }

      const synergy = evaluateBilateralPartnershipSynergy({
        state: workingState,
        catalog,
        actorAirlineId: airlineId,
        partnerAirlineId: offer.fromAirlineId,
        atMinute: nextBoundaryMinute,
      });

      if (!synergy.mutuallyBeneficial) continue;

      const batch = makeBatchFromCommands({
        batchIdRaw: `b:${airlineId}:w${String(weekIndex)}:r${String(roundIndex)}:pacc:${offer.id}`,
        worldId: workingState.worldId,
        airlineId,
        expectedVersion: workingState.currentVersion,
        commands: [{ kind: 'AcceptPartnership', offerId: offer.id }],
      });

      partnershipDrafts.push({
        candidateId: `partner:accept:${offer.fromAirlineId}:${offer.id}:r${String(roundIndex)}`,
        kind: 'partnership_accept',
        description: `Accept mutual bilateral partnership offer ${offer.id} from ${offer.fromAirlineId} (actor +${synergy.actorIncrementalWeeklyPax.toString()} pax/wk, partner +${synergy.partnerIncrementalWeeklyPax.toString()} pax/wk)`,
        batch,
        touchedOdMarkets: [],
        effectiveFromMinute: nextBoundaryNum,
        partnershipSynergy: synergy,
      });
    }
  }

  // B. Propose at most 1 highest-synergy new bilateral partnership offer if under cap.
  const outgoingPendingCount = incomingPendingOffers.filter(
    (o) => o.fromAirlineId === airlineId,
  ).length;
  if (
    effectivePartnerCap > 0 &&
    selfActivePartnerCount < effectivePartnerCap &&
    outgoingPendingCount < effectivePartnerCap &&
    !isDistressed &&
    activeOwnPreExistingFleet.length > 0
  ) {
    const scoredTargets: {
      readonly partnerId: AirlineId;
      readonly synergy: BilateralPartnershipSynergyReport;
    }[] = [];

    for (const otherId of Object.keys(workingState.airlines).sort(compareCodepoint)) {
      const other = workingState.airlines[otherId];
      if (!other || other.id === airlineId || other.status === 'bankrupt') continue;
      const [pA, pB] = canonicalizeAirlinePair(airlineId, other.id);
      if (pendingOfferPairs.has(`${pA}:${pB}`)) continue;
      if (areAirlinesPartnersAt(workingState, airlineId, other.id, nextBoundaryMinute)) continue;
      if (
        countActivePartnershipsForAirline(workingState, other.id, nextBoundaryMinute) >=
        effectivePartnerCap
      ) {
        continue;
      }

      const synergy = evaluateBilateralPartnershipSynergy({
        state: workingState,
        catalog,
        actorAirlineId: airlineId,
        partnerAirlineId: other.id,
        atMinute: nextBoundaryMinute,
      });
      if (synergy.mutuallyBeneficial) {
        scoredTargets.push({ partnerId: other.id, synergy });
      }
    }

    scoredTargets.sort((a, b) => {
      const sumA =
        a.synergy.actorNetWeeklyProfitDeltaCents + a.synergy.partnerNetWeeklyProfitDeltaCents;
      const sumB =
        b.synergy.actorNetWeeklyProfitDeltaCents + b.synergy.partnerNetWeeklyProfitDeltaCents;
      if (sumA !== sumB) return sumA > sumB ? -1 : 1;
      return compareCodepoint(a.partnerId, b.partnerId);
    });

    const bestTarget = scoredTargets[0];
    if (bestTarget) {
      const batch = makeBatchFromCommands({
        batchIdRaw: `b:${airlineId}:w${String(weekIndex)}:r${String(roundIndex)}:poff:${bestTarget.partnerId}`,
        worldId: workingState.worldId,
        airlineId,
        expectedVersion: workingState.currentVersion,
        commands: [{ kind: 'OfferPartnership', partnerAirlineId: bestTarget.partnerId }],
      });

      partnershipDrafts.push({
        candidateId: `partner:offer:${bestTarget.partnerId}:r${String(roundIndex)}`,
        kind: 'partnership_offer',
        description: `Offer mutual bilateral partnership to ${bestTarget.partnerId} (actor +${bestTarget.synergy.actorIncrementalWeeklyPax.toString()} pax/wk, partner +${bestTarget.synergy.partnerIncrementalWeeklyPax.toString()} pax/wk)`,
        batch,
        touchedOdMarkets: [],
        effectiveFromMinute: nextBoundaryNum,
        partnershipSynergy: bestTarget.synergy,
      });
    }
  }

  // C. Evaluate ending an active bilateral partnership if synergy turned negative/zero.
  for (const pId of Object.keys(workingState.partnerships).sort(compareCodepoint)) {
    const p = workingState.partnerships[pId];
    if (!p || !isPartnershipOccupyingSlotAt(p, nextBoundaryMinute)) continue;
    if (p.airlineAId !== airlineId && p.airlineBId !== airlineId) continue;
    const partnerId = p.airlineAId === airlineId ? p.airlineBId : p.airlineAId;

    const synergy = evaluateBilateralPartnershipSynergy({
      state: workingState,
      catalog,
      actorAirlineId: airlineId,
      partnerAirlineId: partnerId,
      atMinute: nextBoundaryMinute,
    });

    if (synergy.actorNetWeeklyProfitDeltaCents < 0n) {
      const batch = makeBatchFromCommands({
        batchIdRaw: `b:${airlineId}:w${String(weekIndex)}:r${String(roundIndex)}:pend:${partnerId}`,
        worldId: workingState.worldId,
        airlineId,
        expectedVersion: workingState.currentVersion,
        commands: [{ kind: 'EndPartnership', partnerAirlineId: partnerId }],
      });
      partnershipDrafts.push({
        candidateId: `partner:end:${partnerId}:r${String(roundIndex)}`,
        kind: 'partnership_end',
        description: `End low-synergy bilateral partnership with ${partnerId} (estimated net ${synergy.actorNetWeeklyProfitDeltaCents.toString()}c/wk)`,
        batch,
        touchedOdMarkets: [],
        effectiveFromMinute: nextBoundaryNum,
        partnershipSynergy: synergy,
      });
    }
  }

  // -------------------------------------------------------------------------
  // 6. Balanced Family Quota Selection Within Difficulty Evaluation Budget
  // -------------------------------------------------------------------------
  const maxTotal = budget.maxEvaluatedCandidatesPerRound;
  const selectedRaw: RawDraftCandidate[] = [];
  const seenIds = new Set<string>();

  const takeUpTo = (pool: readonly RawDraftCandidate[], limit: number) => {
    let taken = 0;
    for (const item of pool) {
      if (taken >= limit || selectedRaw.length >= maxTotal) break;
      if (seenIds.has(item.candidateId)) continue;
      seenIds.add(item.candidateId);
      selectedRaw.push(item);
      taken += 1;
    }
  };

  const takeUpToLazy = (pool: readonly LazyDraftCandidate[], limit: number) => {
    let taken = 0;
    for (const item of pool) {
      if (taken >= limit || selectedRaw.length >= maxTotal) break;
      if (seenIds.has(item.candidateId)) continue;
      seenIds.add(item.candidateId);
      selectedRaw.push(item.build());
      taken += 1;
    }
  };

  if (activeOwnPreExistingFleet.length === 0) {
    // Zero existing fleet: dedicate full budget to atomic investment plans (interleaving triangles & out-and-back).
    const triInvest = investmentDrafts.filter((c) => c.topology === 'triangle');
    const oabInvest = investmentDrafts.filter((c) => c.topology !== 'triangle');
    const triQuota = personality.prefersTriangles
      ? Math.max(2, Math.floor(maxTotal / 3))
      : Math.max(1, Math.floor(maxTotal / 4));
    takeUpTo(triInvest, triQuota);
    takeUpTo(oabInvest, maxTotal - selectedRaw.length);
    takeUpTo(triInvest, maxTotal - selectedRaw.length);
  } else if (isDistressed) {
    // Distressed airline: prioritize downsizing, route exits, and fare adjustments first.
    takeUpToLazy(downsizeAndExitDrafts, Math.ceil(maxTotal * 0.6));
    takeUpToLazy(fareDrafts, Math.ceil(maxTotal * 0.3));
    takeUpTo(existingScheduleAddDrafts, maxTotal - selectedRaw.length);
    takeUpToLazy(downsizeAndExitDrafts, maxTotal - selectedRaw.length);
  } else {
    const partnerQuota = Math.min(2, partnershipDrafts.length);
    const downQuota = Math.min(4, Math.max(2, Math.floor(maxTotal * 0.2)));
    const fareQuota = Math.max(2, Math.floor(maxTotal * 0.25));
    const addQuota = Math.max(2, Math.floor(maxTotal * 0.2));
    const invQuota = Math.max(3, maxTotal - partnerQuota - downQuota - fareQuota - addQuota);

    // Rotate fare & downsize candidate lists deterministically by week when lists exceed their quota
    // so large networks sample different services/aircraft across weeks without flooding each round.
    const fareOffset =
      fareDrafts.length > fareQuota ? (weekIndex * 3 + roundIndex - 1) % fareDrafts.length : 0;
    const rotatedFares =
      fareOffset > 0
        ? [...fareDrafts.slice(fareOffset), ...fareDrafts.slice(0, fareOffset)]
        : fareDrafts;
    const downOffset =
      downsizeAndExitDrafts.length > downQuota
        ? (weekIndex * 2 + roundIndex - 1) % downsizeAndExitDrafts.length
        : 0;
    const rotatedDownsizes =
      downOffset > 0
        ? [
            ...downsizeAndExitDrafts.slice(downOffset),
            ...downsizeAndExitDrafts.slice(0, downOffset),
          ]
        : downsizeAndExitDrafts;

    takeUpTo(partnershipDrafts, partnerQuota);
    takeUpToLazy(rotatedDownsizes, downQuota);
    takeUpToLazy(rotatedFares, fareQuota);
    const waveAdds = existingScheduleAddDrafts.filter((c) => c.topology === 'hub_wave');
    const otherAdds = existingScheduleAddDrafts.filter((c) => c.topology !== 'hub_wave');
    if (personality.id === 'hub_connector' && waveAdds.length > 0) {
      takeUpTo(waveAdds, Math.max(1, Math.ceil(addQuota / 2)));
    }
    takeUpTo(otherAdds, addQuota);
    takeUpTo(waveAdds, addQuota);

    const waveInvest = investmentDrafts.filter((c) => c.topology === 'hub_wave');
    const triInvest = investmentDrafts.filter((c) => c.topology === 'triangle');
    const oabInvest = investmentDrafts.filter(
      (c) => c.topology !== 'triangle' && c.topology !== 'hub_wave',
    );
    const baseExpQuota = Math.min(2, baseExpansionDrafts.length);
    const effectiveInvQuota = Math.max(1, invQuota - baseExpQuota);
    if (baseExpQuota > 0) {
      takeUpTo(baseExpansionDrafts, baseExpQuota);
    }
    const waveSubQuota =
      waveInvest.length > 0
        ? personality.id === 'hub_connector'
          ? Math.max(2, Math.floor(effectiveInvQuota / 3))
          : 1
        : 0;
    const triSubQuota = Math.max(1, Math.floor((effectiveInvQuota - waveSubQuota) / 3));
    takeUpTo(waveInvest, waveSubQuota);
    takeUpTo(triInvest, triSubQuota);
    takeUpTo(
      oabInvest,
      Math.max(
        1,
        effectiveInvQuota -
          Math.min(waveInvest.length, waveSubQuota) -
          Math.min(triInvest.length, triSubQuota),
      ),
    );

    // Roll over any remaining budget into expansion/schedule plans first, capping extra fare/downsize probes.
    takeUpTo(investmentDrafts, maxTotal - selectedRaw.length);
    takeUpTo(existingScheduleAddDrafts, maxTotal - selectedRaw.length);
    takeUpToLazy(rotatedFares, Math.min(fareQuota, maxTotal - selectedRaw.length));
    takeUpToLazy(rotatedDownsizes, Math.min(2, maxTotal - selectedRaw.length));
  }

  // Sort canonically by candidateId and assign deterministic seeded tie-break draws.
  const canonicalSorted = [...selectedRaw].sort((a, b) =>
    compareCodepoint(a.candidateId, b.candidateId),
  );

  return canonicalSorted.map((draft) => ({
    ...draft,
    tieBreakDraw: rng.nextUint32(),
  }));
}
