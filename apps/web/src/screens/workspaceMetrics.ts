import type {
  GetReportsResponse,
  OwnAircraftView,
  OwnLedgerEntryView,
  WorldSummaryResponse,
} from '@airline-tycoon/shared';
import { parseDecimalBigInt } from '../i18n/format.js';

export interface WeeklyReportMetricsSummary {
  readonly weekIndex: number;
  readonly ticketRevenueCents: bigint;
  readonly legOperatingCostCents: bigint;
  readonly weeklyOverheadCents: bigint;
  readonly weeklyDepreciationCents: bigint;
  readonly operationalCostCents: bigint;
  readonly disposalGainOrLossCents: bigint;
  readonly operationalProfitCents: bigint;
  readonly netProfitCents: bigint;
  readonly endingCashCents: bigint;
  readonly endingEquityCents: bigint;
  readonly loadFactorBps: number | null;
  readonly aircraftUtilizationBps: number | null;
  readonly rpk: string | null;
  readonly ask: string | null;
  readonly yieldFixed: string | null;
  readonly raskFixed: string | null;
  readonly caskFixed: string | null;
}

function readStr(m: Record<string, unknown>, key: string): string | null {
  const v = m[key];
  return typeof v === 'string' ? v : null;
}

function readNum(m: Record<string, unknown>, key: string): number | null {
  const v = m[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

export function extractWeeklyReportMetrics(
  report: GetReportsResponse['weeklyReports'][number],
): WeeklyReportMetricsSummary {
  const m = report.metrics;
  return {
    weekIndex: report.week,
    ticketRevenueCents: parseDecimalBigInt(readStr(m, 'ticketRevenueCents')),
    legOperatingCostCents: parseDecimalBigInt(readStr(m, 'legOperatingCostCents')),
    weeklyOverheadCents: parseDecimalBigInt(readStr(m, 'weeklyOverheadCents')),
    weeklyDepreciationCents: parseDecimalBigInt(readStr(m, 'weeklyDepreciationCents')),
    operationalCostCents: parseDecimalBigInt(readStr(m, 'operationalCostCents')),
    disposalGainOrLossCents: parseDecimalBigInt(readStr(m, 'disposalGainOrLossCents')),
    operationalProfitCents: parseDecimalBigInt(readStr(m, 'operationalProfitCents')),
    netProfitCents: parseDecimalBigInt(readStr(m, 'netProfitCents')),
    endingCashCents: parseDecimalBigInt(readStr(m, 'endingCashCents')),
    endingEquityCents: parseDecimalBigInt(readStr(m, 'endingEquityCents')),
    loadFactorBps: readNum(m, 'loadFactorBps'),
    aircraftUtilizationBps: readNum(m, 'aircraftUtilizationBps'),
    rpk: readStr(m, 'rpk'),
    ask: readStr(m, 'ask'),
    yieldFixed: readStr(m, 'yield'),
    raskFixed: readStr(m, 'rask'),
    caskFixed: readStr(m, 'cask'),
  };
}

export interface LedgerExpenseBreakdown {
  readonly baseEstablishmentExpenseCents: bigint;
  readonly cabinRefitExpenseCents: bigint;
  readonly disposalNetGainOrLossCents: bigint;
  readonly recurringOverheadAndOpsCents: bigint;
}

/**
 * Classifies cumulative `operating_expenses` ledger entries into recurring/flight ops vs.
 * one-off `base-establish:*` establishment fees, `cabin-refit:*` refits, and aircraft disposal
 * gain/loss so Finance separates one-off expansion expenses from operational CASK (ADR 0002 & 0010).
 */
export function classifyLedgerOperatingExpenses(
  entries: readonly OwnLedgerEntryView[],
): LedgerExpenseBreakdown {
  let baseEstablishmentExpenseCents = 0n;
  let cabinRefitExpenseCents = 0n;
  let disposalNetGainOrLossCents = 0n;
  let recurringOverheadAndOpsCents = 0n;

  for (const entry of entries) {
    if (entry.account !== 'operating_expenses') continue;
    const netDebit = parseDecimalBigInt(entry.debitCents) - parseDecimalBigInt(entry.creditCents);
    if (entry.settlementId.startsWith('base-establish:')) {
      baseEstablishmentExpenseCents += netDebit;
    } else if (entry.settlementId.startsWith('cabin-refit:')) {
      cabinRefitExpenseCents += netDebit;
    } else if (
      entry.settlementId.startsWith('aircraft-sell:') ||
      entry.settlementId.startsWith('aircraft-retire:') ||
      entry.settlementId.includes('disposal')
    ) {
      // Debit to operating_expenses is a disposal loss; credit is a disposal gain.
      disposalNetGainOrLossCents -= netDebit;
    } else {
      recurringOverheadAndOpsCents += netDebit;
    }
  }

  return {
    baseEstablishmentExpenseCents,
    cabinRefitExpenseCents,
    disposalNetGainOrLossCents,
    recurringOverheadAndOpsCents,
  };
}

export interface WeekOverWeekDelta {
  readonly currentCents: bigint;
  readonly previousCents: bigint;
  readonly deltaCents: bigint;
}

export function computeProfitWeekOverWeekDelta(
  weeklyReports: readonly GetReportsResponse['weeklyReports'][number][],
): WeekOverWeekDelta | null {
  if (weeklyReports.length < 2) return null;
  const prev = weeklyReports[weeklyReports.length - 2];
  const curr = weeklyReports[weeklyReports.length - 1];
  if (!prev || !curr) return null;
  const prevSummary = extractWeeklyReportMetrics(prev);
  const currSummary = extractWeeklyReportMetrics(curr);
  return {
    currentCents: currSummary.netProfitCents,
    previousCents: prevSummary.netProfitCents,
    deltaCents: currSummary.netProfitCents - prevSummary.netProfitCents,
  };
}

export interface ServiceLastWeekContribution {
  readonly serviceId: string;
  readonly originId: string;
  readonly destinationId: string;
  readonly departures: number;
  readonly offeredSeats: string;
  readonly boardedPassengers: string;
  readonly loadFactorBps: number | null;
  readonly legRevenueCents: string;
  readonly legOperatingCostCents: string;
  readonly legContributionCents: string;
}

/**
 * Returns own last completed week's settled per-service contribution records from `weeklyReports`.
 * Returns an empty list before Week 1 completes (never fabricating or conflating forecast data).
 */
export function getLatestOwnServiceTraffic(
  weeklyReports: readonly GetReportsResponse['weeklyReports'][number][],
): {
  readonly weekIndex: number | null;
  readonly items: readonly ServiceLastWeekContribution[];
} {
  if (weeklyReports.length === 0) {
    return { weekIndex: null, items: [] };
  }
  const latest = weeklyReports[weeklyReports.length - 1];
  if (!latest) {
    return { weekIndex: null, items: [] };
  }
  return {
    weekIndex: latest.week,
    items: latest.serviceTraffic ?? [],
  };
}

export type AircraftActionBlockerCode =
  | 'retiring'
  | 'airborne'
  | 'assigned_schedule'
  | 'frozen_or_booked'
  | 'pending_rebase';

export interface AircraftOperationalEligibility {
  readonly hasAssignedRotations: boolean;
  readonly hasAirborne: boolean;
  readonly hasGroundBlock: boolean;
  readonly hasFrozenOrBookedOcc: boolean;
  readonly canClearAtBoundary: boolean;
  readonly sellBlocker: AircraftActionBlockerCode | null;
  readonly reconfigureBlocker: AircraftActionBlockerCode | null;
}

/**
 * Evaluates display-level operational blockers explaining why an owned aircraft cannot be
 * immediately sold or cabin-reconfigured (server command validation remains authoritative).
 */
export function evaluateAircraftOperationalEligibility(
  ac: OwnAircraftView,
  nextBoundaryMinute: number,
): AircraftOperationalEligibility {
  const orderedRevs = [
    ...(ac.activeRevision ? [ac.activeRevision] : []),
    ...ac.pendingRevisions,
  ].sort((a, b) => a.effectiveFromMinute - b.effectiveFromMinute);
  let governingAtBoundary: (typeof orderedRevs)[number] | null = null;
  let hasFutureRotations = false;
  for (const rev of orderedRevs) {
    if (rev.effectiveFromMinute <= nextBoundaryMinute) {
      governingAtBoundary = rev;
    } else if (rev.rotations.length > 0) {
      hasFutureRotations = true;
    }
  }
  const hasAssignedRotations =
    Boolean(governingAtBoundary && governingAtBoundary.rotations.length > 0) || hasFutureRotations;
  const hasAirborne = ac.inFlightOccurrenceId !== null;
  const hasGroundBlock = ac.groundOccupancyUntilMinute > nextBoundaryMinute;
  const hasFrozenOrBookedOcc = ac.nextOccurrences.some(
    (o) =>
      (o.departureMinute < nextBoundaryMinute && o.arrivalMinute > nextBoundaryMinute) ||
      ((o.frozen || (o.reservedSeats ?? 0) > 0) &&
        (o.departureMinute >= nextBoundaryMinute || o.arrivalMinute >= nextBoundaryMinute)),
  );
  const earliestSafe = ac.earliestUnfrozenTransitionMinute ?? nextBoundaryMinute;
  const canClearAtBoundary =
    earliestSafe <= nextBoundaryMinute && !hasAirborne && !hasGroundBlock && !hasFrozenOrBookedOcc;

  let sellBlocker: AircraftActionBlockerCode | null = null;
  if (ac.lifecycle !== 'active') {
    sellBlocker = 'retiring';
  } else if (hasAirborne) {
    sellBlocker = 'airborne';
  } else if (ac.pendingRebase) {
    sellBlocker = 'pending_rebase';
  } else if (hasFrozenOrBookedOcc || hasGroundBlock) {
    sellBlocker = 'frozen_or_booked';
  } else if (hasAssignedRotations) {
    sellBlocker = 'assigned_schedule';
  }

  let reconfigureBlocker: AircraftActionBlockerCode | null = null;
  if (ac.lifecycle !== 'active') {
    reconfigureBlocker = 'retiring';
  } else if (hasAirborne) {
    reconfigureBlocker = 'airborne';
  } else if (hasAssignedRotations) {
    reconfigureBlocker = 'assigned_schedule';
  } else if (hasFrozenOrBookedOcc || hasGroundBlock) {
    reconfigureBlocker = 'frozen_or_booked';
  }

  return {
    hasAssignedRotations,
    hasAirborne,
    hasGroundBlock,
    hasFrozenOrBookedOcc,
    canClearAtBoundary,
    sellBlocker,
    reconfigureBlocker,
  };
}

export interface PartnerLimitValidation {
  readonly maxAllowedLimit: number;
  readonly highestActivePartnerDegree: number;
  readonly valid: boolean;
  readonly reason: 'OUT_OF_RANGE' | 'BELOW_ACTIVE_PARTNER_DEGREE' | null;
}

/**
 * Validates a proposed world-owner `SetPartnerLimit` value against ADR 0006 §2.1:
 * integer in `0..otherAirlines` and >= every airline's current active partnership degree.
 */
export function validatePartnerLimitInput(
  world: Pick<WorldSummaryResponse, 'player' | 'rivals'>,
  proposedLimit: number,
): PartnerLimitValidation {
  const maxAllowedLimit = Math.max(0, world.rivals.length);
  let highestActivePartnerDegree = world.player.activePartnerCount;
  for (const rival of world.rivals) {
    if (rival.activePartnerCount > highestActivePartnerDegree) {
      highestActivePartnerDegree = rival.activePartnerCount;
    }
  }
  if (!Number.isInteger(proposedLimit) || proposedLimit < 0 || proposedLimit > maxAllowedLimit) {
    return {
      maxAllowedLimit,
      highestActivePartnerDegree,
      valid: false,
      reason: 'OUT_OF_RANGE',
    };
  }
  if (proposedLimit < highestActivePartnerDegree) {
    return {
      maxAllowedLimit,
      highestActivePartnerDegree,
      valid: false,
      reason: 'BELOW_ACTIVE_PARTNER_DEGREE',
    };
  }
  return {
    maxAllowedLimit,
    highestActivePartnerDegree,
    valid: true,
    reason: null,
  };
}
