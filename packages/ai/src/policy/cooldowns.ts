import {
  MINUTES_PER_WEEK,
  compareCodepoint,
  computeCabinRefitCostCents,
  floorDiv,
  getDefaultAircraftCabinConfig,
  hasRealAircraftPhysics,
  type AircraftTypeFixture,
  type AirlineId,
  type CommandBatch,
} from '@airline-tycoon/shared';
import {
  DEFAULT_BASE_ESTABLISHMENT_COST_CENTS,
  canonicalizeAirlinePair,
  getAirlineOperatingBaseIds,
  getOrderedAircraftRevisions,
  type AirlineStatus,
  type CatalogIndex,
  type CommercialServiceState,
  type PartnershipState,
  type ThroughServiceState,
  type WorldState,
} from '@airline-tycoon/simulation';
import {
  DISCRETIONARY_CASH_RESERVE_WEEKS,
  ROUTE_REVERSAL_COOLDOWN_WEEKS,
} from './personalities.js';

export type AiPolicyRejectionCode =
  | 'INSUFFICIENT_CASH_RESERVE'
  | 'COOLDOWN_ROUTE_REVERSAL'
  | 'COOLDOWN_PARTNERSHIP_REVERSAL'
  | 'COOLDOWN_BASE_EXPANSION'
  | 'BASE_LIMIT_REACHED'
  | 'PARTNERSHIP_NO_MUTUAL_SYNERGY'
  | 'SCORE_BELOW_THRESHOLD'
  | 'ACTION_BUDGET_EXHAUSTED'
  | 'AIRLINE_BANKRUPT';

/** Minimum weeks before reversing a bilateral partnership creation or termination (prevents weekly oscillation). */
export const PARTNERSHIP_REVERSAL_COOLDOWN_WEEKS = 4;

export interface AiPartnershipCooldownMemory {
  /** Latest week index at which a bilateral partnership pair `A:B` became active. */
  readonly lastActivatedWeekByPair: Readonly<Record<string, number>>;
  /** Latest week index at which a bilateral partnership pair `A:B` was ended. */
  readonly lastEndedWeekByPair: Readonly<Record<string, number>>;
}

export const EMPTY_PARTNERSHIP_COOLDOWN_MEMORY: AiPartnershipCooldownMemory = {
  lastActivatedWeekByPair: {},
  lastEndedWeekByPair: {},
} as const;

export function makeCanonicalPartnerPairKey(a: AirlineId, b: AirlineId): string {
  const [first, second] = canonicalizeAirlinePair(a, b);
  return `${first}:${second}`;
}

/**
 * Deterministically infers bilateral partnership reversal cooldown memory strictly from
 * authoritative `WorldState.partnerships` (100% checkpoint- and chunk-size-invariant).
 */
export function inferPartnershipCooldownMemory(params: {
  readonly ownPartnerships: readonly PartnershipState[];
  readonly explicitMemory?: AiPartnershipCooldownMemory;
}): AiPartnershipCooldownMemory {
  const actMap = new Map<string, number>();
  const endMap = new Map<string, number>();

  if (params.explicitMemory) {
    for (const [k, wk] of Object.entries(params.explicitMemory.lastActivatedWeekByPair)) {
      if (Number.isSafeInteger(wk) && wk >= 0) actMap.set(k, wk);
    }
    for (const [k, wk] of Object.entries(params.explicitMemory.lastEndedWeekByPair)) {
      if (Number.isSafeInteger(wk) && wk >= 0) endMap.set(k, wk);
    }
  }

  for (const p of params.ownPartnerships) {
    const pairKey = makeCanonicalPartnerPairKey(p.airlineAId, p.airlineBId);
    const actWeek = floorDiv(Number(p.effectiveFromMinute), MINUTES_PER_WEEK);
    const prevAct = actMap.get(pairKey);
    if (prevAct === undefined || actWeek > prevAct) {
      actMap.set(pairKey, actWeek);
    }
    if (p.effectiveUntilMinute !== null) {
      const endWeek = floorDiv(Number(p.effectiveUntilMinute), MINUTES_PER_WEEK);
      const prevEnd = endMap.get(pairKey);
      if (prevEnd === undefined || endWeek > prevEnd) {
        endMap.set(pairKey, endWeek);
      }
    }
  }

  const sortedAct: Record<string, number> = {};
  for (const k of [...actMap.keys()].sort(compareCodepoint)) {
    const v = actMap.get(k);
    if (v !== undefined) sortedAct[k] = v;
  }
  const sortedEnd: Record<string, number> = {};
  for (const k of [...endMap.keys()].sort(compareCodepoint)) {
    const v = endMap.get(k);
    if (v !== undefined) sortedEnd[k] = v;
  }

  return {
    lastActivatedWeekByPair: sortedAct,
    lastEndedWeekByPair: sortedEnd,
  };
}

