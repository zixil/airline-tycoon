import { MINUTES_PER_WEEK } from '@airline-tycoon/shared';
import { useTranslation } from 'react-i18next';
import { formatIntegerCount, type TimeDisplayFormat } from '../i18n/format.js';
import type { SupportedLocale } from '../i18n/index.js';
import {
  REPLAY_SPEED_OPTIONS,
  formatReplayClockDisplay,
  type ReplaySpeedMultiplier,
  type ReplayTimezoneMode,
} from '../map/replayHelpers.js';

export interface MapReplayScrubberProps {
  readonly available: boolean;
  readonly isLoading: boolean;
  readonly weekIndex: number | null;
  readonly weekStartMinute: number;
  readonly offsetMinute: number;
  readonly playing: boolean;
  readonly speed: ReplaySpeedMultiplier;
  readonly tzMode: ReplayTimezoneMode;
  readonly homeBaseIata: string;
  readonly homeBaseUtcOffsetMinutes: number;
  readonly airborneCount: number;
  readonly totalWeekFlights: number;
  readonly locale: SupportedLocale;
  readonly timeFormat: TimeDisplayFormat;
  readonly onTogglePlay: () => void;
  readonly onScrubOffset: (nextOffsetMinute: number) => void;
  readonly onChangeSpeed: (speed: ReplaySpeedMultiplier) => void;
  readonly onToggleTzMode: () => void;
  readonly onClose: () => void;
}

