import fsp from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import {
  CommandBatchSchema,
  CompletedWeekReplaySnapshotSchema,
  asAirportId,
  asSaveId,
  asSimMinute,
  asWorldId,
  compareCodepoint,
  type AirportId,
  type CommandBatch,
  type CompletedWeekReplaySnapshot,
  type SaveId,
  type SaveSlotKind,
  type SimMinute,
  type WorldId,
} from '@airline-tycoon/shared';
import type { Persistence } from '@airline-tycoon/database';
import {
  RULES_VERSION,
  STATE_SCHEMA_VERSION,
  computeWorldStateHash,
  deserializeWorldStateFromJson,
  serializeCanonicalWorldState,
  sha256Bytes,
  type WorldState,
} from '@airline-tycoon/simulation';

const gzipAsync = promisify(zlib.gzip);
const gunzipAsync = promisify(zlib.gunzip);

export const SHADOW_VAULT_WORLD_FORMAT = 'airline-tycoon-vault-world' as const;
export const SHADOW_VAULT_SAVE_FORMAT = 'airline-tycoon-vault-save' as const;
export const SHADOW_VAULT_VERSION = 1 as const;
export const SHADOW_VAULT_GZIP_LEVEL = 1 as const;

const SAFE_VAULT_ID_REGEX = /^[A-Za-z0-9._-]+$/;
const WINDOWS_RESERVED_DEVICE_REGEX = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\..*)?$/i;
const SHA256_HEX_REGEX = /^[a-f0-9]{64}$/;

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });
const ENVELOPE_CLOSING_BRACE = UTF8_ENCODER.encode('}');

export interface SaveEnvelopePendingPlan {
  readonly batch: CommandBatch;
  readonly queueOrder: number;
  readonly planRevision: number;
  readonly idempotencyKey: string | null;
  readonly label: string | null;
}

export interface WriteWorldVaultSnapshotInput {
  readonly worldId: WorldId;
  readonly version: number;
  readonly stateHash: string;
  readonly planQueueRevision?: number;
  readonly pendingPlans?: readonly SaveEnvelopePendingPlan[];
  readonly lastWeekReplay?: CompletedWeekReplaySnapshot | null;
  /**
   * Already-serialized canonical UTF-8 bytes of `WorldState` (produced during `stateHash` computation).
   * Compressed directly off the main thread without re-running `JSON.stringify` on `WorldState`.
   */
  readonly canonicalStateBytes: Uint8Array;
}

export interface VerifiedWorldVaultSnapshot {
  readonly worldId: WorldId;
  readonly source: 'latest' | 'prev';
  readonly fellBackFromCorruptLatest: boolean;
  readonly version: number;
  readonly planQueueRevision: number;
  readonly pendingPlans: readonly SaveEnvelopePendingPlan[];
  readonly lastWeekReplay: CompletedWeekReplaySnapshot | null;
  readonly stateHash: string;
  readonly stateJson: Record<string, unknown>;
  readonly state: WorldState;
}

export interface SaveBlobWriteReceipt {
  readonly saveId: string;
  readonly uncompressedBytes: number;
  readonly compressedBytes: number;
}

export interface SaveEnvelopeWeeklyReport {
  readonly week: number;
  readonly airlineId: string;
  readonly metricsJson: Record<string, unknown>;
}

export interface WriteWorldSaveEnvelopeInput {
  readonly saveId: SaveId;
  readonly worldId: WorldId;
  readonly slotKind: SaveSlotKind;
  readonly name: string;
  readonly airlineName: string;
  readonly operatingBaseIds?: readonly AirportId[];
  readonly simMinute: SimMinute;
  readonly weekNumber: number;
  readonly cashCents: bigint;
  readonly fleetCount: number;
  readonly routeCount: number;
  readonly stateVersion: number;
  readonly planQueueRevision?: number;
  readonly stateHash: string;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
  readonly canonicalStateBytes: Uint8Array;
  readonly weeklyReports?: readonly SaveEnvelopeWeeklyReport[];
  readonly pendingPlans?: readonly SaveEnvelopePendingPlan[];
  readonly lastWeekReplay?: CompletedWeekReplaySnapshot | null;
}

export interface VerifiedWorldSaveEnvelope {
  readonly saveId: SaveId;
  readonly worldId: WorldId;
  readonly slotKind: SaveSlotKind;
  readonly name: string;
  readonly airlineName: string;
  readonly operatingBaseIds?: readonly AirportId[];
  readonly simMinute: SimMinute;
  readonly weekNumber: number;
  readonly cashCents: bigint;
  readonly fleetCount: number;
  readonly routeCount: number;
  readonly stateVersion: number;
  readonly planQueueRevision: number;
  readonly stateHash: string;
  readonly compressedByteLength: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly stateJson: Record<string, unknown>;
  readonly state: WorldState;
  readonly canonicalStateBytes: Uint8Array;
  readonly weeklyReports: readonly SaveEnvelopeWeeklyReport[];
  readonly pendingPlans: readonly SaveEnvelopePendingPlan[];
  readonly lastWeekReplay: CompletedWeekReplaySnapshot | null;
}

