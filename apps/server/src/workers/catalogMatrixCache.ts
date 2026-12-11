import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { CatalogBundle } from '@airline-tycoon/shared';
import type { OverflowDemandCell } from '@airline-tycoon/simulation';

export const MATRIX_CACHE_FORMAT_VERSION = 1 as const;
const MATRIX_CACHE_MAGIC = Buffer.from('ATMX', 'ascii');
const HEADER_BYTE_LENGTH = 24;
const IO_CHUNK_BYTES = 4 * 1024 * 1024; // 4 MiB fallback staging chunk if fs rejects direct SAB view

export interface CatalogMatrixCacheLogger {
  warn(obj: Record<string, unknown>, msg?: string): void;
}

interface BinaryCacheMetadata {
  readonly catalogId: string;
  readonly catalogVersion: string;
  readonly catalogCacheKey: string;
  readonly catalogSha256: string;
  readonly rulesVersion: string;
  readonly airportCount: number;
  readonly totalCatalogWeeklyPotentialDemand: string;
  readonly epoch0TotalPotentialDemand: string;
  readonly overflowCells: readonly {
    readonly cellIndex: number;
    readonly weekly: string;
    readonly leisure: string;
    readonly business: string;
    readonly premium: string;
  }[];
}

export interface LoadedBinaryCatalogMatrices {
  readonly airportCount: number;
  readonly distanceMatrix: Int32Array;
  readonly weeklyDemandMatrix: Int32Array;
  readonly leisureDemandMatrix: Int32Array;
  readonly businessDemandMatrix: Int32Array;
  readonly premiumDemandMatrix: Int32Array;
  readonly colonRankByAirportIdx: Uint16Array;
  readonly colonAirportIdxByRank: Uint16Array;
  readonly totalCatalogWeeklyPotentialDemand: bigint;
  readonly epoch0TotalPotentialDemand: bigint;
  readonly overflowCells: readonly OverflowDemandCell[];
  readonly cachePath: string;
}

export interface WriteBinaryCatalogMatricesInput {
  readonly cacheDir?: string | null;
  readonly catalogId: string;
  readonly catalogVersion: string;
  readonly catalogCacheKey: string;
  readonly catalogSha256: string;
  readonly rulesVersion: string;
  readonly airportCount: number;
  readonly distanceMatrix: Int32Array;
  readonly weeklyDemandMatrix: Int32Array;
  readonly leisureDemandMatrix: Int32Array;
  readonly businessDemandMatrix: Int32Array;
  readonly premiumDemandMatrix: Int32Array;
  readonly colonRankByAirportIdx: Uint16Array;
  readonly colonAirportIdxByRank: Uint16Array;
  readonly totalCatalogWeeklyPotentialDemand: bigint;
  readonly epoch0TotalPotentialDemand: bigint;
  readonly overflowCells: readonly OverflowDemandCell[];
  readonly logger?: CatalogMatrixCacheLogger;
}

export function resolveCatalogMatrixCacheDir(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const override = env.AIRLINE_TYCOON_MATRIX_CACHE_DIR;
  if (override !== undefined) {
    const trimmed = override.trim();
    if (trimmed === '' || trimmed === '0' || trimmed.toLowerCase() === 'off') {
      return null;
    }
    return path.resolve(trimmed);
  }
  return path.resolve(import.meta.dirname, '../../../../.cache/catalog-matrices');
}

export function computeFallbackCatalogSha256(bundle: CatalogBundle): string {
  return createHash('sha256').update(JSON.stringify(bundle), 'utf8').digest('hex');
}

function sanitizeFileSegment(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]/g, '_');
  return cleaned.length > 0 ? cleaned.slice(0, 64) : 'catalog';
}