export interface PartnershipCooldownCheckResult {
  readonly allowed: boolean;
  readonly rejectionCode?: 'COOLDOWN_PARTNERSHIP_REVERSAL';
  readonly reason?: string;
  readonly blockedPairKey?: string;
  readonly elapsedWeeks?: number;
  readonly cooldownWeeks?: number;
}

/**
 * Prevents AI airlines from oscillating bilateral partnerships (offer/accept <-> end) within 4 weeks.
 */
export function checkPartnershipCooldown(params: {
  readonly beforeState: WorldState;
  readonly batch: CommandBatch;
  readonly airlineId: AirlineId;
  readonly currentWeekIndex: number;
  readonly partnershipCooldownMemory: AiPartnershipCooldownMemory;
  readonly cooldownWeeks?: number;
}): PartnershipCooldownCheckResult {
  const { beforeState, batch, airlineId, currentWeekIndex, partnershipCooldownMemory } = params;
  const cooldownWeeks = params.cooldownWeeks ?? PARTNERSHIP_REVERSAL_COOLDOWN_WEEKS;

  for (const env of batch.commands) {
    const cmd = env.command;
    if (cmd.kind === 'OfferPartnership') {
      const pairKey = makeCanonicalPartnerPairKey(airlineId, cmd.partnerAirlineId);
      const lastEnded = partnershipCooldownMemory.lastEndedWeekByPair[pairKey];
      if (lastEnded !== undefined && currentWeekIndex - lastEnded < cooldownWeeks) {
        return {
          allowed: false,
          rejectionCode: 'COOLDOWN_PARTNERSHIP_REVERSAL',
          reason: `Cannot offer partnership for "${pairKey}" within ${String(cooldownWeeks)}-week cooldown after end at week ${String(lastEnded)}`,
          blockedPairKey: pairKey,
          elapsedWeeks: currentWeekIndex - lastEnded,
          cooldownWeeks,
        };
      }
    } else if (cmd.kind === 'AcceptPartnership') {
      const offer = beforeState.partnershipOffers[cmd.offerId];
      if (offer) {
        const pairKey = makeCanonicalPartnerPairKey(offer.fromAirlineId, offer.toAirlineId);
        const lastEnded = partnershipCooldownMemory.lastEndedWeekByPair[pairKey];
        if (lastEnded !== undefined && currentWeekIndex - lastEnded < cooldownWeeks) {
          return {
            allowed: false,
            rejectionCode: 'COOLDOWN_PARTNERSHIP_REVERSAL',
            reason: `Cannot accept partnership for "${pairKey}" within ${String(cooldownWeeks)}-week cooldown after end at week ${String(lastEnded)}`,
            blockedPairKey: pairKey,
            elapsedWeeks: currentWeekIndex - lastEnded,
            cooldownWeeks,
          };
        }
      }
    } else if (cmd.kind === 'EndPartnership') {
      const pairKey = makeCanonicalPartnerPairKey(airlineId, cmd.partnerAirlineId);
      const lastActivated = partnershipCooldownMemory.lastActivatedWeekByPair[pairKey];
      if (lastActivated !== undefined && currentWeekIndex - lastActivated < cooldownWeeks) {
        return {
          allowed: false,
          rejectionCode: 'COOLDOWN_PARTNERSHIP_REVERSAL',
          reason: `Cannot end partnership "${pairKey}" within ${String(cooldownWeeks)}-week cooldown after activation at week ${String(lastActivated)}`,
          blockedPairKey: pairKey,
          elapsedWeeks: currentWeekIndex - lastActivated,
          cooldownWeeks,
        };
      }
    }
  }

  return { allowed: true };
}

