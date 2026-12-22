import { and, asc, desc, eq, gt, inArray, isNotNull, or, sql } from 'drizzle-orm';
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';
import {
  CommandSchema,
  asAircraftTypeId,
  asAirlineId,
  asAirportId,
  asBatchId,
  asCatalogId,
  asCommandId,
  asJobId,
  asSaveId,
  asSimMinute,
  asWorldId,
  type AircraftTypeFixture,
  type AirportFixture,
  type BatchId,
  type BatchStatus,
  type CatalogBundle,
  type CatalogId,
  type CommandBatch,
  type CommandEnvelope,
  type CommandStatus,
  type JobId,
  type JobStatus,
  type PlateauCategory,
  type SaveId,
  type SaveSlotKind,
  type WorldId,
  type WorldStatus,
} from '@airline-tycoon/shared';
import {
  PersistenceConflictError,
  PersistenceNotFoundError,
  type AmendPendingCommandBatchInput,
  type AmendPendingCommandBatchResult,
  type CancelPendingCommandBatchesInput,
  type CancelPendingCommandBatchesResult,
  type CheckpointRecord,
  type ClaimWorldInput,
  type CommitChunkInput,
  type CommitRealtimeCheckpointInput,
  type CreateAdvanceJobInput,
  type CreateWorldInput,
  type EnqueueCommandBatchOptions,
  type EnqueuedCommandBatchResult,
  type FailAdvanceJobInput,
  type InterruptedRecoverySweepResult,
  type InterruptedWorldSweepItem,
  type LedgerEntryInput,
  type MaterializeSnapshotInput,
  type PersistedBatchRecord,
  type PersistedCommandRecord,
  type PersistedEventRecord,
  type PersistedJobRecord,
  type PersistedLastWeekReplayRecord,
  type PersistedLedgerEntryRecord,
  type PersistedPendingPlanRecord,
  type PersistedWeeklyReportRecord,
  type PersistedWorldSaveRecord,
  type ReclaimExpiredJobInput,
  type RenewAdvanceJobLeaseInput,
  type ReplayLog,
  type RestorePendingPlanInput,
  type RestoreWorldFromSaveInput,
  type RollbackWorldToSnapshotInput,
  type UpsertWorldSaveInput,
  type WorldRecord,
  type WorldRepository,
} from '../contracts/index.js';
import * as schema from '../schema/index.js';

export type SharedPgDb = PgDatabase<PgQueryResultHKT, typeof schema>;

function mapWorldRow(row: typeof schema.worlds.$inferSelect): WorldRecord {
  return {
    id: asWorldId(row.id),
    ownerId: row.ownerId,
    name: row.name,
    seed: row.seed,
    rulesVersion: row.rulesVersion,
    catalogId: row.catalogId as CatalogId,
    catalogVersion: row.catalogVersion,
    currentVersion: row.currentVersion,
    planQueueRevision: row.planQueueRevision,
    simMinute: asSimMinute(row.simMinute),
    eventCursor: row.eventCursor,
    status: row.status as WorldStatus,
    claimToken: row.claimToken,
    autosaveEnabled: row.autosaveEnabled,
    lastManualSaveVersion: row.lastManualSaveVersion,
    updatedAt: row.updatedAt,
  };
}

function mapWorldSaveRow(row: typeof schema.worldSaves.$inferSelect): PersistedWorldSaveRecord {
  const rawBases = Array.isArray(row.operatingBaseIds)
    ? row.operatingBaseIds
        .filter((item): item is string => typeof item === 'string' && item.length > 0)
        .map((id) => asAirportId(id))
    : undefined;
  return {
    saveId: asSaveId(row.saveId),
    worldId: asWorldId(row.worldId),
    slotKind: row.slotKind as SaveSlotKind,
    name: row.name,
    airlineName: row.airlineName,
    ...(rawBases !== undefined ? { operatingBaseIds: rawBases } : {}),
    simMinute: asSimMinute(row.simMinute),
    weekNumber: row.weekNumber,
    cashCents: row.cashCents,
    fleetCount: row.fleetCount,
    routeCount: row.routeCount,
    pendingPlanCount: row.pendingPlanCount,
    stateVersion: row.stateVersion,
    stateHash: row.stateHash,
    compressedByteLength: row.compressedByteLength,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function mapBatchRow(row: typeof schema.commandBatches.$inferSelect): PersistedBatchRecord {
  return {
    worldId: asWorldId(row.worldId),
    batchId: asBatchId(row.batchId),
    airlineId: row.airlineId,
    expectedVersion: row.expectedVersion,
    queueOrder: row.queueOrder,
    planRevision: row.planRevision,
    idempotencyKey: row.idempotencyKey ?? null,
    label: row.label ?? null,
    status: row.status as BatchStatus,
    appliedVersion: row.appliedVersion,
    outcomeJson: row.outcomeJson,
  };
}

function mapLastWeekReplayRow(
  row: typeof schema.worldLastWeekReplays.$inferSelect,
): PersistedLastWeekReplayRecord {
  return {
    worldId: asWorldId(row.worldId),
    weekIndex: row.weekIndex,
    stateVersion: row.stateVersion,
    payloadJson: row.payloadJson,
    updatedAt: row.updatedAt,
  };
}

function assertAtomicBatchEnvelope(
  batch: CommandBatch,
  expectedWorldId?: WorldId,
): {
  readonly worldId: WorldId;
  readonly airlineId: string;
  readonly expectedVersion: number;
} {
  const first = batch.commands[0];
  if (!first) {
    throw new PersistenceConflictError(
      'INVARIANT_VIOLATION',
      'CommandBatch must contain at least one command',
    );
  }
  const worldId = first.worldId;
  const airlineId = first.airlineId;
  const expectedVersion = first.expectedVersion;

  if (expectedWorldId !== undefined && worldId !== expectedWorldId) {
    throw new PersistenceConflictError(
      'INVARIANT_VIOLATION',
      `CommandBatch "${batch.id}" targets world "${worldId}", expected "${expectedWorldId}"`,
    );
  }

  for (const cmd of batch.commands) {
    if (
      cmd.worldId !== worldId ||
      cmd.airlineId !== airlineId ||
      cmd.expectedVersion !== expectedVersion
    ) {
      throw new PersistenceConflictError(
        'INVARIANT_VIOLATION',
        'All commands in an atomic batch must share worldId, airlineId, and expectedVersion',
      );
    }
  }
  return { worldId, airlineId, expectedVersion };
}

async function readPendingPlansInDb(
  dbOrTx: Pick<SharedPgDb, 'select'>,
  worldId: WorldId,
  expectedVersion?: number,
): Promise<PersistedPendingPlanRecord[]> {
  const batchRows = await dbOrTx
    .select()
    .from(schema.commandBatches)
    .where(
      expectedVersion !== undefined
        ? and(
            eq(schema.commandBatches.worldId, worldId),
            eq(schema.commandBatches.status, 'PENDING'),
            eq(schema.commandBatches.expectedVersion, expectedVersion),
          )
        : and(
            eq(schema.commandBatches.worldId, worldId),
            eq(schema.commandBatches.status, 'PENDING'),
          ),
    )
    .orderBy(asc(schema.commandBatches.queueOrder), asc(schema.commandBatches.batchId));

  if (batchRows.length === 0) {
    return [];
  }

  const cmdRows = await dbOrTx
    .select()
    .from(schema.commands)
    .where(and(eq(schema.commands.worldId, worldId), eq(schema.commands.status, 'PENDING')))
    .orderBy(asc(schema.commands.sequence));

  const commandsByBatch = new Map<string, CommandEnvelope[]>();
  for (const cmdRow of cmdRows) {
    const list = commandsByBatch.get(cmdRow.batchId) ?? [];
    list.push({
      id: asCommandId(cmdRow.commandId),
      worldId: asWorldId(cmdRow.worldId),
      airlineId: asAirlineId(cmdRow.airlineId),
      expectedVersion: cmdRow.expectedVersion,
      command: CommandSchema.parse(cmdRow.payload),
    });
    commandsByBatch.set(cmdRow.batchId, list);
  }

  const plans: PersistedPendingPlanRecord[] = [];
  for (const bRow of batchRows) {
    const cmds = commandsByBatch.get(bRow.batchId) ?? [];
    if (cmds.length > 0) {
      plans.push({
        worldId: asWorldId(bRow.worldId),
        batchId: asBatchId(bRow.batchId),
        airlineId: bRow.airlineId,
        expectedVersion: bRow.expectedVersion,
        queueOrder: bRow.queueOrder,
        planRevision: bRow.planRevision,
        idempotencyKey: bRow.idempotencyKey ?? null,
        label: bRow.label ?? null,
        batch: {
          id: asBatchId(bRow.batchId),
          commands: cmds,
        },
      });
    }
  }
  return plans;
}

async function insertRestoredPendingPlansInTx(
  tx: Pick<SharedPgDb, 'insert' | 'select'>,
  worldId: WorldId,
  pendingPlans: readonly RestorePendingPlanInput[],
): Promise<void> {
  if (pendingPlans.length === 0) {
    return;
  }
  const [maxSeqRow] = await tx
    .select({
      maxSeq: sql<number>`COALESCE(MAX(${schema.commands.sequence}), 0)::int`,
    })
    .from(schema.commands)
    .where(eq(schema.commands.worldId, worldId));
  let nextSequence = (maxSeqRow?.maxSeq ?? 0) + 1;

  const sorted = [...pendingPlans].sort((a, b) =>
    a.queueOrder !== b.queueOrder
      ? a.queueOrder - b.queueOrder
      : a.batch.id.localeCompare(b.batch.id),
  );

  for (const plan of sorted) {
    const meta = assertAtomicBatchEnvelope(plan.batch, worldId);
    await tx.insert(schema.commandBatches).values({
      worldId,
      batchId: plan.batch.id,
      airlineId: meta.airlineId,
      expectedVersion: meta.expectedVersion,
      queueOrder: plan.queueOrder,
      planRevision: plan.planRevision,
      idempotencyKey: plan.idempotencyKey ?? null,
      label: plan.label ?? null,
      status: 'PENDING',
      appliedVersion: null,
      outcomeJson: null,
    });

    for (const cmd of plan.batch.commands) {
      await tx.insert(schema.commands).values({
        worldId,
        commandId: cmd.id,
        sequence: nextSequence,
        airlineId: cmd.airlineId,
        expectedVersion: cmd.expectedVersion,
        batchId: plan.batch.id,
        payload: cmd.command,
        status: 'PENDING',
        appliedVersion: null,
        errorJson: null,
      });
      nextSequence += 1;
    }
  }
}

function mapCommandRow(row: typeof schema.commands.$inferSelect): PersistedCommandRecord {
  return {
    worldId: asWorldId(row.worldId),
    commandId: asCommandId(row.commandId),
    sequence: row.sequence,
    airlineId: row.airlineId,
    expectedVersion: row.expectedVersion,
    batchId: asBatchId(row.batchId),
    payload: row.payload,
    status: row.status as CommandStatus,
    appliedVersion: row.appliedVersion,
    errorJson: row.errorJson,
  };
}

function mapJobRow(row: typeof schema.jobs.$inferSelect): PersistedJobRecord {
  return {
    id: asJobId(row.id),
    worldId: asWorldId(row.worldId),
    requestIdempotencyKey: row.requestIdempotencyKey,
    inputVersion: row.inputVersion,
    committedVersion: row.committedVersion,
    status: row.status as JobStatus,
    stage: row.stage,
    leaseUntil: row.leaseUntil,
    fencingToken: row.fencingToken,
    error: row.error,
  };
}

function getPgErrorCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null) {
    const rec = error as { code?: unknown; cause?: unknown };
    if (typeof rec.code === 'string') {
      return rec.code;
    }
    if (typeof rec.cause === 'object' && rec.cause !== null) {
      const causeCode = (rec.cause as { code?: unknown }).code;
      if (typeof causeCode === 'string') {
        return causeCode;
      }
    }
  }
  return undefined;
}

function getPgConstraintName(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null) {
    const rec = error as { constraint?: unknown; cause?: unknown };
    if (typeof rec.constraint === 'string') {
      return rec.constraint;
    }
    if (typeof rec.cause === 'object' && rec.cause !== null) {
      const causeConstraint = (rec.cause as { constraint?: unknown }).constraint;
      if (typeof causeConstraint === 'string') {
        return causeConstraint;
      }
    }
  }
  return undefined;
}

