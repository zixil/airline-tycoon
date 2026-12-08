import { describe, expect, it } from 'vitest';
import { createSeededRng } from '@airline-tycoon/shared';
import {
  EVENT_PRIORITY,
  LUT_HASH,
  RULES_BASE_VERSION,
  RULES_VERSION,
  STATE_SCHEMA_VERSION,
  WORLD_EPOCH_MINUTE,
} from './index.js';

describe('packages/simulation M1-A rules metadata', () => {
  it('exposes pinned rules version with embedded LUT hash and event priority ordering', () => {
    expect(RULES_BASE_VERSION).toBe('0.3.4-m1a');
    expect(LUT_HASH).toMatch(/^[a-f0-9]{64}$/);
    expect(RULES_VERSION).toBe(`${RULES_BASE_VERSION}+lut1.${LUT_HASH.slice(0, 12)}`);
    expect(STATE_SCHEMA_VERSION).toBe(1);
    expect(WORLD_EPOCH_MINUTE).toBe(0);
    expect(EVENT_PRIORITY.ARRIVALS_AND_GROUND_OCCUPANCY).toBeLessThan(EVENT_PRIORITY.DEPARTURES);

    const rng = createSeededRng('sim-smoke');
    expect(rng.nextUint32()).toBeTypeOf('number');
  });
});