export function MapReplayScrubber({
  available,
  isLoading,
  weekIndex,
  weekStartMinute,
  offsetMinute,
  playing,
  speed,
  tzMode,
  homeBaseIata,
  homeBaseUtcOffsetMinutes,
  airborneCount,
  totalWeekFlights,
  locale,
  timeFormat,
  onTogglePlay,
  onScrubOffset,
  onChangeSpeed,
  onToggleTzMode,
  onClose,
}: MapReplayScrubberProps) {
  const { t } = useTranslation('common');

  if (isLoading) {
    return (
      <div
        data-testid="map-replay-scrubber"
        role="region"
        aria-label={t('map.replayTitle')}
        className="pointer-events-auto flex items-center gap-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)]/95 px-3 py-2 text-xs text-[var(--text-secondary)] shadow-2xl"
      >
        <span>{t('states.loading')}</span>
        <button
          type="button"
          data-testid="map-replay-close-btn"
          aria-label={t('saves.closeAction')}
          onClick={onClose}
          className="rounded border border-[var(--border-subtle)] px-1.5 py-0.5 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]"
        >
          ✕
        </button>
      </div>
    );
  }

  if (!available || weekIndex === null) {
    return (
      <div
        data-testid="map-replay-empty-state"
        role="region"
        aria-label={t('map.replayTitle')}
        className="pointer-events-auto flex items-center gap-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)]/95 px-3 py-2 text-xs text-[var(--text-primary)] shadow-2xl"
      >
        <span className="font-semibold text-[var(--accent)]">{t('map.replayTitle')}</span>
        <span className="text-[var(--text-secondary)]">{t('map.replayNoCompletedWeek')}</span>
        <button
          type="button"
          data-testid="map-replay-close-btn"
          aria-label={t('saves.closeAction')}
          onClick={onClose}
          className="rounded border border-[var(--border-subtle)] px-1.5 py-0.5 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]"
        >
          ✕
        </button>
      </div>
    );
  }

  const absoluteMinute = weekStartMinute + offsetMinute;
  const clock = formatReplayClockDisplay({
    absoluteSimMinute: absoluteMinute,
    tzMode,
    homeBaseUtcOffsetMinutes,
    locale,
    timeFormat,
  });

  return (
    <div
      data-testid="map-replay-scrubber"
      role="region"
      aria-label={t('map.replayTitle')}
      className="pointer-events-auto flex flex-wrap items-center gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)]/95 px-3 py-2 text-xs text-[var(--text-primary)] shadow-2xl"
    >
      {/* Week Badge */}
      <span
        data-testid="map-replay-week-badge"
        className="shrink-0 rounded border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 py-0.5 font-mono text-[11px] font-semibold text-[var(--text-primary)] tabular-nums"
      >
        {t('map.replayWeekBadge', { week: weekIndex + 1 })}
      </span>

      {/* Play / Pause */}
      <button
        type="button"
        data-testid="map-replay-play-btn"
        aria-pressed={playing}
        onClick={onTogglePlay}
        className={`min-w-[4.25rem] shrink-0 rounded border px-2.5 py-1 text-center text-xs font-semibold transition ${
          playing
            ? 'at-accent-btn border-transparent'
            : 'border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)]'
        }`}
      >
        {playing ? t('map.playbackPause') : t('map.playbackPlay')}
      </button>

      {/* Speed Selector 1x / 4x / 16x */}
      <div
        role="group"
        aria-label={t('map.replaySpeedLabel')}
        className="flex shrink-0 overflow-hidden rounded border border-[var(--border-subtle)] bg-[var(--bg-workspace)] text-[11px]"
      >
        {REPLAY_SPEED_OPTIONS.map((opt, idx) => {
          const active = speed === opt;
          return (
            <button
              key={opt}
              type="button"
              data-testid={`map-replay-speed-${String(opt)}x`}
              aria-pressed={active}
              onClick={() => {
                onChangeSpeed(opt);
              }}
              className={`px-2 py-1 font-mono font-medium tabular-nums transition ${
                idx > 0 ? 'border-l border-[var(--border-subtle)]' : ''
              } ${
                active
                  ? 'at-accent-btn font-semibold'
                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              {opt}x
            </button>
          );
        })}
      </div>

      {/* Weekly Minute Scrub Slider */}
      <div className="flex min-w-[11rem] flex-1 items-center gap-2 sm:min-w-[14rem]">
        <input
          type="range"
          data-testid="map-replay-slider"
          aria-label={t('map.replayScrubAria')}
          min={0}
          max={MINUTES_PER_WEEK - 1}
          step={1}
          value={Math.floor(offsetMinute)}
          onChange={(e) => {
            onScrubOffset(Number(e.target.value));
          }}
          className="w-full accent-[var(--accent)]"
        />
      </div>

      {/* Live Clock Readout (24h / 12h + UTC / Base Local) */}
      <span
        data-testid="map-replay-clock"
        className="min-w-[8.5rem] shrink-0 whitespace-nowrap font-mono text-[11px] font-semibold text-[var(--text-primary)] tabular-nums"
      >
        {clock.weekdayText} {clock.timeText}{' '}
        <span className="font-normal text-[var(--text-secondary)]">{clock.tzLabel}</span>
      </span>

      {/* UTC / Home Base Local Toggle */}
      <button
        type="button"
        data-testid="map-replay-tz-toggle"
        aria-pressed={tzMode === 'base_local'}
        onClick={onToggleTzMode}
        className="shrink-0 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-2 py-1 font-mono text-[10px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]"
      >
        {tzMode === 'utc'
          ? t('map.replayTzUtc')
          : t('map.replayTzBaseLocal', { iata: homeBaseIata })}
      </button>

      {/* Airborne Counter */}
      <span
        data-testid="map-replay-airborne-count"
        className="shrink-0 whitespace-nowrap rounded border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 py-0.5 font-mono text-[10px] text-[var(--text-secondary)] tabular-nums"
      >
        {t('map.replayAirborneCount', {
          airborne: formatIntegerCount(airborneCount, locale),
          total: formatIntegerCount(totalWeekFlights, locale),
        })}
      </span>

      {/* Close Replay */}
      <button
        type="button"
        data-testid="map-replay-close-btn"
        aria-label={t('map.replayExitAction')}
        title={t('map.replayExitAction')}
        onClick={onClose}
        className="shrink-0 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]"
      >
        ✕
      </button>
    </div>
  );
}
