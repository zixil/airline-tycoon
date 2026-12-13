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
}

const EDITABLE_SELECTOR =
  'input, textarea, select, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"], [role="textbox"], [role="combobox"], [role="searchbox"]';

/**
 * Returns true if the event target (or an ancestor) is an editable form control or text region.
 */
export function isEditableShortcutTarget(target: EventTarget | null): boolean {
  if (!target || typeof Element === 'undefined') {
    return false;
  }
  const el =
    target instanceof Element
      ? target
      : typeof Node !== 'undefined' && target instanceof Node
        ? target.parentElement
        : null;
  if (!el) {
    return false;
  }
  if (el instanceof HTMLElement && el.isContentEditable) {
    return true;
  }
  return el.closest(EDITABLE_SELECTOR) !== null;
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
  return false;
}

export interface UseGlobalGameShortcutsParams {
  readonly enabled: boolean;
  readonly hasOpenModal: boolean;
  readonly activeScreen: AppScreenId;
  readonly onBackToMap: () => void;
}

/**
 * Global gameplay keyboard shortcut handler.
 * Suppresses all background shortcuts while any modal is open; when no modal is open
 * and a full-screen workspace is active, `Escape` returns cleanly to the map.
 */
export function useGlobalGameShortcuts({
  enabled,
  hasOpenModal,
  activeScreen,
  onBackToMap,
}: UseGlobalGameShortcutsParams): void {
  useEffect(() => {
    if (!enabled) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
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
  }, [activeScreen, enabled, hasOpenModal, onBackToMap]);
}