export function recordAcceptedBatchInPartnershipCooldownMemory(params: {
  readonly beforeState: WorldState;
  readonly batch: CommandBatch;
  readonly airlineId: AirlineId;
  readonly currentWeekIndex: number;
  readonly partnershipCooldownMemory: AiPartnershipCooldownMemory;
}): AiPartnershipCooldownMemory {
  const { beforeState, batch, airlineId, currentWeekIndex, partnershipCooldownMemory } = params;
  const nextAct: Record<string, number> = { ...partnershipCooldownMemory.lastActivatedWeekByPair };
  const nextEnd: Record<string, number> = { ...partnershipCooldownMemory.lastEndedWeekByPair };

  for (const env of batch.commands) {
    const cmd = env.command;
    if (cmd.kind === 'AcceptPartnership') {
      const offer = beforeState.partnershipOffers[cmd.offerId];
      if (offer) {
        const pairKey = makeCanonicalPartnerPairKey(offer.fromAirlineId, offer.toAirlineId);
        nextAct[pairKey] = currentWeekIndex;
      }
    } else if (cmd.kind === 'EndPartnership') {
      const pairKey = makeCanonicalPartnerPairKey(airlineId, cmd.partnerAirlineId);
      nextEnd[pairKey] = currentWeekIndex;
    }
  }

  return {
    lastActivatedWeekByPair: nextAct,
    lastEndedWeekByPair: nextEnd,
  };
}

export interface AiRouteCooldownMemory {
  /** Latest week index at which the airline entered `originId:destinationId`. */
  readonly lastEntryWeekByOd: Readonly<Record<string, number>>;
  /** Latest week index at which the airline exited `originId:destinationId`. */
  readonly lastExitWeekByOd: Readonly<Record<string, number>>;
}

export const EMPTY_ROUTE_COOLDOWN_MEMORY: AiRouteCooldownMemory = {
  lastEntryWeekByOd: {},
  lastExitWeekByOd: {},
} as const;

export function makeOdMarketKey(originId: string, destinationId: string): string {
  return `${originId}:${destinationId}`;
}

/**
 * Builds deterministic route entry/exit cooldown memory by combining any persisted caller memory
 * with the acting airline's own service/through-service effective creation and discontinuation timestamps.
 */
