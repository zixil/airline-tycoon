import {
  asAircraftId,
  asAirportId,
  asBatchId,
  asCommandId,
  type AircraftTypeFixture,
  type OwnAircraftView,
  type WorldSummaryResponse,
} from '@airline-tycoon/shared';
import { useState } from 'react';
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

  const [baseAirportId, setBaseAirportId] = useState<string>(world.player.homeAirportId);
  const [notice, setNotice] = useState<string | null>(null);

  const fleetQuery = useFleetQuery(world.worldId, world.stateVersion);
  const airportsQuery = useAirportsQuery(world.worldId, world.stateVersion);
  const submitMutation = useSubmitCommandBatchMutation(world.worldId);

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
              baseId: asAirportId(baseAirportId || world.player.homeAirportId),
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
  const ownedFleet = fleetQuery.data?.fleet ?? [];
  const airports = airportsQuery.data?.airports ?? [];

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
          <div className="flex items-center gap-2 text-xs">
            <label htmlFor="fleet-delivery-base" className="text-slate-300">
              {t('fleet.baseSelectLabel')}
            </label>
            <select
              id="fleet-delivery-base"
              data-testid="fleet-delivery-base"
              value={baseAirportId}
              onChange={(e) => {
                setBaseAirportId(e.target.value);
              }}
              className="rounded border border-slate-700 bg-slate-950 px-2 py-1 text-slate-100"
            >
              {airports.map((ap) => (
                <option key={ap.id} value={ap.id}>
                  {ap.iataCode} — {ap.name}
                </option>
              ))}
            </select>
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

      <PanelCard title={t('fleet.ownedTitle')}>
        {ownedFleet.length === 0 ? (
          <p className="text-sm text-slate-400" data-testid="fleet-empty">
            {t('fleet.noOwnedAircraft')}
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
                {ownedFleet.map((ac) => {
                  const netBook =
                    parseDecimalBigInt(ac.purchasePriceCents) -
                    parseDecimalBigInt(ac.accumulatedDepreciationCents);
                  return (
                    <tr key={ac.id}>
                      <td className="py-2 pr-3 font-mono text-sky-300">{ac.id}</td>
                      <td className="py-2 pr-3 text-slate-200">{ac.typeId}</td>
                      <td className="py-2 pr-3 text-slate-300">
                        {ac.maintenanceBaseId} / {ac.currentAirportId}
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
                            onClick={() => {
                              const nextStops = [...routeDraftStops];
                              nextStops[0] = ac.maintenanceBaseId;
                              if (nextStops.length < 2 || nextStops[1] === ac.maintenanceBaseId) {
                                nextStops[1] = ac.maintenanceBaseId === 'APT_PAC' ? 'APT_WST' : 'APT_PAC';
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