function validateBalancedLedgerInputs(entries: readonly LedgerEntryInput[]): void {
  if (entries.length === 0) {
    return;
  }
  const txTotals = new Map<string, { debit: bigint; credit: bigint }>();
  for (const entry of entries) {
    if (entry.debitCents < 0n || entry.creditCents < 0n) {
      throw new PersistenceConflictError(
        'INVARIANT_VIOLATION',
        `Negative ledger entry amount on "${entry.entryId}"`,
      );
    }
    const singleSide =
      (entry.debitCents > 0n && entry.creditCents === 0n) ||
      (entry.debitCents === 0n && entry.creditCents > 0n);
    if (!singleSide) {
      throw new PersistenceConflictError(
        'INVARIANT_VIOLATION',
        `Ledger entry "${entry.entryId}" must have exactly one positive side`,
      );
    }
    const prev = txTotals.get(entry.transactionId) ?? { debit: 0n, credit: 0n };
    txTotals.set(entry.transactionId, {
      debit: prev.debit + entry.debitCents,
      credit: prev.credit + entry.creditCents,
    });
  }

  for (const [transactionId, totals] of txTotals.entries()) {
    if (totals.debit !== totals.credit) {
      throw new PersistenceConflictError(
        'INVARIANT_VIOLATION',
        `Unbalanced ledger transaction "${transactionId}": debit=${totals.debit.toString()} credit=${totals.credit.toString()}`,
      );
    }
  }
}

const MAX_BULK_INSERT_ROWS = 2_500;
const CATALOG_UPSERT_BATCH_ROWS = 350;

const AIRCRAFT_EXTENDED_PHYSICS_KEYS = [
  'icaoTypeCode',
  'family',
  'category',
  'introYear',
  'inProduction',
  'engineCount',
  'propulsionType',
  'maxExitSeats',
  'maxFuelRangeMeters',
  'takeoffRunwayMtowSlMeters',
  'landingRunwayMlwSlMeters',
  'bareEmptyWeightKg',
  'operatingEmptyWeightKg',
  'maxZeroFuelWeightKg',
  'maxLandingWeightKg',
  'maxTakeoffWeightKg',
  'maxFuelCapacityKg',
  'cabinLengthCm',
  'cabinWidthCm',
  'aisleCount',
  'standardEconomyAbreast',
  'maxEconomyAbreast',
  'defaultCabinLayout',
  'breguetRangeKm',
  'taxiFuelKg',
  'climbFuelFractionPpm',
  'landingFuelFractionPpm',
  'reserveFuelFractionPpm',
  'watFlatRatedAltitudeMeters',
  'watClimbWeightLossPpmPerMeter',
  'serviceCeilingMeters',
  'highPlateauCertified',
] as const satisfies readonly (keyof AircraftTypeFixture)[];

function extractAircraftExtendedPhysics(
  aircraft: AircraftTypeFixture,
): Record<string, unknown> | null {
  const extras: Record<string, unknown> = {};
  let count = 0;
  for (const key of AIRCRAFT_EXTENDED_PHYSICS_KEYS) {
    const val = aircraft[key];
    if (val !== undefined) {
      extras[key] = val;
      count += 1;
    }
  }
  return count > 0 ? extras : null;
}

export class DrizzleWorldRepository implements WorldRepository {
  private readonly db: SharedPgDb;
  private readonly serialize: <T>(fn: () => Promise<T>) => Promise<T>;
  private readonly onDurableCommit: (() => Promise<void>) | undefined;

  public constructor(
    db: SharedPgDb,
    serialize?: <T>(fn: () => Promise<T>) => Promise<T>,
    onDurableCommit?: () => Promise<void>,
  ) {
    this.db = db;
    this.serialize = serialize ?? ((fn) => fn());
    this.onDurableCommit = onDurableCommit;
  }

  public async upsertCatalog(bundle: CatalogBundle, contentHash: string): Promise<void> {
    await this.serialize(async () => {
      await this.db.transaction(async (tx) => {
        // Fast short-circuit when the exact catalog version + payload hash is already stored
        // with matching airport and aircraft row counts (~1 ms vs re-upserting 3,436 rows).
        const [existingCatalog] = await tx
          .select({
            version: schema.catalogs.version,
            contentHash: schema.catalogs.contentHash,
            provenance: schema.catalogs.provenance,
            licenseId: schema.catalogs.licenseId,
          })
          .from(schema.catalogs)
          .where(eq(schema.catalogs.id, bundle.catalogId));

        if (
          existingCatalog &&
          existingCatalog.version === bundle.version &&
          existingCatalog.contentHash === contentHash &&
          existingCatalog.provenance === bundle.provenance &&
          existingCatalog.licenseId === bundle.licenseId
        ) {
          const [airportCountRow] = await tx
            .select({ count: sql<number>`COUNT(*)::int` })
            .from(schema.airports)
            .where(eq(schema.airports.catalogId, bundle.catalogId));
          const [aircraftCountRow] = await tx
            .select({ count: sql<number>`COUNT(*)::int` })
            .from(schema.aircraftTypes)
            .where(eq(schema.aircraftTypes.catalogId, bundle.catalogId));
          if (
            (airportCountRow?.count ?? 0) === bundle.airports.length &&
            (aircraftCountRow?.count ?? 0) === bundle.aircraftTypes.length
          ) {
            return;
          }
        }

        await tx
          .insert(schema.catalogs)
          .values({
            id: bundle.catalogId,
            contentHash,
            provenance: bundle.provenance,
            licenseId: bundle.licenseId,
            version: bundle.version,
          })
          .onConflictDoUpdate({
            target: schema.catalogs.id,
            set: {
              contentHash,
              provenance: bundle.provenance,
              licenseId: bundle.licenseId,
              version: bundle.version,
            },
          });

        for (let offset = 0; offset < bundle.airports.length; offset += CATALOG_UPSERT_BATCH_ROWS) {
          const slice = bundle.airports.slice(offset, offset + CATALOG_UPSERT_BATCH_ROWS);
          if (slice.length === 0) continue;
          await tx
            .insert(schema.airports)
            .values(
              slice.map((airport) => ({
                catalogId: bundle.catalogId,
                entityId: airport.id,
                iataCode: airport.iataCode,
                icaoCode: airport.icaoCode,
                name: airport.name,
                city: airport.city,
                country: airport.country,
                region: airport.region,
                latitudeMicrodeg: airport.latitudeMicrodeg,
                longitudeMicrodeg: airport.longitudeMicrodeg,
                elevationMeters: airport.elevationMeters,
                plateauCategory: airport.plateauCategory ?? null,
                populationCatchment: BigInt(airport.populationCatchment),
                incomeIndexBps: airport.incomeIndexBps,
                tourismIndexBps: airport.tourismIndexBps,
                runwayCount: airport.runwayCount,
                longestRunwayMeters: airport.longestRunwayMeters,
                runwayEfficiencyBps: airport.runwayEfficiencyBps,
                capacityProvenance: airport.capacityProvenance,
                capacitySourceVersion: airport.capacitySourceVersion,
                movementsPerHour: airport.movementsPerHour,
                movementsPer15Minutes: airport.movementsPer15Minutes,
                departureFeeCents: BigInt(airport.departureFeeCents),
                arrivalFeeCents: BigInt(airport.arrivalFeeCents),
                utcOffsetMinutes: airport.utcOffsetMinutes,
              })),
            )
            .onConflictDoUpdate({
              target: [schema.airports.catalogId, schema.airports.entityId],
              set: {
                iataCode: sql`excluded.iata_code`,
                icaoCode: sql`excluded.icao_code`,
                name: sql`excluded.name`,
                city: sql`excluded.city`,
                country: sql`excluded.country`,
                region: sql`excluded.region`,
                latitudeMicrodeg: sql`excluded.latitude_microdeg`,
                longitudeMicrodeg: sql`excluded.longitude_microdeg`,
                elevationMeters: sql`excluded.elevation_meters`,
                plateauCategory: sql`excluded.plateau_category`,
                populationCatchment: sql`excluded.population_catchment`,
                incomeIndexBps: sql`excluded.income_index_bps`,
                tourismIndexBps: sql`excluded.tourism_index_bps`,
                runwayCount: sql`excluded.runway_count`,
                longestRunwayMeters: sql`excluded.longest_runway_meters`,
                runwayEfficiencyBps: sql`excluded.runway_efficiency_bps`,
                capacityProvenance: sql`excluded.capacity_provenance`,
                capacitySourceVersion: sql`excluded.capacity_source_version`,
                movementsPerHour: sql`excluded.movements_per_hour`,
                movementsPer15Minutes: sql`excluded.movements_per_15_minutes`,
                departureFeeCents: sql`excluded.departure_fee_cents`,
                arrivalFeeCents: sql`excluded.arrival_fee_cents`,
                utcOffsetMinutes: sql`excluded.utc_offset_minutes`,
              },
            });
        }

        for (
          let offset = 0;
          offset < bundle.aircraftTypes.length;
          offset += CATALOG_UPSERT_BATCH_ROWS
        ) {
          const slice = bundle.aircraftTypes.slice(offset, offset + CATALOG_UPSERT_BATCH_ROWS);
          if (slice.length === 0) continue;
          await tx
            .insert(schema.aircraftTypes)
            .values(
              slice.map((aircraft) => ({
                catalogId: bundle.catalogId,
                entityId: aircraft.id,
                modelCode: aircraft.modelCode,
                manufacturer: aircraft.manufacturer,
                name: aircraft.name,
                economySeats: aircraft.economySeats,
                rangeMeters: aircraft.rangeMeters,
                cruiseKmh: aircraft.cruiseKmh,
                turnaroundMinutes: aircraft.turnaroundMinutes,
                fuelBurnKgPerKmMilli: aircraft.fuelBurnKgPerKmMilli,
                fixedFuelKgMilli: aircraft.fixedFuelKgMilli,
                maintenanceCentsPerBlockHour: BigInt(aircraft.maintenanceCentsPerBlockHour),
                crewCentsPerBlockHour: BigInt(aircraft.crewCentsPerBlockHour),
                purchasePriceCents: BigInt(aircraft.purchasePriceCents),
                minRunwayLengthMeters: aircraft.minRunwayLengthMeters,
                extendedPhysics: extractAircraftExtendedPhysics(aircraft),
              })),
            )
            .onConflictDoUpdate({
              target: [schema.aircraftTypes.catalogId, schema.aircraftTypes.entityId],
              set: {
                modelCode: sql`excluded.model_code`,
                manufacturer: sql`excluded.manufacturer`,
                name: sql`excluded.name`,
                economySeats: sql`excluded.economy_seats`,
                rangeMeters: sql`excluded.range_meters`,
                cruiseKmh: sql`excluded.cruise_kmh`,
                turnaroundMinutes: sql`excluded.turnaround_minutes`,
                fuelBurnKgPerKmMilli: sql`excluded.fuel_burn_kg_per_km_milli`,
                fixedFuelKgMilli: sql`excluded.fixed_fuel_kg_milli`,
                maintenanceCentsPerBlockHour: sql`excluded.maintenance_cents_per_block_hour`,
                crewCentsPerBlockHour: sql`excluded.crew_cents_per_block_hour`,
                purchasePriceCents: sql`excluded.purchase_price_cents`,
                minRunwayLengthMeters: sql`excluded.min_runway_length_meters`,
                extendedPhysics: sql`excluded.extended_physics`,
              },
            });
        }

        // Prune removed airports / aircraft types cleanly on in-place catalog upgrades without FK breakage.
        if (existingCatalog) {
          const nextAirportIds = new Set<string>(bundle.airports.map((a) => a.id));
          const existingAirportRows = await tx
            .select({ entityId: schema.airports.entityId })
            .from(schema.airports)
            .where(eq(schema.airports.catalogId, bundle.catalogId));
          const removedAirportIds = existingAirportRows
            .map((r) => r.entityId)
            .filter((id) => !nextAirportIds.has(id));
          for (let i = 0; i < removedAirportIds.length; i += CATALOG_UPSERT_BATCH_ROWS) {
            const chunk = removedAirportIds.slice(i, i + CATALOG_UPSERT_BATCH_ROWS);
            await tx
              .delete(schema.airports)
              .where(
                and(
                  eq(schema.airports.catalogId, bundle.catalogId),
                  inArray(schema.airports.entityId, chunk),
                ),
              );
          }

          const nextAircraftIds = new Set<string>(bundle.aircraftTypes.map((a) => a.id));
          const existingAircraftRows = await tx
            .select({ entityId: schema.aircraftTypes.entityId })
            .from(schema.aircraftTypes)
            .where(eq(schema.aircraftTypes.catalogId, bundle.catalogId));
          const removedAircraftIds = existingAircraftRows
            .map((r) => r.entityId)
            .filter((id) => !nextAircraftIds.has(id));
          for (let i = 0; i < removedAircraftIds.length; i += CATALOG_UPSERT_BATCH_ROWS) {
            const chunk = removedAircraftIds.slice(i, i + CATALOG_UPSERT_BATCH_ROWS);
            await tx
              .delete(schema.aircraftTypes)
              .where(
                and(
                  eq(schema.aircraftTypes.catalogId, bundle.catalogId),
                  inArray(schema.aircraftTypes.entityId, chunk),
                ),
              );
          }
        }
      });
    });
  }

