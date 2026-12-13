// @vitest-environment jsdom
import { act, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { shouldIgnoreShortcutEvent } from '../hooks/useKeyboardShortcuts.js';
import { GameDialog } from './GameDialog.js';

describe('Centralized keyboard shortcut guards & accessible GameDialog', () => {
  it('ignores defaultPrevented, isComposing, legacy IME keyCode 229, repeat mutations, and editable targets', () => {
    const div = document.createElement('div');
    const input = document.createElement('input');
    const textarea = document.createElement('textarea');
    const select = document.createElement('select');
    const editable = document.createElement('div');
    editable.setAttribute('contenteditable', 'true');
    const editableChild = document.createElement('span');
    editable.appendChild(editableChild);
    const roleTextbox = document.createElement('div');
    roleTextbox.setAttribute('role', 'textbox');

    expect(
      shouldIgnoreShortcutEvent({
        key: 'Escape',
        defaultPrevented: false,
        isComposing: false,
        keyCode: 27,
        repeat: false,
        target: div,
      }),
    ).toBe(false);

    expect(
      shouldIgnoreShortcutEvent({
        key: 'Escape',
        defaultPrevented: true,
        target: div,
      }),
    ).toBe(true);

    expect(
      shouldIgnoreShortcutEvent({
        key: 'Escape',
        defaultPrevented: false,
        isComposing: true,
        target: div,
      }),
    ).toBe(true);

    expect(
      shouldIgnoreShortcutEvent({
        key: 'Process',
        defaultPrevented: false,
        isComposing: false,
        keyCode: 229,
        target: div,
      }),
    ).toBe(true);

    expect(
      shouldIgnoreShortcutEvent(
        {
          key: 'Enter',
          defaultPrevented: false,
          repeat: true,
          target: div,
        },
        { isMutation: true },
      ),
    ).toBe(true);

    for (const target of [input, textarea, select, editable, editableChild, roleTextbox]) {
      expect(
        shouldIgnoreShortcutEvent({
          key: 'Escape',
          defaultPrevented: false,
          target,
        }),
      ).toBe(true);
    }

    // Opt-in allowInInputs permits non-IME Escape inside inputs, while still blocking IME keyCode 229
    expect(
      shouldIgnoreShortcutEvent(
        { key: 'Escape', defaultPrevented: false, keyCode: 27, target: input },
        { allowInInputs: true },
      ),
    ).toBe(false);
    expect(
      shouldIgnoreShortcutEvent(
        { key: 'Escape', defaultPrevented: false, keyCode: 229, target: input },
        { allowInInputs: true },
      ),
    ).toBe(true);
  });

  it('traps Tab/Shift+Tab focus, ignores IME Escape, restores focus on close, and supports suspendedForMapPick', () => {
    const rafSpy = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((cb: FrameRequestCallback) => {
        cb(0);
        return 1;
      });

    function Harness() {
      const [open, setOpen] = useState(false);
      const [suspended, setSuspended] = useState(false);
      const [draftText, setDraftText] = useState('initial-draft');

      return (
        <div>
          <button
            type="button"
            data-testid="open-trigger"
            onClick={() => {
              setOpen(true);
            }}
          >
            Open Modal
          </button>
          <button
            type="button"
            data-testid="toggle-suspend"
            onClick={() => {
              setSuspended((s) => !s);
            }}
          >
            Toggle Map Pick
          </button>
          <span data-testid="draft-echo">{draftText}</span>

          <GameDialog
            open={open}
            titleId="test-dialog-title"
            testId="test-game-dialog"
            suspendedForMapPick={suspended}
            onClose={() => {
              setOpen(false);
            }}
          >
            <h2 id="test-dialog-title">Test Dialog</h2>
            <input
              data-testid="dialog-input"
              value={draftText}
              onChange={(e) => {
                setDraftText(e.target.value);
              }}
            />
            <button
              type="button"
              data-testid="dialog-close"
              onClick={() => {
                setOpen(false);
              }}
            >
              Close
            </button>
          </GameDialog>
        </div>
      );
    }

    render(<Harness />);

    const trigger = screen.getByTestId('open-trigger');
    trigger.focus();
    expect(document.activeElement).toBe(trigger);

    fireEvent.click(trigger);
    expect(screen.getByTestId('test-game-dialog')).toBeTruthy();

    const input = screen.getByTestId('dialog-input');
    const closeBtn = screen.getByTestId('dialog-close');
    expect(document.activeElement).toBe(input);

    // Tab forward from last focusable wraps to first focusable
    closeBtn.focus();
    fireEvent.keyDown(document, { key: 'Tab', shiftKey: false });
    expect(document.activeElement).toBe(input);

    // Shift+Tab from first focusable wraps to last focusable
    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(closeBtn);

    // Update draft & suspend for map-pick: dialog hides while parent draft survives
    fireEvent.change(input, { target: { value: 'preserved-draft' } });
    fireEvent.click(screen.getByTestId('toggle-suspend'));
    expect(screen.queryByTestId('test-game-dialog')).toBeNull();
    expect(screen.getByTestId('draft-echo').textContent).toBe('preserved-draft');

    // Resume from map-pick: dialog reappears with draft intact
    fireEvent.click(screen.getByTestId('toggle-suspend'));
    expect(screen.getByTestId('test-game-dialog')).toBeTruthy();
    expect(screen.getByTestId<HTMLInputElement>('dialog-input').value).toBe('preserved-draft');

    // IME Escape (isComposing or keyCode 229) must NOT dismiss the dialog
    fireEvent.keyDown(document, { key: 'Escape', isComposing: true });
    expect(screen.getByTestId('test-game-dialog')).toBeTruthy();
    fireEvent.keyDown(document, { key: 'Escape', keyCode: 229 });
    expect(screen.getByTestId('test-game-dialog')).toBeTruthy();

    // Normal Escape dismisses dialog and restores focus to the original trigger element
    act(() => {
      fireEvent.keyDown(document, { key: 'Escape', keyCode: 27 });
    });
    expect(screen.queryByTestId('test-game-dialog')).toBeNull();
    expect(document.activeElement).toBe(trigger);

    rafSpy.mockRestore();
  });
});
