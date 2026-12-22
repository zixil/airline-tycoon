import {
  REALTIME_SPEED_MULTIPLIERS,
  asSimMinute,
  asUtcOffsetMinutes,
  resolveWorldClockMode,
  simMinuteToLocalParts,
  type AircraftId,
  type PlanProjectionResponse,
  type RealtimeSpeedMultiplier,
  type WorldSummaryResponse,
} from '@airline-tycoon/shared';
import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ApiClientError,
  useAirportsQuery,
  useReportsQuery,
  useSetWorldClockMutation,
} from '../api/index.js';
import type { AdvanceWeekController } from '../hooks/useAdvanceWeekController.js';
import {
  formatDecimalCentsString,
  formatWeekNumber,
  parseDecimalBigInt,
} from '../i18n/format.js';
import type { SupportedLocale } from '../i18n/index.js';
import { formatRealtimeClockParts } from '../screens/realtimeTailHelpers.js';
import { useAppStore, type AppScreenId } from '../state/useAppStore.js';
import {
  computeInterpolatedSimMinute,
  useRealtimeStore,
} from '../state/useRealtimeStore.js';
import { AviationGlyphSvg, HudPortaledTooltip } from './AviationStatusIcon.js';
import { RealtimeTransitionsPopover } from './RealtimeTransitionsPopover.js';

export interface HudSaveStatusBadge {
  readonly tone: 'success' | 'info' | 'warning';
  readonly label: string;
}

export interface GameHUDProps {
  readonly world: WorldSummaryResponse;
  readonly planProjection: PlanProjectionResponse | null;
  readonly locale: SupportedLocale;
  readonly activeScreen: AppScreenId;
  readonly advanceController: AdvanceWeekController;
  readonly saveStatusBadge: HudSaveStatusBadge | null;
  readonly isUpdatingData?: boolean;
  readonly isSwitchingWorld?: boolean;
  readonly isExiting: boolean;
  readonly onOpenQueuedPlans: () => void;
  readonly onOpenSaveLoad: () => void;
  readonly onOpenScreen: (screen: AppScreenId) => void;
}

const UTC_DAY_KEYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;

interface RealtimeHudMetricsLeafProps {
  readonly world: WorldSummaryResponse;
  readonly locale: SupportedLocale;
  readonly isShellLocked: boolean;
  readonly onOpenFleet: () => void;
}