export function inferRouteCooldownMemory(params: {
  readonly ownServices: readonly CommercialServiceState[];
  readonly ownThroughServices: readonly ThroughServiceState[];
  readonly explicitMemory?: AiRouteCooldownMemory;
}): AiRouteCooldownMemory {
  const { ownServices, ownThroughServices, explicitMemory } = params;
  const entryMap = new Map<string, number>();
  const exitMap = new Map<string, number>();

  if (explicitMemory) {
    for (const [odKey, wk] of Object.entries(explicitMemory.lastEntryWeekByOd)) {
      if (Number.isSafeInteger(wk) && wk >= 0) {
        entryMap.set(odKey, wk);
      }
    }
    for (const [odKey, wk] of Object.entries(explicitMemory.lastExitWeekByOd)) {
      if (Number.isSafeInteger(wk) && wk >= 0) {
        exitMap.set(odKey, wk);
      }
    }
  }

  const svcById = new Map<string, CommercialServiceState>();
  for (const svc of ownServices) {
    svcById.set(svc.id, svc);
    const odKey = makeOdMarketKey(svc.originId, svc.destinationId);
    const firstSnap = svc.fareHistory[0];
    if (firstSnap) {
      const entryWeek = floorDiv(Number(firstSnap.effectiveAtMinute), MINUTES_PER_WEEK);
      const prev = entryMap.get(odKey);
      if (prev === undefined || entryWeek > prev) {
        entryMap.set(odKey, entryWeek);
      }
    }
    if (svc.discontinueEffectiveMinute !== null) {
      const exitWeek = floorDiv(Number(svc.discontinueEffectiveMinute), MINUTES_PER_WEEK);
      const prev = exitMap.get(odKey);
      if (prev === undefined || exitWeek > prev) {
        exitMap.set(odKey, exitWeek);
      }
    }
  }

  for (const ts of ownThroughServices) {
    const firstLeg = svcById.get(ts.legServiceIds[0] ?? '');
    const lastLeg = svcById.get(ts.legServiceIds[ts.legServiceIds.length - 1] ?? '');
    if (!firstLeg || !lastLeg) continue;
    const odKey = makeOdMarketKey(firstLeg.originId, lastLeg.destinationId);
    const firstSnap = ts.fareHistory[0];
    if (firstSnap) {
      const entryWeek = floorDiv(Number(firstSnap.effectiveAtMinute), MINUTES_PER_WEEK);
      const prev = entryMap.get(odKey);
      if (prev === undefined || entryWeek > prev) {
        entryMap.set(odKey, entryWeek);
      }
    }
    if (ts.discontinueEffectiveMinute !== null) {
      const exitWeek = floorDiv(Number(ts.discontinueEffectiveMinute), MINUTES_PER_WEEK);
      const prev = exitMap.get(odKey);
      if (prev === undefined || exitWeek > prev) {
        exitMap.set(odKey, exitWeek);
      }
    }
  }

  const sortedEntry: Record<string, number> = {};
  for (const k of [...entryMap.keys()].sort(compareCodepoint)) {
    const val = entryMap.get(k);
    if (val !== undefined) sortedEntry[k] = val;
  }
  const sortedExit: Record<string, number> = {};
  for (const k of [...exitMap.keys()].sort(compareCodepoint)) {
    const val = exitMap.get(k);
    if (val !== undefined) sortedExit[k] = val;
  }

  return {
    lastEntryWeekByOd: sortedEntry,
    lastExitWeekByOd: sortedExit,
  };
}

/**
 * Collects the set of OD market keys (`originId:destinationId`) actively scheduled by `airlineId`
 * in the final governing schedule revision of its non-retiring active fleet (plus active marketed through-services).
 */
export function collectActiveScheduledOdMarkets(
  state: WorldState,
  airlineId: string,
): Set<string> {
  const activeServiceIds = new Set<string>();
  const activeOds = new Set<string>();

  for (const ac of Object.values(state.fleet)) {
    if (
      ac.ownerAirlineId !== airlineId ||
      ac.lifecycle !== 'active' ||
      ac.retirementEffectiveMinute !== null
    ) {
      continue;
    }
    const ordered = getOrderedAircraftRevisions(state.schedules[ac.id]);
    const finalRev = ordered[ordered.length - 1];
    if (!finalRev) continue;
    for (const rot of finalRev.rotations) {
      for (const leg of rot.legs) {
        const svc = state.services[leg.serviceId];
        if (svc && svc.lifecycle === 'active' && svc.discontinueEffectiveMinute === null) {
          activeServiceIds.add(svc.id);
          activeOds.add(makeOdMarketKey(svc.originId, svc.destinationId));
        }
      }
    }
  }

  for (const ts of Object.values(state.throughServices)) {
    if (
      ts.airlineId !== airlineId ||
      ts.lifecycle !== 'active' ||
      ts.discontinueEffectiveMinute !== null
    ) {
      continue;
    }
    if (ts.legServiceIds.every((legId) => activeServiceIds.has(legId))) {
      const firstSvc = state.services[ts.legServiceIds[0] ?? ''];
      const lastSvc = state.services[ts.legServiceIds[ts.legServiceIds.length - 1] ?? ''];
      if (firstSvc && lastSvc) {
        activeOds.add(makeOdMarketKey(firstSvc.originId, lastSvc.destinationId));
      }
    }
  }

  return activeOds;
}

