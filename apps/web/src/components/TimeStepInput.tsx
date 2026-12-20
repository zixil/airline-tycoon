import { floorMod } from '@airline-tycoon/shared';
import { useState, type KeyboardEvent, type MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import {
  formatClockTimeOfDayParts,
  parseClockTimeInput,
  type TimeDisplayFormat,
} from '../i18n/format.js';

export interface TimeStepInputProps {
  /** Authoritative minute-of-day in `[0, 1439]`, typically on the 5-minute grid. */
  readonly valueMinuteOfDay: number;
  readonly timeFormat: TimeDisplayFormat;
  readonly onChange: (nextMinuteOfDay: number) => void;
  readonly ariaLabel: string;
  readonly testId: string;
  readonly disabled?: boolean | undefined;
  readonly className?: string | undefined;
}

/**
 * Dark-theme text + `±5m` / `Shift ±1h` stepper clock input replacing native `<input type="time">`.
 * Supports direct typing (`8:05`, `0805`, `14:30`, `2:15 pm`) rounded up onto the 5-minute grid
 * on blur/Enter, Escape restore, inline `AM`/`PM` pill in 12-hour mode, and keyboard Arrow stepping.
 */
export function TimeStepInput({
  valueMinuteOfDay,
  timeFormat,
  onChange,
  ariaLabel,
  testId,
  disabled = false,
  className = '',
}: TimeStepInputProps) {
  const { t } = useTranslation('common');
  const normalized = floorMod(Math.trunc(valueMinuteOfDay), 1440);
  const formatted = formatClockTimeOfDayParts(normalized, timeFormat);

  const [draft, setDraft] = useState(formatted.text);
  const [editing, setEditing] = useState(false);

  const stepTooltip = t('flightLine.timeStepTooltip');

  const commitDraft = (raw: string) => {
    const parsed = parseClockTimeInput(raw, timeFormat, formatted.period);
    if (parsed !== null) {
      onChange(parsed);
      setDraft(formatClockTimeOfDayParts(parsed, timeFormat).text);
    } else {
      setDraft(formatted.text);
    }
    setEditing(false);
  };

  const applyStep = (deltaMinutes: number) => {
    if (disabled) return;
    const next = floorMod(normalized + deltaMinutes, 1440);
    onChange(next);
    setDraft(formatClockTimeOfDayParts(next, timeFormat).text);
    setEditing(false);
  };

  const handleStepClick = (sign: -1 | 1) => (e: MouseEvent<HTMLButtonElement>) => {
    e.preventDefault();
    const delta = (e.shiftKey ? 60 : 5) * sign;
    applyStep(delta);
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      commitDraft(draft);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      setDraft(formatted.text);
      setEditing(false);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      applyStep(e.shiftKey ? 60 : 5);
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      applyStep(e.shiftKey ? -60 : -5);
    }
  };

  const handleToggleAmPm = () => {
    if (disabled) return;
    const next = floorMod(normalized + 720, 1440);
    onChange(next);
    setDraft(formatClockTimeOfDayParts(next, timeFormat).text);
    setEditing(false);
  };

  return (
    <div
      className={`inline-flex items-center overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11px] focus-within:border-[var(--accent)] ${
        disabled ? 'opacity-50' : ''
      } ${className}`}
    >
      <button
        type="button"
        disabled={disabled}
        data-testid={`${testId}-dec`}
        aria-label={`${ariaLabel} -5m`}
        title={stepTooltip}
        onClick={handleStepClick(-1)}
        className="flex h-[22px] w-4 shrink-0 items-center justify-center border-r border-[var(--border-subtle)]/70 bg-[var(--bg-surface-elevated)] font-mono text-[11px] font-semibold text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed"
      >
        −
      </button>
      <input
        type="text"
        inputMode="numeric"
        data-testid={testId}
        aria-label={ariaLabel}
        disabled={disabled}
        value={editing ? draft : formatted.text}
        onFocus={(e) => {
          setEditing(true);
          setDraft(formatted.text);
          e.currentTarget.select();
        }}
        onChange={(e) => {
          setEditing(true);
          setDraft(e.target.value);
        }}
        onBlur={() => {
          commitDraft(draft);
        }}
        onKeyDown={handleKeyDown}
        className="h-[22px] w-[42px] bg-transparent px-1 text-center font-mono text-[11px] text-[var(--text-primary)] tabular-nums focus:outline-none"
      />
      {timeFormat === '12h' && (
        <button
          type="button"
          disabled={disabled}
          data-testid={`${testId}-ampm`}
          aria-label={`${ariaLabel} ${formatted.period}`}
          onClick={handleToggleAmPm}
          className="flex h-[22px] shrink-0 items-center justify-center border-l border-[var(--border-subtle)]/70 bg-[var(--bg-workspace)] px-1 font-mono text-[9px] font-semibold text-[var(--accent)] hover:bg-[var(--bg-surface-hover)] disabled:cursor-not-allowed"
        >
          {formatted.period}
        </button>
      )}
      <button
        type="button"
        disabled={disabled}
        data-testid={`${testId}-inc`}
        aria-label={`${ariaLabel} +5m`}
        title={stepTooltip}
        onClick={handleStepClick(1)}
        className="flex h-[22px] w-4 shrink-0 items-center justify-center border-l border-[var(--border-subtle)]/70 bg-[var(--bg-surface-elevated)] font-mono text-[11px] font-semibold text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed"
      >
        +
      </button>
    </div>
  );
}
