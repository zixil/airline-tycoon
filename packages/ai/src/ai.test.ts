import { describe, expect, it } from 'vitest';
import {
  CatalogBundleSchema,
  MINUTES_PER_WEEK,
  asAirlineId,
  asAirportId,
  asBatchId,
  asBookingId,
  asCatalogId,
  asCohortId,
  asCommandId,
  asCostFixed,
  asRevisionId,
  asRotationId,
  asServiceId,
  asSimMinute,
  asThroughServiceId,
  asWorldId,
  createSeededRng,
  type AirportFixture,
  type CatalogBundle,
  type CommandBatch,
} from '@airline-tycoon/shared';
import {
  EVENT_PRIORITY,
  RULES_VERSION,
  STATE_SCHEMA_VERSION,
  WORLD_EPOCH_MINUTE,
  applyCommandBatch,
  computeWeeklyDepreciationCents,
  computeWorldStateHash,
  createCatalogIndex,
  createEmptyWeeklyBucket,
  createInitialWorldState,
  enqueueCommandBatch,
  refreshMaterializedOccurrences,
  validateWorldStateInvariants,
  type AirlineWeekReport,
  type BookingManifestState,
  type CatalogIndex,
  type CommercialServiceState,
  type WorldState,
} from '@airline-tycoon/simulation';
import {
  AI_PERSONALITIES,
  AI_POLICY_VERSION,
  DEFAULT_AI_WEIGHTS,
  DIFFICULTY_BUDGETS,
  MIN_AI_ACCEPT_SCORE_COST,
  buildAiPlanningSnapshot,
  compareScoredAiCandidates,
  createAiRoundBaselineCache,
  createEmptyAiContext,
  evaluateAiCandidateForecast,
  generateAiCandidatePlans,
  planRivalAirlineWeek,
  proposeNonDestructiveNearestSlotRotations,
  scoreAiCandidateForecast,
  serializeAiDecisionLogToOperationalMeta,
  type AiCandidatePlan,
} from './index.js';

const M0_CATALOG_BUNDLE: CatalogBundle = CatalogBundleSchema.parse({
  catalogId: 'cat-m3a-synthetic-v1',
  version: '1.0.0-m3a',
  provenance: 'synthetic-m3a-ai-unit-fixture',
  licenseId: 'PROJECT-SYNTHETIC-M3A',
  airports: [
    {
      id: 'APT_WST',
      iataCode: 'WST',
      icaoCode: 'KWST',
      name: 'Westgate International',
      city: 'Westgate',
      country: 'Pacifica',
      region: 'NA',
      latitudeMicrodeg: 37_621_313,
      longitudeMicrodeg: -122_378_955,
      elevationMeters: 4,
      populationCatchment: 5_200_000,
      incomeIndexBps: 12_500,
      tourismIndexBps: 11_500,
      runwayCount: 3,
      longestRunwayMeters: 3600,
      runwayEfficiencyBps: 8500,
      capacityProvenance: 'published',
      capacitySourceVersion: 'synthetic-v1',
      movementsPerHour: 96,
      movementsPer15Minutes: 30,
      departureFeeCents: 185_000,
      arrivalFeeCents: 185_000,
      utcOffsetMinutes: -480,
    },
    {
      id: 'APT_MID',
      iataCode: 'MID',
      icaoCode: 'KMID',
      name: 'Highlands Junction',
      city: 'Highlands',
      country: 'Pacifica',
      region: 'NA',
      latitudeMicrodeg: 39_856_096,
      longitudeMicrodeg: -104_673_737,
      elevationMeters: 1655,
      populationCatchment: 4_100_000,
      incomeIndexBps: 11_800,
      tourismIndexBps: 11_200,
      runwayCount: 3,
      longestRunwayMeters: 3500,
      runwayEfficiencyBps: 8500,
      capacityProvenance: 'estimated',
      capacitySourceVersion: 'synthetic-v1',
      movementsPerHour: 84,
      movementsPer15Minutes: 28,
      departureFeeCents: 140_000,
      arrivalFeeCents: 140_000,
      utcOffsetMinutes: -420,
    },
    {
      id: 'APT_EST',
      iataCode: 'EST',
      icaoCode: 'KEST',
      name: 'Eastport Harbor',
      city: 'Eastport',
      country: 'Atlantica',
      region: 'NA',
      latitudeMicrodeg: 40_641_311,
      longitudeMicrodeg: -73_778_139,
      elevationMeters: 4,
      populationCatchment: 8_200_000,
      incomeIndexBps: 13_000,
      tourismIndexBps: 12_000,
      runwayCount: 2,
      longestRunwayMeters: 3400,
      runwayEfficiencyBps: 8500,
      capacityProvenance: 'estimated',
      capacitySourceVersion: 'synthetic-v1',
      movementsPerHour: 68,
      movementsPer15Minutes: 23,
      departureFeeCents: 210_000,
      arrivalFeeCents: 210_000,
      utcOffsetMinutes: -300,
    },
    {
      id: 'APT_LON',
      iataCode: 'LON',
      icaoCode: 'ELON',
      name: 'Meridian Central',
      city: 'Meridian',
      country: 'Albion',
      region: 'EU',
      latitudeMicrodeg: 51_470_022,
      longitudeMicrodeg: -454_295,
      elevationMeters: 25,
      populationCatchment: 7_600_000,
      incomeIndexBps: 12_800,
      tourismIndexBps: 13_500,
      runwayCount: 2,
      longestRunwayMeters: 3900,
      runwayEfficiencyBps: 9000,
      capacityProvenance: 'published',
      capacitySourceVersion: 'synthetic-v1',
      movementsPerHour: 72,
      movementsPer15Minutes: 24,
      departureFeeCents: 240_000,
      arrivalFeeCents: 240_000,
      utcOffsetMinutes: 0,
    },
    {
      id: 'APT_CEN',
      iataCode: 'CEN',
      icaoCode: 'ECEN',
      name: 'Centralia Hub',
      city: 'Centralia',
      country: 'Mitteleuropa',
      region: 'EU',
      latitudeMicrodeg: 50_037_933,
      longitudeMicrodeg: 8_562_152,
      elevationMeters: 111,
      populationCatchment: 5_400_000,
      incomeIndexBps: 11_800,
      tourismIndexBps: 10_000,
      runwayCount: 2,
      longestRunwayMeters: 4000,
      runwayEfficiencyBps: 8500,
      capacityProvenance: 'estimated',
      capacitySourceVersion: 'synthetic-v1',
      movementsPerHour: 68,
      movementsPer15Minutes: 23,
      departureFeeCents: 195_000,
      arrivalFeeCents: 195_000,
      utcOffsetMinutes: 60,
    },
    {
      id: 'APT_PAR',
      iataCode: 'PAR',
      icaoCode: 'EPAR',
      name: 'Lutetia Metro',
      city: 'Lutetia',
      country: 'Gallia',
      region: 'EU',
      latitudeMicrodeg: 49_009_691,
      longitudeMicrodeg: 2_547_925,
      elevationMeters: 119,
      populationCatchment: 6_800_000,
      incomeIndexBps: 12_400,
      tourismIndexBps: 13_800,
      runwayCount: 2,
      longestRunwayMeters: 3600,
      runwayEfficiencyBps: 8500,
      capacityProvenance: 'estimated',
      capacitySourceVersion: 'synthetic-v1',
      movementsPerHour: 68,
      movementsPer15Minutes: 23,
      departureFeeCents: 185_000,
      arrivalFeeCents: 185_000,
      utcOffsetMinutes: 60,
    },
    {
      id: 'APT_SHN',
      iataCode: 'SHN',
      icaoCode: 'ZSHN',
      name: 'Eastern Bay International',
      city: 'Dongwan',
      country: 'Huaxia',
      region: 'AS',
      latitudeMicrodeg: 31_144_344,
      longitudeMicrodeg: 121_808_273,
      elevationMeters: 4,
      populationCatchment: 14_200_000,
      incomeIndexBps: 10_800,
      tourismIndexBps: 11_200,
      runwayCount: 3,
      longestRunwayMeters: 3800,
      runwayEfficiencyBps: 8500,
      capacityProvenance: 'estimated',
      capacitySourceVersion: 'synthetic-v1',
      movementsPerHour: 102,
      movementsPer15Minutes: 34,
      departureFeeCents: 160_000,
      arrivalFeeCents: 160_000,
      utcOffsetMinutes: 480,
    },
  ],
  aircraftTypes: [
    {
      id: 'AC_REG_70',
      modelCode: 'SYN-R70',
      manufacturer: 'AeroSynth',
      name: 'Regional Prop 70',
      economySeats: 72,
      rangeMeters: 1_800_000,
      cruiseKmh: 540,
      turnaroundMinutes: 25,
      fuelBurnKgPerKmMilli: 1800,
      fixedFuelKgMilli: 150_000,
      maintenanceCentsPerBlockHour: 95_000,
      crewCentsPerBlockHour: 70_000,
      purchasePriceCents: '2200000000',
      minRunwayLengthMeters: 1400,
    },
    {
      id: 'AC_NB_180',
      modelCode: 'SYN-N180',
      manufacturer: 'AeroSynth',
      name: 'Narrowbody 180',
      economySeats: 180,
      rangeMeters: 5_800_000,
      cruiseKmh: 840,
      turnaroundMinutes: 40,
      fuelBurnKgPerKmMilli: 2650,
      fixedFuelKgMilli: 320_000,
      maintenanceCentsPerBlockHour: 185_000,
      crewCentsPerBlockHour: 135_000,
      purchasePriceCents: '5200000000',
      minRunwayLengthMeters: 2000,
    },
    {
      id: 'AC_NB_220LR',
      modelCode: 'SYN-N220LR',
      manufacturer: 'AeroSynth',
      name: 'Narrowbody 220 Long Range',
      economySeats: 216,
      rangeMeters: 8_200_000,
      cruiseKmh: 860,
      turnaroundMinutes: 45,
      fuelBurnKgPerKmMilli: 2850,
      fixedFuelKgMilli: 360_000,
      maintenanceCentsPerBlockHour: 210_000,
      crewCentsPerBlockHour: 150_000,
      purchasePriceCents: '6800000000',
      minRunwayLengthMeters: 2300,
    },
    {
      id: 'AC_WB_340',
      modelCode: 'SYN-W340',
      manufacturer: 'Continental',
      name: 'Widebody 340',
      economySeats: 340,
      rangeMeters: 14_200_000,
      cruiseKmh: 905,
      turnaroundMinutes: 75,
      fuelBurnKgPerKmMilli: 5600,
      fixedFuelKgMilli: 750_000,
      maintenanceCentsPerBlockHour: 420_000,
      crewCentsPerBlockHour: 260_000,
      purchasePriceCents: '14500000000',
      minRunwayLengthMeters: 2800,
    },
  ],
});

function must<T>(value: T | undefined | null, label = 'value'): T {
  if (value === undefined || value === null) {
    throw new Error(`Expected defined ${label}`);
  }
  return value;
}

function buildTestCatalog(overrideAirports?: readonly AirportFixture[]): CatalogIndex {
  if (!overrideAirports) {
    return createCatalogIndex(M0_CATALOG_BUNDLE);
  }
  return createCatalogIndex({
    ...M0_CATALOG_BUNDLE,
    catalogId: asCatalogId('cat-m3a-override'),
    airports: [...overrideAirports],
  });
}

