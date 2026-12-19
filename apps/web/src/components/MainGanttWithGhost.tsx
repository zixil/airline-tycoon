import { MINUTES_PER_DAY } from '@airline-tycoon/shared';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { MainGanttGhostBar } from '../screens/flightLineHelpers.js';
import type { GanttFreezeHorizonSegment } from '../screens/scheduleHelpers.js';

export type PrimaryGanttBarStyle =
  | 'assigned'
  | 'unassigned'
  | 'turnaround'
  | 'maintenance'
  | 'frozen'
  | 'in_flight'
  | 'planned'
  | 'conflict';

export interface PrimaryGanttBar {
  readonly id: string;
  readonly dayIndex: number; // 0=Mon..6=Sun
  readonly startMinOfDay: number;
  readonly endMinOfDay: number;
  readonly label: string;
  readonly sublabel?: string;
  readonly style: PrimaryGanttBarStyle;
  readonly title?: string;
  readonly onClick?: () => void;
}

export interface MainGanttWithGhostProps {
  readonly title: string;
  readonly subtitle?: string;
  readonly primaryBars: readonly PrimaryGanttBar[];
  readonly ghostBars?: readonly MainGanttGhostBar[];
  readonly freezeHorizonBands?: readonly GanttFreezeHorizonSegment[];
  readonly headerRight?: ReactNode;
  readonly emptyHint?: string;
  readonly compact?: boolean;
  readonly testId?: string;
}

const WEEKDAY_KEYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
const HOUR_TICKS = [0, 6, 12, 18, 24] as const;

function pct(minutes: number): string {
  const clamped = Math.max(0, Math.min(MINUTES_PER_DAY, minutes));
  return `${((clamped / MINUTES_PER_DAY) * 100).toFixed(3)}%`;
}

function primaryBarClass(style: PrimaryGanttBarStyle): string {
  switch (style) {
    case 'assigned':
      return 'bg-[#3B82F6]/85 border border-[#93C5FD]/80 text-white shadow-sm';
    case 'planned':
      return 'bg-[#0EA5E9]/75 border border-dashed border-[#BAE6FD] text-white';
    case 'unassigned':
      return 'bg-[#38BDF8]/18 border border-dashed border-[#38BDF8]/85 text-[#BAE6FD]';
    case 'turnaround':
      return 'bg-[#F59E0B]/30 border border-[#FBBF24]/50 text-[#FDE68A]';
    case 'maintenance':
      return 'bg-[#10B981]/22 border border-dashed border-[#34D399]/70 text-[#A7F3D0]';
    case 'frozen':
      return 'bg-[#EF4444]/40 border border-[#FCA5A5]/80 text-[#FEE2E2]';
    case 'in_flight':
      return 'bg-[#8B5CF6]/70 border border-[#DDD6FE]/90 text-white';
    case 'conflict':
      return 'bg-[#EF4444]/75 border border-[#FCA5A5] text-white ring-1 ring-[#FCA5A5]';
  }
}

function ghostBarClass(kind: MainGanttGhostBar['kind']): string {
  switch (kind) {
    case 'ghost_flight':
      return 'bg-[#94A3B8]/32 border border-[#CBD5E1]/55 text-[#E2E8F0]';
    case 'ghost_maintenance':
      return 'bg-[#10B981]/18 border border-dashed border-[#34D399]/60 text-[#A7F3D0]';
    case 'ghost_frozen':
      return 'bg-[#F97316]/30 border border-[#FDBA74]/70 text-[#FFEDD5]';
    case 'ghost_fit':
      return 'bg-[#22C55E]/32 border border-dashed border-[#86EFAC] text-[#DCFCE7]';
    case 'ghost_conflict':
      return 'bg-[#EF4444]/42 border border-[#FCA5A5] text-[#FEE2E2]';
  }
}