  public async getCatalogBundle(
    catalogId: CatalogId,
  ): Promise<{ bundle: CatalogBundle; contentHash: string } | null> {
    const [catRow] = await this.serialize(async () =>
      this.db.select().from(schema.catalogs).where(eq(schema.catalogs.id, catalogId)),
    );
    if (!catRow) {
      return null;
    }
    const airports = await this.listAirports(catalogId);
    const aircraftTypes = await this.listAircraftTypes(catalogId);
    return {
      bundle: {
        catalogId: asCatalogId(catRow.id),
        version: catRow.version,
        provenance: catRow.provenance,
        licenseId: catRow.licenseId,
        airports,
        aircraftTypes,
      },
      contentHash: catRow.contentHash,
    };
  }

  public async listAirports(catalogId: CatalogId): Promise<AirportFixture[]> {
    return this.serialize(async () => {
      const rows = await this.db
        .select()
        .from(schema.airports)
        .where(eq(schema.airports.catalogId, catalogId))
        .orderBy(asc(schema.airports.entityId));

      return rows.map((row) => ({
        id: asAirportId(row.entityId),
        iataCode: row.iataCode,
        icaoCode: row.icaoCode,
        name: row.name,
        city: row.city,
        country: row.country,
        region: row.region,
        latitudeMicrodeg: row.latitudeMicrodeg,
        longitudeMicrodeg: row.longitudeMicrodeg,
        elevationMeters: row.elevationMeters,
        ...(row.plateauCategory !== null
          ? { plateauCategory: row.plateauCategory as PlateauCategory }
          : {}),
        populationCatchment: Number(row.populationCatchment),
        incomeIndexBps: row.incomeIndexBps,
        tourismIndexBps: row.tourismIndexBps,
        runwayCount: row.runwayCount,
        longestRunwayMeters: row.longestRunwayMeters,
        runwayEfficiencyBps: row.runwayEfficiencyBps,
        capacityProvenance: row.capacityProvenance as 'published' | 'estimated',
        capacitySourceVersion: row.capacitySourceVersion,
        movementsPerHour: row.movementsPerHour,
        movementsPer15Minutes: row.movementsPer15Minutes,
        departureFeeCents: Number(row.departureFeeCents),
        arrivalFeeCents: Number(row.arrivalFeeCents),
        utcOffsetMinutes: row.utcOffsetMinutes,
      }));
    });
  }

  public async listAircraftTypes(catalogId: CatalogId): Promise<AircraftTypeFixture[]> {
    return this.serialize(async () => {
      const rows = await this.db
        .select()
        .from(schema.aircraftTypes)
        .where(eq(schema.aircraftTypes.catalogId, catalogId))
        .orderBy(asc(schema.aircraftTypes.entityId));

      return rows.map((row) => {
        const extras =
          typeof row.extendedPhysics === 'object' &&
          row.extendedPhysics !== null &&
          !Array.isArray(row.extendedPhysics)
            ? (row.extendedPhysics as Partial<AircraftTypeFixture>)
            : undefined;
        return {
          ...(extras ?? {}),
          id: asAircraftTypeId(row.entityId),
          modelCode: row.modelCode,
          manufacturer: row.manufacturer,
          name: row.name,
          economySeats: row.economySeats,
          rangeMeters: row.rangeMeters,
          cruiseKmh: row.cruiseKmh,
          turnaroundMinutes: row.turnaroundMinutes,
          fuelBurnKgPerKmMilli: row.fuelBurnKgPerKmMilli,
          fixedFuelKgMilli: row.fixedFuelKgMilli,
          maintenanceCentsPerBlockHour: Number(row.maintenanceCentsPerBlockHour),
          crewCentsPerBlockHour: Number(row.crewCentsPerBlockHour),
          purchasePriceCents: row.purchasePriceCents.toString(10),
          minRunwayLengthMeters: row.minRunwayLengthMeters,
        };
      });
    });
  }

  public async createWorld(input: CreateWorldInput): Promise<WorldRecord> {
    if (input.initialLedgerEntries && input.initialLedgerEntries.length > 0) {
      validateBalancedLedgerInputs(input.initialLedgerEntries);
    }
    const initialVersion = input.initialVersion ?? 0;
    const initialPlanQueueRevision =
      input.initialPlanQueueRevision ?? (input.initialPendingPlans?.length ?? 0);
    const simMinute = input.simMinute ?? asSimMinute(0);
    const eventCursor = input.eventCursor ?? '0:0:0';

    return this.serialize(async () => {
      let createdWorld: WorldRecord;
      try {
        createdWorld = await this.db.transaction(async (tx) => {
          const [inserted] = await tx
            .insert(schema.worlds)
            .values({
              id: input.id,
              ownerId: input.ownerId,
              name: input.name,
              seed: input.seed,
              rulesVersion: input.rulesVersion,
              catalogId: input.catalogId,
              catalogVersion: input.catalogVersion,
              currentVersion: initialVersion,
              planQueueRevision: initialPlanQueueRevision,
              simMinute: Number(simMinute),
              eventCursor,
              status: 'READY',
              claimToken: null,
              autosaveEnabled: input.autosaveEnabled ?? true,
              lastManualSaveVersion: input.lastManualSaveVersion ?? null,
            })
            .returning();

          if (!inserted) {
            throw new Error('Failed to insert world row');
          }

          await tx.insert(schema.snapshots).values({
            worldId: input.id,
            version: initialVersion,
            schemaVersion: input.schemaVersion,
            stateJson: input.initialStateJson,
            stateHash: input.initialStateHash,
          });

          if (input.initialLedgerEntries && input.initialLedgerEntries.length > 0) {
            for (
              let offset = 0;
              offset < input.initialLedgerEntries.length;
              offset += MAX_BULK_INSERT_ROWS
            ) {
              const slice = input.initialLedgerEntries.slice(offset, offset + MAX_BULK_INSERT_ROWS);
              await tx.insert(schema.ledgerEntries).values(
                slice.map((entry) => ({
                  worldId: input.id,
                  entryId: entry.entryId,
                  version: initialVersion,
                  airlineId: entry.airlineId,
                  account: entry.account,
                  debitCents: entry.debitCents,
                  creditCents: entry.creditCents,
                  transactionId: entry.transactionId,
                  settlementId: entry.settlementId,
                })),
              );
            }
          }

          if (input.initialWeeklyReports && input.initialWeeklyReports.length > 0) {
            for (const report of input.initialWeeklyReports) {
              await tx
                .insert(schema.weeklyReports)
                .values({
                  worldId: input.id,
                  week: report.week,
                  airlineId: report.airlineId,
                  metricsJson: report.metricsJson,
                })
                .onConflictDoUpdate({
                  target: [
                    schema.weeklyReports.worldId,
                    schema.weeklyReports.week,
                    schema.weeklyReports.airlineId,
                  ],
                  set: { metricsJson: report.metricsJson },
                });
            }
          }

          if (input.initialPendingPlans && input.initialPendingPlans.length > 0) {
            await insertRestoredPendingPlansInTx(tx, input.id, input.initialPendingPlans);
          }

          if (input.initialLastWeekReplay) {
            await tx.insert(schema.worldLastWeekReplays).values({
              worldId: input.id,
              weekIndex: input.initialLastWeekReplay.weekIndex,
              stateVersion: input.initialLastWeekReplay.stateVersion,
              payloadJson: input.initialLastWeekReplay.payloadJson,
            });
          }

          return mapWorldRow(inserted);
        });
      } catch (error) {
        if (getPgErrorCode(error) === '23505') {
          throw new PersistenceConflictError('DUPLICATE_ID', `World "${input.id}" already exists`);
        }
        throw error;
      }

      await this.onDurableCommit?.();
      return createdWorld;
    });
  }

  public async getWorld(worldId: WorldId): Promise<WorldRecord | null> {
    return this.serialize(async () => {
      const [row] = await this.db.select().from(schema.worlds).where(eq(schema.worlds.id, worldId));
      return row ? mapWorldRow(row) : null;
    });
  }

  public async listWorlds(ownerId: string): Promise<WorldRecord[]> {
    return this.serialize(async () => {
      const rows = await this.db
        .select()
        .from(schema.worlds)
        .where(eq(schema.worlds.ownerId, ownerId))
        .orderBy(desc(schema.worlds.updatedAt), asc(schema.worlds.id));
      return rows.map(mapWorldRow);
    });
  }

  public async loadCheckpoint(worldId: WorldId): Promise<CheckpointRecord> {
    return this.serialize(async () => {
      const [worldRow] = await this.db.select().from(schema.worlds).where(eq(schema.worlds.id, worldId));
      if (!worldRow) {
        throw new PersistenceNotFoundError(`World "${worldId}" not found`);
      }

      const [snapshotRow] = await this.db
        .select()
        .from(schema.snapshots)
        .where(eq(schema.snapshots.worldId, worldId))
        .orderBy(desc(schema.snapshots.version))
        .limit(1);

      if (!snapshotRow) {
        throw new PersistenceNotFoundError(`No snapshot found for world "${worldId}"`);
      }

      return {
        world: mapWorldRow(worldRow),
        version: snapshotRow.version,
        schemaVersion: snapshotRow.schemaVersion,
        stateJson: snapshotRow.stateJson,
        stateHash: snapshotRow.stateHash,
      };
    });
  }

  public async loadReplayLog(worldId: WorldId, fromVersionExclusive: number): Promise<ReplayLog> {
    return this.serialize(async () => {
      const batches = await this.db
        .select()
        .from(schema.commandBatches)
        .where(eq(schema.commandBatches.worldId, worldId))
        .orderBy(
          asc(schema.commandBatches.expectedVersion),
          asc(schema.commandBatches.queueOrder),
          asc(schema.commandBatches.batchId),
        );

      const cmdRows = await this.db
        .select()
        .from(schema.commands)
        .where(eq(schema.commands.worldId, worldId))
        .orderBy(asc(schema.commands.sequence));

      const eventRows = await this.db
        .select()
        .from(schema.events)
        .where(and(eq(schema.events.worldId, worldId), gt(schema.events.version, fromVersionExclusive)))
        .orderBy(asc(schema.events.version), asc(schema.events.sequence));

      return {
        worldId,
        fromVersionExclusive,
        batches: batches.map(mapBatchRow),
        commands: cmdRows.map(mapCommandRow),
        events: eventRows.map((row): PersistedEventRecord => ({
          worldId: asWorldId(row.worldId),
          version: row.version,
          sequence: row.sequence,
          eventId: row.eventId,
          simMinute: asSimMinute(row.simMinute),
          type: row.type,
          payload: row.payload,
        })),
      };
    });
  }

  public async materializeSnapshot(input: MaterializeSnapshotInput): Promise<void> {
    await this.serialize(async () => {
      await this.db.transaction(async (tx) => {
        const [worldRow] = await tx
          .select()
          .from(schema.worlds)
          .where(eq(schema.worlds.id, input.worldId))
          .for('update');
        if (!worldRow) {
          throw new PersistenceNotFoundError(`World "${input.worldId}" not found`);
        }
        if (worldRow.status !== 'READY' || worldRow.currentVersion !== input.expectedVersion) {
          throw new PersistenceConflictError(
            'STALE_VERSION',
            `Cannot materialize snapshot at version ${String(input.expectedVersion)} (world status=${worldRow.status}, version=${String(worldRow.currentVersion)})`,
          );
        }
        await tx
          .insert(schema.snapshots)
          .values({
            worldId: input.worldId,
            version: input.expectedVersion,
            schemaVersion: input.schemaVersion,
            stateJson: input.stateJson,
            stateHash: input.stateHash,
          })
          .onConflictDoNothing({
            target: [schema.snapshots.worldId, schema.snapshots.version],
          });
      });
      await this.onDurableCommit?.();
    });
  }