export function buildCatalogMatrixCacheFilePath(params: {
  readonly cacheDir: string;
  readonly catalogId: string;
  readonly catalogSha256: string;
  readonly rulesVersion: string;
}): string {
  const safeId = sanitizeFileSegment(params.catalogId);
  const keyDigest = createHash('sha256')
    .update(
      `${params.catalogId}\0${params.catalogSha256}\0${params.rulesVersion}\0v${String(MATRIX_CACHE_FORMAT_VERSION)}`,
      'utf8',
    )
    .digest('hex')
    .slice(0, 24);
  return path.join(
    params.cacheDir,
    `${safeId}-${keyDigest}-v${String(MATRIX_CACHE_FORMAT_VERSION)}.bin`,
  );
}

function allocBuffer(byteLength: number, useSharedMemory: boolean): ArrayBufferLike {
  const safeBytes = Math.max(8, byteLength);
  if (useSharedMemory && typeof SharedArrayBuffer !== 'undefined') {
    return new SharedArrayBuffer(safeBytes);
  }
  return new ArrayBuffer(safeBytes);
}

function readExactBytesInto(
  fd: number,
  target: Uint8Array,
  startFilePos: number,
): number {
  const totalBytes = target.byteLength;
  let offset = 0;
  let filePos = startFilePos;

  try {
    while (offset < totalBytes) {
      const readNow = fs.readSync(fd, target, offset, totalBytes - offset, filePos);
      if (readNow <= 0) {
        throw new Error(`Unexpected EOF reading binary matrix cache at byte ${String(filePos)}`);
      }
      offset += readNow;
      filePos += readNow;
    }
    return filePos;
  } catch (err) {
    // Fallback if a runtime rejects direct fs.readSync into a SharedArrayBuffer-backed view.
    if (offset === 0 && err instanceof TypeError) {
      const chunkBuf = Buffer.allocUnsafe(Math.min(IO_CHUNK_BYTES, totalBytes));
      let pos = startFilePos;
      let dstOff = 0;
      while (dstOff < totalBytes) {
        const want = Math.min(chunkBuf.byteLength, totalBytes - dstOff);
        const readNow = fs.readSync(fd, chunkBuf, 0, want, pos);
        if (readNow <= 0) {
          throw new Error(`Unexpected EOF reading binary matrix cache at byte ${String(pos)}`, {
            cause: err,
          });
        }
        target.set(chunkBuf.subarray(0, readNow), dstOff);
        dstOff += readNow;
        pos += readNow;
      }
      return pos;
    }
    throw err;
  }
}

function writeExactBytesFrom(fd: number, source: Uint8Array): void {
  const totalBytes = source.byteLength;
  let offset = 0;
  try {
    while (offset < totalBytes) {
      const written = fs.writeSync(fd, source, offset, totalBytes - offset);
      if (written <= 0) {
        throw new Error('Zero-byte write while persisting binary matrix cache');
      }
      offset += written;
    }
  } catch (err) {
    if (offset === 0 && err instanceof TypeError) {
      const chunkBuf = Buffer.allocUnsafe(Math.min(IO_CHUNK_BYTES, totalBytes));
      let srcOff = 0;
      while (srcOff < totalBytes) {
        const len = Math.min(chunkBuf.byteLength, totalBytes - srcOff);
        chunkBuf.set(source.subarray(srcOff, srcOff + len), 0);
        let chunkWritten = 0;
        while (chunkWritten < len) {
          const w = fs.writeSync(fd, chunkBuf, chunkWritten, len - chunkWritten);
          if (w <= 0) {
            throw new Error('Zero-byte chunk write while persisting binary matrix cache', {
              cause: err,
            });
          }
          chunkWritten += w;
        }
        srcOff += len;
      }
      return;
    }
    throw err;
  }
}

/**
 * Attempts to load precomputed static OD + distance + colon-rank matrices directly into
 * `SharedArrayBuffer`-backed TypedArrays from the deterministic binary disk cache.
 * Validates magic bytes, format version, metadata fields, and exact file byte length;
 * returns `null` cleanly on miss or any corruption/IO error.
 */
