import {
  MINUTES_PER_WEEK,
  divRoundHalfAwayFromZero,
  mulDivRoundHalfAwayFromZero,
  type AirlineId,
  type ErrorCode,
} from '@airline-tycoon/shared';

export const LEDGER_ACCOUNTS = [
  'cash',
  'aircraft_assets',
  'accumulated_depreciation',
  'debt',
  'equity',
  'ticket_revenue',
  'ancillary_revenue',
  'operating_expenses',
  'depreciation_expense',
  'interest_expense',
] as const;

export type LedgerAccount = (typeof LEDGER_ACCOUNTS)[number];

export const WEEKS_PER_YEAR = 52;
export const MINUTES_PER_YEAR = WEEKS_PER_YEAR * MINUTES_PER_WEEK; // 524,160 sim minutes
export const DEPRECIATION_LIFE_YEARS = 20;
export const DEPRECIATION_LIFE_WEEKS = DEPRECIATION_LIFE_YEARS * WEEKS_PER_YEAR; // 1,040 weeks
export const RESIDUAL_VALUE_PERCENT = 20n;

/** Default weekly airline overhead in cents (GAME_DESIGN.md §7 provisional gameplay default). */
export const DEFAULT_WEEKLY_OVERHEAD_CENTS = 500_000n;

/** Default additional weekly fixed overhead in cents for each operating base beyond Base #1 (50% of Base #1). */
export const DEFAULT_EXTRA_BASE_WEEKLY_OVERHEAD_CENTS = 250_000n;

/** Default one-off establishment cost in cents to open a new operating base ($15,000,000). */
export const DEFAULT_BASE_ESTABLISHMENT_COST_CENTS = 1_500_000_000n;

export interface SimulationLedgerEntry {
  readonly entryId: string;
  readonly airlineId: AirlineId;
  readonly account: LedgerAccount;
  readonly debitCents: bigint;
  readonly creditCents: bigint;
  readonly transactionId: string;
  readonly settlementId: string;
}

/**
 * Signed account balances in normal-balance convention:
 * - Debit-normal: cash, aircraft_assets, operating_expenses, depreciation_expense, interest_expense
 * - Credit-normal: accumulated_depreciation, debt, equity, ticket_revenue, ancillary_revenue
 */
export interface AirlineLedgerBalances {
  readonly cash: bigint;
  readonly aircraft_assets: bigint;
  readonly accumulated_depreciation: bigint;
  readonly debt: bigint;
  readonly equity: bigint;
  readonly ticket_revenue: bigint;
  readonly ancillary_revenue: bigint;
  readonly operating_expenses: bigint;
  readonly depreciation_expense: bigint;
  readonly interest_expense: bigint;
}

export function createEmptyLedgerBalances(): AirlineLedgerBalances {
  return {
    cash: 0n,
    aircraft_assets: 0n,
    accumulated_depreciation: 0n,
    debt: 0n,
    equity: 0n,
    ticket_revenue: 0n,
    ancillary_revenue: 0n,
    operating_expenses: 0n,
    depreciation_expense: 0n,
    interest_expense: 0n,
  };
}

function isDebitNormal(account: LedgerAccount): boolean {
  return (
    account === 'cash' ||
    account === 'aircraft_assets' ||
    account === 'operating_expenses' ||
    account === 'depreciation_expense' ||
    account === 'interest_expense'
  );
}

/**
 * Validates that every entry has nonnegative amounts with exactly one positive side,
 * and that every transactionId sums to identical total debits and credits.
 */
export function assertBalancedLedgerEntries(entries: readonly SimulationLedgerEntry[]): void {
  const txTotals = new Map<string, { debit: bigint; credit: bigint }>();

  for (const entry of entries) {
    if (entry.debitCents < 0n || entry.creditCents < 0n) {
      throw new RangeError(`Ledger entry "${entry.entryId}" has negative amount`);
    }
    const validSingleSide =
      (entry.debitCents > 0n && entry.creditCents === 0n) ||
      (entry.debitCents === 0n && entry.creditCents > 0n);
    if (!validSingleSide) {
      throw new RangeError(
        `Ledger entry "${entry.entryId}" must have exactly one positive side (debit=${entry.debitCents.toString()}, credit=${entry.creditCents.toString()})`,
      );
    }
    const prev = txTotals.get(entry.transactionId) ?? { debit: 0n, credit: 0n };
    txTotals.set(entry.transactionId, {
      debit: prev.debit + entry.debitCents,
      credit: prev.credit + entry.creditCents,
    });
  }

  for (const [transactionId, totals] of txTotals.entries()) {
    if (totals.debit !== totals.credit) {
      throw new RangeError(
        `Unbalanced ledger transaction "${transactionId}": debit=${totals.debit.toString()}, credit=${totals.credit.toString()}`,
      );
    }
  }
}

