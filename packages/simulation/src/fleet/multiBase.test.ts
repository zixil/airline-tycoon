import { describe, expect, it } from 'vitest';
import {
  CommandSchema,
  MINUTES_PER_DAY,
  MINUTES_PER_WEEK,
  asAircraftTypeId,
  asAirlineId,
  asAirportId,
  asBatchId,
  asCatalogId,
  asCommandId,
  asRevisionId,
  asRotationId,
  asServiceId,
  asSimMinute,
  asWorldId,
  type AircraftTypeFixture,
  type AirportFixture,
  type CatalogBundle,
  type Command,
  type CommandBatch,
} from '@airline-tycoon/shared';
import {
  DEFAULT_BASE_ESTABLISHMENT_COST_CENTS,
  DEFAULT_EXTRA_BASE_WEEKLY_OVERHEAD_CENTS,
  DEFAULT_WEEKLY_OVERHEAD_CENTS,
  advanceWeek,
  applyCommandBatch,
  assertBalancedLedgerEntries,
  computeWorldStateHash,
  createCatalogIndex,
  createInitialWorldState,
  deserializeWorldStateFromJson,
  forecastCommandBatch,
  projectWorldStateForActor,
  serializeWorldStateToJson,
  validateWorldStateInvariants,
  verifyAccountingEquation,
  type WorldState,
} from '../index.js';

const WORLD_ID = asWorldId('w-multibase-1');
const AIRLINE_A = asAirlineId('AL_ALPHA');
const AIRLINE_B = asAirlineId('AL_BRAVO');

const APT_HOME = asAirportId('APT_HOME');
const APT_BASE2 = asAirportId('APT_BASE2');
const APT_BASE3 = asAirportId('APT_BASE3');
const APT_SPOKE = asAirportId('APT_SPOKE');
const APT_CLOSED = asAirportId('APT_CLOSED');

const AC_NB = asAircraftTypeId('AC_NB');

function makeAirport(
  id: ReturnType<typeof asAirportId>,
  iata: string,
  latDeg: number,
  lonDeg: number,
  overrides?: Partial<AirportFixture>,
): AirportFixture {
  return {
    id,
    iataCode: iata,
    icaoCode: `K${iata}`,
    name: `${iata} International`,
    city: iata,
    country: 'US',
    region: 'NA',
    latitudeMicrodeg: Math.round(latDeg * 1_000_000),
    longitudeMicrodeg: Math.round(lonDeg * 1_000_000),
    elevationMeters: 50,
    populationCatchment: 4_000_000,
    incomeIndexBps: 10_000,
    tourismIndexBps: 10_000,
    runwayCount: 2,
    longestRunwayMeters: 3_500,
    runwayEfficiencyBps: 8_500,
    capacityProvenance: 'published',
    capacitySourceVersion: 'test-v1',
    movementsPerHour: 40,
    movementsPer15Minutes: 14,
    departureFeeCents: 25_000,
    arrivalFeeCents: 25_000,
    utcOffsetMinutes: -300,
    ...overrides,
  };
}

function makeCatalog() {
  const aircraftTypes: AircraftTypeFixture[] = [
    {
      id: AC_NB,
      modelCode: 'NB180',
      manufacturer: 'TestAir',
      name: 'Test Narrowbody 180',
      economySeats: 180,
      rangeMeters: 5_000_000,
      cruiseKmh: 840,
      turnaroundMinutes: 45,
      fuelBurnKgPerKmMilli: 2_600,
      fixedFuelKgMilli: 450_000,
      maintenanceCentsPerBlockHour: 95_000,
      crewCentsPerBlockHour: 75_000,
      purchasePriceCents: '2500000000', // $25,000,000
      minRunwayLengthMeters: 2_000,
    },
  ];

  const bundle: CatalogBundle = {
    catalogId: asCatalogId('cat-multibase-test'),
    version: '1.0.0',
    provenance: 'synthetic-test',
    licenseId: 'MIT',
    airports: [
      makeAirport(APT_HOME, 'HOM', 40.6, -73.8),
      makeAirport(APT_BASE2, 'BS2', 41.9, -87.9),
      makeAirport(APT_BASE3, 'BS3', 32.9, -97.0),
      makeAirport(APT_SPOKE, 'SPK', 33.6, -84.4),
      makeAirport(APT_CLOSED, 'CLS', 39.0, -77.0, {
        runwayCount: 0,
        movementsPerHour: 0,
        movementsPer15Minutes: 0,
      }),
    ],
    aircraftTypes,
  };

  return createCatalogIndex(bundle);
}

function makeBatch(
  batchId: string,
  airlineId: ReturnType<typeof asAirlineId>,
  commands: readonly Command[],
  expectedVersion = 0,
): CommandBatch {
  return {
    id: asBatchId(batchId),
    commands: commands.map((command, idx) => ({
      id: asCommandId(`${batchId}-c${String(idx + 1)}`),
      worldId: WORLD_ID,
      airlineId,
      expectedVersion,
      command,
    })),
  };
}

function createWorld(opts?: {
  readonly cashA?: bigint;
  readonly baseEstablishmentCostCents?: bigint;
  readonly extraBaseWeeklyOverheadCents?: bigint;
}): WorldState {
  const catalog = makeCatalog();
  return createInitialWorldState({
    worldId: WORLD_ID,
    ownerId: 'player-1',
    name: 'Multi-Base Test World',
    seed: 'multibase-seed-1',
    catalogId: catalog.catalogId,
    catalogVersion: catalog.version,
    ...(opts?.baseEstablishmentCostCents !== undefined
      ? { baseEstablishmentCostCents: opts.baseEstablishmentCostCents }
      : {}),
    ...(opts?.extraBaseWeeklyOverheadCents !== undefined
      ? { extraBaseWeeklyOverheadCents: opts.extraBaseWeeklyOverheadCents }
      : {}),
    airlines: [
      {
        id: AIRLINE_A,
        name: 'Alpha Airways',
        isHuman: true,
        homeAirportId: APT_HOME,
        ...(opts?.cashA !== undefined ? { startingCashCents: opts.cashA } : {}),
      },
      {
        id: AIRLINE_B,
        name: 'Bravo Air',
        isHuman: false,
        homeAirportId: APT_BASE3,
      },
    ],
  }).state;
}

