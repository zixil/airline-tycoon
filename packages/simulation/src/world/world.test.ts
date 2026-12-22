import { describe, expect, it } from 'vitest';
import {
  asAirlineId,
  asAirportId,
  asCatalogId,
  asEventId,
  asWorldId,
  asSimMinute,
} from '@airline-tycoon/shared';
import { EVENT_PRIORITY, RULES_VERSION } from '../clock/index.js';
import { canonicalJsonStringify, sha256Hex } from '../hash/index.js';
import { verifyAccountingEquation } from '../ledger/index.js';
import {
  DEFAULT_STARTING_CASH_CENTS,
  computeWorldStateHash,
  createInitialWorldState,
  deserializeWorldStateFromJson,
  requiresWeeklyBaseMaintenanceWindow,
  resolveWorldClockMode,
  serializeCanonicalWorldState,
  serializeWorldStateToJson,
  type WorldState,
} from './index.js';

describe('packages/simulation canonical hashing and WorldState', () => {
  it('matches NIST FIPS 180-4 and UTF-8 SHA-256 test vectors bit-for-bit', () => {
    const vectors: readonly [string, string][] = [
      ['', 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'],
      ['abc', 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'],
      [
        'abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq',
        '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
      ],
      [
        '航空大亨 — 固定标准时间 UTC+08:00',
        '724cacdb59fd296f32e61cc499544e7365c6abf9cf8acece025eca9abaafee4e',
      ],
    ];
    for (const [input, expected] of vectors) {
      expect(sha256Hex(input)).toBe(expected);
    }
  });

  it('serializes canonical JSON with sorted keys and decimal bigint strings', () => {
    const jsonA = canonicalJsonStringify({ z: 10n, a: { d: 2, b: 'x' }, m: -0 });
    const jsonB = canonicalJsonStringify({ m: 0, a: { b: 'x', d: 2 }, z: 10n });
    expect(jsonA).toBe(jsonB);
    expect(jsonA).toBe('{"a":{"b":"x","d":2},"m":0,"z":"10"}');
    expect(() => canonicalJsonStringify({ bad: Number.NaN })).toThrow(RangeError);
  });

  it('initializes balanced WorldState and computes deterministic hash invariant to key order and operational metadata', () => {
    const worldId = asWorldId('world-m1a-001');
    const catalogId = asCatalogId('cat-m0-synthetic-v1');
    const humanId = asAirlineId('AIRLINE_HUMAN');
    const rivalId = asAirlineId('AIRLINE_AI_1');

    const { state, ledgerEntries } = createInitialWorldState({
      worldId,
      ownerId: 'local-player',
      name: 'M1-A Sandbox',
      seed: 'm1a-seed-001',
      catalogId,
      catalogVersion: '1.0.0-m0',
      airlines: [
        {
          id: humanId,
          name: 'Pacific Wings',
          isHuman: true,
          homeAirportId: asAirportId('APT_WST'),
        },
        {
          id: rivalId,
          name: 'Atlantic Air',
          isHuman: false,
          homeAirportId: asAirportId('APT_EST'),
        },
      ],
    });

    const humanAirline = state.airlines[humanId];
    const rivalAirline = state.airlines[rivalId];
    expect(humanAirline).toBeDefined();
    expect(rivalAirline).toBeDefined();
    if (!humanAirline || !rivalAirline) {
      throw new Error('Expected initial airlines to exist');
    }

    expect(state.rulesVersion).toBe(RULES_VERSION);
    expect(ledgerEntries).toHaveLength(4);
    expect(humanAirline.ledger.cash).toBe(DEFAULT_STARTING_CASH_CENTS);
    expect(verifyAccountingEquation(humanAirline.ledger)).toBe(true);
    expect(verifyAccountingEquation(rivalAirline.ledger)).toBe(true);

    const canonicalJson = serializeCanonicalWorldState(state);
    const parsed = JSON.parse(canonicalJson) as Record<string, unknown>;
    expect(parsed.rulesVersion).toBe(RULES_VERSION);

    const baseHash = computeWorldStateHash(state);
    expect(baseHash).toMatch(/^[a-f0-9]{64}$/);
    expect(baseHash).toBe(sha256Hex(canonicalJson));

    // Reordered airline map keys + reordered settledIds + added operationalMeta must produce identical hash
    const reorderedState: WorldState = {
      ...state,
      airlines: {
        [rivalId]: rivalAirline,
        [humanId]: humanAirline,
      },
      settledIds: [...state.settledIds].reverse(),
      operationalMeta: {
        claimToken: 'ephemeral-claim-token-123',
        lastCommittedAtIso: '2026-12-07T21:00:00Z',
        workerInstanceId: 'worker-42',
      },
    };
    expect(computeWorldStateHash(reorderedState)).toBe(baseHash);

    // Event queue ordering normalization
    const ev1 = {
      id: asEventId('ev-1'),
      kind: 'arrival' as const,
      simMinute: asSimMinute(120),
      priority: EVENT_PRIORITY.ARRIVALS_AND_GROUND_OCCUPANCY,
      sequence: 1,
      payload: { leg: 'L1' },
    };
    const ev2 = {
      id: asEventId('ev-2'),
      kind: 'departure' as const,
      simMinute: asSimMinute(120),
      priority: EVENT_PRIORITY.DEPARTURES,
      sequence: 2,
      payload: { leg: 'L2' },
    };
    const withQueueA: WorldState = { ...state, eventQueue: [ev1, ev2] };
    const withQueueB: WorldState = { ...state, eventQueue: [ev2, ev1] };
    expect(computeWorldStateHash(withQueueA)).toBe(computeWorldStateHash(withQueueB));
    expect(computeWorldStateHash(withQueueA) !== baseHash).toBe(true);

    // Any authoritative mutation changes hash
    const mutatedClock: WorldState = {
      ...state,
      clock: { ...state.clock, simMinute: asSimMinute(1) },
    };
    expect(computeWorldStateHash(mutatedClock) !== baseHash).toBe(true);
  });

  it('RT-1 (ADR 0015): resolves clockMode, omits clockMode from canonical JSON for legacy/weekly worlds, and round-trips realtime worlds cleanly', () => {
    expect(resolveWorldClockMode(undefined)).toBe('weekly');
    expect(resolveWorldClockMode(null)).toBe('weekly');
    expect(resolveWorldClockMode('weekly')).toBe('weekly');
    expect(resolveWorldClockMode('realtime')).toBe('realtime');
    expect(resolveWorldClockMode({})).toBe('weekly');
    expect(resolveWorldClockMode({ clockMode: 'weekly' })).toBe('weekly');
    expect(resolveWorldClockMode({ clockMode: 'realtime' })).toBe('realtime');
    expect(requiresWeeklyBaseMaintenanceWindow(undefined)).toBe(true);
    expect(requiresWeeklyBaseMaintenanceWindow({ settings: {} })).toBe(true);
    expect(requiresWeeklyBaseMaintenanceWindow({ settings: { clockMode: 'weekly' } })).toBe(true);
    expect(requiresWeeklyBaseMaintenanceWindow({ settings: { clockMode: 'realtime' } })).toBe(
      false,
    );

    const baseSeed = {
      worldId: asWorldId('world-rt1-clockmode'),
      ownerId: 'local-player',
      name: 'RT-1 ClockMode Test',
      seed: 'rt1-clockmode-seed',
      catalogId: asCatalogId('cat-m0-synthetic-v1'),
      catalogVersion: '1.0.0-m0',
      airlines: [
        {
          id: asAirlineId('AIRLINE_HUMAN'),
          name: 'Realtime Air',
          isHuman: true,
          homeAirportId: asAirportId('APT_WST'),
        },
      ],
    } as const;

    const omittedState = createInitialWorldState(baseSeed).state;
    const explicitWeeklyState = createInitialWorldState({
      ...baseSeed,
      clockMode: 'weekly',
    }).state;
    const realtimeState = createInitialWorldState({
      ...baseSeed,
      clockMode: 'realtime',
    }).state;

    const omittedJson = serializeCanonicalWorldState(omittedState);
    const weeklyJson = serializeCanonicalWorldState(explicitWeeklyState);
    const realtimeJson = serializeCanonicalWorldState(realtimeState);

    expect(omittedJson).not.toContain('clockMode');
    expect(weeklyJson).toBe(omittedJson);
    expect(computeWorldStateHash(explicitWeeklyState)).toBe(computeWorldStateHash(omittedState));

    expect(realtimeJson).toContain('"clockMode":"realtime"');
    expect(computeWorldStateHash(realtimeState)).not.toBe(computeWorldStateHash(omittedState));

    const roundTrippedRealtime = deserializeWorldStateFromJson(
      serializeWorldStateToJson(realtimeState),
    );
    expect(roundTrippedRealtime.settings.clockMode).toBe('realtime');
    expect(resolveWorldClockMode(roundTrippedRealtime.settings)).toBe('realtime');
    expect(requiresWeeklyBaseMaintenanceWindow(roundTrippedRealtime)).toBe(false);
    expect(computeWorldStateHash(roundTrippedRealtime)).toBe(computeWorldStateHash(realtimeState));

    const roundTrippedOmitted = deserializeWorldStateFromJson(
      serializeWorldStateToJson(omittedState),
    );
    expect(roundTrippedOmitted.settings.clockMode).toBeUndefined();
    expect(resolveWorldClockMode(roundTrippedOmitted.settings)).toBe('weekly');
    expect(requiresWeeklyBaseMaintenanceWindow(roundTrippedOmitted)).toBe(true);
  });
});