export function verifyAccountingEquation(balances: AirlineLedgerBalances): boolean {
  const netAssets = balances.cash + balances.aircraft_assets - balances.accumulated_depreciation;
  const netIncome = computeNetIncomeCents(balances);
  const liabilitiesAndEquity = balances.debt + balances.equity + netIncome;
  return netAssets === liabilitiesAndEquity;
}

export function computeNetIncomeCents(balances: AirlineLedgerBalances): bigint {
  return (
    balances.ticket_revenue +
    balances.ancillary_revenue -
    balances.operating_expenses -
    balances.depreciation_expense -
    balances.interest_expense
  );
}

export function computeTotalEquityCents(balances: AirlineLedgerBalances): bigint {
  return balances.equity + computeNetIncomeCents(balances);
}

export function applyLedgerEntries(
  balances: AirlineLedgerBalances,
  entries: readonly SimulationLedgerEntry[],
): AirlineLedgerBalances {
  if (entries.length === 0) {
    return balances;
  }
  assertBalancedLedgerEntries(entries);

  const next = { ...balances };
  for (const entry of entries) {
    if (isDebitNormal(entry.account)) {
      next[entry.account] = next[entry.account] + entry.debitCents - entry.creditCents;
    } else {
      next[entry.account] = next[entry.account] + entry.creditCents - entry.debitCents;
    }
  }

  if (!verifyAccountingEquation(next)) {
    throw new RangeError('Accounting equation invariant violated after applying ledger entries');
  }
  return next;
}

interface RawLine {
  readonly account: LedgerAccount;
  readonly side: 'debit' | 'credit';
  readonly amountCents: bigint;
}

function buildTransactionEntries(
  airlineId: AirlineId,
  settlementId: string,
  lines: readonly RawLine[],
): SimulationLedgerEntry[] {
  const transactionId = `tx:${settlementId}`;
  const entries: SimulationLedgerEntry[] = [];
  let index = 0;
  for (const line of lines) {
    if (line.amountCents === 0n) {
      continue;
    }
    if (line.amountCents < 0n) {
      throw new RangeError(`Ledger line amount must be nonnegative for "${settlementId}"`);
    }
    entries.push({
      entryId: `${settlementId}:${String(index)}`,
      airlineId,
      account: line.account,
      debitCents: line.side === 'debit' ? line.amountCents : 0n,
      creditCents: line.side === 'credit' ? line.amountCents : 0n,
      transactionId,
      settlementId,
    });
    index += 1;
  }
  assertBalancedLedgerEntries(entries);
  return entries;
}

export interface LedgerPostSuccess {
  readonly ok: true;
  readonly balances: AirlineLedgerBalances;
  readonly entries: readonly SimulationLedgerEntry[];
  readonly skippedDuplicate: boolean;
}

export interface LedgerPostFailure {
  readonly ok: false;
  readonly code: ErrorCode;
  readonly message: string;
  readonly params?: Readonly<Record<string, string | number | boolean>>;
}

export type LedgerPostResult = LedgerPostSuccess | LedgerPostFailure;

function assertPositiveBigInt(value: bigint, label: string): void {
  if (value <= 0n) {
    throw new RangeError(`${label} must be positive, received ${value.toString()}`);
  }
}

function assertNonNegativeBigInt(value: bigint, label: string): void {
  if (value < 0n) {
    throw new RangeError(`${label} must be nonnegative, received ${value.toString()}`);
  }
}

/**
 * Funds an airline's initial cash via equity (Debit cash, Credit equity).
 */
