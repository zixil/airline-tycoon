import { describe, expect, it } from 'vitest';
import {
  MINUTES_PER_WEEK,
  asAircraftId,
  asAircraftTypeId,
  asAirlineId,
  asAirportId,
  asBatchId,
  asCommandId,
  asRevisionId,
  asRotationId,
  asServiceId,
  asSimMinute,
  asThroughServiceId,
  asWorldId,
  type CommandBatch,
  type CommandEnvelope,
} from '@airline-tycoon/shared';
import { loadCatalogFixture, resolveMvp100CatalogFixturePath } from '@airline-tycoon/database';
import {
  EVENT_PRIORITY,
  advanceTo,
  advanceWeek,
  computeWorldStateHash,
  createCatalogIndex,
  createInitialWorldState,
  verifyAccountingEquation,
} from '@airline-tycoon/simulation';

const WORLD_ID = asWorldId('world-golden-mvp100');
const HUMAN_ID = asAirlineId('AIRLINE_PACIFICA');
const RIVAL_EU_ID = asAirlineId('AIRLINE_EUROPA');
const RIVAL_AS_ID = asAirlineId('AIRLINE_ASIA');

function makeBatch(
  id: string,
  airlineId: ReturnType<typeof asAirlineId>,
  commands: CommandEnvelope['command'][],
): CommandBatch {
  return {
    id: asBatchId(id),
    commands: commands.map((command, idx) => ({
      id: asCommandId(`${id}-c${String(idx)}`),
      worldId: WORLD_ID,
      airlineId,
      expectedVersion: 0,
      command,
    })),
  };
}

