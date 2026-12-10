import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PgliteDirectoryLockedError } from '../contracts/index.js';

export interface LockMetadata {
  readonly pid: number;
  readonly hostname: string;
  readonly acquiredAtIso: string;
  readonly token: string;
}

export interface PgliteDirectoryLock {
  readonly dataDir: string;
  readonly lockPath: string;
  readonly metadata: LockMetadata;
  release(): void;
}

export function resolvePgliteLockPath(rawDataDir: string): string {
  return `${path.resolve(rawDataDir)}.lock`;
}

export type PidLiveness = 'alive' | 'dead';

/**
 * Probes PID liveness on POSIX and Windows.
 * On Windows/POSIX, EPERM means the process exists under another privilege/user boundary,
 * so only ESRCH confirms the owner process is gone.
 */
export function probePidLiveness(pid: number): PidLiveness {
  if (!Number.isInteger(pid) || pid <= 0) {
    return 'dead';
  }
  try {
    process.kill(pid, 0);
    return 'alive';
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') {
      return 'dead';
    }
    if (code === 'EPERM') {
      return 'alive';
    }
    return 'alive';
  }
}

function parseLockMetadata(raw: string): LockMetadata | null {
  try {
    const parsed = JSON.parse(raw) as Partial<LockMetadata>;
    if (
      typeof parsed.pid === 'number' &&
      Number.isInteger(parsed.pid) &&
      parsed.pid > 0 &&
      typeof parsed.hostname === 'string' &&
      parsed.hostname.length > 0 &&
      typeof parsed.acquiredAtIso === 'string' &&
      typeof parsed.token === 'string' &&
      parsed.token.length > 0
    ) {
      return {
        pid: parsed.pid,
        hostname: parsed.hostname,
        acquiredAtIso: parsed.acquiredAtIso,
        token: parsed.token,
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function acquirePgliteDirectoryLock(
  rawDataDir: string,
  options?: { readonly pidProbe?: (pid: number) => PidLiveness },
): PgliteDirectoryLock {
  const dataDir = path.resolve(rawDataDir);
  const lockPath = resolvePgliteLockPath(dataDir);
  const currentHost = os.hostname();
  const checkPid = options?.pidProbe ?? probePidLiveness;

  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  const metadata: LockMetadata = {
    pid: process.pid,
    hostname: currentHost,
    acquiredAtIso: new Date().toISOString(),
    token: randomUUID(),
  };

  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try {
        fs.writeFileSync(fd, JSON.stringify(metadata, null, 2), 'utf8');
      } finally {
        fs.closeSync(fd);
      }

      let released = false;
      return {
        dataDir,
        lockPath,
        metadata,
        release() {
          if (released) {
            return;
          }
          released = true;
          try {
            const currentRaw = fs.readFileSync(lockPath, 'utf8');
            const currentMeta = parseLockMetadata(currentRaw);
            if (currentMeta?.token === metadata.token) {
              fs.unlinkSync(lockPath);
            }
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code !== 'ENOENT') {
              throw error;
            }
          }
        },
      };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') {
        throw error;
      }

      let existingRaw: string;
      try {
        existingRaw = fs.readFileSync(lockPath, 'utf8');
      } catch (readErr) {
        if ((readErr as NodeJS.ErrnoException).code === 'ENOENT') {
          continue;
        }
        throw new PgliteDirectoryLockedError(
          dataDir,
          lockPath,
          `PGlite directory lock "${lockPath}" exists and could not be read`,
        );
      }

      const existing = parseLockMetadata(existingRaw);
      if (existing === null) {
        throw new PgliteDirectoryLockedError(
          dataDir,
          lockPath,
          `PGlite directory "${dataDir}" has an unreadable or corrupt lockfile at "${lockPath}"`,
        );
      }

      if (existing.hostname !== currentHost) {
        throw new PgliteDirectoryLockedError(
          dataDir,
          lockPath,
          `PGlite directory "${dataDir}" is locked by host "${existing.hostname}" (PID ${String(existing.pid)})`,
        );
      }

      if (existing.pid === process.pid) {
        throw new PgliteDirectoryLockedError(
          dataDir,
          lockPath,
          `PGlite directory "${dataDir}" is already open in the current process (PID ${String(process.pid)})`,
        );
      }

      if (checkPid(existing.pid) === 'alive') {
        throw new PgliteDirectoryLockedError(
          dataDir,
          lockPath,
          `PGlite directory "${dataDir}" is actively locked by PID ${String(existing.pid)} on "${existing.hostname}"`,
        );
      }

      // Only reclaim when hostname matches and ESRCH confirmed the previous process is gone.
      try {
        fs.unlinkSync(lockPath);
      } catch (unlinkErr) {
        if ((unlinkErr as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw new PgliteDirectoryLockedError(
            dataDir,
            lockPath,
            `Failed to reclaim stale PGlite lock "${lockPath}": ${(unlinkErr as Error).message}`,
          );
        }
      }
    }
  }

  throw new PgliteDirectoryLockedError(
    dataDir,
    lockPath,
    `Contention while acquiring PGlite directory lock "${lockPath}"`,
  );
}