export function tryReadCatalogMatrixCache(params: {
  readonly cacheDir?: string | null;
  readonly catalogId: string;
  readonly catalogVersion: string;
  readonly catalogCacheKey: string;
  readonly catalogSha256: string;
  readonly rulesVersion: string;
  readonly airportCount: number;
  readonly useSharedMemory?: boolean;
}): LoadedBinaryCatalogMatrices | null {
  const cacheDir =
    params.cacheDir !== undefined ? params.cacheDir : resolveCatalogMatrixCacheDir();
  if (!cacheDir) {
    return null;
  }

  const filePath = buildCatalogMatrixCacheFilePath({
    cacheDir,
    catalogId: params.catalogId,
    catalogSha256: params.catalogSha256,
    rulesVersion: params.rulesVersion,
  });

  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const stat = fs.fstatSync(fd);
    if (stat.size < HEADER_BYTE_LENGTH) {
      return null;
    }

    const header = Buffer.allocUnsafe(HEADER_BYTE_LENGTH);
    const headerRead = fs.readSync(fd, header, 0, HEADER_BYTE_LENGTH, 0);
    if (headerRead !== HEADER_BYTE_LENGTH) {
      return null;
    }

    if (!header.subarray(0, 4).equals(MATRIX_CACHE_MAGIC)) {
      return null;
    }
    const formatVersion = header.readUInt32LE(4);
    if (formatVersion !== MATRIX_CACHE_FORMAT_VERSION) {
      return null;
    }
    const storedAirportCount = header.readUInt32LE(8);
    if (storedAirportCount !== params.airportCount) {
      return null;
    }
    const metaByteLength = header.readUInt32LE(12);
    if (metaByteLength <= 0 || metaByteLength > 16 * 1024 * 1024) {
      return null;
    }
    const expectedTotalFileBytes = header.readBigUInt64LE(16);
    if (expectedTotalFileBytes !== BigInt(stat.size)) {
      return null;
    }

    const payloadOffset = (HEADER_BYTE_LENGTH + metaByteLength + 7) & ~7;
    const A = params.airportCount;
    const matrixBytes = A * A * Int32Array.BYTES_PER_ELEMENT;
    const rankBytes = A * Uint16Array.BYTES_PER_ELEMENT;
    const computedExpectedSize = BigInt(payloadOffset) + BigInt(matrixBytes) * 5n + BigInt(rankBytes) * 2n;
    if (computedExpectedSize !== expectedTotalFileBytes) {
      return null;
    }

    const metaBuf = Buffer.allocUnsafe(metaByteLength);
    const metaRead = fs.readSync(fd, metaBuf, 0, metaByteLength, HEADER_BYTE_LENGTH);
    if (metaRead !== metaByteLength) {
      return null;
    }

    const meta = JSON.parse(metaBuf.toString('utf8')) as Partial<BinaryCacheMetadata>;
    if (
      meta.catalogId !== params.catalogId ||
      meta.catalogVersion !== params.catalogVersion ||
      meta.catalogCacheKey !== params.catalogCacheKey ||
      meta.catalogSha256 !== params.catalogSha256 ||
      meta.rulesVersion !== params.rulesVersion ||
      meta.airportCount !== A ||
      typeof meta.totalCatalogWeeklyPotentialDemand !== 'string' ||
      typeof meta.epoch0TotalPotentialDemand !== 'string' ||
      !Array.isArray(meta.overflowCells)
    ) {
      return null;
    }

    const totalCatalogWeeklyPotentialDemand = BigInt(meta.totalCatalogWeeklyPotentialDemand);
    const epoch0TotalPotentialDemand = BigInt(meta.epoch0TotalPotentialDemand);
    const overflowCells: OverflowDemandCell[] = [];
    for (const rawCell of meta.overflowCells as readonly unknown[]) {
      if (typeof rawCell !== 'object' || rawCell === null) {
        return null;
      }
      const cell = rawCell as {
        readonly cellIndex?: unknown;
        readonly weekly?: unknown;
        readonly leisure?: unknown;
        readonly business?: unknown;
        readonly premium?: unknown;
      };
      if (
        typeof cell.cellIndex !== 'number' ||
        typeof cell.weekly !== 'string' ||
        typeof cell.leisure !== 'string' ||
        typeof cell.business !== 'string' ||
        typeof cell.premium !== 'string'
      ) {
        return null;
      }
      overflowCells.push({
        cellIndex: cell.cellIndex,
        weekly: BigInt(cell.weekly),
        leisure: BigInt(cell.leisure),
        business: BigInt(cell.business),
        premium: BigInt(cell.premium),
      });
    }

    const useShared = params.useSharedMemory ?? true;
    const distBuf = allocBuffer(matrixBytes, useShared);
    const weeklyBuf = allocBuffer(matrixBytes, useShared);
    const leisureBuf = allocBuffer(matrixBytes, useShared);
    const businessBuf = allocBuffer(matrixBytes, useShared);
    const premiumBuf = allocBuffer(matrixBytes, useShared);
    const rankByIdxBuf = allocBuffer(rankBytes, useShared);
    const idxByRankBuf = allocBuffer(rankBytes, useShared);

    let filePos = payloadOffset;
    filePos = readExactBytesInto(fd, new Uint8Array(distBuf, 0, matrixBytes), filePos);
    filePos = readExactBytesInto(fd, new Uint8Array(weeklyBuf, 0, matrixBytes), filePos);
    filePos = readExactBytesInto(fd, new Uint8Array(leisureBuf, 0, matrixBytes), filePos);
    filePos = readExactBytesInto(fd, new Uint8Array(businessBuf, 0, matrixBytes), filePos);
    filePos = readExactBytesInto(fd, new Uint8Array(premiumBuf, 0, matrixBytes), filePos);
    filePos = readExactBytesInto(fd, new Uint8Array(rankByIdxBuf, 0, rankBytes), filePos);
    filePos = readExactBytesInto(fd, new Uint8Array(idxByRankBuf, 0, rankBytes), filePos);

    if (BigInt(filePos) !== expectedTotalFileBytes) {
      return null;
    }

    const totalCells = A * A;
    return {
      airportCount: A,
      distanceMatrix: new Int32Array(distBuf, 0, totalCells),
      weeklyDemandMatrix: new Int32Array(weeklyBuf, 0, totalCells),
      leisureDemandMatrix: new Int32Array(leisureBuf, 0, totalCells),
      businessDemandMatrix: new Int32Array(businessBuf, 0, totalCells),
      premiumDemandMatrix: new Int32Array(premiumBuf, 0, totalCells),
      colonRankByAirportIdx: new Uint16Array(rankByIdxBuf, 0, A),
      colonAirportIdxByRank: new Uint16Array(idxByRankBuf, 0, A),
      totalCatalogWeeklyPotentialDemand,
      epoch0TotalPotentialDemand,
      overflowCells,
      cachePath: filePath,
    };
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error on read fallback.
      }
    }
  }
}