const RealtimeHudMetricsLeaf = memo(function RealtimeHudMetricsLeaf({
  world,
  locale,
  isShellLocked,
  onOpenFleet,
}: RealtimeHudMetricsLeafProps) {
  const { t } = useTranslation('common');
  const liveCashCents = useRealtimeStore((s) =>
    s.worldId === world.worldId && s.playerHud ? s.playerHud.cashCents : world.player.cashCents,
  );
  const liveRolling7dProfitCents = useRealtimeStore((s) =>
    s.worldId === world.worldId && s.playerHud
      ? s.playerHud.rolling7dProfitCents
      : (world.rolling7d?.flightContributionCents ?? '0'),
  );
  const liveFleetCount = useRealtimeStore((s) =>
    s.worldId === world.worldId && s.playerHud ? s.playerHud.fleetCount : world.player.fleetCount,
  );

  const rollingProfitBigInt = parseDecimalBigInt(liveRolling7dProfitCents);
  const rollingProfitDisplay = formatDecimalCentsString(liveRolling7dProfitCents, locale);

  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
      <HudPortaledTooltip title={t('header.cashLabel')} tooltipTestId="hud-cash-tooltip">
        {({ ref, describedBy, onMouseEnter, onMouseLeave, onFocus, onBlur }) => (
          <div
            ref={ref}
            tabIndex={0}
            aria-label={t('header.cashLabel')}
            aria-describedby={describedBy}
            data-testid="hud-cash-metric"
            onMouseEnter={onMouseEnter}
            onMouseLeave={onMouseLeave}
            onFocus={onFocus}
            onBlur={onBlur}
            className="flex cursor-default items-center gap-1.5 rounded-[4px] px-1 py-0.5 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-focus)]"
          >
            <span
              data-testid="hud-cash-icon"
              className="inline-flex shrink-0 items-center text-[#A7DFBF]"
            >
              <AviationGlyphSvg category="cash" size={16} />
            </span>
            <span
              className="font-mono font-semibold text-[#A7DFBF] tabular-nums"
              data-testid="header-cash"
            >
              {formatDecimalCentsString(liveCashCents, locale)}
            </span>
          </div>
        )}
      </HudPortaledTooltip>

      <span
        aria-hidden="true"
        className="hidden h-4 w-px bg-[var(--border-subtle)] md:inline-block"
      />

      <div className="flex items-baseline gap-1.5">
        <span className="text-[11px] text-[var(--text-secondary)]">
          {t('realtime.hud.rolling7dProfitLabel')}
        </span>
        <span
          data-testid="hud-rolling-7d-profit"
          className={`font-mono font-semibold tabular-nums ${
            rollingProfitBigInt > 0n
              ? 'text-[var(--status-positive)]'
              : rollingProfitBigInt < 0n
                ? 'text-[var(--status-negative)]'
                : 'text-[var(--text-primary)]'
          }`}
        >
          {rollingProfitDisplay}
        </span>
      </div>

      <span
        aria-hidden="true"
        className="hidden h-4 w-px bg-[var(--border-subtle)] md:inline-block"
      />

      <HudPortaledTooltip
        title={t('hud.fleetTooltipOwnedOnly', { owned: liveFleetCount })}
        tooltipTestId="hud-fleet-tooltip"
      >
        {({ ref, describedBy, onMouseEnter, onMouseLeave, onFocus, onBlur }) => (
          <div
            ref={ref}
            onMouseEnter={onMouseEnter}
            onMouseLeave={onMouseLeave}
            className="inline-flex"
          >
            <button
              type="button"
              data-testid="hud-fleet-count"
              aria-label={t('hud.fleetTooltipOwnedOnly', { owned: liveFleetCount })}
              aria-describedby={describedBy}
              disabled={isShellLocked}
              onFocus={onFocus}
              onBlur={onBlur}
              onClick={onOpenFleet}
              className="flex items-center gap-1.5 rounded-[4px] px-1.5 py-0.5 hover:bg-[var(--bg-surface-hover)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-focus)] disabled:cursor-not-allowed disabled:opacity-50"
            >
              <span
                data-testid="hud-fleet-icon"
                className="inline-flex shrink-0 items-center text-[var(--text-secondary)]"
              >
                <AviationGlyphSvg category="fleet" size={16} />
              </span>
              <span className="inline-flex items-baseline font-mono font-semibold text-[var(--text-primary)] tabular-nums">
                {liveFleetCount}
              </span>
            </button>
          </div>
        )}
      </HudPortaledTooltip>
    </div>
  );
});

interface RealtimeHudClockLeafProps {
  readonly world: WorldSummaryResponse;
  readonly homeBaseUtcOffsetMinutes: number;
  readonly homeBaseIata: string;
  readonly isShellLocked: boolean;
}

/**
 * Isolated leaf component that subscribes to `displaySimMinute` and only triggers a local
 * React state update when the integer displayed simulation minute changes—preventing 60 FPS
 * re-renders of `GameHUD` or any sibling modals/workspaces.
 */