export interface ShadowVault {
  readonly vaultDir: string | null;
  init(): Promise<void>;
  hasWorldSnapshot(worldId: WorldId): Promise<boolean>;
  writeWorldSnapshot(input: WriteWorldVaultSnapshotInput): Promise<void>;
  readVerifiedWorldSnapshot(worldId: WorldId): Promise<VerifiedWorldVaultSnapshot | null>;
  listWorldIds(): Promise<readonly WorldId[]>;
  writeSaveBlob(saveId: string, jsonPayload: Uint8Array | string): Promise<SaveBlobWriteReceipt>;
  readSaveBlob(saveId: string): Promise<Uint8Array | null>;
  writeWorldSaveEnvelope(input: WriteWorldSaveEnvelopeInput): Promise<SaveBlobWriteReceipt>;
  readVerifiedWorldSaveEnvelope(saveId: SaveId): Promise<VerifiedWorldSaveEnvelope | null>;
  deleteSaveBlob(saveId: string): Promise<boolean>;
  listSaveBlobs(): Promise<readonly string[]>;
  flush(): Promise<void>;
}

export function resolveShadowVaultDir(rawDataDir: string): string {
  return `${path.resolve(rawDataDir)}-vault`;
}

export function assertSafeVaultIdentifier(id: string, label: string): void {
  if (
    id.length === 0 ||
    id.length > 160 ||
    id === '.' ||
    id === '..' ||
    id.endsWith('.') ||
    id.endsWith(' ') ||
    !SAFE_VAULT_ID_REGEX.test(id) ||
    WINDOWS_RESERVED_DEVICE_REGEX.test(id)
  ) {
    throw new RangeError(`Unsafe ${label} "${id}" for filesystem shadow vault`);
  }
}

/**
 * Compresses one or more UTF-8 `Uint8Array` chunks asynchronously on libuv's C++ `zlib` threadpool
 * at `level: 1` (~300-400 MB/s) without copying/concatenating large multi-megabyte world buffers
 * on the Fastify main thread.
 */
async function compressGzipChunksAsync(chunks: readonly Uint8Array[]): Promise<Buffer> {
  if (chunks.length === 1) {
    const single = chunks[0];
    if (single) {
      return gzipAsync(single, { level: SHADOW_VAULT_GZIP_LEVEL });
    }
  }

  return new Promise<Buffer>((resolve, reject) => {
    const gz = zlib.createGzip({
      level: SHADOW_VAULT_GZIP_LEVEL,
      chunkSize: 256 * 1024,
    });
    const outChunks: Buffer[] = [];
    gz.on('data', (chunk: Buffer) => {
      outChunks.push(chunk);
    });
    gz.on('error', reject);
    gz.on('end', () => {
      resolve(Buffer.concat(outChunks));
    });

    for (let i = 0; i < chunks.length - 1; i += 1) {
      const part = chunks[i];
      if (part && part.byteLength > 0) {
        gz.write(part);
      }
    }
    const last = chunks[chunks.length - 1];
    if (last && last.byteLength > 0) {
      gz.end(last);
    } else {
      gz.end();
    }
  });
}

function buildWorldEnvelopePrefixBytes(input: {
  readonly worldId: WorldId;
  readonly version: number;
  readonly stateHash: string;
  readonly planQueueRevision?: number;
  readonly pendingPlans?: readonly SaveEnvelopePendingPlan[];
  readonly lastWeekReplay?: CompletedWeekReplaySnapshot | null;
}): Uint8Array {
  if (!SHA256_HEX_REGEX.test(input.stateHash)) {
    throw new RangeError(`Invalid SHA-256 stateHash "${input.stateHash}" for vault snapshot`);
  }
  const queueRevPart =
    input.planQueueRevision !== undefined && input.planQueueRevision > 0
      ? `,"planQueueRevision":${String(input.planQueueRevision)}`
      : '';
  const pendingPart =
    input.pendingPlans && input.pendingPlans.length > 0
      ? `,"pendingPlans":${JSON.stringify(input.pendingPlans)}`
      : '';
  const replayPart =
    input.lastWeekReplay !== undefined && input.lastWeekReplay !== null
      ? `,"lastWeekReplay":${JSON.stringify(input.lastWeekReplay)}`
      : '';
  const prefix =
    `{"format":${JSON.stringify(SHADOW_VAULT_WORLD_FORMAT)}` +
    `,"vaultVersion":${String(SHADOW_VAULT_VERSION)}` +
    `,"worldId":${JSON.stringify(input.worldId)}` +
    `,"version":${String(input.version)}` +
    `,"stateHash":${JSON.stringify(input.stateHash)}` +
    queueRevPart +
    pendingPart +
    replayPart +
    `,"state":`;
  return UTF8_ENCODER.encode(prefix);
}