/**
 * Determines whether the acting airline is in financial distress, permitting route-exit / downsizing
 * overrides during the 4-week route reversal cooldown (GAME_DESIGN.md §8).
 */
export function isAirlineFinanciallyDistressed(params: {
  readonly status: AirlineStatus;
  readonly cashCents: bigint;
  readonly estimatedWeeklyOperatingCostCents: bigint;
  readonly latestOperationalProfitCents?: bigint | null;
}): boolean {
  if (params.status === 'distressed' || params.cashCents < 0n) {
    return true;
  }
  if (
    params.cashCents < params.estimatedWeeklyOperatingCostCents &&
    (params.latestOperationalProfitCents ?? 0n) < 0n
  ) {
    return true;
  }
  return false;
}

export interface CooldownCheckResult {
  readonly allowed: boolean;
  readonly rejectionCode?: 'COOLDOWN_ROUTE_REVERSAL';
  readonly reason?: string;
  readonly blockedOdKey?: string;
  readonly elapsedWeeks?: number;
  readonly cooldownWeeks?: number;
}

/**
 * Enforces the 4-week cooldown on route entry/exit reversals unless financially distressed:
 * - Re-entering an OD market exited `< 4` weeks ago is blocked unless distressed.
 * - Exiting an OD market entered `< 4` weeks ago is blocked unless distressed.
 */
export function checkRouteReversalCooldown(params: {
  readonly beforeState: WorldState;
  readonly afterState: WorldState;
  readonly batch: CommandBatch;
  readonly airlineId: string;
  readonly currentWeekIndex: number;
  readonly cooldownMemory: AiRouteCooldownMemory;
  readonly isDistressed: boolean;
  readonly cooldownWeeks?: number;
}): CooldownCheckResult {
  const {
    beforeState,
    afterState,
    batch,
    airlineId,
    currentWeekIndex,
    cooldownMemory,
    isDistressed,
  } = params;
  const cooldownWeeks = params.cooldownWeeks ?? ROUTE_REVERSAL_COOLDOWN_WEEKS;

  if (isDistressed) {
    return { allowed: true };
  }

  const beforeOds = collectActiveScheduledOdMarkets(beforeState, airlineId);
  const afterOds = collectActiveScheduledOdMarkets(afterState, airlineId);

  // Also capture explicit CancelService / CancelThroughService and newly created UpsertService / UpsertThroughService ODs.
  const newlyEnteredOds = new Set<string>();
  const exitedOds = new Set<string>();

  for (const od of afterOds) {
    if (!beforeOds.has(od)) {
      newlyEnteredOds.add(od);
    }
  }
  for (const od of beforeOds) {
    if (!afterOds.has(od)) {
      exitedOds.add(od);
    }
  }

  for (const env of batch.commands) {
    const cmd = env.command;
    if (cmd.kind === 'UpsertService' && !beforeState.services[cmd.serviceId]) {
      newlyEnteredOds.add(makeOdMarketKey(cmd.originId, cmd.destinationId));
    } else if (cmd.kind === 'CancelService') {
      const svc = beforeState.services[cmd.serviceId];
      if (svc) {
        exitedOds.add(makeOdMarketKey(svc.originId, svc.destinationId));
      }
    } else if (cmd.kind === 'CancelThroughService') {
      const ts = beforeState.throughServices[cmd.throughServiceId];
      if (ts) {
        const firstSvc = beforeState.services[ts.legServiceIds[0] ?? ''];
        const lastSvc = beforeState.services[ts.legServiceIds[ts.legServiceIds.length - 1] ?? ''];
        if (firstSvc && lastSvc) {
          exitedOds.add(makeOdMarketKey(firstSvc.originId, lastSvc.destinationId));
        }
      }
    }
  }

  for (const odKey of [...newlyEnteredOds].sort(compareCodepoint)) {
    const lastExitWeek = cooldownMemory.lastExitWeekByOd[odKey];
    if (lastExitWeek !== undefined) {
      const elapsed = currentWeekIndex - lastExitWeek;
      if (elapsed < cooldownWeeks) {
        return {
          allowed: false,
          rejectionCode: 'COOLDOWN_ROUTE_REVERSAL',
          reason: `Cannot re-enter OD market "${odKey}" within ${String(cooldownWeeks)}-week cooldown after exit at week ${String(lastExitWeek)} (current week ${String(currentWeekIndex)})`,
          blockedOdKey: odKey,
          elapsedWeeks: elapsed,
          cooldownWeeks,
        };
      }
    }
  }

  for (const odKey of [...exitedOds].sort(compareCodepoint)) {
    const lastEntryWeek = cooldownMemory.lastEntryWeekByOd[odKey];
    if (lastEntryWeek !== undefined) {
      const elapsed = currentWeekIndex - lastEntryWeek;
      if (elapsed < cooldownWeeks) {
        return {
          allowed: false,
          rejectionCode: 'COOLDOWN_ROUTE_REVERSAL',
          reason: `Cannot exit OD market "${odKey}" within ${String(cooldownWeeks)}-week cooldown after entry at week ${String(lastEntryWeek)} (current week ${String(currentWeekIndex)})`,
          blockedOdKey: odKey,
          elapsedWeeks: elapsed,
          cooldownWeeks,
        };
      }
    }
  }

  return { allowed: true };
}