describe('Multi-Base Support Increment A (Operating Bases, Commands, Overhead & Invariants)', () => {
  it('validates EstablishBase and CloseBase in shared CommandSchema', () => {
    expect(CommandSchema.safeParse({ kind: 'EstablishBase', airportId: 'APT_BASE2' }).success).toBe(
      true,
    );
    expect(CommandSchema.safeParse({ kind: 'CloseBase', airportId: 'APT_BASE2' }).success).toBe(
      true,
    );
    expect(CommandSchema.safeParse({ kind: 'EstablishBase' }).success).toBe(false);
    expect(CommandSchema.safeParse({ kind: 'CloseBase', airportId: '' }).success).toBe(false);
  });

  it('handles EstablishBase success, balanced ledger, INSUFFICIENT_CASH, BASE_ALREADY_EXISTS, ZERO_AIRPORT_CAPACITY, and configurable cost', () => {
    const catalog = makeCatalog();
    const initial = createWorld({ cashA: 2_000_000_000n }); // $20M

    // 1. Zero-capacity airport rejected
    const zeroCap = applyCommandBatch({
      state: initial,
      batch: makeBatch('b-zero', AIRLINE_A, [{ kind: 'EstablishBase', airportId: APT_CLOSED }]),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(zeroCap.ok).toBe(false);
    if (!zeroCap.ok) {
      expect(zeroCap.error.code).toBe('SLOT_LIMIT');
      expect(zeroCap.error.details?.reason).toBe('ZERO_AIRPORT_CAPACITY');
    }

    // 2. Duplicate home base rejected
    const dupHome = applyCommandBatch({
      state: initial,
      batch: makeBatch('b-dup', AIRLINE_A, [{ kind: 'EstablishBase', airportId: APT_HOME }]),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(dupHome.ok).toBe(false);
    if (!dupHome.ok) {
      expect(dupHome.error.code).toBe('INVALID_INPUT');
      expect(dupHome.error.details?.reason).toBe('BASE_ALREADY_EXISTS');
    }

    // 3. Unknown airport rejected
    const unknownApt = applyCommandBatch({
      state: initial,
      batch: makeBatch('b-unk', AIRLINE_A, [
        { kind: 'EstablishBase', airportId: asAirportId('APT_DOES_NOT_EXIST') },
      ]),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(unknownApt.ok).toBe(false);
    if (!unknownApt.ok) {
      expect(unknownApt.error.code).toBe('INVALID_INPUT');
      expect(unknownApt.error.details?.reason).toBe('UNKNOWN_AIRPORT');
    }

    // 4. Success at APT_BASE2 ($15M default fee)
    const okEst = applyCommandBatch({
      state: initial,
      batch: makeBatch('b-est-2', AIRLINE_A, [{ kind: 'EstablishBase', airportId: APT_BASE2 }]),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(okEst.ok).toBe(true);
    if (!okEst.ok) throw new Error(okEst.error.message);

    assertBalancedLedgerEntries(okEst.ledgerEntries);
    expect(okEst.ledgerEntries).toHaveLength(2);
    expect(okEst.ledgerEntries[0]?.account).toBe('operating_expenses');
    expect(okEst.ledgerEntries[0]?.debitCents).toBe(DEFAULT_BASE_ESTABLISHMENT_COST_CENTS);
    expect(okEst.ledgerEntries[1]?.account).toBe('cash');
    expect(okEst.ledgerEntries[1]?.creditCents).toBe(DEFAULT_BASE_ESTABLISHMENT_COST_CENTS);

    const alAfter = okEst.state.airlines[AIRLINE_A];
    expect(alAfter?.operatingBaseIds).toEqual([APT_BASE2, APT_HOME]);
    expect(alAfter?.ledger.cash).toBe(2_000_000_000n - DEFAULT_BASE_ESTABLISHMENT_COST_CENTS);
    expect(alAfter && verifyAccountingEquation(alAfter.ledger)).toBe(true);
    expect(validateWorldStateInvariants({ state: okEst.state, catalog }).ok).toBe(true);

    // 5. Insufficient cash ($5M left < $15M required) for Base #3
    const shortCash = applyCommandBatch({
      state: okEst.state,
      batch: makeBatch('b-short', AIRLINE_A, [{ kind: 'EstablishBase', airportId: APT_BASE3 }]),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(shortCash.ok).toBe(false);
    if (!shortCash.ok) {
      expect(shortCash.error.code).toBe('INSUFFICIENT_CASH');
    }

    // 6. Configurable WorldSettings.baseEstablishmentCostCents works & persists cleanly
    const customCostWorld = createWorld({
      cashA: 500_000_000n, // $5M
      baseEstablishmentCostCents: 300_000_000n, // $3M custom
    });
    const okCustom = applyCommandBatch({
      state: customCostWorld,
      batch: makeBatch('b-custom', AIRLINE_A, [{ kind: 'EstablishBase', airportId: APT_BASE2 }]),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(okCustom.ok).toBe(true);
    if (!okCustom.ok) throw new Error(okCustom.error.message);
    expect(okCustom.state.airlines[AIRLINE_A]?.ledger.cash).toBe(200_000_000n);
    const roundTripped = deserializeWorldStateFromJson(serializeWorldStateToJson(okCustom.state));
    expect(roundTripped.settings.baseEstablishmentCostCents).toBe(300_000_000n);
    expect(computeWorldStateHash(roundTripped)).toBe(computeWorldStateHash(okCustom.state));
  });

  it('rejects BuyAircraft at non-owned base and validates independent 420-minute maintenance at Base #2 via same-batch sequential composition', () => {
    const catalog = makeCatalog();
    const initial = createWorld({ cashA: 10_000_000_000n });

    // 1. BuyAircraft at APT_BASE2 without owning it -> BASE_NOT_OWNED
    const unownedBuy = applyCommandBatch({
      state: initial,
      batch: makeBatch('b-unowned-buy', AIRLINE_A, [
        { kind: 'BuyAircraft', ref: 'ac1', typeId: AC_NB, baseId: APT_BASE2 },
      ]),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(unownedBuy.ok).toBe(false);
    if (!unownedBuy.ok) {
      expect(unownedBuy.error.code).toBe('INVALID_INPUT');
      expect(unownedBuy.error.details?.reason).toBe('BASE_NOT_OWNED');
    }

    // 2. Same-batch atomic [EstablishBase(APT_BASE2), BuyAircraft(ref, AC_NB, APT_BASE2), UpsertService, SetAircraftSchedule]
    //    with a valid 420m+ maintenance window strictly at APT_BASE2 (never visiting APT_HOME!).
    const atomicBatch = makeBatch('b-atomic-base2', AIRLINE_A, [
      { kind: 'EstablishBase', airportId: APT_BASE2 },
      { kind: 'BuyAircraft', ref: 'b2_ac', typeId: AC_NB, baseId: APT_BASE2 },
      {
        kind: 'UpsertService',
        serviceId: asServiceId('SVC_B2_SPK'),
        originId: APT_BASE2,
        destinationId: APT_SPOKE,
        fareCents: 18_000,
      },
      {
        kind: 'UpsertService',
        serviceId: asServiceId('SVC_SPK_B2'),
        originId: APT_SPOKE,
        destinationId: APT_BASE2,
        fareCents: 18_000,
      },
      {
        kind: 'SetAircraftSchedule',
        aircraft: { batchRef: 'b2_ac' },
        revision: {
          revisionId: asRevisionId('REV_B2_W0'),
          effectiveFromMinute: 0,
          rotations: Array.from({ length: 7 }, (_, day) => ({
            rotationId: asRotationId(`ROT_B2_D${String(day)}`),
            aircraft: { batchRef: 'b2_ac' },
            departureMinuteOfWeek: day * MINUTES_PER_DAY + 480,
            legs: [
              { legId: 'L1', serviceId: asServiceId('SVC_B2_SPK'), dwellAfterArrivalMinutes: 45 },
              { legId: 'L2', serviceId: asServiceId('SVC_SPK_B2'), dwellAfterArrivalMinutes: 45 },
            ],
          })),
        },
      },
    ]);

    const atomicRes = applyCommandBatch({
      state: initial,
      batch: atomicBatch,
      catalog,
      nextBoundaryMinute: asSimMinute(0),
      materializeOccurrences: true,
    });
    expect(atomicRes.ok).toBe(true);
    if (!atomicRes.ok) throw new Error(atomicRes.error.message);

    const ac = atomicRes.state.fleet.AC_0001;
    expect(ac?.maintenanceBaseId).toBe(APT_BASE2);
    expect(atomicRes.state.airlines[AIRLINE_A]?.operatingBaseIds).toEqual([APT_BASE2, APT_HOME]);
    expect(validateWorldStateInvariants({ state: atomicRes.state, catalog }).ok).toBe(true);

    // 3. Same-batch schedule lacking 420m maintenance window at APT_BASE2 (e.g., sitting idle at APT_SPOKE instead)
    //    must fail with MAINTENANCE_WINDOW and roll back EstablishBase + BuyAircraft atomically!
    const badMaintBatch = makeBatch('b-bad-maint', AIRLINE_A, [
      { kind: 'EstablishBase', airportId: APT_BASE2 },
      { kind: 'BuyAircraft', ref: 'b2_bad', typeId: AC_NB, baseId: APT_BASE2 },
      {
        kind: 'UpsertService',
        serviceId: asServiceId('SVC_B2_SPK'),
        originId: APT_BASE2,
        destinationId: APT_SPOKE,
        fareCents: 18_000,
      },
      {
        kind: 'UpsertService',
        serviceId: asServiceId('SVC_SPK_B2'),
        originId: APT_SPOKE,
        destinationId: APT_BASE2,
        fareCents: 18_000,
      },
      {
        kind: 'SetAircraftSchedule',
        aircraft: { batchRef: 'b2_bad' },
        revision: {
          revisionId: asRevisionId('REV_BAD_MAINT'),
          effectiveFromMinute: 0,
          rotations: [
            {
              rotationId: asRotationId('ROT_STAY_OUTSTATION'),
              aircraft: { batchRef: 'b2_bad' },
              departureMinuteOfWeek: 0,
              legs: [
                {
                  legId: 'L1',
                  serviceId: asServiceId('SVC_B2_SPK'),
                  // Spends almost the whole week idle at APT_SPOKE, leaving < 420m at APT_BASE2!
                  dwellAfterArrivalMinutes: MINUTES_PER_WEEK - 500,
                },
                {
                  legId: 'L2',
                  serviceId: asServiceId('SVC_SPK_B2'),
                  dwellAfterArrivalMinutes: 45,
                },
              ],
            },
          ],
        },
      },
    ]);

    const badMaintRes = applyCommandBatch({
      state: initial,
      batch: badMaintBatch,
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(badMaintRes.ok).toBe(false);
    if (!badMaintRes.ok) {
      expect(badMaintRes.error.code).toBe('MAINTENANCE_WINDOW');
    }
    // Original state untouched (full rollback)
    expect(initial.airlines[AIRLINE_A]?.operatingBaseIds).toEqual([APT_HOME]);
    expect(Object.keys(initial.fleet)).toHaveLength(0);
  });

  it('charges Base #1 overhead + extra-base weekly overhead at priority 30 and excludes one-off establishment fee from operational CASK', () => {
    const catalog = makeCatalog();
    const initial = createWorld({ cashA: 10_000_000_000n });

    // Week 0: Establish Base #2 and run a daily route so ASK > 0 and CASK is defined.
    const w0Res = advanceWeek({
      state: initial,
      catalog,
      commandBatches: [
        makeBatch('b-w0', AIRLINE_A, [
          { kind: 'EstablishBase', airportId: APT_BASE2 },
          { kind: 'BuyAircraft', ref: 'ac1', typeId: AC_NB, baseId: APT_BASE2 },
          {
            kind: 'UpsertService',
            serviceId: asServiceId('SVC_B2_SPK'),
            originId: APT_BASE2,
            destinationId: APT_SPOKE,
            fareCents: 20_000,
          },
          {
            kind: 'UpsertService',
            serviceId: asServiceId('SVC_SPK_B2'),
            originId: APT_SPOKE,
            destinationId: APT_BASE2,
            fareCents: 20_000,
          },
          {
            kind: 'SetAircraftSchedule',
            aircraft: { batchRef: 'ac1' },
            revision: {
              revisionId: asRevisionId('REV_W0'),
              effectiveFromMinute: 0,
              rotations: Array.from({ length: 7 }, (_, day) => ({
                rotationId: asRotationId(`ROT_D${String(day)}`),
                aircraft: { batchRef: 'ac1' },
                departureMinuteOfWeek: day * MINUTES_PER_DAY + 480,
                legs: [
                  { legId: 'L1', serviceId: asServiceId('SVC_B2_SPK'), dwellAfterArrivalMinutes: 45 },
                  { legId: 'L2', serviceId: asServiceId('SVC_SPK_B2'), dwellAfterArrivalMinutes: 45 },
                ],
              })),
            },
          },
        ]),
      ],
    });

    const repW0A = w0Res.weekReport?.airlines[AIRLINE_A];
    const repW0B = w0Res.weekReport?.airlines[AIRLINE_B];
    expect(repW0A).toBeDefined();
    expect(repW0B).toBeDefined();
    // Single-base airline B pays 500,000 cents; 2-base airline A pays 500,000 + 250,000 = 750,000 cents.
    expect(repW0B?.weeklyOverheadCents).toBe(DEFAULT_WEEKLY_OVERHEAD_CENTS);
    expect(repW0A?.weeklyOverheadCents).toBe(
      DEFAULT_WEEKLY_OVERHEAD_CENTS + DEFAULT_EXTRA_BASE_WEEKLY_OVERHEAD_CENTS,
    );

    // Operational cost & CASK MUST strictly exclude the $15,000,000 one-off base establishment fee!
    expect(repW0A?.operationalCostCents).toBe(
      (repW0A?.legOperatingCostCents ?? 0n) +
        (repW0A?.weeklyOverheadCents ?? 0n) +
        (repW0A?.weeklyDepreciationCents ?? 0n),
    );
    expect(repW0A?.operationalCostCents).toBeLessThan(DEFAULT_BASE_ESTABLISHMENT_COST_CENTS);
    expect(repW0A?.cask).not.toBeNull();

    // Base returns KPI counts arrivals at AC_0001's maintenance base (APT_BASE2)
    expect(repW0A?.baseReturns).toBeGreaterThan(0);

    // Week 1: Establish Base #3 -> 3 operating bases = 500,000 + 2 * 250,000 = 1,000,000 cents/wk
    const w1Res = advanceWeek({
      state: w0Res.state,
      catalog,
      commandBatches: [
        makeBatch('b-w1', AIRLINE_A, [{ kind: 'EstablishBase', airportId: APT_BASE3 }]),
      ],
    });
    expect(w1Res.weekReport?.airlines[AIRLINE_A]?.weeklyOverheadCents).toBe(
      DEFAULT_WEEKLY_OVERHEAD_CENTS + 2n * DEFAULT_EXTRA_BASE_WEEKLY_OVERHEAD_CENTS,
    );
    expect(validateWorldStateInvariants({ state: w1Res.state, catalog }).ok).toBe(true);
  });

  it('enforces CloseBase guards, supports same-batch [SellAircraft, CloseBase], allows EstablishBase -> CloseBase -> EstablishBase re-opening, and supports closing original homeAirportId', () => {
    const catalog = makeCatalog();
    const initial = createWorld({ cashA: 10_000_000_000n });

    // 1. Closing last remaining base -> CANNOT_CLOSE_LAST_BASE
    const closeLast = applyCommandBatch({
      state: initial,
      batch: makeBatch('b-close-last', AIRLINE_A, [{ kind: 'CloseBase', airportId: APT_HOME }]),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(closeLast.ok).toBe(false);
    if (!closeLast.ok) {
      expect(closeLast.error.code).toBe('INVALID_INPUT');
      expect(closeLast.error.details?.reason).toBe('CANNOT_CLOSE_LAST_BASE');
    }

    // 2. Closing non-owned base -> BASE_NOT_OWNED
    const closeUnowned = applyCommandBatch({
      state: initial,
      batch: makeBatch('b-close-unowned', AIRLINE_A, [{ kind: 'CloseBase', airportId: APT_BASE2 }]),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(closeUnowned.ok).toBe(false);
    if (!closeUnowned.ok) {
      expect(closeUnowned.error.code).toBe('INVALID_INPUT');
      expect(closeUnowned.error.details?.reason).toBe('BASE_NOT_OWNED');
    }

    // 3. Establish Base #2 and buy an idle aircraft stationed at Base #2
    const estAndBuy = applyCommandBatch({
      state: initial,
      batch: makeBatch('b-est-buy', AIRLINE_A, [
        { kind: 'EstablishBase', airportId: APT_BASE2 },
        { kind: 'BuyAircraft', ref: 'b2_idle', typeId: AC_NB, baseId: APT_BASE2 },
      ]),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(estAndBuy.ok).toBe(true);
    if (!estAndBuy.ok) throw new Error(estAndBuy.error.message);
    const acAtBase2 = estAndBuy.state.fleet.AC_0001;
    expect(acAtBase2?.maintenanceBaseId).toBe(APT_BASE2);
    if (!acAtBase2) throw new Error('Expected AC_0001');

    // 4. CloseBase(APT_BASE2) rejected while active aircraft is stationed there -> BASE_HAS_AIRCRAFT
    const closeBusy = applyCommandBatch({
      state: estAndBuy.state,
      batch: makeBatch('b-close-busy', AIRLINE_A, [{ kind: 'CloseBase', airportId: APT_BASE2 }]),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(closeBusy.ok).toBe(false);
    if (!closeBusy.ok) {
      expect(closeBusy.error.code).toBe('AIRCRAFT_BUSY');
      expect(closeBusy.error.details?.reason).toBe('BASE_HAS_AIRCRAFT');
      expect(closeBusy.error.details?.aircraftId).toBe(acAtBase2.id);
    }

    // 5. Same-batch atomic [SellAircraft(AC_0001), CloseBase(APT_BASE2)] succeeds cleanly!
    const sellAndClose = applyCommandBatch({
      state: estAndBuy.state,
      batch: makeBatch('b-sell-close', AIRLINE_A, [
        { kind: 'SellAircraft', aircraftId: acAtBase2.id },
        { kind: 'CloseBase', airportId: APT_BASE2 },
      ]),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(sellAndClose.ok).toBe(true);
    if (!sellAndClose.ok) throw new Error(sellAndClose.error.message);
    expect(sellAndClose.state.airlines[AIRLINE_A]?.operatingBaseIds).toEqual([APT_HOME]);
    expect(sellAndClose.state.fleet[acAtBase2.id]?.lifecycle).toBe('sold');
    expect(validateWorldStateInvariants({ state: sellAndClose.state, catalog }).ok).toBe(true);

    // 6. Re-establishing APT_BASE2 with a new commandId charges the establishment fee again (no settlementId collision!)
    const cashBeforeReopen = sellAndClose.state.airlines[AIRLINE_A]?.ledger.cash ?? 0n;
    const reopen = applyCommandBatch({
      state: sellAndClose.state,
      batch: makeBatch('b-reopen-base2', AIRLINE_A, [
        { kind: 'EstablishBase', airportId: APT_BASE2 },
      ]),
      catalog,
      nextBoundaryMinute: asSimMinute(MINUTES_PER_WEEK),
    });
    expect(reopen.ok).toBe(true);
    if (!reopen.ok) throw new Error(reopen.error.message);
    expect(reopen.state.airlines[AIRLINE_A]?.operatingBaseIds).toEqual([APT_BASE2, APT_HOME]);
    expect(reopen.state.airlines[AIRLINE_A]?.ledger.cash).toBe(
      cashBeforeReopen - DEFAULT_BASE_ESTABLISHMENT_COST_CENTS,
    );

    // 7. Closing original homeAirportId after opening Base #2 succeeds when no aircraft use APT_HOME!
    const closeOriginalHome = applyCommandBatch({
      state: reopen.state,
      batch: makeBatch('b-close-orig-home', AIRLINE_A, [
        { kind: 'CloseBase', airportId: APT_HOME },
      ]),
      catalog,
      nextBoundaryMinute: asSimMinute(MINUTES_PER_WEEK),
    });
    expect(closeOriginalHome.ok).toBe(true);
    if (!closeOriginalHome.ok) throw new Error(closeOriginalHome.error.message);
    expect(closeOriginalHome.state.airlines[AIRLINE_A]?.homeAirportId).toBe(APT_HOME);
    expect(closeOriginalHome.state.airlines[AIRLINE_A]?.operatingBaseIds).toEqual([APT_BASE2]);
    expect(validateWorldStateInvariants({ state: closeOriginalHome.state, catalog }).ok).toBe(true);

    // BuyAircraft at the now-closed original homeAirportId must be rejected with BASE_NOT_OWNED
    const buyAtClosedHome = applyCommandBatch({
      state: closeOriginalHome.state,
      batch: makeBatch('b-buy-closed-home', AIRLINE_A, [
        { kind: 'BuyAircraft', ref: 'x', typeId: AC_NB, baseId: APT_HOME },
      ]),
      catalog,
      nextBoundaryMinute: asSimMinute(MINUTES_PER_WEEK),
    });
    expect(buyAtClosedHome.ok).toBe(false);
    if (!buyAtClosedHome.ok) {
      expect(buyAtClosedHome.error.details?.reason).toBe('BASE_NOT_OWNED');
    }

    // Serde round-trip preserves relocated single base [APT_BASE2] != homeAirportId
    const json = serializeWorldStateToJson(closeOriginalHome.state);
    const serializedAirlines = json.airlines as Record<string, Record<string, unknown>>;
    expect(serializedAirlines[AIRLINE_A]?.operatingBaseIds).toEqual([APT_BASE2]);
    // Default single-base rival omits operatingBaseIds from canonical JSON (preserving legacy hashes)
    expect(serializedAirlines[AIRLINE_B]?.operatingBaseIds).toBeUndefined();

    const restored = deserializeWorldStateFromJson(json);
    expect(restored.airlines[AIRLINE_A]?.operatingBaseIds).toEqual([APT_BASE2]);
    expect(restored.airlines[AIRLINE_B]?.operatingBaseIds).toEqual([APT_BASE3]);
    expect(computeWorldStateHash(restored)).toBe(computeWorldStateHash(closeOriginalHome.state));
    expect(validateWorldStateInvariants({ state: restored, catalog }).ok).toBe(true);
  });

  it('enforces operatingBaseIds invariants, public projection exposure, and forecast handling', () => {
    const catalog = makeCatalog();
    const initial = createWorld({ cashA: 10_000_000_000n });

    // Legacy checkpoint JSON without operatingBaseIds deserializes to [homeAirportId] with identical hash
    const rawJson = serializeWorldStateToJson(initial);
    const airlinesJson = rawJson.airlines as Record<string, Record<string, unknown>>;
    expect(airlinesJson[AIRLINE_A]?.operatingBaseIds).toBeUndefined();
    const deserializedLegacy = deserializeWorldStateFromJson(rawJson);
    expect(deserializedLegacy.airlines[AIRLINE_A]?.operatingBaseIds).toEqual([APT_HOME]);
    expect(computeWorldStateHash(deserializedLegacy)).toBe(computeWorldStateHash(initial));

    // Invariant checks: empty, duplicate, unknown airport, and aircraft base mismatch
    const initialA = initial.airlines[AIRLINE_A];
    if (!initialA) throw new Error('Expected AIRLINE_A');

    const emptyBaseState: WorldState = {
      ...initial,
      airlines: {
        ...initial.airlines,
        [AIRLINE_A]: { ...initialA, operatingBaseIds: [] },
      },
    };
    expect(validateWorldStateInvariants({ state: emptyBaseState, catalog }).ok).toBe(false);

    const dupBaseState: WorldState = {
      ...initial,
      airlines: {
        ...initial.airlines,
        [AIRLINE_A]: {
          ...initialA,
          operatingBaseIds: [APT_HOME, APT_HOME],
        },
      },
    };
    expect(validateWorldStateInvariants({ state: dupBaseState, catalog }).ok).toBe(false);

    const unknownBaseState: WorldState = {
      ...initial,
      airlines: {
        ...initial.airlines,
        [AIRLINE_A]: {
          ...initialA,
          operatingBaseIds: [APT_HOME, asAirportId('APT_FAKE')],
        },
      },
    };
    expect(validateWorldStateInvariants({ state: unknownBaseState, catalog }).ok).toBe(false);

    const withPlane = applyCommandBatch({
      state: initial,
      batch: makeBatch('b-plane', AIRLINE_A, [
        { kind: 'EstablishBase', airportId: APT_BASE2 },
        { kind: 'BuyAircraft', ref: 'p1', typeId: AC_NB, baseId: APT_BASE2 },
      ]),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(withPlane.ok).toBe(true);
    if (!withPlane.ok) throw new Error(withPlane.error.message);

    // Tamper operatingBaseIds to remove APT_BASE2 while AC_0001 still has maintenanceBaseId = APT_BASE2
    const withPlaneA = withPlane.state.airlines[AIRLINE_A];
    if (!withPlaneA) throw new Error('Expected AIRLINE_A after BuyAircraft');
    const tamperedState: WorldState = {
      ...withPlane.state,
      airlines: {
        ...withPlane.state.airlines,
        [AIRLINE_A]: {
          ...withPlaneA,
          operatingBaseIds: [APT_HOME],
        },
      },
    };
    const tamperedInv = validateWorldStateInvariants({ state: tamperedState, catalog });
    expect(tamperedInv.ok).toBe(false);

    // Public projection exposes operatingBaseIds publicly for rivals while stripping private cash/ledgers
    const projectedForB = projectWorldStateForActor({
      state: withPlane.state,
      actorAirlineId: AIRLINE_B,
      catalog,
    });
    expect(projectedForB.airlines[AIRLINE_A]?.operatingBaseIds).toEqual([APT_BASE2, APT_HOME]);
    expect(projectedForB.airlines[AIRLINE_A]?.ledger.cash).toBe(0n);
    expect(projectedForB.settledIds.some((s) => s.startsWith(`base-establish:${AIRLINE_A}:`))).toBe(
      false,
    );

    const projectedForA = projectWorldStateForActor({
      state: withPlane.state,
      actorAirlineId: AIRLINE_A,
      catalog,
    });
    expect(projectedForA.settledIds.some((s) => s.startsWith(`base-establish:${AIRLINE_A}:`))).toBe(
      true,
    );

    // Forecast accepts EstablishBase cleanly without mutating state
    const fc = forecastCommandBatch({
      state: initial,
      catalog,
      airlineId: AIRLINE_A,
      batch: makeBatch('b-fc-est', AIRLINE_A, [{ kind: 'EstablishBase', airportId: APT_BASE2 }]),
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(fc.valid).toBe(true);
    expect(fc.airportSlotCurves.some((c) => c.airportId === APT_BASE2)).toBe(true);
  });
});

describe('Multi-Base Increment C (RebaseAircraft & allowAiBaseExpansion canonicalization)', () => {
  it('validates RebaseAircraft schema and omits allowAiBaseExpansion when undefined or false', () => {
    expect(
      CommandSchema.safeParse({
        kind: 'RebaseAircraft',
        aircraftId: 'AC_0001',
        newBaseId: 'APT_BASE2',
      }).success,
    ).toBe(true);
    expect(CommandSchema.safeParse({ kind: 'RebaseAircraft', aircraftId: 'AC_0001' }).success).toBe(
      false,
    );

    const catalog = makeCatalog();
    const wOmitted = createInitialWorldState({
      worldId: WORLD_ID,
      ownerId: 'player-1',
      name: 'Hash Check',
      seed: 'hash-seed',
      catalogId: catalog.catalogId,
      catalogVersion: catalog.version,
      airlines: [{ id: AIRLINE_A, name: 'Alpha', isHuman: true, homeAirportId: APT_HOME }],
    }).state;
    const wFalse = createInitialWorldState({
      worldId: WORLD_ID,
      ownerId: 'player-1',
      name: 'Hash Check',
      seed: 'hash-seed',
      catalogId: catalog.catalogId,
      catalogVersion: catalog.version,
      allowAiBaseExpansion: false,
      airlines: [{ id: AIRLINE_A, name: 'Alpha', isHuman: true, homeAirportId: APT_HOME }],
    }).state;
    const wTrue = createInitialWorldState({
      worldId: WORLD_ID,
      ownerId: 'player-1',
      name: 'Hash Check',
      seed: 'hash-seed',
      catalogId: catalog.catalogId,
      catalogVersion: catalog.version,
      allowAiBaseExpansion: true,
      airlines: [{ id: AIRLINE_A, name: 'Alpha', isHuman: true, homeAirportId: APT_HOME }],
    }).state;

    expect(computeWorldStateHash(wFalse)).toBe(computeWorldStateHash(wOmitted));
    const jsonFalse = serializeWorldStateToJson(wFalse);
    expect((jsonFalse.settings as Record<string, unknown>).allowAiBaseExpansion).toBeUndefined();

    const jsonTrue = serializeWorldStateToJson(wTrue);
    expect((jsonTrue.settings as Record<string, unknown>).allowAiBaseExpansion).toBe(true);
    const restoredTrue = deserializeWorldStateFromJson(jsonTrue);
    expect(restoredTrue.settings.allowAiBaseExpansion).toBe(true);
    expect(computeWorldStateHash(restoredTrue)).toBe(computeWorldStateHash(wTrue));
  });

  it('executes RebaseAircraft cleanly, supports atomic [EstablishBase, RebaseAircraft, CloseBase] and [RebaseAircraft, SetAircraftSchedule], and rejects invalid rebases', () => {
    const catalog = makeCatalog();
    const initial = createWorld({ cashA: 10_000_000_000n });

    // Buy one idle aircraft at APT_HOME
    const bought = applyCommandBatch({
      state: initial,
      batch: makeBatch('b-buy-ac1', AIRLINE_A, [
        { kind: 'BuyAircraft', ref: 'ac1', typeId: AC_NB, baseId: APT_HOME },
      ]),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(bought.ok).toBe(true);
    if (!bought.ok) throw new Error(bought.error.message);
    const ac1 = bought.state.fleet.AC_0001;
    if (!ac1) throw new Error('Expected AC_0001');

    // 1. Reject rebasing to unowned base -> BASE_NOT_OWNED
    const unownedRes = applyCommandBatch({
      state: bought.state,
      batch: makeBatch('b-reb-unowned', AIRLINE_A, [
        { kind: 'RebaseAircraft', aircraftId: ac1.id, newBaseId: APT_BASE2 },
      ]),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(unownedRes.ok).toBe(false);
    if (!unownedRes.ok) {
      expect(unownedRes.error.code).toBe('INVALID_INPUT');
      expect(unownedRes.error.details?.reason).toBe('BASE_NOT_OWNED');
    }

    // 2. Reject rebasing to same base -> SAME_OPERATING_BASE
    const sameBaseRes = applyCommandBatch({
      state: bought.state,
      batch: makeBatch('b-reb-same', AIRLINE_A, [
        { kind: 'RebaseAircraft', aircraftId: ac1.id, newBaseId: APT_HOME },
      ]),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(sameBaseRes.ok).toBe(false);
    if (!sameBaseRes.ok) {
      expect(sameBaseRes.error.code).toBe('INVALID_INPUT');
      expect(sameBaseRes.error.details?.reason).toBe('SAME_OPERATING_BASE');
    }

    // 3. Reject non-owner rebasing -> FORBIDDEN
    const forbiddenRes = applyCommandBatch({
      state: bought.state,
      batch: makeBatch('b-reb-forbid', AIRLINE_B, [
        { kind: 'RebaseAircraft', aircraftId: ac1.id, newBaseId: APT_BASE3 },
      ]),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(forbiddenRes.ok).toBe(false);
    if (!forbiddenRes.ok) {
      expect(forbiddenRes.error.code).toBe('FORBIDDEN');
    }

    // 4. Atomic [EstablishBase(APT_BASE2), RebaseAircraft(AC_0001, APT_BASE2), CloseBase(APT_HOME)]
    const cashBeforeRelocate = bought.state.airlines[AIRLINE_A]?.ledger.cash ?? 0n;
    const relocateBatch = makeBatch('b-relocate-hub', AIRLINE_A, [
      { kind: 'EstablishBase', airportId: APT_BASE2 },
      { kind: 'RebaseAircraft', aircraftId: ac1.id, newBaseId: APT_BASE2 },
      { kind: 'CloseBase', airportId: APT_HOME },
    ]);
    const fcRelocate = forecastCommandBatch({
      state: bought.state,
      catalog,
      airlineId: AIRLINE_A,
      batch: relocateBatch,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(fcRelocate.valid).toBe(true);

    const relocateRes = applyCommandBatch({
      state: bought.state,
      batch: relocateBatch,
      catalog,
      nextBoundaryMinute: asSimMinute(0),
      materializeOccurrences: true,
    });
    expect(relocateRes.ok).toBe(true);
    if (!relocateRes.ok) throw new Error(relocateRes.error.message);

    // Zero fee for RebaseAircraft (only EstablishBase fee charged)
    expect(relocateRes.state.airlines[AIRLINE_A]?.ledger.cash).toBe(
      cashBeforeRelocate - DEFAULT_BASE_ESTABLISHMENT_COST_CENTS,
    );
    expect(relocateRes.state.airlines[AIRLINE_A]?.operatingBaseIds).toEqual([APT_BASE2]);
    expect(relocateRes.state.fleet.AC_0001?.maintenanceBaseId).toBe(APT_BASE2);
    expect(relocateRes.state.fleet.AC_0001?.currentAirportId).toBe(APT_BASE2);
    expect(relocateRes.state.fleet.AC_0001?.rebasedAtMinute).toBe(0);
    expect(validateWorldStateInvariants({ state: relocateRes.state, catalog }).ok).toBe(true);

    // 5. Atomic [EstablishBase(APT_BASE3), RebaseAircraft(AC_0001, APT_BASE3), UpsertService..., SetAircraftSchedule(from APT_BASE3)]
    const rebaseAndScheduleRes = applyCommandBatch({
      state: relocateRes.state,
      batch: makeBatch('b-rebase-sched', AIRLINE_A, [
        { kind: 'EstablishBase', airportId: APT_BASE3 },
        { kind: 'RebaseAircraft', aircraftId: ac1.id, newBaseId: APT_BASE3 },
        {
          kind: 'UpsertService',
          serviceId: asServiceId('SVC_B3_SPK'),
          originId: APT_BASE3,
          destinationId: APT_SPOKE,
          fareCents: 19_000,
        },
        {
          kind: 'UpsertService',
          serviceId: asServiceId('SVC_SPK_B3'),
          originId: APT_SPOKE,
          destinationId: APT_BASE3,
          fareCents: 19_000,
        },
        {
          kind: 'SetAircraftSchedule',
          aircraft: { aircraftId: ac1.id },
          revision: {
            revisionId: asRevisionId('REV_B3_W0'),
            effectiveFromMinute: 0,
            rotations: [
              {
                rotationId: asRotationId('ROT_B3_WED'),
                aircraft: { aircraftId: ac1.id },
                departureMinuteOfWeek: 2 * MINUTES_PER_DAY + 480,
                legs: [
                  { legId: 'L1', serviceId: asServiceId('SVC_B3_SPK'), dwellAfterArrivalMinutes: 45 },
                  { legId: 'L2', serviceId: asServiceId('SVC_SPK_B3'), dwellAfterArrivalMinutes: 45 },
                ],
              },
            ],
          },
        },
      ]),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
      materializeOccurrences: true,
    });
    expect(rebaseAndScheduleRes.ok).toBe(true);
    if (!rebaseAndScheduleRes.ok) throw new Error(rebaseAndScheduleRes.error.message);
    expect(rebaseAndScheduleRes.state.fleet.AC_0001?.maintenanceBaseId).toBe(APT_BASE3);
    expect(validateWorldStateInvariants({ state: rebaseAndScheduleRes.state, catalog }).ok).toBe(true);

    // 6. Reject rebasing while aircraft has an active schedule -> AIRCRAFT_HAS_ACTIVE_SCHEDULE
    const busySchedRes = applyCommandBatch({
      state: rebaseAndScheduleRes.state,
      batch: makeBatch('b-reb-busy', AIRLINE_A, [
        { kind: 'RebaseAircraft', aircraftId: ac1.id, newBaseId: APT_BASE2 },
      ]),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(busySchedRes.ok).toBe(false);
    if (!busySchedRes.ok) {
      expect(busySchedRes.error.code).toBe('AIRCRAFT_BUSY');
      expect(busySchedRes.error.details?.reason).toBe('AIRCRAFT_HAS_ACTIVE_SCHEDULE');
    }

    // 7. Advance 1 full week so flights fly & settle at APT_BASE3, then test atomic Clear & Rebase back to APT_BASE2!
    const w0 = advanceWeek({
      state: rebaseAndScheduleRes.state,
      catalog,
    });
    expect(validateWorldStateInvariants({ state: w0.state, catalog }).ok).toBe(true);

    const clearAndRebase = applyCommandBatch({
      state: w0.state,
      batch: makeBatch('b-clear-rebase', AIRLINE_A, [
        {
          kind: 'SetAircraftSchedule',
          aircraft: { aircraftId: ac1.id },
          revision: {
            revisionId: asRevisionId('REV_CLEAR_W1'),
            effectiveFromMinute: MINUTES_PER_WEEK,
            rotations: [],
          },
        },
        { kind: 'RebaseAircraft', aircraftId: ac1.id, newBaseId: APT_BASE2 },
        { kind: 'CloseBase', airportId: APT_BASE3 },
      ]),
      catalog,
      nextBoundaryMinute: asSimMinute(MINUTES_PER_WEEK),
      materializeOccurrences: true,
    });
    expect(clearAndRebase.ok).toBe(true);
    if (!clearAndRebase.ok) throw new Error(clearAndRebase.error.message);
    expect(clearAndRebase.state.fleet.AC_0001?.maintenanceBaseId).toBe(APT_BASE2);
    expect(clearAndRebase.state.fleet.AC_0001?.currentAirportId).toBe(APT_BASE2);
    expect(clearAndRebase.state.fleet.AC_0001?.rebasedAtMinute).toBe(MINUTES_PER_WEEK);
    expect(clearAndRebase.state.airlines[AIRLINE_A]?.operatingBaseIds).toEqual([APT_BASE2]);
    // Invariants & serde round-trip pass even though Week 0 settled legs ended at APT_BASE3!
    expect(validateWorldStateInvariants({ state: clearAndRebase.state, catalog }).ok).toBe(true);
    const roundTripped = deserializeWorldStateFromJson(
      serializeWorldStateToJson(clearAndRebase.state),
    );
    expect(roundTripped.fleet.AC_0001?.rebasedAtMinute).toBe(MINUTES_PER_WEEK);
    expect(computeWorldStateHash(roundTripped)).toBe(computeWorldStateHash(clearAndRebase.state));

    // 8. Reject rebasing a retiring aircraft -> AIRCRAFT_NOT_ACTIVE
    const withBase3Again = applyCommandBatch({
      state: clearAndRebase.state,
      batch: makeBatch('b-retire-prep', AIRLINE_A, [
        { kind: 'EstablishBase', airportId: APT_BASE3 },
        {
          kind: 'RetireAircraft',
          aircraftId: ac1.id,
          effectiveFromMinute: MINUTES_PER_WEEK * 2,
        },
      ]),
      catalog,
      nextBoundaryMinute: asSimMinute(MINUTES_PER_WEEK),
    });
    expect(withBase3Again.ok).toBe(true);
    if (!withBase3Again.ok) throw new Error(withBase3Again.error.message);

    const retiringRes = applyCommandBatch({
      state: withBase3Again.state,
      batch: makeBatch('b-reb-retiring', AIRLINE_A, [
        { kind: 'RebaseAircraft', aircraftId: ac1.id, newBaseId: APT_BASE3 },
      ]),
      catalog,
      nextBoundaryMinute: asSimMinute(MINUTES_PER_WEEK),
    });
    expect(retiringRes.ok).toBe(false);
    if (!retiringRes.ok) {
      expect(retiringRes.error.code).toBe('AIRCRAFT_BUSY');
      expect(retiringRes.error.details?.reason).toBe('AIRCRAFT_NOT_ACTIVE');
    }
  });
});
