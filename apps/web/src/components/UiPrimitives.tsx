import type { ReactNode } from 'react';

export interface StatusBadgeProps {
  readonly tone: 'neutral' | 'success' | 'warning' | 'danger' | 'info';
  readonly label: string;
  readonly prefix?: string;
}

const TONE_CLASSES: Readonly<Record<StatusBadgeProps['tone'], string>> = {
  neutral: 'border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] text-[var(--text-primary)]',
  success: 'border-[#65B88A]/55 bg-[#65B88A]/15 text-[#A7DFBF]',
  warning: 'border-[#D6AD60]/55 bg-[#D6AD60]/15 text-[#EDD49F]',
  danger: 'border-[#DF7474]/55 bg-[#DF7474]/15 text-[#F4B6B6]',
  info: 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--text-primary)]',
};

const TONE_ICONS: Readonly<Record<StatusBadgeProps['tone'], string>> = {
  neutral: '●',
  success: '✓',
  warning: '▲',
  danger: '✕',
  info: '◆',
};

/**
 * Accessible non-color-only status badge combining distinct shape glyph + localized text.
 */
export function StatusBadge({ tone, label, prefix }: StatusBadgeProps) {
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium whitespace-nowrap ${TONE_CLASSES[tone]}`}
    >
      <span aria-hidden="true">{prefix ?? TONE_ICONS[tone]}</span>
      <span>{label}</span>
    </span>
  );
}

export function PanelCard({
  title,
  actions,
  children,
  testId,
}: {
  readonly title?: string;
  readonly actions?: ReactNode;
  readonly children: ReactNode;
  readonly testId?: string;
}) {
  return (
    <section
      data-testid={testId}
      style={{ padding: 'var(--card-pad)' }}
      className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] shadow-sm"
    >
      {(title !== undefined || actions !== undefined) && (
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-2">
          {title !== undefined && (
            <h2 className="text-base font-semibold text-[var(--text-primary)]">{title}</h2>
          )}
          {actions !== undefined && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
        </div>
      )}
      {children}
    </section>
  );
}

export function MetricTile({
  label,
  value,
  subtext,
  testId,
}: {
  readonly label: string;
  readonly value: string;
  readonly subtext?: string;
  readonly testId?: string;
}) {
  return (
    <div
      data-testid={testId}
      className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-3"
    >
      <div className="text-xs font-medium text-[var(--text-secondary)]">{label}</div>
      <div className="mt-1 text-lg font-semibold text-[var(--text-primary)] tabular-nums break-words">
        {value}
      </div>
      {subtext !== undefined && (
        <div className="mt-0.5 text-xs text-[var(--text-secondary)] tabular-nums">{subtext}</div>
      )}
    </div>
  );
}
