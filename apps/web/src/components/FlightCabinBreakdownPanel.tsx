import {
  CABIN_CLASS4_ORDER,
  type CabinClass4,
  type CabinClass4Counts,
  type CabinFaresCents,
  type CabinFaresCentsString,
  type PublicServiceWeeklyTraffic,
  type RoutePairOwnFinancials,
} from '@airline-tycoon/shared';
import { useTranslation } from 'react-i18next';
import {
  formatBpsPercent,
  formatDecimalCentsString,
  formatIntegerCount,
  parseDecimalBigInt,
} from '../i18n/format.js';
import type { SupportedLocale } from '../i18n/index.js';

export interface FlightCabinBreakdownPanelProps {
  readonly serviceId: string;
  readonly isRealtime: boolean;
  readonly isOwn: boolean;
  readonly locale: SupportedLocale;
  readonly fareCents: string | number;
  readonly cabinFaresCents?: CabinFaresCentsString | CabinFaresCents | undefined;
  readonly scheduledWeeklySeatsTotal: number;
  readonly scheduledWeeklySeatsByCabin?: CabinClass4Counts | undefined;
  readonly traffic: PublicServiceWeeklyTraffic | null;
  readonly ownFinancials: RoutePairOwnFinancials | null;
}

function formatSignedMarginBps(bps: number | null, locale: SupportedLocale): string {
  if (bps === null) return '—';
  const sign = bps > 0 ? '+' : '';
  return `${sign}${formatBpsPercent(bps, locale)}`;
}

function computeProfitMarginBps(
  revenueCents: string,
  contributionCents: string,
): number | null {
  const rev = parseDecimalBigInt(revenueCents);
  if (rev <= 0n) return null;
  const contrib = parseDecimalBigInt(contributionCents);
  const absScaled = (contrib < 0n ? -contrib : contrib) * 10_000n;
  const rounded = (absScaled + rev / 2n) / rev;
  return Number(contrib < 0n ? -rounded : rounded);
}

function resolveConfiguredCabinFare(
  cabin: CabinClass4,
  fareCents: string | number,
  cabinFaresCents: CabinFaresCentsString | CabinFaresCents | undefined,
): string | null {
  const raw = cabinFaresCents?.[cabin];
  if (raw !== undefined) {
    return typeof raw === 'number' ? String(Math.round(raw)) : raw;
  }
  if (cabin === 'economy') {
    return typeof fareCents === 'number' ? String(Math.round(fareCents)) : fareCents;
  }
  return null;
}

/**
 * Shared click-to-expand 4-cabin (`Economy`, `Premium Economy`, `Business`, `First`) + `Total`
 * seat, passenger, load factor, and financial breakdown panel (`RT-4b`).
 * Strictly redacts revenue, operating cost, profit, and margin to `—` when `isOwn === false`.
 */
