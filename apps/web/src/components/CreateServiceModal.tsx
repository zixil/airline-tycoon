import {
  asAirportId,
  getAircraftConfiguredSeats,
  hasRealAircraftPhysics,
  type AirportId,
  type PublicAirportView,
  type WorldSummaryResponse,
} from '@airline-tycoon/shared';
import { useCallback, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useFleetQuery, usePlanProjectionQuery } from '../api/index.js';
import { formatDistanceKm, formatIntegerCount } from '../i18n/format.js';
import type { SupportedLocale } from '../i18n/index.js';
import { greatCircleDistanceKm } from '../map/airportLabels.js';
import {
  evaluateLegDispatchTelemetry,
  findMaxLegalBoardedPassengers,
} from '../screens/aircraftPhysicsUi.js';
import { useAppStore, type RouteLoopPattern } from '../state/useAppStore.js';
import { AirportPicker, type AirportEligibilityResult } from './AirportPicker.js';
import { getAirportByIdMap, isAirportOperationalForBase } from './airportSearch.js';
import { GameDialog } from './GameDialog.js';
import { StatusBadge } from './UiPrimitives.js';

export interface CreateServiceModalProps {
  readonly open: boolean;
  readonly initialOriginId: AirportId | null;
  readonly initialDestinationId: AirportId | null;
  readonly world: WorldSummaryResponse;
  readonly airports: readonly PublicAirportView[];
  readonly locale: SupportedLocale;
  readonly suspendedForMapPick: boolean;
  readonly onClose: () => void;
  readonly onOpenInSchedule: () => void;
}

type CreateServiceModalInnerProps = Omit<CreateServiceModalProps, 'open'>;

const PLANNED_PREFIX = 'planned:';
const ELIGIBLE_OK: AirportEligibilityResult = Object.freeze({ eligible: true });

