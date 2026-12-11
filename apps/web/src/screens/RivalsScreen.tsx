import {
  asBatchId,
  asCommandId,
  type AirlineId,
  type Command,
  type OfferId,
  type WorldSummaryResponse,
} from '@airline-tycoon/shared';
import { useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ApiClientError,
  useAirportsQuery,
  useReportsQuery,
  useSubmitCommandBatchMutation,
} from '../api/index.js';
import { PanelCard, StatusBadge } from '../components/UiPrimitives.js';
import {
  formatBpsPercent,
  formatIntegerCount,
  formatWeekNumber,
} from '../i18n/format.js';
import type { SupportedLocale } from '../i18n/index.js';
import { useAppStore } from '../state/useAppStore.js';

export interface RivalsScreenProps {
  readonly world: WorldSummaryResponse;
  readonly locale: SupportedLocale;
}

export function RivalsScreen({ world, locale }: RivalsScreenProps) {
  const { t } = useTranslation('common');
  const setLastError = useAppStore((s) => s.setLastError);
  const reportsQuery = useReportsQuery(world.worldId, world.stateVersion);
  const airportsQuery = useAirportsQuery(world.worldId, world.stateVersion);
  const submitMutation = useSubmitCommandBatchMutation(world.worldId);

  const airportCodeById = useMemo(() => {
    const map = new Map<string, string>();
    for (const ap of airportsQuery.data?.airports ?? []) {
      map.set(ap.id, ap.iataCode);
    }
    return map;
  }, [airportsQuery.data?.airports]);
  const [notice, setNotice] = useState<string | null>(null);
  const batchSeqRef = useRef(0);

  const airlineNameById = useMemo(() => {
    const map = new Map<string, string>();
    map.set(world.player.id, world.player.name);
    for (const r of world.rivals) {
      map.set(r.id, r.name);
    }
    return map;
  }, [world.player.id, world.player.name, world.rivals]);

  const latestByRival = useMemo(() => {
    const map = new Map<
      string,
      {
        readonly completedOdTrips: string;
        readonly marketShareBps: number | null;
        readonly flightsCompleted: number;
      }
    >();
    const list = reportsQuery.data?.rivalPublicReports ?? [];
    for (const r of list) {
      map.set(r.airlineId, {
        completedOdTrips: r.completedOdTrips,
        marketShareBps: r.marketShareBps,
        flightsCompleted: r.flightsCompleted,
      });
    }
    return map;
  }, [reportsQuery.data?.rivalPublicReports]);

  const ownPartnerships = useMemo(
    () =>
      world.partnerships.filter(
        (p) => p.airlineAId === world.playerAirlineId || p.airlineBId === world.playerAirlineId,
      ),
    [world.partnerships, world.playerAirlineId],
  );

  const publicNetworkPartnerships = useMemo(
    () => world.partnerships.filter((p) => p.activeNow),
    [world.partnerships],
  );

  const ownPartnershipByRival = useMemo(() => {
    const map = new Map<string, (typeof ownPartnerships)[number]>();
    for (const p of ownPartnerships) {
      const otherId = p.airlineAId === world.playerAirlineId ? p.airlineBId : p.airlineAId;
      map.set(otherId, p);
    }
    return map;
  }, [ownPartnerships, world.playerAirlineId]);

  const incomingOffers = useMemo(
    () => world.ownPartnershipOffers.filter((o) => o.direction === 'incoming'),
    [world.ownPartnershipOffers],
  );

  const outgoingOffers = useMemo(
    () => world.ownPartnershipOffers.filter((o) => o.direction === 'outgoing'),
    [world.ownPartnershipOffers],
  );

  const incomingOfferByFromId = useMemo(() => {
    const map = new Map<string, (typeof incomingOffers)[number]>();
    for (const o of incomingOffers) {
      map.set(o.fromAirlineId, o);
    }
    return map;
  }, [incomingOffers]);

  const outgoingOfferByToId = useMemo(() => {
    const map = new Map<string, (typeof outgoingOffers)[number]>();
    for (const o of outgoingOffers) {
      map.set(o.toAirlineId, o);
    }
    return map;
  }, [outgoingOffers]);

  const effectiveCap = world.settings.effectivePartnerCap;
  const playerActivePartners = world.player.activePartnerCount;
  const playerAtCap = effectiveCap <= 0 || playerActivePartners >= effectiveCap;

  const submitPartnershipCommand = async (tag: string, command: Command) => {
    setLastError(null);
    setNotice(null);
    batchSeqRef.current += 1;
    const suffix = `${String(world.stateVersion)}-${String(batchSeqRef.current)}`;
    try {
      const receipt = await submitMutation.mutateAsync({
        id: asBatchId(`batch-partner-${tag}-${suffix}`),
        commands: [
          {
            id: asCommandId(`cmd-partner-${tag}-${suffix}`),
            worldId: world.worldId,
            airlineId: world.playerAirlineId,
            expectedVersion: world.stateVersion,
            command,
          },
        ],
      });
      setNotice(
        t('rivals.offerQueuedNotice', {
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

  const handleOfferPartnership = (partnerAirlineId: AirlineId) =>
    submitPartnershipCommand('offer', { kind: 'OfferPartnership', partnerAirlineId });

  const handleAcceptOffer = (offerId: OfferId) =>
    submitPartnershipCommand('accept', { kind: 'AcceptPartnership', offerId });

  const handleEndPartnership = (partnerAirlineId: AirlineId) =>
    submitPartnershipCommand('end', { kind: 'EndPartnership', partnerAirlineId });

  return (
    <div className="space-y-4" data-testid="rivals-screen">
      <PanelCard
        title={t('rivals.partnershipsSectionTitle', {
          active: playerActivePartners,
          cap: effectiveCap,
        })}
        testId="bilateral-partnerships-panel"
        actions={
          <span data-testid="player-partner-cap-badge">
            <StatusBadge
              tone={effectiveCap === 0 ? 'neutral' : playerAtCap ? 'warning' : 'info'}
              label={`${String(playerActivePartners)} / ${String(effectiveCap)}`}
            />
          </span>
        }
      >
        <p className="mb-3 rounded border border-slate-700/80 bg-slate-950/60 px-3 py-2 text-xs text-slate-300">
          ◆ {t('rivals.partnershipsRuleHint')}
        </p>

        {notice && (
          <p
            data-testid="partnerships-notice"
            className="mb-3 rounded border border-emerald-700/60 bg-emerald-950/50 px-3 py-2 text-xs text-emerald-200"
          >
            {notice}
          </p>
        )}

        <div className="grid gap-4 lg:grid-cols-2">
          <div className="space-y-2 rounded-lg border border-slate-800 bg-slate-950/40 p-3">
            <h3 className="text-xs font-semibold text-slate-200">
              {t('rivals.activePartnershipsTitle')}
            </h3>
            {ownPartnerships.length === 0 ? (
              <p className="text-xs text-slate-400" data-testid="no-active-partnerships">
                {t('rivals.noActivePartnerships')}
              </p>
            ) : (
              <ul className="space-y-2" data-testid="own-partnerships-list">
                {ownPartnerships.map((p) => {
                  const partnerId =
                    p.airlineAId === world.playerAirlineId ? p.airlineBId : p.airlineAId;
                  const partnerName = airlineNameById.get(partnerId) ?? partnerId;
                  const isEnding = p.effectiveUntilMinute !== null;
                  return (
                    <li
                      key={p.id}
                      data-testid={`own-partnership-${partnerId}`}
                      className="flex flex-wrap items-center justify-between gap-2 rounded border border-slate-800 bg-slate-900/60 px-3 py-2 text-xs"
                    >
                      <div>
                        <div className="font-medium text-slate-100">{partnerName}</div>
                        <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[11px] text-slate-400">
                          <span className="font-mono">{partnerId}</span>
                          <span>
                            {t('rivals.effectiveFromLabel', {
                              week: formatWeekNumber(p.effectiveFromMinute),
                            })}
                          </span>
                          {p.effectiveUntilMinute !== null && (
                            <span className="text-amber-300">
                              {t('rivals.endingAtLabel', {
                                week: formatWeekNumber(p.effectiveUntilMinute),
                              })}
                            </span>
                          )}
                        </div>
                      </div>
                      <div className="flex items-center gap-2">
                        <StatusBadge
                          tone={isEnding ? 'warning' : p.activeNow ? 'success' : 'info'}
                          label={
                            isEnding
                              ? t('rivals.statusPartnerEnding')
                              : p.activeNow
                                ? t('rivals.statusPartnerActive')
                                : t('rivals.statusPartnerScheduled')
                          }
                        />
                        <button
                          type="button"
                          data-testid={`end-partnership-btn-${partnerId}`}
                          disabled={submitMutation.isPending || isEnding}
                          onClick={() => {
                            void handleEndPartnership(partnerId);
                          }}
                          className="rounded border border-rose-700/70 bg-rose-950/60 px-2.5 py-1 text-[11px] font-medium text-rose-200 hover:bg-rose-900/60 disabled:opacity-50"
                        >
                          {t('rivals.endPartnershipAction')}
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
            <p className="text-[11px] text-slate-400">{t('rivals.endPartnershipHint')}</p>
          </div>

          <div className="space-y-3 rounded-lg border border-slate-800 bg-slate-950/40 p-3">
            <div>
              <h3 className="mb-1.5 text-xs font-semibold text-slate-200">
                {t('rivals.incomingOffersTitle')} ({incomingOffers.length})
              </h3>
              {incomingOffers.length === 0 ? (
                <p className="text-xs text-slate-400">{t('rivals.noPendingOffers')}</p>
              ) : (
                <ul className="space-y-2" data-testid="incoming-offers-list">
                  {incomingOffers.map((offer) => {
                    const fromName = airlineNameById.get(offer.fromAirlineId) ?? offer.fromAirlineId;
                    return (
                      <li
                        key={offer.id}
                        data-testid={`incoming-offer-${offer.id}`}
                        className="flex flex-wrap items-center justify-between gap-2 rounded border border-sky-800/60 bg-sky-950/30 px-3 py-2 text-xs"
                      >
                        <div>
                          <div className="font-medium text-slate-100">{fromName}</div>
                          <div className="font-mono text-[11px] text-slate-400">
                            {offer.fromAirlineId} · {offer.id}
                          </div>
                        </div>
                        <button
                          type="button"
                          data-testid={`accept-offer-btn-${offer.id}`}
                          disabled={submitMutation.isPending || playerAtCap}
                          onClick={() => {
                            void handleAcceptOffer(offer.id);
                          }}
                          className="rounded bg-emerald-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
                        >
                          {t('rivals.acceptOfferAction')}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>

            {outgoingOffers.length > 0 && (
              <div>
                <h3 className="mb-1.5 text-xs font-semibold text-slate-200">
                  {t('rivals.outgoingOffersTitle')} ({outgoingOffers.length})
                </h3>
                <ul className="space-y-1.5" data-testid="outgoing-offers-list">
                  {outgoingOffers.map((offer) => {
                    const toName = airlineNameById.get(offer.toAirlineId) ?? offer.toAirlineId;
                    return (
                      <li
                        key={offer.id}
                        data-testid={`outgoing-offer-${offer.toAirlineId}`}
                        className="flex items-center justify-between gap-2 rounded border border-slate-800 bg-slate-900/50 px-3 py-1.5 text-xs"
                      >
                        <span className="text-slate-200">
                          {toName}{' '}
                          <span className="font-mono text-[11px] text-slate-400">
                            ({offer.toAirlineId})
                          </span>
                        </span>
                        <StatusBadge tone="info" label={t('rivals.statusOfferOutgoing')} />
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}

            <div className="border-t border-slate-800 pt-2">
              <h3 className="mb-1 text-xs font-semibold text-slate-300">
                {t('rivals.publicNetworkPartnershipsTitle')} ({publicNetworkPartnerships.length})
              </h3>
              {publicNetworkPartnerships.length === 0 ? (
                <p className="text-[11px] text-slate-400">{t('rivals.noPublicPartnerships')}</p>
              ) : (
                <div className="flex flex-wrap gap-1.5" data-testid="public-partnerships-list">
                  {publicNetworkPartnerships.map((p) => (
                    <span
                      key={p.id}
                      className="rounded border border-slate-700 bg-slate-900 px-2 py-0.5 text-[11px] text-slate-200"
                    >
                      {airlineNameById.get(p.airlineAId) ?? p.airlineAId} ↔{' '}
                      {airlineNameById.get(p.airlineBId) ?? p.airlineBId}
                    </span>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      </PanelCard>

      <PanelCard title={t('rivals.title')}>
        <p className="mb-3 rounded border border-sky-800/60 bg-sky-950/40 px-3 py-2 text-xs text-sky-200">
          ◆ {t('rivals.redactionNotice')}
        </p>

        {world.rivals.length === 0 ? (
          <p className="text-sm text-slate-400">{t('rivals.noRivals')}</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs" data-testid="rivals-table">
              <thead className="border-b border-slate-800 text-slate-400">
                <tr>
                  <th className="py-2 pr-3">{t('rivals.colAirline')}</th>
                  <th className="py-2 pr-3">{t('rivals.colBases')}</th>
                  <th className="py-2 pr-3">{t('rivals.colStatus')}</th>
                  <th className="py-2 pr-3">{t('rivals.colFleet')}</th>
                  <th className="py-2 pr-3">{t('rivals.colServices')}</th>
                  <th className="py-2 pr-3">{t('rivals.colPartners')}</th>
                  <th className="py-2 pr-3">{t('rivals.colCompletedTrips')}</th>
                  <th className="py-2 pr-3">{t('rivals.colMarketShare')}</th>
                  <th className="py-2 pr-3">{t('rivals.colFlights')}</th>
                  <th className="py-2">{t('rivals.colPartnershipAction')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {world.rivals.map((rival) => {
                  const pub = latestByRival.get(rival.id);
                  const existingPartner = ownPartnershipByRival.get(rival.id);
                  const incoming = incomingOfferByFromId.get(rival.id);
                  const outgoing = outgoingOfferByToId.get(rival.id);
                  const rivalAtCap = effectiveCap <= 0 || rival.activePartnerCount >= effectiveCap;

                  return (
                    <tr key={rival.id} data-testid={`rival-row-${rival.id}`}>
                      <td className="py-2 pr-3 font-medium text-slate-100">
                        {rival.name}
                        <div className="font-mono text-[11px] text-slate-400">{rival.id}</div>
                      </td>
                      <td className="py-2 pr-3" data-testid={`rival-bases-${rival.id}`}>
                        <div className="flex flex-wrap gap-1">
                          {(rival.operatingBaseIds.length > 0
                            ? rival.operatingBaseIds
                            : [rival.homeAirportId]
                          ).map((baseId) => (
                            <StatusBadge
                              key={baseId}
                              tone="neutral"
                              label={airportCodeById.get(baseId) ?? baseId}
                            />
                          ))}
                        </div>
                      </td>
                      <td className="py-2 pr-3">
                        <StatusBadge
                          tone={
                            rival.status === 'active'
                              ? 'success'
                              : rival.status === 'distressed'
                                ? 'warning'
                                : 'danger'
                          }
                          label={t(`airlineStatus.${rival.status}`)}
                        />
                      </td>
                      <td className="py-2 pr-3 text-slate-200">{rival.fleetCount}</td>
                      <td className="py-2 pr-3 text-slate-200">{rival.activeServiceCount}</td>
                      <td className="py-2 pr-3 font-mono text-slate-200">
                        {rival.activePartnerCount} / {effectiveCap}
                      </td>
                      <td className="py-2 pr-3 text-slate-200">
                        {pub ? formatIntegerCount(pub.completedOdTrips, locale) : '0'}
                      </td>
                      <td className="py-2 pr-3 text-slate-200">
                        {pub ? formatBpsPercent(pub.marketShareBps, locale) : '—'}
                      </td>
                      <td className="py-2 pr-3 text-slate-200">{pub?.flightsCompleted ?? 0}</td>
                      <td className="py-2">
                        {existingPartner ? (
                          <StatusBadge
                            tone={existingPartner.effectiveUntilMinute !== null ? 'warning' : 'success'}
                            label={
                              existingPartner.effectiveUntilMinute !== null
                                ? t('rivals.statusPartnerEnding')
                                : existingPartner.activeNow
                                  ? t('rivals.statusPartnerActive')
                                  : t('rivals.statusPartnerScheduled')
                            }
                          />
                        ) : incoming ? (
                          <button
                            type="button"
                            data-testid={`rival-accept-offer-${rival.id}`}
                            disabled={submitMutation.isPending || playerAtCap || rivalAtCap}
                            onClick={() => {
                              void handleAcceptOffer(incoming.id);
                            }}
                            className="rounded bg-emerald-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
                          >
                            {t('rivals.acceptOfferAction')}
                          </button>
                        ) : outgoing ? (
                          <StatusBadge tone="info" label={t('rivals.statusOfferOutgoing')} />
                        ) : effectiveCap === 0 ? (
                          <StatusBadge tone="neutral" label={t('rivals.statusDisabledZeroCap')} />
                        ) : playerAtCap || rivalAtCap ? (
                          <StatusBadge tone="warning" label={t('rivals.statusCapReached')} />
                        ) : (
                          <button
                            type="button"
                            data-testid={`offer-partnership-btn-${rival.id}`}
                            disabled={submitMutation.isPending || rival.status === 'bankrupt'}
                            onClick={() => {
                              void handleOfferPartnership(rival.id);
                            }}
                            className="rounded border border-sky-700/80 bg-sky-950/60 px-2.5 py-1 text-[11px] font-medium text-sky-200 hover:bg-sky-900/70 disabled:opacity-50"
                          >
                            {t('rivals.offerPartnershipAction')}
                          </button>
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
    </div>
  );
}
