import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

export type AviationIconCategory =
  | 'high_plateau'
  | 'plateau_airfield'
  | 'standard_airfield'
  | 'out_of_range'
  | 'runway_short'
  | 'weight_limit'
  | 'cash'
  | 'insufficient_cash'
  | 'fleet';

export type AviationIconVariant = 'certified' | 'airport' | 'capped' | 'blocked';

export interface AviationGlyphSvgProps {
  readonly category: AviationIconCategory;
  readonly variant?: AviationIconVariant | undefined;
  readonly size?: number | undefined;
  readonly className?: string | undefined;
}

export interface AviationStatusIconProps {
  readonly category: AviationIconCategory;
  readonly variant: AviationIconVariant;
  readonly title: string;
  readonly detail?: string | undefined;
  readonly size?: number | undefined;
  readonly testId?: string | undefined;
  readonly tooltipTestId?: string | undefined;
  readonly dataIssueKind?: string | undefined;
  readonly dataIssueSeverity?: string | undefined;
  readonly className?: string | undefined;
}

interface TooltipCoords {
  readonly top: number;
  readonly left: number;
  readonly placement: 'top' | 'bottom';
}

const TOOLTIP_MAX_WIDTH = 296;
const TOOLTIP_VIEWPORT_MARGIN = 12;

function getBadgeToneClasses(
  category: AviationIconCategory,
  variant: AviationIconVariant,
): string {
  if (variant === 'airport') {
    if (category === 'high_plateau') {
      return 'bg-[#EF4444]/20 text-[#FCA5A5] ring-1 ring-[#EF4444]/40';
    }
    if (category === 'plateau_airfield') {
      return 'bg-[#F59E0B]/20 text-[#FBBF24] ring-1 ring-[#F59E0B]/35';
    }
    if (category === 'standard_airfield') {
      return 'bg-[#94A3B8]/16 text-[#CBD5E1] ring-1 ring-[#94A3B8]/30';
    }
  }
  switch (variant) {
    case 'certified':
      return 'bg-[#10B981]/18 text-[#34D399] ring-1 ring-[#10B981]/35';
    case 'airport':
    case 'capped':
      return 'bg-[#F59E0B]/20 text-[#FBBF24] ring-1 ring-[#F59E0B]/35';
    case 'blocked':
      return 'bg-[#EF4444]/20 text-[#FCA5A5] ring-1 ring-[#EF4444]/40';
  }
}

function getTooltipToneClasses(
  category: AviationIconCategory,
  variant: AviationIconVariant,
): string {
  if (variant === 'airport') {
    if (category === 'high_plateau') {
      return 'border-[#EF4444]/60 bg-[#231516] text-[#FEE2E2]';
    }
    if (category === 'plateau_airfield') {
      return 'border-[#F59E0B]/60 bg-[#1F1C14] text-[#FDE68A]';
    }
    if (category === 'standard_airfield') {
      return 'border-[#64748B]/60 bg-[#1B1D22] text-[#E2E8F0]';
    }
  }
  switch (variant) {
    case 'certified':
      return 'border-[#10B981]/60 bg-[#10221C] text-[#D1FAE5]';
    case 'airport':
    case 'capped':
      return 'border-[#F59E0B]/60 bg-[#1F1C14] text-[#FDE68A]';
    case 'blocked':
      return 'border-[#EF4444]/60 bg-[#231516] text-[#FEE2E2]';
  }
}

/**
 * Pure non-interactive inline SVG glyph for aviation status & cash categories.
 * Safe to embed inside `<button>` elements without nesting interactive controls.
 */
