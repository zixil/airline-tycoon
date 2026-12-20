import { useEffect, useId, useRef, type ReactNode } from 'react';
import { shouldIgnoreShortcutEvent } from '../hooks/useKeyboardShortcuts.js';

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

/** Tracks open dialog stack so Escape and backdrop clicks affect only the topmost modal. */
const activeDialogStack: string[] = [];

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  const candidates = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
  return candidates.filter((el) => {
    if (el.hasAttribute('disabled')) return false;
    if (el.getAttribute('aria-hidden') === 'true') return false;
    const style = window.getComputedStyle(el);
    return style.display !== 'none' && style.visibility !== 'hidden';
  });
}

export interface GameDialogProps {
  readonly open: boolean;
  readonly titleId?: string;
  readonly ariaLabel?: string;
  readonly testId: string;
  readonly maxWidthClass?: string;
  readonly panelHeightClass?: string;
  readonly overlayPaddingClass?: string;
  readonly borderClass?: string;
  readonly verticalAlign?: 'center' | 'top';
  readonly dismissible?: boolean;
  /**
   * P0-3 hook: when true, temporarily suspends dialog visibility/focus trap without
   * unmounting the parent's draft state so the underlying map can accept an airport pick.
   */
  readonly suspendedForMapPick?: boolean;
  readonly onClose?: () => void;
  readonly children: ReactNode;
}

/**
 * Reusable accessible modal wrapper (UI_DESIGN_v0.2.2 §3 & §5):
 * - Dims underlying surface (paired with shell `inert` + map desaturation)
 * - Traps Tab / Shift+Tab focus within the modal
 * - Restores focus to the triggering element on close
 * - Honors centralized IME-safe Escape handling (topmost dialog only)
 * - Uses internal scrolling so long content never creates page-wide scroll
 */
export function GameDialog({
  open,
  titleId,
  ariaLabel,
  testId,
  maxWidthClass = 'max-w-lg',
  panelHeightClass = 'max-h-[88dvh]',
  overlayPaddingClass,
  borderClass = 'border-[var(--border-subtle)]',
  verticalAlign = 'center',
  dismissible = true,
  suspendedForMapPick = false,
  onClose,
  children,
}: GameDialogProps) {
  const dialogId = useId();
  const panelRef = useRef<HTMLDivElement | null>(null);
  const triggerElementRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  const suspendedRef = useRef(suspendedForMapPick);
  const isVisible = open && !suspendedForMapPick;

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    suspendedRef.current = suspendedForMapPick;
  }, [suspendedForMapPick]);

  useEffect(() => {
    if (!isVisible) {
      return;
    }

    const previousFocused =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    triggerElementRef.current = previousFocused;
    activeDialogStack.push(dialogId);

    const panel = panelRef.current;
    if (panel) {
      const autoTarget = panel.querySelector<HTMLElement>('[data-autofocus]');
      const focusables = getFocusableElements(panel);
      const initialTarget = autoTarget ?? focusables[0] ?? panel;
      initialTarget.focus();
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      const isTopmost = activeDialogStack[activeDialogStack.length - 1] === dialogId;
      if (!isTopmost) {
        return;
      }

      if (event.key === 'Escape') {
        if (!dismissible || !onCloseRef.current) {
          return;
        }
        if (shouldIgnoreShortcutEvent(event, { allowInInputs: true })) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
        return;
      }

      if (event.key === 'Tab' && panelRef.current) {
        const focusables = getFocusableElements(panelRef.current);
        if (focusables.length === 0) {
          event.preventDefault();
          panelRef.current.focus();
          return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (!first || !last) return;

        const current = document.activeElement;
        const insidePanel = current !== null && panelRef.current.contains(current);
        if (event.shiftKey) {
          if (!insidePanel || current === first) {
            event.preventDefault();
            last.focus();
          }
        } else if (!insidePanel || current === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      const idx = activeDialogStack.lastIndexOf(dialogId);
      if (idx !== -1) {
        activeDialogStack.splice(idx, 1);
      }
      const trigger = triggerElementRef.current;
      triggerElementRef.current = null;
      if (trigger && trigger.isConnected && !suspendedRef.current) {
        window.requestAnimationFrame(() => {
          if (trigger.isConnected && !suspendedRef.current && !trigger.closest('[inert]')) {
            trigger.focus();
          }
        });
      }
    };
  }, [dialogId, dismissible, isVisible]);

  if (!open) {
    return null;
  }

  if (suspendedForMapPick) {
    // Keep dialog children mounted while suspended for map-picking so local React drafts
    // and scroll state survive intact (UI_DESIGN_v0.2.2 §3 & P0-3).
    return (
      <div
        data-testid={`${testId}-suspended`}
        inert
        aria-hidden="true"
        className="pointer-events-none invisible fixed inset-0 z-0 opacity-0"
      >
        <div
          className={`flex ${panelHeightClass} w-full ${maxWidthClass} flex-col overflow-hidden rounded-xl border ${borderClass} bg-[var(--bg-surface-elevated)]`}
        >
          {children}
        </div>
      </div>
    );
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      aria-label={titleId ? undefined : ariaLabel}
      data-testid={testId}
      data-vertical-align={verticalAlign}
      onMouseDown={(event) => {
        if (
          dismissible &&
          onCloseRef.current &&
          event.target === event.currentTarget &&
          activeDialogStack[activeDialogStack.length - 1] === dialogId
        ) {
          onCloseRef.current();
        }
      }}
      className={`fixed inset-0 z-50 flex justify-center bg-black/70 ${
        overlayPaddingClass ??
        (verticalAlign === 'top' ? 'items-start px-4 pb-4 pt-6' : 'items-center p-4')
      }`}
    >
      <div
        ref={panelRef}
        tabIndex={-1}
        className={`flex ${panelHeightClass} w-full ${maxWidthClass} flex-col overflow-hidden rounded-xl border ${borderClass} bg-[var(--bg-surface-elevated)] shadow-2xl focus:outline-none`}
      >
        {children}
      </div>
    </div>
  );
}