  public async enqueueCommandBatch(
    batch: CommandBatch,
    options?: EnqueueCommandBatchOptions,
  ): Promise<EnqueuedCommandBatchResult> {
    const { worldId, airlineId, expectedVersion } = assertAtomicBatchEnvelope(batch);

    return this.serialize(async () => {
      try {
        const result = await this.db.transaction(async (tx) => {
          const [lockedWorld] = await tx
            .select()
            .from(schema.worlds)
            .where(eq(schema.worlds.id, worldId))
            .for('update');
          if (!lockedWorld) {
            throw new PersistenceNotFoundError(`World "${worldId}" not found`);
          }

          const [existingBatch] = await tx
            .select()
            .from(schema.commandBatches)
            .where(
              options?.idempotencyKey
                ? and(
                    eq(schema.commandBatches.worldId, worldId),
                    or(
                      eq(schema.commandBatches.batchId, batch.id),
                      eq(schema.commandBatches.idempotencyKey, options.idempotencyKey),
                    ),
                  )
                : and(
                    eq(schema.commandBatches.worldId, worldId),
                    eq(schema.commandBatches.batchId, batch.id),
                  ),
            );

          if (existingBatch) {
            return {
              ...mapBatchRow(existingBatch),
              deduplicated: true,
              planQueueRevision: lockedWorld.planQueueRevision,
            };
          }

          if (lockedWorld.status !== 'READY') {
            throw new PersistenceConflictError(
              'WORLD_BUSY',
              `World "${worldId}" cannot accept command batches while in status "${lockedWorld.status}"`,
            );
          }

          if (lockedWorld.currentVersion !== expectedVersion) {
            throw new PersistenceConflictError(
              'STALE_VERSION',
              `CommandBatch "${batch.id}" expected world version ${String(expectedVersion)}, current is ${String(lockedWorld.currentVersion)}`,
            );
          }

          if (
            options?.expectedQueueRevision !== undefined &&
            lockedWorld.planQueueRevision !== options.expectedQueueRevision
          ) {
            throw new PersistenceConflictError(
              'STALE_VERSION',
              `CommandBatch "${batch.id}" expected planQueueRevision ${String(options.expectedQueueRevision)}, current is ${String(lockedWorld.planQueueRevision)}`,
            );
          }

          if (options?.validateBeforeWrite) {
            const existingPendingPlans = await readPendingPlansInDb(tx, worldId, expectedVersion);
            await options.validateBeforeWrite({
              world: mapWorldRow(lockedWorld),
              existingPendingPlans,
            });
          }

          const [maxOrderRow] = await tx
            .select({
              nextOrder: sql<number>`COALESCE(MAX(${schema.commandBatches.queueOrder}) + 1, 0)::int`,
            })
            .from(schema.commandBatches)
            .where(
              and(
                eq(schema.commandBatches.worldId, worldId),
                eq(schema.commandBatches.status, 'PENDING'),
              ),
            );
          const nextQueueOrder = maxOrderRow?.nextOrder ?? 0;

          const [maxSeqRow] = await tx
            .select({
              maxSeq: sql<number>`COALESCE(MAX(${schema.commands.sequence}), 0)::int`,
            })
            .from(schema.commands)
            .where(eq(schema.commands.worldId, worldId));
          let nextSequence = (maxSeqRow?.maxSeq ?? 0) + 1;

          const now = new Date();
          const [insertedBatch] = await tx
            .insert(schema.commandBatches)
            .values({
              worldId,
              batchId: batch.id,
              airlineId,
              expectedVersion,
              queueOrder: nextQueueOrder,
              planRevision: 1,
              idempotencyKey: options?.idempotencyKey ?? null,
              label: options?.label ?? null,
              status: 'PENDING',
              appliedVersion: null,
              outcomeJson: null,
              createdAt: now,
              updatedAt: now,
            })
            .returning();

          if (!insertedBatch) {
            throw new Error('Failed to insert command batch');
          }

          for (const cmd of batch.commands) {
            await tx.insert(schema.commands).values({
              worldId,
              commandId: cmd.id,
              sequence: nextSequence,
              airlineId: cmd.airlineId,
              expectedVersion: cmd.expectedVersion,
              batchId: batch.id,
              payload: cmd.command,
              status: 'PENDING',
              appliedVersion: null,
              errorJson: null,
            });
            nextSequence += 1;
          }

          const nextQueueRevision = lockedWorld.planQueueRevision + 1;
          await tx
            .update(schema.worlds)
            .set({
              planQueueRevision: nextQueueRevision,
              updatedAt: now,
            })
            .where(eq(schema.worlds.id, worldId));

          return {
            ...mapBatchRow(insertedBatch),
            deduplicated: false,
            planQueueRevision: nextQueueRevision,
          };
        });

        if (!result.deduplicated) {
          await this.onDurableCommit?.();
        }
        return result;
      } catch (error) {
        if (getPgErrorCode(error) === '23505') {
          throw new PersistenceConflictError(
            'DUPLICATE_ID',
            `Duplicate command or batch identifier in batch "${batch.id}"`,
          );
        }
        throw error;
      }
    });
  }

  public async amendPendingCommandBatch(
    input: AmendPendingCommandBatchInput,
  ): Promise<AmendPendingCommandBatchResult> {
    const { airlineId, expectedVersion } = assertAtomicBatchEnvelope(input.batch, input.worldId);
    if (input.batch.id !== input.batchId) {
      throw new PersistenceConflictError(
        'INVARIANT_VIOLATION',
        `Replacement batch.id "${input.batch.id}" must match target batchId "${input.batchId}"`,
      );
    }

    return this.serialize(async () => {
      try {
        const result = await this.db.transaction(async (tx) => {
          const [lockedWorld] = await tx
            .select()
            .from(schema.worlds)
            .where(eq(schema.worlds.id, input.worldId))
            .for('update');
          if (!lockedWorld) {
            throw new PersistenceNotFoundError(`World "${input.worldId}" not found`);
          }
          if (lockedWorld.status !== 'READY') {
            throw new PersistenceConflictError(
              'WORLD_BUSY',
              `World "${input.worldId}" cannot amend plans while in status "${lockedWorld.status}"`,
            );
          }
          if (
            lockedWorld.currentVersion !== input.expectedWorldVersion ||
            expectedVersion !== input.expectedWorldVersion
          ) {
            throw new PersistenceConflictError(
              'STALE_VERSION',
              `Amend expected world version ${String(input.expectedWorldVersion)}, current is ${String(lockedWorld.currentVersion)}`,
            );
          }
          if (lockedWorld.planQueueRevision !== input.expectedQueueRevision) {
            throw new PersistenceConflictError(
              'STALE_VERSION',
              `Amend expected planQueueRevision ${String(input.expectedQueueRevision)}, current is ${String(lockedWorld.planQueueRevision)}`,
            );
          }

          const [targetRow] = await tx
            .select()
            .from(schema.commandBatches)
            .where(
              and(
                eq(schema.commandBatches.worldId, input.worldId),
                eq(schema.commandBatches.batchId, input.batchId),
              ),
            )
            .for('update');

          if (!targetRow) {
            throw new PersistenceNotFoundError(
              `Pending plan "${input.batchId}" not found on world "${input.worldId}"`,
            );
          }
          if (targetRow.status !== 'PENDING') {
            throw new PersistenceConflictError(
              'STALE_VERSION',
              `Plan "${input.batchId}" is already "${targetRow.status}" and can no longer be amended`,
            );
          }
          if (targetRow.airlineId !== airlineId) {
            throw new PersistenceConflictError(
              'INVARIANT_VIOLATION',
              `Plan "${input.batchId}" belongs to "${targetRow.airlineId}", cannot amend as "${airlineId}"`,
            );
          }

          if (
            input.idempotencyKey !== undefined &&
            targetRow.idempotencyKey === input.idempotencyKey
          ) {
            return {
              batch: mapBatchRow(targetRow),
              planQueueRevision: lockedWorld.planQueueRevision,
              deduplicated: true,
            };
          }

          if (targetRow.planRevision !== input.expectedPlanRevision) {
            throw new PersistenceConflictError(
              'STALE_VERSION',
              `Plan "${input.batchId}" expected planRevision ${String(input.expectedPlanRevision)}, current is ${String(targetRow.planRevision)}`,
            );
          }

          const existingPendingPlans = await readPendingPlansInDb(
            tx,
            input.worldId,
            lockedWorld.currentVersion,
          );
          const targetPlan = existingPendingPlans.find((p) => p.batchId === input.batchId);
          if (!targetPlan) {
            throw new PersistenceNotFoundError(
              `Pending plan "${input.batchId}" not found in active queue`,
            );
          }

          if (input.validateBeforeWrite) {
            await input.validateBeforeWrite({
              world: mapWorldRow(lockedWorld),
              existingPendingPlans,
              targetPlan,
            });
          }

          await tx
            .delete(schema.commands)
            .where(
              and(
                eq(schema.commands.worldId, input.worldId),
                eq(schema.commands.batchId, input.batchId),
              ),
            );

          const [maxSeqRow] = await tx
            .select({
              maxSeq: sql<number>`COALESCE(MAX(${schema.commands.sequence}), 0)::int`,
            })
            .from(schema.commands)
            .where(eq(schema.commands.worldId, input.worldId));
          let nextSequence = (maxSeqRow?.maxSeq ?? 0) + 1;

          for (const cmd of input.batch.commands) {
            await tx.insert(schema.commands).values({
              worldId: input.worldId,
              commandId: cmd.id,
              sequence: nextSequence,
              airlineId: cmd.airlineId,
              expectedVersion: cmd.expectedVersion,
              batchId: input.batchId,
              payload: cmd.command,
              status: 'PENDING',
              appliedVersion: null,
              errorJson: null,
            });
            nextSequence += 1;
          }

          const now = new Date();
          const nextPlanRevision = targetRow.planRevision + 1;
          const [updatedBatch] = await tx
            .update(schema.commandBatches)
            .set({
              expectedVersion: input.expectedWorldVersion,
              planRevision: nextPlanRevision,
              ...(input.idempotencyKey !== undefined
                ? { idempotencyKey: input.idempotencyKey }
                : {}),
              ...(input.label !== undefined ? { label: input.label } : {}),
              updatedAt: now,
            })
            .where(
              and(
                eq(schema.commandBatches.worldId, input.worldId),
                eq(schema.commandBatches.batchId, input.batchId),
              ),
            )
            .returning();

          if (!updatedBatch) {
            throw new Error(`Failed to update command_batches row "${input.batchId}"`);
          }

          const nextQueueRevision = lockedWorld.planQueueRevision + 1;
          await tx
            .update(schema.worlds)
            .set({
              planQueueRevision: nextQueueRevision,
              updatedAt: now,
            })
            .where(eq(schema.worlds.id, input.worldId));

          return {
            batch: mapBatchRow(updatedBatch),
            planQueueRevision: nextQueueRevision,
            deduplicated: false,
          };
        });

        if (!result.deduplicated) {
          await this.onDurableCommit?.();
        }
        return result;
      } catch (error) {
        if (getPgErrorCode(error) === '23505') {
          throw new PersistenceConflictError(
            'DUPLICATE_ID',
            `Duplicate command or idempotency identifier while amending plan "${input.batchId}"`,
          );
        }
        throw error;
      }
    });
  }