const RealtimeHudClockLeaf = memo(function RealtimeHudClockLeaf({
  world,
  homeBaseUtcOffsetMinutes,
  homeBaseIata,
  isShellLocked,
}: RealtimeHudClockLeafProps) {
  const { t } = useTranslation('common');
  const timeFormat = useAppStore((s) => s.timeFormat);
  const tzMode = useAppStore((s) => s.timetableTimezoneMode);
  const setTzMode = useAppStore((s) => s.setTimetableTimezoneMode);

  const paused = useRealtimeStore((s) =>
    s.worldId === world.worldId ? s.paused : (world.clock?.paused ?? true),
  );
  const anchorSimMinute = useRealtimeStore((s) =>
    s.worldId === world.worldId ? s.anchorSimMinute : world.simMinute,
  );
  const anchorPerfMs = useRealtimeStore((s) =>
    s.worldId === world.worldId ? s.anchorPerfMs : 0,
  );
  const speed = useRealtimeStore((s) =>
    s.worldId === world.worldId ? s.speed : (world.clock?.speed ?? 1),
  );

  const [displayedIntMinute, setDisplayedIntMinute] = useState<number>(() =>
    Math.floor(anchorSimMinute),
  );
  const continuousMinuteRef = useRef<number>(anchorSimMinute);

  useEffect(() => {
    if (paused) {
      continuousMinuteRef.current = anchorSimMinute;
      return;
    }

    let rafId: number | null = null;
    let cancelled = false;

    const tick = (nowPerfMs: number) => {
      if (cancelled) return;
      const interp = computeInterpolatedSimMinute(
        {
          anchorSimMinute,
          anchorPerfMs,
          paused: false,
          speed,
        },
        nowPerfMs,
        continuousMinuteRef.current,
      );
      continuousMinuteRef.current = interp;
      const nextInt = Math.floor(interp);
      setDisplayedIntMinute((prev) => (prev === nextInt ? prev : nextInt));
      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);
    return () => {
      cancelled = true;
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
      }
    };
  }, [anchorPerfMs, anchorSimMinute, paused, speed]);

  const effectiveMinute = paused ? Math.floor(anchorSimMinute) : displayedIntMinute;
  const offsetMinutes = tzMode === 'base_local' ? homeBaseUtcOffsetMinutes : 0;
  const clockParts = formatRealtimeClockParts(effectiveMinute, offsetMinutes, timeFormat);
  const weekdayLabel = t(`time.daysShort.${clockParts.dayKey}`);
  const tzBadgeText = tzMode === 'base_local' ? homeBaseIata : 'UTC';

  return (
    <div
      data-testid="hud-live-clock"
      data-sim-minute={effectiveMinute}
      className="flex items-center gap-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 py-1 tabular-nums"
    >
      <span className="font-mono font-semibold text-[var(--text-primary)]" data-testid="header-week">
        {t('header.weekBadge', { week: clockParts.weekNumber })}
      </span>
      <span aria-hidden="true" className="text-[var(--border-subtle)]">
        ·
      </span>
      <span
        className="font-mono text-[11px] font-medium text-[var(--text-primary)]"
        data-testid="hud-utc-clock"
      >
        {weekdayLabel} {clockParts.timeText}
      </span>
      <button
        type="button"
        data-testid="hud-clock-tz-toggle"
        disabled={isShellLocked}
        onClick={() => {
          setTzMode(tzMode === 'utc' ? 'base_local' : 'utc');
        }}
        title={t('realtime.hud.toggleTimezoneHint', { base: homeBaseIata })}
        className="rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--text-secondary)] transition hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
      >
        {tzBadgeText}
      </button>
    </div>
  );
});

interface RealtimeHudSpeedControlsProps {
  readonly world: WorldSummaryResponse;
  readonly isShellLocked: boolean;
}

