import type { SaveId, WorldSaveSlot, WorldSummaryResponse } from '@airline-tycoon/shared';
import { useState, type SyntheticEvent } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ApiClientError,
  useCreateWorldSaveMutation,
  useDeleteWorldSaveMutation,
  useLoadWorldSaveMutation,
  useWorldSavesQuery,
} from '../api/index.js';
import {
  formatDecimalCentsString,
  formatSaveTimestamp,
  formatWeekNumber,
} from '../i18n/format.js';
import type { SupportedLocale } from '../i18n/index.js';
import { useAppStore } from '../state/useAppStore.js';
import { StatusBadge } from './UiPrimitives.js';

export interface SaveLoadModalProps {
  readonly world: WorldSummaryResponse;
  readonly locale: SupportedLocale;
  readonly isWorldBusy: boolean;
  readonly hasUnsavedProgress: boolean;
  readonly onClose: () => void;
}

type PendingAction =
  | { readonly kind: 'overwrite'; readonly slot: WorldSaveSlot }
  | { readonly kind: 'load'; readonly slot: WorldSaveSlot }
  | { readonly kind: 'delete'; readonly slot: WorldSaveSlot }
  | null;

export function SaveLoadModal({
  world,
  locale,
  isWorldBusy,
  hasUnsavedProgress,
  onClose,
}: SaveLoadModalProps) {
  const { t } = useTranslation('common');
  const setLastError = useAppStore((s) => s.setLastError);
  const resetForLoadedWorld = useAppStore((s) => s.resetForLoadedWorld);

  const currentWeek = formatWeekNumber(world.simMinute);
  const [saveName, setSaveName] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const [pendingAction, setPendingAction] = useState<PendingAction>(null);

  const savesQuery = useWorldSavesQuery(world.worldId);
  const createSaveMutation = useCreateWorldSaveMutation(world.worldId);
  const loadSaveMutation = useLoadWorldSaveMutation();
  const deleteSaveMutation = useDeleteWorldSaveMutation(world.worldId);

  const isMutating =
    createSaveMutation.isPending || loadSaveMutation.isPending || deleteSaveMutation.isPending;

  const reportError = (err: unknown) => {
    if (err instanceof ApiClientError) {
      setLastError(err.toEnvelopeError());
    } else {
      setLastError({ code: 'INTERNAL_ERROR', message: String(err) });
    }
  };

  const handleCreateManualSave = async (evt: SyntheticEvent<HTMLFormElement>) => {
    evt.preventDefault();
    if (isWorldBusy || isMutating) return;
    setLastError(null);
    setNotice(null);
    setPendingAction(null);
    const trimmed = saveName.trim();
    const resolvedName =
      trimmed.length > 0 ? trimmed : t('saves.defaultQuickSaveName', { week: currentWeek });
    try {
      const res = await createSaveMutation.mutateAsync({ name: resolvedName });
      setSaveName('');
      setNotice(
        t('saves.savedNotice', {
          name: res.save.name,
          week: formatWeekNumber(res.save.simMinute),
        }),
      );
    } catch (err) {
      reportError(err);
    }
  };

  const executeOverwrite = async (slot: WorldSaveSlot) => {
    if (isWorldBusy || isMutating) return;
    setLastError(null);
    setNotice(null);
    setPendingAction(null);
    const nextName = saveName.trim().length > 0 ? saveName.trim() : slot.name;
    try {
      const res = await createSaveMutation.mutateAsync({
        name: nextName,
        overwriteSaveId: slot.saveId,
      });
      setSaveName('');
      setNotice(
        t('saves.savedNotice', {
          name: res.save.name,
          week: formatWeekNumber(res.save.simMinute),
        }),
      );
    } catch (err) {
      reportError(err);
    }
  };

  const executeLoad = async (slot: WorldSaveSlot) => {
    if (isWorldBusy || isMutating) return;
    setLastError(null);
    setNotice(null);
    setPendingAction(null);
    try {
      const restored = await loadSaveMutation.mutateAsync(slot.saveId);
      resetForLoadedWorld(
        restored.worldId,
        restored.player.operatingBaseIds[0] ?? restored.player.homeAirportId,
      );
      onClose();
    } catch (err) {
      reportError(err);
    }
  };

  const executeDelete = async (saveId: SaveId, name: string) => {
    if (isMutating) return;
    setLastError(null);
    setNotice(null);
    setPendingAction(null);
    try {
      await deleteSaveMutation.mutateAsync(saveId);
      setNotice(t('saves.deletedNotice', { name }));
    } catch (err) {
      reportError(err);
    }
  };

  const saves = savesQuery.data?.saves ?? [];

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="save-load-modal-title"
      data-testid="save-load-modal"
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 p-4"
    >
      <div className="flex max-h-[88vh] w-full max-w-2xl flex-col rounded-xl border border-slate-700 bg-slate-900 shadow-2xl">
        <div className="flex items-center justify-between border-b border-slate-800 px-5 py-3.5">
          <h2 id="save-load-modal-title" className="text-base font-bold text-slate-100">
            {t('saves.modalTitle')}
          </h2>
          <button
            type="button"
            data-testid="save-load-close-btn"
            onClick={onClose}
            className="rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1 text-xs font-medium text-slate-200 hover:bg-slate-700"
          >
            {t('saves.closeAction')}
          </button>
        </div>

        <div className="space-y-4 overflow-y-auto p-5">
          {isWorldBusy && (
            <p
              data-testid="save-load-busy-hint"
              className="rounded-lg border border-amber-700/60 bg-amber-950/40 px-3 py-2 text-xs text-amber-200"
            >
              {t('saves.worldBusyHint')}
            </p>
          )}

          {notice && (
            <p
              data-testid="save-load-notice"
              className="rounded-lg border border-emerald-700/60 bg-emerald-950/50 px-3 py-2 text-xs text-emerald-200"
            >
              {notice}
            </p>
          )}

          <form
            onSubmit={(e) => {
              void handleCreateManualSave(e);
            }}
            className="space-y-2 rounded-lg border border-slate-800 bg-slate-950/60 p-3.5"
          >
            <div className="text-xs font-semibold uppercase tracking-wide text-slate-300">
              {t('saves.createSectionTitle')}
            </div>
            <div className="flex flex-wrap gap-2">
              <label htmlFor="save-slot-name-input" className="sr-only">
                {t('saves.saveNameLabel')}
              </label>
              <input
                id="save-slot-name-input"
                data-testid="save-slot-name-input"
                type="text"
                maxLength={120}
                value={saveName}
                placeholder={t('saves.saveNamePlaceholder', { week: currentWeek })}
                onChange={(e) => {
                  setSaveName(e.target.value);
                }}
                disabled={isWorldBusy || isMutating}
                className="min-w-0 flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 focus:border-sky-500 focus:outline-none disabled:opacity-50"
              />
              <button
                type="submit"
                data-testid="save-slot-create-btn"
                disabled={isWorldBusy || isMutating}
                className="rounded-lg bg-sky-600 px-4 py-2 text-xs font-semibold text-white hover:bg-sky-500 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {createSaveMutation.isPending ? t('saves.saving') : t('saves.saveAction')}
              </button>
            </div>
          </form>

          {pendingAction && (
            <div
              role="alert"
              data-testid="save-load-confirm-box"
              className="space-y-2 rounded-lg border border-amber-600/70 bg-amber-950/50 p-3 text-xs text-amber-100"
            >
              <p>
                {pendingAction.kind === 'overwrite'
                  ? t('saves.overwriteConfirm', { name: pendingAction.slot.name })
                  : pendingAction.kind === 'load'
                    ? t('saves.loadUnsavedConfirm', { name: pendingAction.slot.name })
                    : t('saves.deleteConfirm', { name: pendingAction.slot.name })}
              </p>
              <div className="flex flex-wrap justify-end gap-2">
                <button
                  type="button"
                  data-testid="save-load-confirm-cancel-btn"
                  onClick={() => {
                    setPendingAction(null);
                  }}
                  className="rounded border border-slate-600 bg-slate-800 px-3 py-1 text-xs font-medium text-slate-200 hover:bg-slate-700"
                >
                  {t('saves.cancelAction')}
                </button>
                <button
                  type="button"
                  data-testid="save-load-confirm-accept-btn"
                  disabled={isMutating}
                  onClick={() => {
                    if (pendingAction.kind === 'overwrite') {
                      void executeOverwrite(pendingAction.slot);
                    } else if (pendingAction.kind === 'load') {
                      void executeLoad(pendingAction.slot);
                    } else {
                      void executeDelete(pendingAction.slot.saveId, pendingAction.slot.name);
                    }
                  }}
                  className="rounded bg-amber-600 px-3 py-1 text-xs font-semibold text-white hover:bg-amber-500 disabled:opacity-50"
                >
                  {t('saves.confirmAction')}
                </button>
              </div>
            </div>
          )}

          {savesQuery.isLoading ? (
            <p className="text-sm text-slate-400">{t('states.loading')}</p>
          ) : saves.length === 0 ? (
            <p className="text-sm text-slate-400" data-testid="save-load-empty">
              {t('saves.noSaves')}
            </p>
          ) : (
            <ul className="space-y-2" data-testid="save-load-list">
              {saves.map((slot) => (
                <li
                  key={slot.saveId}
                  data-testid={`save-slot-row-${slot.saveId}`}
                  data-slot-kind={slot.slotKind}
                  className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-800 bg-slate-950/70 p-3"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <StatusBadge
                        tone={slot.slotKind === 'manual' ? 'info' : 'neutral'}
                        label={t(`saves.slotKind.${slot.slotKind}`)}
                      />
                      <span className="font-semibold text-slate-100">{slot.name}</span>
                    </div>
                    <div className="text-xs text-slate-300">
                      {t('saves.metaLine', {
                        airline: slot.airlineName,
                        week: formatWeekNumber(slot.simMinute),
                        cash: formatDecimalCentsString(slot.cashCents, locale),
                        fleet: slot.fleetCount,
                        routes: slot.routeCount,
                      })}
                    </div>
                    <div className="text-[11px] text-slate-400">
                      {t('saves.updatedAtLabel', {
                        timestamp: formatSaveTimestamp(slot.updatedAt, locale),
                      })}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      data-testid={`save-slot-load-${slot.saveId}`}
                      disabled={isWorldBusy || isMutating}
                      onClick={() => {
                        if (hasUnsavedProgress) {
                          setPendingAction({ kind: 'load', slot });
                        } else {
                          void executeLoad(slot);
                        }
                      }}
                      className="rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {loadSaveMutation.isPending ? t('saves.loading') : t('saves.loadAction')}
                    </button>

                    {slot.slotKind === 'manual' && slot.worldId === world.worldId && (
                      <button
                        type="button"
                        data-testid={`save-slot-overwrite-${slot.saveId}`}
                        disabled={isWorldBusy || isMutating}
                        onClick={() => {
                          setPendingAction({ kind: 'overwrite', slot });
                        }}
                        className="rounded-lg border border-sky-600/70 bg-sky-950/60 px-2.5 py-1.5 text-xs font-semibold text-sky-200 hover:bg-sky-900/70 disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        {t('saves.overwriteAction')}
                      </button>
                    )}

                    <button
                      type="button"
                      data-testid={`save-slot-delete-${slot.saveId}`}
                      disabled={isMutating}
                      onClick={() => {
                        setPendingAction({ kind: 'delete', slot });
                      }}
                      className="rounded-lg border border-rose-700/70 bg-rose-950/60 px-2.5 py-1.5 text-xs font-semibold text-rose-200 hover:bg-rose-900/70 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {t('saves.deleteAction')}
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}