export function AviationGlyphSvg({
  category,
  variant = 'certified',
  size = 14,
  className,
}: AviationGlyphSvgProps) {
  switch (category) {
    case 'high_plateau':
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
          className={className}
        >
          {/* Twin Mountain Peaks */}
          <path
            d="M1.6 13H14.4L10.7 6.6L8.7 10L5.9 4.5L1.6 13Z"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinejoin="round"
          />
          <path
            d="M4.6 7.4L5.9 8.4L7.2 7.4"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          {variant === 'blocked' && (
            <path
              d="M2.2 13.8L13.8 2.2"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
            />
          )}
        </svg>
      );
    case 'plateau_airfield':
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
          className={className}
        >
          {/* Elevated flat-top mesa / foothill */}
          <path
            d="M1.8 12.6L4.6 6.8H11.4L14.2 12.6H1.8Z"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinejoin="round"
          />
          <path
            d="M5.6 9.6H10.4"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
          />
        </svg>
      );
    case 'standard_airfield':
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
          className={className}
        >
          {/* Standard lowland horizon with clean airfield strip */}
          <path
            d="M1.8 11.8H14.2"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
          />
          <path
            d="M5.4 11.8L6.8 5.2H9.2L10.6 11.8"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinejoin="round"
          />
          <path
            d="M8 6.8V8.4M8 9.8V10.8"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
          />
        </svg>
      );
    case 'out_of_range':
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
          className={className}
        >
          {/* Curved Route Arc stopping short of destination pin */}
          <path
            d="M2 12.2C3.5 7.4 6.5 5.4 9.2 7.4"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
          />
          <path
            d="M8.2 8.7L10.2 6.1"
            stroke="currentColor"
            strokeWidth="1.7"
            strokeLinecap="round"
          />
          <circle cx="12.6" cy="5.2" r="1.8" stroke="currentColor" strokeWidth="1.6" />
          <path
            d="M12.6 7.2V11.6"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
          />
          <circle cx="2" cy="12.2" r="1" fill="currentColor" />
        </svg>
      );
    case 'runway_short':
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
          className={className}
        >
          {/* Runway strip with threshold stripes and top length-limit bar */}
          <path
            d="M2.2 3.2H13.8"
            stroke="currentColor"
            strokeWidth="1.7"
            strokeLinecap="round"
          />
          <path
            d="M4.6 3.5L3.1 13.5"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
          />
          <path
            d="M11.4 3.5L12.9 13.5"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
          />
          <path
            d="M8 5.2V7.2M8 9.2V11.2"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
          />
          <path
            d="M4.9 12.6H6.5M9.5 12.6H11.1"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
        </svg>
      );
    case 'weight_limit':
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
          className={className}
        >
          {/* Weight mass / calibration scale silhouette for MTOW / MZFW / MLW */}
          <path
            d="M6.2 5V4.2C6.2 3.2 7 2.4 8 2.4C9 2.4 9.8 3.2 9.8 4.2V5"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
          />
          <path
            d="M4.8 5.2H11.2L13.1 13.2H2.9L4.8 5.2Z"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinejoin="round"
          />
          <path
            d="M5.9 9.7H10.1"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
          />
        </svg>
      );
    case 'cash':
    case 'insufficient_cash':
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
          className={className}
        >
          {/* Banknote / currency silhouette */}
          <rect
            x="1.8"
            y="4.2"
            width="12.4"
            height="7.6"
            rx="1.4"
            stroke="currentColor"
            strokeWidth="1.5"
          />
          <circle cx="8" cy="8" r="1.8" stroke="currentColor" strokeWidth="1.5" />
          <path
            d="M4 6.3V9.7M12 6.3V9.7"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
          />
          {category === 'insufficient_cash' && (
            <path
              d="M2.2 13.6L13.8 2.4"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
            />
          )}
        </svg>
      );
    case 'fleet':
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
          className={className}
        >
          {/* Crisp 16x16 commercial aircraft top-down silhouette */}
          <path
            d="M8 1.5C8.55 1.5 9 1.95 9 2.5V6.1L14.2 9.1V10.6L9 9.1V12.2L11 13.5V14.6L8 13.8L5 14.6V13.5L7 12.2V9.1L1.8 10.6V9.1L7 6.1V2.5C7 1.95 7.45 1.5 8 1.5Z"
            fill="currentColor"
          />
        </svg>
      );
  }
}

