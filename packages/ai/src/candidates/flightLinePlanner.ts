import {
  AIRLINE_DESIGNATOR_CODE_REGEX,
  CABIN_CLASS4_ORDER,
  asBatchId,
  asCommandId,
  asFlightLineId,
  asRevisionId,
  asServiceId,
  asThroughServiceId,
  compareCodepoint,
  computeCabinRefitCostCents,
  computeMaxRepeatsPerDay,
  divRoundHalfAwayFromZero,
  getDefaultAircraftCabinConfig,
  hasRealAircraftPhysics,
  isAircraftHighPlateauUncertifiedForAirport,
  isHighPlateauAirport,
  resolveEffectiveLegSeatCapacity,
  resolvePrimaryFareFromCabinFares,
  resolveWorldClockMode,
  shouldEmitCabinReconfiguration,
  type AircraftCabinConfig,
  type AircraftRef,
  type AircraftTypeFixture,
  type AirlineId,
  type AirlinePolicyState,
  type AirportFixture,
  type AirportId,
  type CabinClass4,
  type CabinFaresCents,
  type Command,
  type CommandBatch,
  type CommandEnvelope,
  type FlightLineId,
  type FlightLineTemplate,
  type FlightLineThroughDraftFare,
  type ServiceId,
  type ThroughServiceId,
} from '@airline-tycoon/shared';
import {
  DEFAULT_BASE_ESTABLISHMENT_COST_CENTS,
  areAirlinesPartnersAt,
  canonicalizeAirlinePair,
  computeAirlineFleetCommonality,
  computeEarliestUnfrozenTransitionMinute,
  computeEffectivePartnerCap,
  computeLegBlockMinutes,
  countActivePartnershipsForAirline,
  getAirlineOperatingBaseIds,
  getEffectiveAirlinePolicy,
  getEffectivePremiumnessReputationBps,
  getEffectiveSatisfactionReputationBps,
  getOrderedAircraftRevisions,
  getStaticCatalogOdDemandTable,
  isPartnershipOccupyingSlotAt,
  validateAirportAircraftCompatibility,
  type AircraftState,
  type CatalogIndex,
  type FlightLineState,
  type WorldState,
} from '@airline-tycoon/simulation';
import { inferLastBaseEstablishmentWeek } from '../policy/cooldowns.js';
import { DISCRETIONARY_CASH_RESERVE_WEEKS } from '../policy/personalities.js';
import {
  aggregateOwnSettledServiceMetrics,
  analyzeBaseMarketProfile,
  areAirlinePoliciesEqual,
  computeExistingFleetCostBase,
  computeInitialCabinFaresCents,
  generateCandidateCabinPresets,
  isAirlinePolicyCooldownReady,
  isCabinConfigFeasibleForLegs,
  rankCommonalityAwareAircraftForCorridor,
  selectSchedulePreservingCabinRefitForAircraft,
  selectTopCandidateAirlinePolicies,
  solveOptimalCabinConfigForCorridor,
  tuneCabinFaresFromSettledTraffic,
  type BaseMarketProfile,
  type SettledCabinTrafficForService,
} from './cabinAndPolicySolver.js';
import type {
  AiCandidateKind,
  AiCandidatePlan,
  AiRotationTopology,
  GenerateAiCandidatesParams,
} from './generator.js';
import {
  evaluateBilateralPartnershipSynergy,
  type BilateralPartnershipSynergyReport,
} from './partnerships.js';
import {
  proposeUniformFlightLineSlotSchedule,
  type ProposedPhysicalLegSpec,
} from './slots.js';