export function MainGanttWithGhost({
  title,
  subtitle,
  primaryBars,
  ghostBars = [],
  freezeHorizonBands = [],
  headerRight,
  emptyHint,
  compact = false,
  testId = 'main-gantt',
}: MainGanttWithGhostProps) {
  const { t } = useTranslation('common');
  const rowHeightClass = compact ? 'h-6' : 'h-7';

  return (
    <div
      data-testid={testId}
      className="min-w-0 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]/80 p-3"
    >
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="text-xs font-semibold text-[var(--text-primary)]">{title}</div>
          {subtitle && (
            <div className="truncate text-[11px] text-[var(--text-secondary)]">{subtitle}</div>
          )}
        </div>
        {headerRight && <div className="flex flex-wrap items-center gap-2">{headerRight}</div>}
      </div>

      {/* Hour axis header */}
      <div className="mb-1 flex items-center gap-2 text-[10px] text-[var(--text-muted)]">
        <div className="w-10 shrink-0" />
        <div className="relative h-3.5 flex-1">
          {HOUR_TICKS.map((hour) => (
            <span
              key={hour}
              style={{ left: `${((hour / 24) * 100).toFixed(2)}%` }}
              className={`absolute top-0 -translate-x-1/2 font-mono ${
                hour === 0 ? 'translate-x-0' : hour === 24 ? '-translate-x-full' : ''
              }`}
            >
              {String(hour).padStart(2, '0')}:00
            </span>
          ))}
        </div>
      </div>

      <div className="space-y-1">
        {WEEKDAY_KEYS.map((dayKey, dayIdx) => {
          const dayPrimary = primaryBars.filter((b) => b.dayIndex === dayIdx);
          const dayGhost = ghostBars.filter((b) => b.dayIndex === dayIdx);
          const dayFreeze = freezeHorizonBands.filter((b) => b.dayIndex === dayIdx);

          return (
            <div
              key={dayKey}
              data-testid={`${testId}-day-${String(dayIdx)}`}
              className="flex items-center gap-2"
            >
              <div className="w-10 shrink-0 text-[11px] font-medium text-[var(--text-secondary)]">
                {t(`schedule.weekdays.${dayKey}`)}
              </div>
              <div
                className={`relative ${rowHeightClass} flex-1 overflow-hidden rounded border border-[var(--border-subtle)]/70 bg-[var(--bg-canvas)]/70`}
              >
                {/* 6h vertical guide lines */}
                {[6, 12, 18].map((h) => (
                  <div
                    key={h}
                    style={{ left: `${((h / 24) * 100).toFixed(2)}%` }}
                    className="pointer-events-none absolute inset-y-0 w-px bg-[var(--border-subtle)]/40"
                  />
                ))}

                {/* Freeze horizon tint */}
                {dayFreeze.map((band, idx) => (
                  <div
                    key={`fz-${String(idx)}`}
                    data-testid={`${testId}-freeze-band-${String(dayIdx)}`}
                    style={{
                      left: pct(band.startMinOfDay),
                      width: pct(band.endMinOfDay - band.startMinOfDay),
                    }}
                    className="pointer-events-none absolute inset-y-0 bg-[#EF4444]/16 border-r border-dashed border-[#FCA5A5]/60"
                  />
                ))}

                {/* Background Ghost Overlay layer */}
                {dayGhost.map((g) => {
                  const widthMin = Math.max(12, g.endMinOfDay - g.startMinOfDay);
                  return (
                    <div
                      key={g.id}
                      data-testid={`${testId}-ghost-${g.kind}`}
                      style={{
                        left: pct(g.startMinOfDay),
                        width: pct(widthMin),
                      }}
                      title={g.label || undefined}
                      className={`pointer-events-none absolute inset-y-0.5 flex items-center overflow-hidden rounded px-1 text-[9px] font-medium ${ghostBarClass(g.kind)}`}
                    >
                      {g.label && <span className="truncate">{g.label}</span>}
                    </div>
                  );
                })}

                {/* Primary layer */}
                {dayPrimary.map((bar) => {
                  const widthMin = Math.max(14, bar.endMinOfDay - bar.startMinOfDay);
                  const Tag = bar.onClick ? 'button' : 'div';
                  return (
                    <Tag
                      key={bar.id}
                      {...(bar.onClick ? { type: 'button' as const, onClick: bar.onClick } : {})}
                      data-testid={`${testId}-bar-${bar.style}`}
                      style={{
                        left: pct(bar.startMinOfDay),
                        width: pct(widthMin),
                      }}
                      title={bar.title ?? `${bar.label}${bar.sublabel ? ` (${bar.sublabel})` : ''}`}
                      className={`absolute top-1 bottom-1 flex items-center gap-1 overflow-hidden rounded px-1.5 text-[10px] font-semibold transition ${primaryBarClass(bar.style)} ${
                        bar.onClick ? 'cursor-pointer hover:brightness-110' : ''
                      }`}
                    >
                      <span className="truncate">{bar.label}</span>
                      {bar.sublabel && (
                        <span className="hidden shrink-0 text-[9px] opacity-85 sm:inline">
                          {bar.sublabel}
                        </span>
                      )}
                    </Tag>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>

      {primaryBars.length === 0 && ghostBars.length === 0 && emptyHint && (
        <div className="mt-2 text-center text-[11px] text-[var(--text-muted)]">{emptyHint}</div>
      )}
    </div>
  );
}
