import { ceilToFiveMinutes } from '@airline-tycoon/shared';
import { useState, type KeyboardEvent, type MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';

export interface DurationStepInputProps {
  readonly valueMinutes: number;
  readonly minMinutes: number;
  readonly maxMinutes?: number | undefined;
  readonly onChange: (nextMinutes: number) => void;
  readonly ariaLabel: string;
  readonly testId: string;
  readonly disabled?: boolean | undefined;
  readonly className?: string | undefined;
}

/**
 * Dark-theme numeric duration input with `±5m` / `Shift ±1h` steppers for turnaround dwell minutes.
 * Clamps and rounds up typed values onto the 5-minute grid (`>= minMinutes`).
 */
export function DurationStepInput({
  valueMinutes,
  minMinutes,
  maxMinutes = 720,
  onChange,
  ariaLabel,
  testId,
  disabled = false,
  className = '',
}: DurationStepInputProps) {
  const { t } = useTranslation('common');
  const safeMin = ceilToFiveMinutes(Math.max(0, Math.trunc(minMinutes)));
  const safeMax = Math.max(safeMin, Math.trunc(maxMinutes));
  const clampedValue = Math.max(safeMin, Math.min(safeMax, Math.trunc(valueMinutes)));

  const [draft, setDraft] = useState(String(clampedValue));
  const [editing, setEditing] = useState(false);

  const stepTooltip = t('flightLine.timeStepTooltip');

  const commitDraft = (raw: string) => {
    const cleaned = raw.trim().replace(/m$/i, '');
    const parsed = Number(cleaned);
    if (cleaned.length > 0 && Number.isFinite(parsed)) {
      const snapped = ceilToFiveMinutes(Math.max(0, Math.trunc(parsed)));
      const next = Math.max(safeMin, Math.min(safeMax, snapped));
      onChange(next);
      setDraft(String(next));
    } else {
      setDraft(String(clampedValue));
    }
    setEditing(false);
  };

  const applyStep = (deltaMinutes: number) => {
    if (disabled) return;
    const rawNext = clampedValue + deltaMinutes;
    const snapped =
      deltaMinutes >= 0
        ? Math.ceil(rawNext / 5) * 5
        : Math.floor(rawNext / 5) * 5;
    const next = Math.max(safeMin, Math.min(safeMax, snapped));
    onChange(next);
    setDraft(String(next));
    setEditing(false);
  };

  const handleStepClick = (sign: -1 | 1) => (e: MouseEvent<HTMLButtonElement>) => {
    e.preventDefault();
    applyStep((e.shiftKey ? 60 : 5) * sign);
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      commitDraft(draft);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      setDraft(String(clampedValue));
      setEditing(false);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      applyStep(e.shiftKey ? 60 : 5);
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      applyStep(e.shiftKey ? -60 : -5);
    }
  };

  return (
    <div
      className={`inline-flex items-center overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11px] focus-within:border-[var(--accent)] ${
        disabled ? 'opacity-50' : ''
      } ${className}`}
    >
      <button
        type="button"
        disabled={disabled || clampedValue <= safeMin}
        data-testid={`${testId}-dec`}
        aria-label={`${ariaLabel} -5m`}
        title={stepTooltip}
        onClick={handleStepClick(-1)}
        className="flex h-[22px] w-4 shrink-0 items-center justify-center border-r border-[var(--border-subtle)]/70 bg-[var(--bg-surface-elevated)] font-mono text-[11px] font-semibold text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-40"
      >
        −
      </button>
      <input
        type="text"
        inputMode="numeric"
        data-testid={testId}
        aria-label={ariaLabel}
        disabled={disabled}
        value={editing ? draft : String(clampedValue)}
        onFocus={(e) => {
          setEditing(true);
          setDraft(String(clampedValue));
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
        className="h-[22px] w-[32px] bg-transparent px-1 text-center font-mono text-[11px] text-[var(--text-primary)] tabular-nums focus:outline-none"
      />
      <span className="pr-1 font-mono text-[9px] text-[var(--text-secondary)]">m</span>
      <button
        type="button"
        disabled={disabled || clampedValue >= safeMax}
        data-testid={`${testId}-inc`}
        aria-label={`${ariaLabel} +5m`}
        title={stepTooltip}
        onClick={handleStepClick(1)}
        className="flex h-[22px] w-4 shrink-0 items-center justify-center border-l border-[var(--border-subtle)]/70 bg-[var(--bg-surface-elevated)] font-mono text-[11px] font-semibold text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-40"
      >
        +
      </button>
    </div>
  );
}
