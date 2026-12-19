import {
  compareCodepoint,
  hasRealAircraftPhysics,
  type AircraftCabinConfig,
  type AircraftTypeFixture,
  type BatchId,
  type CommandEnvelope,
  type PendingPlanSummaryView,
  type PlanProjectionResponse,
  type PlannedAircraftView,
  type WorldSummaryResponse,
} from '@airline-tycoon/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ApiClientError,
  getTrackedPlanQueueRevision,
  invalidateWorldQueries,
  useAirportsQuery,
  useAmendCommandBatchMutation,
  useCancelCommandBatchMutation,
  useFleetQuery,
} from '../api/index.js';
import {
  formatDecimalCentsString,
  formatWeekNumber,
  translateApiError,
} from '../i18n/format.js';
import type { SupportedLocale } from '../i18n/index.js';
import { compilePendingAircraftBatchAmendment } from '../screens/pendingPlanCompiler.js';
import { useAppStore, type AppScreenId } from '../state/useAppStore.js';
import { CabinConfiguratorModal } from './CabinConfiguratorModal.js';
import { GameDialog } from './GameDialog.js';
import { StatusBadge } from './UiPrimitives.js';

export interface QueuedPlansModalProps {
  readonly open: boolean;
  readonly world: WorldSummaryResponse;
  readonly planProjection: PlanProjectionResponse | null;
  readonly isLoadingProjection: boolean;
  readonly locale: SupportedLocale;
  readonly isWorldBusy: boolean;
  readonly onClose: () => void;
  readonly onJumpToWorkspace: (screen: AppScreenId) => void;
}

interface DependencyConflictState {
  readonly batchId: BatchId;
  readonly failedBatchId: BatchId | null;
  readonly message: string;
}

function extractScheduledAircraftKeyFromPlan(plan: PendingPlanSummaryView): string | null {
  for (const env of plan.batch.commands) {
    if (env.command.kind === 'SetAircraftSchedule') {
      const ref = env.command.aircraft;
      return 'aircraftId' in ref
        ? ref.aircraftId
        : `planned:${plan.batchId}:${ref.batchRef}`;
    }
  }
  return null;
}

function resolveTargetWorkspaceForPlan(plan: PendingPlanSummaryView): AppScreenId {
  const kinds = new Set(plan.batch.commands.map((c) => c.command.kind));
  if (kinds.has('SetAircraftSchedule')) {
    return 'schedule';
  }
  if (
    kinds.has('UpsertFlightLine') ||
    kinds.has('DeleteFlightLine') ||
    kinds.has('UpsertService') ||
    kinds.has('CancelService') ||
    kinds.has('UpsertThroughService') ||
    kinds.has('CancelThroughService')
  ) {
    return 'routes';
  }
  if (
    kinds.has('BuyAircraft') ||
    kinds.has('SellAircraft') ||
    kinds.has('RetireAircraft') ||
    kinds.has('RebaseAircraft') ||
    kinds.has('ReconfigureAircraftCabin')
  ) {
    return 'fleet';
  }
  if (kinds.has('EstablishBase') || kinds.has('CloseBase')) {
    return 'airports';
  }
  if (
    kinds.has('OfferPartnership') ||
    kinds.has('AcceptPartnership') ||
    kinds.has('EndPartnership')
  ) {
    return 'rivals';
  }
  if (kinds.has('SetPartnerLimit')) {
    return 'settings';
  }
  return 'overview';
}

