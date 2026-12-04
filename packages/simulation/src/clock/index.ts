import { asSimMinute, type SimMinute } from '@airline-tycoon/shared';

export const RULES_VERSION = '0.3.4-m0' as const;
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