function CreateServiceModalInner({
  initialOriginId,
  initialDestinationId,
  world,
  airports,
  locale,
  suspendedForMapPick,
  onClose,
  onOpenInSchedule,
}: CreateServiceModalInnerProps) {
  const { t } = useTranslation('common');
  const recentAirportIds = useAppStore((s) => s.recentAirportIds);
  const recordRecentAirport = useAppStore((s) => s.recordRecentAirport);
  const startMapPick = useAppStore((s) => s.startMapPick);
  const patchRouteEditorDraft = useAppStore((s) => s.patchRouteEditorDraft);

  const fleetQuery = useFleetQuery(world.worldId, world.stateVersion);
  const planProjectionQuery = usePlanProjectionQuery(
    world.worldId,
    world.stateVersion,
    world.planQueueRevision ?? 0,
  );

  const airportById = useMemo(() => getAirportByIdMap(airports), [airports]);
  const ownedBaseIds = useMemo(
    () =>
      world.player.operatingBaseIds.length > 0
        ? world.player.operatingBaseIds
        : [world.player.homeAirportId],
    [world.player.homeAirportId, world.player.operatingBaseIds],
  );
  const plannedBaseIds = useMemo(
    () =>
      (planProjectionQuery.data?.plannedOperatingBaseIds ?? []).filter(
        (id) => !ownedBaseIds.includes(id),
      ),
    [ownedBaseIds, planProjectionQuery.data?.plannedOperatingBaseIds],
  );

  const ownedFleet = useMemo(
    () => (fleetQuery.data?.fleet ?? []).filter((ac) => ac.lifecycle !== 'sold'),
    [fleetQuery.data?.fleet],
  );
  const plannedFleet = useMemo(
    () => planProjectionQuery.data?.plannedFleet ?? [],
    [planProjectionQuery.data?.plannedFleet],
  );
  const aircraftTypes = useMemo(
    () => fleetQuery.data?.aircraftTypes ?? [],
    [fleetQuery.data?.aircraftTypes],
  );
  const aircraftTypeById = useMemo(() => {
    const map = new Map(aircraftTypes.map((at) => [at.id, at] as const));
    return map;
  }, [aircraftTypes]);

  const defaultOrigin = initialOriginId ?? ownedBaseIds[0] ?? '';
  const [stops, setStops] = useState<readonly AirportId[]>(() => {
    const list: AirportId[] = [];
    if (defaultOrigin) list.push(asAirportId(defaultOrigin));
    if (initialDestinationId && initialDestinationId !== defaultOrigin) {
      list.push(initialDestinationId);
    }
    return list;
  });
  const [loopPattern, setLoopPattern] = useState<RouteLoopPattern>('out_and_back');
  const [fareDollars, setFareDollars] = useState<string>('240');
  const [selectedAircraftChoice, setSelectedAircraftChoice] = useState<string>('');

  const originId = stops[0] ?? '';
  const destinationId = stops[1] ?? '';

  const effectiveAircraftSelection = useMemo(() => {
    if (selectedAircraftChoice) return selectedAircraftChoice;
    if (ownedFleet[0]) return ownedFleet[0].id;
    if (plannedFleet[0]) return `${PLANNED_PREFIX}${plannedFleet[0].planningKey}`;
    if (aircraftTypes[0]) return `type:${aircraftTypes[0].id}`;
    return '';
  }, [aircraftTypes, ownedFleet, plannedFleet, selectedAircraftChoice]);

  const activeAircraftSpec = useMemo(() => {
    if (effectiveAircraftSelection.startsWith(PLANNED_PREFIX)) {
      const key = effectiveAircraftSelection.slice(PLANNED_PREFIX.length);
      const pf = plannedFleet.find((item) => item.planningKey === key);
      const acType = pf ? aircraftTypeById.get(pf.typeId) : undefined;
      return acType ? { acType, cabinConfig: pf?.cabinConfig, isPlanned: true } : null;
    }
    if (effectiveAircraftSelection.startsWith('type:')) {
      const typeId = effectiveAircraftSelection.slice('type:'.length);
      const acType = aircraftTypeById.get(typeId as never);
      return acType ? { acType, cabinConfig: undefined, isPlanned: false } : null;
    }
    const owned = ownedFleet.find((ac) => ac.id === effectiveAircraftSelection);
    if (owned) {
      const acType = aircraftTypeById.get(owned.typeId);
      return acType ? { acType, cabinConfig: owned.cabinConfig, isPlanned: false } : null;
    }
    const fallbackType = aircraftTypes[0];
    return fallbackType ? { acType: fallbackType, cabinConfig: undefined, isPlanned: false } : null;
  }, [aircraftTypeById, aircraftTypes, effectiveAircraftSelection, ownedFleet, plannedFleet]);

  // Hoisted eligibility strings (P0-3.2: never call t() inside per-airport loops).
  const zeroCapReason = t('airports.establishDisabledZeroCap');
  const zeroCapIneligible = useMemo<AirportEligibilityResult>(
    () => ({ eligible: false, reason: zeroCapReason }),
    [zeroCapReason],
  );
  const isOperationalAirport = useCallback(
    (ap: PublicAirportView): boolean => isAirportOperationalForBase(ap),
    [],
  );
  const evaluateOperationalAirport = useCallback(
    (ap: PublicAirportView): AirportEligibilityResult =>
      isAirportOperationalForBase(ap) ? ELIGIBLE_OK : zeroCapIneligible,
    [zeroCapIneligible],
  );

  // Live aircraftEnvelope dispatch feasibility preview across consecutive stops (shared solver).
  const legPreviews = useMemo(() => {
    if (!activeAircraftSpec || stops.length < 2) return [];
    const configuredSeats = getAircraftConfiguredSeats(
      activeAircraftSpec.acType,
      activeAircraftSpec.cabinConfig,
    );
    const results: {
      readonly key: string;
      readonly fromIata: string;
      readonly toIata: string;
      readonly distanceMeters: number;
      readonly allowed: boolean;
      readonly maxLegalPassengers: number | null;
      readonly configuredSeats: number;
      readonly reason: string | null;
    }[] = [];

    for (let i = 0; i + 1 < stops.length; i += 1) {
      const fromId = stops[i];
      const toId = stops[i + 1];
      if (!fromId || !toId || fromId === toId) continue;
      const fromAp = airportById.get(fromId);
      const toAp = airportById.get(toId);
      if (!fromAp || !toAp) continue;
      const distanceMeters = Math.round(
        greatCircleDistanceKm(
          { lon: fromAp.longitudeMicrodeg / 1_000_000, lat: fromAp.latitudeMicrodeg / 1_000_000 },
          { lon: toAp.longitudeMicrodeg / 1_000_000, lat: toAp.latitudeMicrodeg / 1_000_000 },
        ) * 1000,
      );

      if (hasRealAircraftPhysics(activeAircraftSpec.acType)) {
        const telemetry = evaluateLegDispatchTelemetry({
          aircraftType: activeAircraftSpec.acType,
          cabinConfig: activeAircraftSpec.cabinConfig,
          origin: fromAp,
          destination: toAp,
          distanceMeters,
        });
        let allowed = telemetry.feasible;
        let maxLegalPassengers: number | null = null;
        let reason: string | null = telemetry.bottleneck;
        if (!telemetry.feasible) {
          const capRes = findMaxLegalBoardedPassengers({
            aircraftType: activeAircraftSpec.acType,
            cabinConfig: activeAircraftSpec.cabinConfig,
            origin: fromAp,
            destination: toAp,
            distanceMeters,
          });
          if (capRes.feasible) {
            allowed = true;
            maxLegalPassengers = capRes.maxPassengers;
            reason = null;
          } else {
            reason = capRes.reason;
          }
        }
        results.push({
          key: `${fromId}->${toId}:${String(i)}`,
          fromIata: fromAp.iataCode,
          toIata: toAp.iataCode,
          distanceMeters,
          allowed,
          maxLegalPassengers,
          configuredSeats,
          reason,
        });
      } else {
        const rangeOk = distanceMeters <= activeAircraftSpec.acType.rangeMeters;
        const origRunwayOk =
          fromAp.longestRunwayMeters >= activeAircraftSpec.acType.minRunwayLengthMeters;
        const destRunwayOk =
          toAp.longestRunwayMeters >= activeAircraftSpec.acType.minRunwayLengthMeters;
        const allowed = rangeOk && origRunwayOk && destRunwayOk;
        const reason = !rangeOk
          ? 'range_exceeded'
          : !origRunwayOk || !destRunwayOk
            ? 'runway_too_short'
            : null;
        results.push({
          key: `${fromId}->${toId}:${String(i)}`,
          fromIata: fromAp.iataCode,
          toIata: toAp.iataCode,
          distanceMeters,
          allowed,
          maxLegalPassengers: null,
          configuredSeats,
          reason,
        });
      }
    }
    return results;
  }, [activeAircraftSpec, airportById, stops]);

  const handleOriginChange = (val: string) => {
    if (!val) return;
    const nextOrigin = asAirportId(val);
    recordRecentAirport(nextOrigin);
    setStops((prev) => {
      const rest = prev.slice(1).filter((id) => id !== nextOrigin);
      return [nextOrigin, ...rest];
    });
  };

  const handleDestinationChange = (val: string) => {
    if (!val) return;
    const nextDest = asAirportId(val);
    recordRecentAirport(nextDest);
    setStops((prev) => {
      const first = prev[0];
      if (!first) return [nextDest];
      if (first === nextDest) return [first];
      const tail = prev.slice(2).filter((id) => id !== nextDest);
      return [first, nextDest, ...tail];
    });
  };

  const handleStartMapPick = () => {
    startMapPick({
      mode: 'stop_chain',
      title: t('createService.mapPickTitle'),
      instruction: t('createService.mapPickInstruction'),
      initialSelectedIds: stops,
      minCount: 2,
      maxCount: 5,
      loopPattern,
      onConfirm: (pickedIds) => {
        if (pickedIds.length >= 2) {
          setStops(pickedIds);
        }
      },
    });
  };

  const handleHandoffToSchedule = () => {
    if (stops.length < 2) return;
    const serviceOverrides: Record<string, { readonly fareDollars: string }> = {};
    for (let i = 0; i + 1 < stops.length; i += 1) {
      const a = stops[i];
      const b = stops[i + 1];
      if (a && b && a !== b) {
        serviceOverrides[`${a}->${b}`] = { fareDollars };
        if (loopPattern === 'out_and_back') {
          serviceOverrides[`${b}->${a}`] = { fareDollars };
        }
      }
    }
    if (loopPattern === 'circular' && stops.length >= 3) {
      const last = stops[stops.length - 1];
      const first = stops[0];
      if (last && first && last !== first) {
        serviceOverrides[`${last}->${first}`] = { fareDollars };
      }
    }

    const isBuyNew = effectiveAircraftSelection.startsWith('type:');
    patchRouteEditorDraft({
      assignmentMode: isBuyNew ? 'buy_and_schedule' : 'existing',
      ...(isBuyNew
        ? { buyTypeId: effectiveAircraftSelection.slice('type:'.length) }
        : effectiveAircraftSelection
          ? { aircraftId: effectiveAircraftSelection }
          : {}),
      structureMode: 'chain',
      loopPattern,
      stopAirportIds: [...stops],
      serviceOverrides,
    });
    onClose();
    onOpenInSchedule();
  };

  const canProceed = stops.length >= 2 && stops[0] !== stops[1];

  return (
    <GameDialog
      open
      suspendedForMapPick={suspendedForMapPick}
      titleId="create-service-modal-title"
      testId="create-service-modal"
      maxWidthClass="max-w-xl"
      onClose={onClose}
    >
      {/* Header */}
      <div className="flex items-start justify-between gap-3 border-b border-[var(--border-subtle)] px-5 py-3.5">
        <div>
          <h2
            id="create-service-modal-title"
            className="text-base font-semibold text-[var(--text-primary)]"
          >
            {t('createService.title')}
          </h2>
          <p className="mt-0.5 text-xs text-[var(--text-secondary)]">
            {t('createService.subtitle')}
          </p>
        </div>
        <button
          type="button"
          data-testid="create-service-close-btn"
          aria-label={t('saves.closeAction')}
          onClick={onClose}
          className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]"
        >
          ✕
        </button>
      </div>

      {/* Body */}
      <div className="min-h-0 flex-1 space-y-3.5 overflow-y-auto px-5 py-4 text-xs">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
              {t('createService.originLabel')}
            </label>
            <AirportPicker
              testId="create-service-origin-picker"
              airports={airports}
              value={originId}
              onChange={handleOriginChange}
              locale={locale}
              ownedBaseIds={ownedBaseIds}
              plannedBaseIds={plannedBaseIds}
              recentAirportIds={recentAirportIds}
              isAirportEligible={isOperationalAirport}
              evaluateEligibility={evaluateOperationalAirport}
            />
          </div>

          <div>
            <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
              {t('createService.destinationLabel')}
            </label>
            <AirportPicker
              testId="create-service-destination-picker"
              airports={airports}
              value={destinationId}
              onChange={handleDestinationChange}
              locale={locale}
              ownedBaseIds={ownedBaseIds}
              plannedBaseIds={plannedBaseIds}
              recentAirportIds={recentAirportIds}
              isAirportEligible={isOperationalAirport}
              evaluateEligibility={evaluateOperationalAirport}
            />
          </div>
        </div>

        {/* Multi-stop Map Pick Chain Summary */}
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2.5">
          <div className="min-w-0">
            <div className="text-[11px] text-[var(--text-secondary)]">
              {t('createService.stopChainLabel')}
            </div>
            <div
              data-testid="create-service-stop-chain-preview"
              className="mt-0.5 font-mono text-xs font-semibold text-[var(--text-primary)]"
            >
              {stops.length > 0
                ? stops
                    .map((id) => airportById.get(id)?.iataCode ?? id)
                    .join(' → ')
                : t('createService.noStopsYet')}
            </div>
          </div>
          <button
            type="button"
            data-testid="create-service-pick-on-map-btn"
            onClick={handleStartMapPick}
            className="at-accent-outline rounded-[4px] border px-3 py-1 text-xs font-semibold"
          >
            {t('createService.pickOnMapAction')}
          </button>
        </div>

        {/* Aircraft & Loop/Fare */}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div className="sm:col-span-2">
            <label
              htmlFor="create-service-aircraft-select"
              className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]"
            >
              {t('createService.aircraftLabel')}
            </label>
            <select
              id="create-service-aircraft-select"
              data-testid="create-service-aircraft-select"
              value={effectiveAircraftSelection}
              onChange={(e) => {
                setSelectedAircraftChoice(e.target.value);
              }}
              className="w-full rounded border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
            >
              {ownedFleet.length > 0 && (
                <optgroup label={t('createService.ownedFleetGroup')}>
                  {ownedFleet.map((ac) => (
                    <option key={ac.id} value={ac.id}>
                      {ac.id} · {ac.typeId} ({airportById.get(ac.maintenanceBaseId)?.iataCode ?? ac.maintenanceBaseId})
                    </option>
                  ))}
                </optgroup>
              )}
              {plannedFleet.length > 0 && (
                <optgroup label={t('createService.plannedFleetGroup')}>
                  {plannedFleet.map((pf) => (
                    <option key={pf.planningKey} value={`${PLANNED_PREFIX}${pf.planningKey}`}>
                      {pf.batchRef} · {pf.typeId} ({t('routesPortfolio.statusQueued')})
                    </option>
                  ))}
                </optgroup>
              )}
              {aircraftTypes.length > 0 && (
                <optgroup label={t('createService.catalogPreviewGroup')}>
                  {aircraftTypes.slice(0, 20).map((at) => (
                    <option key={at.id} value={`type:${at.id}`}>
                      {at.name} ({at.modelCode})
                    </option>
                  ))}
                </optgroup>
              )}
            </select>
          </div>

          <div>
            <label
              htmlFor="create-service-fare-input"
              className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]"
            >
              {t('createService.initialFareLabel')}
            </label>
            <input
              id="create-service-fare-input"
              data-testid="create-service-fare-input"
              type="text"
              inputMode="decimal"
              value={fareDollars}
              onChange={(e) => {
                setFareDollars(e.target.value);
              }}
              className="w-full rounded border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)] tabular-nums"
            />
          </div>
        </div>

        <div className="flex items-center gap-2">
          <span className="text-[11px] text-[var(--text-secondary)]">
            {t('createService.loopPatternLabel')}:
          </span>
          {(
            [
              { id: 'out_and_back', label: t('createService.loopOutAndBack') },
              { id: 'circular', label: t('createService.loopCircular') },
            ] as const
          ).map((opt) => (
            <button
              key={opt.id}
              type="button"
              onClick={() => {
                setLoopPattern(opt.id);
              }}
              className={`rounded border px-2.5 py-1 text-[11px] font-medium ${
                loopPattern === opt.id
                  ? 'at-accent-btn border-transparent font-semibold'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-workspace)] text-[var(--text-secondary)]'
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>

        {/* Live aircraftEnvelope Dispatch Preview */}
        {legPreviews.length > 0 && (
          <div
            data-testid="create-service-dispatch-preview"
            className="space-y-1.5 rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-3"
          >
            <div className="font-semibold text-[var(--text-primary)]">
              {t('createService.dispatchPreviewTitle')}
            </div>
            {legPreviews.map((leg) => (
              <div
                key={leg.key}
                className="flex flex-wrap items-center justify-between gap-2 text-[11px]"
              >
                <span className="font-mono text-[var(--text-primary)]">
                  {leg.fromIata} → {leg.toIata} · {formatDistanceKm(leg.distanceMeters, locale)}
                </span>
                <div className="flex items-center gap-1.5">
                  {leg.allowed ? (
                    <StatusBadge
                      tone={
                        leg.maxLegalPassengers !== null &&
                        leg.maxLegalPassengers < leg.configuredSeats
                          ? 'warning'
                          : 'success'
                      }
                      label={
                        leg.maxLegalPassengers !== null &&
                        leg.maxLegalPassengers < leg.configuredSeats
                          ? t('createService.dispatchCapRequired', {
                              cap: formatIntegerCount(leg.maxLegalPassengers, locale),
                              seats: formatIntegerCount(leg.configuredSeats, locale),
                            })
                          : t('createService.dispatchFeasible')
                      }
                    />
                  ) : (
                    <StatusBadge
                      tone="danger"
                      label={t('createService.dispatchInfeasible', {
                        reason: leg.reason ?? 'ENVELOPE',
                      })}
                    />
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Footer */}
      <div className="flex items-center justify-between gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] px-5 py-3">
        <button
          type="button"
          onClick={onClose}
          className="rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)]"
        >
          {t('saves.cancelAction')}
        </button>

        <button
          type="button"
          data-testid="create-service-open-schedule-btn"
          disabled={!canProceed}
          onClick={handleHandoffToSchedule}
          className="at-accent-btn rounded-[5px] px-4 py-1.5 text-xs font-semibold transition disabled:cursor-not-allowed disabled:opacity-50"
        >
          {t('createService.openInScheduleAction')}
        </button>
      </div>
    </GameDialog>
  );
}

export function CreateServiceModal(props: CreateServiceModalProps) {
  if (!props.open) {
    return null;
  }
  return <CreateServiceModalInner {...props} />;
}