/**
 * Updates route entry/exit cooldown memory on the working copy after an accepted action batch.
 */
export function recordAcceptedBatchInCooldownMemory(params: {
  readonly beforeState: WorldState;
  readonly afterState: WorldState;
  readonly batch: CommandBatch;
  readonly airlineId: string;
  readonly currentWeekIndex: number;
  readonly cooldownMemory: AiRouteCooldownMemory;
}): AiRouteCooldownMemory {
  const { beforeState, afterState, batch, airlineId, currentWeekIndex, cooldownMemory } = params;
  const beforeOds = collectActiveScheduledOdMarkets(beforeState, airlineId);
  const afterOds = collectActiveScheduledOdMarkets(afterState, airlineId);

  const nextEntry: Record<string, number> = { ...cooldownMemory.lastEntryWeekByOd };
  const nextExit: Record<string, number> = { ...cooldownMemory.lastExitWeekByOd };

  for (const od of afterOds) {
    if (!beforeOds.has(od)) {
      nextEntry[od] = currentWeekIndex;
    }
  }
  for (const od of beforeOds) {
    if (!afterOds.has(od)) {
      nextExit[od] = currentWeekIndex;
    }
  }

  for (const env of batch.commands) {
    const cmd = env.command;
    if (cmd.kind === 'UpsertService' && !beforeState.services[cmd.serviceId]) {
      nextEntry[makeOdMarketKey(cmd.originId, cmd.destinationId)] = currentWeekIndex;
    } else if (cmd.kind === 'CancelService') {
      const svc = beforeState.services[cmd.serviceId];
      if (svc) {
        nextExit[makeOdMarketKey(svc.originId, svc.destinationId)] = currentWeekIndex;
      }
    } else if (cmd.kind === 'CancelThroughService') {
      const ts = beforeState.throughServices[cmd.throughServiceId];
      if (ts) {
        const firstSvc = beforeState.services[ts.legServiceIds[0] ?? ''];
        const lastSvc = beforeState.services[ts.legServiceIds[ts.legServiceIds.length - 1] ?? ''];
        if (firstSvc && lastSvc) {
          nextExit[makeOdMarketKey(firstSvc.originId, lastSvc.destinationId)] = currentWeekIndex;
        }
      }
    }
  }

  return {
    lastEntryWeekByOd: nextEntry,
    lastExitWeekByOd: nextExit,
  };
}

export interface CashReserveCheckResult {
  readonly allowed: boolean;
  readonly totalPurchasePriceCents: bigint;
  readonly postPurchaseCashCents: bigint;
  readonly requiredReserveCents: bigint;
  readonly rejectionCode?: 'INSUFFICIENT_CASH_RESERVE';
  readonly reason?: string;
}