function buildWorldSaveEnvelopePrefixBytes(input: WriteWorldSaveEnvelopeInput): Uint8Array {
  if (!SHA256_HEX_REGEX.test(input.stateHash)) {
    throw new RangeError(`Invalid SHA-256 stateHash "${input.stateHash}" for vault save`);
  }
  const basesPart =
    input.operatingBaseIds && input.operatingBaseIds.length > 0
      ? `,"operatingBaseIds":${JSON.stringify(input.operatingBaseIds)}`
      : '';
  const queueRevPart =
    input.planQueueRevision !== undefined && input.planQueueRevision > 0
      ? `,"planQueueRevision":${String(input.planQueueRevision)}`
      : '';
  const reportsPart =
    input.weeklyReports && input.weeklyReports.length > 0
      ? `,"weeklyReports":${JSON.stringify(input.weeklyReports)}`
      : '';
  const pendingPart =
    input.pendingPlans && input.pendingPlans.length > 0
      ? `,"pendingPlans":${JSON.stringify(input.pendingPlans)}`
      : '';
  const replayPart =
    input.lastWeekReplay !== undefined && input.lastWeekReplay !== null
      ? `,"lastWeekReplay":${JSON.stringify(input.lastWeekReplay)}`
      : '';
  const prefix =
    `{"format":${JSON.stringify(SHADOW_VAULT_SAVE_FORMAT)}` +
    `,"vaultVersion":${String(SHADOW_VAULT_VERSION)}` +
    `,"saveId":${JSON.stringify(input.saveId)}` +
    `,"worldId":${JSON.stringify(input.worldId)}` +
    `,"slotKind":${JSON.stringify(input.slotKind)}` +
    `,"name":${JSON.stringify(input.name)}` +
    `,"airlineName":${JSON.stringify(input.airlineName)}` +
    basesPart +
    `,"simMinute":${String(Number(input.simMinute))}` +
    `,"weekNumber":${String(input.weekNumber)}` +
    `,"cashCents":${JSON.stringify(input.cashCents.toString(10))}` +
    `,"fleetCount":${String(input.fleetCount)}` +
    `,"routeCount":${String(input.routeCount)}` +
    `,"stateVersion":${String(input.stateVersion)}` +
    queueRevPart +
    `,"stateHash":${JSON.stringify(input.stateHash)}` +
    `,"createdAtIso":${JSON.stringify(input.createdAtIso)}` +
    `,"updatedAtIso":${JSON.stringify(input.updatedAtIso)}` +
    reportsPart +
    pendingPart +
    replayPart +
    `,"state":`;
  return UTF8_ENCODER.encode(prefix);
}

function parseEnvelopePendingPlans(raw: unknown): readonly SaveEnvelopePendingPlan[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const plans: SaveEnvelopePendingPlan[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      continue;
    }
    const rec = item as Record<string, unknown>;
    const parsedBatch = CommandBatchSchema.safeParse(rec.batch);
    if (!parsedBatch.success) {
      continue;
    }
    const queueOrder =
      typeof rec.queueOrder === 'number' &&
      Number.isSafeInteger(rec.queueOrder) &&
      rec.queueOrder >= 0
        ? rec.queueOrder
        : plans.length;
    const planRevision =
      typeof rec.planRevision === 'number' &&
      Number.isSafeInteger(rec.planRevision) &&
      rec.planRevision >= 1
        ? rec.planRevision
        : 1;
    plans.push({
      batch: parsedBatch.data,
      queueOrder,
      planRevision,
      idempotencyKey: typeof rec.idempotencyKey === 'string' ? rec.idempotencyKey : null,
      label: typeof rec.label === 'string' ? rec.label : null,
    });
  }
  return plans.sort((a, b) =>
    a.queueOrder !== b.queueOrder
      ? a.queueOrder - b.queueOrder
      : compareCodepoint(a.batch.id, b.batch.id),
  );
}

function parseEnvelopeLastWeekReplay(raw: unknown): CompletedWeekReplaySnapshot | null {
  if (raw === undefined || raw === null) {
    return null;
  }
  const parsed = CompletedWeekReplaySnapshotSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

function parseEnvelopeWeeklyReports(raw: unknown): readonly SaveEnvelopeWeeklyReport[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const reports: SaveEnvelopeWeeklyReport[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      continue;
    }
    const rec = item as Record<string, unknown>;
    if (
      typeof rec.week === 'number' &&
      Number.isInteger(rec.week) &&
      rec.week >= 0 &&
      typeof rec.airlineId === 'string' &&
      rec.airlineId.length > 0 &&
      typeof rec.metricsJson === 'object' &&
      rec.metricsJson !== null &&
      !Array.isArray(rec.metricsJson)
    ) {
      reports.push({
        week: rec.week,
        airlineId: rec.airlineId,
        metricsJson: rec.metricsJson as Record<string, unknown>,
      });
    }
  }
  return reports;
}