function createTwoAirlineWorld(params?: {
  readonly seed?: string;
  readonly aiCashCents?: bigint;
  readonly playerCashCents?: bigint;
  readonly aiHomeAirportId?: string;
  readonly playerHomeAirportId?: string;
  readonly playerOperatingBaseIds?: readonly string[];
  readonly simMinute?: number;
  readonly catalogBundle?: CatalogBundle;
}): {
  readonly state: WorldState;
  readonly playerId: ReturnType<typeof asAirlineId>;
  readonly aiId: ReturnType<typeof asAirlineId>;
} {
  const bundle = params?.catalogBundle ?? M0_CATALOG_BUNDLE;
  const playerId = asAirlineId('AIRLINE_PLAYER');
  const aiId = asAirlineId('AIRLINE_AI_1');

  const init = createInitialWorldState({
    worldId: asWorldId('w-m3a-test'),
    ownerId: 'local-player',
    name: 'M3-A Test World',
    seed: params?.seed ?? 'm3a-deterministic-seed',
    catalogId: bundle.catalogId,
    catalogVersion: bundle.version,
    airlines: [
      {
        id: playerId,
        name: 'Player Airways',
        isHuman: true,
        homeAirportId: asAirportId(params?.playerHomeAirportId ?? 'APT_EST'),
        ...(params?.playerOperatingBaseIds !== undefined
          ? { operatingBaseIds: params.playerOperatingBaseIds.map((id) => asAirportId(id)) }
          : {}),
        ...(params?.playerCashCents !== undefined
          ? { startingCashCents: params.playerCashCents }
          : {}),
      },
      {
        id: aiId,
        name: 'Meridian Rival AI',
        isHuman: false,
        homeAirportId: asAirportId(params?.aiHomeAirportId ?? 'APT_WST'),
        ...(params?.aiCashCents !== undefined ? { startingCashCents: params.aiCashCents } : {}),
      },
    ],
  });

  const simMin = asSimMinute(params?.simMinute ?? 0);
  const state: WorldState =
    Number(simMin) === 0
      ? init.state
      : {
          ...init.state,
          clock: {
            simMinute: simMin,
            phase: EVENT_PRIORITY.ACCOUNTING_CLOSE_AND_AI_PLANNING,
            sequence: 0,
          },
          cohortGenerationWatermarkMinute: simMin,
        };

  return { state, playerId, aiId };
}

