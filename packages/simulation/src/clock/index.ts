import { asSimMinute, type SimMinute } from '@airline-tycoon/shared';
import { DEMAND_TABLES_HASH, DEMAND_TABLES_VERSION } from '../demand/profiles.js';
import { LUT_HASH, LUT_VERSION } from '../lut/index.js';

export const RULES_BASE_VERSION = '0.3.4-m1d' as const;
export const RULES_VERSION =
  `${RULES_BASE_VERSION}+lut${String(LUT_VERSION)}.${LUT_HASH.slice(0, 12)}.dem${String(DEMAND_TABLES_VERSION)}.${DEMAND_TABLES_HASH.slice(0, 8)}` as const;
export const STATE_SCHEMA_VERSION = 1 as const;
export const WORLD_EPOCH_MINUTE: SimMinute = asSimMinute(0);

/**
 * Versioned authoritative event priority table (ARCHITECTURE.md §8).
 */
export const EVENT_PRIORITY = {
  ARRIVALS_AND_GROUND_OCCUPANCY: 10,
  STAGED_LIFECYCLE_AND_RETIREMENT: 20,
  ACCOUNTING_CLOSE_AND_AI_PLANNING: 30,
  QUEUED_COMMAND_BATCHES: 40,
  NEWLY_STAGED_SAME_MINUTE_LIFECYCLE: 50,
  DEMAND_AND_BOOKING: 60,
  DEPARTURES: 70,
} as const;

export type EventPriorityCode = (typeof EVENT_PRIORITY)[keyof typeof EVENT_PRIORITY];

export * from './heap.js';
