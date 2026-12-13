import type { WorldSummaryResponse } from '@airline-tycoon/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ApiClientError,
  queryKeys,
  useAdvanceWorldMutation,
  useJobPollingQuery,
} from '../api/index.js';
import { useAppStore } from '../state/useAppStore.js';

export interface AdvanceWeekController {
  readonly isAdvancing: boolean;
  readonly jobStage: string | null;
  readonly completedVersion: number | null;
  readonly handleAdvanceWeek: () => Promise<void>;
  readonly clearCompletedNotice: () => void;
}

/**
 * Single authoritative weekly-advance controller shared by GameHUD and OverviewScreen.
 * Prevents duplicate submissions, tracks job progress stage, invalidates versioned queries
 * on commit, and routes recoverable errors to the global error banner.
 */
export function useAdvanceWeekController(
  world: WorldSummaryResponse | null,
): AdvanceWeekController {
  const qc = useQueryClient();
  const activeJobId = useAppStore((s) => s.activeJobId);
  const setActiveJobId = useAppStore((s) => s.setActiveJobId);
  const setLastError = useAppStore((s) => s.setLastError);

  const [completedRecord, setCompletedRecord] = useState<{
    readonly worldId: string;
    readonly version: number;
  } | null>(null);
  const submitGuardRef = useRef(false);

  const worldId = world?.worldId ?? null;
  const advanceMutation = useAdvanceWorldMutation(worldId);
  const jobQuery = useJobPollingQuery(worldId, activeJobId);

  useEffect(() => {
    submitGuardRef.current = false;
  }, [worldId]);

  useEffect(() => {
    const job = jobQuery.data;
    if (!world || !job || !activeJobId) return;
    if (job.status === 'SUCCEEDED') {
      const nextVer = job.committedVersion ?? world.stateVersion + 1;
      const targetWorldId = world.worldId;
      submitGuardRef.current = false;
      setActiveJobId(null);
      void qc.invalidateQueries({ queryKey: ['world', targetWorldId] }).then(() => {
        setCompletedRecord({ worldId: targetWorldId, version: nextVer });
      });
      void qc.invalidateQueries({ queryKey: queryKeys.worlds });
      void qc.invalidateQueries({ queryKey: queryKeys.allSaves });
      void qc.invalidateQueries({ queryKey: queryKeys.worldSaves(targetWorldId) });
    } else if (job.status === 'FAILED') {
      submitGuardRef.current = false;
      setActiveJobId(null);
      const rawMsg =
        typeof job.error === 'object' && job.error !== null && 'message' in job.error
          ? (job.error as { message?: unknown }).message
          : undefined;
      setLastError({
        code: 'INTERNAL_ERROR',
        message: typeof rawMsg === 'string' && rawMsg.length > 0 ? rawMsg : 'Advance job failed',
      });
      void qc.invalidateQueries({ queryKey: ['world', world.worldId] });
    }
  }, [activeJobId, jobQuery.data, qc, setActiveJobId, setLastError, world]);

  const isAdvancing =
    world !== null &&
    (world.status === 'RUNNING' ||
      advanceMutation.isPending ||
      activeJobId !== null ||
      jobQuery.data?.status === 'PENDING' ||
      jobQuery.data?.status === 'RUNNING');

  const handleAdvanceWeek = useCallback(async () => {
    if (!world || isAdvancing || world.pausedForBankruptcy || submitGuardRef.current) {
      return;
    }
    submitGuardRef.current = true;
    setLastError(null);
    setCompletedRecord(null);
    const idempotencyKey = `adv-${world.worldId}-v${String(world.stateVersion)}`;
    try {
      const res = await advanceMutation.mutateAsync({
        expectedVersion: world.stateVersion,
        idempotencyKey,
      });
      setActiveJobId(res.jobId);
    } catch (err) {
      submitGuardRef.current = false;
      if (err instanceof ApiClientError) {
        setLastError(err.toEnvelopeError());
      } else {
        setLastError({ code: 'INTERNAL_ERROR', message: String(err) });
      }
    }
  }, [advanceMutation, isAdvancing, setActiveJobId, setLastError, world]);

  const clearCompletedNotice = useCallback(() => {
    setCompletedRecord(null);
  }, []);

  const completedVersion =
    worldId !== null && completedRecord?.worldId === worldId ? completedRecord.version : null;

  return {
    isAdvancing,
    jobStage: isAdvancing ? (jobQuery.data?.stage ?? 'RUNNING') : null,
    completedVersion,
    handleAdvanceWeek,
    clearCompletedNotice,
  };
}