const RealtimeHudSpeedControls = memo(function RealtimeHudSpeedControls({
  world,
  isShellLocked,
}: RealtimeHudSpeedControlsProps) {
  const { t } = useTranslation('common');
  const setLastError = useAppStore((s) => s.setLastError);
  const paused = useRealtimeStore((s) =>
    s.worldId === world.worldId ? s.paused : (world.clock?.paused ?? true),
  );
  const speed = useRealtimeStore((s) =>
    s.worldId === world.worldId ? s.speed : (world.clock?.speed ?? 1),
  );
  const lastActiveSpeed = useRealtimeStore((s) =>
    s.worldId === world.worldId ? s.lastActiveSpeed : (world.clock?.speed ?? 1),
  );
  const clockMutation = useSetWorldClockMutation(world.worldId);

  const controlsDisabled = isShellLocked || world.pausedForBankruptcy;

  const submitClockUpdate = async (payload: {
    readonly paused?: boolean;
    readonly speed?: RealtimeSpeedMultiplier;
  }) => {
    setLastError(null);
    try {
      const res = await clockMutation.mutateAsync(payload);
      useRealtimeStore.getState().applyClockResponse(res);
    } catch (err) {
      if (err instanceof ApiClientError) {
        setLastError(err.toEnvelopeError());
      } else {
        setLastError({ code: 'INTERNAL_ERROR', message: String(err) });
      }
    }
  };

  const handleTogglePause = () => {
    if (controlsDisabled) return;
    if (paused) {
      void submitClockUpdate({ paused: false, speed: lastActiveSpeed });
    } else {
      void submitClockUpdate({ paused: true });
    }
  };

  const handleSelectSpeed = (targetSpeed: RealtimeSpeedMultiplier) => {
    if (controlsDisabled) return;
    void submitClockUpdate({ paused: false, speed: targetSpeed });
  };

  return (
    <div
      role="group"
      aria-label={t('realtime.hud.speedControlsAria')}
      data-testid="hud-speed-controls"
      data-paused={paused ? 'true' : 'false'}
      data-speed={String(speed)}
      className="inline-flex items-center overflow-hidden rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)]"
    >
      <button
        type="button"
        data-testid="hud-clock-toggle-btn"
        aria-pressed={!paused}
        aria-label={paused ? t('realtime.hud.playAction') : t('realtime.hud.pauseAction')}
        title={`${paused ? t('realtime.hud.playAction') : t('realtime.hud.pauseAction')} (Space)`}
        disabled={controlsDisabled}
        onClick={(e) => {
          if (e.detail > 0) {
            e.currentTarget.blur();
          }
          handleTogglePause();
        }}
        className={`inline-flex items-center gap-1 px-2.5 py-1 text-xs font-semibold transition focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent-focus)] disabled:cursor-not-allowed disabled:opacity-50 ${
          paused
            ? 'bg-[var(--status-warning)]/20 text-[#FDE68A] hover:bg-[var(--status-warning)]/30'
            : 'at-accent-btn'
        }`}
      >
        <span aria-hidden="true">{paused ? '▶' : '⏸'}</span>
        <span className="hidden sm:inline">
          {paused ? t('realtime.hud.pausedBadge') : t('realtime.hud.playingBadge')}
        </span>
      </button>

      {REALTIME_SPEED_MULTIPLIERS.map((mult) => {
        const isActive = !paused && speed === mult;
        const isSelectedWhilePaused = paused && lastActiveSpeed === mult;
        return (
          <button
            key={mult}
            type="button"
            data-testid={`hud-speed-btn-${String(mult)}`}
            aria-pressed={isActive}
            disabled={controlsDisabled}
            onClick={(e) => {
              if (e.detail > 0) {
                e.currentTarget.blur();
              }
              handleSelectSpeed(mult);
            }}
            className={`border-l border-[var(--border-subtle)] px-2 py-1 font-mono text-[11px] font-semibold tabular-nums transition focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent-focus)] disabled:cursor-not-allowed disabled:opacity-50 ${
              isActive
                ? 'at-accent-btn'
                : isSelectedWhilePaused
                  ? 'bg-[var(--bg-surface-elevated)] text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)]'
                  : 'text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]'
            }`}
          >
            {mult}×
          </button>
        );
      })}
    </div>
  );
});