async function decodeAndVerifyWorldSaveGzipBytes(
  expectedSaveId: SaveId,
  compressedBytes: Uint8Array,
): Promise<VerifiedWorldSaveEnvelope> {
  const decompressed = await gunzipAsync(compressedBytes);
  const jsonText = UTF8_DECODER.decode(decompressed);
  const parsed: unknown = JSON.parse(jsonText);

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('Vault save envelope JSON must be an object');
  }
  const record = parsed as Record<string, unknown>;
  if (
    record.format !== SHADOW_VAULT_SAVE_FORMAT ||
    record.vaultVersion !== SHADOW_VAULT_VERSION
  ) {
    throw new Error('Unrecognized vault save envelope format');
  }
  if (typeof record.saveId !== 'string' || record.saveId !== expectedSaveId) {
    throw new Error(`Vault saveId mismatch: expected "${expectedSaveId}"`);
  }
  if (typeof record.worldId !== 'string' || record.worldId.length === 0) {
    throw new Error('Missing worldId in vault save envelope');
  }
  if (record.slotKind !== 'manual' && record.slotKind !== 'autosave') {
    throw new Error(`Invalid slotKind "${String(record.slotKind)}" in vault save envelope`);
  }
  if (typeof record.name !== 'string' || record.name.length === 0) {
    throw new Error('Missing save name in vault save envelope');
  }
  if (typeof record.airlineName !== 'string' || record.airlineName.length === 0) {
    throw new Error('Missing airlineName in vault save envelope');
  }
  if (
    typeof record.simMinute !== 'number' ||
    !Number.isSafeInteger(record.simMinute) ||
    record.simMinute < 0 ||
    typeof record.weekNumber !== 'number' ||
    !Number.isSafeInteger(record.weekNumber) ||
    record.weekNumber < 0 ||
    typeof record.fleetCount !== 'number' ||
    !Number.isSafeInteger(record.fleetCount) ||
    record.fleetCount < 0 ||
    typeof record.routeCount !== 'number' ||
    !Number.isSafeInteger(record.routeCount) ||
    record.routeCount < 0 ||
    typeof record.stateVersion !== 'number' ||
    !Number.isSafeInteger(record.stateVersion) ||
    record.stateVersion < 0
  ) {
    throw new Error('Invalid numeric metadata in vault save envelope');
  }
  if (typeof record.cashCents !== 'string' || !/^-?[0-9]+$/.test(record.cashCents)) {
    throw new Error('Invalid decimal cashCents in vault save envelope');
  }
  if (typeof record.stateHash !== 'string' || !SHA256_HEX_REGEX.test(record.stateHash)) {
    throw new Error('Invalid stateHash in vault save envelope');
  }
  if (
    typeof record.state !== 'object' ||
    record.state === null ||
    Array.isArray(record.state)
  ) {
    throw new Error('Missing state object in vault save envelope');
  }

  const createdAt =
    typeof record.createdAtIso === 'string' && !Number.isNaN(Date.parse(record.createdAtIso))
      ? new Date(record.createdAtIso)
      : new Date();
  const updatedAt =
    typeof record.updatedAtIso === 'string' && !Number.isNaN(Date.parse(record.updatedAtIso))
      ? new Date(record.updatedAtIso)
      : createdAt;

  const stateObj = record.state as Record<string, unknown>;
  const state = deserializeWorldStateFromJson(stateObj);
  const worldId = asWorldId(record.worldId);
  if (state.worldId !== worldId) {
    throw new Error(
      `Vault save worldId mismatch: header="${worldId}", state="${state.worldId}"`,
    );
  }
  if (state.currentVersion !== record.stateVersion) {
    throw new Error(
      `Vault save stateVersion mismatch: header=${String(record.stateVersion)}, state=${String(state.currentVersion)}`,
    );
  }
  if (state.schemaVersion !== STATE_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported vault save schemaVersion ${String(state.schemaVersion)} (expected ${String(STATE_SCHEMA_VERSION)})`,
    );
  }
  if (state.rulesVersion !== RULES_VERSION) {
    throw new Error(
      `Incompatible vault save rulesVersion "${state.rulesVersion}" (expected "${RULES_VERSION}")`,
    );
  }

  const canonicalJson = serializeCanonicalWorldState(state);
  const canonicalStateBytes = UTF8_ENCODER.encode(canonicalJson);
  const computedHash = sha256Bytes(canonicalStateBytes);
  if (computedHash !== record.stateHash) {
    throw new Error(
      `Vault save SHA-256 mismatch on "${expectedSaveId}": expected ${record.stateHash}, computed ${computedHash}`,
    );
  }

  const operatingBaseIds = Array.isArray(record.operatingBaseIds)
    ? record.operatingBaseIds
        .filter((v): v is string => typeof v === 'string' && v.length > 0)
        .map((id) => asAirportId(id))
    : undefined;
  const pendingPlans = parseEnvelopePendingPlans(record.pendingPlans);
  const planQueueRevision =
    typeof record.planQueueRevision === 'number' &&
    Number.isSafeInteger(record.planQueueRevision) &&
    record.planQueueRevision >= 0
      ? record.planQueueRevision
      : pendingPlans.length;

  return {
    saveId: asSaveId(record.saveId),
    worldId,
    slotKind: record.slotKind,
    name: record.name,
    airlineName: record.airlineName,
    ...(operatingBaseIds !== undefined ? { operatingBaseIds } : {}),
    simMinute: asSimMinute(record.simMinute),
    weekNumber: record.weekNumber,
    cashCents: BigInt(record.cashCents),
    fleetCount: record.fleetCount,
    routeCount: record.routeCount,
    stateVersion: record.stateVersion,
    planQueueRevision,
    stateHash: computedHash,
    compressedByteLength: compressedBytes.byteLength,
    createdAt,
    updatedAt,
    stateJson: stateObj,
    state,
    canonicalStateBytes,
    weeklyReports: parseEnvelopeWeeklyReports(record.weeklyReports),
    pendingPlans,
    lastWeekReplay: parseEnvelopeLastWeekReplay(record.lastWeekReplay),
  };
}

async function decodeAndVerifyWorldGzipBytes(
  expectedWorldId: WorldId,
  compressedBytes: Uint8Array,
): Promise<{
  readonly version: number;
  readonly planQueueRevision: number;
  readonly pendingPlans: readonly SaveEnvelopePendingPlan[];
  readonly lastWeekReplay: CompletedWeekReplaySnapshot | null;
  readonly stateHash: string;
  readonly stateJson: Record<string, unknown>;
  readonly state: WorldState;
}> {
  const decompressed = await gunzipAsync(compressedBytes);
  const jsonText = UTF8_DECODER.decode(decompressed);
  const parsed: unknown = JSON.parse(jsonText);

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('Vault world snapshot JSON must be an object');
  }
  const record = parsed as Record<string, unknown>;

  let expectedHash: string;
  let stateObj: Record<string, unknown>;

  if (record.format === SHADOW_VAULT_WORLD_FORMAT) {
    if (record.vaultVersion !== SHADOW_VAULT_VERSION) {
      throw new Error(`Unsupported vaultVersion "${String(record.vaultVersion)}"`);
    }
    if (typeof record.stateHash !== 'string' || !SHA256_HEX_REGEX.test(record.stateHash)) {
      throw new Error('Missing or invalid stateHash in vault world envelope');
    }
    if (
      typeof record.state !== 'object' ||
      record.state === null ||
      Array.isArray(record.state)
    ) {
      throw new Error('Missing state object in vault world envelope');
    }
    expectedHash = record.stateHash;
    stateObj = record.state as Record<string, unknown>;
  } else {
    throw new Error('Unrecognized vault world envelope format');
  }

  const state = deserializeWorldStateFromJson(stateObj);
  if (state.worldId !== expectedWorldId) {
    throw new Error(
      `Vault worldId mismatch: expected "${expectedWorldId}", decoded "${state.worldId}"`,
    );
  }
  if (state.schemaVersion !== STATE_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported vault state schemaVersion ${String(state.schemaVersion)} (expected ${String(STATE_SCHEMA_VERSION)})`,
    );
  }
  if (state.rulesVersion !== RULES_VERSION) {
    throw new Error(
      `Incompatible vault state rulesVersion "${state.rulesVersion}" (expected "${RULES_VERSION}")`,
    );
  }

  const computedHash = computeWorldStateHash(state);
  if (computedHash !== expectedHash) {
    throw new Error(
      `Vault SHA-256 mismatch on world "${expectedWorldId}": expected ${expectedHash}, computed ${computedHash}`,
    );
  }

  const pendingPlans = parseEnvelopePendingPlans(record.pendingPlans);
  const planQueueRevision =
    typeof record.planQueueRevision === 'number' &&
    Number.isSafeInteger(record.planQueueRevision) &&
    record.planQueueRevision >= 0
      ? record.planQueueRevision
      : pendingPlans.length;

  return {
    version: state.currentVersion,
    planQueueRevision,
    pendingPlans,
    lastWeekReplay: parseEnvelopeLastWeekReplay(record.lastWeekReplay),
    stateHash: computedHash,
    stateJson: stateObj,
    state,
  };
}

