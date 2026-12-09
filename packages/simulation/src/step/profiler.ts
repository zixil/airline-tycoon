/**
 * Pure dependency-inverted stage profiler hook for simulation performance instrumentation
 * (`ARCHITECTURE.md` §7).
 *
 * `packages/simulation` never imports `Date.now`, `performance.now`, `process`, or any wall-clock
 * API (`AGENTS.md`); external benchmark harnesses inject a `SimulationProfiler` implementation
 * outside canonical `WorldState`.
 */
export type SimulationProfileStage =
  | 'occurrenceMaterialization'
  | 'itineraryPoolBuild'
  | 'cohortGeneration'
  | 'recaptureAllocation'
  | 'manifestCreation'
  | 'flightDeparturesAndArrivals'
  | 'lifecycleAndCommands'
  | 'accountingClose'
  | 'bookingPruning'
  | 'aiPlanning';

export interface SimulationProfiler {
  /** Begins timing `stage` and returns a synchronous stop callback invoked when `stage` completes. */
  startStage(stage: SimulationProfileStage): () => void;
  /** Optional counter/gauge hook for non-authoritative benchmark telemetry (e.g. cache hits, cohort counts). */
  recordCounter?(name: string, delta: number): void;
}