interface RawV1CandidateDraft {
  readonly candidateId: string;
  readonly kind: AiCandidateKind;
  readonly description: string;
  readonly batch: CommandBatch;
  readonly topology?: AiRotationTopology;
  readonly touchedOdMarkets: readonly string[];
  readonly effectiveFromMinute: number;
  readonly partnershipSynergy?: BilateralPartnershipSynergyReport;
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
    id: asCommandId(compactIdSlug(`cmd:${batchId}:${String(idx + 1)}`, 112)),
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

const INJECTIVE_PREFIX_FIRST_CHARS = 'BCDEFGHJKLMNPQRSTUVWXYZ'; // Excludes A (used by A1..A9), I, O
const INJECTIVE_PREFIX_SECOND_CHARS = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'; // 32 unambiguous chars

export function deriveAirlineUpperTag(airlineId: AirlineId, airlineCode?: string): string {
  if (airlineCode) {
    const cleanCode = airlineCode.trim().toUpperCase();
    if (AIRLINE_DESIGNATOR_CODE_REGEX.test(cleanCode)) {
      const tailDigits = /(\d+)$/.exec(String(airlineId));
      return tailDigits?.[1] ? `${cleanCode}${tailDigits[1]}` : cleanCode;
    }
  }
  const alnum = String(airlineId)
    .replace(/[^A-Za-z0-9]/g, '')
    .toUpperCase();
  const tailDigits = /(\d+)$/.exec(alnum);
  if (tailDigits?.[1]) {
    const letters = alnum.slice(0, alnum.length - tailDigits[1].length).slice(0, 3) || 'AI';
    return `${letters}${tailDigits[1]}`;
  }
  if (alnum.length <= 6) {
    return alnum || 'AI';
  }
  return `${alnum.slice(0, 3)}${alnum.slice(-3)}`;
}

/**
 * Resolves a unique 2-character `[A-Z0-9]{2}` flight-number prefix for an airline (`ADR 0017 §2.1.2`):
 * - Uses `airlineCode` (`AirlineState.code`, e.g. `'B6'`, `'U2'`, `'9W'`, `'AX'`) directly when present.
 * - Falls back to an injective 2-character encoding over the full numeric suffix of `airlineId`
 *   when `airlineCode` is omitted on legacy/synthetic fixtures (`0` collisions across `1..750+` carriers).
 */
export function deriveFlightNumberPrefix(airlineId: AirlineId, airlineCode?: string): string {
  if (airlineCode) {
    const clean = airlineCode.trim().toUpperCase();
    if (AIRLINE_DESIGNATOR_CODE_REGEX.test(clean)) {
      return clean;
    }
  }
  const alnum = String(airlineId)
    .replace(/[^A-Za-z0-9]/g, '')
    .toUpperCase();
  const letters = alnum.replace(/[^A-Z]/g, '');
  const tailDigitsMatch = /(\d+)$/.exec(alnum);
  if (tailDigitsMatch?.[1]) {
    const num = Number.parseInt(tailDigitsMatch[1], 10);
    if (Number.isSafeInteger(num) && num >= 1 && num <= 9 && letters.length >= 1) {
      return `${letters[0] ?? 'A'}${String(num)}`;
    }
    if (Number.isSafeInteger(num) && num >= 10) {
      const idx = num - 10;
      const c1 =
        INJECTIVE_PREFIX_FIRST_CHARS[
          Math.floor(idx / INJECTIVE_PREFIX_SECOND_CHARS.length) %
            INJECTIVE_PREFIX_FIRST_CHARS.length
        ] ?? 'B';
      const c2 =
        INJECTIVE_PREFIX_SECOND_CHARS[idx % INJECTIVE_PREFIX_SECOND_CHARS.length] ?? '2';
      return `${c1}${c2}`;
    }
  }
  if (letters.length >= 2) {
    return letters.slice(0, 2);
  }
  return (alnum.slice(0, 2) || 'AI').padEnd(2, 'X');
}

function allocateNextFlightLineNumber(state: WorldState, airlineId: AirlineId, tag: string): number {
  const airline = state.airlines[airlineId];
  const flMap = airline?.flightLines ?? {};
  for (let n = 1; n < 1_000_000; n += 1) {
    const flId = `FL_${tag}_${String(n)}`;
    const svcProbePrefix = `SVC_${flId}_`;
    const collidesService = Object.keys(state.services).some((sId) => sId.startsWith(svcProbePrefix));
    if (flMap[flId] === undefined && !collidesService) {
      return n;
    }
  }
  return 1;
}

function buildPublicSeatsAndCompetitorCabinFares(
  state: WorldState,
  actorAirlineId: AirlineId,
  catalog: CatalogIndex,
): {
  readonly publicSeatsByOd: Map<string, bigint>;
  readonly minRivalCabinFaresByOd: Map<string, Partial<Record<CabinClass4, bigint>>>;
} {
  const publicSeatsByOd = new Map<string, bigint>();
  const minRivalCabinFaresByOd = new Map<string, Partial<Record<CabinClass4, bigint>>>();

  for (const ac of Object.values(state.fleet)) {
    if (ac.lifecycle !== 'active' || ac.retirementEffectiveMinute !== null) continue;
    const acType = catalog.aircraftTypes.get(ac.typeId);
    if (!acType) continue;
    const revs = getOrderedAircraftRevisions(state.schedules[ac.id]);
    const finalRev =
      ac.ownerAirlineId === actorAirlineId
        ? revs[revs.length - 1]
        : state.schedules[ac.id]?.activeRevision ?? undefined;
    if (!finalRev) continue;

    for (const rot of finalRev.rotations) {
      for (const leg of rot.legs) {
        const svc = state.services[leg.serviceId];
        if (!svc || svc.lifecycle === 'discontinued') continue;
        const odKey = `${svc.originId}:${svc.destinationId}`;
        const seats = BigInt(
          resolveEffectiveLegSeatCapacity(acType, ac.cabinConfig, svc.maxBoardedPassengers),
        );
        publicSeatsByOd.set(odKey, (publicSeatsByOd.get(odKey) ?? 0n) + seats);

        if (svc.airlineId !== actorAirlineId) {
          let curMins = minRivalCabinFaresByOd.get(odKey);
          if (!curMins) {
            curMins = {};
            minRivalCabinFaresByOd.set(odKey, curMins);
          }
          if (svc.cabinFaresCents) {
            for (const cls of CABIN_CLASS4_ORDER) {
              const v = svc.cabinFaresCents[cls];
              if (v !== undefined && v > 0n && (curMins[cls] === undefined || v < curMins[cls])) {
                curMins[cls] = v;
              }
            }
          } else if (
            svc.fareCents > 0n &&
            (curMins.economy === undefined || svc.fareCents < curMins.economy)
          ) {
            curMins.economy = svc.fareCents;
          }
        }
      }
    }
  }

  return { publicSeatsByOd, minRivalCabinFaresByOd };
}

function sumTwoLegCabinFares(a: CabinFaresCents, b: CabinFaresCents): CabinFaresCents {
  return {
    economy: (a.economy ?? 0) + (b.economy ?? 0),
    premiumEconomy: (a.premiumEconomy ?? 0) + (b.premiumEconomy ?? 0),
    business: (a.business ?? 0) + (b.business ?? 0),
    first: (a.first ?? 0) + (b.first ?? 0),
  };
}

function toNumberCabinFares(
  raw: FlightLineState['cabinFaresCents'] | WorldState['services'][string]['cabinFaresCents'],
  fallbackEconomyCents: number,
): CabinFaresCents {
  const econ = raw?.economy !== undefined ? Number(raw.economy) : fallbackEconomyCents;
  const pe = raw?.premiumEconomy !== undefined ? Number(raw.premiumEconomy) : Math.round(econ * 1.55);
  const biz = raw?.business !== undefined ? Number(raw.business) : Math.round(econ * 2.8);
  const first = raw?.first !== undefined ? Number(raw.first) : Math.round(econ * 4.5);
  return {
    economy: econ,
    premiumEconomy: pe,
    business: biz,
    first,
  };
}

function expandStopChainLegPairs(
  stopAirportIds: readonly AirportId[],
): readonly (readonly [AirportId, AirportId])[] {
  const pairs: [AirportId, AirportId][] = [];
  for (let i = 0; i + 1 < stopAirportIds.length; i += 1) {
    const a = stopAirportIds[i];
    const b = stopAirportIds[i + 1];
    if (a && b) pairs.push([a, b]);
  }
  for (let i = stopAirportIds.length - 1; i > 0; i -= 1) {
    const a = stopAirportIds[i];
    const b = stopAirportIds[i - 1];
    if (a && b) pairs.push([a, b]);
  }
  return pairs;
}

function chooseDesiredLocalDepartureAnchor(
  repeatsPerDay: number,
  singleRunCycleMinutes: number,
  variantOffsetIndex: number,
): number {
  if (repeatsPerDay >= 4) {
    return variantOffsetIndex % 2 === 0 ? 330 : 360; // 05:30 or 06:00 local
  }
  if (repeatsPerDay === 3) {
    return variantOffsetIndex % 2 === 0 ? 360 : 390; // 06:00 or 06:30 local
  }
  if (repeatsPerDay === 2) {
    return variantOffsetIndex % 2 === 0 ? 420 : 450; // 07:00 or 07:30 local
  }
  if (singleRunCycleMinutes >= 720) {
    return variantOffsetIndex % 2 === 0 ? 540 : 660; // 09:00 or 11:00 local long-haul
  }
  const anchors = [450, 570, 780, 960] as const;
  return anchors[variantOffsetIndex % anchors.length] ?? 480;
}

interface CompiledNewFlightLineCommandSpec {
  readonly commands: readonly Command[];
  readonly touchedOdMarkets: readonly string[];
  readonly flightLineId: FlightLineId;
}

function compileNewSymmetricFlightLineCommands(params: {
  readonly state: WorldState;
  readonly catalog: CatalogIndex;
  readonly airlineId: AirlineId;
  readonly airlineTag: string;
  readonly flightPrefix: string;
  readonly lineNumber: number;
  readonly baseAirport: AirportFixture;
  readonly stopAirportIds: readonly AirportId[];
  readonly aircraftType: AircraftTypeFixture;
  readonly aircraftRef: AircraftRef;
  readonly existingAircraft?: AircraftState;
  readonly targetCabinConfig: AircraftCabinConfig | undefined;
  readonly repeatsPerDay: number;
  readonly activeWeekdays: readonly number[];
  readonly legDwellMinutesPerRun: readonly number[];
  readonly policy: AirlinePolicyState;
  readonly premiumnessReputationBps: number;
  readonly satisfactionReputationBps: number;
  readonly minRivalCabinFaresByOd: ReadonlyMap<string, Partial<Record<CabinClass4, bigint>>>;
  readonly nextBoundaryMinute: WorldState['clock']['simMinute'];
  readonly effectiveFromMinute: number;
  readonly anchorVariantIndex: number;
  readonly prependPolicyCommand?: AirlinePolicyState;
  readonly prependEstablishBaseId?: AirportId;
  readonly buyAircraftBatchRef?: string;
}): CompiledNewFlightLineCommandSpec | null {
  const {
    state,
    catalog,
    airlineTag,
    flightPrefix,
    lineNumber,
    baseAirport,
    stopAirportIds,
    aircraftType,
    aircraftRef,
    existingAircraft,
    targetCabinConfig,
    repeatsPerDay,
    activeWeekdays,
    legDwellMinutesPerRun,
    policy,
    premiumnessReputationBps,
    satisfactionReputationBps,
    minRivalCabinFaresByOd,
    nextBoundaryMinute,
    effectiveFromMinute,
    anchorVariantIndex,
  } = params;

  const flIdStr = `FL_${airlineTag}_${String(lineNumber)}`;
  const flId = asFlightLineId(flIdStr);
  const legPairs = expandStopChainLegPairs(stopAirportIds);
  const legsPerRun = legPairs.length;
  if (legsPerRun < 2 || legDwellMinutesPerRun.length !== legsPerRun) {
    return null;
  }

  // Compute 4-class fares per directed leg in a single run
  const legCabinFaresPerRun: CabinFaresCents[] = [];
  const blockMinutesPerRun: number[] = [];
  let singleRunCycleMinutes = 0;

  for (let l = 0; l < legsPerRun; l += 1) {
    const pair = legPairs[l];
    const dwell = legDwellMinutesPerRun[l];
    if (!pair || dwell === undefined) return null;
    const dist = catalog.getPairDistanceMeters(pair[0], pair[1]);
    const block = computeLegBlockMinutes(dist, aircraftType.cruiseKmh);
    blockMinutesPerRun.push(block);
    singleRunCycleMinutes += block + dwell;

    const odKey = `${pair[0]}:${pair[1]}`;
    legCabinFaresPerRun.push(
      computeInitialCabinFaresCents({
        catalog,
        originId: pair[0],
        destinationId: pair[1],
        policy,
        premiumnessReputationBps,
        satisfactionReputationBps,
        publicCompetitorMinCabinFares: minRivalCabinFaresByOd.get(odKey),
      }),
    );
  }

  const expandedServiceIds: ServiceId[] = [];
  const expandedDwells: number[] = [];
  const expandedFlightNumbers: string[] = [];
  const perRunLegSpecs: ProposedPhysicalLegSpec[][] = [];
  const upsertServiceCmds: Command[] = [];
  const upsertThroughCmds: Command[] = [];
  const throughDraftFares: FlightLineThroughDraftFare[] = [];
  const touchedOds = new Set<string>();

  for (let r = 0; r < repeatsPerDay; r += 1) {
    const runSuffix = r > 0 ? `_R${String(r + 1)}` : '';
    const runSpecs: ProposedPhysicalLegSpec[] = [];
    const runSvcIds: ServiceId[] = [];

    for (let l = 0; l < legsPerRun; l += 1) {
      const pair = legPairs[l];
      const dwell = legDwellMinutesPerRun[l];
      const block = blockMinutesPerRun[l];
      const cabinFares = legCabinFaresPerRun[l];
      if (!pair || dwell === undefined || block === undefined || !cabinFares) return null;

      const origApt = catalog.airports.get(pair[0]);
      const destApt = catalog.airports.get(pair[1]);
      if (!origApt || !destApt) return null;

      const svcId = asServiceId(
        `SVC_${flIdStr}${runSuffix}_L${String(l + 1)}_${origApt.iataCode}_${destApt.iataCode}`,
      );
      const flightNum = `${flightPrefix}${String(100 + ((lineNumber - 1) * 18 + r * legsPerRun + l + 1) % 880)}`;
      const primaryFareCents = resolvePrimaryFareFromCabinFares(
        cabinFares,
        cabinFares.economy ?? 10_000,
      );

      expandedServiceIds.push(svcId);
      expandedDwells.push(dwell);
      expandedFlightNumbers.push(flightNum);
      runSvcIds.push(svcId);
      touchedOds.add(`${pair[0]}:${pair[1]}`);

      upsertServiceCmds.push({
        kind: 'UpsertService',
        serviceId: svcId,
        originId: pair[0],
        destinationId: pair[1],
        fareCents: primaryFareCents,
        cabinFaresCents: cabinFares,
      });

      runSpecs.push({
        serviceId: svcId,
        originId: pair[0],
        destinationId: pair[1],
        blockMinutes: block,
        dwellAfterArrivalMinutes: dwell,
      });
    }

    perRunLegSpecs.push(runSpecs);

    // 3-stop symmetric through-services: outbound [L1, L2] (Base -> Mid -> End) & inbound [L3, L4] (End -> Mid -> Base)
    if (stopAirportIds.length === 3 && runSvcIds.length === 4) {
      const s0 = stopAirportIds[0];
      const s1 = stopAirportIds[1];
      const s2 = stopAirportIds[2];
      const svc0 = runSvcIds[0];
      const svc1 = runSvcIds[1];
      const svc2 = runSvcIds[2];
      const svc3 = runSvcIds[3];
      const cf0 = legCabinFaresPerRun[0];
      const cf1 = legCabinFaresPerRun[1];
      const cf2 = legCabinFaresPerRun[2];
      const cf3 = legCabinFaresPerRun[3];
      if (s0 && s1 && s2 && svc0 && svc1 && svc2 && svc3 && cf0 && cf1 && cf2 && cf3) {
        const chainPrefix = r > 0 ? `r${String(r + 1)}:` : '';
        const outTsId = asThroughServiceId(`THRU_${flIdStr}${runSuffix}_OUT`);
        const outCabinFares = sumTwoLegCabinFares(cf0, cf1);
        const outPrimaryFare = resolvePrimaryFareFromCabinFares(
          outCabinFares,
          outCabinFares.economy ?? 20_000,
        );
        upsertThroughCmds.push({
          kind: 'UpsertThroughService',
          throughServiceId: outTsId,
          legServiceIds: [svc0, svc1],
          fareCents: outPrimaryFare,
          cabinFaresCents: outCabinFares,
        });
        throughDraftFares.push({
          chainKey: `${chainPrefix}outbound:${s0}->${s1}->${s2}`,
          throughServiceId: outTsId,
          legServiceIds: [svc0, svc1],
          fareCents: outPrimaryFare,
          cabinFaresCents: outCabinFares,
          enabled: true,
        });
        touchedOds.add(`${s0}:${s2}`);

        const inTsId = asThroughServiceId(`THRU_${flIdStr}${runSuffix}_IN`);
        const inCabinFares = sumTwoLegCabinFares(cf2, cf3);
        const inPrimaryFare = resolvePrimaryFareFromCabinFares(
          inCabinFares,
          inCabinFares.economy ?? 20_000,
        );
        upsertThroughCmds.push({
          kind: 'UpsertThroughService',
          throughServiceId: inTsId,
          legServiceIds: [svc2, svc3],
          fareCents: inPrimaryFare,
          cabinFaresCents: inCabinFares,
        });
        throughDraftFares.push({
          chainKey: `${chainPrefix}inbound:${s2}->${s1}->${s0}`,
          throughServiceId: inTsId,
          legServiceIds: [svc2, svc3],
          fareCents: inPrimaryFare,
          cabinFaresCents: inCabinFares,
          enabled: true,
        });
        touchedOds.add(`${s2}:${s0}`);
      }
    }
  }

  const desiredAnchor = chooseDesiredLocalDepartureAnchor(
    repeatsPerDay,
    singleRunCycleMinutes,
    anchorVariantIndex,
  );

  const slotSchedule = proposeUniformFlightLineSlotSchedule({
    state,
    catalog,
    aircraftRef,
    ...(existingAircraft ? { existingAircraftId: existingAircraft.id } : {}),
    aircraftType,
    baseAirport,
    flightLineId: flIdStr,
    activeWeekdays,
    repeatsPerDay,
    perRunLegSpecs,
    desiredLocalDepartureMinute: desiredAnchor,
    maxShiftMinutes: 180,
    nextBoundaryMinute,
  });

  if (!slotSchedule) {
    return null;
  }

  // Canonical ADR 0016 command ordering:
  // SetAirlinePolicy -> EstablishBase -> BuyAircraft -> ReconfigureAircraftCabin -> UpsertService[] -> UpsertFlightLine -> UpsertThroughService[] -> SetAircraftSchedule
  const commands: Command[] = [];
  if (params.prependPolicyCommand) {
    commands.push({
      kind: 'SetAirlinePolicy',
      policy: params.prependPolicyCommand,
    });
  }
  if (params.prependEstablishBaseId) {
    commands.push({
      kind: 'EstablishBase',
      airportId: params.prependEstablishBaseId,
    });
  }
  if (params.buyAircraftBatchRef) {
    commands.push({
      kind: 'BuyAircraft',
      ref: params.buyAircraftBatchRef,
      typeId: aircraftType.id,
      baseId: baseAirport.id,
    });
  }
  if (
    targetCabinConfig &&
    shouldEmitCabinReconfiguration(
      aircraftType,
      targetCabinConfig,
      existingAircraft?.cabinConfig,
    )
  ) {
    commands.push({
      kind: 'ReconfigureAircraftCabin',
      aircraft: aircraftRef,
      cabinConfig: targetCabinConfig,
    });
  }

  commands.push(...upsertServiceCmds);

  const flTemplate: FlightLineTemplate = {
    id: flId,
    flightNumberPrefix: flightPrefix,
    legFlightNumbers: expandedFlightNumbers,
    baseId: baseAirport.id,
    stopAirportIds: [...stopAirportIds],
    aircraftTypeId: aircraftType.id,
    timeReference: 'base_local',
    departureMinute: slotSchedule.localDepartureMinute,
    legDwellMinutes: expandedDwells,
    ...(repeatsPerDay > 1 ? { repeatsPerDay } : {}),
    activeWeekdays: [...activeWeekdays].sort((a, b) => a - b),
    legServiceIds: expandedServiceIds,
    ...(legCabinFaresPerRun[0] ? { cabinFaresCents: legCabinFaresPerRun[0] } : {}),
    throughDraftFares,
  };

  commands.push({
    kind: 'UpsertFlightLine',
    flightLine: flTemplate,
  });

  commands.push(...upsertThroughCmds);

  commands.push({
    kind: 'SetAircraftSchedule',
    aircraft: aircraftRef,
    revision: {
      revisionId: asRevisionId(
        compactIdSlug(
          `rev:${flIdStr}:m${String(effectiveFromMinute)}:r${String(repeatsPerDay)}`,
          56,
        ),
      ),
      effectiveFromMinute,
      rotations: [...slotSchedule.rotations],
    },
  });

  return {
    commands,
    touchedOdMarkets: [...touchedOds].sort(compareCodepoint),
    flightLineId: flId,
  };
}

/**
 * `ADR 0016` (`AI-3`) Symmetric Base-Anchored Flight-Line & Emergent Multi-Cabin AI Generator:
 * - Emits 100% symmetric `FlightLineState`s anchored at `S_1 ∈ airline.operatingBaseIds`
 *   (`0` circular `A -> B -> C -> A` triangles, `0` standalone one-way services).
 * - Packs `2`-stop multi-run shuttles (`repeatsPerDay = 1..6` within `<= 1,440m`) and selective
 *   `3`-stop symmetric through-lines (`Base -> Mid -> End -> Mid -> Base` with `<= 180m` dwell).
 * - Scores fleet acquisitions with `(F, M, C)` fleet-wide commonality spillover + proficiency dilution,
 *   solves 4-cabin `AircraftCabinConfig`, tunes 4-class `cabinFaresCents` per cabin from settled loads,
 *   evaluates `10,080m`-cooldown `SetAirlinePolicy`, and respects real-time `PendingTailTransition`s.
 */
export function generateV1FlightLineCandidatePlans(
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
  const airline = workingState.airlines[airlineId];
  if (!airline || airline.status === 'bankrupt') {
    return [];
  }

  const isRealtime = resolveWorldClockMode(workingState.settings) === 'realtime';
  const nextBoundaryMinute = snapshot.nextBoundaryMinute;
  const nextBoundaryNum = Number(nextBoundaryMinute);
  const simMinNum = Number(snapshot.simMinute);
  const weekIndex = snapshot.weekIndex;
  const timeTag = isRealtime ? `m${String(simMinNum)}` : `w${String(weekIndex)}`;

  const rawBases = getAirlineOperatingBaseIds(airline);
  const orderedBases: AirportId[] = [];
  if (rawBases.includes(airline.homeAirportId) && catalog.airports.has(airline.homeAirportId)) {
    orderedBases.push(airline.homeAirportId);
  }
  for (const bId of [...rawBases].sort(compareCodepoint)) {
    if (bId !== airline.homeAirportId && catalog.airports.has(bId)) {
      orderedBases.push(bId);
    }
  }
  if (orderedBases.length === 0) {
    return [];
  }
  const operatingBaseSet = new Set<AirportId>(orderedBases);

  const airlineTag = deriveAirlineUpperTag(airlineId, airline.code);
  const flightPrefix = deriveFlightNumberPrefix(airlineId, airline.code);
  let nextLineNumber = allocateNextFlightLineNumber(workingState, airlineId, airlineTag);

  const availableCashCents = airline.ledger.cash;
  const currentWeeklyOpCost =
    params.currentWeeklyOperatingCostCents ?? snapshot.self.estimatedWeeklyOperatingCostCents;
  const reserveFloorCents = DISCRETIONARY_CASH_RESERVE_WEEKS * currentWeeklyOpCost;
  const maxDiscretionarySpendCents =
    availableCashCents > reserveFloorCents ? availableCashCents - reserveFloorCents : 0n;

  const currentPolicy = getEffectiveAirlinePolicy(airline);
  const premBps = getEffectivePremiumnessReputationBps(airline);
  const satBps = getEffectiveSatisfactionReputationBps(airline);
  const fleetCostBase = computeExistingFleetCostBase({
    state: workingState,
    airlineId,
    catalog,
  });
  const commonality = computeAirlineFleetCommonality(workingState, airlineId, catalog);
  const { publicSeatsByOd, minRivalCabinFaresByOd } = buildPublicSeatsAndCompetitorCabinFares(
    workingState,
    airlineId,
    catalog,
  );
  const settledByService = aggregateOwnSettledServiceMetrics(workingState, airlineId);
  const staticDemand = getStaticCatalogOdDemandTable(catalog, workingState.rulesVersion);

  // Classify own active fleet, transition-busy tails, spare unassigned base tails, and Flight Line -> Tail ownership
  const allOwnActiveFleet: AircraftState[] = [];
  const assignedTailByFlightLineId = new Map<FlightLineId, AircraftState>();
  const busyFlightLineIds = new Set<FlightLineId>();
  const spareBaseTails: AircraftState[] = [];
  const allOwnActiveOds = new Set<string>();

  const ownFlightLines: FlightLineState[] = Object.keys(airline.flightLines ?? {})
    .sort(compareCodepoint)
    .map((id) => airline.flightLines?.[id])
    .filter((fl): fl is FlightLineState => Boolean(fl));

  const flByServiceId = new Map<ServiceId, FlightLineState>();
  for (const fl of ownFlightLines) {
    for (const sId of fl.legServiceIds) {
      flByServiceId.set(sId, fl);
      const svc = workingState.services[sId];
      if (svc && svc.lifecycle !== 'discontinued') {
        allOwnActiveOds.add(`${svc.originId}:${svc.destinationId}`);
      }
    }
    for (const td of fl.throughDraftFares) {
      const ts = workingState.throughServices[td.throughServiceId];
      if (ts && ts.lifecycle !== 'discontinued') {
        const f = workingState.services[ts.legServiceIds[0] ?? ''];
        const l = workingState.services[ts.legServiceIds[ts.legServiceIds.length - 1] ?? ''];
        if (f && l) allOwnActiveOds.add(`${f.originId}:${l.destinationId}`);
      }
    }
  }

  for (const acId of Object.keys(workingState.fleet).sort(compareCodepoint)) {
    const ac = workingState.fleet[acId];
    if (
      !ac ||
      ac.ownerAirlineId !== airlineId ||
      ac.lifecycle !== 'active' ||
      ac.retirementEffectiveMinute !== null
    ) {
      continue;
    }
    allOwnActiveFleet.push(ac);

    const revs = getOrderedAircraftRevisions(workingState.schedules[ac.id]);
    const finalRev =
      ac.pendingTransition?.action.kind === 'set_schedule'
        ? { rotations: ac.pendingTransition.action.rotations }
        : revs[revs.length - 1];

    const matchedFlIds = new Set<FlightLineId>();
    for (const rot of finalRev?.rotations ?? []) {
      for (const fl of ownFlightLines) {
        if (rot.rotationId.startsWith(`ROT_${String(fl.id)}_D`)) {
          matchedFlIds.add(fl.id);
        }
      }
      for (const leg of rot.legs) {
        const ownerFl = flByServiceId.get(leg.serviceId);
        if (ownerFl) matchedFlIds.add(ownerFl.id);
        const svc = workingState.services[leg.serviceId];
        if (svc && svc.lifecycle !== 'discontinued') {
          allOwnActiveOds.add(`${svc.originId}:${svc.destinationId}`);
        }
      }
    }

    for (const flId of matchedFlIds) {
      if (!assignedTailByFlightLineId.has(flId)) {
        assignedTailByFlightLineId.set(flId, ac);
      }
      if (ac.pendingTransition !== undefined) {
        busyFlightLineIds.add(flId);
      }
    }

    const hasAnyRotations = (finalRev?.rotations.length ?? 0) > 0;
    if (
      !hasAnyRotations &&
      ac.pendingTransition === undefined &&
      preExistingOwnAircraftIds.has(ac.id) &&
      operatingBaseSet.has(ac.maintenanceBaseId)
    ) {
      spareBaseTails.push(ac);
    }
  }

  // Analyze market profiles for each active operating base (bounded tightly in realtime for <100ms 32x tick budget)
  const maxDestsPerBase = isRealtime
    ? Math.min(4, Math.max(3, budget.maxMarketDestinations))
    : Math.max(4, budget.maxMarketDestinations);
  const maxThreeStopsPerBase = isRealtime
    ? Math.min(1, Math.max(1, budget.maxTrianglePairs))
    : Math.max(2, budget.maxTrianglePairs);
  const baseProfiles = new Map<AirportId, BaseMarketProfile>();
  for (const baseId of orderedBases) {
    const prof = analyzeBaseMarketProfile({
      baseId,
      catalog,
      rulesVersion: workingState.rulesVersion,
      publicSeatsByOd,
      ...(params.excludedAirportIds ? { excludedAirportIds: params.excludedAirportIds } : {}),
      maxDestinations: maxDestsPerBase,
      maxThreeStopCorridors: maxThreeStopsPerBase,
    });
    if (prof) {
      baseProfiles.set(baseId, prof);
    }
  }
  const homeBaseProfile = baseProfiles.get(orderedBases[0] ?? airline.homeAirportId) ?? null;

  // Candidate pools by family for balanced round quota selection
  const policyDrafts: RawV1CandidateDraft[] = [];
  const fareAndRefitDrafts: RawV1CandidateDraft[] = [];
  const teardownAndDownsizeDrafts: RawV1CandidateDraft[] = [];
  const scheduleScaleDrafts: RawV1CandidateDraft[] = [];
  const investmentDrafts: RawV1CandidateDraft[] = [];
  const baseExpansionDrafts: RawV1CandidateDraft[] = [];
  const partnershipDrafts: RawV1CandidateDraft[] = [];

  // -------------------------------------------------------------------------
  // 1. Cooldown-Gated `SetAirlinePolicy` Candidates (10,080m cooldown)
  // -------------------------------------------------------------------------
  const policyCooldownReady = isAirlinePolicyCooldownReady({
    state: workingState,
    airlineId,
    effectiveMinute: nextBoundaryMinute,
  });
  const topPolicies = policyCooldownReady
    ? selectTopCandidateAirlinePolicies({
        state: workingState,
        airlineId,
        catalog,
        fleetCostBase,
        baseProfile: homeBaseProfile,
        maxCandidates: 2,
      })
    : [];

  // When the airline already operates active flights, emit standalone SetAirlinePolicy candidates
  if (allOwnActiveFleet.length > 0 && topPolicies.length > 0 && roundIndex === 1) {
    const touchedPolicyOds = [...allOwnActiveOds].sort(compareCodepoint);
    for (let pIdx = 0; pIdx < topPolicies.length; pIdx += 1) {
      const candPolicy = topPolicies[pIdx];
      if (!candPolicy || areAirlinePoliciesEqual(candPolicy, currentPolicy)) continue;
      const candId = `policy:set:${candPolicy.salaryTier}:${candPolicy.economyLuggagePolicy}:${candPolicy.economyMealPolicy}:r${String(roundIndex)}`;
      policyDrafts.push({
        candidateId: candId,
        kind: 'policy_update',
        description: `Update airline policy to salary=${candPolicy.salaryTier}, luggage=${candPolicy.economyLuggagePolicy}, meal=${candPolicy.economyMealPolicy}, prem=${candPolicy.premiumCabinServiceStandard}`,
        batch: makeBatchFromCommands({
          batchIdRaw: `b:${airlineId}:${timeTag}:r${String(roundIndex)}:pol:${String(pIdx + 1)}`,
          worldId: workingState.worldId,
          airlineId,
          expectedVersion: workingState.currentVersion,
          commands: [{ kind: 'SetAirlinePolicy', policy: candPolicy }],
        }),
        touchedOdMarkets: touchedPolicyOds,
        effectiveFromMinute: nextBoundaryNum,
      });
    }
  }

  // -------------------------------------------------------------------------
  // 2. Unassigned Spare Tail Sale (`fleet_downsize`) & Unprofitable Line Teardown (`route_exit`)
  // -------------------------------------------------------------------------
  for (const spareAc of spareBaseTails) {
    const canImmediateSell =
      isRealtime ||
      (spareAc.currentAirportId === spareAc.maintenanceBaseId &&
        Number(spareAc.groundOccupancyUntilMinute) <= nextBoundaryNum);
    if (canImmediateSell) {
      const candId = `downsize:sell:${spareAc.id}:r${String(roundIndex)}`;
      teardownAndDownsizeDrafts.push({
        candidateId: candId,
        kind: 'fleet_downsize',
        description: `Sell unassigned aircraft ${spareAc.id} at ${spareAc.maintenanceBaseId}`,
        batch: makeBatchFromCommands({
          batchIdRaw: `b:${airlineId}:${timeTag}:r${String(roundIndex)}:sell:${spareAc.id}`,
          worldId: workingState.worldId,
          airlineId,
          expectedVersion: workingState.currentVersion,
          commands: [{ kind: 'SellAircraft', aircraftId: spareAc.id }],
        }),
        touchedOdMarkets: [],
        effectiveFromMinute: nextBoundaryNum,
      });
    }
  }

  // Clean up any legacy/orphan active services not belonging to any persisted FlightLineState
  const flOwnedServiceSet = new Set<ServiceId>();
  const flOwnedThroughSet = new Set<ThroughServiceId>();
  for (const fl of ownFlightLines) {
    for (const sId of fl.legServiceIds) flOwnedServiceSet.add(sId);
    for (const td of fl.throughDraftFares) flOwnedThroughSet.add(td.throughServiceId);
  }

  // Evaluate active Flight Lines for:
  // (a) 4-class dynamic fare tuning (`fare_adjustment`),
  // (b) schedule-preserving `ReconfigureAircraftCabin` (`cabin_refit`),
  // (c) frequency scaling (`schedule_addition` / `schedule_removal`), and
  // (d) chronically unprofitable teardown (`route_exit` via `DeleteFlightLine` + `CancelThroughService` + `CancelService`).
  for (const fl of ownFlightLines) {
    if (busyFlightLineIds.has(fl.id)) {
      // Never thrash a Flight Line whose tail already has an armed PendingTailTransition!
      continue;
    }
    const assignedAc = assignedTailByFlightLineId.get(fl.id);
    if (assignedAc && !preExistingOwnAircraftIds.has(assignedAc.id)) {
      continue;
    }
    if (assignedAc?.pendingTransition !== undefined) {
      continue;
    }

    // Aggregate settled 7d performance across this Flight Line's constituent leg services
    let totalDepartures = 0;
    let totalOffered = 0;
    let totalBoarded = 0;
    let totalNetContribCents = 0n;
    const aggOfferedByCabin: Record<CabinClass4, number> = {
      economy: 0,
      premiumEconomy: 0,
      business: 0,
      first: 0,
    };
    const aggBoardedByCabin: Record<CabinClass4, number> = {
      economy: 0,
      premiumEconomy: 0,
      business: 0,
      first: 0,
    };

    const lineOds = new Set<string>();
    for (const sId of fl.legServiceIds) {
      const svc = workingState.services[sId];
      if (svc) {
        lineOds.add(`${svc.originId}:${svc.destinationId}`);
      }
      const m = settledByService.get(sId);
      if (!m) continue;
      totalDepartures += m.departures;
      totalOffered += m.offeredSeats;
      totalBoarded += m.boardedPassengers;
      totalNetContribCents += m.netContributionCents;
      for (const cls of CABIN_CLASS4_ORDER) {
        aggOfferedByCabin[cls] += m.offeredByCabin[cls];
        aggBoardedByCabin[cls] += m.boardedByCabin[cls];
      }
    }
    for (const td of fl.throughDraftFares) {
      const ts = workingState.throughServices[td.throughServiceId];
      if (ts && ts.lifecycle !== 'discontinued') {
        const f = workingState.services[ts.legServiceIds[0] ?? ''];
        const l = workingState.services[ts.legServiceIds[ts.legServiceIds.length - 1] ?? ''];
        if (f && l) lineOds.add(`${f.originId}:${l.destinationId}`);
      }
    }
    const sortedLineOds = [...lineOds].sort(compareCodepoint);
    const lineAggMetrics: SettledCabinTrafficForService | null =
      totalDepartures > 0
        ? {
            departures: totalDepartures,
            offeredSeats: totalOffered,
            boardedPassengers: totalBoarded,
            netContributionCents: totalNetContribCents,
            offeredByCabin: aggOfferedByCabin,
            boardedByCabin: aggBoardedByCabin,
          }
        : null;

    // (2a) 4-Class Dynamic Pricing per leg service + updated FlightLineState & re-summed ThroughServices
    if (totalDepartures >= 3) {
      const updatedFareByService = new Map<ServiceId, CabinFaresCents>();
      const fareCmds: Command[] = [];

      for (const sId of fl.legServiceIds) {
        const svc = workingState.services[sId];
        if (!svc || svc.lifecycle !== 'active' || svc.discontinueEffectiveMinute !== null) {
          continue;
        }
        const curCabinFares = toNumberCabinFares(svc.cabinFaresCents, Number(svc.fareCents));
        const svcSettled = settledByService.get(sId) ?? lineAggMetrics;
        if (!svcSettled) continue;

        const tuned = tuneCabinFaresFromSettledTraffic({
          catalog,
          originId: svc.originId,
          destinationId: svc.destinationId,
          currentCabinFares: curCabinFares,
          settled: svcSettled,
          publicCompetitorMinCabinFares: minRivalCabinFaresByOd.get(
            `${svc.originId}:${svc.destinationId}`,
          ),
        });
        if (tuned) {
          updatedFareByService.set(sId, tuned);
          const primaryFare = resolvePrimaryFareFromCabinFares(tuned, tuned.economy ?? 10_000);
          fareCmds.push({
            kind: 'UpsertService',
            serviceId: svc.id,
            originId: svc.originId,
            destinationId: svc.destinationId,
            fareCents: primaryFare,
            cabinFaresCents: tuned,
          });
        }
      }

      if (fareCmds.length > 0) {
        const firstSvcId = fl.legServiceIds[0];
        const firstSvc = firstSvcId ? workingState.services[firstSvcId] : undefined;
        const firstCabinFares =
          (firstSvcId ? updatedFareByService.get(firstSvcId) : undefined) ??
          (firstSvc
            ? toNumberCabinFares(firstSvc.cabinFaresCents, Number(firstSvc.fareCents))
            : undefined);

        const nextThroughDrafts: FlightLineThroughDraftFare[] = [];
        const throughUpdateCmds: Command[] = [];

        for (const td of fl.throughDraftFares) {
          const ts = workingState.throughServices[td.throughServiceId];
          if (!ts || ts.lifecycle !== 'active' || ts.discontinueEffectiveMinute !== null) {
            continue;
          }
          const l0Id = td.legServiceIds[0];
          const l1Id = td.legServiceIds[1];
          const s0 = l0Id ? workingState.services[l0Id] : undefined;
          const s1 = l1Id ? workingState.services[l1Id] : undefined;
          if (!l0Id || !l1Id || !s0 || !s1) continue;
          const cf0 =
            updatedFareByService.get(l0Id) ??
            toNumberCabinFares(s0.cabinFaresCents, Number(s0.fareCents));
          const cf1 =
            updatedFareByService.get(l1Id) ??
            toNumberCabinFares(s1.cabinFaresCents, Number(s1.fareCents));
          const summed = sumTwoLegCabinFares(cf0, cf1);
          const primary = resolvePrimaryFareFromCabinFares(summed, summed.economy ?? 20_000);
          nextThroughDrafts.push({
            chainKey: td.chainKey,
            throughServiceId: td.throughServiceId,
            legServiceIds: [...td.legServiceIds],
            fareCents: primary,
            cabinFaresCents: summed,
            enabled: td.enabled,
          });
          throughUpdateCmds.push({
            kind: 'UpsertThroughService',
            throughServiceId: td.throughServiceId,
            legServiceIds: [...td.legServiceIds],
            fareCents: primary,
            cabinFaresCents: summed,
          });
        }

        const flUpdateTemplate: FlightLineTemplate = {
          id: fl.id,
          flightNumberPrefix: fl.flightNumberPrefix,
          legFlightNumbers: [...fl.legFlightNumbers],
          baseId: fl.baseId,
          stopAirportIds: [...fl.stopAirportIds],
          aircraftTypeId: fl.aircraftTypeId,
          timeReference: fl.timeReference,
          departureMinute: fl.departureMinute,
          legDwellMinutes: [...fl.legDwellMinutes],
          ...(fl.legExtraFlightMinutes
            ? { legExtraFlightMinutes: [...fl.legExtraFlightMinutes] }
            : {}),
          ...(fl.repeatsPerDay !== undefined && fl.repeatsPerDay > 1
            ? { repeatsPerDay: fl.repeatsPerDay }
            : {}),
          activeWeekdays: [...fl.activeWeekdays],
          legServiceIds: [...fl.legServiceIds],
          ...(firstCabinFares ? { cabinFaresCents: firstCabinFares } : {}),
          throughDraftFares: nextThroughDrafts,
        };

        const candId = `fare:fl:${fl.id}:r${String(roundIndex)}`;
        fareAndRefitDrafts.push({
          candidateId: candId,
          kind: 'fare_adjustment',
          description: `Tune 4-class fares on Flight Line ${fl.id} from settled per-cabin loads`,
          batch: makeBatchFromCommands({
            batchIdRaw: `b:${airlineId}:${timeTag}:r${String(roundIndex)}:fare:${fl.id}`,
            worldId: workingState.worldId,
            airlineId,
            expectedVersion: workingState.currentVersion,
            commands: [
              ...fareCmds,
              { kind: 'UpsertFlightLine', flightLine: flUpdateTemplate },
              ...throughUpdateCmds,
            ],
          }),
          touchedOdMarkets: sortedLineOds,
          effectiveFromMinute: nextBoundaryNum,
        });
      }
    }

    // (2b) Schedule-Preserving Cabin Refit (`ReconfigureAircraftCabin`) on mismatched active tail
    if (assignedAc && lineAggMetrics && lineAggMetrics.departures >= 6) {
      const legPairs = expandStopChainLegPairs(fl.stopAirportIds);
      const firstDest = fl.stopAirportIds[fl.stopAirportIds.length - 1];
      const biPot =
        firstDest !== undefined
          ? (staticDemand.getPairBaseDemand(fl.baseId, firstDest)?.weeklyPotentialDemand ?? 0n) +
            (staticDemand.getPairBaseDemand(firstDest, fl.baseId)?.weeklyPotentialDemand ?? 0n)
          : 500n;
      const cabinFaresByLeg = legPairs.map((pair, idx) => {
        const svcId = fl.legServiceIds[idx];
        const svc = svcId ? workingState.services[svcId] : undefined;
        if (svc) {
          return toNumberCabinFares(svc.cabinFaresCents, Number(svc.fareCents));
        }
        return computeInitialCabinFaresCents({
          catalog,
          originId: pair[0],
          destinationId: pair[1],
          policy: currentPolicy,
          premiumnessReputationBps: premBps,
          satisfactionReputationBps: satBps,
        });
      });

      const refitCabin = selectSchedulePreservingCabinRefitForAircraft({
        catalog,
        aircraft: assignedAc,
        legPairs,
        weeklyFrequenciesPerLeg: fl.activeWeekdays.length * (fl.repeatsPerDay ?? 1),
        underservedBiDemand: biPot > 200n ? biPot : 600n,
        settledAgg: lineAggMetrics,
        policy: currentPolicy,
        premiumnessReputationBps: premBps,
        satisfactionReputationBps: satBps,
        maintMultiplierBps: commonality.maintCommonalityMultiplierBps,
        crewMultiplierBps: commonality.crewCommonalityMultiplierBps,
        cabinFaresByLeg,
        availableCashCents: maxDiscretionarySpendCents,
      });

      if (refitCabin) {
        const candId = `cabin:refit:${fl.id}:${assignedAc.id}:r${String(roundIndex)}`;
        fareAndRefitDrafts.push({
          candidateId: candId,
          kind: 'cabin_refit',
          description: `Schedule-preserving cabin reconfiguration on ${assignedAc.id} (${fl.id})`,
          batch: makeBatchFromCommands({
            batchIdRaw: `b:${airlineId}:${timeTag}:r${String(roundIndex)}:refit:${assignedAc.id}`,
            worldId: workingState.worldId,
            airlineId,
            expectedVersion: workingState.currentVersion,
            commands: [
              {
                kind: 'ReconfigureAircraftCabin',
                aircraft: { aircraftId: assignedAc.id },
                cabinConfig: refitCabin,
              },
            ],
          }),
          touchedOdMarkets: sortedLineOds,
          effectiveFromMinute: nextBoundaryNum,
        });
      }
    }

    // (2c) Chronically Unprofitable Flight Line Teardown (`DeleteFlightLine` + `CancelThroughService` + `CancelService`)
    const overallLfBps =
      totalOffered > 0 ? Math.round((totalBoarded * 10_000) / totalOffered) : 7_000;
    const isChronicallyUnprofitable =
      (totalDepartures >= 6 && totalNetContribCents < 0n) ||
      (totalDepartures >= 8 && overallLfBps < 3_200) ||
      (isDistressed && (totalDepartures === 0 || totalNetContribCents <= 0n));

    if (isChronicallyUnprofitable) {
      let cutoffMinute = nextBoundaryNum;
      const teardownCmds: Command[] = [];

      if (!isRealtime && assignedAc) {
        const safeClear = computeEarliestUnfrozenTransitionMinute({
          state: workingState,
          aircraftId: assignedAc.id,
          nextBoundaryMinute,
          catalog,
          proposedRotations: [],
        });
        cutoffMinute = Math.max(nextBoundaryNum, Number(safeClear.earliestEffectiveMinute));
        teardownCmds.push({
          kind: 'SetAircraftSchedule',
          aircraft: { aircraftId: assignedAc.id },
          revision: {
            revisionId: asRevisionId(
              compactIdSlug(`rev:clr:${fl.id}:${String(cutoffMinute)}`, 56),
            ),
            effectiveFromMinute: cutoffMinute,
            rotations: [],
          },
        });
      }

      // In realtime mode, DeleteFlightLine clears activeRevision (`rotations: []`) and stages
      // `ferry_after_touchdown` automatically when airborne or at an outstation!
      teardownCmds.push({
        kind: 'DeleteFlightLine',
        flightLineId: fl.id,
      });

      for (const td of fl.throughDraftFares) {
        const ts = workingState.throughServices[td.throughServiceId];
        if (ts && ts.lifecycle === 'active' && ts.discontinueEffectiveMinute === null) {
          teardownCmds.push({
            kind: 'CancelThroughService',
            throughServiceId: ts.id,
            effectiveFromMinute: cutoffMinute,
          });
        }
      }
      for (const sId of fl.legServiceIds) {
        const svc = workingState.services[sId];
        if (svc && svc.lifecycle === 'active' && svc.discontinueEffectiveMinute === null) {
          teardownCmds.push({
            kind: 'CancelService',
            serviceId: svc.id,
            effectiveFromMinute: cutoffMinute,
          });
        }
      }

      const candId = `exit:fl:${fl.id}:r${String(roundIndex)}`;
      teardownAndDownsizeDrafts.push({
        candidateId: candId,
        kind: 'route_exit',
        description: `Retire unprofitable Flight Line ${fl.id} and recall assigned tail to base`,
        batch: makeBatchFromCommands({
          batchIdRaw: `b:${airlineId}:${timeTag}:r${String(roundIndex)}:del:${fl.id}`,
          worldId: workingState.worldId,
          airlineId,
          expectedVersion: workingState.currentVersion,
          commands: teardownCmds,
        }),
        touchedOdMarkets: sortedLineOds,
        effectiveFromMinute: cutoffMinute,
      });
    }

    // (2d) Frequency Scaling (`repeatsPerDay + 1` up-scale when LF >= 84%, or weekday trim when LF < 48%)
    if (assignedAc && totalDepartures >= 4) {
      const acType = catalog.aircraftTypes.get(assignedAc.typeId);
      const baseAirport = catalog.airports.get(fl.baseId);
      if (acType && baseAirport) {
        const curRepeats = fl.repeatsPerDay ?? 1;
        const legPairs = expandStopChainLegPairs(fl.stopAirportIds);
        const legsPerRun = legPairs.length;

        let singleRunCycle = 0;
        const blockPerLeg: number[] = [];
        const dwellPerLeg: number[] = [];
        for (let l = 0; l < legsPerRun; l += 1) {
          const pair = legPairs[l];
          const dwell = fl.legDwellMinutes[l] ?? Math.ceil((acType.turnaroundMinutes + 15) / 5) * 5;
          if (!pair) break;
          const b = computeLegBlockMinutes(
            catalog.getPairDistanceMeters(pair[0], pair[1]),
            acType.cruiseKmh,
          );
          blockPerLeg.push(b);
          dwellPerLeg.push(dwell);
          singleRunCycle += b + dwell;
        }

        const maxRunsAllowed =
          fl.stopAirportIds.length === 2 && singleRunCycle <= 720
            ? Math.min(6, computeMaxRepeatsPerDay(singleRunCycle), Math.floor(1_260 / singleRunCycle))
            : 1;

        // Frequency Up-Scale (`repeatsPerDay + 1` on high-load 2-stop shuttle)
        if (
          overallLfBps >= 8_400 &&
          fl.stopAirportIds.length === 2 &&
          fl.activeWeekdays.length === 7 &&
          curRepeats < maxRunsAllowed &&
          fl.legServiceIds.length === curRepeats * legsPerRun
        ) {
          const nextRepeats = curRepeats + 1;
          const newRunSuffix = `_R${String(nextRepeats)}`;
          const addSvcCmds: Command[] = [];
          const nextSvcIds = [...fl.legServiceIds];
          const nextDwells = [...fl.legDwellMinutes];
          const nextFlightNums = [...fl.legFlightNumbers];

          for (let l = 0; l < legsPerRun; l += 1) {
            const pair = legPairs[l];
            const origApt = pair ? catalog.airports.get(pair[0]) : undefined;
            const destApt = pair ? catalog.airports.get(pair[1]) : undefined;
            const baseSvcId = fl.legServiceIds[l];
            const baseSvc = baseSvcId ? workingState.services[baseSvcId] : undefined;
            if (!pair || !origApt || !destApt || !baseSvc) break;

            const newSvcId = asServiceId(
              `SVC_${String(fl.id)}${newRunSuffix}_L${String(l + 1)}_${origApt.iataCode}_${destApt.iataCode}`,
            );
            const cf = toNumberCabinFares(baseSvc.cabinFaresCents, Number(baseSvc.fareCents));
            const primary = resolvePrimaryFareFromCabinFares(cf, cf.economy ?? 10_000);
            addSvcCmds.push({
              kind: 'UpsertService',
              serviceId: newSvcId,
              originId: pair[0],
              destinationId: pair[1],
              fareCents: primary,
              cabinFaresCents: cf,
            });
            nextSvcIds.push(newSvcId);
            nextDwells.push(dwellPerLeg[l] ?? 45);
            nextFlightNums.push(`${fl.flightNumberPrefix}${String(700 + nextRepeats * 10 + l + 1)}`);
          }

          if (nextSvcIds.length === nextRepeats * legsPerRun) {
            const perRunLegSpecs: ProposedPhysicalLegSpec[][] = [];
            for (let r = 0; r < nextRepeats; r += 1) {
              const specs: ProposedPhysicalLegSpec[] = [];
              for (let l = 0; l < legsPerRun; l += 1) {
                const pair = legPairs[l];
                const svcId = nextSvcIds[r * legsPerRun + l];
                if (!pair || !svcId) break;
                specs.push({
                  serviceId: svcId,
                  originId: pair[0],
                  destinationId: pair[1],
                  blockMinutes: blockPerLeg[l] ?? 60,
                  dwellAfterArrivalMinutes: nextDwells[r * legsPerRun + l] ?? 45,
                });
              }
              perRunLegSpecs.push(specs);
            }

            const slotRes = proposeUniformFlightLineSlotSchedule({
              state: workingState,
              catalog,
              aircraftRef: { aircraftId: assignedAc.id },
              existingAircraftId: assignedAc.id,
              aircraftType: acType,
              baseAirport,
              flightLineId: String(fl.id),
              activeWeekdays: fl.activeWeekdays,
              repeatsPerDay: nextRepeats,
              perRunLegSpecs,
              desiredLocalDepartureMinute: chooseDesiredLocalDepartureAnchor(
                nextRepeats,
                singleRunCycle,
                0,
              ),
              maxShiftMinutes: 120,
              nextBoundaryMinute,
            });

            if (slotRes) {
              const effMin = isRealtime
                ? nextBoundaryNum
                : Math.max(
                    nextBoundaryNum,
                    Number(
                      computeEarliestUnfrozenTransitionMinute({
                        state: workingState,
                        aircraftId: assignedAc.id,
                        nextBoundaryMinute,
                        catalog,
                        proposedRotations: slotRes.rotations,
                      }).earliestEffectiveMinute,
                    ),
                  );
              const candId = `scale:up:${fl.id}:r${String(nextRepeats)}:rnd${String(roundIndex)}`;
              scheduleScaleDrafts.push({
                candidateId: candId,
                kind: 'schedule_addition',
                description: `Increase daily shuttle runs on ${fl.id} from ${String(curRepeats)}x to ${String(nextRepeats)}x/day`,
                batch: makeBatchFromCommands({
                  batchIdRaw: `b:${airlineId}:${timeTag}:r${String(roundIndex)}:up:${fl.id}`,
                  worldId: workingState.worldId,
                  airlineId,
                  expectedVersion: workingState.currentVersion,
                  commands: [
                    ...addSvcCmds,
                    {
                      kind: 'UpsertFlightLine',
                      flightLine: {
                        id: fl.id,
                        flightNumberPrefix: fl.flightNumberPrefix,
                        legFlightNumbers: nextFlightNums,
                        baseId: fl.baseId,
                        stopAirportIds: [...fl.stopAirportIds],
                        aircraftTypeId: fl.aircraftTypeId,
                        timeReference: 'base_local',
                        departureMinute: slotRes.localDepartureMinute,
                        legDwellMinutes: nextDwells,
                        repeatsPerDay: nextRepeats,
                        activeWeekdays: [...fl.activeWeekdays],
                        legServiceIds: nextSvcIds,
                        throughDraftFares: [],
                      },
                    },
                    {
                      kind: 'SetAircraftSchedule',
                      aircraft: { aircraftId: assignedAc.id },
                      revision: {
                        revisionId: asRevisionId(
                          compactIdSlug(`rev:up:${fl.id}:${String(effMin)}`, 56),
                        ),
                        effectiveFromMinute: effMin,
                        rotations: [...slotRes.rotations],
                      },
                    },
                  ],
                }),
                topology: 'out_and_back',
                touchedOdMarkets: sortedLineOds,
                effectiveFromMinute: effMin,
              });
            }
          }
        } else if (overallLfBps < 4_800 && fl.activeWeekdays.length > 3) {
          // Weekday trim (`7 -> 5` or `5 -> 3` days) without orphaning services
          const reducedDays =
            fl.activeWeekdays.length >= 6 ? [0, 1, 2, 3, 4] : [0, 2, 4];
          const perRunLegSpecs: ProposedPhysicalLegSpec[][] = [];
          for (let r = 0; r < curRepeats; r += 1) {
            const specs: ProposedPhysicalLegSpec[] = [];
            for (let l = 0; l < legsPerRun; l += 1) {
              const pair = legPairs[l];
              const svcId = fl.legServiceIds[r * legsPerRun + l] ?? fl.legServiceIds[l];
              if (!pair || !svcId) break;
              specs.push({
                serviceId: svcId,
                originId: pair[0],
                destinationId: pair[1],
                blockMinutes: blockPerLeg[l] ?? 60,
                dwellAfterArrivalMinutes:
                  fl.legDwellMinutes[r * legsPerRun + l] ?? dwellPerLeg[l] ?? 45,
              });
            }
            perRunLegSpecs.push(specs);
          }

          if (perRunLegSpecs.every((s) => s.length === legsPerRun)) {
            const slotRes = proposeUniformFlightLineSlotSchedule({
              state: workingState,
              catalog,
              aircraftRef: { aircraftId: assignedAc.id },
              existingAircraftId: assignedAc.id,
              aircraftType: acType,
              baseAirport,
              flightLineId: String(fl.id),
              activeWeekdays: reducedDays,
              repeatsPerDay: curRepeats,
              perRunLegSpecs,
              desiredLocalDepartureMinute: fl.departureMinute,
              maxShiftMinutes: 30,
              nextBoundaryMinute,
            });
            if (slotRes) {
              const effMin = isRealtime
                ? nextBoundaryNum
                : Math.max(
                    nextBoundaryNum,
                    Number(
                      computeEarliestUnfrozenTransitionMinute({
                        state: workingState,
                        aircraftId: assignedAc.id,
                        nextBoundaryMinute,
                        catalog,
                        proposedRotations: slotRes.rotations,
                      }).earliestEffectiveMinute,
                    ),
                  );
              const candId = `scale:down:${fl.id}:d${String(reducedDays.length)}:rnd${String(roundIndex)}`;
              scheduleScaleDrafts.push({
                candidateId: candId,
                kind: 'schedule_removal',
                description: `Trim active weekdays on ${fl.id} to ${String(reducedDays.length)} days/week`,
                batch: makeBatchFromCommands({
                  batchIdRaw: `b:${airlineId}:${timeTag}:r${String(roundIndex)}:trim:${fl.id}`,
                  worldId: workingState.worldId,
                  airlineId,
                  expectedVersion: workingState.currentVersion,
                  commands: [
                    {
                      kind: 'UpsertFlightLine',
                      flightLine: {
                        id: fl.id,
                        flightNumberPrefix: fl.flightNumberPrefix,
                        legFlightNumbers: [...fl.legFlightNumbers],
                        baseId: fl.baseId,
                        stopAirportIds: [...fl.stopAirportIds],
                        aircraftTypeId: fl.aircraftTypeId,
                        timeReference: 'base_local',
                        departureMinute: slotRes.localDepartureMinute,
                        legDwellMinutes: [...fl.legDwellMinutes],
                        ...(curRepeats > 1 ? { repeatsPerDay: curRepeats } : {}),
                        activeWeekdays: reducedDays,
                        legServiceIds: [...fl.legServiceIds],
                        throughDraftFares: fl.throughDraftFares.map((td) => ({
                          chainKey: td.chainKey,
                          throughServiceId: td.throughServiceId,
                          legServiceIds: [...td.legServiceIds],
                          fareCents: td.fareCents,
                          ...(td.cabinFaresCents
                            ? {
                                cabinFaresCents: toNumberCabinFares(
                                  td.cabinFaresCents,
                                  td.fareCents,
                                ),
                              }
                            : {}),
                          enabled: td.enabled,
                        })),
                      },
                    },
                    {
                      kind: 'SetAircraftSchedule',
                      aircraft: { aircraftId: assignedAc.id },
                      revision: {
                        revisionId: asRevisionId(
                          compactIdSlug(`rev:trm:${fl.id}:${String(effMin)}`, 56),
                        ),
                        effectiveFromMinute: effMin,
                        rotations: [...slotRes.rotations],
                      },
                    },
                  ],
                }),
                topology: 'out_and_back',
                touchedOdMarkets: sortedLineOds,
                effectiveFromMinute: effMin,
              });
            }
          }
        }
      }
    }
  }

  // Also retire any orphan active services (defensive invariant hygiene)
  for (const svcId of Object.keys(workingState.services).sort(compareCodepoint)) {
    const svc = workingState.services[svcId];
    if (
      !svc ||
      svc.airlineId !== airlineId ||
      svc.lifecycle !== 'active' ||
      svc.discontinueEffectiveMinute !== null ||
      flOwnedServiceSet.has(svc.id)
    ) {
      continue;
    }
    const referencedByAnyTail = allOwnActiveFleet.some((ac) =>
      getOrderedAircraftRevisions(workingState.schedules[ac.id]).some((rev) =>
        rev.rotations.some((rot) => rot.legs.some((leg) => leg.serviceId === svc.id)),
      ),
    );
    if (!referencedByAnyTail) {
      const dependentThroughCmds: Command[] = [];
      for (const ts of Object.values(workingState.throughServices)) {
        if (
          ts.airlineId === airlineId &&
          ts.lifecycle === 'active' &&
          ts.discontinueEffectiveMinute === null &&
          !flOwnedThroughSet.has(ts.id) &&
          ts.legServiceIds.includes(svc.id)
        ) {
          dependentThroughCmds.push({
            kind: 'CancelThroughService',
            throughServiceId: ts.id,
            effectiveFromMinute: nextBoundaryNum,
          });
        }
      }
      teardownAndDownsizeDrafts.push({
        candidateId: `exit:orphan:${svc.id}:r${String(roundIndex)}`,
        kind: 'route_exit',
        description: `Cancel unreferenced orphan service ${svc.id}`,
        batch: makeBatchFromCommands({
          batchIdRaw: `b:${airlineId}:${timeTag}:r${String(roundIndex)}:corph:${svc.id}`,
          worldId: workingState.worldId,
          airlineId,
          expectedVersion: workingState.currentVersion,
          commands: [
            ...dependentThroughCmds,
            {
              kind: 'CancelService',
              serviceId: svc.id,
              effectiveFromMinute: nextBoundaryNum,
            },
          ],
        }),
        touchedOdMarkets: [`${svc.originId}:${svc.destinationId}`],
        effectiveFromMinute: nextBoundaryNum,
      });
    }
  }

  // -------------------------------------------------------------------------
  // 3. Reassign Unassigned Spare Base Tails to New Symmetric Flight Lines (`schedule_addition`)
  // -------------------------------------------------------------------------
  if (!isDistressed && spareBaseTails.length > 0) {
    for (const spareAc of spareBaseTails.slice(0, 2)) {
      const acType = catalog.aircraftTypes.get(spareAc.typeId);
      const baseAirport = catalog.airports.get(spareAc.maintenanceBaseId);
      const profile = baseProfiles.get(spareAc.maintenanceBaseId);
      if (!acType || !baseAirport || !profile) continue;
      if (validateAirportAircraftCompatibility(baseAirport, acType) !== null) continue;

      for (const dest of profile.rankedDestinations.slice(0, 3)) {
        const destApt = catalog.airports.get(dest.airportId);
        if (!destApt || isAircraftHighPlateauUncertifiedForAirport(destApt, acType)) continue;
        const stopChain: readonly AirportId[] = [baseAirport.id, dest.airportId];
        const legPairs = expandStopChainLegPairs(stopChain);
        const baseDwell = Math.ceil((acType.turnaroundMinutes + 15) / 5) * 5;
        const singleCycle =
          legPairs.reduce(
            (acc, [o, d]) => acc + computeLegBlockMinutes(catalog.getPairDistanceMeters(o, d), acType.cruiseKmh),
            0,
          ) +
          2 * baseDwell;
        if (singleCycle > 2_880) continue;

        const weekdays = singleCycle > 1_440 ? [0, 2, 4] : [0, 1, 2, 3, 4, 5, 6];
        const maxRuns =
          singleCycle <= 720
            ? Math.min(6, computeMaxRepeatsPerDay(singleCycle), Math.floor(1_260 / singleCycle))
            : 1;
        const dirDem = Number(divRoundHalfAwayFromZero(dest.underservedDemand, 2n));
        const runs = Math.max(
          1,
          Math.min(maxRuns, Math.round(dirDem / Math.max(1, weekdays.length * acType.economySeats * 0.85))),
        );

        const cabinFaresByLeg = legPairs.map(([o, d]) =>
          computeInitialCabinFaresCents({
            catalog,
            originId: o,
            destinationId: d,
            policy: currentPolicy,
            premiumnessReputationBps: premBps,
            satisfactionReputationBps: satBps,
            publicCompetitorMinCabinFares: minRivalCabinFaresByOd.get(`${o}:${d}`),
          }),
        );
        const targetCabin = hasRealAircraftPhysics(acType)
          ? solveOptimalCabinConfigForCorridor({
              catalog,
              aircraftType: acType,
              legPairs,
              weeklyFrequenciesPerLeg: weekdays.length * runs,
              underservedBiDemand: dest.underservedDemand,
              policy: currentPolicy,
              premiumnessReputationBps: premBps,
              satisfactionReputationBps: satBps,
              maintMultiplierBps: commonality.maintCommonalityMultiplierBps,
              crewMultiplierBps: commonality.crewCommonalityMultiplierBps,
              cabinFaresByLeg,
            })
          : isCabinConfigFeasibleForLegs({
                catalog,
                aircraftType: acType,
                cabinConfig: undefined,
                legPairs,
              })
            ? undefined
            : null;
        if (targetCabin === null || (hasRealAircraftPhysics(acType) && !targetCabin)) continue;

        const effMin = isRealtime
          ? nextBoundaryNum
          : Math.max(
              nextBoundaryNum,
              Number(
                computeEarliestUnfrozenTransitionMinute({
                  state: workingState,
                  aircraftId: spareAc.id,
                  nextBoundaryMinute,
                  catalog,
                  proposedRotations: [],
                }).earliestEffectiveMinute,
              ),
            );

        const lineNo = nextLineNumber;
        nextLineNumber += 1;
        const compiled = compileNewSymmetricFlightLineCommands({
          state: workingState,
          catalog,
          airlineId,
          airlineTag,
          flightPrefix,
          lineNumber: lineNo,
          baseAirport,
          stopAirportIds: stopChain,
          aircraftType: acType,
          aircraftRef: { aircraftId: spareAc.id },
          existingAircraft: spareAc,
          targetCabinConfig: targetCabin ?? undefined,
          repeatsPerDay: runs,
          activeWeekdays: weekdays,
          legDwellMinutesPerRun: [baseDwell, baseDwell],
          policy: currentPolicy,
          premiumnessReputationBps: premBps,
          satisfactionReputationBps: satBps,
          minRivalCabinFaresByOd,
          nextBoundaryMinute,
          effectiveFromMinute: effMin,
          anchorVariantIndex: 0,
        });
        if (compiled) {
          scheduleScaleDrafts.push({
            candidateId: `spare:assign:${spareAc.id}:${dest.airportId}:r${String(roundIndex)}`,
            kind: 'schedule_addition',
            description: `Assign spare aircraft ${spareAc.id} to symmetric shuttle ${baseAirport.iataCode}-${destApt.iataCode} (${String(runs)}x/day)`,
            batch: makeBatchFromCommands({
              batchIdRaw: `b:${airlineId}:${timeTag}:r${String(roundIndex)}:sp:${spareAc.id}:${dest.airportId}`,
              worldId: workingState.worldId,
              airlineId,
              expectedVersion: workingState.currentVersion,
              commands: compiled.commands,
            }),
            topology: 'out_and_back',
            touchedOdMarkets: compiled.touchedOdMarkets,
            effectiveFromMinute: effMin,
          });
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // 4. Atomic Symmetric Flight-Line Investment Plans (`2`-Stop Multi-Run Shuttles & `3`-Stop Through-Lines)
  // -------------------------------------------------------------------------
  if (!isDistressed && maxDiscretionarySpendCents > 0n) {
    // At initial seeding (`0` fleet, cooldown ready), bundle the optimal starter policy atomically!
    const starterBundledPolicy =
      allOwnActiveFleet.length === 0 &&
      policyCooldownReady &&
      topPolicies[0] !== undefined &&
      !areAirlinePoliciesEqual(topPolicies[0], currentPolicy)
        ? topPolicies[0]
        : undefined;
    const effectiveEvalPolicy = starterBundledPolicy ?? currentPolicy;

    for (const baseId of orderedBases) {
      const baseAirport = catalog.airports.get(baseId);
      const profile = baseProfiles.get(baseId);
      if (!baseAirport || !profile) continue;

      // (4a) 2-Stop Symmetric Multi-Run Shuttles `[Base, Dest]` (`repeatsPerDay = 1..6`)
      const topTwoStops = profile.rankedDestinations.slice(
        0,
        Math.min(profile.rankedDestinations.length, Math.max(3, budget.maxMarketDestinations)),
      );

      for (let dIdx = 0; dIdx < topTwoStops.length; dIdx += 1) {
        const dest = topTwoStops[dIdx];
        if (!dest) continue;
        const stopChain: readonly AirportId[] = [baseId, dest.airportId];

        const rankedModels = rankCommonalityAwareAircraftForCorridor({
          state: workingState,
          airlineId,
          catalog,
          baseId,
          stopAirportIds: stopChain,
          underservedBiDemand: dest.underservedDemand,
          fleetCostBase,
          maxPurchasePriceCents: maxDiscretionarySpendCents,
          policyOverride: effectiveEvalPolicy,
        });

        const modelsToTry = rankedModels.slice(0, dIdx === 0 ? 2 : 1);
        for (let mIdx = 0; mIdx < modelsToTry.length; mIdx += 1) {
          const modelChoice = modelsToTry[mIdx];
          if (!modelChoice) continue;

          const cabinAndRunVariants: {
            readonly cabin: AircraftCabinConfig | undefined;
            readonly repeats: number;
          }[] = [
            {
              cabin: modelChoice.optimalCabinConfig,
              repeats: modelChoice.recommendedRepeatsPerDay,
            },
          ];
          if (dIdx < 2 && mIdx < 2 && hasRealAircraftPhysics(modelChoice.aircraftType)) {
            const presets = generateCandidateCabinPresets(modelChoice.aircraftType);
            const legPairs = expandStopChainLegPairs(stopChain);
            const targetAltKind =
              dest.haulBucket === 'short'
                ? 'high_density_slimline'
                : dest.haulBucket === 'long'
                  ? 'trunk_three_class_lie_flat'
                  : 'regional_two_class';
            const altPreset =
              presets.find((p) => p.kind === targetAltKind) ??
              presets.find((p) => p.kind === 'flagship_four_class');
            if (
              altPreset &&
              shouldEmitCabinReconfiguration(
                modelChoice.aircraftType,
                altPreset.cabinConfig,
                modelChoice.optimalCabinConfig,
              ) &&
              isCabinConfigFeasibleForLegs({
                catalog,
                aircraftType: modelChoice.aircraftType,
                cabinConfig: altPreset.cabinConfig,
                legPairs,
              })
            ) {
              cabinAndRunVariants.push({
                cabin: altPreset.cabinConfig,
                repeats: modelChoice.recommendedRepeatsPerDay,
              });
              if (
                altPreset.kind === 'high_density_slimline' &&
                modelChoice.recommendedRepeatsPerDay >= 2
              ) {
                cabinAndRunVariants.push({
                  cabin: altPreset.cabinConfig,
                  repeats: modelChoice.recommendedRepeatsPerDay - 1,
                });
              }
            }
          }

          for (let cVarIdx = 0; cVarIdx < cabinAndRunVariants.length; cVarIdx += 1) {
            const variantSpec = cabinAndRunVariants[cVarIdx];
            if (!variantSpec) continue;
            const chosenCabin = variantSpec.cabin;
            const chosenRepeats = variantSpec.repeats;
            const refitCost =
              chosenCabin &&
              hasRealAircraftPhysics(modelChoice.aircraftType) &&
              shouldEmitCabinReconfiguration(modelChoice.aircraftType, chosenCabin, undefined)
                ? computeCabinRefitCostCents(
                    getDefaultAircraftCabinConfig(modelChoice.aircraftType),
                    chosenCabin,
                    modelChoice.aircraftType,
                  )
                : 0n;
            if (
              BigInt(modelChoice.aircraftType.purchasePriceCents) + refitCost >
              maxDiscretionarySpendCents
            ) {
              continue;
            }

            const lineNo = nextLineNumber;
            nextLineNumber += 1;
            const batchRef = `buy_${airlineTag.toLowerCase()}_${String(lineNo)}`;
            const compiled = compileNewSymmetricFlightLineCommands({
              state: workingState,
              catalog,
              airlineId,
              airlineTag,
              flightPrefix,
              lineNumber: lineNo,
              baseAirport,
              stopAirportIds: stopChain,
              aircraftType: modelChoice.aircraftType,
              aircraftRef: { batchRef },
              targetCabinConfig: chosenCabin,
              repeatsPerDay: chosenRepeats,
              activeWeekdays: modelChoice.recommendedWeekdays,
              legDwellMinutesPerRun: modelChoice.legDwellMinutesPerRun,
              policy: effectiveEvalPolicy,
              premiumnessReputationBps: premBps,
              satisfactionReputationBps: satBps,
              minRivalCabinFaresByOd,
              nextBoundaryMinute,
              effectiveFromMinute: nextBoundaryNum,
              anchorVariantIndex: dIdx + mIdx,
              ...(starterBundledPolicy ? { prependPolicyCommand: starterBundledPolicy } : {}),
              buyAircraftBatchRef: batchRef,
            });

            if (compiled) {
              const destApt = catalog.airports.get(dest.airportId);
              const candId = `inv:fl2:${baseId}:${dest.airportId}:${modelChoice.aircraftType.id}:v${String(cVarIdx)}:r${String(roundIndex)}`;
              investmentDrafts.push({
                candidateId: candId,
                kind: 'atomic_investment_plan',
                description: `Buy ${modelChoice.aircraftType.id} at ${baseAirport.iataCode} for symmetric shuttle ${baseAirport.iataCode}-${destApt?.iataCode ?? dest.airportId} (${String(chosenRepeats)}x/day)`,
                batch: makeBatchFromCommands({
                  batchIdRaw: `b:${airlineId}:${timeTag}:r${String(roundIndex)}:fl2:${String(lineNo)}`,
                  worldId: workingState.worldId,
                  airlineId,
                  expectedVersion: workingState.currentVersion,
                  commands: compiled.commands,
                }),
                topology: 'out_and_back',
                touchedOdMarkets: compiled.touchedOdMarkets,
                effectiveFromMinute: nextBoundaryNum,
              });
            }
          }
        }
      }

      // (4b) Selective 3-Stop Symmetric Through-Lines `[Base, Mid, End]` (`Base -> Mid -> End -> Mid -> Base`)
      const topThreeStops = profile.rankedThreeStopCorridors.slice(
        0,
        Math.min(profile.rankedThreeStopCorridors.length, Math.max(1, budget.maxTrianglePairs)),
      );

      for (let tIdx = 0; tIdx < topThreeStops.length; tIdx += 1) {
        const three = topThreeStops[tIdx];
        if (!three) continue;
        const stopChain: readonly AirportId[] = [baseId, three.midAirportId, three.endAirportId];

        const rankedModels = rankCommonalityAwareAircraftForCorridor({
          state: workingState,
          airlineId,
          catalog,
          baseId,
          stopAirportIds: stopChain,
          underservedBiDemand: three.combinedUnderservedDemand,
          fleetCostBase,
          maxPurchasePriceCents: maxDiscretionarySpendCents,
          policyOverride: effectiveEvalPolicy,
        });

        const bestModel = rankedModels[0];
        if (!bestModel) continue;

        const refitCost =
          bestModel.optimalCabinConfig &&
          hasRealAircraftPhysics(bestModel.aircraftType) &&
          shouldEmitCabinReconfiguration(
            bestModel.aircraftType,
            bestModel.optimalCabinConfig,
            undefined,
          )
            ? computeCabinRefitCostCents(
                getDefaultAircraftCabinConfig(bestModel.aircraftType),
                bestModel.optimalCabinConfig,
                bestModel.aircraftType,
              )
            : 0n;
        if (
          BigInt(bestModel.aircraftType.purchasePriceCents) + refitCost >
          maxDiscretionarySpendCents
        ) {
          continue;
        }

        const lineNo = nextLineNumber;
        nextLineNumber += 1;
        const batchRef = `buy_${airlineTag.toLowerCase()}_${String(lineNo)}`;
        const compiled = compileNewSymmetricFlightLineCommands({
          state: workingState,
          catalog,
          airlineId,
          airlineTag,
          flightPrefix,
          lineNumber: lineNo,
          baseAirport,
          stopAirportIds: stopChain,
          aircraftType: bestModel.aircraftType,
          aircraftRef: { batchRef },
          targetCabinConfig: bestModel.optimalCabinConfig,
          repeatsPerDay: 1,
          activeWeekdays: bestModel.recommendedWeekdays,
          legDwellMinutesPerRun: bestModel.legDwellMinutesPerRun,
          policy: effectiveEvalPolicy,
          premiumnessReputationBps: premBps,
          satisfactionReputationBps: satBps,
          minRivalCabinFaresByOd,
          nextBoundaryMinute,
          effectiveFromMinute: nextBoundaryNum,
          anchorVariantIndex: tIdx,
          ...(starterBundledPolicy ? { prependPolicyCommand: starterBundledPolicy } : {}),
          buyAircraftBatchRef: batchRef,
        });

        if (compiled) {
          const midApt = catalog.airports.get(three.midAirportId);
          const endApt = catalog.airports.get(three.endAirportId);
          const candId = `inv:fl3:${baseId}:${three.midAirportId}:${three.endAirportId}:${bestModel.aircraftType.id}:r${String(roundIndex)}`;
          investmentDrafts.push({
            candidateId: candId,
            kind: 'atomic_investment_plan',
            description: `Buy ${bestModel.aircraftType.id} at ${baseAirport.iataCode} for 3-stop symmetric through-line ${baseAirport.iataCode}-${midApt?.iataCode ?? three.midAirportId}-${endApt?.iataCode ?? three.endAirportId}`,
            batch: makeBatchFromCommands({
              batchIdRaw: `b:${airlineId}:${timeTag}:r${String(roundIndex)}:fl3:${String(lineNo)}`,
              worldId: workingState.worldId,
              airlineId,
              expectedVersion: workingState.currentVersion,
              commands: compiled.commands,
            }),
            topology: 'hub_wave',
            touchedOdMarkets: compiled.touchedOdMarkets,
            effectiveFromMinute: nextBoundaryNum,
          });
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // 5. Autonomous High-Plateau-Safe Secondary-Base Expansion (`EstablishBase` + Symmetric Flight Line)
  // -------------------------------------------------------------------------
  const baseEstablishmentFee =
    workingState.settings.baseEstablishmentCostCents ?? DEFAULT_BASE_ESTABLISHMENT_COST_CENTS;
  const lastBaseWeek = inferLastBaseEstablishmentWeek({ state: workingState, airlineId });
  const baseCooldownReady =
    lastBaseWeek === null || weekIndex - lastBaseWeek >= personality.baseExpansionCooldownWeeks;

  if (
    workingState.settings.allowAiBaseExpansion === true &&
    !isDistressed &&
    !params.baseExpandedThisWeek &&
    allOwnActiveFleet.length >= 2 &&
    orderedBases.length < personality.maxOperatingBases &&
    baseCooldownReady &&
    maxDiscretionarySpendCents > baseEstablishmentFee
  ) {
    const remainingForBaseAc = maxDiscretionarySpendCents - baseEstablishmentFee;
    const candidateHubs = catalog.sortedAirports
      .filter((apt) => {
        if (operatingBaseSet.has(apt.id) || params.excludedAirportIds?.has(apt.id)) return false;
        if (
          apt.runwayCount <= 0 ||
          apt.movementsPerHour < 16 ||
          apt.movementsPer15Minutes < 4 ||
          apt.longestRunwayMeters < 2_200 ||
          apt.populationCatchment <= 0
        ) {
          return false;
        }
        for (const existingBase of orderedBases) {
          if (catalog.getPairDistanceMeters(existingBase, apt.id) < 400_000) {
            return false;
          }
        }
        // If High-Plateau (>= 2,438m), verify at least 1 affordable highPlateauCertified model exists!
        if (isHighPlateauAirport(apt)) {
          let anyCertified = false;
          for (const acType of catalog.aircraftTypes.values()) {
            if (
              acType.inProduction !== false &&
              (!hasRealAircraftPhysics(acType) || acType.highPlateauCertified === true) &&
              BigInt(acType.purchasePriceCents) <= remainingForBaseAc &&
              validateAirportAircraftCompatibility(apt, acType) === null
            ) {
              anyCertified = true;
              break;
            }
          }
          if (!anyCertified) return false;
        }
        return true;
      })
      .sort((a, b) => {
        const scoreA = BigInt(a.populationCatchment) * BigInt(a.incomeIndexBps);
        const scoreB = BigInt(b.populationCatchment) * BigInt(b.incomeIndexBps);
        if (scoreA !== scoreB) return scoreA > scoreB ? -1 : 1;
        return compareCodepoint(a.id, b.id);
      })
      .slice(0, 2);

    for (const newBaseApt of candidateHubs) {
      const newProf = analyzeBaseMarketProfile({
        baseId: newBaseApt.id,
        catalog,
        rulesVersion: workingState.rulesVersion,
        publicSeatsByOd,
        ...(params.excludedAirportIds ? { excludedAirportIds: params.excludedAirportIds } : {}),
        maxDestinations: 3,
        maxThreeStopCorridors: 0,
      });
      const firstDest = newProf?.rankedDestinations[0];
      if (!firstDest) continue;

      const stopChain: readonly AirportId[] = [newBaseApt.id, firstDest.airportId];
      const rankedModels = rankCommonalityAwareAircraftForCorridor({
        state: workingState,
        airlineId,
        catalog,
        baseId: newBaseApt.id,
        stopAirportIds: stopChain,
        underservedBiDemand: firstDest.underservedDemand,
        fleetCostBase,
        maxPurchasePriceCents: remainingForBaseAc,
        policyOverride: currentPolicy,
      });
      const bestModel = rankedModels[0];
      if (!bestModel) continue;

      const refitCost =
        bestModel.optimalCabinConfig &&
        hasRealAircraftPhysics(bestModel.aircraftType) &&
        shouldEmitCabinReconfiguration(
          bestModel.aircraftType,
          bestModel.optimalCabinConfig,
          undefined,
        )
          ? computeCabinRefitCostCents(
              getDefaultAircraftCabinConfig(bestModel.aircraftType),
              bestModel.optimalCabinConfig,
              bestModel.aircraftType,
            )
          : 0n;
      if (BigInt(bestModel.aircraftType.purchasePriceCents) + refitCost > remainingForBaseAc) {
        continue;
      }

      const lineNo = nextLineNumber;
      nextLineNumber += 1;
      const batchRef = `buy_${airlineTag.toLowerCase()}_${String(lineNo)}`;
      const compiled = compileNewSymmetricFlightLineCommands({
        state: workingState,
        catalog,
        airlineId,
        airlineTag,
        flightPrefix,
        lineNumber: lineNo,
        baseAirport: newBaseApt,
        stopAirportIds: stopChain,
        aircraftType: bestModel.aircraftType,
        aircraftRef: { batchRef },
        targetCabinConfig: bestModel.optimalCabinConfig,
        repeatsPerDay: bestModel.recommendedRepeatsPerDay,
        activeWeekdays: bestModel.recommendedWeekdays,
        legDwellMinutesPerRun: bestModel.legDwellMinutesPerRun,
        policy: currentPolicy,
        premiumnessReputationBps: premBps,
        satisfactionReputationBps: satBps,
        minRivalCabinFaresByOd,
        nextBoundaryMinute,
        effectiveFromMinute: nextBoundaryNum,
        anchorVariantIndex: 0,
        prependEstablishBaseId: newBaseApt.id,
        buyAircraftBatchRef: batchRef,
      });

      if (compiled) {
        const destApt = catalog.airports.get(firstDest.airportId);
        baseExpansionDrafts.push({
          candidateId: `base:exp:${newBaseApt.id}:${firstDest.airportId}:${bestModel.aircraftType.id}:r${String(roundIndex)}`,
          kind: 'base_expansion',
          description: `Establish secondary base ${newBaseApt.iataCode} and launch shuttle ${newBaseApt.iataCode}-${destApt?.iataCode ?? firstDest.airportId}`,
          batch: makeBatchFromCommands({
            batchIdRaw: `b:${airlineId}:${timeTag}:r${String(roundIndex)}:base:${newBaseApt.id}`,
            worldId: workingState.worldId,
            airlineId,
            expectedVersion: workingState.currentVersion,
            commands: compiled.commands,
          }),
          topology: 'out_and_back',
          touchedOdMarkets: compiled.touchedOdMarkets,
          effectiveFromMinute: nextBoundaryNum,
        });
      }
    }
  }

  // -------------------------------------------------------------------------
  // 6. Bilateral Partnership Diplomacy (`OfferPartnership` / `AcceptPartnership` / `EndPartnership`)
  // -------------------------------------------------------------------------
  const partnerCap = computeEffectivePartnerCap(workingState);
  const ownPartnerSlotCount = countActivePartnershipsForAirline(
    workingState,
    airlineId,
    nextBoundaryMinute,
  );

  if (!isDistressed && ownPartnerSlotCount < partnerCap && snapshot.self.ownIncomingPendingOffers.length > 0) {
    for (const offer of snapshot.self.ownIncomingPendingOffers) {
      const proposer = workingState.airlines[offer.fromAirlineId];
      if (!proposer || proposer.status === 'bankrupt') continue;
      if (
        countActivePartnershipsForAirline(workingState, proposer.id, nextBoundaryMinute) >=
        partnerCap
      ) {
        continue;
      }
      const synergy = evaluateBilateralPartnershipSynergy({
        state: workingState,
        catalog,
        actorAirlineId: airlineId,
        partnerAirlineId: proposer.id,
        atMinute: nextBoundaryMinute,
      });
      if (!synergy.mutuallyBeneficial) continue;
      partnershipDrafts.push({
        candidateId: `partner:accept:${offer.id}:r${String(roundIndex)}`,
        kind: 'partnership_accept',
        description: `Accept bilateral partnership offer ${offer.id} from ${proposer.id}`,
        batch: makeBatchFromCommands({
          batchIdRaw: `b:${airlineId}:${timeTag}:r${String(roundIndex)}:pacc:${offer.id}`,
          worldId: workingState.worldId,
          airlineId,
          expectedVersion: workingState.currentVersion,
          commands: [{ kind: 'AcceptPartnership', offerId: offer.id }],
        }),
        touchedOdMarkets: [],
        effectiveFromMinute: nextBoundaryNum,
        partnershipSynergy: synergy,
      });
    }
  }

  if (
    !isDistressed &&
    ownPartnerSlotCount < partnerCap &&
    allOwnActiveFleet.length > 0 &&
    snapshot.self.ownOutgoingPendingOffers.length === 0
  ) {
    const pendingPairs = new Set<string>();
    for (const o of [
      ...snapshot.self.ownIncomingPendingOffers,
      ...snapshot.self.ownOutgoingPendingOffers,
    ]) {
      const [a, b] = canonicalizeAirlinePair(o.fromAirlineId, o.toAirlineId);
      pendingPairs.add(`${a}:${b}`);
    }

    const scoredPartners: { partnerId: AirlineId; synergy: BilateralPartnershipSynergyReport }[] = [];
    for (const other of snapshot.publicMarket.airlines) {
      if (other.id === airlineId || other.status === 'bankrupt' || other.activeServiceCount === 0) {
        continue;
      }
      const [pa, pb] = canonicalizeAirlinePair(airlineId, other.id);
      if (pendingPairs.has(`${pa}:${pb}`)) continue;
      if (areAirlinesPartnersAt(workingState, airlineId, other.id, nextBoundaryMinute)) continue;
      if (
        countActivePartnershipsForAirline(workingState, other.id, nextBoundaryMinute) >= partnerCap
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
        scoredPartners.push({ partnerId: other.id, synergy });
      }
    }

    scoredPartners.sort((a, b) => {
      const sumA =
        a.synergy.actorNetWeeklyProfitDeltaCents + a.synergy.partnerNetWeeklyProfitDeltaCents;
      const sumB =
        b.synergy.actorNetWeeklyProfitDeltaCents + b.synergy.partnerNetWeeklyProfitDeltaCents;
      if (sumA !== sumB) return sumA > sumB ? -1 : 1;
      return compareCodepoint(a.partnerId, b.partnerId);
    });

    const topPartner = scoredPartners[0];
    if (topPartner) {
      partnershipDrafts.push({
        candidateId: `partner:offer:${topPartner.partnerId}:r${String(roundIndex)}`,
        kind: 'partnership_offer',
        description: `Offer mutual bilateral partnership to ${topPartner.partnerId}`,
        batch: makeBatchFromCommands({
          batchIdRaw: `b:${airlineId}:${timeTag}:r${String(roundIndex)}:poff:${topPartner.partnerId}`,
          worldId: workingState.worldId,
          airlineId,
          expectedVersion: workingState.currentVersion,
          commands: [{ kind: 'OfferPartnership', partnerAirlineId: topPartner.partnerId }],
        }),
        touchedOdMarkets: [],
        effectiveFromMinute: nextBoundaryNum,
        partnershipSynergy: topPartner.synergy,
      });
    }
  }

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
      partnershipDrafts.push({
        candidateId: `partner:end:${partnerId}:r${String(roundIndex)}`,
        kind: 'partnership_end',
        description: `End low-synergy bilateral partnership with ${partnerId}`,
        batch: makeBatchFromCommands({
          batchIdRaw: `b:${airlineId}:${timeTag}:r${String(roundIndex)}:pend:${partnerId}`,
          worldId: workingState.worldId,
          airlineId,
          expectedVersion: workingState.currentVersion,
          commands: [{ kind: 'EndPartnership', partnerAirlineId: partnerId }],
        }),
        touchedOdMarkets: [],
        effectiveFromMinute: nextBoundaryNum,
        partnershipSynergy: synergy,
      });
    }
  }

  // -------------------------------------------------------------------------
  // 7. Balanced Quota Selection Within Difficulty Budget (capped <= 7 in realtime per ADR 0016 §2.7.3)
  // -------------------------------------------------------------------------
  const maxTotal = isRealtime
    ? Math.min(budget.maxEvaluatedCandidatesPerRound, 7)
    : budget.maxEvaluatedCandidatesPerRound;
  const selectedRaw: RawV1CandidateDraft[] = [];
  const seenIds = new Set<string>();

  const takeUpTo = (pool: readonly RawV1CandidateDraft[], limit: number): void => {
    let taken = 0;
    for (const item of pool) {
      if (taken >= limit || selectedRaw.length >= maxTotal) break;
      if (seenIds.has(item.candidateId)) continue;
      seenIds.add(item.candidateId);
      selectedRaw.push(item);
      taken += 1;
    }
  };

  if (allOwnActiveFleet.length === 0) {
    const twoStopInv = investmentDrafts.filter((c) => c.topology !== 'hub_wave');
    const threeStopInv = investmentDrafts.filter((c) => c.topology === 'hub_wave');
    takeUpTo(twoStopInv, Math.max(2, maxTotal - Math.min(2, threeStopInv.length)));
    takeUpTo(threeStopInv, maxTotal - selectedRaw.length);
    takeUpTo(twoStopInv, maxTotal - selectedRaw.length);
  } else if (isDistressed) {
    takeUpTo(teardownAndDownsizeDrafts, Math.ceil(maxTotal * 0.65));
    takeUpTo(fareAndRefitDrafts, Math.ceil(maxTotal * 0.25));
    takeUpTo(policyDrafts, 1);
    takeUpTo(scheduleScaleDrafts, maxTotal - selectedRaw.length);
  } else {
    takeUpTo(policyDrafts, Math.min(2, policyDrafts.length));
    takeUpTo(partnershipDrafts, Math.min(2, partnershipDrafts.length));
    takeUpTo(teardownAndDownsizeDrafts, Math.min(3, Math.max(1, Math.floor(maxTotal * 0.15))));
    takeUpTo(fareAndRefitDrafts, Math.max(2, Math.floor(maxTotal * 0.25)));
    takeUpTo(scheduleScaleDrafts, Math.max(2, Math.floor(maxTotal * 0.2)));
    takeUpTo(baseExpansionDrafts, Math.min(1, baseExpansionDrafts.length));

    const remBudget = Math.max(1, maxTotal - selectedRaw.length);
    const threeStopInv = investmentDrafts.filter((c) => c.topology === 'hub_wave');
    const twoStopInv = investmentDrafts.filter((c) => c.topology !== 'hub_wave');
    const threeQuota = Math.min(threeStopInv.length, Math.max(1, Math.floor(remBudget / 4)));
    takeUpTo(twoStopInv, Math.max(1, remBudget - threeQuota));
    takeUpTo(threeStopInv, threeQuota);

    // Fill any remaining evaluation slots
    takeUpTo(investmentDrafts, maxTotal - selectedRaw.length);
    takeUpTo(scheduleScaleDrafts, maxTotal - selectedRaw.length);
    takeUpTo(fareAndRefitDrafts, maxTotal - selectedRaw.length);
    takeUpTo(teardownAndDownsizeDrafts, maxTotal - selectedRaw.length);
  }

  const canonicalSorted = [...selectedRaw].sort((a, b) =>
    compareCodepoint(a.candidateId, b.candidateId),
  );

  return canonicalSorted.map((draft) => ({
    ...draft,
    tieBreakDraw: rng.nextUint32(),
  }));
}