async function renameAsyncWithWindowsRetry(srcPath: string, destPath: string): Promise<void> {
  const maxAttempts = 5;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await fsp.rename(srcPath, destPath);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      const transient = code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
      if (!transient || attempt === maxAttempts) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, 20 * attempt));
    }
  }
}

async function writeFullFileHandleAndSync(tmpPath: string, payload: Uint8Array): Promise<void> {
  const handle = await fsp.open(tmpPath, 'w');
  try {
    let offset = 0;
    while (offset < payload.byteLength) {
      const { bytesWritten } = await handle.write(
        payload,
        offset,
        payload.byteLength - offset,
      );
      if (bytesWritten <= 0) {
        throw new Error(`Short write (0 bytes) while flushing "${tmpPath}"`);
      }
      offset += bytesWritten;
    }
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * Power-loss atomic disk `.json.gz` shadow vault rooted at `<dataDir>-vault/`.
 * Layout:
 * - `worlds/<worldId>.latest.json.gz` and `worlds/<worldId>.prev.json.gz`
 * - `saves/<saveId>.json.gz`
 */
export class DiskShadowVault implements ShadowVault {
  public readonly vaultDir: string;
  private readonly worldsDir: string;
  private readonly savesDir: string;
  private initPromise: Promise<void> | null = null;
  private readonly keyQueues = new Map<string, Promise<unknown>>();
  private readonly activeOps = new Set<Promise<unknown>>();

  public constructor(rawVaultDir: string) {
    this.vaultDir = path.resolve(rawVaultDir);
    this.worldsDir = path.join(this.vaultDir, 'worlds');
    this.savesDir = path.join(this.vaultDir, 'saves');
  }

  public init(): Promise<void> {
    if (this.initPromise !== null) {
      return this.initPromise;
    }
    const p = this.trackOp(this.performInit());
    this.initPromise = p;
    return p;
  }

  private async performInit(): Promise<void> {
    await fsp.mkdir(this.worldsDir, { recursive: true });
    await fsp.mkdir(this.savesDir, { recursive: true });
    await Promise.all([
      this.sweepOrphanedTmpFiles(this.worldsDir),
      this.sweepOrphanedTmpFiles(this.savesDir),
    ]);
  }

  private async sweepOrphanedTmpFiles(dir: string): Promise<void> {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith('.tmp')) {
        try {
          await fsp.unlink(path.join(dir, entry.name));
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
            throw err;
          }
        }
      }
    }
  }

  private trackOp<T>(promise: Promise<T>): Promise<T> {
    this.activeOps.add(promise);
    return promise.finally(() => {
      this.activeOps.delete(promise);
    });
  }

  private enqueueKeyOp<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.keyQueues.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const settled = next.then(
      () => undefined,
      () => undefined,
    );
    this.keyQueues.set(key, settled);
    void settled.finally(() => {
      if (this.keyQueues.get(key) === settled) {
        this.keyQueues.delete(key);
      }
    });
    return this.trackOp(next);
  }

  private resolveWorldPaths(worldId: WorldId): {
    readonly latestPath: string;
    readonly prevPath: string;
    readonly tmpPath: string;
  } {
    assertSafeVaultIdentifier(worldId, 'worldId');
    const latestPath = path.resolve(this.worldsDir, `${worldId}.latest.json.gz`);
    const prevPath = path.resolve(this.worldsDir, `${worldId}.prev.json.gz`);
    const tmpPath = `${latestPath}.tmp`;
    if (path.dirname(latestPath) !== this.worldsDir || path.dirname(prevPath) !== this.worldsDir) {
      throw new RangeError(`Resolved vault path escaped worlds directory for "${worldId}"`);
    }
    return { latestPath, prevPath, tmpPath };
  }

  private resolveSavePaths(saveId: string): {
    readonly targetPath: string;
    readonly tmpPath: string;
  } {
    assertSafeVaultIdentifier(saveId, 'saveId');
    const targetPath = path.resolve(this.savesDir, `${saveId}.json.gz`);
    const tmpPath = `${targetPath}.tmp`;
    if (path.dirname(targetPath) !== this.savesDir) {
      throw new RangeError(`Resolved vault path escaped saves directory for "${saveId}"`);
    }
    return { targetPath, tmpPath };
  }

  public async hasWorldSnapshot(worldId: WorldId): Promise<boolean> {
    await this.init();
    const { latestPath, prevPath } = this.resolveWorldPaths(worldId);
    for (const candidate of [latestPath, prevPath]) {
      try {
        await fsp.access(candidate);
        return true;
      } catch {
        // Check fallback candidate.
      }
    }
    return false;
  }

  public async writeWorldSnapshot(input: WriteWorldVaultSnapshotInput): Promise<void> {
    await this.init();
    const { latestPath, prevPath, tmpPath } = this.resolveWorldPaths(input.worldId);
    const prefixBytes = buildWorldEnvelopePrefixBytes({
      worldId: input.worldId,
      version: input.version,
      stateHash: input.stateHash,
      ...(input.planQueueRevision !== undefined
        ? { planQueueRevision: input.planQueueRevision }
        : {}),
      ...(input.pendingPlans !== undefined ? { pendingPlans: input.pendingPlans } : {}),
      ...(input.lastWeekReplay !== undefined ? { lastWeekReplay: input.lastWeekReplay } : {}),
    });

    return this.enqueueKeyOp(`world:${input.worldId}`, async () => {
      const compressed = await compressGzipChunksAsync([
        prefixBytes,
        input.canonicalStateBytes,
        ENVELOPE_CLOSING_BRACE,
      ]);

      // Power-loss atomic protocol:
      // 1. write <target>.tmp -> 2. await handle.sync() -> 3. await handle.close()
      await writeFullFileHandleAndSync(tmpPath, compressed);

      // 4. rotate existing .latest.json.gz -> .prev.json.gz
      try {
        await renameAsyncWithWindowsRetry(latestPath, prevPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw err;
        }
      }

      // 5. await fs.rename(<target>.tmp, <target>)
      await renameAsyncWithWindowsRetry(tmpPath, latestPath);
    });
  }

  public async readVerifiedWorldSnapshot(
    worldId: WorldId,
  ): Promise<VerifiedWorldVaultSnapshot | null> {
    await this.init();
    const { latestPath, prevPath } = this.resolveWorldPaths(worldId);

    let latestExisted = false;
    try {
      const latestCompressed = await fsp.readFile(latestPath);
      latestExisted = true;
      const verified = await decodeAndVerifyWorldGzipBytes(worldId, latestCompressed);
      return {
        worldId,
        source: 'latest',
        fellBackFromCorruptLatest: false,
        ...verified,
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        latestExisted = true;
      }
    }

    try {
      const prevCompressed = await fsp.readFile(prevPath);
      const verified = await decodeAndVerifyWorldGzipBytes(worldId, prevCompressed);
      return {
        worldId,
        source: 'prev',
        fellBackFromCorruptLatest: latestExisted,
        ...verified,
      };
    } catch {
      return null;
    }
  }

  public async listWorldIds(): Promise<readonly WorldId[]> {
    await this.init();
    const entries = await fsp.readdir(this.worldsDir, { withFileTypes: true });
    const ids = new Set<string>();
    const latestSuffix = '.latest.json.gz';
    const prevSuffix = '.prev.json.gz';

    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (entry.name.endsWith(latestSuffix)) {
        const rawId = entry.name.slice(0, -latestSuffix.length);
        if (rawId.length > 0) ids.add(rawId);
      } else if (entry.name.endsWith(prevSuffix)) {
        const rawId = entry.name.slice(0, -prevSuffix.length);
        if (rawId.length > 0) ids.add(rawId);
      }
    }

    return [...ids].sort(compareCodepoint).map((id) => asWorldId(id));
  }

  public async writeSaveBlob(
    saveId: string,
    jsonPayload: Uint8Array | string,
  ): Promise<SaveBlobWriteReceipt> {
    await this.init();
    const { targetPath, tmpPath } = this.resolveSavePaths(saveId);
    const rawBytes =
      typeof jsonPayload === 'string' ? UTF8_ENCODER.encode(jsonPayload) : jsonPayload;

    return this.enqueueKeyOp(`save:${saveId}`, async () => {
      const compressed = await compressGzipChunksAsync([rawBytes]);
      await writeFullFileHandleAndSync(tmpPath, compressed);
      await renameAsyncWithWindowsRetry(tmpPath, targetPath);
      return {
        saveId,
        uncompressedBytes: rawBytes.byteLength,
        compressedBytes: compressed.byteLength,
      };
    });
  }

  public async readSaveBlob(saveId: string): Promise<Uint8Array | null> {
    await this.init();
    const { targetPath } = this.resolveSavePaths(saveId);
    let compressed: Buffer;
    try {
      compressed = await fsp.readFile(targetPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return null;
      }
      throw err;
    }
    return gunzipAsync(compressed);
  }

  public async writeWorldSaveEnvelope(
    input: WriteWorldSaveEnvelopeInput,
  ): Promise<SaveBlobWriteReceipt> {
    await this.init();
    const { targetPath, tmpPath } = this.resolveSavePaths(input.saveId);
    const prefixBytes = buildWorldSaveEnvelopePrefixBytes(input);
    const uncompressedBytes =
      prefixBytes.byteLength +
      input.canonicalStateBytes.byteLength +
      ENVELOPE_CLOSING_BRACE.byteLength;

    return this.enqueueKeyOp(`save:${input.saveId}`, async () => {
      const compressed = await compressGzipChunksAsync([
        prefixBytes,
        input.canonicalStateBytes,
        ENVELOPE_CLOSING_BRACE,
      ]);
      await writeFullFileHandleAndSync(tmpPath, compressed);
      await renameAsyncWithWindowsRetry(tmpPath, targetPath);
      return {
        saveId: input.saveId,
        uncompressedBytes,
        compressedBytes: compressed.byteLength,
      };
    });
  }

  public async readVerifiedWorldSaveEnvelope(
    saveId: SaveId,
  ): Promise<VerifiedWorldSaveEnvelope | null> {
    await this.init();
    const { targetPath } = this.resolveSavePaths(saveId);
    let compressed: Buffer;
    try {
      compressed = await fsp.readFile(targetPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return null;
      }
      throw err;
    }
    try {
      return await decodeAndVerifyWorldSaveGzipBytes(saveId, compressed);
    } catch {
      return null;
    }
  }

  public async deleteSaveBlob(saveId: string): Promise<boolean> {
    await this.init();
    const { targetPath, tmpPath } = this.resolveSavePaths(saveId);
    return this.enqueueKeyOp(`save:${saveId}`, async () => {
      try {
        await fsp.unlink(tmpPath);
      } catch {
        // Ignore absent tmp file.
      }
      try {
        await fsp.unlink(targetPath);
        return true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          return false;
        }
        throw err;
      }
    });
  }

  public async listSaveBlobs(): Promise<readonly string[]> {
    await this.init();
    const entries = await fsp.readdir(this.savesDir, { withFileTypes: true });
    const suffix = '.json.gz';
    const saveIds: string[] = [];
    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith(suffix)) {
        const rawId = entry.name.slice(0, -suffix.length);
        if (rawId.length > 0) {
          saveIds.push(rawId);
        }
      }
    }
    return saveIds.sort(compareCodepoint);
  }

  public async flush(): Promise<void> {
    while (this.activeOps.size > 0) {
      await Promise.allSettled([...this.activeOps]);
    }
  }
}