describe('packages/ai M3-A Pure Deterministic Rival AI Engine', () => {
  it('preserves M0 boundary shell exports and rule-version pin', () => {
    expect(AI_POLICY_VERSION).toBe(RULES_VERSION);
    expect(DEFAULT_AI_WEIGHTS.maxAcceptedActionsPerWeek).toBe(3);

    const ctx = createEmptyAiContext({
      worldId: asWorldId('w-ai-smoke'),
      rulesVersion: RULES_VERSION,
      schemaVersion: STATE_SCHEMA_VERSION,
      catalogId: asCatalogId('cat-m0'),
      simMinute: WORLD_EPOCH_MINUTE,
      currentVersion: 0,
      status: 'READY',
      rng: createSeededRng('ai-smoke').snapshot(),
      settings: { maxPartnersPerAirline: 3 },
    });
    expect(ctx.emptyPlan).toEqual([]);
  });

  it('expands from $100m cash and zero aircraft via atomic BuyAircraft + route schedule plans and composes up to 3 actions', () => {
    const catalog = buildTestCatalog();
    const { state, aiId } = createTwoAirlineWorld({
      seed: 'zero-fleet-expansion-seed',
      aiHomeAirportId: 'APT_WST',
    });

    expect(Object.keys(state.fleet)).toHaveLength(0);
    const snapshot = buildAiPlanningSnapshot(state, aiId, { catalog });
    expect(snapshot.self.fleet).toHaveLength(0);
    expect(snapshot.self.cashCents).toBe(10_000_000_000n);

    const result1 = planRivalAirlineWeek({
      snapshot,
      catalog,
      difficulty: 'normal',
      personalityId: 'balanced',
    });

    // Replay determinism check: second call must return identical batches and decision log.
    const result2 = planRivalAirlineWeek({
      snapshot,
      catalog,
      difficulty: 'normal',
      personalityId: 'balanced',
    });
    expect(result2.acceptedBatches).toEqual(result1.acceptedBatches);
    expect(result2.decisionLog).toEqual(result1.decisionLog);

    expect(result1.acceptedBatches.length).toBeGreaterThanOrEqual(1);
    expect(result1.acceptedBatches.length).toBeLessThanOrEqual(3);

    // Every accepted batch from a zero-aircraft start must be an atomic investment plan
    // combining BuyAircraft (ref) + UpsertService(s) + SetAircraftSchedule ({ batchRef })
    // and include straight-line weekly depreciation in its profit delta.
    for (const batch of result1.acceptedBatches) {
      const kinds = batch.commands.map((c) => c.command.kind);
      expect(kinds[0]).toBe('BuyAircraft');
      expect(kinds).toContain('UpsertService');
      expect(kinds[kinds.length - 1]).toBe('SetAircraftSchedule');

      const buyCmd = batch.commands[0]?.command;
      const schedCmd = batch.commands[batch.commands.length - 1]?.command;
      if (buyCmd?.kind === 'BuyAircraft' && schedCmd?.kind === 'SetAircraftSchedule') {
        expect(schedCmd.aircraft).toEqual({ batchRef: buyCmd.ref });

        const acType = catalog.aircraftTypes.get(buyCmd.typeId);
        expect(acType).toBeDefined();
        if (acType) {
          const expectedWeeklyDepr = computeWeeklyDepreciationCents(
            BigInt(acType.purchasePriceCents),
            0n,
          );
          const acceptedLog = result1.decisionLog.evaluations.find(
            (e) => e.batchId === batch.id && e.outcome === 'accepted',
          );
          expect(acceptedLog).toBeDefined();
          expect(acceptedLog?.expectedWeeklyDepreciationDeltaCents).toBe(expectedWeeklyDepr);
          expect(acceptedLog?.score?.totalScoreCost).toBeGreaterThan(MIN_AI_ACCEPT_SCORE_COST);
        }
      }
    }

    // Apply all accepted batches sequentially to authoritative WorldState and verify full world invariants.
    let appliedState = state;
    for (const batch of result1.acceptedBatches) {
      const stepRes = applyCommandBatch({
        state: appliedState,
        batch,
        catalog,
        nextBoundaryMinute: snapshot.nextBoundaryMinute,
      });
      expect(stepRes.ok).toBe(true);
      if (stepRes.ok) {
        appliedState = stepRes.state;
      }
    }

    expect(Object.keys(appliedState.fleet).length).toBe(result1.acceptedBatches.length);
    const inv = validateWorldStateInvariants({ state: appliedState, catalog });
    expect(inv).toEqual({ ok: true });
  });

  it('generates and validates triangle rotations (Base -> A -> B -> Base) with UpsertThroughService and non-destructive nearest-slot shifting', () => {
    // Tighten APT_WST movementsPer15Minutes to 2 so saturating 07:00 forces a non-destructive slot shift.
    const tightenedAirports: AirportFixture[] = M0_CATALOG_BUNDLE.airports.map((apt) =>
      apt.id === 'APT_WST'
        ? {
            ...apt,
            movementsPerHour: 24,
            movementsPer15Minutes: 2,
          }
        : apt,
    );
    const catalogBundle: CatalogBundle = {
      ...M0_CATALOG_BUNDLE,
      catalogId: asCatalogId('cat-m3a-triangle-slots'),
      airports: tightenedAirports,
    };
    const catalog = createCatalogIndex(catalogBundle);

    const { state: baseState, playerId, aiId } = createTwoAirlineWorld({
      seed: 'triangle-slot-shift-seed',
      aiHomeAirportId: 'APT_WST',
      playerHomeAirportId: 'APT_EST',
      playerOperatingBaseIds: ['APT_EST', 'APT_WST'],
      playerCashCents: 15_000_000_000n,
      catalogBundle,
    });

    // Player already occupies both 15-minute slots at APT_WST Monday 07:00 local (15:00 UTC = minute 900)
    // with two existing flights departing at UTC minute 900.
    const playerSetupBatch: CommandBatch = {
      id: asBatchId('b-player-saturate-wst-0700'),
      commands: [
        {
          id: asCommandId('cmd-p-buy-1'),
          worldId: baseState.worldId,
          airlineId: playerId,
          expectedVersion: 0,
          command: {
            kind: 'BuyAircraft',
            ref: 'p1',
            typeId: must(M0_CATALOG_BUNDLE.aircraftTypes[1]).id,
            baseId: asAirportId('APT_WST'),
          },
        },
        {
          id: asCommandId('cmd-p-buy-2'),
          worldId: baseState.worldId,
          airlineId: playerId,
          expectedVersion: 0,
          command: {
            kind: 'BuyAircraft',
            ref: 'p2',
            typeId: must(M0_CATALOG_BUNDLE.aircraftTypes[1]).id,
            baseId: asAirportId('APT_WST'),
          },
        },
        {
          id: asCommandId('cmd-p-svc-out'),
          worldId: baseState.worldId,
          airlineId: playerId,
          expectedVersion: 0,
          command: {
            kind: 'UpsertService',
            serviceId: asServiceId('svc:player:WST:EST'),
            originId: asAirportId('APT_WST'),
            destinationId: asAirportId('APT_EST'),
            fareCents: 55_000,
          },
        },
        {
          id: asCommandId('cmd-p-svc-back'),
          worldId: baseState.worldId,
          airlineId: playerId,
          expectedVersion: 0,
          command: {
            kind: 'UpsertService',
            serviceId: asServiceId('svc:player:EST:WST'),
            originId: asAirportId('APT_EST'),
            destinationId: asAirportId('APT_WST'),
            fareCents: 55_000,
          },
        },
        {
          id: asCommandId('cmd-p-sched-1'),
          worldId: baseState.worldId,
          airlineId: playerId,
          expectedVersion: 0,
          command: {
            kind: 'SetAircraftSchedule',
            aircraft: { batchRef: 'p1' },
            revision: {
              revisionId: asRevisionId('rev:p1:0'),
              effectiveFromMinute: 0,
              rotations: [
                {
                  rotationId: asRotationId('rot:p1:mon'),
                  aircraft: { batchRef: 'p1' },
                  departureMinuteOfWeek: 900, // 07:00 local Monday at APT_WST (UTC-8)
                  legs: [
                    {
                      legId: 'l1',
                      serviceId: asServiceId('svc:player:WST:EST'),
                      dwellAfterArrivalMinutes: 45,
                    },
                    {
                      legId: 'l2',
                      serviceId: asServiceId('svc:player:EST:WST'),
                      dwellAfterArrivalMinutes: 45,
                    },
                  ],
                },
              ],
            },
          },
        },
        {
          id: asCommandId('cmd-p-sched-2'),
          worldId: baseState.worldId,
          airlineId: playerId,
          expectedVersion: 0,
          command: {
            kind: 'SetAircraftSchedule',
            aircraft: { batchRef: 'p2' },
            revision: {
              revisionId: asRevisionId('rev:p2:0'),
              effectiveFromMinute: 0,
              rotations: [
                {
                  rotationId: asRotationId('rot:p2:mon'),
                  aircraft: { batchRef: 'p2' },
                  departureMinuteOfWeek: 902, // 07:02 local Monday -> C15=2 window [900, 915) is now FULL!
                  legs: [
                    {
                      legId: 'l1',
                      serviceId: asServiceId('svc:player:WST:EST'),
                      dwellAfterArrivalMinutes: 45,
                    },
                    {
                      legId: 'l2',
                      serviceId: asServiceId('svc:player:EST:WST'),
                      dwellAfterArrivalMinutes: 45,
                    },
                  ],
                },
              ],
            },
          },
        },
      ],
    };

    const playerApplied = applyCommandBatch({
      state: baseState,
      batch: playerSetupBatch,
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(playerApplied.ok).toBe(true);
    if (!playerApplied.ok) return;

    // Activate player's revision at minute 0 so it is public on the active timetable.
    const stateWithSaturated0700: WorldState = {
      ...playerApplied.state,
      schedules: Object.fromEntries(
        Object.entries(playerApplied.state.schedules).map(([k, s]) => [
          k,
          {
            ...s,
            activeRevision: s.pendingRevisions[0] ?? s.activeRevision,
            pendingRevisions: [],
          },
        ]),
      ),
    };

    const snapshot = buildAiPlanningSnapshot(stateWithSaturated0700, aiId, { catalog });
    const rng = createSeededRng('triangle-gen-test');
    const candidates = generateAiCandidatePlans({
      snapshot,
      workingState: snapshot.sandboxState,
      catalog,
      personality: AI_PERSONALITIES.hub_connector,
      budget: DIFFICULTY_BUDGETS.hard,
      rng,
      roundIndex: 1,
      preExistingOwnAircraftIds: new Set(),
      isDistressed: false,
    });

    const triangleCandidates = candidates.filter((c) => c.topology === 'triangle');
    expect(triangleCandidates.length).toBeGreaterThan(0);

    // At least one triangle candidate must pair an UpsertThroughService command and pass full shared validation.
    const triangleWithThrough = triangleCandidates.find((c) =>
      c.batch.commands.some((cmd) => cmd.command.kind === 'UpsertThroughService'),
    );
    expect(triangleWithThrough).toBeDefined();
    if (!triangleWithThrough) return;

    const schedCmd = triangleWithThrough.batch.commands.find(
      (cmd) => cmd.command.kind === 'SetAircraftSchedule',
    )?.command;
    expect(schedCmd?.kind).toBe('SetAircraftSchedule');
    if (schedCmd?.kind === 'SetAircraftSchedule') {
      expect(schedCmd.revision.rotations[0]?.legs).toHaveLength(3);
    }

    const validRes = applyCommandBatch({
      state: stateWithSaturated0700,
      batch: triangleWithThrough.batch,
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(validRes.ok).toBe(true);

    // Direct verification that requesting Monday 07:00 (UTC 900) shifts non-destructively outside [888, 915)
    // without touching existing player rotations at 900 and 902.
    const acType = must(catalog.aircraftTypes.get(must(M0_CATALOG_BUNDLE.aircraftTypes[1]).id));
    const shifted = proposeNonDestructiveNearestSlotRotations({
      state: snapshot.sandboxState,
      catalog,
      aircraftRef: { batchRef: 'probe' },
      aircraftType: acType,
      maintenanceBaseId: asAirportId('APT_WST'),
      servicesWithDrafts: {
        ...snapshot.sandboxState.services,
        'svc:probe:1': {
          id: asServiceId('svc:probe:1'),
          airlineId: aiId,
          originId: asAirportId('APT_WST'),
          destinationId: asAirportId('APT_EST'),
          fareCents: 50_000n,
          fareHistory: [],
          lifecycle: 'active',
          discontinueEffectiveMinute: null,
        },
        'svc:probe:2': {
          id: asServiceId('svc:probe:2'),
          airlineId: aiId,
          originId: asAirportId('APT_EST'),
          destinationId: asAirportId('APT_WST'),
          fareCents: 50_000n,
          fareHistory: [],
          lifecycle: 'active',
          discontinueEffectiveMinute: null,
        },
      },
      existingKeptRotations: [],
      proposedLegSpecs: [
        {
          serviceId: asServiceId('svc:probe:1'),
          originId: asAirportId('APT_WST'),
          destinationId: asAirportId('APT_EST'),
          blockMinutes: 315,
          dwellAfterArrivalMinutes: 40,
        },
        {
          serviceId: asServiceId('svc:probe:2'),
          originId: asAirportId('APT_EST'),
          destinationId: asAirportId('APT_WST'),
          blockMinutes: 315,
          dwellAfterArrivalMinutes: 40,
        },
      ],
      desiredUtcDepartures: [900],
      maxShiftMinutes: 60,
      rotationIdPrefix: 'rot_probe',
      nextBoundaryMinute: asSimMinute(0),
    });
    const resolvedShifted = must(shifted);
    expect(resolvedShifted.totalAbsShiftMinutes).toBeGreaterThanOrEqual(13);
    expect(must(resolvedShifted.rotations[0]).departureMinuteOfWeek).not.toBe(900);
  });

  it('scores future-effective revisions and retirements using actual effective dates when frozen early-Monday flights exist', () => {
    const catalog = buildTestCatalog();
    const { state: initWorld, aiId } = createTwoAirlineWorld({
      seed: 'frozen-monday-horizon-seed',
      aiHomeAirportId: 'APT_WST',
    });

    // Establish an active AI aircraft at Week 0 flying a loss-making overpriced 1-day flight on Sunday,
    // then advance clock to Week 1 boundary (10,080) with a frozen early-Monday flight [10,140 -> 10,850].
    const setupBatch: CommandBatch = {
      id: asBatchId('b-ai-setup-w0'),
      commands: [
        {
          id: asCommandId('cmd-ai-buy'),
          worldId: initWorld.worldId,
          airlineId: aiId,
          expectedVersion: 0,
          command: {
            kind: 'BuyAircraft',
            ref: 'ai_ac',
            typeId: must(M0_CATALOG_BUNDLE.aircraftTypes[1]).id, // AC_NB_180
            baseId: asAirportId('APT_WST'),
          },
        },
        {
          id: asCommandId('cmd-ai-svc-1'),
          worldId: initWorld.worldId,
          airlineId: aiId,
          expectedVersion: 0,
          command: {
            kind: 'UpsertService',
            serviceId: asServiceId('svc:ai:WST:EST'),
            originId: asAirportId('APT_WST'),
            destinationId: asAirportId('APT_EST'),
            fareCents: 900_000, // prohibitively high fare -> 0 new bookings -> empty loss-making flights!
          },
        },
        {
          id: asCommandId('cmd-ai-svc-2'),
          worldId: initWorld.worldId,
          airlineId: aiId,
          expectedVersion: 0,
          command: {
            kind: 'UpsertService',
            serviceId: asServiceId('svc:ai:EST:WST'),
            originId: asAirportId('APT_EST'),
            destinationId: asAirportId('APT_WST'),
            fareCents: 900_000,
          },
        },
        {
          id: asCommandId('cmd-ai-sched'),
          worldId: initWorld.worldId,
          airlineId: aiId,
          expectedVersion: 0,
          command: {
            kind: 'SetAircraftSchedule',
            aircraft: { batchRef: 'ai_ac' },
            revision: {
              revisionId: asRevisionId('rev:ai:w0'),
              effectiveFromMinute: 0,
              rotations: [
                {
                  rotationId: asRotationId('rot:ai:mon'),
                  aircraft: { batchRef: 'ai_ac' },
                  departureMinuteOfWeek: 60, // Monday 01:00 UTC -> 10,140 in Week 1
                  legs: [
                    {
                      legId: 'l1',
                      serviceId: asServiceId('svc:ai:WST:EST'),
                      dwellAfterArrivalMinutes: 40,
                    },
                    {
                      legId: 'l2',
                      serviceId: asServiceId('svc:ai:EST:WST'),
                      dwellAfterArrivalMinutes: 40,
                    },
                  ],
                },
                {
                  rotationId: asRotationId('rot:ai:thu'),
                  aircraft: { batchRef: 'ai_ac' },
                  departureMinuteOfWeek: 4_500, // Thursday empty loss-making rotation
                  legs: [
                    {
                      legId: 'l1',
                      serviceId: asServiceId('svc:ai:WST:EST'),
                      dwellAfterArrivalMinutes: 40,
                    },
                    {
                      legId: 'l2',
                      serviceId: asServiceId('svc:ai:EST:WST'),
                      dwellAfterArrivalMinutes: 40,
                    },
                  ],
                },
              ],
            },
          },
        },
      ],
    };

    const applied0 = applyCommandBatch({
      state: initWorld,
      batch: setupBatch,
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(applied0.ok).toBe(true);
    if (!applied0.ok) return;

    const acId = must(Object.keys(applied0.state.fleet)[0]);
    const aiAc = must(applied0.state.fleet[acId]);
    const aiRev0 = must(must(applied0.state.schedules[acId]).pendingRevisions[0]);
    const week1Boundary = asSimMinute(MINUTES_PER_WEEK); // 10,080

    // Promote rev:ai:w0 to activeRevision at Week 1 and freeze the Week-1 Monday rotation (startWeek = 1) with 10 booked passengers.
    const week1PreRefresh: WorldState = {
      ...applied0.state,
      clock: {
        simMinute: week1Boundary,
        phase: EVENT_PRIORITY.ACCOUNTING_CLOSE_AND_AI_PLANNING,
        sequence: 10,
      },
      cohortGenerationWatermarkMinute: week1Boundary,
      eventQueue: [],
      schedules: {
        ...applied0.state.schedules,
        [acId]: {
          aircraftId: aiAc.id,
          activeRevision: aiRev0,
          pendingRevisions: [],
        },
      },
    };
    const refreshed = refreshMaterializedOccurrences({
      state: week1PreRefresh,
      catalog,
      nextBoundaryMinute: week1Boundary,
    });

    const monLegs = Object.values(refreshed.occurrences)
      .filter((o) => o.rotationId === 'rot:ai:mon' && o.absoluteRotationStartWeek === 1)
      .sort((a, b) => a.departureMinute - b.departureMinute);
    expect(monLegs).toHaveLength(2);
    const monLeg1 = must(monLegs[0]);
    const monLeg2 = must(monLegs[1]);

    const frozenBooking: BookingManifestState = {
      id: asBookingId('bk:frozen:mon:1'),
      cohortId: asCohortId('coh:APT_WST:APT_EST:business:w1:win0:a0'),
      itinerary: {
        id: `itin:ns:${monLeg1.id}`,
        nestOwnerAirlineId: aiId,
        legOccurrenceIds: [monLeg1.id],
        connectionKinds: [],
        totalFareCents: 60_000n,
        departureMinute: monLeg1.departureMinute,
        arrivalMinute: monLeg1.arrivalMinute,
      },
      passengerCount: 10,
      segment: 'business',
      legRevenueCents: [600_000n],
      settledLegOccurrenceIds: [],
      status: 'booked',
    };

    const week1WithFrozenMonday: WorldState = {
      ...refreshed,
      occurrences: {
        ...refreshed.occurrences,
        [monLeg1.id]: { ...monLeg1, reservedSeats: 10, frozen: true },
        [monLeg2.id]: { ...monLeg2, frozen: true },
      },
      bookings: {
        [frozenBooking.id]: frozenBooking,
      },
    };

    const snapshot = buildAiPlanningSnapshot(week1WithFrozenMonday, aiId, { catalog });
    const candidates = generateAiCandidatePlans({
      snapshot,
      workingState: snapshot.sandboxState,
      catalog,
      personality: AI_PERSONALITIES.balanced,
      budget: DIFFICULTY_BUDGETS.normal,
      rng: createSeededRng('frozen-monday-cand'),
      roundIndex: 1,
      preExistingOwnAircraftIds: new Set([aiAc.id]),
      isDistressed: false,
    });

    const retireCand = must(candidates.find((c) => c.kind === 'fleet_downsize'));
    // Must delay effectiveFromMinute past frozen Monday return + turnaround (> 10,080)!
    expect(retireCand.effectiveFromMinute).toBeGreaterThan(MINUTES_PER_WEEK);
    expect(retireCand.effectiveFromMinute).toBe(
      Number(monLeg2.arrivalMinute) + monLeg2.reservedDwellAfterArrivalMinutes,
    );

    const baseline = createAiRoundBaselineCache({
      state: snapshot.sandboxState,
      airlineId: aiId,
      nextBoundaryMinute: week1Boundary,
      catalog,
      currentWeeklyOperatingCostCents: snapshot.self.estimatedWeeklyOperatingCostCents,
    });

    const retireForecast = evaluateAiCandidateForecast({
      candidate: retireCand,
      baseline,
    });
    expect(retireForecast.valid).toBe(true);
    if (retireForecast.valid) {
      expect(retireForecast.distinctWeeksEvaluated).toBeGreaterThanOrEqual(2);
      // Eliminating empty overpriced rotations & future depreciation yields positive horizon profit delta.
      expect(retireForecast.expectedWeeklyProfitDeltaCents).toBeGreaterThan(0n);
    }

    // Compare immediate (effective 10,080 on unfrozen clone) vs delayed (effective 20,160 = Week 2) revision scoring
    // to prove the scorer discounts delayed future-effective revisions over the 4-week horizon rather than assuming immediate start.
    const unfrozenState: WorldState = {
      ...refreshed,
      bookings: {},
    };
    const unfrozenBase = createAiRoundBaselineCache({
      state: unfrozenState,
      airlineId: aiId,
      nextBoundaryMinute: week1Boundary,
      catalog,
      currentWeeklyOperatingCostCents: snapshot.self.estimatedWeeklyOperatingCostCents,
    });

    const makeCompetitiveScheduleCandidate = (
      effMin: number,
      tag: string,
    ): AiCandidatePlan => ({
      candidateId: `probe:${tag}`,
      kind: 'schedule_addition',
      description: `Competitive fare + schedule effective ${String(effMin)}`,
      effectiveFromMinute: effMin,
      touchedOdMarkets: ['APT_WST:APT_EST', 'APT_EST:APT_WST'],
      tieBreakDraw: 1,
      batch: {
        id: asBatchId(`b:probe:${tag}`),
        commands: [
          {
            id: asCommandId(`c1:${tag}`),
            worldId: unfrozenState.worldId,
            airlineId: aiId,
            expectedVersion: unfrozenState.currentVersion,
            command: {
              kind: 'UpsertService',
              serviceId: asServiceId('svc:ai:comp:1'),
              originId: asAirportId('APT_WST'),
              destinationId: asAirportId('APT_EST'),
              fareCents: 52_000,
            },
          },
          {
            id: asCommandId(`c2:${tag}`),
            worldId: unfrozenState.worldId,
            airlineId: aiId,
            expectedVersion: unfrozenState.currentVersion,
            command: {
              kind: 'UpsertService',
              serviceId: asServiceId('svc:ai:comp:2'),
              originId: asAirportId('APT_EST'),
              destinationId: asAirportId('APT_WST'),
              fareCents: 52_000,
            },
          },
          {
            id: asCommandId(`c3:${tag}`),
            worldId: unfrozenState.worldId,
            airlineId: aiId,
            expectedVersion: unfrozenState.currentVersion,
            command: {
              kind: 'SetAircraftSchedule',
              aircraft: { aircraftId: aiAc.id },
              revision: {
                revisionId: asRevisionId(`rev:probe:${tag}`),
                effectiveFromMinute: effMin,
                rotations: [
                  {
                    rotationId: asRotationId(`rot:probe:${tag}`),
                    aircraft: { aircraftId: aiAc.id },
                    departureMinuteOfWeek: 900,
                    legs: [
                      {
                        legId: 'l1',
                        serviceId: asServiceId('svc:ai:comp:1'),
                        dwellAfterArrivalMinutes: 40,
                      },
                      {
                        legId: 'l2',
                        serviceId: asServiceId('svc:ai:comp:2'),
                        dwellAfterArrivalMinutes: 40,
                      },
                    ],
                  },
                ],
              },
            },
          },
        ],
      },
    });

    const immediateForecast = evaluateAiCandidateForecast({
      candidate: makeCompetitiveScheduleCandidate(MINUTES_PER_WEEK, 'imm'),
      baseline: unfrozenBase,
    });
    const delayedWeek2Forecast = evaluateAiCandidateForecast({
      candidate: makeCompetitiveScheduleCandidate(2 * MINUTES_PER_WEEK, 'w2'),
      baseline: unfrozenBase,
    });

    expect(immediateForecast.valid).toBe(true);
    expect(delayedWeek2Forecast.valid).toBe(true);
    if (immediateForecast.valid && delayedWeek2Forecast.valid) {
      expect(immediateForecast.expectedWeeklyProfitDeltaCents).toBeGreaterThan(0n);
      // Week 2 effective revision is active for 3 of the 4 horizon weeks (< immediate 4/4 weeks)!
      expect(delayedWeek2Forecast.expectedWeeklyProfitDeltaCents).toBeLessThan(
        immediateForecast.expectedWeeklyProfitDeltaCents,
      );
    }
  });

  it('enforces the 4-week discretionary purchase cash reserve while excluding one-off aircraft disposal loss', () => {
    const catalog = buildTestCatalog();

    // AC_REG_70 costs $22m (2,200,000,000 cents). Give AI $25m cash (enough to afford purchasePrice,
    // leaving $3m post-purchase) while recurring weekly operating cost history is $2m/week (4w reserve = $8m > $3m).
    const { state: tightCashState, aiId } = createTwoAirlineWorld({
      seed: 'cash-reserve-guard-seed',
      aiCashCents: 2_500_000_000n,
      aiHomeAirportId: 'APT_WST',
    });

    // Inject an active dummy service+rotation or recurring cost report so recurring burn is $2m/week (200,000,000c).
    const ownReportWithHighRecurringCost: AirlineWeekReport = {
      airlineId: aiId,
      weekIndex: 0,
      status: 'active',
      offeredSeats: 1_000n,
      boardedSeats: 700n,
      loadFactorBps: 7_000,
      rpkMeters: 1_000_000n,
      askMeters: 1_500_000n,
      rpk: 1_000n,
      ask: 1_500n,
      yield: null,
      rask: null,
      cask: null,
      ticketRevenueCents: 220_000_000n,
      ancillaryRevenueCents: 0n,
      legOperatingCostCents: 199_500_000n,
      weeklyOverheadCents: 500_000n, // recurring = 200,000,000c ($2m/wk -> 4w reserve = $8m)
      weeklyDepreciationCents: 1_000_000n,
      operationalCostCents: 201_000_000n,
      disposalGainOrLossCents: 0n,
      operationalProfitCents: 19_000_000n,
      netProfitCents: 19_000_000n,
      endingCashCents: 2_500_000_000n,
      endingEquityCents: 2_500_000_000n,
      completedOdTrips: 700n,
      marketShareBps: 10_000,
      marketShareByOdBps: {},
      localPassengers: 700n,
      throughPassengers: 0n,
      transferPassengers: 0n,
      localPassengerShareBps: 10_000,
      throughPassengerShareBps: 0,
      transferPassengerShareBps: 0,
      activeAircraftCount: 1,
      blockMinutesFlown: 600,
      aircraftUtilizationBps: 600,
      flightsCompleted: 4,
      baseReturns: 2,
      revenuePerAircraftDayCents: 31_428_571n,
      airportConcentrationHhiBps: 5_000,
      topAirportShareBps: 5_000,
      departuresByAirport: {},
    };

    const blockedSnap = buildAiPlanningSnapshot(tightCashState, aiId, {
      catalog,
      // Explicitly pass recurringOperatingCostHistoryCents via report; note fleet has 0 rotations so override snapshot self estimate to $2m/wk.
      recentOwnReports: [ownReportWithHighRecurringCost],
    });
    const enforcedSnap = {
      ...blockedSnap,
      self: {
        ...blockedSnap.self,
        estimatedWeeklyOperatingCostCents: 200_000_000n, // $2m/wk -> 4w reserve = $8m
      },
    };

    const blockedPlan = planRivalAirlineWeek({
      snapshot: enforcedSnap,
      catalog,
      personalityId: 'regional_specialist',
    });

    // Every generated BuyAircraft plan ($22m+) leaves <= $3m < $8m required 4-week reserve -> ALL blocked!
    expect(
      blockedPlan.acceptedBatches.some((b) =>
        b.commands.some((c) => c.command.kind === 'BuyAircraft'),
      ),
    ).toBe(false);
    expect(
      blockedPlan.decisionLog.evaluations.some(
        (e) => e.rejectionSource === 'policy' && e.rejectionCode === 'INSUFFICIENT_CASH_RESERVE',
      ),
    ).toBe(true);

    // Verify one-off aircraft disposal loss (-$9m = -900,000,000c) on a WeekReport NEVER inflates estimatedWeeklyOperatingCostCents!
    const reportWithHugeDisposalLoss: AirlineWeekReport = {
      ...ownReportWithHighRecurringCost,
      legOperatingCostCents: 0n,
      weeklyOverheadCents: 500_000n, // true recurring cost = $5,000/wk (4w reserve = $20,000)
      disposalGainOrLossCents: -900_000_000n, // -$9m one-off disposal loss!
      netProfitCents: -900_500_000n,
    };

    const disposalSnap = buildAiPlanningSnapshot(tightCashState, aiId, {
      catalog,
      recentOwnReports: [reportWithHugeDisposalLoss],
    });
    expect(disposalSnap.self.recurringOperatingCostHistoryCents).toEqual([500_000n]);
    expect(disposalSnap.self.estimatedWeeklyOperatingCostCents).toBe(500_000n);

    const allowedAfterDisposalPlan = planRivalAirlineWeek({
      snapshot: disposalSnap,
      catalog,
      personalityId: 'regional_specialist',
    });
    // With $25m cash and true recurring reserve = $20k, AC_REG_70 ($22m) leaves $3m >= $20k -> ACCEPTED!
    expect(
      allowedAfterDisposalPlan.acceptedBatches.some((b) =>
        b.commands.some((c) => c.command.kind === 'BuyAircraft'),
      ),
    ).toBe(true);
  });

  it('enforces the 4-week route entry/exit reversal cooldown and allows distressed override', () => {
    const catalog = buildTestCatalog();
    const { state: initWorld, aiId } = createTwoAirlineWorld({
      seed: 'cooldown-reversal-seed',
      aiHomeAirportId: 'APT_WST',
      simMinute: MINUTES_PER_WEEK, // Week 1: enter route at minute 10,080
    });

    // Enter a deliberately loss-making route at Week 1 (minute 10,080).
    const enterWeek1Batch: CommandBatch = {
      id: asBatchId('b-enter-w1'),
      commands: [
        {
          id: asCommandId('c-buy-w1'),
          worldId: initWorld.worldId,
          airlineId: aiId,
          expectedVersion: 0,
          command: {
            kind: 'BuyAircraft',
            ref: 'ac1',
            typeId: must(M0_CATALOG_BUNDLE.aircraftTypes[1]).id,
            baseId: asAirportId('APT_WST'),
          },
        },
        {
          id: asCommandId('c-svc1-w1'),
          worldId: initWorld.worldId,
          airlineId: aiId,
          expectedVersion: 0,
          command: {
            kind: 'UpsertService',
            serviceId: asServiceId('svc:ai:WST:EST'),
            originId: asAirportId('APT_WST'),
            destinationId: asAirportId('APT_EST'),
            fareCents: 950_000, // zero passengers -> pure operating loss!
          },
        },
        {
          id: asCommandId('c-svc2-w1'),
          worldId: initWorld.worldId,
          airlineId: aiId,
          expectedVersion: 0,
          command: {
            kind: 'UpsertService',
            serviceId: asServiceId('svc:ai:EST:WST'),
            originId: asAirportId('APT_EST'),
            destinationId: asAirportId('APT_WST'),
            fareCents: 950_000,
          },
        },
        {
          id: asCommandId('c-sched-w1'),
          worldId: initWorld.worldId,
          airlineId: aiId,
          expectedVersion: 0,
          command: {
            kind: 'SetAircraftSchedule',
            aircraft: { batchRef: 'ac1' },
            revision: {
              revisionId: asRevisionId('rev:ai:w1'),
              effectiveFromMinute: MINUTES_PER_WEEK,
              rotations: [
                {
                  rotationId: asRotationId('rot:ai:w1'),
                  aircraft: { batchRef: 'ac1' },
                  departureMinuteOfWeek: 900,
                  legs: [
                    {
                      legId: 'l1',
                      serviceId: asServiceId('svc:ai:WST:EST'),
                      dwellAfterArrivalMinutes: 40,
                    },
                    {
                      legId: 'l2',
                      serviceId: asServiceId('svc:ai:EST:WST'),
                      dwellAfterArrivalMinutes: 40,
                    },
                  ],
                },
              ],
            },
          },
        },
      ],
    };

    const entered = applyCommandBatch({
      state: initWorld,
      batch: enterWeek1Batch,
      catalog,
      nextBoundaryMinute: asSimMinute(MINUTES_PER_WEEK),
    });
    expect(entered.ok).toBe(true);
    if (!entered.ok) return;

    const acId = must(Object.keys(entered.state.fleet)[0]);
    const enteredAc = must(entered.state.fleet[acId]);
    const enteredRev = must(must(entered.state.schedules[acId]).pendingRevisions[0]);

    // Advance to Week 2 (20,160 -> elapsed = 2 - 1 = 1 < 4 weeks cooldown!).
    const week2HealthyState: WorldState = {
      ...entered.state,
      clock: {
        simMinute: asSimMinute(2 * MINUTES_PER_WEEK),
        phase: EVENT_PRIORITY.ACCOUNTING_CLOSE_AND_AI_PLANNING,
        sequence: 0,
      },
      cohortGenerationWatermarkMinute: asSimMinute(2 * MINUTES_PER_WEEK),
      eventQueue: [],
      schedules: {
        [acId]: {
          aircraftId: enteredAc.id,
          activeRevision: enteredRev,
          pendingRevisions: [],
        },
      },
    };

    const exitCandidateAtWeek2: AiCandidatePlan = {
      candidateId: 'exit:forced:w2',
      kind: 'route_exit',
      description: 'Exit loss-making WST<->EST route 1 week after entry',
      effectiveFromMinute: 2 * MINUTES_PER_WEEK,
      touchedOdMarkets: ['APT_WST:APT_EST', 'APT_EST:APT_WST'],
      tieBreakDraw: 100,
      batch: {
        id: asBatchId('b:exit:w2'),
        commands: [
          {
            id: asCommandId('c:exit:sched'),
            worldId: week2HealthyState.worldId,
            airlineId: aiId,
            expectedVersion: week2HealthyState.currentVersion,
            command: {
              kind: 'SetAircraftSchedule',
              aircraft: { aircraftId: enteredAc.id },
              revision: {
                revisionId: asRevisionId('rev:ai:exit:w2'),
                effectiveFromMinute: 2 * MINUTES_PER_WEEK,
                rotations: [],
              },
            },
          },
          {
            id: asCommandId('c:exit:svc1'),
            worldId: week2HealthyState.worldId,
            airlineId: aiId,
            expectedVersion: week2HealthyState.currentVersion,
            command: {
              kind: 'CancelService',
              serviceId: asServiceId('svc:ai:WST:EST'),
              effectiveFromMinute: 2 * MINUTES_PER_WEEK,
            },
          },
          {
            id: asCommandId('c:exit:svc2'),
            worldId: week2HealthyState.worldId,
            airlineId: aiId,
            expectedVersion: week2HealthyState.currentVersion,
            command: {
              kind: 'CancelService',
              serviceId: asServiceId('svc:ai:EST:WST'),
              effectiveFromMinute: 2 * MINUTES_PER_WEEK,
            },
          },
        ],
      },
    };

    // 1. Healthy airline at Week 2 (1 week after entry < 4): route exit MUST be blocked by COOLDOWN_ROUTE_REVERSAL!
    const healthySnapW2 = buildAiPlanningSnapshot(week2HealthyState, aiId, { catalog });
    expect(healthySnapW2.self.cooldownMemory.lastEntryWeekByOd['APT_WST:APT_EST']).toBe(1);

    const healthyResW2 = planRivalAirlineWeek({
      snapshot: healthySnapW2,
      catalog,
      injectedCandidates: [exitCandidateAtWeek2],
      includeGeneratedCandidates: false,
    });
    expect(healthyResW2.acceptedBatches).toHaveLength(0);
    expect(healthyResW2.decisionLog.evaluations[0]?.rejectionCode).toBe('COOLDOWN_ROUTE_REVERSAL');

    // 2. Financially distressed airline at Week 2: distressed override MUST permit the route exit!
    const w2AiAirline = must(week2HealthyState.airlines[aiId]);
    const week2DistressedState: WorldState = {
      ...week2HealthyState,
      airlines: {
        ...week2HealthyState.airlines,
        [aiId]: {
          ...w2AiAirline,
          status: 'distressed',
          ledger: {
            ...w2AiAirline.ledger,
            cash: -10_000_000n,
            operating_expenses: w2AiAirline.ledger.cash + 10_000_000n,
          },
        },
      },
    };

    const distressedSnapW2 = buildAiPlanningSnapshot(week2DistressedState, aiId, { catalog });
    const distressedResW2 = planRivalAirlineWeek({
      snapshot: distressedSnapW2,
      catalog,
      injectedCandidates: [exitCandidateAtWeek2],
      includeGeneratedCandidates: false,
    });
    expect(distressedResW2.decisionLog.isDistressedAtStart).toBe(true);
    expect(distressedResW2.acceptedBatches).toHaveLength(1);
    expect(distressedResW2.acceptedBatches[0]?.id).toBe(exitCandidateAtWeek2.batch.id);

    // 3. Healthy airline at Week 5 (5 - 1 = 4 >= 4 weeks): cooldown expired -> route exit allowed!
    const week5HealthyState: WorldState = {
      ...week2HealthyState,
      clock: {
        simMinute: asSimMinute(5 * MINUTES_PER_WEEK),
        phase: EVENT_PRIORITY.ACCOUNTING_CLOSE_AND_AI_PLANNING,
        sequence: 0,
      },
      cohortGenerationWatermarkMinute: asSimMinute(5 * MINUTES_PER_WEEK),
    };
    const exitCandidateAtWeek5: AiCandidatePlan = {
      ...exitCandidateAtWeek2,
      effectiveFromMinute: 5 * MINUTES_PER_WEEK,
      batch: {
        id: asBatchId('b:exit:w5'),
        commands: [
          {
            id: asCommandId('c:exit:sched:w5'),
            worldId: week5HealthyState.worldId,
            airlineId: aiId,
            expectedVersion: week5HealthyState.currentVersion,
            command: {
              kind: 'SetAircraftSchedule',
              aircraft: { aircraftId: enteredAc.id },
              revision: {
                revisionId: asRevisionId('rev:ai:exit:w5'),
                effectiveFromMinute: 5 * MINUTES_PER_WEEK,
                rotations: [],
              },
            },
          },
          {
            id: asCommandId('c:exit:svc1:w5'),
            worldId: week5HealthyState.worldId,
            airlineId: aiId,
            expectedVersion: week5HealthyState.currentVersion,
            command: {
              kind: 'CancelService',
              serviceId: asServiceId('svc:ai:WST:EST'),
              effectiveFromMinute: 5 * MINUTES_PER_WEEK,
            },
          },
          {
            id: asCommandId('c:exit:svc2:w5'),
            worldId: week5HealthyState.worldId,
            airlineId: aiId,
            expectedVersion: week5HealthyState.currentVersion,
            command: {
              kind: 'CancelService',
              serviceId: asServiceId('svc:ai:EST:WST'),
              effectiveFromMinute: 5 * MINUTES_PER_WEEK,
            },
          },
        ],
      },
    };

    const healthySnapW5 = buildAiPlanningSnapshot(week5HealthyState, aiId, { catalog });
    const healthyResW5 = planRivalAirlineWeek({
      snapshot: healthySnapW5,
      catalog,
      injectedCandidates: [exitCandidateAtWeek5],
      includeGeneratedCandidates: false,
    });
    expect(healthyResW5.acceptedBatches).toHaveLength(1);
    expect(healthyResW5.updatedCooldownMemory.lastExitWeekByOd['APT_WST:APT_EST']).toBe(5);
  });

  it('rolls back a failed atomic investment plan completely, leaving cash, fleet, schedule, and RNG unchanged', () => {
    const catalog = buildTestCatalog();
    const { state, aiId } = createTwoAirlineWorld({
      seed: 'atomic-rollback-seed',
      aiHomeAirportId: 'APT_WST',
    });

    const hashBefore = computeWorldStateHash(state);
    const rngBefore = structuredClone(state.rng);
    const cashBefore = must(state.airlines[aiId]).ledger.cash;

    // BuyAircraft (AC_REG_70, range 1,800 km) + UpsertService succeed individually,
    // but SetAircraftSchedule attempts a transcontinental WST -> EST leg (~4,100 km > 1,800 km -> RANGE_EXCEEDED)!
    const doomedAtomicPlan: AiCandidatePlan = {
      candidateId: 'invest:doomed:range',
      kind: 'atomic_investment_plan',
      description: 'Buy AC_REG_70 and schedule out-of-range WST->EST leg',
      effectiveFromMinute: 0,
      touchedOdMarkets: ['APT_WST:APT_EST', 'APT_EST:APT_WST'],
      tieBreakDraw: 42,
      batch: {
        id: asBatchId('b:doomed:atomic'),
        commands: [
          {
            id: asCommandId('c:doomed:buy'),
            worldId: state.worldId,
            airlineId: aiId,
            expectedVersion: state.currentVersion,
            command: {
              kind: 'BuyAircraft',
              ref: 'buy_reg',
              typeId: must(M0_CATALOG_BUNDLE.aircraftTypes[0]).id, // AC_REG_70 (1,800km range)
              baseId: asAirportId('APT_WST'),
            },
          },
          {
            id: asCommandId('c:doomed:svc1'),
            worldId: state.worldId,
            airlineId: aiId,
            expectedVersion: state.currentVersion,
            command: {
              kind: 'UpsertService',
              serviceId: asServiceId('svc:doomed:1'),
              originId: asAirportId('APT_WST'),
              destinationId: asAirportId('APT_EST'),
              fareCents: 40_000,
            },
          },
          {
            id: asCommandId('c:doomed:svc2'),
            worldId: state.worldId,
            airlineId: aiId,
            expectedVersion: state.currentVersion,
            command: {
              kind: 'UpsertService',
              serviceId: asServiceId('svc:doomed:2'),
              originId: asAirportId('APT_EST'),
              destinationId: asAirportId('APT_WST'),
              fareCents: 40_000,
            },
          },
          {
            id: asCommandId('c:doomed:sched'),
            worldId: state.worldId,
            airlineId: aiId,
            expectedVersion: state.currentVersion,
            command: {
              kind: 'SetAircraftSchedule',
              aircraft: { batchRef: 'buy_reg' },
              revision: {
                revisionId: asRevisionId('rev:doomed:0'),
                effectiveFromMinute: 0,
                rotations: [
                  {
                    rotationId: asRotationId('rot:doomed:0'),
                    aircraft: { batchRef: 'buy_reg' },
                    departureMinuteOfWeek: 600,
                    legs: [
                      {
                        legId: 'l1',
                        serviceId: asServiceId('svc:doomed:1'),
                        dwellAfterArrivalMinutes: 30,
                      },
                      {
                        legId: 'l2',
                        serviceId: asServiceId('svc:doomed:2'),
                        dwellAfterArrivalMinutes: 30,
                      },
                    ],
                  },
                ],
              },
            },
          },
        ],
      },
    };

    const snapshot = buildAiPlanningSnapshot(state, aiId, { catalog });
    const res = planRivalAirlineWeek({
      snapshot,
      catalog,
      injectedCandidates: [doomedAtomicPlan],
      includeGeneratedCandidates: false,
    });

    expect(res.acceptedBatches).toHaveLength(0);
    expect(res.decisionLog.endingProjectedCashCents).toBe(cashBefore);
    expect(res.decisionLog.evaluations).toHaveLength(1);
    expect(res.decisionLog.evaluations[0]?.rejectionSource).toBe('validator');
    expect(res.decisionLog.evaluations[0]?.rejectionCode).toBe('RANGE_EXCEEDED');

    // Verify original state AND direct applyCommandBatch rollback leave cash, fleet, services, schedules, and RNG untouched.
    const directRes = applyCommandBatch({
      state,
      batch: doomedAtomicPlan.batch,
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(directRes.ok).toBe(false);
    expect(must(state.airlines[aiId]).ledger.cash).toBe(cashBefore);
    expect(Object.keys(state.fleet)).toHaveLength(0);
    expect(Object.keys(state.services)).toHaveLength(0);
    expect(Object.keys(state.schedules)).toHaveLength(0);
    expect(state.rng).toEqual(rngBefore);
    expect(computeWorldStateHash(state)).toBe(hashBefore);
  });

  it('enforces the Strict Public Information Barrier: AI emits identical CommandBatches regardless of hidden player cash, bookings, or unactivated future ScheduleRevisions/RetireAircraft', () => {
    const catalog = buildTestCatalog();
    const { state: baseWorld, playerId, aiId } = createTwoAirlineWorld({
      seed: 'public-barrier-invariance-seed',
      aiHomeAirportId: 'APT_WST',
      playerHomeAirportId: 'APT_EST',
    });

    // Give the human player 1 active public aircraft flying EST <-> LON since minute 0.
    const playerPublicBatch: CommandBatch = {
      id: asBatchId('b-player-public'),
      commands: [
        {
          id: asCommandId('cp-buy'),
          worldId: baseWorld.worldId,
          airlineId: playerId,
          expectedVersion: 0,
          command: {
            kind: 'BuyAircraft',
            ref: 'p_pub',
            typeId: must(M0_CATALOG_BUNDLE.aircraftTypes[2]).id, // AC_NB_220LR
            baseId: asAirportId('APT_EST'),
          },
        },
        {
          id: asCommandId('cp-svc1'),
          worldId: baseWorld.worldId,
          airlineId: playerId,
          expectedVersion: 0,
          command: {
            kind: 'UpsertService',
            serviceId: asServiceId('svc:p:EST:LON'),
            originId: asAirportId('APT_EST'),
            destinationId: asAirportId('APT_LON'),
            fareCents: 80_000,
          },
        },
        {
          id: asCommandId('cp-svc2'),
          worldId: baseWorld.worldId,
          airlineId: playerId,
          expectedVersion: 0,
          command: {
            kind: 'UpsertService',
            serviceId: asServiceId('svc:p:LON:EST'),
            originId: asAirportId('APT_LON'),
            destinationId: asAirportId('APT_EST'),
            fareCents: 80_000,
          },
        },
        {
          id: asCommandId('cp-sched'),
          worldId: baseWorld.worldId,
          airlineId: playerId,
          expectedVersion: 0,
          command: {
            kind: 'SetAircraftSchedule',
            aircraft: { batchRef: 'p_pub' },
            revision: {
              revisionId: asRevisionId('rev:p:public'),
              effectiveFromMinute: 0,
              rotations: [
                {
                  rotationId: asRotationId('rot:p:mon'),
                  aircraft: { batchRef: 'p_pub' },
                  departureMinuteOfWeek: 720,
                  legs: [
                    {
                      legId: 'l1',
                      serviceId: asServiceId('svc:p:EST:LON'),
                      dwellAfterArrivalMinutes: 50,
                    },
                    {
                      legId: 'l2',
                      serviceId: asServiceId('svc:p:LON:EST'),
                      dwellAfterArrivalMinutes: 50,
                    },
                  ],
                },
              ],
            },
          },
        },
      ],
    };

    const pubApplied = applyCommandBatch({
      state: baseWorld,
      batch: playerPublicBatch,
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(pubApplied.ok).toBe(true);
    if (!pubApplied.ok) return;

    const playerAcId = must(Object.keys(pubApplied.state.fleet)[0]);
    const playerAc = must(pubApplied.state.fleet[playerAcId]);
    const playerPublicRev = must(must(pubApplied.state.schedules[playerAcId]).pendingRevisions[0]);
    const week1Min = asSimMinute(MINUTES_PER_WEEK); // 10,080

    // World A at simMinute = 10,080: player has public activeRevision, normal cash, 0 hidden plans.
    const worldA: WorldState = refreshMaterializedOccurrences({
      state: {
        ...pubApplied.state,
        clock: {
          simMinute: week1Min,
          phase: EVENT_PRIORITY.ACCOUNTING_CLOSE_AND_AI_PLANNING,
          sequence: 5,
        },
        cohortGenerationWatermarkMinute: week1Min,
        eventQueue: [],
        schedules: {
          [playerAcId]: {
            aircraftId: playerAc.id,
            activeRevision: playerPublicRev,
            pendingRevisions: [],
          },
        },
      },
      catalog,
      nextBoundaryMinute: week1Min,
    });

    // World B at simMinute = 10,080:
    // 1. Alter player's private cash from ~$32m to $999,999,999,999 cents ($10B)
    // 2. Add private reservedSeats (150 seats) & private booking manifests on player's future occurrences
    // 3. Stage an UNACTIVATED future ScheduleRevision (effectiveFromMinute = 20,160 > 10,080) AND
    //    an UNACTIVATED future RetireAircraft cutoff (retirementEffectiveMinute = 30,240 > 10,080)
    //    AND an UNACTIVATED future CancelService (discontinueEffectiveMinute = 30,240 > 10,080)
    // 4. Advance world RNG, eventSequenceCounter, and enqueue a pending player command_batch!
    const playerFutureOcc = must(
      Object.values(worldA.occurrences).find(
        (o) => o.operatingAirlineId === playerId && Number(o.departureMinute) >= MINUTES_PER_WEEK,
      ),
    );

    const hiddenPlayerRevisionBatch: CommandBatch = {
      id: asBatchId('b-player-hidden-future'),
      commands: [
        {
          id: asCommandId('cp-hidden-sched'),
          worldId: worldA.worldId,
          airlineId: playerId,
          expectedVersion: worldA.currentVersion,
          command: {
            kind: 'SetAircraftSchedule',
            aircraft: { aircraftId: playerAc.id },
            revision: {
              revisionId: asRevisionId('rev:p:secret-future-w2'),
              effectiveFromMinute: 2 * MINUTES_PER_WEEK, // 20,160 > 10,080 (unactivated!)
              rotations: [
                {
                  rotationId: asRotationId('rot:p:secret-daily'),
                  aircraft: { aircraftId: playerAc.id },
                  departureMinuteOfWeek: 500,
                  legs: [
                    {
                      legId: 'l1',
                      serviceId: asServiceId('svc:p:EST:LON'),
                      dwellAfterArrivalMinutes: 50,
                    },
                    {
                      legId: 'l2',
                      serviceId: asServiceId('svc:p:LON:EST'),
                      dwellAfterArrivalMinutes: 50,
                    },
                  ],
                },
              ],
            },
          },
        },
        {
          id: asCommandId('cp-hidden-retire'),
          worldId: worldA.worldId,
          airlineId: playerId,
          expectedVersion: worldA.currentVersion,
          command: {
            kind: 'RetireAircraft',
            aircraftId: playerAc.id,
            effectiveFromMinute: 3 * MINUTES_PER_WEEK, // 30,240 > 10,080 (unactivated!)
          },
        },
      ],
    };

    const hiddenStaged = applyCommandBatch({
      state: worldA,
      batch: hiddenPlayerRevisionBatch,
      catalog,
      nextBoundaryMinute: week1Min,
    });
    expect(hiddenStaged.ok).toBe(true);
    if (!hiddenStaged.ok) return;

    const secretBooking: BookingManifestState = {
      id: asBookingId('bk:player:secret'),
      cohortId: asCohortId('coh:APT_EST:APT_LON:leisure:w1:win2:a0'),
      itinerary: {
        id: `itin:ns:${playerFutureOcc.id}`,
        nestOwnerAirlineId: playerId,
        legOccurrenceIds: [playerFutureOcc.id],
        connectionKinds: [],
        totalFareCents: 80_000n,
        departureMinute: playerFutureOcc.departureMinute,
        arrivalMinute: playerFutureOcc.arrivalMinute,
      },
      passengerCount: 150,
      segment: 'leisure',
      legRevenueCents: [12_000_000n],
      settledLegOccurrenceIds: [],
      status: 'booked',
    };

    const hiddenPlayerAirline = must(hiddenStaged.state.airlines[playerId]);
    const hiddenFutureOcc = must(hiddenStaged.state.occurrences[playerFutureOcc.id]);
    let worldB: WorldState = {
      ...hiddenStaged.state,
      rng: createSeededRng('mutated-world-rng-after-player-actions').snapshot(),
      airlines: {
        ...hiddenStaged.state.airlines,
        [playerId]: {
          ...hiddenPlayerAirline,
          ledger: {
            ...hiddenPlayerAirline.ledger,
            cash: 999_999_999_999n,
            equity: 999_999_999_999n + hiddenPlayerAirline.ledger.aircraft_assets,
          },
        },
      },
      occurrences: {
        ...hiddenStaged.state.occurrences,
        [playerFutureOcc.id]: {
          ...hiddenFutureOcc,
          reservedSeats: 150,
          frozen: true,
        },
      },
      bookings: {
        ...hiddenStaged.state.bookings,
        [secretBooking.id]: secretBooking,
      },
      weekAccumulator: {
        weekIndex: 1,
        byAirline: {
          [playerId]: createEmptyWeeklyBucket(),
        },
      },
    };
    worldB = enqueueCommandBatch({
      state: worldB,
      batch: {
        id: asBatchId('b-queued-player-secret'),
        commands: [
          {
            id: asCommandId('c-queued-secret'),
            worldId: worldB.worldId,
            airlineId: playerId,
            expectedVersion: worldB.currentVersion,
            command: {
              kind: 'UpsertService',
              serviceId: asServiceId('svc:p:WST:SHN:secret'),
              originId: asAirportId('APT_WST'),
              destinationId: asAirportId('APT_SHN'),
              fareCents: 10_000,
            },
          },
        ],
      },
    });

    const snapA = buildAiPlanningSnapshot(worldA, aiId, { catalog });
    const snapB = buildAiPlanningSnapshot(worldB, aiId, { catalog });

    // Confirm redacted sandbox states and snapshots are 100% identical!
    expect(must(snapB.sandboxState.airlines[playerId]).ledger.cash).toBe(0n);
    expect(must(snapB.sandboxState.schedules[playerAcId]).pendingRevisions).toEqual([]);
    expect(must(snapB.sandboxState.fleet[playerAcId]).retirementEffectiveMinute).toBeNull();
    expect(must(snapB.sandboxState.fleet[playerAcId]).lifecycle).toBe('active');
    expect(computeWorldStateHash(snapB.sandboxState)).toBe(
      computeWorldStateHash(snapA.sandboxState),
    );
    expect(snapB).toEqual(snapA);

    const planA = planRivalAirlineWeek({ snapshot: snapA, catalog });
    const planB = planRivalAirlineWeek({ snapshot: snapB, catalog });

    expect(planB.acceptedBatches).toEqual(planA.acceptedBatches);
    expect(planB.decisionLog).toEqual(planA.decisionLog);
    expect(planA.acceptedBatches.length).toBeGreaterThan(0);

    // Confirm attaching serialized AI decision logs to operationalMeta does NOT change canonical world state hash!
    const hashWithoutLogs = computeWorldStateHash(worldA);
    const worldWithMetaLogs: WorldState = {
      ...worldA,
      operationalMeta: {
        ...worldA.operationalMeta,
        lastAiDecisionLogs: [serializeAiDecisionLogToOperationalMeta(planA.decisionLog)],
      },
    };
    expect(computeWorldStateHash(worldWithMetaLogs)).toBe(hashWithoutLogs);
  });

  it('differentiates fleet preferences across personalities, respects difficulty budgets, and breaks exact score ties deterministically', () => {
    const catalog = buildTestCatalog();
    // Give $200m cash at APT_WST so regional (WST<->MID 1,520km), narrowbody, and widebody (WST<->SHN/LON) are all profitable and runway-compatible.
    const { state, aiId } = createTwoAirlineWorld({
      seed: 'personality-diff-seed',
      aiCashCents: 20_000_000_000n,
      aiHomeAirportId: 'APT_WST',
    });

    const snapshot = buildAiPlanningSnapshot(state, aiId, { catalog });

    const regionalRes = planRivalAirlineWeek({
      snapshot,
      catalog,
      personalityId: 'regional_specialist',
      difficulty: 'easy',
    });
    const flagshipRes = planRivalAirlineWeek({
      snapshot,
      catalog,
      personalityId: 'long_haul_flagship',
      difficulty: 'hard',
    });

    const regFirstBuy = regionalRes.acceptedBatches[0]?.commands[0]?.command;
    const flagFirstBuy = flagshipRes.acceptedBatches[0]?.commands[0]?.command;
    expect(regFirstBuy?.kind).toBe('BuyAircraft');
    expect(flagFirstBuy?.kind).toBe('BuyAircraft');
    if (regFirstBuy?.kind === 'BuyAircraft' && flagFirstBuy?.kind === 'BuyAircraft') {
      expect(regFirstBuy.typeId).toBe('AC_REG_70');
      expect(flagFirstBuy.typeId).toBe('AC_WB_340');
    }

    // Easy evaluates <= 14 candidates in round 1; hard evaluates more while never altering cash or airport capacities.
    const easyRound1Count = regionalRes.decisionLog.evaluations.filter(
      (e) => e.roundIndex === 1,
    ).length;
    const hardRound1Count = flagshipRes.decisionLog.evaluations.filter(
      (e) => e.roundIndex === 1,
    ).length;
    expect(easyRound1Count).toBeLessThanOrEqual(
      DIFFICULTY_BUDGETS.easy.maxEvaluatedCandidatesPerRound,
    );
    expect(hardRound1Count).toBeGreaterThan(easyRound1Count);
    expect(regionalRes.decisionLog.startingCashCents).toBe(
      flagshipRes.decisionLog.startingCashCents,
    );

    // Deterministic tie-breaking on identical fixed-point scores: higher tieBreakDraw wins, then canonical candidateId.
    const dummyForecast = {
      valid: true as const,
      postBatchState: state,
      horizonWeeks: 4,
      distinctWeeksEvaluated: 1,
      actualEffectiveMinute: 0,
      expectedWeeklyRevenueDeltaCents: 100_000n,
      expectedWeeklyOperatingCostDeltaCents: 50_000n,
      expectedWeeklyDepreciationDeltaCents: 0n,
      expectedWeeklyProfitDeltaCents: 50_000n,
      postPlanRecurringWeeklyOperatingCostCents: 550_000n,
      expectedWeeklyPassengersDelta: 100n,
      baselineWeeklyPassengers: 0n,
      expectedWeeklyThroughPassengersDelta: 0n,
      touchedMarketPotentialDemand: 500n,
      touchedMarketUnservedDemandBefore: 500n,
      homeSpokeDelta: 1,
      activeThroughOdDelta: 0,
      purchasedAircraftCategories: [] as const,
      totalPurchasePriceCents: 0n,
      horizonWeightedSaleProceedsCents: 0n,
    };
    const identicalScore = scoreAiCandidateForecast({
      forecast: dummyForecast,
      currentWeeklyOperatingCostCents: 500_000n,
      availableCashCents: 10_000_000_000n,
      personality: AI_PERSONALITIES.balanced,
    });
    expect(identicalScore.normProfitDelta).toBeLessThanOrEqual(asCostFixed(1_000_000n));
    expect(identicalScore.normProfitDelta).toBeGreaterThanOrEqual(asCostFixed(-1_000_000n));

    const dummyBatch: CommandBatch = { id: asBatchId('b-tie'), commands: [] };
    const candA = {
      candidate: {
        candidateId: 'cand:a',
        kind: 'fare_adjustment' as const,
        description: 'A',
        batch: dummyBatch,
        touchedOdMarkets: [],
        effectiveFromMinute: 0,
        tieBreakDraw: 10,
      },
      forecast: dummyForecast,
      score: identicalScore,
    };
    const candB = {
      candidate: {
        ...candA.candidate,
        candidateId: 'cand:b',
        tieBreakDraw: 99,
      },
      forecast: dummyForecast,
      score: identicalScore,
    };
    const candC = {
      candidate: {
        ...candA.candidate,
        candidateId: 'cand:c',
        tieBreakDraw: 99,
      },
      forecast: dummyForecast,
      score: identicalScore,
    };

    const sorted = [candA, candC, candB].sort(compareScoredAiCandidates);
    expect(sorted.map((s) => s.candidate.candidateId)).toEqual(['cand:b', 'cand:c', 'cand:a']);
  });

  it('generates +/-10% standalone & through-service fare adjustments, SellAircraft on idle unassigned tails, route re-entry cooldowns, and 2-arg snapshot redaction', () => {
    const catalog = buildTestCatalog();
    const { state: baseWorld, playerId, aiId } = createTwoAirlineWorld({
      seed: 'fare-sell-reentry-seed',
      aiHomeAirportId: 'APT_WST',
      playerHomeAirportId: 'APT_EST',
    });

    // Establish 1 active AI triangle tail (WST -> MID -> EST -> WST) with a through-service + 1 idle unassigned tail at WST.
    const setupBatch: CommandBatch = {
      id: asBatchId('b-setup-fare-sell'),
      commands: [
        {
          id: asCommandId('c-buy-tri'),
          worldId: baseWorld.worldId,
          airlineId: aiId,
          expectedVersion: 0,
          command: {
            kind: 'BuyAircraft',
            ref: 'ac_tri',
            typeId: must(M0_CATALOG_BUNDLE.aircraftTypes[1]).id,
            baseId: asAirportId('APT_WST'),
          },
        },
        {
          id: asCommandId('c-buy-idle'),
          worldId: baseWorld.worldId,
          airlineId: aiId,
          expectedVersion: 0,
          command: {
            kind: 'BuyAircraft',
            ref: 'ac_idle',
            typeId: must(M0_CATALOG_BUNDLE.aircraftTypes[0]).id,
            baseId: asAirportId('APT_WST'),
          },
        },
        {
          id: asCommandId('c-s1'),
          worldId: baseWorld.worldId,
          airlineId: aiId,
          expectedVersion: 0,
          command: {
            kind: 'UpsertService',
            serviceId: asServiceId('svc:ai:1'),
            originId: asAirportId('APT_WST'),
            destinationId: asAirportId('APT_MID'),
            fareCents: 22_000,
          },
        },
        {
          id: asCommandId('c-s2'),
          worldId: baseWorld.worldId,
          airlineId: aiId,
          expectedVersion: 0,
          command: {
            kind: 'UpsertService',
            serviceId: asServiceId('svc:ai:2'),
            originId: asAirportId('APT_MID'),
            destinationId: asAirportId('APT_EST'),
            fareCents: 35_000,
          },
        },
        {
          id: asCommandId('c-s3'),
          worldId: baseWorld.worldId,
          airlineId: aiId,
          expectedVersion: 0,
          command: {
            kind: 'UpsertService',
            serviceId: asServiceId('svc:ai:3'),
            originId: asAirportId('APT_EST'),
            destinationId: asAirportId('APT_WST'),
            fareCents: 52_000,
          },
        },
        {
          id: asCommandId('c-ts1'),
          worldId: baseWorld.worldId,
          airlineId: aiId,
          expectedVersion: 0,
          command: {
            kind: 'UpsertThroughService',
            throughServiceId: asThroughServiceId('tsvc:ai:WST:EST'),
            legServiceIds: [asServiceId('svc:ai:1'), asServiceId('svc:ai:2')],
            fareCents: 50_000,
          },
        },
        {
          id: asCommandId('c-sched-tri'),
          worldId: baseWorld.worldId,
          airlineId: aiId,
          expectedVersion: 0,
          command: {
            kind: 'SetAircraftSchedule',
            aircraft: { batchRef: 'ac_tri' },
            revision: {
              revisionId: asRevisionId('rev:tri:0'),
              effectiveFromMinute: 0,
              rotations: [
                {
                  rotationId: asRotationId('rot:tri:mon'),
                  aircraft: { batchRef: 'ac_tri' },
                  departureMinuteOfWeek: 900,
                  legs: [
                    { legId: 'l1', serviceId: asServiceId('svc:ai:1'), dwellAfterArrivalMinutes: 40 },
                    { legId: 'l2', serviceId: asServiceId('svc:ai:2'), dwellAfterArrivalMinutes: 40 },
                    { legId: 'l3', serviceId: asServiceId('svc:ai:3'), dwellAfterArrivalMinutes: 40 },
                  ],
                },
              ],
            },
          },
        },
      ],
    };

    const applied = applyCommandBatch({
      state: baseWorld,
      batch: setupBatch,
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(applied.ok).toBe(true);
    if (!applied.ok) return;

    const fleetIds = Object.keys(applied.state.fleet).sort();
    const triAcId = must(fleetIds[0]);
    const idleAcId = must(fleetIds[1]);
    const triRev = must(must(applied.state.schedules[triAcId]).pendingRevisions[0]);

    const activeState: WorldState = {
      ...applied.state,
      clock: {
        simMinute: asSimMinute(3 * MINUTES_PER_WEEK),
        phase: EVENT_PRIORITY.ACCOUNTING_CLOSE_AND_AI_PLANNING,
        sequence: 0,
      },
      cohortGenerationWatermarkMinute: asSimMinute(3 * MINUTES_PER_WEEK),
      eventQueue: [],
      schedules: {
        ...applied.state.schedules,
        [triAcId]: {
          aircraftId: must(applied.state.fleet[triAcId]).id,
          activeRevision: triRev,
          pendingRevisions: [],
        },
      },
    };

    // 2-argument buildAiPlanningSnapshot(worldState, actorAirlineId) strips player cash without requiring catalog option.
    const twoArgSnap = buildAiPlanningSnapshot(activeState, aiId);
    expect(must(twoArgSnap.sandboxState.airlines[playerId]).ledger.cash).toBe(0n);

    const fullSnap = buildAiPlanningSnapshot(activeState, aiId, {
      catalog,
      cooldownMemory: {
        lastEntryWeekByOd: {},
        lastExitWeekByOd: { 'APT_WST:APT_LON': 2, 'APT_LON:APT_WST': 2 },
      },
    });

    const generated = generateAiCandidatePlans({
      snapshot: fullSnap,
      workingState: fullSnap.sandboxState,
      catalog,
      personality: AI_PERSONALITIES.balanced,
      budget: DIFFICULTY_BUDGETS.hard,
      rng: createSeededRng('fare-sell-gen'),
      roundIndex: 1,
      preExistingOwnAircraftIds: new Set([
        must(applied.state.fleet[triAcId]).id,
        must(applied.state.fleet[idleAcId]).id,
      ]),
      isDistressed: false,
    });

    // Verify +/-10% fare adjustments on both standalone and through-services AND immediate SellAircraft on idle tail!
    expect(
      generated.some(
        (c) =>
          c.kind === 'fare_adjustment' &&
          c.batch.commands[0]?.command.kind === 'UpsertService' &&
          c.batch.commands[0].command.fareCents === 24_200,
      ),
    ).toBe(true);
    expect(
      generated.some(
        (c) =>
          c.kind === 'fare_adjustment' &&
          c.batch.commands[0]?.command.kind === 'UpsertThroughService' &&
          c.batch.commands[0].command.fareCents === 55_000,
      ),
    ).toBe(true);
    expect(
      generated.some(
        (c) =>
          c.kind === 'fare_adjustment' &&
          c.batch.commands[0]?.command.kind === 'UpsertThroughService' &&
          c.batch.commands[0].command.fareCents === 45_000,
      ),
    ).toBe(true);
    expect(
      generated.some(
        (c) =>
          c.kind === 'fleet_downsize' &&
          c.batch.commands[0]?.command.kind === 'SellAircraft' &&
          c.batch.commands[0].command.aircraftId === must(applied.state.fleet[idleAcId]).id,
      ),
    ).toBe(true);

    // Verify route re-entry within < 4 weeks of exit (exited WST<->LON at week 2, current week 3 -> elapsed 1 < 4) is blocked!
    const reentryCandidate: AiCandidatePlan = {
      candidateId: 'reenter:wst:lon:w3',
      kind: 'schedule_addition',
      description: 'Re-enter WST->LON 1 week after exit',
      effectiveFromMinute: 3 * MINUTES_PER_WEEK,
      touchedOdMarkets: ['APT_WST:APT_LON'],
      tieBreakDraw: 1,
      batch: {
        id: asBatchId('b:reenter:w3'),
        commands: [
          {
            id: asCommandId('c:reenter:svc'),
            worldId: activeState.worldId,
            airlineId: aiId,
            expectedVersion: activeState.currentVersion,
            command: {
              kind: 'UpsertService',
              serviceId: asServiceId('svc:ai:reenter:WST:LON'),
              originId: asAirportId('APT_WST'),
              destinationId: asAirportId('APT_LON'),
              fareCents: 95_000,
            },
          },
        ],
      },
    };

    const reentryPlan = planRivalAirlineWeek({
      snapshot: fullSnap,
      catalog,
      injectedCandidates: [reentryCandidate],
      includeGeneratedCandidates: false,
    });
    expect(reentryPlan.acceptedBatches).toHaveLength(0);
    expect(reentryPlan.decisionLog.evaluations[0]?.rejectionCode).toBe('COOLDOWN_ROUTE_REVERSAL');
  });

  it('RT-1 (ADR 0015): proposeNonDestructiveNearestSlotRotations permits 7/7 high-utilization daily schedules (< 420m base idle) in clockMode="realtime" while preserving >= 420m in legacy weekly mode and rejecting overlaps/discontinuities', () => {
    const catalog = buildTestCatalog();
    const { state: weeklyState, aiId } = createTwoAirlineWorld();
    const realtimeState: WorldState = {
      ...weeklyState,
      settings: {
        ...weeklyState.settings,
        clockMode: 'realtime',
      },
    };
    const nb180 = must(M0_CATALOG_BUNDLE.aircraftTypes[1], 'AC_NB_180');
    const wst = asAirportId('APT_WST');
    const est = asAirportId('APT_EST');
    const mid = asAirportId('APT_MID');
    const svcOut = asServiceId('svc:ai:rt1:WST:EST');
    const svcIn = asServiceId('svc:ai:rt1:EST:WST');
    const servicesWithDrafts: Record<string, CommercialServiceState> = {
      [svcOut]: {
        id: svcOut,
        airlineId: aiId,
        originId: wst,
        destinationId: est,
        fareCents: 35_000n,
        fareHistory: [{ fareCents: 35_000n, effectiveAtMinute: asSimMinute(0) }],
        lifecycle: 'active',
        discontinueEffectiveMinute: null,
      },
      [svcIn]: {
        id: svcIn,
        airlineId: aiId,
        originId: est,
        destinationId: wst,
        fareCents: 35_000n,
        fareHistory: [{ fareCents: 35_000n, effectiveAtMinute: asSimMinute(0) }],
        lifecycle: 'active',
        discontinueEffectiveMinute: null,
      },
    };

    // 300 + 750 + 300 + 40 = 1,390m/day -> 7 * 1,390 = 9,730m/week, leaving 350m total weekly base idle (< 420m)
    const highUtilizationLegs = [
      {
        serviceId: svcOut,
        originId: wst,
        destinationId: est,
        blockMinutes: 300,
        dwellAfterArrivalMinutes: 750,
      },
      {
        serviceId: svcIn,
        originId: est,
        destinationId: wst,
        blockMinutes: 300,
        dwellAfterArrivalMinutes: nb180.turnaroundMinutes,
      },
    ] as const;
    const dailyDepartures = [0, 1440, 2880, 4320, 5760, 7200, 8640] as const;

    const weeklyProposal = proposeNonDestructiveNearestSlotRotations({
      state: weeklyState,
      catalog,
      aircraftRef: { batchRef: 'ac-rt1' },
      aircraftType: nb180,
      maintenanceBaseId: wst,
      servicesWithDrafts,
      existingKeptRotations: [],
      proposedLegSpecs: highUtilizationLegs,
      desiredUtcDepartures: dailyDepartures,
      maxShiftMinutes: 120,
      rotationIdPrefix: 'rot:rt1:weekly',
      nextBoundaryMinute: asSimMinute(MINUTES_PER_WEEK),
    });
    expect(weeklyProposal).toBeNull();

    const realtimeProposal = proposeNonDestructiveNearestSlotRotations({
      state: realtimeState,
      catalog,
      aircraftRef: { batchRef: 'ac-rt1' },
      aircraftType: nb180,
      maintenanceBaseId: wst,
      servicesWithDrafts,
      existingKeptRotations: [],
      proposedLegSpecs: highUtilizationLegs,
      desiredUtcDepartures: dailyDepartures,
      maxShiftMinutes: 120,
      rotationIdPrefix: 'rot:rt1:realtime',
      nextBoundaryMinute: asSimMinute(MINUTES_PER_WEEK),
    });
    expect(realtimeProposal).not.toBeNull();
    expect(realtimeProposal?.rotations).toHaveLength(7);
    expect(realtimeProposal?.totalAbsShiftMinutes).toBe(0);

    // Realtime mode still rejects overlapping rotations on the same tail
    const existingDay0 = must(realtimeProposal?.rotations[0], 'day0 rotation');
    const overlappingProposal = proposeNonDestructiveNearestSlotRotations({
      state: realtimeState,
      catalog,
      aircraftRef: { batchRef: 'ac-rt1' },
      aircraftType: nb180,
      maintenanceBaseId: wst,
      servicesWithDrafts,
      existingKeptRotations: [existingDay0],
      proposedLegSpecs: highUtilizationLegs,
      desiredUtcDepartures: [60],
      maxShiftMinutes: 30,
      rotationIdPrefix: 'rot:rt1:overlap',
      nextBoundaryMinute: asSimMinute(MINUTES_PER_WEEK),
    });
    expect(overlappingProposal).toBeNull();

    // Realtime mode still rejects broken circular airport continuity
    const brokenContinuityProposal = proposeNonDestructiveNearestSlotRotations({
      state: realtimeState,
      catalog,
      aircraftRef: { batchRef: 'ac-rt1' },
      aircraftType: nb180,
      maintenanceBaseId: wst,
      servicesWithDrafts,
      existingKeptRotations: [],
      proposedLegSpecs: [
        highUtilizationLegs[0],
        {
          serviceId: svcIn,
          originId: est,
          destinationId: mid,
          blockMinutes: 200,
          dwellAfterArrivalMinutes: nb180.turnaroundMinutes,
        },
      ],
      desiredUtcDepartures: [0, 1440],
      maxShiftMinutes: 60,
      rotationIdPrefix: 'rot:rt1:discontinuous',
      nextBoundaryMinute: asSimMinute(MINUTES_PER_WEEK),
    });
    expect(brokenContinuityProposal).toBeNull();
  });
});
