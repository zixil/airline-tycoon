import {
  MINUTES_PER_DAY,
  MINUTES_PER_WEEK,
  floorMod,
  requiresWeeklyBaseMaintenanceWindow,
  type WorldClockMode,
} from '@airline-tycoon/shared';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { formatGanttHourTick, type TimeDisplayFormat } from '../i18n/format.js';
import {
  packGanttRowSubLanes,
  type MainGanttGhostBar,
} from '../screens/flightLineHelpers.js';
import type { GanttFreezeHorizonSegment } from '../screens/scheduleHelpers.js';
import { useAppStore } from '../state/useAppStore.js';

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
  readonly laneGroup?: number;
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
  readonly docked?: boolean;
  readonly reserveGhostSpace?: boolean;
  readonly timeFormat?: TimeDisplayFormat | undefined;
  readonly clockMode?: WorldClockMode;
  /** Optional current simulation minute-of-week (`0..10079`) in display timezone for live real-time cursor. */
  readonly currentMinuteOfWeek?: number | null | undefined;
  readonly testId?: string;
}

const WEEKDAY_KEYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
const LABEL_HOUR_TICKS = [0, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24] as const;
const GRID_HOURS = [
  1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23,
] as const;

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
      return 'bg-[#64748B]/18 border border-dashed border-[#94A3B8]/70 text-[#CBD5E1]';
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