/**
 * In-memory `.json.gz` vault adapter for pure `pglite-memory` tests:
 * exercises the exact same async `node:zlib` `gzip` (`level: 1`), `gunzip`,
 * `.latest` -> `.prev` rotation, and SHA-256 verification without touching disk.
 */
export class InMemoryShadowVault implements ShadowVault {
  public readonly vaultDir: string | null = null;
  private readonly latestWorlds = new Map<WorldId, Buffer>();
  private readonly prevWorlds = new Map<WorldId, Buffer>();
  private readonly saves = new Map<string, Buffer>();
  private readonly activeOps = new Set<Promise<unknown>>();

  private trackOp<T>(promise: Promise<T>): Promise<T> {
    this.activeOps.add(promise);
    return promise.finally(() => {
      this.activeOps.delete(promise);
    });
  }

  public init(): Promise<void> {
    return Promise.resolve();
  }

  public hasWorldSnapshot(worldId: WorldId): Promise<boolean> {
    assertSafeVaultIdentifier(worldId, 'worldId');
    return Promise.resolve(this.latestWorlds.has(worldId) || this.prevWorlds.has(worldId));
  }

  public writeWorldSnapshot(input: WriteWorldVaultSnapshotInput): Promise<void> {
    assertSafeVaultIdentifier(input.worldId, 'worldId');
    const prefixBytes = buildWorldEnvelopePrefixBytes({
      worldId: input.worldId,
      version: input.version,
      stateHash: input.stateHash,
      ...(input.planQueueRevision !== undefined
        ? { planQueueRevision: input.planQueueRevision }
        : {}),
      ...(input.pendingPlans !== undefined ? { pendingPlans: input.pendingPlans } : {}),
      ...(input.lastWeekReplay !== undefined ? { lastWeekReplay: input.lastWeekReplay } : {}),
    });
    return this.trackOp(
      (async () => {
        const compressed = await compressGzipChunksAsync([
          prefixBytes,
          input.canonicalStateBytes,
          ENVELOPE_CLOSING_BRACE,
        ]);
        const existingLatest = this.latestWorlds.get(input.worldId);
        if (existingLatest) {
          this.prevWorlds.set(input.worldId, existingLatest);
        }
        this.latestWorlds.set(input.worldId, compressed);
      })(),
    );
  }