  public async cancelPendingCommandBatches(
    input: CancelPendingCommandBatchesInput,
  ): Promise<CancelPendingCommandBatchesResult> {
    return this.serialize(async () => {
      try {
        const result = await this.db.transaction(async (tx) => {
          const [lockedWorld] = await tx
            .select()
            .from(schema.worlds)
            .where(eq(schema.worlds.id, input.worldId))
            .for('update');
          if (!lockedWorld) {
            throw new PersistenceNotFoundError(`World "${input.worldId}" not found`);
          }
          if (lockedWorld.status !== 'READY') {
            throw new PersistenceConflictError(
              'WORLD_BUSY',
              `World "${input.worldId}" cannot cancel plans while in status "${lockedWorld.status}"`,
            );
          }
          if (lockedWorld.currentVersion !== input.expectedWorldVersion) {
            throw new PersistenceConflictError(
              'STALE_VERSION',
              `Cancel expected world version ${String(input.expectedWorldVersion)}, current is ${String(lockedWorld.currentVersion)}`,
            );
          }
          if (lockedWorld.planQueueRevision !== input.expectedQueueRevision) {
            throw new PersistenceConflictError(
              'STALE_VERSION',
              `Cancel expected planQueueRevision ${String(input.expectedQueueRevision)}, current is ${String(lockedWorld.planQueueRevision)}`,
            );
          }

          const [targetRow] = await tx
            .select()
            .from(schema.commandBatches)
            .where(
              and(
                eq(schema.commandBatches.worldId, input.worldId),
                eq(schema.commandBatches.batchId, input.targetBatchId),
              ),
            )
            .for('update');

          if (!targetRow) {
            throw new PersistenceNotFoundError(
              `Plan "${input.targetBatchId}" not found on world "${input.worldId}"`,
            );
          }
          if (targetRow.status !== 'PENDING') {
            throw new PersistenceConflictError(
              'STALE_VERSION',
              `Plan "${input.targetBatchId}" is already "${targetRow.status}" and can no longer be cancelled`,
            );
          }
          if (targetRow.planRevision !== input.expectedPlanRevision) {
            throw new PersistenceConflictError(
              'STALE_VERSION',
              `Plan "${input.targetBatchId}" expected planRevision ${String(input.expectedPlanRevision)}, current is ${String(targetRow.planRevision)}`,
            );
          }

          const existingPendingPlans = await readPendingPlansInDb(
            tx,
            input.worldId,
            lockedWorld.currentVersion,
          );
          const pendingMap = new Map<string, PersistedPendingPlanRecord>();
          for (const p of existingPendingPlans) {
            pendingMap.set(p.batchId, p);
          }

          const cancelSet = new Set<BatchId>([input.targetBatchId]);
          for (const extraId of input.alsoCancelBatchIds ?? []) {
            if (!pendingMap.has(extraId)) {
              throw new PersistenceConflictError(
                'STALE_VERSION',
                `Companion cancel batch "${extraId}" is not currently PENDING`,
              );
            }
            cancelSet.add(extraId);
          }

          const amendMap = new Map<
            BatchId,
            NonNullable<CancelPendingCommandBatchesInput['amendBatches']>[number]
          >();
          for (const amend of input.amendBatches ?? []) {
            if (cancelSet.has(amend.batchId)) {
              throw new PersistenceConflictError(
                'INVARIANT_VIOLATION',
                `Batch "${amend.batchId}" cannot appear in both cancel and amendBatches`,
              );
            }
            const existing = pendingMap.get(amend.batchId);
            if (!existing) {
              throw new PersistenceConflictError(
                'STALE_VERSION',
                `Companion amend batch "${amend.batchId}" is not currently PENDING`,
              );
            }
            if (existing.planRevision !== amend.expectedPlanRevision) {
              throw new PersistenceConflictError(
                'STALE_VERSION',
                `Companion amend batch "${amend.batchId}" expected planRevision ${String(amend.expectedPlanRevision)}, current is ${String(existing.planRevision)}`,
              );
            }
            const envMeta = assertAtomicBatchEnvelope(amend.batch, input.worldId);
            if (
              amend.batch.id !== amend.batchId ||
              envMeta.expectedVersion !== input.expectedWorldVersion ||
              envMeta.airlineId !== existing.airlineId
            ) {
              throw new PersistenceConflictError(
                'INVARIANT_VIOLATION',
                `Companion amend batch "${amend.batchId}" envelope disagrees with target batch/version/airline`,
              );
            }
            amendMap.set(amend.batchId, amend);
          }

          const remainingPlans: PersistedPendingPlanRecord[] = [];
          for (const plan of existingPendingPlans) {
            if (cancelSet.has(plan.batchId)) {
              continue;
            }
            const amend = amendMap.get(plan.batchId);
            if (amend) {
              remainingPlans.push({
                ...plan,
                planRevision: plan.planRevision + 1,
                label: amend.label !== undefined ? amend.label : plan.label,
                batch: amend.batch,
              });
            } else {
              remainingPlans.push(plan);
            }
          }

          if (input.validateBeforeWrite) {
            await input.validateBeforeWrite({
              world: mapWorldRow(lockedWorld),
              existingPendingPlans,
              remainingPlans,
            });
          }

          const cancelledBatchIds = existingPendingPlans
            .filter((p) => cancelSet.has(p.batchId))
            .map((p) => p.batchId);

          await tx
            .delete(schema.commandBatches)
            .where(
              and(
                eq(schema.commandBatches.worldId, input.worldId),
                inArray(schema.commandBatches.batchId, cancelledBatchIds),
              ),
            );

          const amendedBatchIds: BatchId[] = [];
          const now = new Date();
          if (amendMap.size > 0) {
            const [maxSeqRow] = await tx
              .select({
                maxSeq: sql<number>`COALESCE(MAX(${schema.commands.sequence}), 0)::int`,
              })
              .from(schema.commands)
              .where(eq(schema.commands.worldId, input.worldId));
            let nextSequence = (maxSeqRow?.maxSeq ?? 0) + 1;

            for (const plan of existingPendingPlans) {
              const amend = amendMap.get(plan.batchId);
              if (!amend) continue;
              amendedBatchIds.push(plan.batchId);

              await tx
                .delete(schema.commands)
                .where(
                  and(
                    eq(schema.commands.worldId, input.worldId),
                    eq(schema.commands.batchId, plan.batchId),
                  ),
                );

              for (const cmd of amend.batch.commands) {
                await tx.insert(schema.commands).values({
                  worldId: input.worldId,
                  commandId: cmd.id,
                  sequence: nextSequence,
                  airlineId: cmd.airlineId,
                  expectedVersion: cmd.expectedVersion,
                  batchId: plan.batchId,
                  payload: cmd.command,
                  status: 'PENDING',
                  appliedVersion: null,
                  errorJson: null,
                });
                nextSequence += 1;
              }

              await tx
                .update(schema.commandBatches)
                .set({
                  planRevision: plan.planRevision + 1,
                  ...(amend.label !== undefined ? { label: amend.label } : {}),
                  updatedAt: now,
                })
                .where(
                  and(
                    eq(schema.commandBatches.worldId, input.worldId),
                    eq(schema.commandBatches.batchId, plan.batchId),
                  ),
                );
            }
          }

          const nextQueueRevision = lockedWorld.planQueueRevision + 1;
          await tx
            .update(schema.worlds)
            .set({
              planQueueRevision: nextQueueRevision,
              updatedAt: now,
            })
            .where(eq(schema.worlds.id, input.worldId));

          return {
            planQueueRevision: nextQueueRevision,
            cancelledBatchIds,
            amendedBatchIds,
          };
        });

        await this.onDurableCommit?.();
        return result;
      } catch (error) {
        if (getPgErrorCode(error) === '23505') {
          throw new PersistenceConflictError(
            'DUPLICATE_ID',
            `Duplicate command identifier during plan cancellation/amendment on world "${input.worldId}"`,
          );
        }
        throw error;
      }
    });
  }

  public async getCommandBatch(worldId: WorldId, batchId: BatchId): Promise<PersistedBatchRecord | null> {
    return this.serialize(async () => {
      const [row] = await this.db
        .select()
        .from(schema.commandBatches)
        .where(and(eq(schema.commandBatches.worldId, worldId), eq(schema.commandBatches.batchId, batchId)));
      return row ? mapBatchRow(row) : null;
    });
  }

  public async findCommandBatchByIdempotencyKey(
    worldId: WorldId,
    idempotencyKey: string,
  ): Promise<PersistedBatchRecord | null> {
    return this.serialize(async () => {
      const [row] = await this.db
        .select()
        .from(schema.commandBatches)
        .where(
          and(
            eq(schema.commandBatches.worldId, worldId),
            eq(schema.commandBatches.idempotencyKey, idempotencyKey),
          ),
        );
      return row ? mapBatchRow(row) : null;
    });
  }

  public async listCommandBatches(worldId: WorldId, limit = 50): Promise<PersistedBatchRecord[]> {
    return this.serialize(async () => {
      const rows = await this.db
        .select()
        .from(schema.commandBatches)
        .where(eq(schema.commandBatches.worldId, worldId))
        .orderBy(
          desc(schema.commandBatches.expectedVersion),
          desc(schema.commandBatches.queueOrder),
          asc(schema.commandBatches.batchId),
        )
        .limit(limit);
      return rows.map(mapBatchRow);
    });
  }

  public async listPendingPlans(
    worldId: WorldId,
    expectedVersion?: number,
  ): Promise<PersistedPendingPlanRecord[]> {
    return this.serialize(async () => readPendingPlansInDb(this.db, worldId, expectedVersion));
  }

  public async listPendingCommandBatches(
    worldId: WorldId,
    expectedVersion?: number,
  ): Promise<CommandBatch[]> {
    const plans = await this.listPendingPlans(worldId, expectedVersion);
    return plans.map((p) => p.batch);
  }

  public async getLastWeekReplay(worldId: WorldId): Promise<PersistedLastWeekReplayRecord | null> {
    return this.serialize(async () => {
      const [row] = await this.db
        .select()
        .from(schema.worldLastWeekReplays)
        .where(eq(schema.worldLastWeekReplays.worldId, worldId));
      return row ? mapLastWeekReplayRow(row) : null;
    });
  }

  public async upsertLastWeekReplay(input: {
    readonly worldId: WorldId;
    readonly weekIndex: number;
    readonly stateVersion: number;
    readonly payloadJson: unknown;
  }): Promise<PersistedLastWeekReplayRecord> {
    return this.serialize(async () => {
      const now = new Date();
      const [row] = await this.db
        .insert(schema.worldLastWeekReplays)
        .values({
          worldId: input.worldId,
          weekIndex: input.weekIndex,
          stateVersion: input.stateVersion,
          payloadJson: input.payloadJson,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: schema.worldLastWeekReplays.worldId,
          set: {
            weekIndex: input.weekIndex,
            stateVersion: input.stateVersion,
            payloadJson: input.payloadJson,
            updatedAt: now,
          },
        })
        .returning();
      if (!row) {
        throw new Error(`Failed to upsert world_last_week_replays for "${input.worldId}"`);
      }
      await this.onDurableCommit?.();
      return mapLastWeekReplayRow(row);
    });
  }

  public async listLedgerEntries(
    worldId: WorldId,
    airlineId?: string,
  ): Promise<PersistedLedgerEntryRecord[]> {
    return this.serialize(async () => {
      const rows = await this.db
        .select()
        .from(schema.ledgerEntries)
        .where(
          airlineId !== undefined
            ? and(
                eq(schema.ledgerEntries.worldId, worldId),
                eq(schema.ledgerEntries.airlineId, airlineId),
              )
            : eq(schema.ledgerEntries.worldId, worldId),
        )
        .orderBy(asc(schema.ledgerEntries.version), asc(schema.ledgerEntries.entryId));

      return rows.map((row) => ({
        worldId: asWorldId(row.worldId),
        version: row.version,
        entryId: row.entryId,
        airlineId: row.airlineId,
        account: row.account,
        debitCents: row.debitCents,
        creditCents: row.creditCents,
        transactionId: row.transactionId,
        settlementId: row.settlementId,
      }));
    });
  }

  public async listWeeklyReports(
    worldId: WorldId,
    airlineId?: string,
  ): Promise<PersistedWeeklyReportRecord[]> {
    return this.serialize(async () => {
      const rows = await this.db
        .select()
        .from(schema.weeklyReports)
        .where(
          airlineId !== undefined
            ? and(
                eq(schema.weeklyReports.worldId, worldId),
                eq(schema.weeklyReports.airlineId, airlineId),
              )
            : eq(schema.weeklyReports.worldId, worldId),
        )
        .orderBy(asc(schema.weeklyReports.week), asc(schema.weeklyReports.airlineId));

      return rows.map((row) => ({
        worldId: asWorldId(row.worldId),
        week: row.week,
        airlineId: row.airlineId,
        metricsJson: row.metricsJson,
      }));
    });
  }

  public async createAdvanceJob(
    input: CreateAdvanceJobInput,
  ): Promise<{ job: PersistedJobRecord; deduplicated: boolean }> {
    return this.serialize(async () => {
      try {
        return await this.db.transaction(async (tx) => {
          const [existing] = await tx
            .select()
            .from(schema.jobs)
            .where(
              and(
                eq(schema.jobs.worldId, input.worldId),
                eq(schema.jobs.requestIdempotencyKey, input.requestIdempotencyKey),
              ),
            );

          if (existing) {
            return { job: mapJobRow(existing), deduplicated: true };
          }

          const [worldRow] = await tx
            .select()
            .from(schema.worlds)
            .where(eq(schema.worlds.id, input.worldId));

          if (!worldRow) {
            throw new PersistenceNotFoundError(`World "${input.worldId}" not found`);
          }

          if (worldRow.currentVersion !== input.expectedVersion) {
            throw new PersistenceConflictError(
              'STALE_VERSION',
              `Expected version ${String(input.expectedVersion)}, current version is ${String(worldRow.currentVersion)}`,
            );
          }

          const [inserted] = await tx
            .insert(schema.jobs)
            .values({
              id: input.jobId,
              worldId: input.worldId,
              requestIdempotencyKey: input.requestIdempotencyKey,
              inputVersion: input.expectedVersion,
              committedVersion: null,
              status: 'PENDING',
              stage: 'QUEUED',
              leaseUntil: input.leaseUntil,
              fencingToken: input.fencingToken,
              error: null,
            })
            .returning();

          if (!inserted) {
            throw new Error('Failed to insert advance job');
          }

          return { job: mapJobRow(inserted), deduplicated: false };
        });
      } catch (error) {
        if (getPgErrorCode(error) === '23505') {
          const constraint = getPgConstraintName(error);
          if (constraint === 'jobs_world_idempotency_uidx') {
            const [existing] = await this.db
              .select()
              .from(schema.jobs)
              .where(
                and(
                  eq(schema.jobs.worldId, input.worldId),
                  eq(schema.jobs.requestIdempotencyKey, input.requestIdempotencyKey),
                ),
              );
            if (existing) {
              return { job: mapJobRow(existing), deduplicated: true };
            }
          }
          if (constraint === 'jobs_world_active_uidx') {
            throw new PersistenceConflictError(
              'WORLD_BUSY',
              `World "${input.worldId}" already has an active advance job`,
            );
          }
          throw new PersistenceConflictError('DUPLICATE_ID', `Job "${input.jobId}" already exists`);
        }
        throw error;
      }
    });
  }

