import type { SaveId, WorldSaveSlot, WorldSummaryResponse } from '@airline-tycoon/shared';
import { useMemo, useState, type SyntheticEvent } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ApiClientError,
  useAirportsQuery,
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
import { GameDialog } from './GameDialog.js';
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
  const isSwitchingWorld = useAppStore((s) => s.isSwitchingWorld);
  const setSwitchingWorld = useAppStore((s) => s.setSwitchingWorld);

  const currentWeek = formatWeekNumber(world.simMinute);
  const [saveName, setSaveName] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const [pendingAction, setPendingAction] = useState<PendingAction>(null);

  const savesQuery = useWorldSavesQuery(world.worldId);
  const airportsQuery = useAirportsQuery(world.worldId, world.stateVersion);
  const createSaveMutation = useCreateWorldSaveMutation(world.worldId);
  const loadSaveMutation = useLoadWorldSaveMutation();
  const deleteSaveMutation = useDeleteWorldSaveMutation(world.worldId);

  const iataByAirportId = useMemo(() => {
    const map = new Map<string, string>();
    for (const ap of airportsQuery.data?.airports ?? []) {
      map.set(ap.id, ap.iataCode);
    }
    return map;
  }, [airportsQuery.data?.airports]);

  const isLoadingSave = loadSaveMutation.isPending || isSwitchingWorld;
  const isMutating =
    createSaveMutation.isPending || isLoadingSave || deleteSaveMutation.isPending;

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
    setSwitchingWorld(true);
    try {
      const restored = await loadSaveMutation.mutateAsync(slot.saveId);
      resetForLoadedWorld(
        restored.worldId,
        restored.player.operatingBaseIds[0] ?? restored.player.homeAirportId,
      );
      onClose();
    } catch (err) {
      setSwitchingWorld(false);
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
    <GameDialog
      open
      titleId="save-load-modal-title"
      testId="save-load-modal"
      maxWidthClass="max-w-2xl"
      dismissible={!isLoadingSave}
      onClose={onClose}
    >
      <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-5 py-3.5">
          <h2 id="save-load-modal-title" className="text-base font-bold text-[var(--text-primary)]">
            {t('saves.modalTitle')}
          </h2>
          <button
            type="button"
            data-testid="save-load-close-btn"
            disabled={isLoadingSave}
            onClick={onClose}
            className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)] disabled:cursor-not-allowed disabled:opacity-50"
          >
            {t('saves.closeAction')}
          </button>
        </div>

        <div className="space-y-4 overflow-y-auto p-5">
          {isWorldBusy && (
            <p
              data-testid="save-load-busy-hint"
              className="rounded-lg border border-[#D6AD60]/55 bg-[#D6AD60]/15 px-3 py-2 text-xs text-[#EDD49F]"
            >
              {t('saves.worldBusyHint')}
            </p>
          )}

          {notice && (
            <p
              data-testid="save-load-notice"
              className="rounded-lg border border-[#65B88A]/55 bg-[#65B88A]/15 px-3 py-2 text-xs text-[#A7DFBF]"
            >
              {notice}
            </p>
          )}

          <form
            onSubmit={(e) => {
              void handleCreateManualSave(e);
            }}
            className="space-y-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5"
          >
            <div className="text-xs font-semibold text-[var(--text-primary)]">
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
                className="min-w-0 flex-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-3 py-2 text-sm text-[var(--text-primary)] focus:outline-none disabled:opacity-50"
              />
              <button
                type="submit"
                data-testid="save-slot-create-btn"
                disabled={isWorldBusy || isMutating}
                className="at-accent-btn rounded-lg px-4 py-2 text-xs font-semibold transition disabled:cursor-not-allowed disabled:opacity-50"
              >
                {createSaveMutation.isPending ? t('saves.saving') : t('saves.saveAction')}
              </button>
            </div>
          </form>

          {pendingAction && (
            <div
              role="alert"
              data-testid="save-load-confirm-box"
              className="space-y-2 rounded-lg border border-[#D6AD60]/60 bg-[#D6AD60]/15 p-3 text-xs text-[#F3DFB3]"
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
                  className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)]"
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
                  className="at-accent-btn rounded px-3 py-1 text-xs font-semibold disabled:opacity-50"
                >
                  {t('saves.confirmAction')}
                </button>
              </div>
            </div>
          )}

          {savesQuery.isLoading ? (
            <p className="text-sm text-[var(--text-secondary)]">{t('states.loading')}</p>
          ) : saves.length === 0 ? (
            <p className="text-sm text-[var(--text-secondary)]" data-testid="save-load-empty">
              {t('saves.noSaves')}
            </p>
          ) : (
            <ul className="space-y-2" data-testid="save-load-list">
              {saves.map((slot) => {
                const baseIatas = (slot.operatingBaseIds ?? []).map(
                  (id) => iataByAirportId.get(id) ?? id,
                );
                return (
                  <li
                    key={slot.saveId}
                    data-testid={`save-slot-row-${slot.saveId}`}
                    data-slot-kind={slot.slotKind}
                    className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3"
                  >
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <StatusBadge
                          tone={slot.slotKind === 'manual' ? 'info' : 'neutral'}
                          label={t(`saves.slotKind.${slot.slotKind}`)}
                        />
                        <span className="font-semibold text-[var(--text-primary)]">
                          {slot.name}
                        </span>
                        {(slot.pendingPlanCount ?? 0) > 0 && (
                          <StatusBadge
                            tone="warning"
                            label={t('saves.pendingPlansBadge', {
                              count: slot.pendingPlanCount ?? 0,
                            })}
                          />
                        )}
                      </div>
                      <div className="text-xs text-[var(--text-primary)] tabular-nums">
                        {t('saves.metaLine', {
                          airline: slot.airlineName,
                          week: formatWeekNumber(slot.simMinute),
                          cash: formatDecimalCentsString(slot.cashCents, locale),
                          fleet: slot.fleetCount,
                          routes: slot.routeCount,
                        })}
                        {baseIatas.length > 0 && (
                          <span className="ml-2 text-[var(--text-secondary)]">
                            · {t('saves.basesInline', { bases: baseIatas.join(', ') })}
                          </span>
                        )}
                      </div>
                      <div className="text-[11px] text-[var(--text-secondary)] tabular-nums">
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
                        className="rounded-lg bg-[#65B88A] px-3 py-1.5 text-xs font-semibold text-[#141414] hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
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
                          className="at-accent-outline rounded-lg border px-2.5 py-1.5 text-xs font-semibold disabled:cursor-not-allowed disabled:opacity-50"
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
                        className="rounded-lg border border-[#DF7474]/55 bg-[#DF7474]/15 px-2.5 py-1.5 text-xs font-semibold text-[#F4B6B6] hover:bg-[#DF7474]/25 disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        {t('saves.deleteAction')}
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
      </div>
    </GameDialog>
  );
}
