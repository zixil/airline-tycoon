import { describe, expect, it } from 'vitest';
import { createSeededRng } from '@airline-tycoon/shared';
import { EVENT_PRIORITY, RULES_VERSION, STATE_SCHEMA_VERSION, WORLD_EPOCH_MINUTE } from './index.js';

describe('packages/simulation M0 boundary shell', () => {
  it('exposes pinned rules version and event priority ordering', () => {
    expect(RULES_VERSION).toBe('0.3.4-m0');
    expect(STATE_SCHEMA_VERSION).toBe(1);
    expect(WORLD_EPOCH_MINUTE).toBe(0);
    expect(EVENT_PRIORITY.ARRIVALS_AND_GROUND_OCCUPANCY).toBeLessThan(EVENT_PRIORITY.DEPARTURES);

    const rng = createSeededRng('sim-smoke');
    expect(rng.nextUint32()).toBeTypeOf('number');
  });
});
