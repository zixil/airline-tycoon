import { sql } from 'drizzle-orm';
import {
  bigint,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

export const catalogs = pgTable('catalogs', {
  id: text('id').primaryKey(),
  contentHash: text('content_hash').notNull(),
  provenance: text('provenance').notNull(),
  licenseId: text('license_id').notNull(),
  version: text('version').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const airports = pgTable(
  'airports',
  {
    catalogId: text('catalog_id')
      .notNull()
      .references(() => catalogs.id, { onDelete: 'cascade' }),
    entityId: text('entity_id').notNull(),
    iataCode: text('iata_code').notNull(),
    icaoCode: text('icao_code').notNull(),
    name: text('name').notNull(),
    city: text('city').notNull(),
    country: text('country').notNull(),
    region: text('region').notNull(),
    latitudeMicrodeg: integer('latitude_microdeg').notNull(),
    longitudeMicrodeg: integer('longitude_microdeg').notNull(),
    elevationMeters: integer('elevation_meters').notNull(),
    populationCatchment: bigint('population_catchment', { mode: 'bigint' }).notNull(),
    incomeIndexBps: integer('income_index_bps').notNull(),
    tourismIndexBps: integer('tourism_index_bps').notNull(),
    runwayCount: integer('runway_count').notNull(),
    longestRunwayMeters: integer('longest_runway_meters').notNull(),
    runwayEfficiencyBps: integer('runway_efficiency_bps').notNull(),
    capacityProvenance: text('capacity_provenance').notNull(),
    capacitySourceVersion: text('capacity_source_version').notNull(),
    movementsPerHour: integer('movements_per_hour').notNull(),
    movementsPer15Minutes: integer('movements_per_15_minutes').notNull(),
    departureFeeCents: bigint('departure_fee_cents', { mode: 'bigint' }).notNull(),
    arrivalFeeCents: bigint('arrival_fee_cents', { mode: 'bigint' }).notNull(),
    utcOffsetMinutes: integer('utc_offset_minutes').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.catalogId, table.entityId] }),
    index('airports_catalog_iata_idx').on(table.catalogId, table.iataCode),
    check('airports_utc_offset_chk', sql`${table.utcOffsetMinutes} BETWEEN -720 AND 840`),
    check('airports_runway_count_chk', sql`${table.runwayCount} >= 0`),
    check('airports_longest_runway_chk', sql`${table.longestRunwayMeters} >= 0`),
    check('airports_efficiency_bps_chk', sql`${table.runwayEfficiencyBps} BETWEEN 0 AND 10000`),
    check(
      'airports_capacity_provenance_chk',
      sql`${table.capacityProvenance} IN ('published', 'estimated')`,
    ),
    check(
      'airports_movements_chk',
      sql`${table.movementsPerHour} >= 0 AND ${table.movementsPer15Minutes} >= 0 AND ${table.movementsPer15Minutes} <= ${table.movementsPerHour}`,
    ),
    check(
      'airports_zero_runway_capacity_chk',
      sql`${table.runwayCount} > 0 OR (${table.movementsPerHour} = 0 AND ${table.movementsPer15Minutes} = 0)`,
    ),
  ],
);

export const aircraftTypes = pgTable(
  'aircraft_types',
  {
    catalogId: text('catalog_id')
      .notNull()
      .references(() => catalogs.id, { onDelete: 'cascade' }),
    entityId: text('entity_id').notNull(),
    modelCode: text('model_code').notNull(),
    manufacturer: text('manufacturer').notNull(),
    name: text('name').notNull(),
    economySeats: integer('economy_seats').notNull(),
    rangeMeters: integer('range_meters').notNull(),
    cruiseKmh: integer('cruise_kmh').notNull(),
    turnaroundMinutes: integer('turnaround_minutes').notNull(),
    fuelBurnKgPerKmMilli: integer('fuel_burn_kg_per_km_milli').notNull(),
    fixedFuelKgMilli: integer('fixed_fuel_kg_milli').notNull(),
    maintenanceCentsPerBlockHour: bigint('maintenance_cents_per_block_hour', { mode: 'bigint' }).notNull(),
    crewCentsPerBlockHour: bigint('crew_cents_per_block_hour', { mode: 'bigint' }).notNull(),
    purchasePriceCents: bigint('purchase_price_cents', { mode: 'bigint' }).notNull(),
    minRunwayLengthMeters: integer('min_runway_length_meters').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.catalogId, table.entityId] }),
    check('aircraft_types_seats_chk', sql`${table.economySeats} > 0`),
    check('aircraft_types_range_chk', sql`${table.rangeMeters} > 0`),
    check('aircraft_types_runway_chk', sql`${table.minRunwayLengthMeters} >= 0`),
  ],
);