describe('Milestone 1 Golden Replay Gate (100-airport / 10-aircraft synthetic MVP fixture)', () => {
  it('replays a 3-week multi-airline global world deterministically with pinned x64/ARM64 Golden Replay Hash', () => {
    const { bundle, contentHash } = loadCatalogFixture(resolveMvp100CatalogFixturePath());
    expect(bundle.airports).toHaveLength(100);
    expect(bundle.aircraftTypes).toHaveLength(10);
    expect(contentHash).toMatch(/^[a-f0-9]{64}$/);

    const catalog = createCatalogIndex(bundle);

    const init = createInitialWorldState({
      worldId: WORLD_ID,
      ownerId: 'golden-player',
      name: 'M1 Golden Global Replay',
      seed: 'airline-tycoon-m1-golden-v1',
      catalogId: bundle.catalogId,
      catalogVersion: bundle.version,
      airlines: [
        {
          id: HUMAN_ID,
          name: 'Pacifica Flagship',
          isHuman: true,
          homeAirportId: asAirportId('APT_WST'),
          startingCashCents: 15_000_000_000n,
        },
        {
          id: RIVAL_EU_ID,
          name: 'Meridian Euro',
          isHuman: false,
          homeAirportId: asAirportId('APT_LON'),
          startingCashCents: 15_000_000_000n,
        },
        {
          id: RIVAL_AS_ID,
          name: 'Sunrise Asia',
          isHuman: false,
          homeAirportId: asAirportId('APT_SHN'),
          startingCashCents: 15_000_000_000n,
        },
      ],
    }).state;

    // Week 0 setup across NA, EU, and AS hubs (including through-service WST->MNT->EST, transatlantic LON<->EST, and trans-Asian SHN<->HND<->STR)
    const w0BatchHuman = makeBatch('g-w0-pac', HUMAN_ID, [
      { kind: 'BuyAircraft', ref: 'pac1', typeId: asAircraftTypeId('AC_NB_180'), baseId: asAirportId('APT_WST') },
      { kind: 'BuyAircraft', ref: 'pac2', typeId: asAircraftTypeId('AC_NB_130'), baseId: asAirportId('APT_WST') },
      { kind: 'UpsertService', serviceId: asServiceId('SVC_PAC_WM'), originId: asAirportId('APT_WST'), destinationId: asAirportId('APT_MNT'), fareCents: 18_500 },
      { kind: 'UpsertService', serviceId: asServiceId('SVC_PAC_ME'), originId: asAirportId('APT_MNT'), destinationId: asAirportId('APT_EST'), fareCents: 24_500 },
      { kind: 'UpsertService', serviceId: asServiceId('SVC_PAC_EW'), originId: asAirportId('APT_EST'), destinationId: asAirportId('APT_WST'), fareCents: 38_000 },
      { kind: 'UpsertService', serviceId: asServiceId('SVC_PAC_WP'), originId: asAirportId('APT_WST'), destinationId: asAirportId('APT_PAC'), fareCents: 11_000 },
      { kind: 'UpsertService', serviceId: asServiceId('SVC_PAC_PW'), originId: asAirportId('APT_PAC'), destinationId: asAirportId('APT_WST'), fareCents: 11_000 },
      {
        kind: 'UpsertThroughService',
        throughServiceId: asThroughServiceId('TS_PAC_WME'),
        legServiceIds: [asServiceId('SVC_PAC_WM'), asServiceId('SVC_PAC_ME')],
        fareCents: 37_500,
      },
      {
        kind: 'SetAircraftSchedule',
        aircraft: { batchRef: 'pac1' },
        revision: {
          revisionId: asRevisionId('REV_PAC1_W0'),
          effectiveFromMinute: 0,
          rotations: [
            {
              rotationId: asRotationId('ROT_PAC1_MON'),
              aircraft: { batchRef: 'pac1' },
              departureMinuteOfWeek: 900,
              legs: [
                { legId: 'L1', serviceId: asServiceId('SVC_PAC_WM'), dwellAfterArrivalMinutes: 60 },
                { legId: 'L2', serviceId: asServiceId('SVC_PAC_ME'), dwellAfterArrivalMinutes: 60 },
                { legId: 'L3', serviceId: asServiceId('SVC_PAC_EW'), dwellAfterArrivalMinutes: 50 },
              ],
            },
            {
              rotationId: asRotationId('ROT_PAC1_SUN'),
              aircraft: { batchRef: 'pac1' },
              departureMinuteOfWeek: 9_840, // Sunday cross-week rotation
              legs: [
                { legId: 'L1', serviceId: asServiceId('SVC_PAC_WM'), dwellAfterArrivalMinutes: 60 },
                { legId: 'L2', serviceId: asServiceId('SVC_PAC_ME'), dwellAfterArrivalMinutes: 60 },
                { legId: 'L3', serviceId: asServiceId('SVC_PAC_EW'), dwellAfterArrivalMinutes: 50 },
              ],
            },
          ],
        },
      },
      {
        kind: 'SetAircraftSchedule',
        aircraft: { batchRef: 'pac2' },
        revision: {
          revisionId: asRevisionId('REV_PAC2_W0'),
          effectiveFromMinute: 0,
          rotations: [
            {
              rotationId: asRotationId('ROT_PAC2_WED'),
              aircraft: { batchRef: 'pac2' },
              departureMinuteOfWeek: 3_900,
              legs: [
                { legId: 'L1', serviceId: asServiceId('SVC_PAC_WP'), dwellAfterArrivalMinutes: 45 },
                { legId: 'L2', serviceId: asServiceId('SVC_PAC_PW'), dwellAfterArrivalMinutes: 45 },
              ],
            },
          ],
        },
      },
    ]);

    const w0BatchEu = makeBatch('g-w0-eu', RIVAL_EU_ID, [
      { kind: 'BuyAircraft', ref: 'eu1', typeId: asAircraftTypeId('AC_WB_260'), baseId: asAirportId('APT_LON') },
      { kind: 'UpsertService', serviceId: asServiceId('SVC_EU_LE'), originId: asAirportId('APT_LON'), destinationId: asAirportId('APT_EST'), fareCents: 62_000 },
      { kind: 'UpsertService', serviceId: asServiceId('SVC_EU_EL'), originId: asAirportId('APT_EST'), destinationId: asAirportId('APT_LON'), fareCents: 62_000 },
      {
        kind: 'SetAircraftSchedule',
        aircraft: { batchRef: 'eu1' },
        revision: {
          revisionId: asRevisionId('REV_EU1_W0'),
          effectiveFromMinute: 0,
          rotations: [
            {
              rotationId: asRotationId('ROT_EU1_TUE'),
              aircraft: { batchRef: 'eu1' },
              departureMinuteOfWeek: 2_040,
              legs: [
                { legId: 'L1', serviceId: asServiceId('SVC_EU_LE'), dwellAfterArrivalMinutes: 90 },
                { legId: 'L2', serviceId: asServiceId('SVC_EU_EL'), dwellAfterArrivalMinutes: 90 },
              ],
            },
            {
              rotationId: asRotationId('ROT_EU1_FRI'),
              aircraft: { batchRef: 'eu1' },
              departureMinuteOfWeek: 6_360,
              legs: [
                { legId: 'L1', serviceId: asServiceId('SVC_EU_LE'), dwellAfterArrivalMinutes: 90 },
                { legId: 'L2', serviceId: asServiceId('SVC_EU_EL'), dwellAfterArrivalMinutes: 90 },
              ],
            },
          ],
        },
      },
    ]);

    const w0BatchAs = makeBatch('g-w0-as', RIVAL_AS_ID, [
      { kind: 'BuyAircraft', ref: 'as1', typeId: asAircraftTypeId('AC_NB_220LR'), baseId: asAirportId('APT_SHN') },
      { kind: 'UpsertService', serviceId: asServiceId('SVC_AS_SH'), originId: asAirportId('APT_SHN'), destinationId: asAirportId('APT_HND'), fareCents: 24_000 },
      { kind: 'UpsertService', serviceId: asServiceId('SVC_AS_HS'), originId: asAirportId('APT_HND'), destinationId: asAirportId('APT_STR'), fareCents: 44_000 },
      { kind: 'UpsertService', serviceId: asServiceId('SVC_AS_SS'), originId: asAirportId('APT_STR'), destinationId: asAirportId('APT_SHN'), fareCents: 38_000 },
      {
        kind: 'UpsertThroughService',
        throughServiceId: asThroughServiceId('TS_AS_SHS'),
        legServiceIds: [asServiceId('SVC_AS_SH'), asServiceId('SVC_AS_HS')],
        fareCents: 58_000,
      },
      {
        kind: 'SetAircraftSchedule',
        aircraft: { batchRef: 'as1' },
        revision: {
          revisionId: asRevisionId('REV_AS1_W0'),
          effectiveFromMinute: 0,
          rotations: [
            {
              rotationId: asRotationId('ROT_AS1_THU'),
              aircraft: { batchRef: 'as1' },
              departureMinuteOfWeek: 4_560,
              legs: [
                { legId: 'L1', serviceId: asServiceId('SVC_AS_SH'), dwellAfterArrivalMinutes: 75 },
                { legId: 'L2', serviceId: asServiceId('SVC_AS_HS'), dwellAfterArrivalMinutes: 75 },
                { legId: 'L3', serviceId: asServiceId('SVC_AS_SS'), dwellAfterArrivalMinutes: 60 },
              ],
            },
          ],
        },
      },
    ]);

    const w0 = advanceWeek({
      state: init,
      catalog,
      commandBatches: [w0BatchHuman, w0BatchEu, w0BatchAs],
    });
    expect(w0.reachedTarget).toBe(true);
    expect(w0.batchOutcomes.every((o) => o.ok)).toBe(true);

    // Week 1: retire AC_0002 (pac2) & cancel SVC_PAC_WP/SVC_PAC_PW at Week 1 boundary
    const w1BatchHuman = makeBatch('g-w1-pac', HUMAN_ID, [
      { kind: 'RetireAircraft', aircraftId: asAircraftId('AC_0002'), effectiveFromMinute: MINUTES_PER_WEEK },
      { kind: 'CancelService', serviceId: asServiceId('SVC_PAC_WP'), effectiveFromMinute: MINUTES_PER_WEEK },
      { kind: 'CancelService', serviceId: asServiceId('SVC_PAC_PW'), effectiveFromMinute: MINUTES_PER_WEEK },
    ]);

    const w1 = advanceWeek({
      state: w0.state,
      catalog,
      commandBatches: [w1BatchHuman],
    });
    expect(w1.reachedTarget).toBe(true);
    expect(w1.batchOutcomes.every((o) => o.ok)).toBe(true);

    // Week 2: run via bounded chunked advanceTo (maxEvents: 5) and compare to full advanceWeek!
    const w2Direct = advanceWeek({
      state: w1.state,
      catalog,
    });
    expect(w2Direct.reachedTarget).toBe(true);

    let chunkedState = w1.state;
    let steps = 0;
    while (steps < 500) {
      steps += 1;
      const chunk = advanceTo({
        state: chunkedState,
        catalog,
        targetMinute: asSimMinute(3 * MINUTES_PER_WEEK),
        targetPhase: EVENT_PRIORITY.ACCOUNTING_CLOSE_AND_AI_PLANNING,
        maxEvents: 5,
      });
      chunkedState = chunk.state;
      if (chunk.reachedTarget) break;
    }

    const finalHash = computeWorldStateHash(w2Direct.state);
    expect(computeWorldStateHash(chunkedState)).toBe(finalHash);

    // Verify all airline ledgers balance and key lifecycle invariants held
    for (const airline of Object.values(w2Direct.state.airlines)) {
      expect(verifyAccountingEquation(airline.ledger)).toBe(true);
    }
    expect(w2Direct.state.fleet.AC_0002?.lifecycle).toBe('sold');
    expect(w2Direct.state.services.SVC_PAC_WP?.lifecycle).toBe('discontinued');
    expect(w2Direct.weekReport?.totalCompletedOdTrips ?? 0n).toBeGreaterThan(0n);

    // Pin exact deterministic Golden Replay Hash (verified bit-identical across x64 & ARM64)
    expect(finalHash).toBe('eef44bca439711d2d981a222cb93217b07dd89ad00f88e2c2c1944ccb63689e0');
  });
});
