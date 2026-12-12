import {
  asAircraftId,
  asAirportId,
  asBatchId,
  asCommandId,
  asRevisionId,
  computeConfiguredCabinStats,
  hasRealAircraftPhysics,
  resolveAircraftCabinConfig,
  type AircraftCabinConfig,
  type AircraftTypeFixture,
  type CommandEnvelope,
  type OwnAircraftView,
  type WorldSummaryResponse,
} from '@airline-tycoon/shared';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ApiClientError,
  useAirportsQuery,
  useFleetQuery,
  useSubmitCommandBatchMutation,
} from '../api/index.js';
import { AircraftMarketPicker } from '../components/AircraftMarketPicker.js';
import { CabinConfiguratorModal } from '../components/CabinConfiguratorModal.js';
import { PanelCard, StatusBadge } from '../components/UiPrimitives.js';
import {
  formatDecimalCentsString,
  formatIntegerCount,
  parseDecimalBigInt,
} from '../i18n/format.js';
import type { SupportedLocale } from '../i18n/index.js';
import { useAppStore } from '../state/useAppStore.js';
import { checkBaseAirportAircraftCompatibility } from './aircraftPhysicsUi.js';

export interface FleetScreenProps {
  readonly world: WorldSummaryResponse;
  readonly locale: SupportedLocale;
}

let fleetCmdSeq = 1;
function createFleetSuffix(version: number): string {
  const n = fleetCmdSeq;
  fleetCmdSeq += 1;
  return `${String(version)}-${String(n)}`;
}