function ghostLayerZIndex(kind: MainGanttGhostBar['kind']): number {
  switch (kind) {
    case 'ghost_maintenance':
      return 1;
    case 'ghost_flight':
      return 2;
    case 'ghost_fit':
      return 3;
    case 'ghost_frozen':
      return 4;
    case 'ghost_conflict':
      return 5;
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
  docked = false,
  reserveGhostSpace = false,
  timeFormat,
  clockMode,
  currentMinuteOfWeek = null,
  testId = 'main-gantt',
}: MainGanttWithGhostProps) {
  const { t } = useTranslation('common');
  const storeTimeFormat = useAppStore((s) => s.timeFormat);
  const effectiveTimeFormat = timeFormat ?? storeTimeFormat;
  const showMaintenanceBars = requiresWeeklyBaseMaintenanceWindow(clockMode);
  const normalizedCursorWeekMin =
    currentMinuteOfWeek !== null && Number.isFinite(currentMinuteOfWeek)
      ? floorMod(Math.floor(currentMinuteOfWeek), MINUTES_PER_WEEK)
      : null;
  const cursorDayIndex =
    normalizedCursorWeekMin !== null ? Math.floor(normalizedCursorWeekMin / MINUTES_PER_DAY) : null;
  const cursorMinOfDay =
    normalizedCursorWeekMin !== null && cursorDayIndex !== null
      ? normalizedCursorWeekMin - cursorDayIndex * MINUTES_PER_DAY
      : 0;
  const outerBorderVerticalPx = 2; // 1px top + 1px bottom border on day-track under border-box
  const ghostBorderTopPx = 1; // 1px dashed border-t on ghost-track under border-box
  const laneHeightPx = docked ? 13 : compact ? 20 : 24;
  const laneGapPx = docked ? 1 : 2;
  const padTopPx = docked ? 1 : 3;
  const padBottomPx = docked ? 1 : 3;
  const ghostLaneHeightPx = docked || compact ? 14 : 16;
  const ghostLaneGapPx = docked ? 1 : 2;
  const ghostPadTopPx = 2;
  const ghostPadBottomPx = 2;

  const computeGhostAreaHeightPx = (ghostLaneCount: number): number => {
    const lanes = Math.max(1, ghostLaneCount);
    return (
      ghostBorderTopPx +
      ghostPadTopPx +
      lanes * ghostLaneHeightPx +
      Math.max(0, lanes - 1) * ghostLaneGapPx +
      ghostPadBottomPx
    );
  };
  const reservedGhostHeightPx = computeGhostAreaHeightPx(1);

  return (
    <div
      data-testid={testId}
      className={`min-w-0 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]/80 ${
        docked ? 'p-1.5' : 'p-2.5'
      }`}
    >
      <div
        className={`flex flex-nowrap items-center justify-between gap-2 ${
          docked ? 'mb-0.5 h-4' : 'mb-1.5 min-h-8'
        }`}
      >
        <div className={docked ? 'flex min-w-0 flex-1 items-center gap-2' : 'min-w-0 flex-1'}>
          <div className="h-4 shrink-0 leading-4 truncate text-xs font-semibold text-[var(--text-primary)]">
            {title}
          </div>
          {subtitle !== undefined && (
            <div
              data-testid={`${testId}-subtitle`}
              title={subtitle}
              className={`h-4 leading-4 truncate text-[var(--text-secondary)] ${
                docked ? 'min-w-0 flex-1 text-[10px]' : 'text-[11px]'
              }`}
            >
              {subtitle}
            </div>
          )}
        </div>
        {headerRight && (
          <div className="flex shrink-0 items-center gap-2">{headerRight}</div>
        )}
      </div>

      {/* High-precision 2-hour labeled axis header */}
      <div
        className={`flex items-center gap-2 text-[var(--text-muted)] ${
          docked ? 'mb-0.5 text-[9px]' : 'mb-1 text-[10px]'
        }`}
      >
        <div className="w-10 shrink-0" />
        <div className={`relative flex-1 ${docked ? 'h-3' : 'h-3.5'}`}>
          {LABEL_HOUR_TICKS.map((hour) => (
            <span
              key={hour}
              data-testid={`${testId}-hour-tick-${String(hour)}`}
              style={{ left: `${((hour / 24) * 100).toFixed(2)}%` }}
              className={`absolute top-0 -translate-x-1/2 font-mono whitespace-nowrap ${
                hour === 0 ? 'translate-x-0' : hour === 24 ? '-translate-x-full' : ''
              } ${hour % 6 === 0 ? 'font-semibold text-[var(--text-secondary)]' : 'opacity-80'}`}
            >
              {formatGanttHourTick(hour, effectiveTimeFormat)}
            </span>
          ))}
        </div>
      </div>

      <div className={docked ? 'max-h-[268px] space-y-0.5 overflow-y-auto pr-0.5' : 'space-y-1'}>
        {WEEKDAY_KEYS.map((dayKey, dayIdx) => {
          const dayPrimary = primaryBars.filter(
            (b) => b.dayIndex === dayIdx && (showMaintenanceBars || b.style !== 'maintenance'),
          );
          const dayGhost = ghostBars.filter(
            (b) => b.dayIndex === dayIdx && (showMaintenanceBars || b.kind !== 'ghost_maintenance'),
          );
          const dayFreeze = freezeHorizonBands.filter((b) => b.dayIndex === dayIdx);

          const packedPrimary = packGanttRowSubLanes(dayPrimary);
          const packedGhost = dayGhost.length > 0 ? packGanttRowSubLanes(dayGhost) : null;

          const primaryAreaHeightPx =
            padTopPx +
            packedPrimary.laneCount * laneHeightPx +
            Math.max(0, packedPrimary.laneCount - 1) * laneGapPx +
            padBottomPx;

          const hasDayGhost = packedGhost !== null && packedGhost.items.length > 0;
          const showGhostTrack = reserveGhostSpace || hasDayGhost;
          const ghostAreaHeightPx = reserveGhostSpace
            ? reservedGhostHeightPx
            : hasDayGhost
              ? computeGhostAreaHeightPx(packedGhost.laneCount)
              : 0;
          const innerRowHeightPx = primaryAreaHeightPx + ghostAreaHeightPx;
          const totalRowHeightPx = innerRowHeightPx + outerBorderVerticalPx;

          return (
            <div
              key={dayKey}
              data-testid={`${testId}-day-${String(dayIdx)}`}
              data-sublane-count={String(packedPrimary.laneCount)}
              data-row-height={String(totalRowHeightPx)}
              data-inner-height={String(innerRowHeightPx)}
              className="flex items-start gap-2"
            >
              <div
                style={{ lineHeight: `${String(primaryAreaHeightPx)}px` }}
                className="w-10 shrink-0 text-[11px] font-medium text-[var(--text-secondary)]"
              >
                {t(`schedule.weekdays.${dayKey}`)}
              </div>
              <div
                data-testid={`${testId}-day-track-${String(dayIdx)}`}
                data-inner-height={String(innerRowHeightPx)}
                style={{ height: `${String(totalRowHeightPx)}px` }}
                className="relative flex-1 overflow-hidden rounded border border-[var(--border-subtle)]/70 bg-[var(--bg-canvas)]/70"
              >
                {/* 1-hour vertical hairline gridlines (6h major, 2h medium, 1h subtle) */}
                {GRID_HOURS.map((h) => {
                  const tier = h % 6 === 0 ? 'major' : h % 2 === 0 ? 'medium' : 'minor';
                  const toneClass =
                    tier === 'major'
                      ? 'bg-[var(--border-subtle)]/55'
                      : tier === 'medium'
                        ? 'bg-[var(--border-subtle)]/30'
                        : 'bg-[var(--border-subtle)]/16';
                  return (
                    <div
                      key={h}
                      data-gridline-hour={String(h)}
                      data-grid-tier={tier}
                      style={{ left: `${((h / 24) * 100).toFixed(2)}%` }}
                      className={`pointer-events-none absolute inset-y-0 w-px ${toneClass}`}
                    />
                  );
                })}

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

                {/* Live real-time simulation clock cursor */}
                {cursorDayIndex === dayIdx && (
                  <div
                    data-testid={`${testId}-live-cursor`}
                    data-minute-of-day={String(cursorMinOfDay)}
                    style={{ left: pct(cursorMinOfDay) }}
                    className="pointer-events-none absolute inset-y-0 z-20 w-0.5 bg-[var(--accent)] shadow-[0_0_6px_var(--accent)]"
                  />
                )}

                {/* Primary sub-lanes (packed non-overlapping) */}
                {packedPrimary.items.map(({ bar, laneIndex }) => {
                  const widthMin = Math.max(14, bar.endMinOfDay - bar.startMinOfDay);
                  const topPx = padTopPx + laneIndex * (laneHeightPx + laneGapPx);
                  const Tag = bar.onClick ? 'button' : 'div';
                  return (
                    <Tag
                      key={bar.id}
                      {...(bar.onClick ? { type: 'button' as const, onClick: bar.onClick } : {})}
                      data-testid={`${testId}-bar-${bar.style}`}
                      data-sublane={String(laneIndex)}
                      style={{
                        left: pct(bar.startMinOfDay),
                        width: pct(widthMin),
                        top: `${String(topPx)}px`,
                        height: `${String(laneHeightPx)}px`,
                      }}
                      title={bar.title ?? `${bar.label}${bar.sublabel ? ` (${bar.sublabel})` : ''}`}
                      className={`absolute flex items-center gap-1 overflow-hidden rounded font-semibold transition ${
                        docked ? 'px-1 text-[9px] leading-none' : 'px-1.5 text-[10px]'
                      } ${primaryBarClass(bar.style)} ${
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

                {/* Dedicated compact Ghost sub-track beneath primary Flight Line sub-lanes */}
                {showGhostTrack && (
                  <div
                    data-testid={`${testId}-ghost-track-${String(dayIdx)}`}
                    data-ghost-active={hasDayGhost ? 'true' : 'false'}
                    data-ghost-top={String(primaryAreaHeightPx)}
                    data-ghost-height={String(ghostAreaHeightPx)}
                    style={{
                      top: `${String(primaryAreaHeightPx)}px`,
                      height: `${String(ghostAreaHeightPx)}px`,
                    }}
                    className={`pointer-events-none absolute inset-x-0 overflow-hidden border-t border-dashed ${
                      hasDayGhost
                        ? 'border-[var(--border-subtle)]/70 bg-[var(--bg-surface)]/45'
                        : 'border-[var(--border-subtle)]/30 bg-[var(--bg-surface)]/20'
                    }`}
                  >
                    {hasDayGhost &&
                      packedGhost.items.map(({ bar: g, laneIndex }) => {
                        const widthMin = Math.max(12, g.endMinOfDay - g.startMinOfDay);
                        const effectiveLane = reserveGhostSpace ? 0 : laneIndex;
                        const topPx =
                          ghostPadTopPx + effectiveLane * (ghostLaneHeightPx + ghostLaneGapPx);
                        return (
                          <div
                            key={g.id}
                            data-testid={`${testId}-ghost-${g.kind}`}
                            data-sublane={String(laneIndex)}
                            style={{
                              left: pct(g.startMinOfDay),
                              width: pct(widthMin),
                              top: `${String(topPx)}px`,
                              height: `${String(ghostLaneHeightPx)}px`,
                              zIndex: ghostLayerZIndex(g.kind),
                            }}
                            title={g.label || undefined}
                            className={`pointer-events-none absolute flex items-center overflow-hidden rounded px-1 font-medium leading-none ${
                              docked || compact ? 'text-[9px]' : 'text-[10px]'
                            } ${ghostBarClass(g.kind)}`}
                          >
                            {g.label && <span className="truncate">{g.label}</span>}
                          </div>
                        );
                      })}
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {primaryBars.length === 0 &&
        emptyHint &&
        (reserveGhostSpace || ghostBars.length === 0) && (
          <div
            data-testid={`${testId}-empty-hint`}
            aria-hidden={ghostBars.length > 0 ? 'true' : undefined}
            className={`mt-2 h-4 leading-4 truncate text-center text-[11px] text-[var(--text-muted)] ${
              ghostBars.length > 0 ? 'invisible' : ''
            }`}
          >
            {emptyHint}
          </div>
        )}
    </div>
  );
}
