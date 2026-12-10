import { describe, expect, it } from 'vitest';
import {
  MINUTES_PER_DAY,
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
  createSeededRng,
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
  createCatalogIndex,
  createInitialWorldState,
  validateWorldStateInvariants,
  type WorldState,
} from '@airline-tycoon/simulation';
import {
  DIFFICULTY_BUDGETS,
  buildAiPlanningSnapshot,
  estimateRecurringWeeklyOperatingCostCents,
  generateAiCandidatePlans,
  planRivalAirlineWeek,
  resolveAiPersonality,
} from './index.js';

const WORLD_ID = asWorldId('w-ai-multibase');
const PLAYER_ID = asAirlineId('AL_PLAYER');
const AI_ID = asAirlineId('AL_AI_MULTI');

const APT_HUB1 = asAirportId('APT_HUB1');
const APT_HUB2 = asAirportId('APT_HUB2');
const APT_SPK1 = asAirportId('APT_SPK1');
const APT_SPK2 = asAirportId('APT_SPK2');
const APT_SPK3 = asAirportId('APT_SPK3');
const APT_SPK4 = asAirportId('APT_SPK4');

const AC_NB = asAircraftTypeId('AC_NB_150');

function makeAirport(
  id: ReturnType<typeof asAirportId>,
  iata: string,
  latDeg: number,
  lonDeg: number,
  pop = 4_000_000,
): AirportFixture {
  return {
    id,
    iataCode: iata,
    icaoCode: `K${iata}`,
    name: `${iata} Airport`,
    city: iata,
    country: 'US',
    region: 'NA',
    latitudeMicrodeg: Math.round(latDeg * 1_000_000),
    longitudeMicrodeg: Math.round(lonDeg * 1_000_000),
    elevationMeters: 40,
    populationCatchment: pop,
    incomeIndexBps: 10_000,
    tourismIndexBps: 10_000,
    runwayCount: 2,
    longestRunwayMeters: 3_600,
    runwayEfficiencyBps: 8_500,
    capacityProvenance: 'published',
    capacitySourceVersion: 'test-v1',
    movementsPerHour: 40,
    movementsPer15Minutes: 14,
    departureFeeCents: 20_000,
    arrivalFeeCents: 20_000,
    utcOffsetMinutes: -300,
  };
}

function makeCatalog() {
  const aircraftTypes: AircraftTypeFixture[] = [
    {
      id: AC_NB,
      modelCode: 'NB150',
      manufacturer: 'TestAir',
      name: 'Narrowbody 150',
      economySeats: 150,
      rangeMeters: 4_500_000,
      cruiseKmh: 840,
      turnaroundMinutes: 45,
      fuelBurnKgPerKmMilli: 2_400,
      fixedFuelKgMilli: 400_000,
      maintenanceCentsPerBlockHour: 90_000,
      crewCentsPerBlockHour: 70_000,
      purchasePriceCents: '2000000000', // $20M
      minRunwayLengthMeters: 2_000,
    },
  ];
  const bundle: CatalogBundle = {
    catalogId: asCatalogId('cat-ai-multibase'),
    version: '1.0.0',
    provenance: 'synthetic-test',
    licenseId: 'MIT',
    airports: [
      makeAirport(APT_HUB1, 'HB1', 40.6, -73.8, 7_000_000),
      makeAirport(APT_HUB2, 'HB2', 33.9, -118.4, 7_000_000),
      makeAirport(APT_SPK1, 'SP1', 42.3, -71.0, 4_500_000),
      makeAirport(APT_SPK2, 'SP2', 38.9, -77.0, 4_500_000),
      makeAirport(APT_SPK3, 'SP3', 37.6, -122.4, 5_000_000),
      makeAirport(APT_SPK4, 'SP4', 47.4, -122.3, 5_000_000),
    ],
    aircraftTypes,
  };
  return createCatalogIndex(bundle);
}

function makeBatch(
  batchId: string,
  airlineId: ReturnType<typeof asAirlineId>,
  commands: readonly Command[],
): CommandBatch {
  return {
    id: asBatchId(batchId),
    commands: commands.map((command, idx) => ({
      id: asCommandId(`${batchId}-c${String(idx + 1)}`),
      worldId: WORLD_ID,
      airlineId,
      expectedVersion: 0,
      command,
    })),
  };
}