/**
 * Enforces GAME_DESIGN.md §8 discretionary purchase cash reserve:
 * post-purchase cash must be >= 4 * estimatedWeeklyOperatingCostCents
 * (computed strictly from recurring flight, passenger service, and fixed overhead costs,
 * excluding one-off aircraft disposal gain/loss).
 */
export function checkDiscretionaryPurchaseCashReserve(params: {
  readonly batch: CommandBatch;
  readonly catalog: CatalogIndex;
  readonly availableCashCents: bigint;
  readonly estimatedWeeklyOperatingCostCents: bigint;
  readonly reserveWeeks?: bigint;
  readonly baseEstablishmentCostCents?: bigint;
  readonly state?: WorldState;
}): CashReserveCheckResult {
  const { batch, catalog, availableCashCents, estimatedWeeklyOperatingCostCents } = params;
  const reserveWeeks = params.reserveWeeks ?? DISCRETIONARY_CASH_RESERVE_WEEKS;
  const baseEstablishmentCost =
    params.baseEstablishmentCostCents ?? DEFAULT_BASE_ESTABLISHMENT_COST_CENTS;

  let totalPurchasePriceCents = 0n;
  const boughtTypeByBatchRef = new Map<string, AircraftTypeFixture>();
  for (const env of batch.commands) {
    if (env.command.kind === 'BuyAircraft') {
      const acType = catalog.aircraftTypes.get(env.command.typeId);
      if (acType) {
        totalPurchasePriceCents += BigInt(acType.purchasePriceCents);
        boughtTypeByBatchRef.set(env.command.ref, acType);
      }
    } else if (env.command.kind === 'EstablishBase') {
      totalPurchasePriceCents += baseEstablishmentCost;
    } else if (env.command.kind === 'ReconfigureAircraftCabin') {
      const existingAc =
        'aircraftId' in env.command.aircraft
          ? params.state?.fleet[env.command.aircraft.aircraftId]
          : undefined;
      const acType = existingAc
        ? catalog.aircraftTypes.get(existingAc.typeId)
        : 'batchRef' in env.command.aircraft
          ? boughtTypeByBatchRef.get(env.command.aircraft.batchRef)
          : undefined;
      if (acType && hasRealAircraftPhysics(acType)) {
        const prevCabin = existingAc?.cabinConfig ?? getDefaultAircraftCabinConfig(acType);
        totalPurchasePriceCents += computeCabinRefitCostCents(
          prevCabin,
          env.command.cabinConfig,
          acType,
        );
      }
    }
  }

  const requiredReserveCents = reserveWeeks * estimatedWeeklyOperatingCostCents;
  const postPurchaseCashCents = availableCashCents - totalPurchasePriceCents;

  if (totalPurchasePriceCents === 0n) {
    return {
      allowed: true,
      totalPurchasePriceCents: 0n,
      postPurchaseCashCents: availableCashCents,
      requiredReserveCents,
    };
  }

  if (postPurchaseCashCents < requiredReserveCents) {
    return {
      allowed: false,
      totalPurchasePriceCents,
      postPurchaseCashCents,
      requiredReserveCents,
      rejectionCode: 'INSUFFICIENT_CASH_RESERVE',
      reason: `Post-purchase cash (${postPurchaseCashCents.toString()} cents) would fall below ${reserveWeeks.toString()}-week operating reserve (${requiredReserveCents.toString()} cents)`,
    };
  }

  return {
    allowed: true,
    totalPurchasePriceCents,
    postPurchaseCashCents,
    requiredReserveCents,
  };
}

/**
 * Deterministically infers the latest week index at which `airlineId` established a secondary
 * operating base strictly from authoritative `WorldState` (100% checkpoint- and chunk-size-invariant):
 * 1. Parses `:w<week>` / `_w<week>` from own `base-establish:${airlineId}:` entries in `settledIds`
 * 2. Falls back to `floorDiv(purchasedAtMinute, 10080)` across active non-sold aircraft stationed
 *    at non-home operating bases (when bases were established via custom command IDs).
 */
