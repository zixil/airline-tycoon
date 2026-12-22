import { useEffect } from 'react';
import type { AppScreenId } from '../state/useAppStore.js';

export interface KeyboardEventLike {
  readonly key: string;
  readonly defaultPrevented: boolean;
  readonly isComposing?: boolean;
  readonly keyCode?: number;
  readonly repeat?: boolean;
  readonly target: EventTarget | null;
}

export interface ShortcutGuardOptions {
  /** When true, ignores auto-repeated keydown events (used for mutating actions). */
  readonly isMutation?: boolean;
  /** When true, allows firing even when focus is inside an input/textarea/select/contenteditable. */
  readonly allowInInputs?: boolean;
  /** When true, also ignores focused buttons, links, tabs, switches, and alertdialogs (required for `Space`). */
  readonly ignoreInteractiveControls?: boolean;
}

const EDITABLE_SELECTOR =
  'input, textarea, select, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"], [role="textbox"], [role="combobox"], [role="searchbox"], [role="spinbutton"]';

const INTERACTIVE_CONTROL_SELECTOR =
  'button, a[href], summary, [role="button"], [role="menuitem"], [role="tab"], [role="switch"], [role="checkbox"], [role="radio"], [role="slider"], [role="alertdialog"]';

function resolveTargetElement(target: EventTarget | null): Element | null {
  if (!target || typeof Element === 'undefined') {
    return null;
  }
  return target instanceof Element
    ? target
    : typeof Node !== 'undefined' && target instanceof Node
      ? target.parentElement
      : null;
}

/**
 * Returns true if the event target (or an ancestor) is an editable form control or text region.
 */
export function isEditableShortcutTarget(target: EventTarget | null): boolean {
  const el = resolveTargetElement(target);
  if (!el) {
    return false;
  }
  if (el instanceof HTMLElement && el.isContentEditable) {
    return true;
  }
  return el.closest(EDITABLE_SELECTOR) !== null;
}

/**
 * Returns true if the event target (or an ancestor) is an editable field OR a focusable
 * interactive widget (`button`, `a[href]`, `[role="button"]`, `[role="tab"]`, etc.) where
 * `Space` activates the focused control natively (`ADR 0015 §2.1`).
 */
export function isInteractiveShortcutTarget(target: EventTarget | null): boolean {
  if (isEditableShortcutTarget(target)) {
    return true;
  }
  const el = resolveTargetElement(target);
  if (!el) {
    return false;
  }
  return el.closest(INTERACTIVE_CONTROL_SELECTOR) !== null;
}

/**
 * Centralized keyboard shortcut guard (UI_DESIGN_v0.2.2 §5):
 * - Ignores `defaultPrevented`, `event.isComposing`, and legacy IME `keyCode === 229` (Chinese IME safety)
 * - Ignores `event.repeat` on mutating shortcuts
 * - Ignores editable targets (`input`/`textarea`/`select`/`[contenteditable]`/textbox roles) unless opted in
 */
export function shouldIgnoreShortcutEvent(
  event: KeyboardEventLike,
  options?: ShortcutGuardOptions,
): boolean {
  if (event.defaultPrevented) {
    return true;
  }
  if (event.isComposing === true || event.keyCode === 229) {
    return true;
  }
  if (options?.isMutation && event.repeat === true) {
    return true;
  }
  if (!options?.allowInInputs && isEditableShortcutTarget(event.target)) {
    return true;
  }
  if (options?.ignoreInteractiveControls && isInteractiveShortcutTarget(event.target)) {
    return true;
  }
  return false;
}

export interface UseGlobalGameShortcutsParams {
  readonly enabled: boolean;
  readonly hasOpenModal: boolean;
  readonly hasSystemModalOpen?: boolean;
  readonly isRealtimeWorld?: boolean;
  readonly activeScreen: AppScreenId;
  readonly onBackToMap: () => void;
  readonly onToggleRealtimePause?: () => void;
}

/**
 * Global gameplay keyboard shortcut handler:
 * - `Space` (`ADR 0015 §2.1`): toggles Pause / Play on `'realtime'` worlds unless a system/confirmation
 *   dialog is open or focus is inside an editable input or interactive control.
 * - `Escape`: returns cleanly to the map when no modal is open and a full-screen workspace is active.
 */
export function useGlobalGameShortcuts({
  enabled,
  hasOpenModal,
  hasSystemModalOpen = false,
  isRealtimeWorld = false,
  activeScreen,
  onBackToMap,
  onToggleRealtimePause,
}: UseGlobalGameShortcutsParams): void {
  useEffect(() => {
    if (!enabled) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        isRealtimeWorld &&
        onToggleRealtimePause &&
        !hasSystemModalOpen &&
        (event.key === ' ' || event.code === 'Space')
      ) {
        if (
          shouldIgnoreShortcutEvent(event, {
            isMutation: true,
            allowInInputs: false,
            ignoreInteractiveControls: true,
          })
        ) {
          return;
        }
        if (
          typeof document !== 'undefined' &&
          document.activeElement &&
          isInteractiveShortcutTarget(document.activeElement)
        ) {
          return;
        }
        event.preventDefault();
        onToggleRealtimePause();
        return;
      }

      if (hasOpenModal) {
        return;
      }
      if (event.key !== 'Escape') {
        return;
      }
      if (activeScreen === 'map') {
        return;
      }
      if (shouldIgnoreShortcutEvent(event, { allowInInputs: false })) {
        return;
      }
      event.preventDefault();
      onBackToMap();
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [
    activeScreen,
    enabled,
    hasOpenModal,
    hasSystemModalOpen,
    isRealtimeWorld,
    onBackToMap,
    onToggleRealtimePause,
  ]);
}