  public async readVerifiedWorldSnapshot(
    worldId: WorldId,
  ): Promise<VerifiedWorldVaultSnapshot | null> {
    assertSafeVaultIdentifier(worldId, 'worldId');
    const latestBuf = this.latestWorlds.get(worldId);
    if (latestBuf) {
      try {
        const verified = await decodeAndVerifyWorldGzipBytes(worldId, latestBuf);
        return {
          worldId,
          source: 'latest',
          fellBackFromCorruptLatest: false,
          ...verified,
        };
      } catch {
        // Fall through to .prev snapshot.
      }
    }

    const prevBuf = this.prevWorlds.get(worldId);
    if (!prevBuf) {
      return null;
    }
    try {
      const verified = await decodeAndVerifyWorldGzipBytes(worldId, prevBuf);
      return {
        worldId,
        source: 'prev',
        fellBackFromCorruptLatest: latestBuf !== undefined,
        ...verified,
      };
    } catch {
      return null;
    }
  }

  public listWorldIds(): Promise<readonly WorldId[]> {
    const ids = new Set<WorldId>([...this.latestWorlds.keys(), ...this.prevWorlds.keys()]);
    return Promise.resolve([...ids].sort(compareCodepoint));
  }

  public writeSaveBlob(
    saveId: string,
    jsonPayload: Uint8Array | string,
  ): Promise<SaveBlobWriteReceipt> {
    assertSafeVaultIdentifier(saveId, 'saveId');
    const rawBytes =
      typeof jsonPayload === 'string' ? UTF8_ENCODER.encode(jsonPayload) : jsonPayload;
    return this.trackOp(
      (async () => {
        const compressed = await compressGzipChunksAsync([rawBytes]);
        this.saves.set(saveId, compressed);
        return {
          saveId,
          uncompressedBytes: rawBytes.byteLength,
          compressedBytes: compressed.byteLength,
        };
      })(),
    );
  }

