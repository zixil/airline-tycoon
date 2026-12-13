import type { WorldSummaryResponse } from '@airline-tycoon/shared';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ApiClientError, createWorldSave } from '../api/index.js';
import { formatWeekNumber } from '../i18n/format.js';
import { useAppStore } from '../state/useAppStore.js';

export type SessionLeaveDialogMode = 'exit_to_desktop' | 'leave_to_menu';

export interface ExitGameDialogProps {
  readonly mode?: SessionLeaveDialogMode;
  readonly world: WorldSummaryResponse | null;
  readonly hasUnsavedTurns: boolean;
  readonly hasUnsavedDrafts: boolean;
  readonly hasPendingBatches: boolean;
  readonly pendingPlanCount?: number;
  readonly isWorldBusy?: boolean;
  readonly isExiting: boolean;
  readonly onCancel: () => void;
  readonly onConfirmExit: (didJustSave: boolean) => Promise<void>;
}

export function ExitGameDialog({
  mode = 'exit_to_desktop',
  world,
  hasUnsavedTurns,
  hasUnsavedDrafts,
  hasPendingBatches,
  pendingPlanCount = 0,
  isWorldBusy = false,
  isExiting,
  onCancel,
  onConfirmExit,
}: ExitGameDialogProps) {
  const { t } = useTranslation('common');
  const setLastError = useAppStore((s) => s.setLastError);
  const [savingBeforeExit, setSavingBeforeExit] = useState(false);

  const hasAnyAttentionItem = hasUnsavedTurns || hasUnsavedDrafts || hasPendingBatches;
  const busy = isExiting || savingBeforeExit || isWorldBusy;
  const isLeaveToMenu = mode === 'leave_to_menu';

  const handleSaveAndProceed = async () => {
    if (!world || busy) return;
    setLastError(null);
    setSavingBeforeExit(true);
    try {
      const week = formatWeekNumber(world.simMinute);
      await createWorldSave(world.worldId, {
        name: t('saves.defaultQuickSaveName', { week }),
      });
      await onConfirmExit(true);
    } catch (err) {
      if (err instanceof ApiClientError) {
        setLastError(err.toEnvelopeError());
      } else {
        setLastError({ code: 'INTERNAL_ERROR', message: String(err) });
      }
      setSavingBeforeExit(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="exit-game-dialog-title"
      data-testid="exit-game-dialog"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
    >
      <div className="w-full max-w-md rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] p-5 shadow-2xl">
        <h2 id="exit-game-dialog-title" className="text-base font-bold text-[var(--text-primary)]">
          {isLeaveToMenu ? t('exitGame.leaveToMenuTitle') : t('exitGame.dialogTitle')}
        </h2>

        <p className="mt-2 text-sm text-[var(--text-primary)]" data-testid="exit-game-warning">
          {isLeaveToMenu ? t('exitGame.leaveToMenuWarning') : t('exitGame.warningMessage')}
        </p>

        {isWorldBusy && (
          <p
            data-testid="exit-game-busy-notice"
            className="mt-2 rounded-lg border border-[#D6AD60]/55 bg-[#D6AD60]/15 px-3 py-2 text-xs text-[#EDD49F]"
          >
            {t('saves.worldBusyHint')}
          </p>
        )}

        {world && (
          <div className="mt-3 space-y-2 text-xs">
            <p
              className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-[var(--text-secondary)] tabular-nums"
              data-testid="exit-game-latest-save"
            >
              {world.latestSave
                ? t('exitGame.latestSaveSummary', {
                    name: world.latestSave.name,
                    week: formatWeekNumber(world.latestSave.simMinute),
                    kind: t(`saves.slotKind.${world.latestSave.slotKind}`),
                  })
                : t('exitGame.noSaveYet')}
            </p>

            <p
              className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-[var(--text-secondary)]"
              data-testid="exit-game-durable-note"
            >
              {t('exitGame.durableTurnsNote')}
            </p>

            {hasAnyAttentionItem && (
              <div
                data-testid="exit-game-unsaved-callout"
                className="rounded-lg border border-[#D6AD60]/55 bg-[#D6AD60]/15 px-3 py-2 text-[#F3DFB3]"
              >
                <div className="font-semibold">{t('exitGame.unsavedAlertTitle')}</div>
                <ul className="mt-1 list-disc space-y-0.5 pl-4">
                  {hasUnsavedTurns && <li>{t('exitGame.unsavedTurnsItem')}</li>}
                  {hasPendingBatches && (
                    <li>
                      {t('exitGame.queuedPlansPreservedItem', {
                        count: Math.max(1, pendingPlanCount),
                      })}
                    </li>
                  )}
                  {hasUnsavedDrafts && <li>{t('exitGame.unsavedDraftsItem')}</li>}
                </ul>
              </div>
            )}
          </div>
        )}

        <div className="mt-5 flex flex-wrap justify-end gap-2">
          <button
            type="button"
            data-testid="exit-cancel-btn"
            disabled={isExiting || savingBeforeExit}
            onClick={onCancel}
            className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-xs font-semibold text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)] disabled:opacity-50"
          >
            {t('exitGame.cancelAction')}
          </button>

          {world ? (
            <>
              <button
                type="button"
                data-testid="exit-without-saving-btn"
                disabled={busy}
                onClick={() => {
                  void onConfirmExit(false);
                }}
                className="rounded-lg border border-[#DF7474]/55 bg-[#DF7474]/15 px-3 py-2 text-xs font-semibold text-[#F4B6B6] hover:bg-[#DF7474]/25 disabled:opacity-50"
              >
                {isExiting && !savingBeforeExit
                  ? t('exitGame.exiting')
                  : isLeaveToMenu
                    ? t('exitGame.leaveWithoutNamedSaveAction')
                    : t('exitGame.exitWithoutSavingAction')}
              </button>
              <button
                type="button"
                data-testid="exit-save-and-exit-btn"
                disabled={busy}
                onClick={() => {
                  void handleSaveAndProceed();
                }}
                className="at-accent-btn rounded-lg px-3.5 py-2 text-xs font-semibold transition disabled:opacity-50"
              >
                {savingBeforeExit
                  ? t('exitGame.savingAndExiting')
                  : isLeaveToMenu
                    ? t('exitGame.saveAndLeaveAction')
                    : t('exitGame.saveAndExitAction')}
              </button>
            </>
          ) : (
            <button
              type="button"
              data-testid="exit-confirm-btn"
              disabled={busy}
              onClick={() => {
                void onConfirmExit(false);
              }}
              className="rounded-lg bg-[#DF7474] px-3.5 py-2 text-xs font-semibold text-[#141414] hover:opacity-90 disabled:opacity-50"
            >
              {isExiting ? t('exitGame.exiting') : t('exitGame.confirmExitAction')}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

export interface ExitedScreenProps {
  readonly savedOrClean: boolean;
}

export function ExitedScreen({ savedOrClean }: ExitedScreenProps) {
  const { t } = useTranslation('common');

  return (
    <div
      data-testid="exited-screen"
      className="flex min-h-screen items-center justify-center bg-[var(--bg-workspace)] p-6 text-[var(--text-primary)]"
    >
      <div className="w-full max-w-md rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-8 text-center shadow-2xl">
        <div className="text-xs font-semibold tracking-wider text-[var(--accent)]">
          {t('appTitle')}
        </div>
        <h1
          data-testid="exited-screen-title"
          className="mt-3 text-xl font-bold text-[var(--text-primary)]"
        >
          {savedOrClean ? t('exitGame.exitedSavedTitle') : t('exitGame.exitedUnsavedTitle')}
        </h1>
        <p className="mt-2 text-sm text-[var(--text-secondary)]" data-testid="exited-screen-body">
          {savedOrClean ? t('exitGame.exitedSavedBody') : t('exitGame.exitedUnsavedBody')}
        </p>
      </div>
    </div>
  );
}
