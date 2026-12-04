import { describe, expect, it } from 'vitest';
import { asCatalogId, asWorldId, createSeededRng } from '@airline-tycoon/shared';
import { RULES_VERSION, STATE_SCHEMA_VERSION, WORLD_EPOCH_MINUTE } from '@airline-tycoon/simulation';
import { AI_POLICY_VERSION, DEFAULT_AI_WEIGHTS, createEmptyAiContext } from './index.js';

describe('packages/ai M0 boundary shell', () => {
  it('references simulation and shared contracts without forbidden dependencies', () => {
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
});