export const worlds = pgTable(
  'worlds',
  {
    id: text('id').primaryKey(),
    ownerId: text('owner_id').notNull(),
    name: text('name').notNull(),
    seed: text('seed').notNull(),
    rulesVersion: text('rules_version').notNull(),
    catalogId: text('catalog_id')
      .notNull()
      .references(() => catalogs.id),
    catalogVersion: text('catalog_version').notNull(),
    currentVersion: integer('current_version').notNull().default(0),
    simMinute: integer('sim_minute').notNull().default(0),
    eventCursor: text('event_cursor').notNull().default('0:0:0'),
    status: text('status').notNull().default('READY'),
    claimToken: text('claim_token'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    check('worlds_status_chk', sql`${table.status} IN ('READY', 'RUNNING', 'FAILED')`),
    check('worlds_version_chk', sql`${table.currentVersion} >= 0`),
    check('worlds_sim_minute_chk', sql`${table.simMinute} >= 0`),
  ],
);

export const snapshots = pgTable(
  'snapshots',
  {
    worldId: text('world_id')
      .notNull()
      .references(() => worlds.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    schemaVersion: integer('schema_version').notNull(),
    stateJson: jsonb('state_json').notNull(),
    stateHash: text('state_hash').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [primaryKey({ columns: [table.worldId, table.version] })],
);

export const commandBatches = pgTable(
  'command_batches',
  {
    worldId: text('world_id')
      .notNull()
      .references(() => worlds.id, { onDelete: 'cascade' }),
    batchId: text('batch_id').notNull(),
    airlineId: text('airline_id').notNull(),
    expectedVersion: integer('expected_version').notNull(),
    status: text('status').notNull(),
    appliedVersion: integer('applied_version'),
    outcomeJson: jsonb('outcome_json'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.worldId, table.batchId] }),
    index('command_batches_world_status_idx').on(table.worldId, table.status),
    check('command_batches_status_chk', sql`${table.status} IN ('PENDING', 'APPLIED', 'REJECTED')`),
  ],
);

export const commands = pgTable(
  'commands',
  {
    worldId: text('world_id')
      .notNull()
      .references(() => worlds.id, { onDelete: 'cascade' }),
    commandId: text('command_id').notNull(),
    sequence: integer('sequence').notNull(),
    airlineId: text('airline_id').notNull(),
    expectedVersion: integer('expected_version').notNull(),
    batchId: text('batch_id').notNull(),
    payload: jsonb('payload').notNull(),
    status: text('status').notNull(),
    appliedVersion: integer('applied_version'),
    errorJson: jsonb('error_json'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.worldId, table.commandId] }),
    foreignKey({
      columns: [table.worldId, table.batchId],
      foreignColumns: [commandBatches.worldId, commandBatches.batchId],
      name: 'commands_batch_fk',
    }).onDelete('cascade'),
    uniqueIndex('commands_world_sequence_uidx').on(table.worldId, table.sequence),
    index('commands_world_status_sequence_idx').on(table.worldId, table.status, table.sequence),
    check('commands_status_chk', sql`${table.status} IN ('PENDING', 'APPLIED', 'REJECTED')`),
  ],
);

export const jobs = pgTable(
  'jobs',
  {
    id: text('id').primaryKey(),
    worldId: text('world_id')
      .notNull()
      .references(() => worlds.id, { onDelete: 'cascade' }),
    requestIdempotencyKey: text('request_idempotency_key').notNull(),
    inputVersion: integer('input_version').notNull(),
    committedVersion: integer('committed_version'),
    status: text('status').notNull(),
    stage: text('stage').notNull().default('QUEUED'),
    leaseUntil: timestamp('lease_until', { withTimezone: true }),
    fencingToken: text('fencing_token').notNull(),
    error: jsonb('error'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('jobs_world_idempotency_uidx').on(table.worldId, table.requestIdempotencyKey),
    uniqueIndex('jobs_world_active_uidx')
      .on(table.worldId)
      .where(sql`${table.status} IN ('PENDING', 'RUNNING')`),
    check('jobs_status_chk', sql`${table.status} IN ('PENDING', 'RUNNING', 'SUCCEEDED', 'FAILED')`),
  ],
);

export const events = pgTable(
  'events',
  {
    worldId: text('world_id')
      .notNull()
      .references(() => worlds.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    sequence: integer('sequence').notNull(),
    eventId: text('event_id').notNull(),
    simMinute: integer('sim_minute').notNull(),
    type: text('type').notNull(),
    payload: jsonb('payload').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.worldId, table.version, table.sequence] }),
    uniqueIndex('events_world_event_id_uidx').on(table.worldId, table.eventId),
  ],
);

export const ledgerEntries = pgTable(
  'ledger_entries',
  {
    worldId: text('world_id')
      .notNull()
      .references(() => worlds.id, { onDelete: 'cascade' }),
    entryId: text('entry_id').notNull(),
    version: integer('version').notNull(),
    airlineId: text('airline_id').notNull(),
    account: text('account').notNull(),
    debitCents: bigint('debit_cents', { mode: 'bigint' }).notNull(),
    creditCents: bigint('credit_cents', { mode: 'bigint' }).notNull(),
    transactionId: text('transaction_id').notNull(),
    settlementId: text('settlement_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.worldId, table.entryId] }),
    index('ledger_entries_world_airline_version_idx').on(table.worldId, table.airlineId, table.version),
    check(
      'ledger_entries_single_nonzero_side_chk',
      sql`${table.debitCents} >= 0 AND ${table.creditCents} >= 0 AND ((${table.debitCents} > 0 AND ${table.creditCents} = 0) OR (${table.debitCents} = 0 AND ${table.creditCents} > 0))`,
    ),
  ],
);

export const weeklyReports = pgTable(
  'weekly_reports',
  {
    worldId: text('world_id')
      .notNull()
      .references(() => worlds.id, { onDelete: 'cascade' }),
    week: integer('week').notNull(),
    airlineId: text('airline_id').notNull(),
    metricsJson: jsonb('metrics_json').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.worldId, table.week, table.airlineId] }),
    index('weekly_reports_world_airline_week_idx').on(table.worldId, table.airlineId, table.week),
  ],
);