/**
 * Aviation status SVG icon (`high_plateau`, `plateau_airfield`, `standard_airfield`,
 * `out_of_range`, `runway_short`, `weight_limit`, `cash`, `insufficient_cash`)
 * backed by an instant viewport-portaled (`position: fixed`, `document.body`) hover/focus tooltip
 * so scrollable dropdowns, modals, and tables never clip explanations.
 */
export function AviationStatusIcon({
  category,
  variant,
  title,
  detail,
  size = 15,
  testId,
  tooltipTestId = 'envelope-issue-tooltip',
  dataIssueKind,
  dataIssueSeverity,
  className = '',
}: AviationStatusIconProps) {
  const tooltipId = useId();
  const triggerRef = useRef<HTMLSpanElement | null>(null);
  const tooltipRef = useRef<HTMLDivElement | null>(null);
  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState<TooltipCoords | null>(null);

  const computeCoords = useCallback(() => {
    const el = triggerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const estHeight = detail ? 88 : 48;
    const placeAbove = rect.top > estHeight + TOOLTIP_VIEWPORT_MARGIN;
    setCoords({
      top: placeAbove ? rect.top - 8 : rect.bottom + 8,
      left: rect.left + rect.width / 2,
      placement: placeAbove ? 'top' : 'bottom',
    });
  }, [detail]);

  useLayoutEffect(() => {
    if (!open || !coords) return;
    const tipEl = tooltipRef.current;
    if (!tipEl) return;
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
    const tipWidth = tipEl.getBoundingClientRect().width;
    const halfW = tipWidth / 2;
    const clampedCenter = Math.max(
      TOOLTIP_VIEWPORT_MARGIN + halfW,
      Math.min(vw - TOOLTIP_VIEWPORT_MARGIN - halfW, coords.left),
    );
    tipEl.style.left = `${String(clampedCenter)}px`;
  }, [coords, open]);

  const handleOpen = useCallback(() => {
    computeCoords();
    setOpen(true);
  }, [computeCoords]);

  const handleClose = useCallback(() => {
    setOpen(false);
  }, []);

  useEffect(() => {
    if (!open) return;
    const onScrollOrResize = () => {
      computeCoords();
    };
    window.addEventListener('scroll', onScrollOrResize, true);
    window.addEventListener('resize', onScrollOrResize);
    return () => {
      window.removeEventListener('scroll', onScrollOrResize, true);
      window.removeEventListener('resize', onScrollOrResize);
    };
  }, [computeCoords, open]);

  const boxSize = Math.max(16, size + 3);
  const ariaLabel = detail ? `${title}: ${detail}` : title;

  return (
    <>
      <span
        ref={triggerRef}
        tabIndex={0}
        role="img"
        aria-label={ariaLabel}
        aria-describedby={open ? tooltipId : undefined}
        data-testid={testId}
        data-icon-category={category}
        data-icon-variant={variant}
        data-issue-kind={dataIssueKind}
        data-issue-severity={dataIssueSeverity}
        onMouseEnter={handleOpen}
        onMouseLeave={handleClose}
        onFocus={handleOpen}
        onBlur={handleClose}
        style={{ width: `${String(boxSize)}px`, height: `${String(boxSize)}px` }}
        className={`inline-flex shrink-0 cursor-help items-center justify-center rounded-[4px] focus:outline-none focus:ring-1 focus:ring-[var(--accent)] ${getBadgeToneClasses(category, variant)} ${className}`}
      >
        <AviationGlyphSvg category={category} variant={variant} size={size} />
      </span>

      {open &&
        coords &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={tooltipRef}
            id={tooltipId}
            role="tooltip"
            data-testid={tooltipTestId}
            data-icon-category={category}
            data-icon-variant={variant}
            style={{
              position: 'fixed',
              top: `${String(coords.top)}px`,
              left: `${String(coords.left)}px`,
              maxWidth: `${String(TOOLTIP_MAX_WIDTH)}px`,
              transform:
                coords.placement === 'top' ? 'translate(-50%, -100%)' : 'translateX(-50%)',
            }}
            className={`pointer-events-none z-[9999] rounded-lg border px-2.5 py-2 text-[11px] shadow-2xl ${getTooltipToneClasses(category, variant)}`}
          >
            <div className="font-semibold leading-tight">{title}</div>
            {detail && <div className="mt-0.5 text-[10px] leading-snug opacity-90">{detail}</div>}
          </div>,
          document.body,
        )}
    </>
  );
}

