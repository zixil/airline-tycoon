import type {
  AircraftId,
  AircraftTypeFixture,
  OwnAircraftView,
  RealtimeTailStateView,
  WorldSummaryResponse,
} from '@airline-tycoon/shared';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ApiClientError,
  useDefaultCatalogQuery,
  useFleetQuery,
  useSubmitCommandBatchMutation,
} from '../api/index.js';
import {
  buildCancelPendingTransitionBatch,
  describePendingTailTransition,
  describeTailOperationalState,
  estimatePendingTransitionActivationMinute,
  formatSimMinuteWeekdayTime,
  isMandatoryOutstationFerryTransition,
  realtimeFlightToInFlightLeg,
  resolveLiveExpectedVersion,
  type TailLiveStateLike,
} from '../screens/realtimeTailHelpers.js';
import { useAppStore } from '../state/useAppStore.js';
import { useRealtimeStore } from '../state/useRealtimeStore.js';
import { StatusBadge } from './UiPrimitives.js';

const EMPTY_PENDING_TAILS: readonly RealtimeTailStateView[] = [];

export interface RealtimeTransitionsPopoverProps {
  readonly world: WorldSummaryResponse;
  readonly iataByAirportId: ReadonlyMap<string, string>;
  readonly homeBaseUtcOffsetMinutes: number;
  readonly homeBaseIata: string;
  readonly disabled?: boolean;
  readonly onJumpToTail: (aircraftId: AircraftId) => void;
}

