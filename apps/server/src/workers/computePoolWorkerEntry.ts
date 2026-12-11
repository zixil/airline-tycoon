import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parentPort } from 'node:worker_threads';
import type { CatalogBundle } from '@airline-tycoon/shared';
import type {
  SerializedNestedLogitParams,
  SharedEpochCohortView,
  SharedEpochPoolBuffers,
  SharedRoundOutputBuffers,
} from '@airline-tycoon/simulation';

// Pure-compute worker hook for TypeScript source execution (Vitest /tsx), explicitly excluding
// `@airline-tycoon/database` so compute pool workers NEVER open database handles (`ARCHITECTURE.md` §3).
if (import.meta.url.endsWith('.ts')) {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(thisDir, '../../../..');
  const allowedWorkspaceMap: Readonly<Record<string, string>> = {
    '@airline-tycoon/shared': path.join(repoRoot, 'packages/shared/src/index.ts'),
    '@airline-tycoon/simulation': path.join(repoRoot, 'packages/simulation/src/index.ts'),
  };

  registerHooks({
    resolve(specifier, context, nextResolve) {
      const mapped = allowedWorkspaceMap[specifier];
      if (mapped) {
        return {
          url: pathToFileURL(mapped).href,
          shortCircuit: true,
        };
      }
      if (
        specifier.startsWith('.') &&
        specifier.endsWith('.js') &&
        context.parentURL?.startsWith('file:')
      ) {
        const parentDir = path.dirname(fileURLToPath(context.parentURL));
        const tsCandidate = path.resolve(parentDir, `${specifier.slice(0, -3)}.ts`);
        if (fs.existsSync(tsCandidate)) {
          return {
            url: pathToFileURL(tsCandidate).href,
            shortCircuit: true,
          };
        }
      }
      return nextResolve(specifier, context);
    },
  });
}

export type ComputePoolWorkerTaskMessage =
  | {
      readonly kind: 'EvalRoundSlice';
      readonly expectedBgWorkers: number;
      readonly metaI32: Int32Array;
      readonly metaSlotOffset: number;
      readonly sharedVarSlab: Int32Array;
      readonly sliceIndex: number;
      readonly pStart: number;
      readonly pEnd: number;
      readonly poolShared: SharedEpochPoolBuffers;
      readonly cohortsShared: SharedEpochCohortView;
      readonly round: number;
      readonly activePerm: Uint32Array;
      readonly spilled: Uint32Array;
      readonly spilledOverflowEntries: readonly (readonly [number, string])[];
      readonly fPrevArr: Float64Array;
      readonly roundStartSeats: Int32Array;
      readonly logitParams: SerializedNestedLogitParams;
      readonly maxCandidates: number;
      readonly outputs: SharedRoundOutputBuffers;
    }
  | {
      readonly kind: 'ComputeStaticOdRows';
      readonly expectedBgWorkers: number;
      readonly metaI32: Int32Array;
      readonly metaSlotOffset: number;
      readonly partialTotalsBig64: BigInt64Array;
      readonly partialEpoch0Big64: BigInt64Array;
      readonly sliceIndex: number;
      readonly bundle: CatalogBundle;
      readonly rowStart: number;
      readonly rowEnd: number;
      readonly sharedDistanceMatrix: Int32Array;
      readonly weeklyDemandMatrix: Int32Array;
      readonly leisureDemandMatrix: Int32Array;
      readonly businessDemandMatrix: Int32Array;
      readonly premiumDemandMatrix: Int32Array;
    };

const port = parentPort;
if (!port) {
  throw new Error('computePoolWorkerEntry must be executed inside a worker_threads Worker');
}

const {
  RecaptureSliceScratchWorkspace,
  computeStaticOdDemandRowRange,
  createCatalogIndex,
  evaluateRecaptureRoundSlice,
} = await import('@airline-tycoon/simulation');

const scratch = new RecaptureSliceScratchWorkspace();
let cachedCatalogKey = '';
let cachedCatalogMatrix: Int32Array | null = null;
let cachedCatalog: ReturnType<typeof createCatalogIndex> | null = null;

port.on('message', (msg: ComputePoolWorkerTaskMessage) => {
  const { metaI32, metaSlotOffset, expectedBgWorkers } = msg;
  try {
    if (msg.kind === 'EvalRoundSlice') {
      const overflowMap = new Map<number, bigint>();
      for (const [cIdx, dec] of msg.spilledOverflowEntries) {
        overflowMap.set(cIdx, BigInt(dec));
      }

      const res = evaluateRecaptureRoundSlice({
        sliceIndex: msg.sliceIndex,
        pStart: msg.pStart,
        pEnd: msg.pEnd,
        poolShared: msg.poolShared,
        cohortsShared: msg.cohortsShared,
        round: msg.round,
        activePerm: msg.activePerm,
        spilled: msg.spilled,
        spilledOverflowMap: overflowMap,
        fPrevArr: msg.fPrevArr,
        roundStartSeats: msg.roundStartSeats,
        logitParams: msg.logitParams,
        maxCandidates: msg.maxCandidates,
        outputs: msg.outputs,
        scratch,
      });

      if (res.varSlabLength <= msg.sharedVarSlab.length) {
        if (res.varSlabLength > 0) {
          msg.sharedVarSlab.set(res.varSlab.subarray(0, res.varSlabLength), 0);
        }
        metaI32[metaSlotOffset] = res.varSlabLength;
      } else {
        // Signal coordinator to grow `sharedVarSlab` and re-evaluate this slice inline cleanly.
        metaI32[metaSlotOffset] = -res.varSlabLength;
      }
      metaI32[metaSlotOffset + 1] = res.invariantErrorCohortIdx;
      metaI32[metaSlotOffset + 2] =
        res.overflowDrops.length > 0 || res.overflowVarProposed.length > 0 ? 1 : 0;
    } else {
      const key = `${msg.bundle.catalogId}@${msg.bundle.version}`;
      if (!cachedCatalog || cachedCatalogKey !== key || cachedCatalogMatrix !== msg.sharedDistanceMatrix) {
        cachedCatalog = createCatalogIndex(msg.bundle, undefined, {
          prebuiltDistanceMatrix: msg.sharedDistanceMatrix,
        });
        cachedCatalogKey = key;
        cachedCatalogMatrix = msg.sharedDistanceMatrix;
      }

      const out = computeStaticOdDemandRowRange({
        catalog: cachedCatalog,
        rowStart: msg.rowStart,
        rowEnd: msg.rowEnd,
        weeklyDemandMatrix: msg.weeklyDemandMatrix,
        leisureDemandMatrix: msg.leisureDemandMatrix,
        businessDemandMatrix: msg.businessDemandMatrix,
        premiumDemandMatrix: msg.premiumDemandMatrix,
      });
      msg.partialTotalsBig64[msg.sliceIndex] = out.partialTotalWeeklyDemand;
      msg.partialEpoch0Big64[msg.sliceIndex] = out.partialEpoch0TotalDemand;
      metaI32[metaSlotOffset] = out.overflowCells.length;
      metaI32[metaSlotOffset + 1] = 0;
      metaI32[metaSlotOffset + 2] = 0;
    }
  } catch {
    Atomics.add(metaI32, 1, 1);
  } finally {
    const done = Atomics.add(metaI32, 0, 1) + 1;
    if (done >= expectedBgWorkers) {
      Atomics.notify(metaI32, 0, 1);
    }
  }
});