export function postInitialEquityFunding(params: {
  readonly airlineId: AirlineId;
  readonly balances: AirlineLedgerBalances;
  readonly amountCents: bigint;
  readonly settlementId: string;
  readonly settledIds?: ReadonlySet<string>;
}): LedgerPostSuccess {
  assertPositiveBigInt(params.amountCents, 'initial equity amountCents');
  if (params.settledIds?.has(params.settlementId)) {
    return { ok: true, balances: params.balances, entries: [], skippedDuplicate: true };
  }
  const entries = buildTransactionEntries(params.airlineId, params.settlementId, [
    { account: 'cash', side: 'debit', amountCents: params.amountCents },
    { account: 'equity', side: 'credit', amountCents: params.amountCents },
  ]);
  return {
    ok: true,
    balances: applyLedgerEntries(params.balances, entries),
    entries,
    skippedDuplicate: false,
  };
}

/**
 * Voluntary aircraft purchase (Debit aircraft_assets, Credit cash).
 * Enforces non-negative cash guard: rejects if cash < purchasePriceCents.
 */
export function postAircraftPurchase(params: {
  readonly airlineId: AirlineId;
  readonly balances: AirlineLedgerBalances;
  readonly purchasePriceCents: bigint;
  readonly settlementId: string;
  readonly settledIds?: ReadonlySet<string>;
}): LedgerPostResult {
  assertPositiveBigInt(params.purchasePriceCents, 'purchasePriceCents');
  if (params.settledIds?.has(params.settlementId)) {
    return { ok: true, balances: params.balances, entries: [], skippedDuplicate: true };
  }
  if (params.balances.cash < params.purchasePriceCents) {
    return {
      ok: false,
      code: 'INSUFFICIENT_CASH',
      message: `Insufficient cash for aircraft purchase: required ${params.purchasePriceCents.toString()}, available ${params.balances.cash.toString()}`,
      params: {
        requiredAmount: params.purchasePriceCents.toString(10),
        availableAmount: params.balances.cash.toString(10),
      },
    };
  }
  const entries = buildTransactionEntries(params.airlineId, params.settlementId, [
    { account: 'aircraft_assets', side: 'debit', amountCents: params.purchasePriceCents },
    { account: 'cash', side: 'credit', amountCents: params.purchasePriceCents },
  ]);
  return {
    ok: true,
    balances: applyLedgerEntries(params.balances, entries),
    entries,
    skippedDuplicate: false,
  };
}

/**
 * Computes aircraft sale proceeds per GAME_DESIGN.md §6:
 * round(purchase_price * max(0.2, 0.8 - 0.03 * age_years)), where 1 year = 52 weeks = 524,160 sim minutes.
 */
export function computeAircraftSaleProceedsCents(purchasePriceCents: bigint, ageMinutes: number): bigint {
  assertNonNegativeBigInt(purchasePriceCents, 'purchasePriceCents');
  if (!Number.isSafeInteger(ageMinutes) || ageMinutes < 0) {
    throw new RangeError(`ageMinutes must be a nonnegative safe integer, received ${String(ageMinutes)}`);
  }
  const denom = 100n * BigInt(MINUTES_PER_YEAR); // 52,416,000
  const floorNum = 20n * BigInt(MINUTES_PER_YEAR); // 0.20 * denom
  const rawNum = 80n * BigInt(MINUTES_PER_YEAR) - 3n * BigInt(ageMinutes);
  const clampedNum = rawNum > floorNum ? rawNum : floorNum;
  return mulDivRoundHalfAwayFromZero(purchasePriceCents, clampedNum, denom);
}

export interface AircraftSaleResult extends LedgerPostSuccess {
  readonly saleProceedsCents: bigint;
  readonly bookValueCents: bigint;
  readonly gainOrLossCents: bigint;
}

/**
 * Records aircraft sale: credits aircraft_assets for gross purchase price, debits
 * accumulated_depreciation and cash for proceeds, and recognizes gain (credit operating_expenses)
 * or loss (debit operating_expenses) on disposal.
 */
