import type { WorldSummaryResponse } from '@airline-tycoon/shared';
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { useReportsQuery } from '../api/index.js';
import { PanelCard, StatusBadge } from '../components/UiPrimitives.js';
import { formatBpsPercent, formatIntegerCount } from '../i18n/format.js';
import type { SupportedLocale } from '../i18n/index.js';

export interface RivalsScreenProps {
  readonly world: WorldSummaryResponse;
  readonly locale: SupportedLocale;
}

export function RivalsScreen({ world, locale }: RivalsScreenProps) {
  const { t } = useTranslation('common');
  const reportsQuery = useReportsQuery(world.worldId, world.stateVersion);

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

  return (
    <div className="space-y-4" data-testid="rivals-screen">
      <PanelCard title={t('rivals.title')}>
        <p className="mb-3 rounded border border-sky-800/60 bg-sky-950/40 px-3 py-2 text-xs text-sky-200">
          ◆ {t('rivals.redactionNotice')}
        </p>

        {world.rivals.length === 0 ? (
          <p className="text-sm text-slate-400">{t('rivals.noRivals')}</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-800 text-slate-400">
                <tr>
                  <th className="py-2 pr-3">{t('rivals.colAirline')}</th>
                  <th className="py-2 pr-3">{t('rivals.colHome')}</th>
                  <th className="py-2 pr-3">{t('rivals.colStatus')}</th>
                  <th className="py-2 pr-3">{t('rivals.colFleet')}</th>
                  <th className="py-2 pr-3">{t('rivals.colServices')}</th>
                  <th className="py-2 pr-3">{t('rivals.colCompletedTrips')}</th>
                  <th className="py-2 pr-3">{t('rivals.colMarketShare')}</th>
                  <th className="py-2">{t('rivals.colFlights')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {world.rivals.map((rival) => {
                  const pub = latestByRival.get(rival.id);
                  return (
                    <tr key={rival.id}>
                      <td className="py-2 pr-3 font-medium text-slate-100">
                        {rival.name}
                        <div className="font-mono text-[11px] text-slate-400">{rival.id}</div>
                      </td>
                      <td className="py-2 pr-3 font-mono text-slate-300">{rival.homeAirportId}</td>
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
                      <td className="py-2 pr-3 text-slate-200">
                        {pub ? formatIntegerCount(pub.completedOdTrips, locale) : '0'}
                      </td>
                      <td className="py-2 pr-3 text-slate-200">
                        {pub ? formatBpsPercent(pub.marketShareBps, locale) : '—'}
                      </td>
                      <td className="py-2 text-slate-200">{pub?.flightsCompleted ?? 0}</td>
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