export interface HudPortaledTooltipProps {
  readonly title: string;
  readonly detail?: string | undefined;
  readonly tooltipTestId: string;
  readonly children: (bind: {
    readonly ref: React.RefObject<HTMLDivElement | null>;
    readonly describedBy: string | undefined;
    readonly onMouseEnter: () => void;
    readonly onMouseLeave: () => void;
    readonly onFocus: () => void;
    readonly onBlur: () => void;
  }) => React.ReactNode;
}

/**
 * Viewport-portaled hover/focus tooltip wrapper for compact top-HUD icon metrics (`P1-1.7`).
 */
export function HudPortaledTooltip({
  title,
  detail,
  tooltipTestId,
  children,
}: HudPortaledTooltipProps) {
  const tooltipId = useId();
  const triggerRef = useRef<HTMLDivElement | null>(null);
  const tooltipRef = useRef<HTMLDivElement | null>(null);
  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState<TooltipCoords | null>(null);

  const computeCoords = useCallback(() => {
    const el = triggerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const estHeight = detail ? 64 : 40;
    const placeAbove = rect.top > estHeight + TOOLTIP_VIEWPORT_MARGIN;
    setCoords({
      top: placeAbove ? rect.top - 8 : rect.bottom + 8,
      left: rect.left + rect.width / 2,
      placement: placeAbove ? 'top' : 'bottom',
    });
  }, [detail]);

  useLayoutEffect(() => {
    if (!open || !coords) return;
    const tipEl = tooltipRef.current;
    if (!tipEl) return;
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
    const tipWidth = tipEl.getBoundingClientRect().width;
    const halfW = tipWidth / 2;
    const clampedCenter = Math.max(
      TOOLTIP_VIEWPORT_MARGIN + halfW,
      Math.min(vw - TOOLTIP_VIEWPORT_MARGIN - halfW, coords.left),
    );
    tipEl.style.left = `${String(clampedCenter)}px`;
  }, [coords, open]);

  const handleOpen = useCallback(() => {
    computeCoords();
    setOpen(true);
  }, [computeCoords]);

  const handleClose = useCallback(() => {
    setOpen(false);
  }, []);

  useEffect(() => {
    if (!open) return;
    const onScrollOrResize = () => {
      computeCoords();
    };
    window.addEventListener('scroll', onScrollOrResize, true);
    window.addEventListener('resize', onScrollOrResize);
    return () => {
      window.removeEventListener('scroll', onScrollOrResize, true);
      window.removeEventListener('resize', onScrollOrResize);
    };
  }, [computeCoords, open]);

  return (
    <>
      {children({
        ref: triggerRef,
        describedBy: open ? tooltipId : undefined,
        onMouseEnter: handleOpen,
        onMouseLeave: handleClose,
        onFocus: handleOpen,
        onBlur: handleClose,
      })}
      {open &&
        coords &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={tooltipRef}
            id={tooltipId}
            role="tooltip"
            data-testid={tooltipTestId}
            style={{
              position: 'fixed',
              top: `${String(coords.top)}px`,
              left: `${String(coords.left)}px`,
              maxWidth: `${String(TOOLTIP_MAX_WIDTH)}px`,
              transform:
                coords.placement === 'top' ? 'translate(-50%, -100%)' : 'translateX(-50%)',
            }}
            className="pointer-events-none z-[9999] whitespace-nowrap rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-2.5 py-1.5 text-center text-[11px] text-[var(--text-primary)] shadow-2xl"
          >
            <div className="font-semibold leading-tight">{title}</div>
            {detail && (
              <div className="mt-0.5 text-[10px] leading-snug text-[var(--text-secondary)]">
                {detail}
              </div>
            )}
          </div>,
          document.body,
        )}
    </>
  );
}