export function postAircraftSale(params: {
  readonly airlineId: AirlineId;
  readonly balances: AirlineLedgerBalances;
  readonly purchasePriceCents: bigint;
  readonly accumulatedDepreciationCents: bigint;
  readonly ageMinutes: number;
  readonly settlementId: string;
  readonly settledIds?: ReadonlySet<string>;
}): AircraftSaleResult {
  assertPositiveBigInt(params.purchasePriceCents, 'purchasePriceCents');
  assertNonNegativeBigInt(params.accumulatedDepreciationCents, 'accumulatedDepreciationCents');
  if (params.accumulatedDepreciationCents > params.purchasePriceCents) {
    throw new RangeError('accumulatedDepreciationCents cannot exceed purchasePriceCents');
  }

  const saleProceedsCents = computeAircraftSaleProceedsCents(params.purchasePriceCents, params.ageMinutes);
  const bookValueCents = params.purchasePriceCents - params.accumulatedDepreciationCents;
  const gainOrLossCents = saleProceedsCents - bookValueCents;

  if (params.settledIds?.has(params.settlementId)) {
    return {
      ok: true,
      balances: params.balances,
      entries: [],
      skippedDuplicate: true,
      saleProceedsCents,
      bookValueCents,
      gainOrLossCents,
    };
  }

  const lines: RawLine[] = [
    { account: 'cash', side: 'debit', amountCents: saleProceedsCents },
    { account: 'accumulated_depreciation', side: 'debit', amountCents: params.accumulatedDepreciationCents },
    { account: 'aircraft_assets', side: 'credit', amountCents: params.purchasePriceCents },
  ];

  if (gainOrLossCents < 0n) {
    lines.push({ account: 'operating_expenses', side: 'debit', amountCents: -gainOrLossCents });
  } else if (gainOrLossCents > 0n) {
    lines.push({ account: 'operating_expenses', side: 'credit', amountCents: gainOrLossCents });
  }

  const entries = buildTransactionEntries(params.airlineId, params.settlementId, lines);
  return {
    ok: true,
    balances: applyLedgerEntries(params.balances, entries),
    entries,
    skippedDuplicate: false,
    saleProceedsCents,
    bookValueCents,
    gainOrLossCents,
  };
}

/**
 * Computes straight-line weekly depreciation over 20 years (1,040 weeks) to 20% residual,
 * strictly capped so accumulated depreciation never reduces book value below residual.
 */
export function computeWeeklyDepreciationCents(
  purchasePriceCents: bigint,
  currentAccumulatedDepreciationCents: bigint,
): bigint {
  assertNonNegativeBigInt(purchasePriceCents, 'purchasePriceCents');
  assertNonNegativeBigInt(currentAccumulatedDepreciationCents, 'currentAccumulatedDepreciationCents');
  const residualCents = mulDivRoundHalfAwayFromZero(purchasePriceCents, RESIDUAL_VALUE_PERCENT, 100n);
  const maxDepreciableCents = purchasePriceCents - residualCents;
  if (currentAccumulatedDepreciationCents >= maxDepreciableCents) {
    return 0n;
  }
  const weeklyTarget = divRoundHalfAwayFromZero(maxDepreciableCents, BigInt(DEPRECIATION_LIFE_WEEKS));
  const remaining = maxDepreciableCents - currentAccumulatedDepreciationCents;
  return weeklyTarget < remaining ? weeklyTarget : remaining;
}

export interface DepreciationPostResult extends LedgerPostSuccess {
  readonly depreciationCents: bigint;
  readonly newAccumulatedDepreciationCents: bigint;
}

export function postWeeklyDepreciation(params: {
  readonly airlineId: AirlineId;
  readonly balances: AirlineLedgerBalances;
  readonly purchasePriceCents: bigint;
  readonly currentAccumulatedDepreciationCents: bigint;
  readonly settlementId: string;
  readonly settledIds?: ReadonlySet<string>;
}): DepreciationPostResult {
  if (params.settledIds?.has(params.settlementId)) {
    return {
      ok: true,
      balances: params.balances,
      entries: [],
      skippedDuplicate: true,
      depreciationCents: 0n,
      newAccumulatedDepreciationCents: params.currentAccumulatedDepreciationCents,
    };
  }
  const depreciationCents = computeWeeklyDepreciationCents(
    params.purchasePriceCents,
    params.currentAccumulatedDepreciationCents,
  );
  if (depreciationCents === 0n) {
    return {
      ok: true,
      balances: params.balances,
      entries: [],
      skippedDuplicate: false,
      depreciationCents: 0n,
      newAccumulatedDepreciationCents: params.currentAccumulatedDepreciationCents,
    };
  }
  const entries = buildTransactionEntries(params.airlineId, params.settlementId, [
    { account: 'depreciation_expense', side: 'debit', amountCents: depreciationCents },
    { account: 'accumulated_depreciation', side: 'credit', amountCents: depreciationCents },
  ]);
  return {
    ok: true,
    balances: applyLedgerEntries(params.balances, entries),
    entries,
    skippedDuplicate: false,
    depreciationCents,
    newAccumulatedDepreciationCents: params.currentAccumulatedDepreciationCents + depreciationCents,
  };
}

