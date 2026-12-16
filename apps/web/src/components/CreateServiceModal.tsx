import {
  asAirportId,
  asBatchId,
  asCommandId,
  asServiceId,
  asThroughServiceId,
  getAircraftConfiguredSeats,
  hasRealAircraftPhysics,
  type AirportId,
  type CommandEnvelope,
  type PublicAirportView,
  type RotationTemplate,
  type WorldSummaryResponse,
} from '@airline-tycoon/shared';
import { useCallback, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ApiClientError,
  useFleetQuery,
  usePlanProjectionQuery,
  useRoutesQuery,
  useSubmitCommandBatchMutation,
} from '../api/index.js';
import { formatDistanceKm, formatIntegerCount } from '../i18n/format.js';
import type { SupportedLocale } from '../i18n/index.js';
import { greatCircleDistanceKm } from '../map/airportLabels.js';
import {
  evaluateLegDispatchTelemetry,
  findMaxLegalBoardedPassengers,
} from '../screens/aircraftPhysicsUi.js';
import {
  findPendingSchedulePlanForCommittedTail,
  hasMatchingThroughLegChainInRotations,
  resolveEffectiveOwnServicesFromPlans,
} from '../screens/pendingPlanCompiler.js';
import {
  MAX_THROUGH_DWELL_MINUTES,
  derivePhysicalServicesForLegs,
  deriveThroughOffersForLegs,
  expandStopChainToLegs,
} from '../screens/scheduleHelpers.js';
import {
  useAppStore,
  type RouteLoopPattern,
  type ServiceDraftOverride,
} from '../state/useAppStore.js';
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
  const openScheduleWithIntent = useAppStore((s) => s.openScheduleWithIntent);
  const openMultiAircraftModal = useAppStore((s) => s.openMultiAircraftModal);
  const upsertWorldCorridorDraft = useAppStore((s) => s.upsertWorldCorridorDraft);
  const setLastError = useAppStore((s) => s.setLastError);

  const fleetQuery = useFleetQuery(world.worldId, world.stateVersion);
  const routesQuery = useRoutesQuery(world.worldId, world.stateVersion, 'own');
  const planProjectionQuery = usePlanProjectionQuery(
    world.worldId,
    world.stateVersion,
    world.planQueueRevision ?? 0,
  );
  const submitMutation = useSubmitCommandBatchMutation(world.worldId);
  const seqRef = useRef(1);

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
  const [legOverrides, setLegOverrides] = useState<
    Readonly<Record<string, ServiceDraftOverride>>
  >({});
  const [selectedAircraftChoice, setSelectedAircraftChoice] = useState<string>('');

  const originId = stops[0] ?? '';
  const destinationId = stops[1] ?? '';

  const effectiveAircraftSelection = useMemo(() => {
    if (selectedAircraftChoice) return selectedAircraftChoice;
    if (ownedFleet[0]) return ownedFleet[0].id;
    if (plannedFleet[0]) return `${PLANNED_PREFIX}${plannedFleet[0].planningKey}`;
    if (aircraftTypes[0]) return `type:${aircraftTypes[0].id}`;
    return 'none';
  }, [aircraftTypes, ownedFleet, plannedFleet, selectedAircraftChoice]);

  const activeAircraftSpec = useMemo(() => {
    if (effectiveAircraftSelection === 'none') {
      return null;
    }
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

  const effectiveOwnNetwork = useMemo(
    () =>
      resolveEffectiveOwnServicesFromPlans({
        committedServices: routesQuery.data?.services ?? [],
        committedThroughServices: routesQuery.data?.throughServices ?? [],
        pendingPlans: planProjectionQuery.data?.pendingPlans ?? [],
        airlineId: world.playerAirlineId,
      }),
    [
      planProjectionQuery.data?.pendingPlans,
      routesQuery.data?.services,
      routesQuery.data?.throughServices,
      world.playerAirlineId,
    ],
  );

  const expandedChainLegs = useMemo(
    () => expandStopChainToLegs(stops, loopPattern, 45),
    [loopPattern, stops],
  );

  const effectiveServiceOverrides = useMemo(() => {
    const merged: Record<string, ServiceDraftOverride> = {};
    for (const leg of expandedChainLegs) {
      const custom = legOverrides[leg.pairKey];
      merged[leg.pairKey] = {
        ...(custom?.serviceId !== undefined ? { serviceId: custom.serviceId } : {}),
        fareDollars:
          custom?.fareDollars !== undefined && custom.fareDollars.trim().length > 0
            ? custom.fareDollars
            : fareDollars,
        ...(custom?.maxBoardedPassengers !== undefined
          ? { maxBoardedPassengers: custom.maxBoardedPassengers }
          : {}),
      };
    }
    return merged;
  }, [expandedChainLegs, fareDollars, legOverrides]);

  const resolvedServices = useMemo(
    () =>
      derivePhysicalServicesForLegs({
        legs: expandedChainLegs,
        existingOwnServices: effectiveOwnNetwork.services,
        airportById,
        aircraftType: activeAircraftSpec?.acType ?? null,
        aircraftCabinConfig: activeAircraftSpec?.cabinConfig,
        overrides: effectiveServiceOverrides,
      }),
    [
      activeAircraftSpec?.acType,
      activeAircraftSpec?.cabinConfig,
      airportById,
      effectiveOwnNetwork.services,
      effectiveServiceOverrides,
      expandedChainLegs,
    ],
  );

  const throughOffers = useMemo(
    () =>
      deriveThroughOffersForLegs({
        legs: expandedChainLegs,
        resolvedServices,
        existingThroughServices: effectiveOwnNetwork.throughServices,
        airportById,
        overrides: {},
      }),
    [airportById, effectiveOwnNetwork.throughServices, expandedChainLegs, resolvedServices],
  );

  const activeAndQueuedRotations = useMemo<readonly RotationTemplate[]>(() => {
    const pendingPlans = planProjectionQuery.data?.pendingPlans ?? [];
    const list: RotationTemplate[] = [];
    for (const ac of ownedFleet) {
      const pendingMatch = findPendingSchedulePlanForCommittedTail(ac.id, pendingPlans);
      if (pendingMatch) {
        list.push(...pendingMatch.rotations);
      } else {
        const latestRev =
          ac.pendingRevisions[ac.pendingRevisions.length - 1] ?? ac.activeRevision;
        if (latestRev) {
          list.push(...latestRev.rotations);
        }
      }
    }
    for (const pf of plannedFleet) {
      if (pf.plannedScheduleRevision) {
        list.push(...pf.plannedScheduleRevision.rotations);
      }
    }
    return list;
  }, [ownedFleet, planProjectionQuery.data?.pendingPlans, plannedFleet]);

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

  const persistCorridorDraft = () => {
    if (stops.length < 2) return;
    upsertWorldCorridorDraft(world.worldId, {
      corridorId: `${loopPattern}:${stops.join('->')}`,
      stopAirportIds: [...stops],
      loopPattern,
      serviceOverrides: effectiveServiceOverrides,
      throughOverrides: {},
    });
  };

  const handleSaveToRouteBookOnly = async () => {
    if (stops.length < 2 || resolvedServices.length === 0) return;
    setLastError(null);
    const seq = seqRef.current;
    seqRef.current += 1;
    const tag = `routebook-${String(world.stateVersion)}-${String(seq)}`;

    const commands: CommandEnvelope[] = [];
    for (let i = 0; i < resolvedServices.length; i += 1) {
      const svc = resolvedServices[i];
      if (!svc) continue;
      commands.push({
        id: asCommandId(`cmd-${tag}-svc-${String(i + 1)}`),
        worldId: world.worldId,
        airlineId: world.playerAirlineId,
        expectedVersion: world.stateVersion,
        command: {
          kind: 'UpsertService',
          serviceId: asServiceId(svc.serviceId),
          originId: svc.originId as AirportId,
          destinationId: svc.destinationId as AirportId,
          fareCents: svc.fareCents,
          ...(svc.maxBoardedPassengers !== null
            ? { maxBoardedPassengers: svc.maxBoardedPassengers }
            : svc.clearsExistingCap
              ? { maxBoardedPassengers: null }
              : {}),
        },
      });
    }

    // Only emit UpsertThroughService immediately if an active/queued schedule already matches <= 180m
    const matchedThrough = throughOffers.filter(
      (offer) =>
        offer.enabled &&
        offer.detourValid &&
        hasMatchingThroughLegChainInRotations(
          offer.legServiceIds,
          activeAndQueuedRotations,
          MAX_THROUGH_DWELL_MINUTES,
        ),
    );
    for (let i = 0; i < matchedThrough.length; i += 1) {
      const offer = matchedThrough[i];
      if (!offer) continue;
      commands.push({
        id: asCommandId(`cmd-${tag}-thru-${String(i + 1)}`),
        worldId: world.worldId,
        airlineId: world.playerAirlineId,
        expectedVersion: world.stateVersion,
        command: {
          kind: 'UpsertThroughService',
          throughServiceId: asThroughServiceId(offer.throughServiceId),
          legServiceIds: offer.legServiceIds.map((id) => asServiceId(id)),
          fareCents: offer.fareCents,
        },
      });
    }

    try {
      await submitMutation.mutateAsync({
        batch: {
          id: asBatchId(`batch-${tag}`),
          commands,
        },
        expectedQueueRevision: world.planQueueRevision ?? 0,
      });
      persistCorridorDraft();
      onClose();
    } catch (err) {
      if (err instanceof ApiClientError) {
        setLastError(err.toEnvelopeError());
      } else {
        setLastError({ code: 'INTERNAL_ERROR', message: String(err) });
      }
    }
  };

  const handleSaveAndAssignAircraft = () => {
    if (stops.length < 2) return;
    persistCorridorDraft();
    openMultiAircraftModal({
      stopAirportIds: [...stops],
      loopPattern,
      serviceOverrides: effectiveServiceOverrides,
    });
  };

  const handleHandoffToSchedule = () => {
    if (stops.length < 2) return;
    persistCorridorDraft();
    const isBuyNew = effectiveAircraftSelection.startsWith('type:');
    const hasSpecificExisting =
      !isBuyNew &&
      effectiveAircraftSelection !== 'none' &&
      effectiveAircraftSelection.length > 0;
    openScheduleWithIntent({
      source: 'create_service',
      ...(isBuyNew
        ? {
            assignmentMode: 'buy_and_schedule' as const,
            buyTypeId: effectiveAircraftSelection.slice('type:'.length),
          }
        : hasSpecificExisting
          ? {
              assignmentMode: 'existing' as const,
              aircraftId: effectiveAircraftSelection,
            }
          : {}),
      loopPattern,
      stopAirportIds: [...stops],
      serviceOverrides: effectiveServiceOverrides,
    });
    onClose();
    onOpenInSchedule();
  };

  const canProceed = stops.length >= 2 && stops[0] !== stops[1] && resolvedServices.length > 0;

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
              <option value="none">{t('createService.noAircraftOption')}</option>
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

        {/* Directional Commercial Legs & Optional Boarding Cap */}
        {resolvedServices.length > 0 && (
          <div
            data-testid="create-service-directional-pricing"
            className="space-y-2 rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-3"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold text-[var(--text-primary)]">
                {t('createService.directionalPricingTitle')}
              </span>
              <span className="text-[11px] text-[var(--text-secondary)]">
                {t('createService.zeroAircraftHint')}
              </span>
            </div>
            <div className="space-y-1.5">
              {resolvedServices.map((svc) => {
                const capOverride = legOverrides[svc.pairKey]?.maxBoardedPassengers;
                const capText =
                  capOverride !== undefined
                    ? capOverride === null
                      ? ''
                      : String(capOverride)
                    : svc.maxBoardedPassengers !== null
                      ? String(svc.maxBoardedPassengers)
                      : '';
                return (
                  <div
                    key={svc.pairKey}
                    className="grid grid-cols-12 items-center gap-2 text-[11px]"
                  >
                    <div className="col-span-4 font-mono font-semibold text-[var(--text-primary)]">
                      <span className="text-[var(--accent)]">{svc.originIata}</span> →{' '}
                      <span>{svc.destinationIata}</span>
                      <span className="ml-1.5 text-[10px] font-normal text-[var(--text-secondary)]">
                        {svc.serviceId}
                      </span>
                    </div>
                    <div className="col-span-4">
                      <label className="sr-only" htmlFor={`create-svc-fare-${svc.pairKey}`}>
                        {t('routesPortfolio.colFare')}
                      </label>
                      <input
                        id={`create-svc-fare-${svc.pairKey}`}
                        data-testid={`create-service-leg-fare-${svc.pairKey}`}
                        type="text"
                        inputMode="decimal"
                        value={svc.fareDollars}
                        onChange={(e) => {
                          const val = e.target.value;
                          setLegOverrides((prev) => ({
                            ...prev,
                            [svc.pairKey]: {
                              ...prev[svc.pairKey],
                              fareDollars: val,
                            },
                          }));
                        }}
                        placeholder={t('routesPortfolio.colFare')}
                        className="w-full rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 font-mono text-xs text-[var(--text-primary)] tabular-nums"
                      />
                    </div>
                    <div className="col-span-4">
                      <label className="sr-only" htmlFor={`create-svc-cap-${svc.pairKey}`}>
                        {t('createService.boardingCapPlaceholder')}
                      </label>
                      <input
                        id={`create-svc-cap-${svc.pairKey}`}
                        data-testid={`create-service-leg-cap-${svc.pairKey}`}
                        type="number"
                        min={1}
                        step={1}
                        value={capText}
                        onChange={(e) => {
                          const raw = e.target.value.trim();
                          const parsed = raw.length === 0 ? null : Math.max(1, Math.trunc(Number(raw)));
                          setLegOverrides((prev) => ({
                            ...prev,
                            [svc.pairKey]: {
                              ...prev[svc.pairKey],
                              maxBoardedPassengers:
                                parsed !== null && Number.isFinite(parsed) ? parsed : null,
                            },
                          }));
                        }}
                        placeholder={t('createService.boardingCapPlaceholder')}
                        className="w-full rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 font-mono text-xs text-[var(--text-primary)] tabular-nums placeholder:text-[var(--text-muted)]"
                      />
                    </div>
                  </div>
                );
              })}
            </div>
            {stops.length >= 3 && (
              <p
                data-testid="create-service-through-corridor-note"
                className="border-t border-[var(--border-subtle)]/70 pt-1.5 text-[11px] text-[var(--text-secondary)]"
              >
                {t('createService.throughDeferredUntilScheduleNote')}
              </p>
            )}
          </div>
        )}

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
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] px-5 py-3">
        <button
          type="button"
          onClick={onClose}
          className="rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)]"
        >
          {t('saves.cancelAction')}
        </button>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            data-testid="create-service-save-book-btn"
            disabled={!canProceed || submitMutation.isPending}
            onClick={() => {
              void handleSaveToRouteBookOnly();
            }}
            className="rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-3 py-1.5 text-xs font-semibold text-[var(--text-primary)] transition hover:bg-[var(--bg-surface-hover)] disabled:cursor-not-allowed disabled:opacity-50"
          >
            {t('createService.saveRouteBookOnlyAction')}
          </button>

          <button
            type="button"
            data-testid="create-service-assign-aircraft-btn"
            disabled={!canProceed || submitMutation.isPending}
            onClick={handleSaveAndAssignAircraft}
            className="at-accent-outline rounded-[5px] border px-3 py-1.5 text-xs font-semibold transition disabled:cursor-not-allowed disabled:opacity-50"
          >
            {t('createService.saveAndAssignAircraftAction')}
          </button>

          <button
            type="button"
            data-testid="create-service-open-schedule-btn"
            disabled={!canProceed || submitMutation.isPending}
            onClick={handleHandoffToSchedule}
            className="at-accent-btn rounded-[5px] px-4 py-1.5 text-xs font-semibold transition disabled:cursor-not-allowed disabled:opacity-50"
          >
            {t('createService.openInScheduleAction')}
          </button>
        </div>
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
