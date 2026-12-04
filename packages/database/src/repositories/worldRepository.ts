import { and, asc, desc, eq, gt, sql } from 'drizzle-orm';
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';
import {
  asAircraftTypeId,
  asAirportId,
  asBatchId,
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
  type PersistedBatchRecord,
  type PersistedCommandRecord,
  type PersistedEventRecord,
  type PersistedJobRecord,
  type ReplayLog,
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

export class DrizzleWorldRepository implements WorldRepository {
  private readonly db: SharedPgDb;
  private readonly serialize: <T>(fn: () => Promise<T>) => Promise<T>;

  public constructor(db: SharedPgDb, serialize?: <T>(fn: () => Promise<T>) => Promise<T>) {
    this.db = db;
    this.serialize = serialize ?? ((fn) => fn());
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
    return this.serialize(async () => {
      try {
        return await this.db.transaction(async (tx) => {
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
              currentVersion: 0,
              simMinute: 0,
              eventCursor: '0:0:0',
              status: 'READY',
              claimToken: null,
            })
            .returning();

          if (!inserted) {
            throw new Error('Failed to insert world row');
          }

          await tx.insert(schema.snapshots).values({
            worldId: input.id,
            version: 0,
            schemaVersion: input.schemaVersion,
            stateJson: input.initialStateJson,
            stateHash: input.initialStateHash,
          });

          return mapWorldRow(inserted);
        });
      } catch (error) {
        if (getPgErrorCode(error) === '23505') {
          throw new PersistenceConflictError('DUPLICATE_ID', `World "${input.id}" already exists`);
        }
        throw error;
      }
    });
  }

  public async getWorld(worldId: WorldId): Promise<WorldRecord | null> {
    return this.serialize(async () => {
      const [row] = await this.db.select().from(schema.worlds).where(eq(schema.worlds.id, worldId));
      return row ? mapWorldRow(row) : null;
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

  public async commitChunk(input: CommitChunkInput): Promise<WorldRecord> {
    // Validate double-entry ledger balance before starting the database transaction.
    if (input.ledgerEntries && input.ledgerEntries.length > 0) {
      const txTotals = new Map<string, { debit: bigint; credit: bigint }>();
      for (const entry of input.ledgerEntries) {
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

    return this.serialize(async () => {
      return this.db.transaction(async (tx) => {
        const nextWorldStatus: WorldStatus = input.jobStatus === 'FAILED' ? 'FAILED' : 'READY';
        const [updatedWorld] = await tx
          .update(schema.worlds)
          .set({
            currentVersion: input.newVersion,
            simMinute: input.simMinute,
            eventCursor: input.eventCursor,
            status: nextWorldStatus,
            claimToken: null,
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
          await tx.insert(schema.events).values(
            input.events.map((ev) => ({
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

        if (input.ledgerEntries && input.ledgerEntries.length > 0) {
          await tx.insert(schema.ledgerEntries).values(
            input.ledgerEntries.map((entry) => ({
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
              stage: input.jobStatus === 'SUCCEEDED' ? 'COMMITTED' : 'FAILED',
              committedVersion: input.jobStatus === 'SUCCEEDED' ? input.newVersion : null,
              error: input.jobError ?? null,
              updatedAt: new Date(),
            })
            .where(and(eq(schema.jobs.id, input.jobId), eq(schema.jobs.worldId, input.worldId)));
        }

        return mapWorldRow(updatedWorld);
      });
    });
  }
}