/**
 * Settles a completed flight leg's locked ticket revenue and mandatory operating costs at arrival.
 * Mandatory operating costs may result in a distressed negative cash balance.
 */
export function postLegSettlement(params: {
  readonly airlineId: AirlineId;
  readonly balances: AirlineLedgerBalances;
  readonly revenueCents: bigint;
  readonly operatingCostCents: bigint;
  readonly settlementId: string;
  readonly settledIds?: ReadonlySet<string>;
}): LedgerPostSuccess {
  assertNonNegativeBigInt(params.revenueCents, 'revenueCents');
  assertNonNegativeBigInt(params.operatingCostCents, 'operatingCostCents');

  if (params.settledIds?.has(params.settlementId)) {
    return { ok: true, balances: params.balances, entries: [], skippedDuplicate: true };
  }

  const entries: SimulationLedgerEntry[] = [];
  if (params.revenueCents > 0n) {
    entries.push(
      ...buildTransactionEntries(params.airlineId, `${params.settlementId}:rev`, [
        { account: 'cash', side: 'debit', amountCents: params.revenueCents },
        { account: 'ticket_revenue', side: 'credit', amountCents: params.revenueCents },
      ]),
    );
  }
  if (params.operatingCostCents > 0n) {
    entries.push(
      ...buildTransactionEntries(params.airlineId, `${params.settlementId}:cost`, [
        { account: 'operating_expenses', side: 'debit', amountCents: params.operatingCostCents },
        { account: 'cash', side: 'credit', amountCents: params.operatingCostCents },
      ]),
    );
  }

  return {
    ok: true,
    balances: applyLedgerEntries(params.balances, entries),
    entries,
    skippedDuplicate: false,
  };
}

/**
 * Settles a completed flight leg's net ancillary revenue (baggage, seat fees, buy-on-board)
 * upon arrival (`ADR 0016 §2.4.3`, idempotency key `leg-ancillary:${occurrenceId}`).
 */
export function postLegAncillaryRevenue(params: {
  readonly airlineId: AirlineId;
  readonly balances: AirlineLedgerBalances;
  readonly ancillaryRevenueCents: bigint;
  readonly settlementId: string;
  readonly settledIds?: ReadonlySet<string>;
}): LedgerPostSuccess {
  assertNonNegativeBigInt(params.ancillaryRevenueCents, 'ancillaryRevenueCents');

  if (params.settledIds?.has(params.settlementId)) {
    return { ok: true, balances: params.balances, entries: [], skippedDuplicate: true };
  }
  if (params.ancillaryRevenueCents === 0n) {
    return { ok: true, balances: params.balances, entries: [], skippedDuplicate: false };
  }

  const entries = buildTransactionEntries(params.airlineId, params.settlementId, [
    { account: 'cash', side: 'debit', amountCents: params.ancillaryRevenueCents },
    { account: 'ancillary_revenue', side: 'credit', amountCents: params.ancillaryRevenueCents },
  ]);

  return {
    ok: true,
    balances: applyLedgerEntries(params.balances, entries),
    entries,
    skippedDuplicate: false,
  };
}

/**
 * Computes weekly fixed overhead in cents for an airline given its active operating base count:
 * Base #1 incurs `baseWeeklyOverheadCents` (default 500,000 cents), and each additional base
 * (`Math.max(0, operatingBaseCount - 1)`) adds `extraBaseWeeklyOverheadCents` (default 250,000 cents).
 */