function createBaseWorld(operatingBaseIds?: readonly ReturnType<typeof asAirportId>[]): WorldState {
  const catalog = makeCatalog();
  return createInitialWorldState({
    worldId: WORLD_ID,
    ownerId: 'player-1',
    name: 'AI Multi-Base World',
    seed: 'ai-multibase-seed-1',
    catalogId: catalog.catalogId,
    catalogVersion: catalog.version,
    airlines: [
      { id: PLAYER_ID, name: 'Player Air', isHuman: true, homeAirportId: APT_SPK1 },
      {
        id: AI_ID,
        name: 'MultiBase AI',
        isHuman: false,
        homeAirportId: APT_HUB1,
        ...(operatingBaseIds ? { operatingBaseIds } : {}),
      },
    ],
  }).state;
}

describe('Multi-Base AI Awareness (Increment A)', () => {
  it('generates atomic investment plans, spare-tail schedules, and hub-wave banks across all operatingBaseIds', () => {
    const catalog = makeCatalog();
    const initial = createBaseWorld([APT_HUB1, APT_HUB2]);

    // Give AI one scheduled spoke at Base #2 (APT_HUB2 <-> APT_SPK3) and one idle spare tail stationed at Base #2
    const setupRes = applyCommandBatch({
      state: initial,
      batch: makeBatch('b-ai-setup', AI_ID, [
        { kind: 'BuyAircraft', ref: 'hub2_spoke', typeId: AC_NB, baseId: APT_HUB2 },
        { kind: 'BuyAircraft', ref: 'hub2_spare', typeId: AC_NB, baseId: APT_HUB2 },
        {
          kind: 'UpsertService',
          serviceId: asServiceId('SVC_HB2_SP3'),
          originId: APT_HUB2,
          destinationId: APT_SPK3,
          fareCents: 18_000,
        },
        {
          kind: 'UpsertService',
          serviceId: asServiceId('SVC_SP3_HB2'),
          originId: APT_SPK3,
          destinationId: APT_HUB2,
          fareCents: 18_000,
        },
        {
          kind: 'SetAircraftSchedule',
          aircraft: { batchRef: 'hub2_spoke' },
          revision: {
            revisionId: asRevisionId('REV_HB2_INIT'),
            effectiveFromMinute: 0,
            rotations: Array.from({ length: 7 }, (_, day) => ({
              rotationId: asRotationId(`ROT_HB2_D${String(day)}`),
              aircraft: { batchRef: 'hub2_spoke' },
              departureMinuteOfWeek: day * MINUTES_PER_DAY + 480,
              legs: [
                { legId: 'L1', serviceId: asServiceId('SVC_HB2_SP3'), dwellAfterArrivalMinutes: 45 },
                { legId: 'L2', serviceId: asServiceId('SVC_SP3_HB2'), dwellAfterArrivalMinutes: 45 },
              ],
            })),
          },
        },
      ]),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
      materializeOccurrences: true,
    });
    expect(setupRes.ok).toBe(true);
    if (!setupRes.ok) throw new Error(setupRes.error.message);

    const snapshot = buildAiPlanningSnapshot(setupRes.state, AI_ID, { catalog });
    expect(snapshot.self.operatingBaseIds).toEqual([APT_HUB1, APT_HUB2]);

    const personality = resolveAiPersonality(AI_ID, setupRes.state.seed, 'hub_connector');
    const candidates = generateAiCandidatePlans({
      snapshot,
      workingState: snapshot.sandboxState,
      catalog,
      personality,
      budget: DIFFICULTY_BUDGETS.normal,
      rng: createSeededRng('ai-mb-gen-1'),
      roundIndex: 1,
      preExistingOwnAircraftIds: new Set(snapshot.self.fleet.map((a) => a.id)),
      isDistressed: false,
    });

    // 1. Atomic investment plans target BOTH Base #1 (APT_HUB1) and Base #2 (APT_HUB2)
    const buyBases = new Set<string>();
    for (const c of candidates) {
      for (const env of c.batch.commands) {
        if (env.command.kind === 'BuyAircraft') {
          buyBases.add(env.command.baseId);
        }
      }
    }
    expect(buyBases.has(APT_HUB1)).toBe(true);
    expect(buyBases.has(APT_HUB2)).toBe(true);

    // 2. Spare tail stationed at Base #2 (AC_0002) receives schedule additions anchored at APT_HUB2
    const spareHub2Adds = candidates.filter(
      (c) =>
        c.kind === 'schedule_addition' &&
        c.batch.commands.some(
          (env) =>
            env.command.kind === 'SetAircraftSchedule' &&
            'aircraftId' in env.command.aircraft &&
            env.command.aircraft.aircraftId === 'AC_0002',
        ),
    );
    expect(spareHub2Adds.length).toBeGreaterThan(0);

    // 3. Hub-wave candidates discovered specifically for Base #2 (linking with APT_SPK3 across APT_HUB2)
    const hub2Waves = candidates.filter(
      (c) =>
        c.topology === 'hub_wave' &&
        c.touchedOdMarkets.some((od) => od.startsWith(`${APT_SPK3}:`) || od.endsWith(`:${APT_SPK3}`)),
    );
    expect(hub2Waves.length).toBeGreaterThan(0);

    // 4. Full AI planner accepts valid batches that pass authoritative validation & invariants
    const planned = planRivalAirlineWeek({
      snapshot,
      catalog,
      personalityId: 'hub_connector',
      difficulty: 'normal',
    });
    expect(planned.acceptedBatches.length).toBeGreaterThan(0);
    let appliedState = setupRes.state;
    for (const batch of planned.acceptedBatches) {
      const res = applyCommandBatch({
        state: appliedState,
        batch,
        catalog,
        nextBoundaryMinute: asSimMinute(0),
        materializeOccurrences: true,
      });
      expect(res.ok, res.ok ? '' : res.error.message).toBe(true);
      if (res.ok) appliedState = res.state;
    }
    expect(validateWorldStateInvariants({ state: appliedState, catalog }).ok).toBe(true);
  });

  it('continues planning cleanly when original homeAirportId was closed and only Base #2 remains', () => {
    const catalog = makeCatalog();
    const initial = createBaseWorld([APT_HUB1]);

    // Establish Base #2 then close original homeAirportId (APT_HUB1)
    const relocated = applyCommandBatch({
      state: initial,
      batch: makeBatch('b-relocate', AI_ID, [
        { kind: 'EstablishBase', airportId: APT_HUB2 },
        { kind: 'CloseBase', airportId: APT_HUB1 },
      ]),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(relocated.ok).toBe(true);
    if (!relocated.ok) throw new Error(relocated.error.message);

    const snapshot = buildAiPlanningSnapshot(relocated.state, AI_ID, { catalog });
    expect(snapshot.self.homeAirportId).toBe(APT_HUB1);
    expect(snapshot.self.operatingBaseIds).toEqual([APT_HUB2]);

    const planned = planRivalAirlineWeek({
      snapshot,
      catalog,
      difficulty: 'normal',
    });
    expect(planned.acceptedBatches.length).toBeGreaterThan(0);

    // Every BuyAircraft command must target the active base APT_HUB2 (never closed APT_HUB1!)
    for (const batch of planned.acceptedBatches) {
      for (const env of batch.commands) {
        if (env.command.kind === 'BuyAircraft') {
          expect(env.command.baseId).toBe(APT_HUB2);
        }
      }
      const res = applyCommandBatch({
        state: relocated.state,
        batch,
        catalog,
        nextBoundaryMinute: asSimMinute(0),
        materializeOccurrences: true,
      });
      expect(res.ok, res.ok ? '' : res.error.message).toBe(true);
    }
  });

  it('includes extra-base weekly overhead in recurring operating-cost estimate while excluding one-off base establishment fees', () => {
    const catalog = makeCatalog();
    const initial = createBaseWorld([APT_HUB1]);

    const singleBaseCost = estimateRecurringWeeklyOperatingCostCents({
      state: initial,
      airlineId: AI_ID,
      horizonStartMinute: asSimMinute(0),
      catalog,
    });
    expect(singleBaseCost).toBe(DEFAULT_WEEKLY_OVERHEAD_CENTS);

    // Establish Base #2 and advance 1 week so Week 0 report exists after the $15M establishment transaction
    const w0 = advanceWeek({
      state: initial,
      catalog,
      commandBatches: [
        makeBatch('b-est-hub2', AI_ID, [{ kind: 'EstablishBase', airportId: APT_HUB2 }]),
      ],
    });
    expect(w0.weekReport).not.toBeNull();

    const snapAfterEstablish = buildAiPlanningSnapshot(w0.state, AI_ID, {
      catalog,
      ...(w0.weekReport ? { recentWeekReports: [w0.weekReport] } : {}),
    });

    // Recurring cost must be exactly 500,000 + 250,000 = 750,000 cents — NOT inflated by $15,000,000!
    expect(snapAfterEstablish.self.estimatedWeeklyOperatingCostCents).toBe(
      DEFAULT_WEEKLY_OVERHEAD_CENTS + DEFAULT_EXTRA_BASE_WEEKLY_OVERHEAD_CENTS,
    );
    expect(snapAfterEstablish.self.estimatedWeeklyOperatingCostCents).toBeLessThan(
      DEFAULT_BASE_ESTABLISHMENT_COST_CENTS,
    );
  });
});
