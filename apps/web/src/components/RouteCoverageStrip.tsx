import { useTranslation } from 'react-i18next';
import {
  formatUtcOffsetLabel,
  type ServiceAircraftAssignmentChip,
} from '../screens/scheduleHelpers.js';
import { StatusBadge } from './UiPrimitives.js';

const DAY_SHORT_KEYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;

export interface RouteCoverageStripProps {
  readonly serviceId: string;
  readonly dayCounts: readonly [number, number, number, number, number, number, number];
  readonly totalWeeklyFrequency: number;
  readonly originUtcOffsetMinutes: number;
  readonly showTimezoneBadge?: boolean;
  readonly testIdPrefix?: string;
}

export function RouteCoverageStrip({
  serviceId,
  dayCounts,
  totalWeeklyFrequency,
  originUtcOffsetMinutes,
  showTimezoneBadge = true,
  testIdPrefix = 'route-coverage',
}: RouteCoverageStripProps) {
  const { t } = useTranslation('common');
  const tzLabel = formatUtcOffsetLabel(originUtcOffsetMinutes);

  return (
    <div
      className="space-y-1"
      data-testid={`${testIdPrefix}-${serviceId}`}
      data-weekly-frequency={String(totalWeeklyFrequency)}
    >
      <div className="flex flex-wrap items-center gap-1.5">
        {totalWeeklyFrequency > 0 ? (
          <span className="font-mono text-xs font-semibold text-[var(--text-primary)] tabular-nums">
            {t('routesPortfolio.weeklyFreqValue', { count: totalWeeklyFrequency })}
          </span>
        ) : (
          <StatusBadge
            tone="warning"
            label={t('routesPortfolio.statusUnassignedZero')}
          />
        )}
        {showTimezoneBadge && (
          <span
            className="rounded border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-1 py-0.2 font-mono text-[10px] text-[var(--text-secondary)]"
            title={t('routesPortfolio.coverageOriginTzHint', { tz: tzLabel })}
          >
            {tzLabel}
          </span>
        )}
      </div>

      <div
        className="inline-grid grid-cols-7 gap-0.5"
        role="group"
        aria-label={t('routesPortfolio.sevenDayCoverageAria', { tz: tzLabel })}
      >
        {DAY_SHORT_KEYS.map((dayKey, idx) => {
          const count = dayCounts[idx] ?? 0;
          const active = count > 0;
          const dayLabel = t(`time.daysShort.${dayKey}`);
          return (
            <span
              key={dayKey}
              data-testid={`${testIdPrefix}-${serviceId}-day-${String(idx)}`}
              data-active={active ? 'true' : 'false'}
              data-count={String(count)}
              title={`${dayLabel}: ${String(count)} (${tzLabel})`}
              className={`inline-flex min-w-[26px] items-center justify-center rounded-[3px] border px-1 py-0.5 font-mono text-[10px] leading-none tabular-nums ${
                active
                  ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] font-semibold text-[var(--accent)]'
                  : 'border-[var(--border-subtle)]/70 bg-[var(--bg-workspace)] text-[var(--text-muted)] opacity-65'
              }`}
            >
              {dayLabel.slice(0, 2)}
              {count > 1 ? `×${String(count)}` : ''}
            </span>
          );
        })}
      </div>
    </div>
  );
}

export interface AssignedAircraftChipsProps {
  readonly serviceId: string;
  readonly chips: readonly ServiceAircraftAssignmentChip[];
  readonly onSelectChip: (chip: ServiceAircraftAssignmentChip) => void;
  readonly emptyLabel?: string;
}

export function AssignedAircraftChips({
  serviceId,
  chips,
  onSelectChip,
  emptyLabel = '—',
}: AssignedAircraftChipsProps) {
  const { t } = useTranslation('common');

  if (chips.length === 0) {
    return <span className="font-mono text-xs text-[var(--text-muted)]">{emptyLabel}</span>;
  }

  return (
    <div
      className="flex flex-wrap gap-1"
      data-testid={`assigned-aircraft-chips-${serviceId}`}
    >
      {chips.map((chip) => (
        <button
          key={chip.chipKey}
          type="button"
          data-testid={`assigned-chip-${serviceId}-${chip.chipKey}`}
          onClick={() => {
            onSelectChip(chip);
          }}
          title={t('routesPortfolio.openTailInScheduleHint', { tail: chip.label })}
          className={`inline-flex items-center gap-1 rounded-[4px] border px-1.5 py-0.5 font-mono text-[11px] transition hover:brightness-110 ${
            chip.kind === 'planned' || chip.isQueued
              ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]'
              : 'border-[var(--border-subtle)] bg-[var(--bg-workspace)] text-[var(--text-primary)] hover:border-[var(--accent-border)]'
          }`}
        >
          <span>{chip.label}</span>
          <span className="text-[10px] opacity-80">({String(chip.weeklyFrequency)}×)</span>
        </button>
      ))}
    </div>
  );
}