export function computeAirlineWeeklyOverheadCents(params: {
  readonly operatingBaseCount: number;
  readonly baseWeeklyOverheadCents?: bigint;
  readonly extraBaseWeeklyOverheadCents?: bigint;
}): bigint {
  if (!Number.isSafeInteger(params.operatingBaseCount) || params.operatingBaseCount < 0) {
    throw new RangeError(
      `operatingBaseCount must be a nonnegative safe integer, received ${String(params.operatingBaseCount)}`,
    );
  }
  const baseOverhead = params.baseWeeklyOverheadCents ?? DEFAULT_WEEKLY_OVERHEAD_CENTS;
  const extraBaseOverhead =
    params.extraBaseWeeklyOverheadCents ?? DEFAULT_EXTRA_BASE_WEEKLY_OVERHEAD_CENTS;
  assertNonNegativeBigInt(baseOverhead, 'baseWeeklyOverheadCents');
  assertNonNegativeBigInt(extraBaseOverhead, 'extraBaseWeeklyOverheadCents');
  const extraBaseCount = Math.max(0, params.operatingBaseCount - 1);
  return baseOverhead + BigInt(extraBaseCount) * extraBaseOverhead;
}

/**
 * Voluntary operating-base establishment fee (Debit operating_expenses, Credit cash).
 * Enforces non-negative cash guard: rejects if cash < establishmentCostCents.
 * Excluded from recurring weekly CASK and operating-cost reserve calculations.
 */
export function postBaseEstablishment(params: {
  readonly airlineId: AirlineId;
  readonly balances: AirlineLedgerBalances;
  readonly establishmentCostCents: bigint;
  readonly settlementId: string;
  readonly settledIds?: ReadonlySet<string>;
}): LedgerPostResult {
  assertNonNegativeBigInt(params.establishmentCostCents, 'establishmentCostCents');
  if (params.settledIds?.has(params.settlementId)) {
    return { ok: true, balances: params.balances, entries: [], skippedDuplicate: true };
  }
  if (params.balances.cash < params.establishmentCostCents) {
    return {
      ok: false,
      code: 'INSUFFICIENT_CASH',
      message: `Insufficient cash to establish operating base: required ${params.establishmentCostCents.toString()}, available ${params.balances.cash.toString()}`,
      params: {
        requiredAmount: params.establishmentCostCents.toString(10),
        availableAmount: params.balances.cash.toString(10),
      },
    };
  }
  if (params.establishmentCostCents === 0n) {
    return { ok: true, balances: params.balances, entries: [], skippedDuplicate: false };
  }
  const entries = buildTransactionEntries(params.airlineId, params.settlementId, [
    { account: 'operating_expenses', side: 'debit', amountCents: params.establishmentCostCents },
    { account: 'cash', side: 'credit', amountCents: params.establishmentCostCents },
  ]);
  return {
    ok: true,
    balances: applyLedgerEntries(params.balances, entries),
    entries,
    skippedDuplicate: false,
  };
}

/**
 * Voluntary aircraft cabin reconfiguration expense (Debit operating_expenses, Credit cash).
 * Enforces non-negative cash guard: rejects if cash < refitCostCents.
 */
export function postCabinRefitExpense(params: {
  readonly airlineId: AirlineId;
  readonly balances: AirlineLedgerBalances;
  readonly refitCostCents: bigint;
  readonly settlementId: string;
  readonly settledIds?: ReadonlySet<string>;
}): LedgerPostResult {
  assertNonNegativeBigInt(params.refitCostCents, 'refitCostCents');
  if (params.settledIds?.has(params.settlementId)) {
    return { ok: true, balances: params.balances, entries: [], skippedDuplicate: true };
  }
  if (params.balances.cash < params.refitCostCents) {
    return {
      ok: false,
      code: 'INSUFFICIENT_CASH',
      message: `Insufficient cash for cabin reconfiguration: required ${params.refitCostCents.toString()}, available ${params.balances.cash.toString()}`,
      params: {
        requiredAmount: params.refitCostCents.toString(10),
        availableAmount: params.balances.cash.toString(10),
      },
    };
  }
  if (params.refitCostCents === 0n) {
    return { ok: true, balances: params.balances, entries: [], skippedDuplicate: false };
  }
  const entries = buildTransactionEntries(params.airlineId, params.settlementId, [
    { account: 'operating_expenses', side: 'debit', amountCents: params.refitCostCents },
    { account: 'cash', side: 'credit', amountCents: params.refitCostCents },
  ]);
  return {
    ok: true,
    balances: applyLedgerEntries(params.balances, entries),
    entries,
    skippedDuplicate: false,
  };
}

