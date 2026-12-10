import type { WorldSummaryResponse } from '@airline-tycoon/shared';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ApiClientError, createWorldSave } from '../api/index.js';
import { formatWeekNumber } from '../i18n/format.js';
import { useAppStore } from '../state/useAppStore.js';

export interface ExitGameDialogProps {
  readonly world: WorldSummaryResponse | null;
  readonly hasUnsavedTurns: boolean;
  readonly hasUnsavedDrafts: boolean;
  readonly hasPendingBatches: boolean;
  readonly isExiting: boolean;
  readonly onCancel: () => void;
  readonly onConfirmExit: (didJustSave: boolean) => Promise<void>;
}

export function ExitGameDialog({
  world,
  hasUnsavedTurns,
  hasUnsavedDrafts,
  hasPendingBatches,
  isExiting,
  onCancel,
  onConfirmExit,
}: ExitGameDialogProps) {
  const { t } = useTranslation('common');
  const setLastError = useAppStore((s) => s.setLastError);
  const [savingBeforeExit, setSavingBeforeExit] = useState(false);

  const hasAnyUnsaved = hasUnsavedTurns || hasUnsavedDrafts || hasPendingBatches;
  const busy = isExiting || savingBeforeExit;

  const handleSaveAndExit = async () => {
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
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 p-4"
    >
      <div className="w-full max-w-md rounded-xl border border-slate-700 bg-slate-900 p-5 shadow-2xl">
        <h2 id="exit-game-dialog-title" className="text-base font-bold text-slate-100">
          {t('exitGame.dialogTitle')}
        </h2>

        <p className="mt-2 text-sm text-slate-200" data-testid="exit-game-warning">
          {t('exitGame.warningMessage')}
        </p>

        {world && (
          <div className="mt-3 space-y-2 text-xs">
            <p
              className="rounded-lg border border-slate-800 bg-slate-950/70 px-3 py-2 text-slate-300"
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

            {hasAnyUnsaved && (
              <div
                data-testid="exit-game-unsaved-callout"
                className="rounded-lg border border-amber-700/60 bg-amber-950/40 px-3 py-2 text-amber-200"
              >
                <div className="font-semibold">{t('exitGame.unsavedAlertTitle')}</div>
                <ul className="mt-1 list-disc space-y-0.5 pl-4">
                  {hasUnsavedTurns && <li>{t('exitGame.unsavedTurnsItem')}</li>}
                  {hasUnsavedDrafts && <li>{t('exitGame.unsavedDraftsItem')}</li>}
                  {hasPendingBatches && <li>{t('exitGame.unsavedBatchesItem')}</li>}
                </ul>
              </div>
            )}
          </div>
        )}

        <div className="mt-5 flex flex-wrap justify-end gap-2">
          <button
            type="button"
            data-testid="exit-cancel-btn"
            disabled={busy}
            onClick={onCancel}
            className="rounded-lg border border-slate-600 bg-slate-800 px-3 py-2 text-xs font-semibold text-slate-200 hover:bg-slate-700 disabled:opacity-50"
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
                className="rounded-lg border border-rose-600/70 bg-rose-950/70 px-3 py-2 text-xs font-semibold text-rose-100 hover:bg-rose-900/80 disabled:opacity-50"
              >
                {isExiting && !savingBeforeExit
                  ? t('exitGame.exiting')
                  : t('exitGame.exitWithoutSavingAction')}
              </button>
              <button
                type="button"
                data-testid="exit-save-and-exit-btn"
                disabled={busy}
                onClick={() => {
                  void handleSaveAndExit();
                }}
                className="rounded-lg bg-emerald-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
              >
                {savingBeforeExit
                  ? t('exitGame.savingAndExiting')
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
              className="rounded-lg bg-rose-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-rose-500 disabled:opacity-50"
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
      className="flex min-h-screen items-center justify-center bg-slate-950 p-6 text-slate-100"
    >
      <div className="w-full max-w-md rounded-2xl border border-slate-800 bg-slate-900/90 p-8 text-center shadow-2xl">
        <div className="text-xs font-semibold uppercase tracking-widest text-sky-400">
          {t('appTitle')}
        </div>
        <h1
          data-testid="exited-screen-title"
          className="mt-3 text-xl font-bold text-slate-50"
        >
          {savedOrClean ? t('exitGame.exitedSavedTitle') : t('exitGame.exitedUnsavedTitle')}
        </h1>
        <p className="mt-2 text-sm text-slate-300" data-testid="exited-screen-body">
          {savedOrClean ? t('exitGame.exitedSavedBody') : t('exitGame.exitedUnsavedBody')}
        </p>
      </div>
    </div>
  );
}