/**
 * Persists computed static OD + distance + colon-rank matrices atomically to the binary disk cache.
 * Writes to a unique `*.<pid>.<nonce>.tmp` path before renaming; treats write/rename errors
 * (including Windows `EPERM`/`EACCES` contention) as non-fatal logged warnings.
 */
export function tryWriteCatalogMatrixCache(input: WriteBinaryCatalogMatricesInput): string | null {
  const cacheDir =
    input.cacheDir !== undefined ? input.cacheDir : resolveCatalogMatrixCacheDir();
  if (!cacheDir) {
    return null;
  }

  const A = input.airportCount;
  const totalCells = A * A;
  if (
    input.distanceMatrix.length !== totalCells ||
    input.weeklyDemandMatrix.length !== totalCells ||
    input.leisureDemandMatrix.length !== totalCells ||
    input.businessDemandMatrix.length !== totalCells ||
    input.premiumDemandMatrix.length !== totalCells ||
    input.colonRankByAirportIdx.length !== A ||
    input.colonAirportIdxByRank.length !== A
  ) {
    return null;
  }

  const targetPath = buildCatalogMatrixCacheFilePath({
    cacheDir,
    catalogId: input.catalogId,
    catalogSha256: input.catalogSha256,
    rulesVersion: input.rulesVersion,
  });
  const tmpPath = `${targetPath}.${String(process.pid)}.${randomUUID().slice(0, 8)}.tmp`;

  let fd: number | null = null;
  try {
    fs.mkdirSync(cacheDir, { recursive: true });

    const meta: BinaryCacheMetadata = {
      catalogId: input.catalogId,
      catalogVersion: input.catalogVersion,
      catalogCacheKey: input.catalogCacheKey,
      catalogSha256: input.catalogSha256,
      rulesVersion: input.rulesVersion,
      airportCount: A,
      totalCatalogWeeklyPotentialDemand: input.totalCatalogWeeklyPotentialDemand.toString(10),
      epoch0TotalPotentialDemand: input.epoch0TotalPotentialDemand.toString(10),
      overflowCells: input.overflowCells.map((c) => ({
        cellIndex: c.cellIndex,
        weekly: c.weekly.toString(10),
        leisure: c.leisure.toString(10),
        business: c.business.toString(10),
        premium: c.premium.toString(10),
      })),
    };
    const metaBuf = Buffer.from(JSON.stringify(meta), 'utf8');
    const payloadOffset = (HEADER_BYTE_LENGTH + metaBuf.byteLength + 7) & ~7;
    const padBytes = payloadOffset - (HEADER_BYTE_LENGTH + metaBuf.byteLength);
    const matrixBytes = totalCells * Int32Array.BYTES_PER_ELEMENT;
    const rankBytes = A * Uint16Array.BYTES_PER_ELEMENT;
    const totalFileBytes =
      BigInt(payloadOffset) + BigInt(matrixBytes) * 5n + BigInt(rankBytes) * 2n;

    const header = Buffer.alloc(HEADER_BYTE_LENGTH);
    MATRIX_CACHE_MAGIC.copy(header, 0);
    header.writeUInt32LE(MATRIX_CACHE_FORMAT_VERSION, 4);
    header.writeUInt32LE(A, 8);
    header.writeUInt32LE(metaBuf.byteLength, 12);
    header.writeBigUInt64LE(totalFileBytes, 16);

    fd = fs.openSync(tmpPath, 'w');
    writeExactBytesFrom(fd, header);
    writeExactBytesFrom(fd, metaBuf);
    if (padBytes > 0) {
      writeExactBytesFrom(fd, Buffer.alloc(padBytes));
    }

    const viewBytes = (arr: ArrayBufferView): Uint8Array =>
      new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);

    writeExactBytesFrom(fd, viewBytes(input.distanceMatrix));
    writeExactBytesFrom(fd, viewBytes(input.weeklyDemandMatrix));
    writeExactBytesFrom(fd, viewBytes(input.leisureDemandMatrix));
    writeExactBytesFrom(fd, viewBytes(input.businessDemandMatrix));
    writeExactBytesFrom(fd, viewBytes(input.premiumDemandMatrix));
    writeExactBytesFrom(fd, viewBytes(input.colonRankByAirportIdx));
    writeExactBytesFrom(fd, viewBytes(input.colonAirportIdxByRank));

    fs.closeSync(fd);
    fd = null;

    fs.renameSync(tmpPath, targetPath);
    return targetPath;
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error during cleanup.
      }
    }
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {
      // Ignore cleanup error.
    }
    input.logger?.warn(
      {
        catalogId: input.catalogId,
        targetPath,
        err: err instanceof Error ? err.message : String(err),
      },
      'Non-fatal warning: failed to write binary catalog matrix cache',
    );
    return null;
  }
}