  public async getJob(worldId: WorldId, jobId: JobId): Promise<PersistedJobRecord | null> {
    return this.serialize(async () => {
      const [row] = await this.db
        .select()
        .from(schema.jobs)
        .where(and(eq(schema.jobs.worldId, worldId), eq(schema.jobs.id, jobId)));
      return row ? mapJobRow(row) : null;
    });
  }

  public async claimWorld(input: ClaimWorldInput): Promise<WorldRecord> {
    return this.serialize(async () => {
      return this.db.transaction(async (tx) => {
        const [updated] = await tx
          .update(schema.worlds)
          .set({
            status: 'RUNNING',
            claimToken: input.claimToken,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(schema.worlds.id, input.worldId),
              eq(schema.worlds.currentVersion, input.expectedVersion),
              eq(schema.worlds.status, 'READY'),
            ),
          )
          .returning();

        if (updated) {
          return mapWorldRow(updated);
        }

        const [current] = await tx
          .select()
          .from(schema.worlds)
          .where(eq(schema.worlds.id, input.worldId));

        if (!current) {
          throw new PersistenceNotFoundError(`World "${input.worldId}" not found`);
        }

        if (current.status !== 'READY') {
          throw new PersistenceConflictError(
            'WORLD_BUSY',
            `World "${input.worldId}" is in status ${current.status}`,
          );
        }

        throw new PersistenceConflictError(
          'STALE_VERSION',
          `World "${input.worldId}" version mismatch: expected ${String(input.expectedVersion)}, actual ${String(current.currentVersion)}`,
        );
      });
    });
  }

  public async reclaimExpiredAdvanceJob(
    input: ReclaimExpiredJobInput,
  ): Promise<{ world: WorldRecord; job: PersistedJobRecord }> {
    return this.serialize(async () => {
      return this.db.transaction(async (tx) => {
        const [worldRow] = await tx
          .select()
          .from(schema.worlds)
          .where(eq(schema.worlds.id, input.worldId))
          .for('update');
        if (!worldRow) {
          throw new PersistenceNotFoundError(`World "${input.worldId}" not found`);
        }

        const [jobRow] = await tx
          .select()
          .from(schema.jobs)
          .where(and(eq(schema.jobs.worldId, input.worldId), eq(schema.jobs.id, input.jobId)))
          .for('update');
        if (!jobRow) {
          throw new PersistenceNotFoundError(
            `Job "${input.jobId}" not found on world "${input.worldId}"`,
          );
        }

        if (jobRow.status !== 'PENDING' && jobRow.status !== 'RUNNING') {
          throw new PersistenceConflictError(
            'STALE_VERSION',
            `Cannot reclaim terminal job "${input.jobId}" in status "${jobRow.status}"`,
          );
        }

        if (jobRow.leaseUntil !== null && jobRow.leaseUntil.getTime() > input.now.getTime()) {
          throw new PersistenceConflictError(
            'WORLD_BUSY',
            `Job "${input.jobId}" lease has not expired (${jobRow.leaseUntil.toISOString()} > ${input.now.toISOString()})`,
          );
        }

        const [updatedJob] = await tx
          .update(schema.jobs)
          .set({
            status: 'RUNNING',
            stage: 'RECLAIMED',
            fencingToken: input.newFencingToken,
            leaseUntil: input.newLeaseUntil,
            updatedAt: input.now,
          })
          .where(and(eq(schema.jobs.id, input.jobId), eq(schema.jobs.worldId, input.worldId)))
          .returning();

        const [updatedWorld] = await tx
          .update(schema.worlds)
          .set({
            status: 'RUNNING',
            claimToken: input.newFencingToken,
            updatedAt: input.now,
          })
          .where(eq(schema.worlds.id, input.worldId))
          .returning();

        if (!updatedJob || !updatedWorld) {
          throw new Error('Failed to reclaim expired advance job');
        }

        return {
          world: mapWorldRow(updatedWorld),
          job: mapJobRow(updatedJob),
        };
      });
    });
  }

  public async renewAdvanceJobLease(input: RenewAdvanceJobLeaseInput): Promise<boolean> {
    const now = input.now ?? new Date();
    return this.serialize(async () => {
      const updated = await this.db
        .update(schema.jobs)
        .set({
          leaseUntil: input.newLeaseUntil,
          updatedAt: now,
        })
        .where(
          and(
            eq(schema.jobs.id, input.jobId),
            eq(schema.jobs.worldId, input.worldId),
            eq(schema.jobs.fencingToken, input.fencingToken),
            inArray(schema.jobs.status, ['PENDING', 'RUNNING']),
          ),
        )
        .returning({ id: schema.jobs.id });
      return updated.length > 0;
    });
  }

  public async failAdvanceJob(input: FailAdvanceJobInput): Promise<WorldRecord> {
    return this.serialize(async () => {
      return this.db.transaction(async (tx) => {
        const [jobRow] = await tx
          .select()
          .from(schema.jobs)
          .where(and(eq(schema.jobs.worldId, input.worldId), eq(schema.jobs.id, input.jobId)))
          .for('update');

        if (!jobRow) {
          throw new PersistenceNotFoundError(`Job "${input.jobId}" not found`);
        }
        if (jobRow.fencingToken !== input.claimToken) {
          throw new PersistenceConflictError(
            'STALE_VERSION',
            `Stale fencing token when failing job "${input.jobId}"`,
          );
        }

        const nextStatus: WorldStatus = input.markWorldFailed ? 'FAILED' : 'READY';
        const [updatedWorld] = await tx
          .update(schema.worlds)
          .set({
            status: nextStatus,
            claimToken: null,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(schema.worlds.id, input.worldId),
              eq(schema.worlds.claimToken, input.claimToken),
            ),
          )
          .returning();

        if (!updatedWorld) {
          throw new PersistenceConflictError(
            'STALE_VERSION',
            `World "${input.worldId}" claim token mismatch during failAdvanceJob`,
          );
        }

        await tx
          .update(schema.jobs)
          .set({
            status: 'FAILED',
            stage: 'FAILED',
            leaseUntil: null,
            error: input.error,
            updatedAt: new Date(),
          })
          .where(and(eq(schema.jobs.id, input.jobId), eq(schema.jobs.worldId, input.worldId)));

        return mapWorldRow(updatedWorld);
      });
    });
  }

  public async commitChunk(input: CommitChunkInput): Promise<WorldRecord> {
    // Validate double-entry ledger balance before starting the database transaction.
    if (input.ledgerEntries && input.ledgerEntries.length > 0) {
      validateBalancedLedgerInputs(input.ledgerEntries);
    }

    return this.serialize(async () => {
      const committed = await this.db.transaction(async (tx) => {
        if (input.jobId) {
          const [jobRow] = await tx
            .select()
            .from(schema.jobs)
            .where(and(eq(schema.jobs.id, input.jobId), eq(schema.jobs.worldId, input.worldId)))
            .for('update');
          if (!jobRow) {
            throw new PersistenceNotFoundError(`Job "${input.jobId}" not found`);
          }
          if (jobRow.status !== 'PENDING' && jobRow.status !== 'RUNNING') {
            throw new PersistenceConflictError(
              'STALE_VERSION',
              `Cannot commit chunk for inactive job "${input.jobId}" in status "${jobRow.status}"`,
            );
          }
          if (input.fencingToken !== undefined && jobRow.fencingToken !== input.fencingToken) {
            throw new PersistenceConflictError(
              'STALE_VERSION',
              `Fencing token rejected for job "${input.jobId}"`,
            );
          }
        }

        const keepClaimed = input.keepClaimed === true && input.jobStatus === undefined;
        const nextWorldStatus: WorldStatus = keepClaimed
          ? 'RUNNING'
          : input.jobStatus === 'FAILED'
            ? 'FAILED'
            : 'READY';
        const nextClaimToken = keepClaimed ? input.claimToken : null;

        const [updatedWorld] = await tx
          .update(schema.worlds)
          .set({
            currentVersion: input.newVersion,
            ...(!keepClaimed ? { planQueueRevision: 0 } : {}),
            simMinute: input.simMinute,
            eventCursor: input.eventCursor,
            status: nextWorldStatus,
            claimToken: nextClaimToken,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(schema.worlds.id, input.worldId),
              eq(schema.worlds.claimToken, input.claimToken),
              eq(schema.worlds.currentVersion, input.expectedVersion),
              eq(schema.worlds.status, 'RUNNING'),
            ),
          )
          .returning();

        if (!updatedWorld) {
          throw new PersistenceConflictError(
            'STALE_VERSION',
            `Commit rejected for world "${input.worldId}" at version ${String(input.expectedVersion)}`,
          );
        }

        if (input.snapshot) {
          await tx.insert(schema.snapshots).values({
            worldId: input.worldId,
            version: input.newVersion,
            schemaVersion: input.snapshot.schemaVersion,
            stateJson: input.snapshot.stateJson,
            stateHash: input.snapshot.stateHash,
          });
        }

        if (input.events && input.events.length > 0) {
          for (let offset = 0; offset < input.events.length; offset += MAX_BULK_INSERT_ROWS) {
            const slice = input.events.slice(offset, offset + MAX_BULK_INSERT_ROWS);
            await tx.insert(schema.events).values(
              slice.map((ev) => ({
                worldId: input.worldId,
                version: input.newVersion,
                sequence: ev.sequence,
                eventId: ev.eventId,
                simMinute: ev.simMinute,
                type: ev.type,
                payload: ev.payload,
              })),
            );
          }
        }

        if (input.ledgerEntries && input.ledgerEntries.length > 0) {
          for (
            let offset = 0;
            offset < input.ledgerEntries.length;
            offset += MAX_BULK_INSERT_ROWS
          ) {
            const slice = input.ledgerEntries.slice(offset, offset + MAX_BULK_INSERT_ROWS);
            await tx.insert(schema.ledgerEntries).values(
              slice.map((entry) => ({
                worldId: input.worldId,
                entryId: entry.entryId,
                version: input.newVersion,
                airlineId: entry.airlineId,
                account: entry.account,
                debitCents: entry.debitCents,
                creditCents: entry.creditCents,
                transactionId: entry.transactionId,
                settlementId: entry.settlementId,
              })),
            );
          }
        }

        if (input.weeklyReports && input.weeklyReports.length > 0) {
          for (const report of input.weeklyReports) {
            await tx
              .insert(schema.weeklyReports)
              .values({
                worldId: input.worldId,
                week: report.week,
                airlineId: report.airlineId,
                metricsJson: report.metricsJson,
              })
              .onConflictDoUpdate({
                target: [schema.weeklyReports.worldId, schema.weeklyReports.week, schema.weeklyReports.airlineId],
                set: { metricsJson: report.metricsJson },
              });
          }
        }

        if (input.batchOutcomes && input.batchOutcomes.length > 0) {
          for (const batchOutcome of input.batchOutcomes) {
            await tx
              .update(schema.commandBatches)
              .set({
                status: batchOutcome.status,
                appliedVersion: input.newVersion,
                outcomeJson: batchOutcome.outcomeJson,
                updatedAt: new Date(),
              })
              .where(
                and(
                  eq(schema.commandBatches.worldId, input.worldId),
                  eq(schema.commandBatches.batchId, batchOutcome.batchId),
                ),
              );

            for (const cmdOutcome of batchOutcome.commandOutcomes) {
              await tx
                .update(schema.commands)
                .set({
                  status: cmdOutcome.status,
                  appliedVersion: input.newVersion,
                  errorJson: cmdOutcome.errorJson,
                })
                .where(
                  and(
                    eq(schema.commands.worldId, input.worldId),
                    eq(schema.commands.commandId, cmdOutcome.commandId),
                  ),
                );
            }
          }
        }

        if (input.lastWeekReplay) {
          await tx
            .insert(schema.worldLastWeekReplays)
            .values({
              worldId: input.worldId,
              weekIndex: input.lastWeekReplay.weekIndex,
              stateVersion: input.newVersion,
              payloadJson: input.lastWeekReplay.payloadJson,
              updatedAt: new Date(),
            })
            .onConflictDoUpdate({
              target: schema.worldLastWeekReplays.worldId,
              set: {
                weekIndex: input.lastWeekReplay.weekIndex,
                stateVersion: input.newVersion,
                payloadJson: input.lastWeekReplay.payloadJson,
                updatedAt: new Date(),
              },
            });
        }

        if (input.jobId && input.jobStatus) {
          await tx
            .update(schema.jobs)
            .set({
              status: input.jobStatus,
              stage: input.jobStage ?? (input.jobStatus === 'SUCCEEDED' ? 'COMMITTED' : 'FAILED'),
              committedVersion: input.jobStatus === 'SUCCEEDED' ? input.newVersion : null,
              leaseUntil: null,
              error: input.jobError ?? null,
              updatedAt: new Date(),
            })
            .where(and(eq(schema.jobs.id, input.jobId), eq(schema.jobs.worldId, input.worldId)));
        } else if (input.jobId && keepClaimed) {
          await tx
            .update(schema.jobs)
            .set({
              status: 'RUNNING',
              stage: input.jobStage ?? 'RUNNING',
              ...(input.jobLeaseUntil ? { leaseUntil: input.jobLeaseUntil } : {}),
              updatedAt: new Date(),
            })
            .where(and(eq(schema.jobs.id, input.jobId), eq(schema.jobs.worldId, input.worldId)));
        }

        return mapWorldRow(updatedWorld);
      });
      if (committed.status === 'READY') {
        await this.onDurableCommit?.();
      }
      return committed;
    });
  }