/**
 * Posts mandatory weekly fixed airline overhead (Debit operating_expenses, Credit cash).
 */
export function postWeeklyOverhead(params: {
  readonly airlineId: AirlineId;
  readonly balances: AirlineLedgerBalances;
  readonly overheadCents?: bigint;
  readonly settlementId: string;
  readonly settledIds?: ReadonlySet<string>;
}): LedgerPostSuccess {
  const overheadCents = params.overheadCents ?? DEFAULT_WEEKLY_OVERHEAD_CENTS;
  assertNonNegativeBigInt(overheadCents, 'overheadCents');
  if (params.settledIds?.has(params.settlementId)) {
    return { ok: true, balances: params.balances, entries: [], skippedDuplicate: true };
  }
  if (overheadCents === 0n) {
    return { ok: true, balances: params.balances, entries: [], skippedDuplicate: false };
  }
  const entries = buildTransactionEntries(params.airlineId, params.settlementId, [
    { account: 'operating_expenses', side: 'debit', amountCents: overheadCents },
    { account: 'cash', side: 'credit', amountCents: overheadCents },
  ]);
  return {
    ok: true,
    balances: applyLedgerEntries(params.balances, entries),
    entries,
    skippedDuplicate: false,
  };
}

/**
 * Posts weekly interest expense on debt principal: round(principal * annualRateBps / (52 * 10000)).
 */
export function postWeeklyInterest(params: {
  readonly airlineId: AirlineId;
  readonly balances: AirlineLedgerBalances;
  readonly principalCents: bigint;
  readonly annualRateBps: bigint;
  readonly settlementId: string;
  readonly settledIds?: ReadonlySet<string>;
}): LedgerPostSuccess {
  assertNonNegativeBigInt(params.principalCents, 'principalCents');
  assertNonNegativeBigInt(params.annualRateBps, 'annualRateBps');
  if (params.settledIds?.has(params.settlementId)) {
    return { ok: true, balances: params.balances, entries: [], skippedDuplicate: true };
  }
  const interestCents = mulDivRoundHalfAwayFromZero(
    params.principalCents,
    params.annualRateBps,
    BigInt(WEEKS_PER_YEAR) * 10_000n,
  );
  if (interestCents === 0n) {
    return { ok: true, balances: params.balances, entries: [], skippedDuplicate: false };
  }
  const entries = buildTransactionEntries(params.airlineId, params.settlementId, [
    { account: 'interest_expense', side: 'debit', amountCents: interestCents },
    { account: 'cash', side: 'credit', amountCents: interestCents },
  ]);
  return {
    ok: true,
    balances: applyLedgerEntries(params.balances, entries),
    entries,
    skippedDuplicate: false,
  };
}

export interface InsolvencyAssessment {
  readonly cashCents: bigint;
  readonly permittedFinancingCents: bigint;
  readonly isDistressed: boolean;
  readonly isInsolvent: boolean;
  readonly shortfallCents: bigint;
}

/**
 * Evaluates distressed negative cash and insolvency per GAME_DESIGN.md §2 & §7.
 * MVP default permittedFinancingCents = 0n (no loans).
 */
export function evaluateInsolvency(
  balances: AirlineLedgerBalances,
  permittedFinancingCents = 0n,
): InsolvencyAssessment {
  assertNonNegativeBigInt(permittedFinancingCents, 'permittedFinancingCents');
  const isDistressed = balances.cash < 0n;
  const availableLiquidity = balances.cash + permittedFinancingCents;
  const isInsolvent = availableLiquidity < 0n;
  const shortfallCents = isInsolvent ? -availableLiquidity : 0n;
  return {
    cashCents: balances.cash,
    permittedFinancingCents,
    isDistressed,
    isInsolvent,
    shortfallCents,
  };
}
