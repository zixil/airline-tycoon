import {
  asBatchId,
  asCommandId,
  resolveCarrierPositioningMode,
  resolveWorldClockMode,
  type AirlineId,
  type Command,
  type OfferId,
  type WorldSummaryResponse,
} from '@airline-tycoon/shared';
import { Fragment, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ApiClientError,
  useAirportsQuery,
  useReportsQuery,
  useSubmitCommandBatchMutation,
  useWorldFinanceQuery,
} from '../api/index.js';
import { PublicCarrierPositioningPills } from '../components/CarrierPositioningBadges.js';
import { PanelCard, StatusBadge } from '../components/UiPrimitives.js';
import {
  formatBpsPercent,
  formatIntegerCount,
  formatWeekNumber,
} from '../i18n/format.js';
import type { SupportedLocale } from '../i18n/index.js';
import { useAppStore } from '../state/useAppStore.js';
import { buildPublicAirlinePositioningMap } from './carrierPositioningUi.js';
import { resolveLiveExpectedVersion } from './realtimeTailHelpers.js';

export interface RivalsScreenProps {
  readonly world: WorldSummaryResponse;
  readonly locale: SupportedLocale;
}

export function RivalsScreen({ world, locale }: RivalsScreenProps) {
  const { t } = useTranslation('common');
  const setLastError = useAppStore((s) => s.setLastError);
  const isRealtime = resolveWorldClockMode(world.settings) === 'realtime';
  const isV1Positioning = resolveCarrierPositioningMode(world.settings) === 'v1';
  const positioningByAirlineId = useMemo(
    () => buildPublicAirlinePositioningMap(world),
    [world],
  );
  const financeQuery = useWorldFinanceQuery(isRealtime ? world.worldId : null);
  const reportsQuery = useReportsQuery(isRealtime ? null : world.worldId, world.stateVersion);
  const reportsData = isRealtime ? financeQuery.data : reportsQuery.data;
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
  const [expandedRivalId, setExpandedRivalId] = useState<string | null>(null);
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
        readonly weekIndex: number;
        readonly completedOdTrips: string;
        readonly marketShareBps: number | null;
        readonly marketShareByOdBps: Readonly<Record<string, number>>;
        readonly flightsCompleted: number;
        readonly serviceTraffic: readonly {
          readonly serviceId: string;
          readonly originId: string;
          readonly destinationId: string;
          readonly departures: number;
          readonly offeredSeats: string;
          readonly boardedPassengers: string;
          readonly loadFactorBps: number | null;
        }[];
      }
    >();
    const list = reportsData?.rivalPublicReports ?? [];
    for (const r of list) {
      const prev = map.get(r.airlineId);
      if (prev && prev.weekIndex > r.weekIndex) continue;
      map.set(r.airlineId, {
        weekIndex: r.weekIndex,
        completedOdTrips: r.completedOdTrips,
        marketShareBps: r.marketShareBps,
        marketShareByOdBps: r.marketShareByOdBps,
        flightsCompleted: r.flightsCompleted,
        serviceTraffic: r.serviceTraffic ?? [],
      });
    }
    if (isRealtime) {
      for (const r7 of reportsData?.rivalRolling7d ?? []) {
        map.set(r7.airlineId, {
          weekIndex: 0,
          completedOdTrips: r7.boardedPassengers ?? '0',
          marketShareBps: r7.marketShareBps,
          marketShareByOdBps: map.get(r7.airlineId)?.marketShareByOdBps ?? {},
          flightsCompleted: r7.departures,
          serviceTraffic: r7.serviceTraffic ?? [],
        });
      }
    }
    return map;
  }, [isRealtime, reportsData?.rivalPublicReports, reportsData?.rivalRolling7d]);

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
    const expectedVersion = isRealtime
      ? resolveLiveExpectedVersion(world.worldId, world.stateVersion)
      : world.stateVersion;
    const suffix = `${String(expectedVersion)}-${String(batchSeqRef.current)}`;
    try {
      const receipt = await submitMutation.mutateAsync({
        id: asBatchId(`batch-partner-${tag}-${suffix}`),
        commands: [
          {
            id: asCommandId(`cmd-partner-${tag}-${suffix}`),
            worldId: world.worldId,
            airlineId: world.playerAirlineId,
            expectedVersion,
            command,
          },
        ],
      });
      setNotice(
        isRealtime
          ? t('realtime.rivals.partnershipAppliedImmediateNotice')
          : t('rivals.offerQueuedNotice', {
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
        <p className="mb-3 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-3 py-2 text-xs text-[var(--text-secondary)]">
          ◆ {t('rivals.partnershipsRuleHint')}
        </p>

        {notice && (
          <p
            data-testid="partnerships-notice"
            className="mb-3 rounded-[4px] border border-[var(--status-positive)]/50 bg-[var(--status-positive)]/12 px-3 py-2 text-xs text-[#A7DFBF]"
          >
            {notice}
          </p>
        )}

        <div className="grid gap-4 lg:grid-cols-2">
          <div className="space-y-2 rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-3">
            <h3 className="text-xs font-semibold text-[var(--text-primary)]">
              {t('rivals.activePartnershipsTitle')}
            </h3>
            {ownPartnerships.length === 0 ? (
              <p className="text-xs text-[var(--text-secondary)]" data-testid="no-active-partnerships">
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
                      className="flex flex-wrap items-center justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-xs"
                    >
                      <div>
                        <div className="font-medium text-[var(--text-primary)]">{partnerName}</div>
                        <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[11px] text-[var(--text-secondary)]">
                          <span>
                            {t('rivals.effectiveFromLabel', {
                              week: formatWeekNumber(p.effectiveFromMinute),
                            })}
                          </span>
                          {p.effectiveUntilMinute !== null && (
                            <>
                              <span className="text-[#EDD49F]">
                                {t('rivals.endingAtLabel', {
                                  week: formatWeekNumber(p.effectiveUntilMinute),
                                })}
                              </span>
                              <StatusBadge tone="info" label={t('rivals.grandfatheringBadge')} />
                            </>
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
                          className="rounded-[4px] border border-[var(--status-negative)]/55 bg-[var(--status-negative)]/12 px-2.5 py-1 text-[11px] font-medium text-[#F4B6B6] hover:bg-[var(--status-negative)]/22 disabled:opacity-50"
                        >
                          {t('rivals.endPartnershipAction')}
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
            <p className="text-[11px] text-[var(--text-secondary)]">{t('rivals.endPartnershipHint')}</p>
          </div>

          <div className="space-y-3 rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-3">
            <div>
              <h3 className="mb-1.5 text-xs font-semibold text-[var(--text-primary)]">
                {t('rivals.incomingOffersTitle')} ({incomingOffers.length})
              </h3>
              {incomingOffers.length === 0 ? (
                <p className="text-xs text-[var(--text-secondary)]">{t('rivals.noPendingOffers')}</p>
              ) : (
                <ul className="space-y-2" data-testid="incoming-offers-list">
                  {incomingOffers.map((offer) => {
                    const fromName = airlineNameById.get(offer.fromAirlineId) ?? offer.fromAirlineId;
                    return (
                      <li
                        key={offer.id}
                        data-testid={`incoming-offer-${offer.id}`}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-[4px] border border-[var(--accent-border)] bg-[var(--accent-soft)] px-3 py-2 text-xs"
                      >
                        <div className="font-medium text-[var(--text-primary)]">{fromName}</div>
                        <button
                          type="button"
                          data-testid={`accept-offer-btn-${offer.id}`}
                          disabled={submitMutation.isPending || playerAtCap}
                          onClick={() => {
                            void handleAcceptOffer(offer.id);
                          }}
                          className="at-accent-btn rounded-[4px] px-2.5 py-1 text-[11px] font-semibold disabled:opacity-50"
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
                <h3 className="mb-1.5 text-xs font-semibold text-[var(--text-primary)]">
                  {t('rivals.outgoingOffersTitle')} ({outgoingOffers.length})
                </h3>
                <ul className="space-y-1.5" data-testid="outgoing-offers-list">
                  {outgoingOffers.map((offer) => {
                    const toName = airlineNameById.get(offer.toAirlineId) ?? offer.toAirlineId;
                    return (
                      <li
                        key={offer.id}
                        data-testid={`outgoing-offer-${offer.toAirlineId}`}
                        className="flex items-center justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs"
                      >
                        <span className="font-medium text-[var(--text-primary)]">{toName}</span>
                        <StatusBadge tone="info" label={t('rivals.statusOfferOutgoing')} />
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}

            <div className="border-t border-[var(--border-subtle)] pt-2">
              <h3 className="mb-1 text-xs font-semibold text-[var(--text-secondary)]">
                {t('rivals.publicNetworkPartnershipsTitle')} ({publicNetworkPartnerships.length})
              </h3>
              {publicNetworkPartnerships.length === 0 ? (
                <p className="text-[11px] text-[var(--text-secondary)]">
                  {t('rivals.noPublicPartnerships')}
                </p>
              ) : (
                <div className="flex flex-wrap gap-1.5" data-testid="public-partnerships-list">
                  {publicNetworkPartnerships.map((p) => (
                    <span
                      key={p.id}
                      className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] text-[var(--text-primary)]"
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
        <p className="mb-3 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-3 py-2 text-xs text-[var(--text-secondary)]">
          ◆ {t('rivals.redactionNotice')}
        </p>

        {world.rivals.length === 0 ? (
          <p className="text-sm text-[var(--text-secondary)]">{t('rivals.noRivals')}</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs" data-testid="rivals-table">
              <thead className="border-b border-[var(--border-subtle)] text-[var(--text-secondary)]">
                <tr>
                  <th className="py-2 pr-3">{t('rivals.colAirline')}</th>
                  <th className="py-2 pr-3">{t('rivals.colBases')}</th>
                  <th className="py-2 pr-3">{t('rivals.colStatus')}</th>
                  {isV1Positioning && (
                    <>
                      <th className="py-2 pr-3">{t('rivals.colBrandReputation')}</th>
                      <th className="py-2 pr-3">{t('rivals.colServicePolicy')}</th>
                    </>
                  )}
                  <th className="py-2 pr-3">{t('rivals.colFleet')}</th>
                  <th className="py-2 pr-3">{t('rivals.colServices')}</th>
                  <th className="py-2 pr-3">{t('rivals.colPartners')}</th>
                  <th className="py-2 pr-3">{t('rivals.colCompletedTrips')}</th>
                  <th className="py-2 pr-3">{t('rivals.colMarketShare')}</th>
                  <th className="py-2 pr-3">{t('rivals.colFlights')}</th>
                  <th className="py-2">{t('rivals.colPartnershipAction')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]/70">
                {world.rivals.map((rival) => {
                  const pub = latestByRival.get(rival.id);
                  const existingPartner = ownPartnershipByRival.get(rival.id);
                  const incoming = incomingOfferByFromId.get(rival.id);
                  const outgoing = outgoingOfferByToId.get(rival.id);
                  const rivalAtCap = effectiveCap <= 0 || rival.activePartnerCount >= effectiveCap;
                  const isExpanded = expandedRivalId === rival.id;
                  const topOdShares = pub
                    ? Object.entries(pub.marketShareByOdBps)
                        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
                        .slice(0, 6)
                    : [];

                  return (
                    <Fragment key={rival.id}>
                    <tr data-testid={`rival-row-${rival.id}`}>
                      <td className="py-2 pr-3 font-medium text-[var(--text-primary)]">
                        <div>{rival.name}</div>
                        <button
                          type="button"
                          data-testid={`rival-toggle-traffic-${rival.id}`}
                          onClick={() => {
                            setExpandedRivalId((curr) => (curr === rival.id ? null : rival.id));
                          }}
                          className="mt-0.5 text-[11px] font-medium text-[var(--accent)] hover:underline"
                        >
                          {isExpanded
                            ? t('rivals.publicTrafficHideAction')
                            : t('rivals.publicTrafficExpandAction')}
                        </button>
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
                      {isV1Positioning && (() => {
                        const rivalPos = positioningByAirlineId.get(rival.id);
                        return (
                          <>
                            <td
                              className="py-2 pr-3"
                              data-testid={`rival-brand-${rival.id}`}
                            >
                              {rivalPos ? (
                                <PublicCarrierPositioningPills
                                  positioning={rivalPos}
                                  locale={locale}
                                  showReputation
                                  showPolicies={false}
                                />
                              ) : (
                                '—'
                              )}
                            </td>
                            <td
                              className="py-2 pr-3"
                              data-testid={`rival-policy-${rival.id}`}
                            >
                              {rivalPos ? (
                                <PublicCarrierPositioningPills
                                  positioning={rivalPos}
                                  locale={locale}
                                  compact
                                  showReputation={false}
                                  showPolicies
                                />
                              ) : (
                                '—'
                              )}
                            </td>
                          </>
                        );
                      })()}
                      <td
                        className="py-2 pr-3 text-[var(--text-primary)] tabular-nums"
                        data-testid={`rival-fleet-${rival.id}`}
                      >
                        <div>{rival.fleetCount}</div>
                        {isV1Positioning &&
                          rival.fleetCount > 0 &&
                          (rival.activeMaintenanceFamilyCount !== undefined ||
                            rival.fleetCommonality !== undefined) && (
                            <div
                              data-testid={`rival-fleet-footprint-${rival.id}`}
                              title={t('rivals.publicFleetFootprintTooltip', {
                                families:
                                  rival.activeMaintenanceFamilyCount ??
                                  rival.fleetCommonality?.activeMaintenanceFamilyCount ??
                                  0,
                                models:
                                  rival.activeModelCount ??
                                  rival.fleetCommonality?.activeModelCount ??
                                  0,
                                cockpits:
                                  rival.activeCockpitGroupCount ??
                                  rival.fleetCommonality?.activeCockpitGroupCount ??
                                  0,
                              })}
                              className="mt-0.5 font-mono text-[10px] text-[var(--text-secondary)]"
                            >
                              {t('rivals.publicFleetFootprintShort', {
                                families:
                                  rival.activeMaintenanceFamilyCount ??
                                  rival.fleetCommonality?.activeMaintenanceFamilyCount ??
                                  0,
                                models:
                                  rival.activeModelCount ??
                                  rival.fleetCommonality?.activeModelCount ??
                                  0,
                                cockpits:
                                  rival.activeCockpitGroupCount ??
                                  rival.fleetCommonality?.activeCockpitGroupCount ??
                                  0,
                              })}
                            </div>
                          )}
                      </td>
                      <td className="py-2 pr-3 text-[var(--text-primary)] tabular-nums">
                        {rival.activeServiceCount}
                      </td>
                      <td className="py-2 pr-3 font-mono text-[var(--text-primary)] tabular-nums">
                        {rival.activePartnerCount} / {effectiveCap}
                      </td>
                      <td className="py-2 pr-3 text-[var(--text-primary)] tabular-nums">
                        {pub ? formatIntegerCount(pub.completedOdTrips, locale) : '—'}
                      </td>
                      <td className="py-2 pr-3 text-[var(--text-primary)] tabular-nums">
                        {pub ? formatBpsPercent(pub.marketShareBps, locale) : '—'}
                      </td>
                      <td className="py-2 pr-3 text-[var(--text-primary)] tabular-nums">
                        {pub ? pub.flightsCompleted : '—'}
                      </td>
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
                            className="at-accent-btn rounded-[4px] px-2.5 py-1 text-[11px] font-semibold disabled:opacity-50"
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
                            className="at-accent-outline rounded-[4px] border px-2.5 py-1 text-[11px] font-medium disabled:opacity-50"
                          >
                            {t('rivals.offerPartnershipAction')}
                          </button>
                        )}
                      </td>
                    </tr>
                    {isExpanded && (
                      <tr data-testid={`rival-public-detail-${rival.id}`}>
                        <td
                          colSpan={isV1Positioning ? 12 : 10}
                          className="bg-[var(--bg-workspace)] px-3 py-3 text-xs"
                        >
                          <div className="space-y-3">
                            <div>
                              <div className="mb-1 text-[11px] font-semibold text-[var(--text-secondary)]">
                                {t('rivals.publicTopOdSharesLabel')}
                              </div>
                              {topOdShares.length === 0 ? (
                                <p className="text-[11px] text-[var(--text-secondary)]">
                                  {t('rivals.noOdSharesYet')}
                                </p>
                              ) : (
                                <div className="flex flex-wrap gap-1.5">
                                  {topOdShares.map(([odKey, shareBps]) => {
                                    const [oId, dId] = odKey.split(':');
                                    const oCode = (oId && airportCodeById.get(oId)) ?? oId ?? '';
                                    const dCode = (dId && airportCodeById.get(dId)) ?? dId ?? '';
                                    return (
                                      <span
                                        key={odKey}
                                        className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 font-mono text-[11px] text-[var(--text-primary)] tabular-nums"
                                      >
                                        {oCode}→{dCode}: {formatBpsPercent(shareBps, locale)}
                                      </span>
                                    );
                                  })}
                                </div>
                              )}
                            </div>

                            <div>
                              <div className="mb-1 text-[11px] font-semibold text-[var(--text-secondary)]">
                                {t('rivals.publicTrafficTitle')}
                              </div>
                              {!pub || pub.serviceTraffic.length === 0 ? (
                                <p className="text-[11px] text-[var(--text-secondary)]">
                                  {t('rivals.publicTrafficEmpty')}
                                </p>
                              ) : (
                                <div className="max-h-48 overflow-auto">
                                  <table className="w-full text-left text-[11px]">
                                    <thead className="border-b border-[var(--border-subtle)] text-[var(--text-secondary)]">
                                      <tr>
                                        <th className="py-1 pr-3">{t('rivals.colTrafficRoute')}</th>
                                        <th className="py-1 pr-3">{t('rivals.colTrafficDepartures')}</th>
                                        <th className="py-1 pr-3">{t('rivals.colTrafficPax')}</th>
                                        <th className="py-1">{t('rivals.colTrafficLf')}</th>
                                      </tr>
                                    </thead>
                                    <tbody className="divide-y divide-[var(--border-subtle)]/50 font-mono tabular-nums">
                                      {pub.serviceTraffic.map((st) => (
                                        <tr key={st.serviceId}>
                                          <td className="py-1 pr-3 text-[var(--text-primary)]">
                                            {airportCodeById.get(st.originId) ?? st.originId} →{' '}
                                            {airportCodeById.get(st.destinationId) ?? st.destinationId}
                                          </td>
                                          <td className="py-1 pr-3 text-[var(--text-secondary)]">
                                            {st.departures}
                                          </td>
                                          <td className="py-1 pr-3 text-[var(--text-primary)]">
                                            {formatIntegerCount(st.boardedPassengers, locale)} /{' '}
                                            {formatIntegerCount(st.offeredSeats, locale)}
                                          </td>
                                          <td className="py-1 text-[var(--text-primary)]">
                                            {formatBpsPercent(st.loadFactorBps, locale)}
                                          </td>
                                        </tr>
                                      ))}
                                    </tbody>
                                  </table>
                                </div>
                              )}
                            </div>
                          </div>
                        </td>
                      </tr>
                    )}
                    </Fragment>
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
