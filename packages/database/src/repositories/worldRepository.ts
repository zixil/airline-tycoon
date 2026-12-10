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
  type WorldId,
  type WorldStatus,
} from '@airline-tycoon/shared';
import {
  PersistenceConflictError,
  PersistenceNotFoundError,
  type CheckpointRecord,
  type ClaimWorldInput,
  type CommitChunkInput,
  type CreateAdvanceJobInput,
  type CreateWorldInput,
  type FailAdvanceJobInput,
  type InterruptedRecoverySweepResult,
  type InterruptedWorldSweepItem,
  type LedgerEntryInput,
  type MaterializeSnapshotInput,
  type PersistedBatchRecord,
  type PersistedCommandRecord,
  type PersistedEventRecord,
  type PersistedJobRecord,
  type PersistedLedgerEntryRecord,
  type PersistedWeeklyReportRecord,
  type ReclaimExpiredJobInput,
  type ReplayLog,
  type RollbackWorldToSnapshotInput,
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
    simMinute: asSimMinute(row.simMinute),
    eventCursor: row.eventCursor,
    status: row.status as WorldStatus,
    claimToken: row.claimToken,
  };
}

function mapBatchRow(row: typeof schema.commandBatches.$inferSelect): PersistedBatchRecord {
  return {
    worldId: asWorldId(row.worldId),
    batchId: asBatchId(row.batchId),
    airlineId: row.airlineId,
    expectedVersion: row.expectedVersion,
    status: row.status as BatchStatus,
    appliedVersion: row.appliedVersion,
    outcomeJson: row.outcomeJson,
  };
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

        for (const airport of bundle.airports) {
          await tx
            .insert(schema.airports)
            .values({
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
            })
            .onConflictDoUpdate({
              target: [schema.airports.catalogId, schema.airports.entityId],
              set: {
                iataCode: airport.iataCode,
                icaoCode: airport.icaoCode,
                name: airport.name,
                city: airport.city,
                country: airport.country,
                region: airport.region,
                latitudeMicrodeg: airport.latitudeMicrodeg,
                longitudeMicrodeg: airport.longitudeMicrodeg,
                elevationMeters: airport.elevationMeters,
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
              },
            });
        }

        for (const aircraft of bundle.aircraftTypes) {
          await tx
            .insert(schema.aircraftTypes)
            .values({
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
            })
            .onConflictDoUpdate({
              target: [schema.aircraftTypes.catalogId, schema.aircraftTypes.entityId],
              set: {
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
              },
            });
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

      return rows.map((row) => ({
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
      }));
    });
  }

  public async createWorld(input: CreateWorldInput): Promise<WorldRecord> {
    if (input.initialLedgerEntries && input.initialLedgerEntries.length > 0) {
      validateBalancedLedgerInputs(input.initialLedgerEntries);
    }
    const initialVersion = input.initialVersion ?? 0;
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
              simMinute: Number(simMinute),
              eventCursor,
              status: 'READY',
              claimToken: null,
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
        .orderBy(asc(schema.commandBatches.createdAt), asc(schema.commandBatches.batchId));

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

  public async enqueueCommandBatch(batch: CommandBatch): Promise<PersistedBatchRecord> {
    const first = batch.commands[0];
    if (!first) {
      throw new PersistenceConflictError('INVARIANT_VIOLATION', 'CommandBatch must contain at least one command');
    }

    const worldId = first.worldId;
    const airlineId = first.airlineId;
    const expectedVersion = first.expectedVersion;

    for (const cmd of batch.commands) {
      if (cmd.worldId !== worldId || cmd.airlineId !== airlineId || cmd.expectedVersion !== expectedVersion) {
        throw new PersistenceConflictError(
          'INVARIANT_VIOLATION',
          'All commands in an atomic batch must share worldId, airlineId, and expectedVersion',
        );
      }
    }

    return this.serialize(async () => {
      return this.db.transaction(async (tx) => {
        const [existingBatch] = await tx
          .select()
          .from(schema.commandBatches)
          .where(
            and(
              eq(schema.commandBatches.worldId, worldId),
              eq(schema.commandBatches.batchId, batch.id),
            ),
          );

        if (existingBatch) {
          return mapBatchRow(existingBatch);
        }

        const [lockedWorld] = await tx
          .select({ id: schema.worlds.id })
          .from(schema.worlds)
          .where(eq(schema.worlds.id, worldId))
          .for('update');
        if (!lockedWorld) {
          throw new PersistenceNotFoundError(`World "${worldId}" not found`);
        }

        const [maxSeqRow] = await tx
          .select({
            maxSeq: sql<number>`COALESCE(MAX(${schema.commands.sequence}), 0)::int`,
          })
          .from(schema.commands)
          .where(eq(schema.commands.worldId, worldId));
        let nextSequence = (maxSeqRow?.maxSeq ?? 0) + 1;

        const [insertedBatch] = await tx
          .insert(schema.commandBatches)
          .values({
            worldId,
            batchId: batch.id,
            airlineId,
            expectedVersion,
            status: 'PENDING',
            appliedVersion: null,
            outcomeJson: null,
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

        return mapBatchRow(insertedBatch);
      });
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

  public async listCommandBatches(worldId: WorldId, limit = 50): Promise<PersistedBatchRecord[]> {
    return this.serialize(async () => {
      const rows = await this.db
        .select()
        .from(schema.commandBatches)
        .where(eq(schema.commandBatches.worldId, worldId))
        .orderBy(desc(schema.commandBatches.createdAt), asc(schema.commandBatches.batchId))
        .limit(limit);
      return rows.map(mapBatchRow);
    });
  }

  public async listPendingCommandBatches(
    worldId: WorldId,
    expectedVersion?: number,
  ): Promise<CommandBatch[]> {
    return this.serialize(async () => {
      const batchRows = await this.db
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
        .orderBy(asc(schema.commandBatches.createdAt), asc(schema.commandBatches.batchId));

      if (batchRows.length === 0) {
        return [];
      }

      const cmdRows = await this.db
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

      const batches: CommandBatch[] = [];
      for (const bRow of batchRows) {
        const cmds = commandsByBatch.get(bRow.batchId) ?? [];
        if (cmds.length > 0) {
          batches.push({
            id: asBatchId(bRow.batchId),
            commands: cmds,
          });
        }
      }
      return batches;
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
}