  public async readSaveBlob(saveId: string): Promise<Uint8Array | null> {
    assertSafeVaultIdentifier(saveId, 'saveId');
    const compressed = this.saves.get(saveId);
    if (!compressed) {
      return null;
    }
    return gunzipAsync(compressed);
  }

  public writeWorldSaveEnvelope(
    input: WriteWorldSaveEnvelopeInput,
  ): Promise<SaveBlobWriteReceipt> {
    assertSafeVaultIdentifier(input.saveId, 'saveId');
    const prefixBytes = buildWorldSaveEnvelopePrefixBytes(input);
    const uncompressedBytes =
      prefixBytes.byteLength +
      input.canonicalStateBytes.byteLength +
      ENVELOPE_CLOSING_BRACE.byteLength;
    return this.trackOp(
      (async () => {
        const compressed = await compressGzipChunksAsync([
          prefixBytes,
          input.canonicalStateBytes,
          ENVELOPE_CLOSING_BRACE,
        ]);
        this.saves.set(input.saveId, compressed);
        return {
          saveId: input.saveId,
          uncompressedBytes,
          compressedBytes: compressed.byteLength,
        };
      })(),
    );
  }

  public async readVerifiedWorldSaveEnvelope(
    saveId: SaveId,
  ): Promise<VerifiedWorldSaveEnvelope | null> {
    assertSafeVaultIdentifier(saveId, 'saveId');
    const compressed = this.saves.get(saveId);
    if (!compressed) {
      return null;
    }
    try {
      return await decodeAndVerifyWorldSaveGzipBytes(saveId, compressed);
    } catch {
      return null;
    }
  }

  public deleteSaveBlob(saveId: string): Promise<boolean> {
    assertSafeVaultIdentifier(saveId, 'saveId');
    return Promise.resolve(this.saves.delete(saveId));
  }

  public listSaveBlobs(): Promise<readonly string[]> {
    return Promise.resolve([...this.saves.keys()].sort(compareCodepoint));
  }

  public async flush(): Promise<void> {
    while (this.activeOps.size > 0) {
      await Promise.allSettled([...this.activeOps]);
    }
  }
}

export function createShadowVaultForPersistence(persistence: Persistence): ShadowVault {
  if (persistence.dataDir !== null) {
    return new DiskShadowVault(resolveShadowVaultDir(persistence.dataDir));
  }
  return new InMemoryShadowVault();
}