  public async commitRealtimeCheckpoint(input: CommitRealtimeCheckpointInput): Promise<WorldRecord> {
    if (input.newVersion < input.expectedDurableVersion) {
      throw new PersistenceConflictError(
        'INVARIANT_VIOLATION',
        `commitRealtimeCheckpoint newVersion ${String(input.newVersion)} < expectedDurableVersion ${String(input.expectedDurableVersion)} on world "${input.worldId}"`,
      );
    }
    if (input.ledgerEntries && input.ledgerEntries.length > 0) {
      validateBalancedLedgerInputs(input.ledgerEntries);
    }

    return this.serialize(async () => {
      try {
        const committed = await this.db.transaction(async (tx) => {
          const [lockedWorld] = await tx
            .select()
            .from(schema.worlds)
            .where(eq(schema.worlds.id, input.worldId))
            .for('update');

          if (!lockedWorld) {
            throw new PersistenceNotFoundError(`World "${input.worldId}" not found`);
          }
          if (lockedWorld.status !== 'READY') {
            throw new PersistenceConflictError(
              'WORLD_BUSY',
              `World "${input.worldId}" is in status ${lockedWorld.status} during commitRealtimeCheckpoint`,
            );
          }
          if (lockedWorld.currentVersion !== input.expectedDurableVersion) {
            throw new PersistenceConflictError(
              'STALE_VERSION',
              `Realtime checkpoint rejected for world "${input.worldId}": expected durable version ${String(input.expectedDurableVersion)}, actual ${String(lockedWorld.currentVersion)}`,
            );
          }

          const now = new Date();
          const [updatedWorld] = await tx
            .update(schema.worlds)
            .set({
              currentVersion: input.newVersion,
              simMinute: input.simMinute,
              eventCursor: input.eventCursor,
              updatedAt: now,
            })
            .where(eq(schema.worlds.id, input.worldId))
            .returning();

          if (!updatedWorld) {
            throw new Error(`Failed to update world "${input.worldId}" during realtime checkpoint`);
          }

          await tx
            .insert(schema.snapshots)
            .values({
              worldId: input.worldId,
              version: input.newVersion,
              schemaVersion: input.snapshot.schemaVersion,
              stateJson: input.snapshot.stateJson,
              stateHash: input.snapshot.stateHash,
            })
            .onConflictDoUpdate({
              target: [schema.snapshots.worldId, schema.snapshots.version],
              set: {
                schemaVersion: input.snapshot.schemaVersion,
                stateJson: input.snapshot.stateJson,
                stateHash: input.snapshot.stateHash,
              },
            });

          if (input.events && input.events.length > 0) {
            const seenEventIds = new Set<string>();
            const maxSeqByVersion = new Map<number, number>();
            const normalizedEvents: {
              readonly worldId: WorldId;
              readonly version: number;
              readonly sequence: number;
              readonly eventId: string;
              readonly simMinute: number;
              readonly type: string;
              readonly payload: unknown;
            }[] = [];

            for (const ev of input.events) {
              if (seenEventIds.has(ev.eventId)) {
                continue;
              }
              seenEventIds.add(ev.eventId);
              const ver = ev.version ?? input.newVersion;
              const prevMax = maxSeqByVersion.get(ver);
              const seq = prevMax !== undefined && ev.sequence <= prevMax ? prevMax + 1 : ev.sequence;
              maxSeqByVersion.set(ver, seq);
              normalizedEvents.push({
                worldId: input.worldId,
                version: ver,
                sequence: seq,
                eventId: ev.eventId,
                simMinute: ev.simMinute,
                type: ev.type,
                payload: ev.payload,
              });
            }

            for (
              let offset = 0;
              offset < normalizedEvents.length;
              offset += MAX_BULK_INSERT_ROWS
            ) {
              const slice = normalizedEvents.slice(offset, offset + MAX_BULK_INSERT_ROWS);
              await tx.insert(schema.events).values(slice).onConflictDoNothing();
            }
          }

          if (input.ledgerEntries && input.ledgerEntries.length > 0) {
            for (
              let offset = 0;
              offset < input.ledgerEntries.length;
              offset += MAX_BULK_INSERT_ROWS
            ) {
              const slice = input.ledgerEntries.slice(offset, offset + MAX_BULK_INSERT_ROWS);
              await tx.insert(schema.ledgerEntries).values(
                slice.map((entry) => ({
                  worldId: input.worldId,
                  entryId: entry.entryId,
                  version: entry.version ?? input.newVersion,
                  airlineId: entry.airlineId,
                  account: entry.account,
                  debitCents: entry.debitCents,
                  creditCents: entry.creditCents,
                  transactionId: entry.transactionId,
                  settlementId: entry.settlementId,
                })),
              );
            }
          }

          if (input.weeklyReports && input.weeklyReports.length > 0) {
            for (const report of input.weeklyReports) {
              await tx
                .insert(schema.weeklyReports)
                .values({
                  worldId: input.worldId,
                  week: report.week,
                  airlineId: report.airlineId,
                  metricsJson: report.metricsJson,
                })
                .onConflictDoUpdate({
                  target: [
                    schema.weeklyReports.worldId,
                    schema.weeklyReports.week,
                    schema.weeklyReports.airlineId,
                  ],
                  set: { metricsJson: report.metricsJson },
                });
            }
          }

          if (input.appliedBatches && input.appliedBatches.length > 0) {
            const [maxSeqRow] = await tx
              .select({
                maxSeq: sql<number>`COALESCE(MAX(${schema.commands.sequence}), 0)::int`,
              })
              .from(schema.commands)
              .where(eq(schema.commands.worldId, input.worldId));
            const [maxOrderRow] = await tx
              .select({
                maxOrder: sql<number>`COALESCE(MAX(${schema.commandBatches.queueOrder}), -1)::int`,
              })
              .from(schema.commandBatches)
              .where(eq(schema.commandBatches.worldId, input.worldId));

            let nextSequence = (maxSeqRow?.maxSeq ?? 0) + 1;
            let nextQueueOrder = (maxOrderRow?.maxOrder ?? -1) + 1;

            for (const ab of input.appliedBatches) {
              const firstEnv = ab.batch.commands[0];
              if (!firstEnv) {
                continue;
              }
              await tx.insert(schema.commandBatches).values({
                worldId: input.worldId,
                batchId: ab.batch.id,
                airlineId: firstEnv.airlineId,
                expectedVersion: ab.expectedVersion,
                queueOrder: nextQueueOrder,
                planRevision: 1,
                idempotencyKey: ab.idempotencyKey ?? null,
                label: ab.label ?? null,
                status: 'APPLIED',
                appliedVersion: ab.appliedVersion,
                outcomeJson: ab.outcomeJson,
                createdAt: now,
                updatedAt: now,
              });
              nextQueueOrder += 1;

              for (const cmd of ab.batch.commands) {
                await tx.insert(schema.commands).values({
                  worldId: input.worldId,
                  commandId: cmd.id,
                  sequence: nextSequence,
                  airlineId: cmd.airlineId,
                  expectedVersion: cmd.expectedVersion,
                  batchId: ab.batch.id,
                  payload: cmd.command,
                  status: 'APPLIED',
                  appliedVersion: ab.appliedVersion,
                  errorJson: null,
                  createdAt: now,
                });
                nextSequence += 1;
              }
            }
          }

          if (input.lastWeekReplay) {
            await tx
              .insert(schema.worldLastWeekReplays)
              .values({
                worldId: input.worldId,
                weekIndex: input.lastWeekReplay.weekIndex,
                stateVersion: input.newVersion,
                payloadJson: input.lastWeekReplay.payloadJson,
                updatedAt: now,
              })
              .onConflictDoUpdate({
                target: schema.worldLastWeekReplays.worldId,
                set: {
                  weekIndex: input.lastWeekReplay.weekIndex,
                  stateVersion: input.newVersion,
                  payloadJson: input.lastWeekReplay.payloadJson,
                  updatedAt: now,
                },
              });
          }

          return mapWorldRow(updatedWorld);
        });

        await this.onDurableCommit?.();
        return committed;
      } catch (error) {
        if (getPgErrorCode(error) === '23505') {
          throw new PersistenceConflictError(
            'DUPLICATE_ID',
            `Duplicate batch, command, or ledger identifier during realtime checkpoint on world "${input.worldId}"`,
          );
        }
        throw error;
      }
    });
  }

  public async recoverInterruptedRunningState(
    now: Date = new Date(),
  ): Promise<InterruptedRecoverySweepResult> {
    return this.serialize(async () => {
      const result = await this.db.transaction(async (tx) => {
        const activeJobs = await tx
          .select()
          .from(schema.jobs)
          .where(inArray(schema.jobs.status, ['PENDING', 'RUNNING']))
          .orderBy(asc(schema.jobs.id))
          .for('update');

        const failedJobIds: JobId[] = [];
        for (const jobRow of activeJobs) {
          await tx
            .update(schema.jobs)
            .set({
              status: 'FAILED',
              stage: 'INTERRUPTED',
              leaseUntil: null,
              error: {
                code: 'INTERRUPTED_ON_STARTUP',
                message:
                  'Advance job was interrupted by an abrupt shutdown or power loss before completion.',
              },
              updatedAt: now,
            })
            .where(and(eq(schema.jobs.id, jobRow.id), eq(schema.jobs.worldId, jobRow.worldId)));
          failedJobIds.push(asJobId(jobRow.id));
        }

        const runningWorlds = await tx
          .select()
          .from(schema.worlds)
          .where(or(eq(schema.worlds.status, 'RUNNING'), isNotNull(schema.worlds.claimToken)))
          .orderBy(asc(schema.worlds.id))
          .for('update');

        const resetWorlds: InterruptedWorldSweepItem[] = [];
        for (const worldRow of runningWorlds) {
          const [latestSnap] = await tx
            .select({ version: schema.snapshots.version })
            .from(schema.snapshots)
            .where(eq(schema.snapshots.worldId, worldRow.id))
            .orderBy(desc(schema.snapshots.version))
            .limit(1);

          const nextStatus: WorldStatus = worldRow.status === 'FAILED' ? 'FAILED' : 'READY';
          await tx
            .update(schema.worlds)
            .set({
              status: nextStatus,
              claimToken: null,
              updatedAt: now,
            })
            .where(eq(schema.worlds.id, worldRow.id));

          resetWorlds.push({
            worldId: asWorldId(worldRow.id),
            currentVersion: worldRow.currentVersion,
            latestSnapshotVersion: latestSnap?.version ?? null,
          });
        }

        return { failedJobIds, resetWorlds };
      });

      if (result.failedJobIds.length > 0 || result.resetWorlds.length > 0) {
        await this.onDurableCommit?.();
      }
      return result;
    });
  }

  public async rollbackWorldToSnapshotVersion(
    input: RollbackWorldToSnapshotInput,
  ): Promise<WorldRecord> {
    return this.serialize(async () => {
      const world = await this.db.transaction(async (tx) => {
        await tx
          .delete(schema.snapshots)
          .where(
            and(
              eq(schema.snapshots.worldId, input.worldId),
              gt(schema.snapshots.version, input.snapshotVersion),
            ),
          );
        await tx
          .delete(schema.events)
          .where(
            and(
              eq(schema.events.worldId, input.worldId),
              gt(schema.events.version, input.snapshotVersion),
            ),
          );
        await tx
          .delete(schema.ledgerEntries)
          .where(
            and(
              eq(schema.ledgerEntries.worldId, input.worldId),
              gt(schema.ledgerEntries.version, input.snapshotVersion),
            ),
          );
        await tx
          .update(schema.commandBatches)
          .set({
            status: 'PENDING',
            appliedVersion: null,
            outcomeJson: null,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(schema.commandBatches.worldId, input.worldId),
              gt(schema.commandBatches.appliedVersion, input.snapshotVersion),
            ),
          );
        await tx
          .update(schema.commands)
          .set({
            status: 'PENDING',
            appliedVersion: null,
            errorJson: null,
          })
          .where(
            and(
              eq(schema.commands.worldId, input.worldId),
              gt(schema.commands.appliedVersion, input.snapshotVersion),
            ),
          );

        const [updated] = await tx
          .update(schema.worlds)
          .set({
            currentVersion: input.snapshotVersion,
            simMinute: Number(input.simMinute),
            eventCursor: input.eventCursor,
            status: 'READY',
            claimToken: null,
            updatedAt: new Date(),
          })
          .where(eq(schema.worlds.id, input.worldId))
          .returning();

        if (!updated) {
          throw new PersistenceNotFoundError(`World "${input.worldId}" not found`);
        }
        return mapWorldRow(updated);
      });

      await this.onDurableCommit?.();
      return world;
    });
  }