export function RealtimeTransitionsPopover({
  world,
  iataByAirportId,
  homeBaseUtcOffsetMinutes,
  homeBaseIata,
  disabled = false,
  onJumpToTail,
}: RealtimeTransitionsPopoverProps) {
  const { t } = useTranslation('common');
  const [open, setOpen] = useState(false);
  const [cancelingTailId, setCancelingTailId] = useState<AircraftId | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);

  const timeFormat = useAppStore((s) => s.timeFormat);
  const tzMode = useAppStore((s) => s.timetableTimezoneMode);
  const setLastError = useAppStore((s) => s.setLastError);

  const pendingTransitions = useRealtimeStore((s) =>
    s.worldId === world.worldId ? s.pendingTransitions : EMPTY_PENDING_TAILS,
  );
  const ownInFlightByTailId = useRealtimeStore((s) =>
    s.worldId === world.worldId ? s.ownInFlightByTailId : null,
  );
  const anchorSimMinute = useRealtimeStore((s) =>
    s.worldId === world.worldId ? Math.floor(s.anchorSimMinute / 5) * 5 : world.simMinute,
  );

  const catalogQuery = useDefaultCatalogQuery();
  const fleetQuery = useFleetQuery(
    open || pendingTransitions.length === 0 ? world.worldId : null,
    world.stateVersion,
  );
  const submitMutation = useSubmitCommandBatchMutation(world.worldId);

  const aircraftTypeById = useMemo(() => {
    const map = new Map<string, AircraftTypeFixture>();
    for (const at of catalogQuery.data?.aircraftTypes ?? []) {
      map.set(at.id, at);
    }
    return map;
  }, [catalogQuery.data?.aircraftTypes]);

  const fleetList = fleetQuery.data?.fleet;
  const fleetTailById = useMemo(() => {
    const map = new Map<string, OwnAircraftView>();
    for (const ac of fleetList ?? []) {
      map.set(ac.id, ac);
    }
    return map;
  }, [fleetList]);

  // Merge SSE pendingTransitions with fallback from fleetQuery before initial SSE frame arrives.
  const effectivePendingTails = useMemo<readonly TailLiveStateLike[]>(() => {
    if (pendingTransitions.length > 0) {
      return pendingTransitions.map((tail) => ({
        aircraftId: tail.aircraftId,
        maintenanceBaseId: tail.maintenanceBaseId,
        currentAirportId: tail.currentAirportId,
        groundOccupancyUntilMinute: tail.groundOccupancyUntilMinute,
        operationalState: tail.operationalState,
        pendingTransition: tail.pendingTransition,
        inFlightOccurrence:
          realtimeFlightToInFlightLeg(ownInFlightByTailId?.get(tail.aircraftId)) ??
          fleetTailById.get(tail.aircraftId)?.inFlightOccurrence ??
          null,
      }));
    }
    return (fleetList ?? [])
      .filter((ac) => ac.lifecycle === 'active' && ac.pendingTransition != null)
      .map((ac) => ({
        aircraftId: ac.id,
        maintenanceBaseId: ac.maintenanceBaseId,
        currentAirportId: ac.currentAirportId,
        groundOccupancyUntilMinute: ac.groundOccupancyUntilMinute,
        operationalState: ac.operationalState ?? ('idle_at_base' as const),
        pendingTransition: ac.pendingTransition,
        inFlightOccurrence: ac.inFlightOccurrence ?? null,
      }));
  }, [fleetList, fleetTailById, ownInFlightByTailId, pendingTransitions]);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (evt: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(evt.target as Node)) {
        setOpen(false);
      }
    };
    const handleKeyDown = (evt: KeyboardEvent) => {
      if (evt.key === 'Escape') {
        evt.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

  if (effectivePendingTails.length === 0) {
    return null;
  }

  const displayUtcOffset = tzMode === 'base_local' ? homeBaseUtcOffsetMinutes : 0;
  const displayTzLabel = tzMode === 'base_local' ? homeBaseIata : 'UTC';

  const handleCancelTransition = async (aircraftId: AircraftId) => {
    setLastError(null);
    setCancelingTailId(aircraftId);
    try {
      const expectedVersion = resolveLiveExpectedVersion(world.worldId, world.stateVersion);
      const batch = buildCancelPendingTransitionBatch({
        worldId: world.worldId,
        airlineId: world.playerAirlineId,
        expectedVersion,
        aircraftId,
      });
      await submitMutation.mutateAsync(batch);
    } catch (err) {
      if (err instanceof ApiClientError) {
        setLastError(err.toEnvelopeError());
      } else {
        setLastError({ code: 'INTERNAL_ERROR', message: String(err) });
      }
    } finally {
      setCancelingTailId(null);
    }
  };

  return (
    <div ref={containerRef} className="relative inline-flex">
      <button
        type="button"
        data-testid="hud-transitions-btn"
        aria-expanded={open}
        aria-haspopup="dialog"
        disabled={disabled}
        onClick={() => {
          setOpen((curr) => !curr);
        }}
        className="inline-flex items-center gap-1.5 rounded-[5px] border border-[var(--status-warning)]/65 bg-[var(--status-warning)]/18 px-2.5 py-1 text-xs font-semibold text-[#FDE68A] tabular-nums transition hover:bg-[var(--status-warning)]/28 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-focus)] disabled:cursor-not-allowed disabled:opacity-50"
      >
        <span>{t('realtime.transitions.hudPillLabel')}</span>
        <span
          data-testid="hud-transitions-count"
          className="rounded-[3px] bg-[var(--status-warning)]/35 px-1.5 py-0.5 font-mono text-[11px] leading-none text-[#FFFBEB]"
        >
          {effectivePendingTails.length}
        </span>
      </button>

      {open && (
        <div
          role="dialog"
          aria-label={t('realtime.transitions.popoverTitle')}
          data-testid="hud-transitions-popover"
          className="absolute right-0 top-full z-50 mt-2 w-[23rem] max-w-[92vw] rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 text-xs shadow-2xl"
        >
          <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-2">
            <div>
              <h3 className="text-xs font-semibold text-[var(--text-primary)]">
                {t('realtime.transitions.popoverTitle')} ({effectivePendingTails.length})
              </h3>
              <p className="text-[11px] text-[var(--text-secondary)]">
                {t('realtime.transitions.popoverSubtitle')}
              </p>
            </div>
            <button
              type="button"
              data-testid="hud-transitions-close-btn"
              onClick={() => {
                setOpen(false);
              }}
              className="rounded border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            >
              ✕
            </button>
          </div>

          <ul
            data-testid="hud-transitions-list"
            className="mt-2.5 max-h-72 space-y-2 overflow-y-auto pr-0.5"
          >
            {effectivePendingTails.map((tail) => {
              const pt = tail.pendingTransition;
              if (!pt) return null;
              const fleetTail = fleetTailById.get(tail.aircraftId);
              const typeId =
                pendingTransitions.find((p) => p.aircraftId === tail.aircraftId)?.typeId ??
                fleetTail?.typeId ??
                '';
              const acType = aircraftTypeById.get(typeId);
              const modelLabel = acType ? acType.modelCode : typeId;
              const opDesc = describeTailOperationalState(
                t,
                tail,
                iataByAirportId,
                anchorSimMinute,
              );
              const ptDesc = describePendingTailTransition(t, pt, tail, iataByAirportId);
              const est = estimatePendingTransitionActivationMinute(
                tail,
                acType?.turnaroundMinutes ?? 45,
              );
              const hasActiveCommercial = Boolean(
                fleetTail?.activeRevision && fleetTail.activeRevision.rotations.length > 0,
              );
              const mandatoryFerry =
                fleetTail !== undefined &&
                isMandatoryOutstationFerryTransition(tail, hasActiveCommercial);

              return (
                <li
                  key={tail.aircraftId}
                  data-testid={`hud-transition-item-${tail.aircraftId}`}
                  className="space-y-1.5 rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2.5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-1.5">
                    <button
                      type="button"
                      data-testid={`hud-transition-jump-${tail.aircraftId}`}
                      onClick={() => {
                        setOpen(false);
                        onJumpToTail(tail.aircraftId);
                      }}
                      className="inline-flex items-center gap-1.5 text-left font-mono font-semibold text-[var(--accent)] hover:underline"
                    >
                      <span>{tail.aircraftId}</span>
                      <span className="font-sans text-[11px] font-normal text-[var(--text-secondary)]">
                        · {modelLabel}
                      </span>
                    </button>
                    <StatusBadge tone={opDesc.tone} label={opDesc.label} />
                  </div>

                  <div className="text-[11px] font-medium text-[#FDE68A]">
                    {ptDesc.actionSummary}
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-1.5 text-[11px] text-[var(--text-secondary)]">
                    <span>{ptDesc.triggerLabel}</span>
                    {est && (
                      <span className="font-mono tabular-nums">
                        {est.exact
                          ? t('realtime.transitions.etaExact', {
                              time: formatSimMinuteWeekdayTime(
                                t,
                                est.minute,
                                displayUtcOffset,
                                timeFormat,
                                displayTzLabel,
                              ),
                            })
                          : t('realtime.transitions.etaAfterLanding', {
                              time: formatSimMinuteWeekdayTime(
                                t,
                                est.minute,
                                displayUtcOffset,
                                timeFormat,
                                displayTzLabel,
                              ),
                            })}
                      </span>
                    )}
                  </div>

                  <div className="flex items-center justify-end gap-1.5 pt-0.5">
                    <button
                      type="button"
                      data-testid={`hud-cancel-transition-${tail.aircraftId}`}
                      disabled={
                        submitMutation.isPending ||
                        cancelingTailId === tail.aircraftId ||
                        mandatoryFerry
                      }
                      title={
                        mandatoryFerry
                          ? t('realtime.transitions.mandatoryFerryCannotCancelHint')
                          : undefined
                      }
                      onClick={() => {
                        void handleCancelTransition(tail.aircraftId);
                      }}
                      className="rounded-[4px] border border-[#DF7474]/55 bg-[#DF7474]/14 px-2 py-0.5 text-[11px] font-semibold text-[#F4B6B6] hover:bg-[#DF7474]/24 disabled:cursor-not-allowed disabled:opacity-45"
                    >
                      {cancelingTailId === tail.aircraftId
                        ? t('states.updating')
                        : t('realtime.transitions.cancelAction')}
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </div>
  );
}
