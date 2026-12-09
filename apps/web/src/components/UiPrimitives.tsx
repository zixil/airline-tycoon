import type { ReactNode } from 'react';

export interface StatusBadgeProps {
  readonly tone: 'neutral' | 'success' | 'warning' | 'danger' | 'info';
  readonly label: string;
  readonly prefix?: string;
}

const TONE_CLASSES: Readonly<Record<StatusBadgeProps['tone'], string>> = {
  neutral: 'border-slate-600 bg-slate-800/80 text-slate-200',
  success: 'border-emerald-500/60 bg-emerald-950/70 text-emerald-200',
  warning: 'border-amber-500/60 bg-amber-950/70 text-amber-200',
  danger: 'border-rose-500/60 bg-rose-950/70 text-rose-200',
  info: 'border-sky-500/60 bg-sky-950/70 text-sky-200',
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
      className="rounded-xl border border-slate-700/80 bg-slate-900/80 p-4 shadow-sm"
    >
      {(title !== undefined || actions !== undefined) && (
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-2">
          {title !== undefined && (
            <h2 className="text-base font-semibold text-slate-100">{title}</h2>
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
      className="rounded-lg border border-slate-800 bg-slate-950/70 p-3"
    >
      <div className="text-xs font-medium text-slate-400">{label}</div>
      <div className="mt-1 text-lg font-semibold text-slate-100 break-words">{value}</div>
      {subtext !== undefined && <div className="mt-0.5 text-xs text-slate-400">{subtext}</div>}
    </div>
  );
}