function extractOutcomeDetails(outcome: unknown): {
  readonly resolvedAircraftIds: readonly string[];
  readonly errorMessage: string | null;
} {
  if (!outcome || typeof outcome !== 'object' || Array.isArray(outcome)) {
    return { resolvedAircraftIds: [], errorMessage: null };
  }
  const rec = outcome as Record<string, unknown>;
  const resolvedAircraftIds: string[] = [];
  const refs = rec.resolvedAircraftRefs;
  if (refs && typeof refs === 'object' && !Array.isArray(refs)) {
    for (const [ref, acId] of Object.entries(refs as Record<string, unknown>)) {
      if (typeof acId === 'string') {
        resolvedAircraftIds.push(`${ref} → ${acId}`);
      }
    }
  }
  let errorMessage: string | null = null;
  if (rec.ok === false) {
    if (typeof rec.message === 'string' && rec.message.length > 0) {
      errorMessage = rec.message;
    } else if (typeof rec.code === 'string') {
      errorMessage = rec.code;
    }
  }
  return { resolvedAircraftIds, errorMessage };
}

export function QueuedPlansModal({
  open,
  world,
  planProjection,
  isLoadingProjection,
  locale,
  isWorldBusy,
  onClose,
  onJumpToWorkspace,
}: QueuedPlansModalProps) {
  const { t } = useTranslation(['common', 'errors']);
  const queryClient = useQueryClient();
  const suspendedForMapPick = useAppStore((s) => s.suspendedForMapPick);
  const openTailSchedule = useAppStore((s) => s.openTailSchedule);
  const airportsQuery = useAirportsQuery(world.worldId, world.stateVersion);
  const fleetQuery = useFleetQuery(world.worldId, world.stateVersion);
  const cancelMutation = useCancelCommandBatchMutation(world.worldId);
  const amendMutation = useAmendCommandBatchMutation(world.worldId);

  const [notice, setNotice] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [dependencyConflict, setDependencyConflict] = useState<DependencyConflictState | null>(null);
  const [cancellingBatchId, setCancellingBatchId] = useState<BatchId | null>(null);
  const [isCancellingAll, setIsCancellingAll] = useState(false);
  const [configuringPlannedKey, setConfiguringPlannedKey] = useState<string | null>(null);
  const [cabinServerError, setCabinServerError] = useState<string | null>(null);

  const iataByAirportId = useMemo(() => {
    const map = new Map<string, string>();
    for (const ap of airportsQuery.data?.airports ?? []) {
      map.set(ap.id, ap.iataCode);
    }
    return map;
  }, [airportsQuery.data?.airports]);

  const aircraftTypeById = useMemo(() => {
    const map = new Map<string, AircraftTypeFixture>();
    for (const acType of fleetQuery.data?.aircraftTypes ?? []) {
      map.set(acType.id, acType);
    }
    return map;
  }, [fleetQuery.data?.aircraftTypes]);

  const modelByTypeId = useMemo(() => {
    const map = new Map<string, string>();
    for (const acType of fleetQuery.data?.aircraftTypes ?? []) {
      map.set(acType.id, acType.name);
    }
    return map;
  }, [fleetQuery.data?.aircraftTypes]);

  const plannedFleet = useMemo(
    () => planProjection?.plannedFleet ?? [],
    [planProjection?.plannedFleet],
  );
  const plannedByBatchId = useMemo(() => {
    const map = new Map<string, PlannedAircraftView[]>();
    for (const pf of plannedFleet) {
      const list = map.get(pf.planId) ?? [];
      list.push(pf);
      map.set(pf.planId, list);
    }
    return map;
  }, [plannedFleet]);

  const configuringPlanned = useMemo(
    () =>
      configuringPlannedKey
        ? (plannedFleet.find((pf) => pf.planningKey === configuringPlannedKey) ?? null)
        : null,
    [configuringPlannedKey, plannedFleet],
  );
  const configuringPlannedType = useMemo(() => {
    if (!configuringPlanned) return null;
    const found = aircraftTypeById.get(configuringPlanned.typeId);
    return found && hasRealAircraftPhysics(found) ? found : null;
  }, [aircraftTypeById, configuringPlanned]);

  const pendingPlans = useMemo(
    () =>
      [...(planProjection?.pendingPlans ?? [])].sort((a, b) =>
        a.queueOrder !== b.queueOrder
          ? a.queueOrder - b.queueOrder
          : compareCodepoint(a.batchId, b.batchId),
      ),
    [planProjection?.pendingPlans],
  );
  const effectiveWeek = formatWeekNumber(
    planProjection?.nextBoundaryMinute ?? world.simMinute + 10_080,
  );
  const recentOutcomes = useMemo(
    () =>
      world.recentBatches.filter(
        (b) => b.airlineId === world.playerAirlineId && b.status !== 'PENDING',
      ),
    [world.playerAirlineId, world.recentBatches],
  );

  const describeCommand = (env: CommandEnvelope): string => {
    const cmd = env.command;
    switch (cmd.kind) {
      case 'BuyAircraft': {
        const model = modelByTypeId.get(cmd.typeId) ?? cmd.typeId;
        const baseIata = iataByAirportId.get(cmd.baseId) ?? cmd.baseId;
        return t('common:queuedPlans.cmdBuyAircraft', { model, base: baseIata });
      }
      case 'SellAircraft':
        return t('common:queuedPlans.cmdSellAircraft', { aircraftId: cmd.aircraftId });
      case 'RetireAircraft':
        return t('common:queuedPlans.cmdRetireAircraft', { aircraftId: cmd.aircraftId });
      case 'RebaseAircraft': {
        const baseIata = iataByAirportId.get(cmd.newBaseId) ?? cmd.newBaseId;
        return t('common:queuedPlans.cmdRebaseAircraft', {
          aircraftId: cmd.aircraftId,
          base: baseIata,
        });
      }
      case 'ReconfigureAircraftCabin': {
        const ref = 'aircraftId' in cmd.aircraft ? cmd.aircraft.aircraftId : cmd.aircraft.batchRef;
        return t('common:queuedPlans.cmdReconfigureCabin', { ref });
      }
      case 'EstablishBase': {
        const baseIata = iataByAirportId.get(cmd.airportId) ?? cmd.airportId;
        return t('common:queuedPlans.cmdEstablishBase', { base: baseIata });
      }
      case 'CloseBase': {
        const baseIata = iataByAirportId.get(cmd.airportId) ?? cmd.airportId;
        return t('common:queuedPlans.cmdCloseBase', { base: baseIata });
      }
      case 'UpsertService': {
        const orig = iataByAirportId.get(cmd.originId) ?? cmd.originId;
        const dest = iataByAirportId.get(cmd.destinationId) ?? cmd.destinationId;
        return t('common:queuedPlans.cmdUpsertService', { origin: orig, dest });
      }
      case 'CancelService':
        return t('common:queuedPlans.cmdCancelService', { serviceId: cmd.serviceId });
      case 'UpsertThroughService':
        return t('common:queuedPlans.cmdUpsertThrough', { throughId: cmd.throughServiceId });
      case 'CancelThroughService':
        return t('common:queuedPlans.cmdCancelThrough', { throughId: cmd.throughServiceId });
      case 'SetAircraftSchedule': {
        const ref = 'aircraftId' in cmd.aircraft ? cmd.aircraft.aircraftId : cmd.aircraft.batchRef;
        return t('common:queuedPlans.cmdSetSchedule', {
          ref,
          rotations: cmd.revision.rotations.length,
        });
      }
      case 'OfferPartnership':
        return t('common:queuedPlans.cmdOfferPartnership', { airlineId: cmd.partnerAirlineId });
      case 'AcceptPartnership':
        return t('common:queuedPlans.cmdAcceptPartnership', { offerId: cmd.offerId });
      case 'EndPartnership':
        return t('common:queuedPlans.cmdEndPartnership', { partnershipId: cmd.partnerAirlineId });
      case 'UpsertFlightLine': {
        const chain = cmd.flightLine.stopAirportIds
          .map((id) => iataByAirportId.get(id) ?? id)
          .join('↔');
        return t('common:queuedPlans.cmdUpsertFlightLine', {
          prefix: cmd.flightLine.flightNumberPrefix,
          chain,
        });
      }
      case 'DeleteFlightLine':
        return t('common:queuedPlans.cmdDeleteFlightLine', {
          flightLineId: cmd.flightLineId,
        });
      case 'SetPartnerLimit':
        return t('common:queuedPlans.cmdSetPartnerLimit', { limit: cmd.maxPartnersPerAirline });
    }
  };

  const handleCancelPlan = async (
    plan: PendingPlanSummaryView,
    alsoCancelBatchIds?: readonly BatchId[],
  ) => {
    if (isWorldBusy || cancelMutation.isPending || !planProjection) {
      return;
    }
    setNotice(null);
    setErrorMessage(null);
    setDependencyConflict(null);
    setCancellingBatchId(plan.batchId);
    const expectedQueueRevision = getTrackedPlanQueueRevision(
      queryClient,
      world.worldId,
      world.stateVersion,
      planProjection.planQueueRevision,
    );
    try {
      const res = await cancelMutation.mutateAsync({
        batchId: plan.batchId,
        payload: {
          expectedWorldVersion: world.stateVersion,
          expectedQueueRevision,
          expectedPlanRevision: plan.planRevision,
          ...(alsoCancelBatchIds && alsoCancelBatchIds.length > 0
            ? { alsoCancelBatchIds: [...alsoCancelBatchIds] }
            : {}),
        },
      });
      setNotice(
        t('common:queuedPlans.cancelledNotice', {
          count: res.cancelledBatchIds.length,
        }),
      );
    } catch (err) {
      if (err instanceof ApiClientError) {
        const details =
          err.details && typeof err.details === 'object' && !Array.isArray(err.details)
            ? (err.details as Record<string, unknown>)
            : null;
        const failedBatchId =
          details && typeof details.failedBatchId === 'string'
            ? (details.failedBatchId as BatchId)
            : null;
        const translated = translateApiError(t, err.toEnvelopeError(), locale);
        if (err.statusCode === 422 && failedBatchId !== null) {
          setDependencyConflict({
            batchId: plan.batchId,
            failedBatchId,
            message: translated,
          });
        } else {
          setErrorMessage(translated);
        }
      } else {
        setErrorMessage(String(err));
      }
    } finally {
      setCancellingBatchId(null);
    }
  };

  const handleCancelAllLifo = async () => {
    if (
      isWorldBusy ||
      cancelMutation.isPending ||
      isCancellingAll ||
      !planProjection ||
      pendingPlans.length < 2
    ) {
      return;
    }
    setNotice(null);
    setErrorMessage(null);
    setDependencyConflict(null);
    setIsCancellingAll(true);
    let currentQueueRevision = getTrackedPlanQueueRevision(
      queryClient,
      world.worldId,
      world.stateVersion,
      planProjection.planQueueRevision,
    );
    let totalCancelled = 0;
    try {
      for (let i = pendingPlans.length - 1; i >= 0; i -= 1) {
        const plan = pendingPlans[i];
        if (!plan) continue;
        setCancellingBatchId(plan.batchId);
        const res = await cancelMutation.mutateAsync({
          batchId: plan.batchId,
          payload: {
            expectedWorldVersion: world.stateVersion,
            expectedQueueRevision: currentQueueRevision,
            expectedPlanRevision: plan.planRevision,
          },
          invalidateOnSuccess: false,
        });
        currentQueueRevision = res.planQueueRevision;
        totalCancelled += res.cancelledBatchIds.length;
      }
      if (totalCancelled > 0) {
        await invalidateWorldQueries(queryClient, world.worldId);
      }
      setNotice(
        t('common:queuedPlans.cancelledNotice', {
          count: totalCancelled,
        }),
      );
    } catch (err) {
      if (totalCancelled > 0) {
        await invalidateWorldQueries(queryClient, world.worldId);
      }
      if (err instanceof ApiClientError) {
        setErrorMessage(translateApiError(t, err.toEnvelopeError(), locale));
      } else {
        setErrorMessage(String(err));
      }
    } finally {
      setCancellingBatchId(null);
      setIsCancellingAll(false);
    }
  };

  const handleAmendPlannedCabin = async (
    pf: PlannedAircraftView,
    acType: AircraftTypeFixture,
    nextCabinConfig: AircraftCabinConfig,
  ) => {
    if (!planProjection) return;
    setCabinServerError(null);
    setErrorMessage(null);
    setNotice(null);
    const parentPlan = pendingPlans.find((p) => p.batchId === pf.planId);
    if (!parentPlan) {
      setCabinServerError(t('common:fleet.pendingPlanMissingError'));
      return;
    }
    const amendedBatch = compilePendingAircraftBatchAmendment({
      parentPlan,
      batchRef: pf.batchRef,
      aircraftType: acType,
      worldId: world.worldId,
      airlineId: world.playerAirlineId,
      expectedVersion: world.stateVersion,
      commandTag: `qp-${String(world.stateVersion)}-${String(parentPlan.planRevision)}`,
      nextCabinConfig,
    });
    try {
      const expectedQueueRevision = getTrackedPlanQueueRevision(
        queryClient,
        world.worldId,
        world.stateVersion,
        planProjection.planQueueRevision,
      );
      const receipt = await amendMutation.mutateAsync({
        batchId: parentPlan.batchId,
        payload: {
          expectedWorldVersion: world.stateVersion,
          expectedQueueRevision,
          expectedPlanRevision: parentPlan.planRevision,
          ...(parentPlan.label ? { label: parentPlan.label } : {}),
          batch: amendedBatch,
        },
      });
      setConfiguringPlannedKey(null);
      setNotice(
        t('common:fleet.pendingCabinAmendedNotice', {
          ref: pf.batchRef,
          batchId: receipt.batchId,
        }),
      );
    } catch (err) {
      if (err instanceof ApiClientError) {
        setCabinServerError(translateApiError(t, err.toEnvelopeError(), locale));
      } else {
        setCabinServerError(String(err));
      }
    }
  };

  const conflictSourcePlan = dependencyConflict
    ? (pendingPlans.find((p) => p.batchId === dependencyConflict.batchId) ?? null)
    : null;

  return (
    <>
      <GameDialog
        open={open}
        suspendedForMapPick={suspendedForMapPick}
        titleId="queued-plans-modal-title"
        testId="queued-plans-modal"
        maxWidthClass="max-w-3xl"
        onClose={onClose}
      >
      <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-5 py-3.5">
        <div>
          <h2 id="queued-plans-modal-title" className="text-base font-bold text-[var(--text-primary)]">
            {t('common:queuedPlans.modalTitle')}
          </h2>
          <p className="mt-0.5 text-xs text-[var(--text-secondary)] tabular-nums">
            {t('common:queuedPlans.effectiveWeekHint', { week: effectiveWeek })}
          </p>
        </div>
        <button
          type="button"
          data-testid="queued-plans-close-btn"
          onClick={onClose}
          className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)]"
        >
          {t('common:saves.closeAction')}
        </button>
      </div>

      <div className="space-y-4 overflow-y-auto p-5">
        {planProjection && (
          <div className="grid gap-2.5 sm:grid-cols-3">
            <div className="rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2">
              <div className="text-[11px] text-[var(--text-secondary)]">
                {t('common:queuedPlans.committedCashLabel')}
              </div>
              <div className="mt-0.5 text-sm font-semibold text-[var(--text-primary)] tabular-nums">
                {formatDecimalCentsString(world.player.cashCents, locale)}
              </div>
            </div>
            <div className="rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2">
              <div className="text-[11px] text-[var(--text-secondary)]">
                {t('common:queuedPlans.queuedOutflowLabel')}
              </div>
              <div
                className="mt-0.5 text-sm font-semibold text-[#EDD49F] tabular-nums"
                data-testid="queued-plans-outflow"
              >
                {formatDecimalCentsString(planProjection.queuedOutflowCents, locale)}
              </div>
            </div>
            <div className="rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2">
              <div className="text-[11px] text-[var(--text-secondary)]">
                {t('common:queuedPlans.projectedCashLabel')}
              </div>
              <div
                className="mt-0.5 text-sm font-semibold text-[#A7DFBF] tabular-nums"
                data-testid="queued-plans-projected-cash"
              >
                {formatDecimalCentsString(planProjection.projectedRemainingCashCents, locale)}
              </div>
            </div>
          </div>
        )}

        <p className="text-xs text-[var(--text-secondary)]">
          {t('common:queuedPlans.projectionAssumptionNote')}
        </p>

        {notice && (
          <p
            role="status"
            data-testid="queued-plans-notice"
            className="rounded-lg border border-[#65B88A]/55 bg-[#65B88A]/15 px-3 py-2 text-xs text-[#A7DFBF]"
          >
            {notice}
          </p>
        )}

        {errorMessage && (
          <p
            role="alert"
            data-testid="queued-plans-error"
            className="rounded-lg border border-[#DF7474]/60 bg-[#DF7474]/15 px-3 py-2 text-xs text-[#F7C6C6]"
          >
            {errorMessage}
          </p>
        )}

        {dependencyConflict && (
          <div
            role="alert"
            data-testid="queued-plan-dependency-warning"
            className="space-y-2 rounded-lg border border-[#D6AD60]/60 bg-[#D6AD60]/15 p-3 text-xs text-[#F3DFB3]"
          >
            <div className="font-semibold">{t('common:queuedPlans.dependencyWarningTitle')}</div>
            <p>
              {t('common:queuedPlans.dependencyWarningBody', {
                batchId: dependencyConflict.batchId,
                dependentBatchId: dependencyConflict.failedBatchId ?? '—',
                reason: dependencyConflict.message,
              })}
            </p>
            <div className="flex flex-wrap justify-end gap-2">
              <button
                type="button"
                data-testid="queued-plan-dependency-keep-btn"
                onClick={() => {
                  setDependencyConflict(null);
                }}
                className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)]"
              >
                {t('common:queuedPlans.keepPlanAction')}
              </button>
              {conflictSourcePlan && dependencyConflict.failedBatchId && (
                <button
                  type="button"
                  data-testid="queued-plan-dependency-cancel-both-btn"
                  disabled={cancelMutation.isPending || isWorldBusy}
                  onClick={() => {
                    if (!dependencyConflict.failedBatchId) return;
                    void handleCancelPlan(conflictSourcePlan, [dependencyConflict.failedBatchId]);
                  }}
                  className="rounded border border-[#DF7474]/65 bg-[#DF7474]/20 px-2.5 py-1 text-xs font-semibold text-[#F7C6C6] hover:bg-[#DF7474]/30 disabled:opacity-50"
                >
                  {t('common:queuedPlans.cancelWithDependentAction')}
                </button>
              )}
            </div>
          </div>
        )}

        <section aria-label={t('common:queuedPlans.pendingSectionTitle')} className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-xs font-semibold text-[var(--text-primary)]">
              {t('common:queuedPlans.pendingSectionTitle', { count: pendingPlans.length })}
            </h3>
            <div className="flex items-center gap-2">
              {isWorldBusy && (
                <span className="text-[11px] text-[#EDD49F]">
                  {t('common:queuedPlans.lockedWhileAdvancing')}
                </span>
              )}
              {pendingPlans.length >= 2 && (
                <button
                  type="button"
                  data-testid="queued-plans-cancel-all-btn"
                  disabled={isWorldBusy || cancelMutation.isPending || isCancellingAll}
                  onClick={() => {
                    void handleCancelAllLifo();
                  }}
                  className="rounded border border-[#DF7474]/55 bg-[#DF7474]/15 px-2.5 py-1 text-[11px] font-semibold text-[#F4B6B6] hover:bg-[#DF7474]/25 disabled:cursor-not-allowed disabled:opacity-45"
                >
                  {isCancellingAll
                    ? t('common:queuedPlans.cancellingAction')
                    : t('common:queuedPlans.cancelAllLifoAction')}
                </button>
              )}
            </div>
          </div>

          {isLoadingProjection && !planProjection ? (
            <p className="text-xs text-[var(--text-secondary)]">{t('common:states.loading')}</p>
          ) : pendingPlans.length === 0 ? (
            <p
              data-testid="queued-plans-empty"
              className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-3 text-xs text-[var(--text-secondary)]"
            >
              {t('common:queuedPlans.emptyPending')}
            </p>
          ) : (
            <ul className="space-y-2" data-testid="queued-plans-list">
              {pendingPlans.map((plan, index) => {
                const targetScreen = resolveTargetWorkspaceForPlan(plan);
                const commandSummaries = plan.batch.commands.map(describeCommand);
                const isCancellingThis = cancellingBatchId === plan.batchId;
                const isLastInQueue = index === pendingPlans.length - 1;
                const cancelDisabled =
                  isWorldBusy || cancelMutation.isPending || isCancellingAll || !isLastInQueue;
                const lifoHint = !isLastInQueue
                  ? t('common:queuedPlans.cancelLaterPlansFirstHint')
                  : undefined;
                return (
                  <li
                    key={plan.batchId}
                    data-testid={`queued-plan-row-${plan.batchId}`}
                    className="rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="rounded-[4px] bg-[var(--bg-surface-elevated)] px-1.5 py-0.5 font-mono text-[11px] font-semibold text-[var(--accent)] tabular-nums">
                            #{String(index + 1)}
                          </span>
                          <span className="text-xs font-semibold text-[var(--text-primary)]">
                            {plan.label ?? commandSummaries[0] ?? plan.batchId}
                          </span>
                          <StatusBadge tone="info" label={t('common:batchStatus.PENDING')} />
                        </div>

                        <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-[var(--text-secondary)] tabular-nums">
                          <span>
                            {t('common:queuedPlans.effectiveWeekBadge', { week: effectiveWeek })}
                          </span>
                          <span>
                            {t('common:queuedPlans.outflowInline', {
                              amount: formatDecimalCentsString(plan.estimatedOutflowCents, locale),
                            })}
                          </span>
                          <span className="font-mono text-[10px] text-[var(--text-muted)]">
                            {plan.batchId}
                          </span>
                        </div>

                        {commandSummaries.length > 0 && (
                          <ul className="mt-1 space-y-0.5 text-xs text-[var(--text-primary)]">
                            {commandSummaries.map((line, idx) => (
                              <li key={`${plan.batchId}-cmd-${String(idx)}`} className="text-[11px] text-[var(--text-secondary)]">
                                • {line}
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>

                      <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                        {(plannedByBatchId.get(plan.batchId) ?? []).map((pf) => {
                          const acType = aircraftTypeById.get(pf.typeId);
                          if (!acType || !hasRealAircraftPhysics(acType)) {
                            return null;
                          }
                          return (
                            <button
                              key={pf.planningKey}
                              type="button"
                              data-testid={`queued-plan-configure-cabin-${pf.batchRef}`}
                              disabled={isWorldBusy}
                              onClick={() => {
                                setCabinServerError(null);
                                setConfiguringPlannedKey(pf.planningKey);
                              }}
                              className="rounded border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2.5 py-1 text-xs font-medium text-[var(--accent)] hover:brightness-110 disabled:opacity-50"
                            >
                              {t('common:fleet.configureCabinAction')}
                            </button>
                          );
                        })}
                        <button
                          type="button"
                          data-testid={`queued-plan-open-${plan.batchId}`}
                          onClick={() => {
                            onClose();
                            if (targetScreen === 'schedule') {
                              const scheduledAircraftId = extractScheduledAircraftKeyFromPlan(plan);
                              openTailSchedule(scheduledAircraftId);
                              return;
                            }
                            onJumpToWorkspace(targetScreen);
                          }}
                          className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-2.5 py-1 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)]"
                        >
                          {t('common:queuedPlans.openWorkspaceAction')}
                        </button>
                        <div className="flex flex-col items-end gap-0.5">
                          <button
                            type="button"
                            data-testid={`queued-plan-cancel-${plan.batchId}`}
                            disabled={cancelDisabled}
                            title={lifoHint}
                            onClick={() => {
                              if (isLastInQueue) {
                                void handleCancelPlan(plan);
                              }
                            }}
                            className="rounded border border-[#DF7474]/55 bg-[#DF7474]/15 px-2.5 py-1 text-xs font-semibold text-[#F4B6B6] hover:bg-[#DF7474]/25 disabled:cursor-not-allowed disabled:opacity-45"
                          >
                            {isCancellingThis
                              ? t('common:queuedPlans.cancellingAction')
                              : t('common:queuedPlans.cancelPlanAction')}
                          </button>
                          {lifoHint && (
                            <span
                              data-testid={`queued-plan-lifo-hint-${plan.batchId}`}
                              className="text-[10px] text-[var(--text-muted)]"
                            >
                              {lifoHint}
                            </span>
                          )}
                        </div>
                      </div>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        <section aria-label={t('common:queuedPlans.outcomesSectionTitle')} className="space-y-2 border-t border-[var(--border-subtle)] pt-3">
          <h3 className="text-xs font-semibold text-[var(--text-primary)]">
            {t('common:queuedPlans.outcomesSectionTitle')}
          </h3>
          {recentOutcomes.length === 0 ? (
            <p className="text-xs text-[var(--text-secondary)]">
              {t('common:queuedPlans.noRecentOutcomes')}
            </p>
          ) : (
            <ul className="space-y-1.5" data-testid="queued-plans-outcomes-list">
              {recentOutcomes.slice(0, 8).map((batch) => {
                const parsed = extractOutcomeDetails(batch.outcome);
                const headline =
                  batch.label ??
                  (batch.batchId.includes('buy')
                    ? t('common:overview.summaryAircraftOrder')
                    : batch.batchId.includes('rt-')
                      ? t('common:overview.summaryScheduleUpdate')
                      : batch.batchId.includes('base')
                        ? t('common:overview.summaryBaseChange')
                        : t('common:overview.summaryGeneralPlan'));
                return (
                  <li
                    key={batch.batchId}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-xs"
                  >
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium text-[var(--text-primary)]">{headline}</span>
                        <StatusBadge
                          tone={batch.status === 'APPLIED' ? 'success' : 'danger'}
                          label={t(`common:batchStatus.${batch.status}`)}
                        />
                      </div>
                      {parsed.resolvedAircraftIds.length > 0 && (
                        <div className="font-mono text-[11px] text-[#A7DFBF]">
                          {parsed.resolvedAircraftIds.join(' · ')}
                        </div>
                      )}
                      {parsed.errorMessage && (
                        <div className="text-[11px] text-[#F4B6B6]">{parsed.errorMessage}</div>
                      )}
                      <div className="font-mono text-[10px] text-[var(--text-muted)]">
                        {batch.batchId}
                      </div>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </div>
      </GameDialog>

      {configuringPlanned && configuringPlannedType && planProjection && (
        <CabinConfiguratorModal
          plannedAircraft={configuringPlanned}
          aircraftType={configuringPlannedType}
          availableCashCents={planProjection.projectedRemainingCashCents}
          nextBoundaryMinute={planProjection.nextBoundaryMinute}
          locale={locale}
          isSubmitting={amendMutation.isPending}
          serverError={cabinServerError}
          suspendedForMapPick={suspendedForMapPick}
          onClose={() => {
            setConfiguringPlannedKey(null);
            setCabinServerError(null);
          }}
          onSubmit={(nextConfig) =>
            handleAmendPlannedCabin(configuringPlanned, configuringPlannedType, nextConfig)
          }
        />
      )}
    </>
  );
}