export function FleetScreen({ world, locale }: FleetScreenProps) {
  const { t } = useTranslation('common');
  const setActiveScreen = useAppStore((s) => s.setActiveScreen);
  const routeDraftStops = useAppStore((s) => s.routeEditorDraft.stopAirportIds);
  const patchRouteEditorDraft = useAppStore((s) => s.patchRouteEditorDraft);
  const setLastError = useAppStore((s) => s.setLastError);

  const ownedBaseIds = useMemo(
    () =>
      world.player.operatingBaseIds.length > 0
        ? world.player.operatingBaseIds
        : [world.player.homeAirportId],
    [world.player.homeAirportId, world.player.operatingBaseIds],
  );

  const [baseAirportId, setBaseAirportId] = useState<string>(
    ownedBaseIds[0] ?? world.player.homeAirportId,
  );
  const [baseFilter, setBaseFilter] = useState<string>('ALL');
  const [notice, setNotice] = useState<string | null>(null);
  const [configuringAircraftId, setConfiguringAircraftId] = useState<string | null>(null);
  const [rebaseTargetByAircraftId, setRebaseTargetByAircraftId] = useState<
    Record<string, string>
  >({});

  const fleetQuery = useFleetQuery(world.worldId, world.stateVersion);
  const airportsQuery = useAirportsQuery(world.worldId, world.stateVersion);
  const submitMutation = useSubmitCommandBatchMutation(world.worldId);

  const effectiveDeliveryBaseId = ownedBaseIds.includes(asAirportId(baseAirportId))
    ? baseAirportId
    : (ownedBaseIds[0] ?? world.player.homeAirportId);
  const effectiveBaseFilter =
    baseFilter === 'ALL' || ownedBaseIds.includes(asAirportId(baseFilter)) ? baseFilter : 'ALL';

  const nextIdSuffix = () => createFleetSuffix(world.stateVersion);

  const handleBuyAircraft = async (acType: AircraftTypeFixture) => {
    setLastError(null);
    setNotice(null);
    const suffix = nextIdSuffix();
    try {
      const receipt = await submitMutation.mutateAsync({
        id: asBatchId(`batch-buy-${suffix}`),
        commands: [
          {
            id: asCommandId(`cmd-buy-${suffix}`),
            worldId: world.worldId,
            airlineId: world.playerAirlineId,
            expectedVersion: world.stateVersion,
            command: {
              kind: 'BuyAircraft',
              ref: `buy-${suffix}`,
              typeId: acType.id,
              baseId: asAirportId(effectiveDeliveryBaseId),
            },
          },
        ],
      });
      setNotice(
        t('fleet.batchQueuedNotice', {
          batchId: receipt.batchId,
          status: t(`batchStatus.${receipt.status}`),
        }),
      );
    } catch (err) {
      if (err instanceof ApiClientError) {
        setLastError(err.toEnvelopeError());
      } else {
        setLastError({ code: 'INTERNAL_ERROR', message: String(err) });
      }
    }
  };

  const handleSellAircraft = async (ac: OwnAircraftView) => {
    setLastError(null);
    setNotice(null);
    const suffix = nextIdSuffix();
    try {
      const receipt = await submitMutation.mutateAsync({
        id: asBatchId(`batch-sell-${suffix}`),
        commands: [
          {
            id: asCommandId(`cmd-sell-${suffix}`),
            worldId: world.worldId,
            airlineId: world.playerAirlineId,
            expectedVersion: world.stateVersion,
            command: {
              kind: 'SellAircraft',
              aircraftId: asAircraftId(ac.id),
            },
          },
        ],
      });
      setNotice(
        t('fleet.batchQueuedNotice', {
          batchId: receipt.batchId,
          status: t(`batchStatus.${receipt.status}`),
        }),
      );
    } catch (err) {
      if (err instanceof ApiClientError) {
        setLastError(err.toEnvelopeError());
      } else {
        setLastError({ code: 'INTERNAL_ERROR', message: String(err) });
      }
    }
  };

  const handleRetireAircraft = async (ac: OwnAircraftView) => {
    setLastError(null);
    setNotice(null);
    const suffix = nextIdSuffix();
    const nextBoundary = fleetQuery.data?.nextBoundaryMinute ?? world.simMinute;
    const effectiveMinute = Math.max(
      nextBoundary,
      ac.earliestUnfrozenTransitionMinute ?? nextBoundary,
    );
    try {
      const receipt = await submitMutation.mutateAsync({
        id: asBatchId(`batch-retire-${suffix}`),
        commands: [
          {
            id: asCommandId(`cmd-retire-${suffix}`),
            worldId: world.worldId,
            airlineId: world.playerAirlineId,
            expectedVersion: world.stateVersion,
            command: {
              kind: 'RetireAircraft',
              aircraftId: asAircraftId(ac.id),
              effectiveFromMinute: effectiveMinute,
            },
          },
        ],
      });
      setNotice(
        t('fleet.batchQueuedNotice', {
          batchId: receipt.batchId,
          status: t(`batchStatus.${receipt.status}`),
        }),
      );
    } catch (err) {
      if (err instanceof ApiClientError) {
        setLastError(err.toEnvelopeError());
      } else {
        setLastError({ code: 'INTERNAL_ERROR', message: String(err) });
      }
    }
  };

  const handleReconfigureCabin = async (ac: OwnAircraftView, cabinConfig: AircraftCabinConfig) => {
    setLastError(null);
    setNotice(null);
    const suffix = nextIdSuffix();
    try {
      const receipt = await submitMutation.mutateAsync({
        id: asBatchId(`batch-cabin-${suffix}`),
        commands: [
          {
            id: asCommandId(`cmd-cabin-${suffix}`),
            worldId: world.worldId,
            airlineId: world.playerAirlineId,
            expectedVersion: world.stateVersion,
            command: {
              kind: 'ReconfigureAircraftCabin',
              aircraft: { aircraftId: asAircraftId(ac.id) },
              cabinConfig,
            },
          },
        ],
      });
      setConfiguringAircraftId(null);
      setNotice(
        t('fleet.batchQueuedNotice', {
          batchId: receipt.batchId,
          status: t(`batchStatus.${receipt.status}`),
        }),
      );
    } catch (err) {
      if (err instanceof ApiClientError) {
        setLastError(err.toEnvelopeError());
      } else {
        setLastError({ code: 'INTERNAL_ERROR', message: String(err) });
      }
    }
  };

  const handleUnassignSchedule = async (ac: OwnAircraftView) => {
    setLastError(null);
    setNotice(null);
    const suffix = nextIdSuffix();
    const nextBoundary = fleetQuery.data?.nextBoundaryMinute ?? world.simMinute;
    const effectiveMinute = Math.max(
      nextBoundary,
      ac.earliestUnfrozenTransitionMinute ?? nextBoundary,
    );
    try {
      const receipt = await submitMutation.mutateAsync({
        id: asBatchId(`batch-unassign-${suffix}`),
        commands: [
          {
            id: asCommandId(`cmd-unassign-${suffix}`),
            worldId: world.worldId,
            airlineId: world.playerAirlineId,
            expectedVersion: world.stateVersion,
            command: {
              kind: 'SetAircraftSchedule',
              aircraft: { aircraftId: asAircraftId(ac.id) },
              revision: {
                revisionId: asRevisionId(`rev-clear-${ac.id}-${suffix}`),
                effectiveFromMinute: effectiveMinute,
                rotations: [],
              },
            },
          },
        ],
      });
      setNotice(
        t('fleet.batchQueuedNotice', {
          batchId: receipt.batchId,
          status: t(`batchStatus.${receipt.status}`),
        }),
      );
    } catch (err) {
      if (err instanceof ApiClientError) {
        setLastError(err.toEnvelopeError());
      } else {
        setLastError({ code: 'INTERNAL_ERROR', message: String(err) });
      }
    }
  };

  const handleRebaseAircraft = async (
    ac: OwnAircraftView,
    targetBaseId: string,
    clearScheduleFirst: boolean,
  ) => {
    setLastError(null);
    setNotice(null);
    const suffix = nextIdSuffix();
    const nextBoundary = fleetQuery.data?.nextBoundaryMinute ?? world.simMinute;
    const commands: CommandEnvelope[] = [];
    if (clearScheduleFirst) {
      commands.push({
        id: asCommandId(`cmd-clear-${suffix}`),
        worldId: world.worldId,
        airlineId: world.playerAirlineId,
        expectedVersion: world.stateVersion,
        command: {
          kind: 'SetAircraftSchedule',
          aircraft: { aircraftId: asAircraftId(ac.id) },
          revision: {
            revisionId: asRevisionId(`rev-rebase-clear-${ac.id}-${suffix}`),
            effectiveFromMinute: nextBoundary,
            rotations: [],
          },
        },
      });
    }
    commands.push({
      id: asCommandId(`cmd-rebase-${suffix}`),
      worldId: world.worldId,
      airlineId: world.playerAirlineId,
      expectedVersion: world.stateVersion,
      command: {
        kind: 'RebaseAircraft',
        aircraftId: asAircraftId(ac.id),
        newBaseId: asAirportId(targetBaseId),
      },
    });
    try {
      const receipt = await submitMutation.mutateAsync({
        id: asBatchId(`batch-rebase-${suffix}`),
        commands,
      });
      setNotice(
        t('fleet.batchQueuedNotice', {
          batchId: receipt.batchId,
          status: t(`batchStatus.${receipt.status}`),
        }),
      );
    } catch (err) {
      if (err instanceof ApiClientError) {
        setLastError(err.toEnvelopeError());
      } else {
        setLastError({ code: 'INTERNAL_ERROR', message: String(err) });
      }
    }
  };

  const aircraftTypes = useMemo(
    () => fleetQuery.data?.aircraftTypes ?? [],
    [fleetQuery.data?.aircraftTypes],
  );
  const aircraftTypeById = useMemo(() => {
    const map = new Map<string, AircraftTypeFixture>();
    for (const acType of aircraftTypes) {
      map.set(acType.id, acType);
    }
    return map;
  }, [aircraftTypes]);
  const ownedFleet = useMemo(() => fleetQuery.data?.fleet ?? [], [fleetQuery.data?.fleet]);
  const airports = useMemo(() => airportsQuery.data?.airports ?? [], [airportsQuery.data?.airports]);

  const configuringAircraft = useMemo(
    () =>
      configuringAircraftId
        ? (ownedFleet.find((ac) => ac.id === configuringAircraftId) ?? null)
        : null,
    [configuringAircraftId, ownedFleet],
  );
  const configuringAircraftType = useMemo(() => {
    if (!configuringAircraft) return null;
    const found = aircraftTypeById.get(configuringAircraft.typeId);
    return found && hasRealAircraftPhysics(found) ? found : null;
  }, [aircraftTypeById, configuringAircraft]);

  const airportById = useMemo(() => {
    const map = new Map<string, (typeof airports)[number]>();
    for (const ap of airports) {
      map.set(ap.id, ap);
    }
    return map;
  }, [airports]);

  const filteredOwnedFleet = useMemo(() => {
    if (effectiveBaseFilter === 'ALL') return ownedFleet;
    return ownedFleet.filter((ac) => ac.maintenanceBaseId === effectiveBaseFilter);
  }, [effectiveBaseFilter, ownedFleet]);

  return (
    <div className="space-y-4" data-testid="fleet-screen">
      {notice && (
        <div
          data-testid="fleet-batch-notice"
          className="rounded-lg border border-emerald-700/60 bg-emerald-950/50 px-3 py-2 text-xs text-emerald-200"
        >
          {notice}
        </div>
      )}

      <PanelCard
        title={t('fleet.catalogTitle')}
        actions={
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <label htmlFor="fleet-delivery-base" className="text-slate-300">
              {t('fleet.baseSelectLabel')}
            </label>
            <select
              id="fleet-delivery-base"
              data-testid="fleet-delivery-base"
              value={effectiveDeliveryBaseId}
              onChange={(e) => {
                setBaseAirportId(e.target.value);
              }}
              className="rounded border border-slate-700 bg-slate-950 px-2 py-1 text-slate-100"
            >
              {ownedBaseIds.map((baseId) => {
                const ap = airportById.get(baseId);
                return (
                  <option key={baseId} value={baseId}>
                    {ap ? `${ap.iataCode} — ${ap.name}` : baseId}
                  </option>
                );
              })}
            </select>
            <button
              type="button"
              data-testid="fleet-open-base-link"
              onClick={() => {
                setActiveScreen('airports');
              }}
              className="rounded border border-sky-700/80 bg-sky-950/60 px-2.5 py-1 text-xs font-medium text-sky-200 hover:bg-sky-900/70"
            >
              {t('fleet.openNewBaseLink')}
            </button>
          </div>
        }
      >
        {fleetQuery.isLoading ? (
          <p className="text-sm text-slate-400">{t('states.loading')}</p>
        ) : (
          <AircraftMarketPicker
            aircraftTypes={aircraftTypes}
            locale={locale}
            actionMode="buy"
            actionPending={submitMutation.isPending}
            onAction={(acType) => {
              void handleBuyAircraft(acType);
            }}
          />
        )}
      </PanelCard>

      <PanelCard
        title={t('fleet.ownedTitle')}
        actions={
          ownedBaseIds.length > 0 ? (
            <div className="flex items-center gap-2 text-xs">
              <label htmlFor="fleet-base-filter" className="text-slate-300">
                {t('fleet.baseFilterLabel')}
              </label>
              <select
                id="fleet-base-filter"
                data-testid="fleet-base-filter"
                value={effectiveBaseFilter}
                onChange={(e) => {
                  setBaseFilter(e.target.value);
                }}
                className="rounded border border-slate-700 bg-slate-950 px-2 py-1 text-slate-100"
              >
                <option value="ALL">
                  {t('fleet.baseFilterAll', { count: ownedBaseIds.length })}
                </option>
                {ownedBaseIds.map((baseId) => {
                  const ap = airportById.get(baseId);
                  return (
                    <option key={baseId} value={baseId}>
                      {ap ? `${ap.iataCode} — ${ap.name}` : baseId}
                    </option>
                  );
                })}
              </select>
            </div>
          ) : undefined
        }
      >
        {ownedFleet.length === 0 ? (
          <p className="text-sm text-slate-400" data-testid="fleet-empty">
            {t('fleet.noOwnedAircraft')}
          </p>
        ) : filteredOwnedFleet.length === 0 ? (
          <p className="text-sm text-slate-400" data-testid="fleet-filter-empty">
            {t('fleet.noOwnedAircraftInBase')}
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs" data-testid="owned-fleet-table">
              <thead className="border-b border-slate-800 text-slate-400">
                <tr>
                  <th className="py-2 pr-3">{t('fleet.colAircraftId')}</th>
                  <th className="py-2 pr-3">{t('fleet.colModel')}</th>
                  <th className="py-2 pr-3">{t('fleet.colCabin')}</th>
                  <th className="py-2 pr-3">{t('fleet.colBase')}</th>
                  <th className="py-2 pr-3">{t('fleet.colAge')}</th>
                  <th className="py-2 pr-3">{t('fleet.colLifecycle')}</th>
                  <th className="py-2 pr-3">{t('fleet.colSafeTransition')}</th>
                  <th className="py-2">{t('fleet.colOwnedActions')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {filteredOwnedFleet.map((ac) => {
                  const netBook =
                    parseDecimalBigInt(ac.purchasePriceCents) -
                    parseDecimalBigInt(ac.accumulatedDepreciationCents);
                  const baseAirport = airportById.get(ac.maintenanceBaseId);
                  const currentAirport = airportById.get(ac.currentAirportId);
                  const acType = aircraftTypeById.get(ac.typeId);
                  const realType = acType && hasRealAircraftPhysics(acType) ? acType : null;
                  const resolvedCabin = realType
                    ? resolveAircraftCabinConfig(realType, ac.cabinConfig)
                    : null;
                  const cabinStats =
                    realType && resolvedCabin
                      ? computeConfiguredCabinStats(realType, resolvedCabin.sections)
                      : null;

                  const nextBoundary = fleetQuery.data?.nextBoundaryMinute ?? world.simMinute;
                  const orderedRevs = [
                    ...(ac.activeRevision ? [ac.activeRevision] : []),
                    ...ac.pendingRevisions,
                  ].sort((a, b) => a.effectiveFromMinute - b.effectiveFromMinute);
                  let governingAtBoundary: (typeof orderedRevs)[number] | null = null;
                  let hasFutureRotations = false;
                  for (const rev of orderedRevs) {
                    if (rev.effectiveFromMinute <= nextBoundary) {
                      governingAtBoundary = rev;
                    } else if (rev.rotations.length > 0) {
                      hasFutureRotations = true;
                    }
                  }
                  const hasAssignedRotations =
                    Boolean(governingAtBoundary && governingAtBoundary.rotations.length > 0) ||
                    hasFutureRotations;
                  const hasAirborne = ac.inFlightOccurrenceId !== null;
                  const hasGroundBlock = ac.groundOccupancyUntilMinute > nextBoundary;
                  const hasFrozenOrBookedOcc = ac.nextOccurrences.some(
                    (o) =>
                      (o.departureMinute < nextBoundary && o.arrivalMinute > nextBoundary) ||
                      ((o.frozen || (o.reservedSeats ?? 0) > 0) &&
                        (o.departureMinute >= nextBoundary || o.arrivalMinute >= nextBoundary)),
                  );
                  const earliestSafe = ac.earliestUnfrozenTransitionMinute ?? nextBoundary;
                  const canClearAtBoundary =
                    earliestSafe <= nextBoundary &&
                    !hasAirborne &&
                    !hasGroundBlock &&
                    !hasFrozenOrBookedOcc;

                  const pendingRebaseTargetAirport = ac.pendingRebase
                    ? airportById.get(ac.pendingRebase.newBaseId)
                    : undefined;
                  const rebaseOptions = ownedBaseIds
                    .filter((bId) => bId !== ac.maintenanceBaseId)
                    .map((bId) => {
                      const ap = airportById.get(bId);
                      const compat =
                        ap && acType
                          ? checkBaseAirportAircraftCompatibility(ap, acType, ac.cabinConfig)
                          : { compatible: true };
                      return {
                        baseId: bId,
                        iata: ap ? ap.iataCode : bId,
                        compatible: compat.compatible,
                      };
                    });
                  const compatibleRebaseOptions = rebaseOptions.filter((o) => o.compatible);
                  const storedRebaseTarget = rebaseTargetByAircraftId[ac.id];
                  const effectiveRebaseTargetId =
                    storedRebaseTarget &&
                    compatibleRebaseOptions.some((o) => o.baseId === storedRebaseTarget)
                      ? storedRebaseTarget
                      : (compatibleRebaseOptions[0]?.baseId ?? '');

                  let rebaseDisabledReason: string | null = null;
                  if (ac.pendingRebase) {
                    rebaseDisabledReason = t('fleet.rebaseDisabledPending');
                  } else if (ac.lifecycle !== 'active') {
                    rebaseDisabledReason = t('fleet.rebaseDisabledRetiring');
                  } else if (hasAirborne) {
                    rebaseDisabledReason = t('fleet.rebaseDisabledAirborne');
                  } else if (compatibleRebaseOptions.length === 0) {
                    rebaseDisabledReason = t('fleet.rebaseDisabledNoCompatibleBase');
                  } else if (hasAssignedRotations && !canClearAtBoundary) {
                    rebaseDisabledReason = t('fleet.rebaseDisabledCommitments');
                  } else if (!hasAssignedRotations && (hasGroundBlock || hasFrozenOrBookedOcc)) {
                    rebaseDisabledReason = t('fleet.rebaseDisabledCommitments');
                  }
                  const canSubmitRebase =
                    rebaseDisabledReason === null &&
                    effectiveRebaseTargetId.length > 0 &&
                    !submitMutation.isPending;
                  const needsClearBeforeRebase = hasAssignedRotations && canClearAtBoundary;

                  return (
                    <tr key={ac.id} data-testid={`owned-aircraft-row-${ac.id}`}>
                      <td className="py-2 pr-3 font-mono text-sky-300">{ac.id}</td>
                      <td className="py-2 pr-3 text-slate-200">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-medium text-slate-100">
                            {acType ? acType.name : ac.typeId}
                          </span>
                          {acType?.highPlateauCertified && (
                            <StatusBadge
                              tone="info"
                              label={t('fleet.highPlateauCertifiedShort')}
                            />
                          )}
                        </div>
                        <div className="font-mono text-[11px] text-slate-400">{ac.typeId}</div>
                      </td>
                      <td className="py-2 pr-3 text-slate-200">
                        {realType && resolvedCabin && cabinStats ? (
                          <div className="space-y-0.5">
                            <div className="font-medium">
                              {t('fleet.configuredSeatsSummary', {
                                seats: formatIntegerCount(cabinStats.totalSeats, locale),
                              })}
                            </div>
                            <div className="text-[11px] text-slate-400">
                              {resolvedCabin.sections
                                .map(
                                  (sec) =>
                                    `${String(sec.seats)} ${t(`cabin.seatClassesShort.${sec.seatClassId}`)}`,
                                )
                                .join(' · ')}
                            </div>
                            <div className="font-mono text-[11px] text-slate-400">
                              {t('fleet.oewZfwSummary', {
                                oew: formatIntegerCount(cabinStats.configuredOewKg, locale),
                                zfw: formatIntegerCount(cabinStats.zeroFuelWeightKg, locale),
                                mzfw: formatIntegerCount(realType.maxZeroFuelWeightKg, locale),
                              })}
                            </div>
                            {!cabinStats.validMzfw && (
                              <StatusBadge
                                tone="warning"
                                label={t('fleet.mzfwTightBadge')}
                              />
                            )}
                          </div>
                        ) : (
                          <span>
                            {ac.configuredSeats ?? acType?.economySeats ?? '—'}
                          </span>
                        )}
                      </td>
                      <td className="py-2 pr-3 text-slate-300">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <StatusBadge
                            tone="info"
                            label={baseAirport ? baseAirport.iataCode : ac.maintenanceBaseId}
                          />
                          <span className="font-mono text-[11px] text-slate-400">
                            / {currentAirport ? currentAirport.iataCode : ac.currentAirportId}
                          </span>
                        </div>
                        {ac.pendingRebase && (
                          <div className="mt-1" data-testid={`pending-rebase-badge-${ac.id}`}>
                            <StatusBadge
                              tone="warning"
                              label={t('fleet.rebasePendingBadge', {
                                iata: pendingRebaseTargetAirport
                                  ? pendingRebaseTargetAirport.iataCode
                                  : ac.pendingRebase.newBaseId,
                              })}
                            />
                          </div>
                        )}
                      </td>
                      <td className="py-2 pr-3 text-slate-200">
                        {ac.ageWeeks}w · {formatDecimalCentsString(netBook, locale)}
                      </td>
                      <td className="py-2 pr-3">
                        <StatusBadge
                          tone={
                            ac.lifecycle === 'active'
                              ? 'success'
                              : ac.lifecycle === 'retiring'
                                ? 'warning'
                                : 'neutral'
                          }
                          label={t(`lifecycle.${ac.lifecycle}`)}
                        />
                        {ac.pendingRevisions.length > 0 && (
                          <div className="mt-1 text-[11px] text-sky-300">
                            {t('fleet.pendingRevisionsCount', { count: ac.pendingRevisions.length })}
                          </div>
                        )}
                      </td>
                      <td className="py-2 pr-3 font-mono text-slate-300">
                        {ac.earliestUnfrozenTransitionMinute !== null
                          ? String(ac.earliestUnfrozenTransitionMinute)
                          : '—'}
                      </td>
                      <td className="py-2">
                        <div className="flex flex-wrap gap-1.5">
                          {realType && (
                            <button
                              type="button"
                              data-testid={`configure-cabin-${ac.id}`}
                              onClick={() => {
                                setConfiguringAircraftId(ac.id);
                              }}
                              className="rounded border border-indigo-500/70 bg-indigo-950/60 px-2 py-1 text-xs text-indigo-200 hover:bg-indigo-900/70"
                            >
                              {t('fleet.configureCabinAction')}
                            </button>
                          )}
                          <button
                            type="button"
                            data-testid={`open-gantt-${ac.id}`}
                            onClick={() => {
                              const nextStops = [...routeDraftStops];
                              nextStops[0] = ac.maintenanceBaseId;
                              if (nextStops.length < 2 || nextStops[1] === ac.maintenanceBaseId) {
                                const fallbackDest =
                                  airports.find((ap) => ap.id !== ac.maintenanceBaseId)?.id ??
                                  ac.maintenanceBaseId;
                                nextStops[1] = fallbackDest;
                              }
                              patchRouteEditorDraft({
                                assignmentMode: 'existing',
                                aircraftId: ac.id,
                                stopAirportIds: nextStops,
                              });
                              setActiveScreen('routes');
                            }}
                            className="rounded border border-sky-600/70 bg-sky-950/60 px-2 py-1 text-xs text-sky-200 hover:bg-sky-900/70"
                          >
                            {t('fleet.scheduleAction')}
                          </button>
                          {ac.lifecycle === 'active' && (
                            <>
                              {hasAssignedRotations && (
                                <button
                                  type="button"
                                  data-testid={`unassign-schedule-${ac.id}`}
                                  disabled={submitMutation.isPending}
                                  onClick={() => {
                                    void handleUnassignSchedule(ac);
                                  }}
                                  className="rounded border border-slate-600/80 bg-slate-900/70 px-2 py-1 text-xs text-slate-200 hover:bg-slate-800/80 disabled:opacity-50"
                                >
                                  {t('fleet.unassignScheduleAction')}
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() => {
                                  void handleSellAircraft(ac);
                                }}
                                className="rounded border border-amber-600/70 bg-amber-950/50 px-2 py-1 text-xs text-amber-200 hover:bg-amber-900/60"
                              >
                                {t('fleet.sellAction')}
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  void handleRetireAircraft(ac);
                                }}
                                className="rounded border border-rose-600/70 bg-rose-950/50 px-2 py-1 text-xs text-rose-200 hover:bg-rose-900/60"
                              >
                                {t('fleet.retireAction')}
                              </button>
                            </>
                          )}
                        </div>
                        {ownedBaseIds.length >= 2 && ac.lifecycle !== 'sold' && (
                          <div
                            className="mt-1.5 flex flex-wrap items-center gap-1.5"
                            data-testid={`rebase-controls-${ac.id}`}
                          >
                            <select
                              aria-label={t('fleet.rebaseTargetAria', { aircraftId: ac.id })}
                              data-testid={`rebase-target-${ac.id}`}
                              value={effectiveRebaseTargetId}
                              disabled={compatibleRebaseOptions.length === 0 || Boolean(ac.pendingRebase)}
                              onChange={(e) => {
                                setRebaseTargetByAircraftId((prev) => ({
                                  ...prev,
                                  [ac.id]: e.target.value,
                                }));
                              }}
                              className="rounded border border-slate-700 bg-slate-950 px-1.5 py-1 text-[11px] text-slate-100 disabled:opacity-50"
                            >
                              {rebaseOptions.map((opt) => (
                                <option
                                  key={opt.baseId}
                                  value={opt.baseId}
                                  disabled={!opt.compatible}
                                >
                                  {opt.compatible
                                    ? opt.iata
                                    : t('fleet.rebaseOptionIncompatible', { iata: opt.iata })}
                                </option>
                              ))}
                            </select>
                            <button
                              type="button"
                              data-testid={`rebase-btn-${ac.id}`}
                              disabled={!canSubmitRebase}
                              onClick={() => {
                                if (canSubmitRebase) {
                                  void handleRebaseAircraft(
                                    ac,
                                    effectiveRebaseTargetId,
                                    needsClearBeforeRebase,
                                  );
                                }
                              }}
                              className="rounded border border-teal-600/70 bg-teal-950/60 px-2 py-1 text-[11px] font-medium text-teal-200 hover:bg-teal-900/70 disabled:cursor-not-allowed disabled:opacity-45"
                            >
                              {needsClearBeforeRebase
                                ? t('fleet.clearAndRebaseAction')
                                : t('fleet.rebaseAction')}
                            </button>
                            {rebaseDisabledReason && (
                              <span
                                data-testid={`rebase-disabled-hint-${ac.id}`}
                                className="text-[11px] text-slate-400"
                              >
                                {rebaseDisabledReason}
                              </span>
                            )}
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </PanelCard>

      {configuringAircraft && configuringAircraftType && (
        <CabinConfiguratorModal
          aircraft={configuringAircraft}
          aircraftType={configuringAircraftType}
          availableCashCents={world.player.cashCents}
          nextBoundaryMinute={fleetQuery.data?.nextBoundaryMinute ?? world.simMinute}
          locale={locale}
          isSubmitting={submitMutation.isPending}
          onClose={() => {
            setConfiguringAircraftId(null);
          }}
          onSubmit={(nextConfig) => handleReconfigureCabin(configuringAircraft, nextConfig)}
        />
      )}
    </div>
  );
}