export function FlightCabinBreakdownPanel({
  serviceId,
  isRealtime,
  isOwn,
  locale,
  fareCents,
  cabinFaresCents,
  scheduledWeeklySeatsTotal,
  scheduledWeeklySeatsByCabin,
  traffic,
  ownFinancials,
}: FlightCabinBreakdownPanelProps) {
  const { t } = useTranslation('common');

  const periodSuffix = isRealtime
    ? t('cabinBreakdown.periodRolling7d')
    : t('cabinBreakdown.periodLastWeek');

  const safeOwnFin = isOwn ? ownFinancials : null;
  const totalBoardedBig = traffic ? parseDecimalBigInt(traffic.boardedPassengers) : null;
  const totalRevenueBig = safeOwnFin ? parseDecimalBigInt(safeOwnFin.legRevenueCents) : null;
  const ancillaryRevenueBig =
    safeOwnFin?.ancillaryRevenueCents !== undefined
      ? parseDecimalBigInt(safeOwnFin.ancillaryRevenueCents)
      : 0n;
  const ticketRevenueBig =
    safeOwnFin === null
      ? null
      : safeOwnFin.ticketRevenueCents !== undefined
        ? parseDecimalBigInt(safeOwnFin.ticketRevenueCents)
        : totalRevenueBig !== null
          ? totalRevenueBig >= ancillaryRevenueBig
            ? totalRevenueBig - ancillaryRevenueBig
            : totalRevenueBig
          : null;
  const showAncillaryReconciliation =
    isOwn &&
    safeOwnFin !== null &&
    (ancillaryRevenueBig > 0n || safeOwnFin.ancillaryRevenueCents !== undefined);
  const totalCostBig = safeOwnFin ? parseDecimalBigInt(safeOwnFin.legOperatingCostCents) : null;
  const totalProfitBig = safeOwnFin ? parseDecimalBigInt(safeOwnFin.legContributionCents) : null;
  const totalMarginBps = safeOwnFin
    ? computeProfitMarginBps(safeOwnFin.legRevenueCents, safeOwnFin.legContributionCents)
    : null;

  const realizedAvgFareCents =
    isOwn && totalRevenueBig !== null && totalBoardedBig !== null && totalBoardedBig > 0n
      ? (totalRevenueBig + totalBoardedBig / 2n) / totalBoardedBig
      : null;

  const hasScheduledCabinMap = scheduledWeeklySeatsByCabin !== undefined;
  const hasTrafficCabinMap =
    traffic?.offeredSeatsByCabin !== undefined || traffic?.boardedPassengersByCabin !== undefined;
  const hasRevenueCabinMap = safeOwnFin?.ownRevenueCentsByCabin !== undefined;

  return (
    <div
      data-testid={`flight-cabin-breakdown-${serviceId}`}
      className="rounded-[5px] border border-[var(--border-subtle)]/80 bg-[var(--bg-canvas)]/75 p-2.5 text-[11px]"
    >
      <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
        <span className="text-[10px] font-semibold uppercase tracking-wide text-[var(--text-secondary)]">
          {t('cabinBreakdown.title')}
        </span>
        {!isOwn && (
          <span className="text-[10px] text-[var(--text-muted)]">
            {t('cabinBreakdown.nonOwnFinancialsRedacted')}
          </span>
        )}
      </div>

      <div className="overflow-x-auto">
        <table className="w-full min-w-[640px] text-left text-[11px]">
          <thead className="border-b border-[var(--border-subtle)]/70 text-[10px] text-[var(--text-muted)]">
            <tr>
              <th className="py-1 pr-2 font-medium">{t('cabinBreakdown.colCabinClass')}</th>
              <th className="py-1 px-2 text-right font-medium">{t('cabinBreakdown.colFare')}</th>
              <th className="py-1 px-2 text-right font-medium">
                {t('cabinBreakdown.colScheduledSeats')}
              </th>
              <th className="py-1 px-2 text-right font-medium">
                {t('cabinBreakdown.colOfferedSeats', { period: periodSuffix })}
              </th>
              <th className="py-1 px-2 text-right font-medium">
                {t('cabinBreakdown.colPassengersLoad', { period: periodSuffix })}
              </th>
              <th className="py-1 pl-2 text-right font-medium">
                {t('cabinBreakdown.colRevenuePnl', { period: periodSuffix })}
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--border-subtle)]/40 font-mono tabular-nums">
            {CABIN_CLASS4_ORDER.map((cabin) => {
              const cfgFare = resolveConfiguredCabinFare(cabin, fareCents, cabinFaresCents);
              const schedSeats = hasScheduledCabinMap
                ? (scheduledWeeklySeatsByCabin[cabin] ?? 0)
                : cabin === 'economy'
                  ? scheduledWeeklySeatsTotal
                  : 0;

              const offeredStr = traffic
                ? hasTrafficCabinMap
                  ? (traffic.offeredSeatsByCabin?.[cabin] ?? '0')
                  : cabin === 'economy'
                    ? traffic.offeredSeats
                    : '0'
                : null;
              const boardedStr = traffic
                ? hasTrafficCabinMap
                  ? (traffic.boardedPassengersByCabin?.[cabin] ?? '0')
                  : cabin === 'economy'
                    ? traffic.boardedPassengers
                    : '0'
                : null;
              const offeredBig = offeredStr !== null ? parseDecimalBigInt(offeredStr) : null;
              const boardedBig = boardedStr !== null ? parseDecimalBigInt(boardedStr) : null;
              const lfBps =
                traffic && offeredBig !== null && offeredBig > 0n
                  ? hasTrafficCabinMap && traffic.loadFactorBpsByCabin?.[cabin] !== undefined
                    ? (traffic.loadFactorBpsByCabin[cabin] ?? null)
                    : boardedBig !== null
                      ? Number((boardedBig * 10_000n + offeredBig / 2n) / offeredBig)
                      : null
                  : null;

              const cabinRevStr =
                isOwn && safeOwnFin
                  ? hasRevenueCabinMap
                    ? (safeOwnFin.ownRevenueCentsByCabin?.[cabin] ?? '0')
                    : cabin === 'economy'
                      ? ticketRevenueBig !== null
                        ? ticketRevenueBig.toString(10)
                        : safeOwnFin.legRevenueCents
                      : '0'
                  : null;
              const cabinRevBig = cabinRevStr !== null ? parseDecimalBigInt(cabinRevStr) : null;
              const revShareBps =
                cabinRevBig !== null && totalRevenueBig !== null && totalRevenueBig > 0n
                  ? Number((cabinRevBig * 10_000n + totalRevenueBig / 2n) / totalRevenueBig)
                  : null;

              const isInactiveRow =
                schedSeats === 0 && (offeredBig === null || offeredBig === 0n);

              return (
                <tr
                  key={cabin}
                  data-testid={`cabin-breakdown-row-${serviceId}-${cabin}`}
                  className={isInactiveRow ? 'opacity-65' : undefined}
                >
                  <td className="py-1.5 pr-2 font-sans font-medium text-[var(--text-primary)]">
                    {t(`cabin.commercialClasses.${cabin}`)}
                  </td>
                  <td className="py-1.5 px-2 text-right text-[var(--text-primary)]">
                    {cfgFare !== null ? formatDecimalCentsString(cfgFare, locale) : '—'}
                  </td>
                  <td className="py-1.5 px-2 text-right text-[var(--text-primary)]">
                    {formatIntegerCount(schedSeats, locale)}
                  </td>
                  <td className="py-1.5 px-2 text-right text-[var(--text-secondary)]">
                    {offeredStr !== null ? formatIntegerCount(offeredStr, locale) : '—'}
                  </td>
                  <td className="py-1.5 px-2 text-right text-[var(--text-secondary)]">
                    {boardedStr !== null ? (
                      <>
                        <span className="text-[var(--text-primary)]">
                          {formatIntegerCount(boardedStr, locale)}
                        </span>{' '}
                        <span className="text-[10px] text-[var(--text-muted)]">
                          ({lfBps !== null ? formatBpsPercent(lfBps, locale) : '—'})
                        </span>
                      </>
                    ) : (
                      '—'
                    )}
                  </td>
                  <td
                    data-testid={`cabin-breakdown-rev-${serviceId}-${cabin}`}
                    className="py-1.5 pl-2 text-right text-[var(--text-primary)]"
                  >
                    {isOwn && cabinRevStr !== null ? (
                      <>
                        <span>{formatDecimalCentsString(cabinRevStr, locale)}</span>
                        {revShareBps !== null && (
                          <span className="ml-1 text-[10px] text-[var(--text-muted)]">
                            ({formatBpsPercent(revShareBps, locale)})
                          </span>
                        )}
                      </>
                    ) : (
                      <span className="text-[var(--text-muted)]">—</span>
                    )}
                  </td>
                </tr>
              );
            })}

            {showAncillaryReconciliation && (
              <tr
                data-testid={`cabin-breakdown-row-${serviceId}-ancillary`}
                className="border-t border-dashed border-[var(--border-subtle)]/60 text-[var(--text-secondary)]"
              >
                <td colSpan={5} className="py-1.5 pr-2 font-sans text-[10px]">
                  {t('cabinBreakdown.ancillaryRowLabel')}
                </td>
                <td
                  data-testid={`cabin-breakdown-rev-${serviceId}-ancillary`}
                  className="py-1.5 pl-2 text-right text-[var(--accent)]"
                >
                  <span>{formatDecimalCentsString(ancillaryRevenueBig, locale)}</span>
                  {totalRevenueBig !== null && totalRevenueBig > 0n && (
                    <span className="ml-1 text-[10px] text-[var(--text-muted)]">
                      (
                      {formatBpsPercent(
                        Number((ancillaryRevenueBig * 10_000n + totalRevenueBig / 2n) / totalRevenueBig),
                        locale,
                      )}
                      )
                    </span>
                  )}
                </td>
              </tr>
            )}

            {/* Bold Total Row */}
            <tr
              data-testid={`cabin-breakdown-row-${serviceId}-total`}
              className="border-t border-[var(--border-subtle)] bg-[var(--bg-surface)]/55 font-semibold text-[var(--text-primary)]"
            >
              <td className="py-1.5 pr-2 font-sans">{t('cabinBreakdown.totalRow')}</td>
              <td
                className="py-1.5 px-2 text-right"
                title={
                  realizedAvgFareCents !== null
                    ? t('cabinBreakdown.realizedAvgFareHint')
                    : undefined
                }
              >
                {realizedAvgFareCents !== null ? (
                  <span>
                    {formatDecimalCentsString(realizedAvgFareCents, locale)}{' '}
                    <span className="font-sans text-[9px] font-normal text-[var(--text-muted)]">
                      {t('cabinBreakdown.avgShort')}
                    </span>
                  </span>
                ) : (
                  <span className="font-normal text-[var(--text-muted)]">—</span>
                )}
              </td>
              <td className="py-1.5 px-2 text-right">
                {formatIntegerCount(scheduledWeeklySeatsTotal, locale)}
              </td>
              <td className="py-1.5 px-2 text-right">
                {traffic ? formatIntegerCount(traffic.offeredSeats, locale) : '—'}
              </td>
              <td className="py-1.5 px-2 text-right">
                {traffic ? (
                  <>
                    <span>{formatIntegerCount(traffic.boardedPassengers, locale)}</span>{' '}
                    <span className="text-[10px] font-normal text-[var(--text-secondary)]">
                      (
                      {traffic.loadFactorBps !== null
                        ? formatBpsPercent(traffic.loadFactorBps, locale)
                        : '—'}
                      )
                    </span>
                  </>
                ) : (
                  '—'
                )}
              </td>
              <td
                data-testid={`cabin-breakdown-rev-${serviceId}-total`}
                className="py-1.5 pl-2 text-right"
              >
                {isOwn && safeOwnFin ? (
                  formatDecimalCentsString(safeOwnFin.legRevenueCents, locale)
                ) : (
                  <span className="font-normal text-[var(--text-muted)]">—</span>
                )}
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      {/* Flight P&L Summary Strip (own-only; redacted for non-own rows) */}
      <div
        data-testid={`cabin-breakdown-pnl-${serviceId}`}
        className="mt-2 flex flex-wrap items-center justify-end gap-x-4 gap-y-1 border-t border-[var(--border-subtle)]/60 pt-1.5 font-mono text-[10px] tabular-nums"
      >
        {isOwn && safeOwnFin && totalCostBig !== null && totalProfitBig !== null ? (
          <>
            {ticketRevenueBig !== null && (
              <span
                data-testid={`cabin-breakdown-pnl-ticket-${serviceId}`}
                className="text-[var(--text-secondary)]"
              >
                {t('cabinBreakdown.pnlTicketRevenue')}:{' '}
                <strong className="text-[var(--text-primary)]">
                  {formatDecimalCentsString(ticketRevenueBig, locale)}
                </strong>
              </span>
            )}
            <span
              data-testid={`cabin-breakdown-pnl-ancillary-${serviceId}`}
              className="text-[var(--text-secondary)]"
            >
              {t('cabinBreakdown.pnlAncillaryRevenue')}:{' '}
              <strong className="text-[var(--accent)]">
                {formatDecimalCentsString(ancillaryRevenueBig, locale)}
              </strong>
            </span>
            <span
              data-testid={`cabin-breakdown-pnl-total-rev-${serviceId}`}
              className="text-[var(--text-secondary)]"
            >
              {t('cabinBreakdown.pnlRevenue')}:{' '}
              <strong className="text-[var(--text-primary)]">
                {formatDecimalCentsString(safeOwnFin.legRevenueCents, locale)}
              </strong>
            </span>
            <span className="text-[var(--text-secondary)]">
              {t('cabinBreakdown.pnlCost')}:{' '}
              <strong className="text-[var(--text-primary)]">
                {formatDecimalCentsString(safeOwnFin.legOperatingCostCents, locale)}
              </strong>
            </span>
            <span
              className={
                totalProfitBig < 0n ? 'font-semibold text-[#FCA5A5]' : 'font-semibold text-[#6EE7B7]'
              }
            >
              {t('cabinBreakdown.pnlProfit')}:{' '}
              {formatDecimalCentsString(safeOwnFin.legContributionCents, locale)}
            </span>
            <span className="text-[var(--text-secondary)]">
              {t('cabinBreakdown.pnlMargin')}:{' '}
              <strong className="text-[var(--text-primary)]">
                {formatSignedMarginBps(totalMarginBps, locale)}
              </strong>
            </span>
          </>
        ) : (
          <span className="text-[var(--text-muted)]">
            {t('cabinBreakdown.pnlRevenue')}: — · {t('cabinBreakdown.pnlCost')}: — ·{' '}
            {t('cabinBreakdown.pnlProfit')}: — · {t('cabinBreakdown.pnlMargin')}: —
          </span>
        )}
      </div>
    </div>
  );
}