  public async upsertWorldSave(input: UpsertWorldSaveInput): Promise<PersistedWorldSaveRecord> {
    return this.serialize(async () => {
      const saved = await this.db.transaction(async (tx) => {
        const now = input.updatedAt ?? new Date();
        const createdAt = input.createdAt ?? now;

        const [row] = await tx
          .insert(schema.worldSaves)
          .values({
            saveId: input.saveId,
            worldId: input.worldId,
            slotKind: input.slotKind,
            name: input.name,
            airlineName: input.airlineName,
            operatingBaseIds: input.operatingBaseIds ? [...input.operatingBaseIds] : null,
            simMinute: Number(input.simMinute),
            weekNumber: input.weekNumber,
            cashCents: input.cashCents,
            fleetCount: input.fleetCount,
            routeCount: input.routeCount,
            pendingPlanCount: input.pendingPlanCount ?? 0,
            stateVersion: input.stateVersion,
            stateHash: input.stateHash,
            compressedByteLength: input.compressedByteLength,
            createdAt,
            updatedAt: now,
          })
          .onConflictDoUpdate({
            target: schema.worldSaves.saveId,
            set: {
              name: input.name,
              airlineName: input.airlineName,
              operatingBaseIds: input.operatingBaseIds ? [...input.operatingBaseIds] : null,
              simMinute: Number(input.simMinute),
              weekNumber: input.weekNumber,
              cashCents: input.cashCents,
              fleetCount: input.fleetCount,
              routeCount: input.routeCount,
              pendingPlanCount: input.pendingPlanCount ?? 0,
              stateVersion: input.stateVersion,
              stateHash: input.stateHash,
              compressedByteLength: input.compressedByteLength,
              updatedAt: now,
            },
          })
          .returning();

        if (!row) {
          throw new Error(`Failed to upsert world_saves row "${input.saveId}"`);
        }

        if (input.slotKind === 'manual' && input.updateLastManualSaveVersion !== false) {
          await tx
            .update(schema.worlds)
            .set({
              lastManualSaveVersion: input.stateVersion,
              updatedAt: now,
            })
            .where(eq(schema.worlds.id, input.worldId));
        }

        return mapWorldSaveRow(row);
      });

      await this.onDurableCommit?.();
      return saved;
    });
  }

  public async getWorldSave(saveId: SaveId): Promise<PersistedWorldSaveRecord | null> {
    return this.serialize(async () => {
      const [row] = await this.db
        .select()
        .from(schema.worldSaves)
        .where(eq(schema.worldSaves.saveId, saveId));
      return row ? mapWorldSaveRow(row) : null;
    });
  }

  public async listWorldSaves(ownerId: string): Promise<PersistedWorldSaveRecord[]> {
    return this.serialize(async () => {
      const rows = await this.db
        .select({ save: schema.worldSaves })
        .from(schema.worldSaves)
        .innerJoin(schema.worlds, eq(schema.worldSaves.worldId, schema.worlds.id))
        .where(eq(schema.worlds.ownerId, ownerId))
        .orderBy(desc(schema.worldSaves.updatedAt), asc(schema.worldSaves.saveId));
      return rows.map((r) => mapWorldSaveRow(r.save));
    });
  }

  public async listWorldSavesByWorld(worldId: WorldId): Promise<PersistedWorldSaveRecord[]> {
    return this.serialize(async () => {
      const rows = await this.db
        .select()
        .from(schema.worldSaves)
        .where(eq(schema.worldSaves.worldId, worldId))
        .orderBy(desc(schema.worldSaves.updatedAt), asc(schema.worldSaves.saveId));
      return rows.map(mapWorldSaveRow);
    });
  }

  public async deleteWorldSave(saveId: SaveId): Promise<boolean> {
    return this.serialize(async () => {
      const deleted = await this.db.transaction(async (tx) => {
        const rows = await tx
          .delete(schema.worldSaves)
          .where(eq(schema.worldSaves.saveId, saveId))
          .returning({ saveId: schema.worldSaves.saveId });
        return rows.length > 0;
      });
      if (deleted) {
        await this.onDurableCommit?.();
      }
      return deleted;
    });
  }

  public async pruneAutosaveSlots(worldId: WorldId, keepCount: number): Promise<SaveId[]> {
    const retain = Math.max(0, Math.trunc(keepCount));
    return this.serialize(async () => {
      const prunedIds = await this.db.transaction(async (tx) => {
        const rows = await tx
          .select({ saveId: schema.worldSaves.saveId })
          .from(schema.worldSaves)
          .where(
            and(
              eq(schema.worldSaves.worldId, worldId),
              eq(schema.worldSaves.slotKind, 'autosave'),
            ),
          )
          .orderBy(
            desc(schema.worldSaves.updatedAt),
            desc(schema.worldSaves.stateVersion),
            desc(schema.worldSaves.saveId),
          );

        if (rows.length <= retain) {
          return [] as SaveId[];
        }
        const toDelete = rows.slice(retain).map((r) => asSaveId(r.saveId));
        await tx
          .delete(schema.worldSaves)
          .where(inArray(schema.worldSaves.saveId, toDelete));
        return toDelete;
      });

      if (prunedIds.length > 0) {
        await this.onDurableCommit?.();
      }
      return prunedIds;
    });
  }

  public async updateWorldAutosaveEnabled(
    worldId: WorldId,
    autosaveEnabled: boolean,
  ): Promise<WorldRecord> {
    return this.serialize(async () => {
      const world = await this.db.transaction(async (tx) => {
        const [updated] = await tx
          .update(schema.worlds)
          .set({
            autosaveEnabled,
            updatedAt: new Date(),
          })
          .where(eq(schema.worlds.id, worldId))
          .returning();
        if (!updated) {
          throw new PersistenceNotFoundError(`World "${worldId}" not found`);
        }
        return mapWorldRow(updated);
      });
      await this.onDurableCommit?.();
      return world;
    });
  }

  public async updateWorldLastManualSaveVersion(
    worldId: WorldId,
    version: number | null,
  ): Promise<WorldRecord> {
    return this.serialize(async () => {
      const world = await this.db.transaction(async (tx) => {
        const [updated] = await tx
          .update(schema.worlds)
          .set({
            lastManualSaveVersion: version,
            updatedAt: new Date(),
          })
          .where(eq(schema.worlds.id, worldId))
          .returning();
        if (!updated) {
          throw new PersistenceNotFoundError(`World "${worldId}" not found`);
        }
        return mapWorldRow(updated);
      });
      await this.onDurableCommit?.();
      return world;
    });
  }

  public async hasRunningAdvanceActivity(): Promise<boolean> {
    return this.serialize(async () => {
      const [runningWorld] = await this.db
        .select({ id: schema.worlds.id })
        .from(schema.worlds)
        .where(eq(schema.worlds.status, 'RUNNING'))
        .limit(1);
      if (runningWorld) {
        return true;
      }

      const [activeJob] = await this.db
        .select({ id: schema.jobs.id })
        .from(schema.jobs)
        .where(inArray(schema.jobs.status, ['PENDING', 'RUNNING']))
        .limit(1);
      return activeJob !== undefined;
    });
  }

  public async restoreWorldFromSave(input: RestoreWorldFromSaveInput): Promise<WorldRecord> {
    return this.serialize(async () => {
      const restoredWorld = await this.db.transaction(async (tx) => {
        const [existingWorld] = await tx
          .select()
          .from(schema.worlds)
          .where(eq(schema.worlds.id, input.worldId))
          .for('update');

        if (existingWorld && existingWorld.status === 'RUNNING') {
          throw new PersistenceConflictError(
            'WORLD_BUSY',
            `World "${input.worldId}" is currently RUNNING and cannot load a save slot`,
          );
        }

        const [activeJob] = await tx
          .select({ id: schema.jobs.id })
          .from(schema.jobs)
          .where(
            and(
              eq(schema.jobs.worldId, input.worldId),
              inArray(schema.jobs.status, ['PENDING', 'RUNNING']),
            ),
          )
          .limit(1);
        if (activeJob) {
          throw new PersistenceConflictError(
            'WORLD_BUSY',
            `World "${input.worldId}" has an active advance job "${activeJob.id}"`,
          );
        }

        const now = new Date();
        const restoredPlanQueueRevision =
          input.planQueueRevision ?? (input.pendingPlans?.length ?? 0);
        const [upsertedWorld] = await tx
          .insert(schema.worlds)
          .values({
            id: input.worldId,
            ownerId: input.ownerId,
            name: input.name,
            seed: input.seed,
            rulesVersion: input.rulesVersion,
            catalogId: input.catalogId,
            catalogVersion: input.catalogVersion,
            currentVersion: input.stateVersion,
            planQueueRevision: restoredPlanQueueRevision,
            simMinute: Number(input.simMinute),
            eventCursor: input.eventCursor,
            status: 'READY',
            claimToken: null,
            autosaveEnabled: input.autosaveEnabled ?? existingWorld?.autosaveEnabled ?? true,
            lastManualSaveVersion: input.lastManualSaveVersion,
            createdAt: now,
            updatedAt: now,
          })
          .onConflictDoUpdate({
            target: schema.worlds.id,
            set: {
              name: input.name,
              seed: input.seed,
              rulesVersion: input.rulesVersion,
              catalogId: input.catalogId,
              catalogVersion: input.catalogVersion,
              currentVersion: input.stateVersion,
              planQueueRevision: restoredPlanQueueRevision,
              simMinute: Number(input.simMinute),
              eventCursor: input.eventCursor,
              status: 'READY',
              claimToken: null,
              lastManualSaveVersion: input.lastManualSaveVersion,
              ...(input.autosaveEnabled !== undefined
                ? { autosaveEnabled: input.autosaveEnabled }
                : {}),
              updatedAt: now,
            },
          })
          .returning();

        if (!upsertedWorld) {
          throw new Error(`Failed to restore world row "${input.worldId}"`);
        }

        // Purge all stale/divergent per-world rows while preserving `world_saves` rows!
        await tx.delete(schema.snapshots).where(eq(schema.snapshots.worldId, input.worldId));
        await tx.delete(schema.events).where(eq(schema.events.worldId, input.worldId));
        await tx.delete(schema.ledgerEntries).where(eq(schema.ledgerEntries.worldId, input.worldId));
        await tx.delete(schema.weeklyReports).where(eq(schema.weeklyReports.worldId, input.worldId));
        await tx
          .delete(schema.worldLastWeekReplays)
          .where(eq(schema.worldLastWeekReplays.worldId, input.worldId));
        await tx.delete(schema.commands).where(eq(schema.commands.worldId, input.worldId));
        await tx.delete(schema.commandBatches).where(eq(schema.commandBatches.worldId, input.worldId));
        await tx.delete(schema.jobs).where(eq(schema.jobs.worldId, input.worldId));

        await tx.insert(schema.snapshots).values({
          worldId: input.worldId,
          version: input.stateVersion,
          schemaVersion: input.schemaVersion,
          stateJson: input.stateJson,
          stateHash: input.stateHash,
        });

        if (input.weeklyReports && input.weeklyReports.length > 0) {
          for (const report of input.weeklyReports) {
            await tx
              .insert(schema.weeklyReports)
              .values({
                worldId: input.worldId,
                week: report.week,
                airlineId: report.airlineId,
                metricsJson: report.metricsJson,
              })
              .onConflictDoUpdate({
                target: [
                  schema.weeklyReports.worldId,
                  schema.weeklyReports.week,
                  schema.weeklyReports.airlineId,
                ],
                set: { metricsJson: report.metricsJson },
              });
          }
        }

        if (input.pendingPlans && input.pendingPlans.length > 0) {
          await insertRestoredPendingPlansInTx(tx, input.worldId, input.pendingPlans);
        }

        if (input.lastWeekReplay) {
          await tx.insert(schema.worldLastWeekReplays).values({
            worldId: input.worldId,
            weekIndex: input.lastWeekReplay.weekIndex,
            stateVersion: input.lastWeekReplay.stateVersion,
            payloadJson: input.lastWeekReplay.payloadJson,
            updatedAt: now,
          });
        }

        return mapWorldRow(upsertedWorld);
      });

      await this.onDurableCommit?.();
      return restoredWorld;
    });
  }
}
