import {
  asAircraftId,
  asAirportId,
  asBatchId,
  asCommandId,
  type AircraftTypeFixture,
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
import { PanelCard, StatusBadge } from '../components/UiPrimitives.js';
import {
  formatDecimalCentsString,
  formatDistanceKm,
  formatIntegerCount,
  parseDecimalBigInt,
} from '../i18n/format.js';
import type { SupportedLocale } from '../i18n/index.js';
import { useAppStore } from '../state/useAppStore.js';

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

  const aircraftTypes = fleetQuery.data?.aircraftTypes ?? [];
  const ownedFleet = useMemo(() => fleetQuery.data?.fleet ?? [], [fleetQuery.data?.fleet]);
  const airports = useMemo(() => airportsQuery.data?.airports ?? [], [airportsQuery.data?.airports]);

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
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-800 text-slate-400">
                <tr>
                  <th className="py-2 pr-3">{t('fleet.colModel')}</th>
                  <th className="py-2 pr-3">{t('fleet.colSeats')}</th>
                  <th className="py-2 pr-3">{t('fleet.colRange')}</th>
                  <th className="py-2 pr-3">{t('fleet.colMinRunway')}</th>
                  <th className="py-2 pr-3">{t('fleet.colTurnaround')}</th>
                  <th className="py-2 pr-3">{t('fleet.colHourlyCost')}</th>
                  <th className="py-2 pr-3">{t('fleet.colPrice')}</th>
                  <th className="py-2">{t('fleet.colAction')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {aircraftTypes.map((acType) => {
                  const hourlyTotal =
                    acType.crewCentsPerBlockHour + acType.maintenanceCentsPerBlockHour;
                  return (
                    <tr key={acType.id}>
                      <td className="py-2 pr-3 font-medium text-slate-100">
                        {acType.modelCode}
                        <div className="text-[11px] text-slate-400">{acType.name}</div>
                      </td>
                      <td className="py-2 pr-3 text-slate-200">{acType.economySeats}</td>
                      <td className="py-2 pr-3 text-slate-200">
                        {formatDistanceKm(acType.rangeMeters, locale)}
                      </td>
                      <td className="py-2 pr-3 text-slate-200">
                        {formatIntegerCount(acType.minRunwayLengthMeters, locale)} m
                      </td>
                      <td className="py-2 pr-3 text-slate-200">{acType.turnaroundMinutes}m</td>
                      <td className="py-2 pr-3 text-slate-200">
                        {formatDecimalCentsString(hourlyTotal, locale)}
                      </td>
                      <td className="py-2 pr-3 font-medium text-slate-100">
                        {formatDecimalCentsString(acType.purchasePriceCents, locale)}
                      </td>
                      <td className="py-2">
                        <button
                          type="button"
                          data-testid={`buy-aircraft-${acType.id}`}
                          disabled={submitMutation.isPending}
                          onClick={() => {
                            void handleBuyAircraft(acType);
                          }}
                          className="rounded bg-sky-600 px-3 py-1 text-xs font-semibold text-white hover:bg-sky-500 disabled:opacity-50"
                        >
                          {submitMutation.isPending ? t('fleet.buying') : t('fleet.buyAction')}
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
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
                  return (
                    <tr key={ac.id} data-testid={`owned-aircraft-row-${ac.id}`}>
                      <td className="py-2 pr-3 font-mono text-sky-300">{ac.id}</td>
                      <td className="py-2 pr-3 text-slate-200">{ac.typeId}</td>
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
                          <button
                            type="button"
                            data-testid={`open-gantt-${ac.id}`}
                            onClick={() => {
                              const nextStops = [...routeDraftStops];
                              nextStops[0] = ac.maintenanceBaseId;
                              if (nextStops.length < 2 || nextStops[1] === ac.maintenanceBaseId) {
                                const fallbackDest =
                                  airports.find((ap) => ap.id !== ac.maintenanceBaseId)?.id ??
                                  (ac.maintenanceBaseId === 'APT_PAC' ? 'APT_WST' : 'APT_PAC');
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
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </PanelCard>
    </div>
  );
}