export function GameHUD({
  world,
  planProjection,
  locale,
  activeScreen,
  advanceController,
  saveStatusBadge,
  isUpdatingData = false,
  isSwitchingWorld = false,
  isExiting,
  onOpenQueuedPlans,
  onOpenSaveLoad,
  onOpenScreen,
}: GameHUDProps) {
  const { t } = useTranslation('common');
  const isRealtime = resolveWorldClockMode(world.settings) === 'realtime';
  const setSelectedAircraftId = useAppStore((s) => s.setSelectedAircraftId);

  const airportsQuery = useAirportsQuery(world.worldId, world.stateVersion);
  const reportsQuery = useReportsQuery(isRealtime ? null : world.worldId, world.stateVersion);

  const { iataByAirportId, utcOffsetByAirportId } = useMemo(() => {
    const iataMap = new Map<string, string>();
    const offsetMap = new Map<string, number>();
    for (const ap of airportsQuery.data?.airports ?? []) {
      iataMap.set(ap.id, ap.iataCode);
      offsetMap.set(ap.id, ap.utcOffsetMinutes);
    }
    return { iataByAirportId: iataMap, utcOffsetByAirportId: offsetMap };
  }, [airportsQuery.data?.airports]);

  const ownedBaseIds = useMemo(
    () =>
      world.player.operatingBaseIds.length > 0
        ? world.player.operatingBaseIds
        : [world.player.homeAirportId],
    [world.player.homeAirportId, world.player.operatingBaseIds],
  );

  const baseIataList = useMemo(
    () => ownedBaseIds.map((id) => iataByAirportId.get(id) ?? id),
    [iataByAirportId, ownedBaseIds],
  );

  const homeBaseId = world.player.homeAirportId;
  const homeBaseIata = iataByAirportId.get(homeBaseId) ?? homeBaseId;
  const homeBaseUtcOffsetMinutes = utcOffsetByAirportId.get(homeBaseId) ?? 0;

  const baseSummaryText =
    baseIataList.length <= 3
      ? baseIataList.join(', ')
      : `${baseIataList.slice(0, 2).join(', ')} +${String(baseIataList.length - 2)}`;

  const pendingBaseBadgeText = useMemo(() => {
    if (isRealtime) return '';
    const ownedSet = new Set<string>(ownedBaseIds);
    const tokens: string[] = [];
    const seen = new Set<string>();
    for (const change of world.pendingBaseChanges) {
      const code = iataByAirportId.get(change.airportId) ?? change.airportId;
      const prefix = change.kind === 'EstablishBase' ? '+' : '-';
      const token = `${prefix}${code}`;
      if (!seen.has(token)) {
        seen.add(token);
        tokens.push(token);
      }
    }
    for (const plannedId of planProjection?.plannedOperatingBaseIds ?? []) {
      if (ownedSet.has(plannedId)) continue;
      const code = iataByAirportId.get(plannedId) ?? plannedId;
      const token = `+${code}`;
      if (!seen.has(token)) {
        seen.add(token);
        tokens.push(token);
      }
    }
    return tokens.join(', ');
  }, [
    iataByAirportId,
    isRealtime,
    ownedBaseIds,
    planProjection?.plannedOperatingBaseIds,
    world.pendingBaseChanges,
  ]);

  const pendingPlanCount =
    planProjection?.pendingPlans.length ??
    world.recentBatches.filter(
      (b) => b.airlineId === world.playerAirlineId && b.status === 'PENDING',
    ).length;

  const plannedFleetCount = planProjection?.plannedFleet.length ?? 0;

  const hasQueuedCashDelta =
    !isRealtime &&
    planProjection !== null &&
    planProjection.pendingPlans.length > 0 &&
    planProjection.projectedRemainingCashCents !== world.player.cashCents;

  const weeklyReports = reportsQuery.data?.weeklyReports ?? [];
  const latestReport = weeklyReports.length > 0 ? weeklyReports[weeklyReports.length - 1] : null;
  const latestNetProfitRaw = latestReport?.metrics.netProfitCents;
  const hasCompletedProfit = typeof latestNetProfitRaw === 'string';
  const latestProfitBigInt = hasCompletedProfit ? parseDecimalBigInt(latestNetProfitRaw) : null;
  const latestProfitDisplay = hasCompletedProfit
    ? formatDecimalCentsString(latestNetProfitRaw, locale)
    : '—';

  const utcParts = simMinuteToLocalParts(asSimMinute(world.simMinute), asUtcOffsetMinutes(0));
  const utcDayKey = UTC_DAY_KEYS[utcParts.localDayOfWeek] ?? 'mon';
  const utcClock = `${t(`time.daysShort.${utcDayKey}`)} ${String(utcParts.localHour).padStart(2, '0')}:${String(utcParts.localMinuteOfHour).padStart(2, '0')} UTC`;
  const weekNumber = formatWeekNumber(world.simMinute);

  const isFloatingOnMap = activeScreen === 'map';
  const isShellLocked = isExiting || isSwitchingWorld;

  const saveToneClasses =
    saveStatusBadge?.tone === 'success'
      ? 'border-[var(--status-positive)]/45 bg-[var(--status-positive)]/12 text-[#A7DFBF]'
      : saveStatusBadge?.tone === 'info'
        ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--text-primary)]'
        : 'border-[var(--status-warning)]/45 bg-[var(--status-warning)]/12 text-[#EDD49F]';

  const handleJumpToTail = (aircraftId: AircraftId) => {
    setSelectedAircraftId(aircraftId);
    onOpenScreen('fleet');
  };

  return (
    <header
      data-testid="game-hud"
      data-world-id={world.worldId}
      data-world-version={world.stateVersion}
      data-clock-mode={isRealtime ? 'realtime' : 'weekly'}
      className={
        isFloatingOnMap
          ? 'pointer-events-none shrink-0 px-3 pt-2.5'
          : 'pointer-events-auto shrink-0 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2'
      }
    >
      <div
        className={
          isFloatingOnMap
            ? 'pointer-events-auto flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-surface)]/95 px-3 py-1.5 shadow-xl'
            : 'flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5'
        }
      >
        {/* Left: Airline identity mark + operating bases */}
        <div className="flex min-w-0 items-center gap-2.5">
          <button
            type="button"
            data-testid="hud-airline-btn"
            disabled={isShellLocked}
            onClick={() => {
              onOpenScreen('overview');
            }}
            className="flex min-w-0 items-center gap-2 rounded-[4px] px-1.5 py-1 text-left hover:bg-[var(--bg-surface-hover)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-focus)] disabled:cursor-not-allowed disabled:opacity-50"
            title={t('hud.openOverviewHint')}
          >
            <span
              aria-hidden="true"
              className="h-4 w-1.5 shrink-0 rounded-[2px]"
              style={{ backgroundColor: 'var(--accent)' }}
            />
            <span
              className="max-w-[12rem] truncate text-[13px] font-semibold text-[var(--text-primary)]"
              data-testid="header-airline-name"
            >
              {world.player.name}
            </span>
          </button>

          <span
            aria-hidden="true"
            className="hidden h-4 w-px bg-[var(--border-subtle)] sm:inline-block"
          />

          <button
            type="button"
            data-testid="hud-operating-bases"
            disabled={isShellLocked}
            onClick={() => {
              onOpenScreen('airports');
            }}
            className="flex items-center gap-1.5 rounded-[4px] px-1.5 py-1 text-left hover:bg-[var(--bg-surface-hover)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-focus)] disabled:cursor-not-allowed disabled:opacity-50"
            title={baseIataList.join(', ')}
          >
            <span className="text-[11px] text-[var(--text-secondary)]">
              {t('hud.basesCount', { count: ownedBaseIds.length })}
            </span>
            <span className="font-mono text-xs font-semibold text-[var(--text-primary)]">
              {baseSummaryText}
            </span>
            {pendingBaseBadgeText.length > 0 && (
              <span
                data-testid="hud-pending-bases-badge"
                className="rounded-[4px] border border-[#EAB308]/60 bg-[#EAB308]/18 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[#FDE047] tabular-nums"
              >
                {pendingBaseBadgeText}
              </span>
            )}
          </button>
        </div>

        {/* Center: Cash, Profit (Rolling 7d in realtime / Last Weekly in weekly), Fleet Count */}
        {isRealtime ? (
          <RealtimeHudMetricsLeaf
            world={world}
            locale={locale}
            isShellLocked={isShellLocked}
            onOpenFleet={() => {
              onOpenScreen('fleet');
            }}
          />
        ) : (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
            <HudPortaledTooltip
              title={t('header.cashLabel')}
              detail={
                hasQueuedCashDelta
                  ? t('hud.cashTooltipProjected', {
                      committed: formatDecimalCentsString(world.player.cashCents, locale),
                      projected: formatDecimalCentsString(
                        planProjection.projectedRemainingCashCents,
                        locale,
                      ),
                    })
                  : undefined
              }
              tooltipTestId="hud-cash-tooltip"
            >
              {({ ref, describedBy, onMouseEnter, onMouseLeave, onFocus, onBlur }) => (
                <div
                  ref={ref}
                  tabIndex={0}
                  aria-label={t('header.cashLabel')}
                  aria-describedby={describedBy}
                  data-testid="hud-cash-metric"
                  onMouseEnter={onMouseEnter}
                  onMouseLeave={onMouseLeave}
                  onFocus={onFocus}
                  onBlur={onBlur}
                  className="flex cursor-default items-center gap-1.5 rounded-[4px] px-1 py-0.5 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-focus)]"
                >
                  <span
                    data-testid="hud-cash-icon"
                    className="inline-flex shrink-0 items-center text-[#A7DFBF]"
                  >
                    <AviationGlyphSvg category="cash" size={16} />
                  </span>
                  <span
                    className="font-mono font-semibold text-[#A7DFBF] tabular-nums"
                    data-testid="header-cash"
                  >
                    {formatDecimalCentsString(world.player.cashCents, locale)}
                  </span>
                  {hasQueuedCashDelta && (
                    <span
                      data-testid="hud-projected-cash"
                      className="font-mono text-[11px] text-[#EDD49F] tabular-nums"
                    >
                      →{' '}
                      {formatDecimalCentsString(planProjection.projectedRemainingCashCents, locale)}
                    </span>
                  )}
                </div>
              )}
            </HudPortaledTooltip>

            <span
              aria-hidden="true"
              className="hidden h-4 w-px bg-[var(--border-subtle)] md:inline-block"
            />

            <div className="flex items-baseline gap-1.5">
              <span className="text-[11px] text-[var(--text-secondary)]">
                {t('hud.profitLabel')}
              </span>
              <span
                data-testid="hud-weekly-profit"
                className={`font-mono font-semibold tabular-nums ${
                  latestProfitBigInt === null
                    ? 'text-[var(--text-secondary)]'
                    : latestProfitBigInt > 0n
                      ? 'text-[var(--status-positive)]'
                      : latestProfitBigInt < 0n
                        ? 'text-[var(--status-negative)]'
                        : 'text-[var(--text-primary)]'
                }`}
              >
                {latestProfitDisplay}
              </span>
            </div>

            <span
              aria-hidden="true"
              className="hidden h-4 w-px bg-[var(--border-subtle)] md:inline-block"
            />

            <HudPortaledTooltip
              title={
                plannedFleetCount > 0
                  ? t('hud.fleetTooltipWithPlanned', {
                      owned: world.player.fleetCount,
                      planned: plannedFleetCount,
                    })
                  : t('hud.fleetTooltipOwnedOnly', { owned: world.player.fleetCount })
              }
              tooltipTestId="hud-fleet-tooltip"
            >
              {({ ref, describedBy, onMouseEnter, onMouseLeave, onFocus, onBlur }) => (
                <div
                  ref={ref}
                  onMouseEnter={onMouseEnter}
                  onMouseLeave={onMouseLeave}
                  className="inline-flex"
                >
                  <button
                    type="button"
                    data-testid="hud-fleet-count"
                    aria-label={
                      plannedFleetCount > 0
                        ? t('hud.fleetTooltipWithPlanned', {
                            owned: world.player.fleetCount,
                            planned: plannedFleetCount,
                          })
                        : t('hud.fleetTooltipOwnedOnly', { owned: world.player.fleetCount })
                    }
                    aria-describedby={describedBy}
                    disabled={isShellLocked}
                    onFocus={onFocus}
                    onBlur={onBlur}
                    onClick={() => {
                      onOpenScreen('fleet');
                    }}
                    className="flex items-center gap-1.5 rounded-[4px] px-1.5 py-0.5 hover:bg-[var(--bg-surface-hover)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-focus)] disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <span
                      data-testid="hud-fleet-icon"
                      className="inline-flex shrink-0 items-center text-[var(--text-secondary)]"
                    >
                      <AviationGlyphSvg category="fleet" size={16} />
                    </span>
                    <span className="inline-flex items-baseline font-mono font-semibold tabular-nums">
                      <span className="text-[var(--text-primary)]">{world.player.fleetCount}</span>
                      {plannedFleetCount > 0 && (
                        <span data-testid="hud-planned-fleet-cue" className="text-[#FBBF24]">
                          +{plannedFleetCount}
                        </span>
                      )}
                    </span>
                  </button>
                </div>
              )}
            </HudPortaledTooltip>
          </div>
        )}

        {/* Right: Realtime Clock + Speed Bar + Transitions(N) OR Legacy Weekly Controls */}
        <div className="flex flex-wrap items-center gap-2 text-xs">
          {isUpdatingData && (
            <span
              role="status"
              data-testid="hud-updating-indicator"
              className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)]"
            >
              {t('states.updating')}
            </span>
          )}

          {isRealtime ? (
            <>
              <RealtimeTransitionsPopover
                world={world}
                iataByAirportId={iataByAirportId}
                homeBaseUtcOffsetMinutes={homeBaseUtcOffsetMinutes}
                homeBaseIata={homeBaseIata}
                disabled={isShellLocked}
                onJumpToTail={handleJumpToTail}
              />

              <RealtimeHudClockLeaf
                world={world}
                homeBaseUtcOffsetMinutes={homeBaseUtcOffsetMinutes}
                homeBaseIata={homeBaseIata}
                isShellLocked={isShellLocked}
              />

              {saveStatusBadge && (
                <button
                  type="button"
                  data-testid="header-save-load-btn"
                  disabled={isShellLocked}
                  onClick={onOpenSaveLoad}
                  className={`hidden rounded-[4px] border px-2 py-1 text-[11px] font-medium transition hover:brightness-110 disabled:opacity-50 xl:inline-flex ${saveToneClasses}`}
                  title={t('header.saveLoadAction')}
                >
                  <span data-testid="header-save-status">{saveStatusBadge.label}</span>
                </button>
              )}

              <RealtimeHudSpeedControls world={world} isShellLocked={isShellLocked} />
            </>
          ) : (
            <>
              <div className="flex items-center gap-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 py-1 tabular-nums">
                <span
                  className="font-mono font-semibold text-[var(--text-primary)]"
                  data-testid="header-week"
                >
                  {t('header.weekBadge', { week: weekNumber })}
                </span>
                <span aria-hidden="true" className="text-[var(--border-subtle)]">
                  ·
                </span>
                <span
                  className="font-mono text-[11px] text-[var(--text-secondary)]"
                  data-testid="hud-utc-clock"
                >
                  {utcClock}
                </span>
              </div>

              {saveStatusBadge && (
                <button
                  type="button"
                  data-testid="header-save-load-btn"
                  disabled={isShellLocked}
                  onClick={onOpenSaveLoad}
                  className={`hidden rounded-[4px] border px-2 py-1 text-[11px] font-medium transition hover:brightness-110 disabled:opacity-50 xl:inline-flex ${saveToneClasses}`}
                  title={t('header.saveLoadAction')}
                >
                  <span data-testid="header-save-status">{saveStatusBadge.label}</span>
                </button>
              )}

              <button
                type="button"
                data-testid="header-queued-plans"
                disabled={isShellLocked}
                onClick={onOpenQueuedPlans}
                className={`inline-flex items-center gap-1.5 rounded-[5px] border px-2.5 py-1 text-xs font-semibold tabular-nums transition focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-focus)] disabled:cursor-not-allowed disabled:opacity-50 ${
                  pendingPlanCount > 0
                    ? 'border-[var(--status-warning)]/60 bg-[var(--status-warning)]/18 text-[#F3DFB3] hover:bg-[var(--status-warning)]/28'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)]'
                }`}
              >
                <span>{t('hud.queuedPlansButton')}</span>
                <span
                  data-testid="hud-queued-plans-count"
                  className={`rounded-[3px] px-1.5 py-0.5 font-mono text-[11px] leading-none ${
                    pendingPlanCount > 0
                      ? 'bg-[var(--status-warning)]/30 text-[#FFF2D4]'
                      : 'bg-[var(--bg-workspace)] text-[var(--text-secondary)]'
                  }`}
                >
                  {pendingPlanCount}
                </span>
              </button>

              <button
                type="button"
                data-testid="advance-week-btn"
                disabled={
                  advanceController.isAdvancing || world.pausedForBankruptcy || isShellLocked
                }
                onClick={() => {
                  void advanceController.handleAdvanceWeek();
                }}
                className="at-accent-btn rounded-[5px] px-3 py-1 text-xs font-semibold transition focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-focus)] disabled:cursor-not-allowed disabled:opacity-50"
              >
                {advanceController.isAdvancing
                  ? t('overview.advancingJob', { stage: advanceController.jobStage ?? 'RUNNING' })
                  : t('overview.advanceWeekAction')}
              </button>
            </>
          )}
        </div>
      </div>
    </header>
  );
}