export function inferLastBaseEstablishmentWeek(params: {
  readonly state: WorldState;
  readonly airlineId: AirlineId;
}): number | null {
  const { state, airlineId } = params;
  const airline = state.airlines[airlineId];
  if (!airline) {
    return null;
  }

  let latestWeek: number | null = null;
  const prefix = `base-establish:${airlineId}:`;
  for (const sid of state.settledIds) {
    if (!sid.startsWith(prefix)) continue;
    const match = /(?:^|[:_])w([0-9]+)(?:[:_]|$)/.exec(sid.slice(prefix.length));
    if (match?.[1] !== undefined) {
      const wk = Number(match[1]);
      if (Number.isSafeInteger(wk) && wk >= 0 && (latestWeek === null || wk > latestWeek)) {
        latestWeek = wk;
      }
    }
  }

  const operatingBases = getAirlineOperatingBaseIds(airline);
  if (operatingBases.length > 1) {
    for (const ac of Object.values(state.fleet)) {
      if (
        ac.ownerAirlineId === airlineId &&
        ac.lifecycle !== 'sold' &&
        ac.maintenanceBaseId !== airline.homeAirportId
      ) {
        const wk = floorDiv(Number(ac.purchasedAtMinute), MINUTES_PER_WEEK);
        if (latestWeek === null || wk > latestWeek) {
          latestWeek = wk;
        }
      }
    }
  }

  return latestWeek;
}

export interface BaseExpansionPolicyCheckResult {
  readonly allowed: boolean;
  readonly rejectionCode?: 'COOLDOWN_BASE_EXPANSION' | 'BASE_LIMIT_REACHED';
  readonly reason?: string;
}

/**
 * Enforces autonomous AI secondary-base expansion bounds:
 * - At most 1 `EstablishBase` accepted per airline per week across rounds 1..3
 * - Operating base count cannot exceed `maxOperatingBases`
 * - Multi-week deterministic cooldown since last base establishment.
 */
export function checkBaseExpansionPolicy(params: {
  readonly state: WorldState;
  readonly airlineId: AirlineId;
  readonly batch: CommandBatch;
  readonly currentWeekIndex: number;
  readonly maxOperatingBases: number;
  readonly cooldownWeeks: number;
  readonly baseExpandedThisWeek: boolean;
}): BaseExpansionPolicyCheckResult {
  const {
    state,
    airlineId,
    batch,
    currentWeekIndex,
    maxOperatingBases,
    cooldownWeeks,
    baseExpandedThisWeek,
  } = params;

  let establishCount = 0;
  for (const env of batch.commands) {
    if (env.command.kind === 'EstablishBase') {
      establishCount += 1;
    }
  }
  if (establishCount === 0) {
    return { allowed: true };
  }

  if (baseExpandedThisWeek || establishCount > 1) {
    return {
      allowed: false,
      rejectionCode: 'COOLDOWN_BASE_EXPANSION',
      reason: `Airline "${airlineId}" may establish at most 1 operating base per week`,
    };
  }

  const airline = state.airlines[airlineId];
  const currentBaseCount = airline ? getAirlineOperatingBaseIds(airline).length : 1;
  if (currentBaseCount + establishCount > maxOperatingBases) {
    return {
      allowed: false,
      rejectionCode: 'BASE_LIMIT_REACHED',
      reason: `Airline "${airlineId}" operating base count (${String(currentBaseCount)}) would exceed AI cap (${String(maxOperatingBases)})`,
    };
  }

  const lastBaseWeek = inferLastBaseEstablishmentWeek({ state, airlineId });
  if (lastBaseWeek !== null && currentWeekIndex - lastBaseWeek < cooldownWeeks) {
    return {
      allowed: false,
      rejectionCode: 'COOLDOWN_BASE_EXPANSION',
      reason: `Cannot establish a new operating base within ${String(cooldownWeeks)}-week cooldown after week ${String(lastBaseWeek)} (current week ${String(currentWeekIndex)})`,
    };
  }

  return { allowed: true };
}
