import {
  asAirportId,
  asUtcOffsetMinutes,
  type Difficulty,
  type WorldId,
  type WorldSaveSlot,
} from '@airline-tycoon/shared';
import { useMemo, useState, type ChangeEvent, type SyntheticEvent } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ApiClientError,
  useAllSavesQuery,
  useCreateWorldMutation,
  useDefaultCatalogQuery,
  useDeleteWorldSaveMutation,
  useImportWorldMutation,
  useLoadWorldSaveMutation,
  useWorldsListQuery,
} from '../api/index.js';
import { PanelCard, StatusBadge } from '../components/UiPrimitives.js';
import {
  formatDecimalCentsString,
  formatFixedUtcOffset,
  formatSaveTimestamp,
  formatWeekNumber,
} from '../i18n/format.js';
import type { SupportedLocale } from '../i18n/index.js';
import { useAppStore } from '../state/useAppStore.js';

export interface SetupScreenProps {
  readonly locale: SupportedLocale;
  readonly isExitDisabled?: boolean;
  readonly onRequestExit?: () => void;
}

export function SetupScreen({
  locale,
  isExitDisabled = false,
  onRequestExit,
}: SetupScreenProps) {
  const { t } = useTranslation('common');
  const setupDraft = useAppStore((s) => s.setupDraft);
  const patchSetupDraft = useAppStore((s) => s.patchSetupDraft);
  const resetForNewWorld = useAppStore((s) => s.resetForNewWorld);
  const resetForLoadedWorld = useAppStore((s) => s.resetForLoadedWorld);
  const setActiveWorldId = useAppStore((s) => s.setActiveWorldId);
  const setActiveScreen = useAppStore((s) => s.setActiveScreen);
  const setLastError = useAppStore((s) => s.setLastError);

  const [airportSearch, setAirportSearch] = useState('');
  const [importNotice, setImportNotice] = useState<string | null>(null);
  const [saveNotice, setSaveNotice] = useState<string | null>(null);
  const [confirmDeleteSlot, setConfirmDeleteSlot] = useState<WorldSaveSlot | null>(null);

  const catalogQuery = useDefaultCatalogQuery();
  const worldsQuery = useWorldsListQuery();
  const savesQuery = useAllSavesQuery();
  const createWorldMutation = useCreateWorldMutation();
  const importWorldMutation = useImportWorldMutation();
  const loadSaveMutation = useLoadWorldSaveMutation();
  const deleteSaveMutation = useDeleteWorldSaveMutation();

  const catalogAirports = useMemo(
    () => catalogQuery.data?.airports ?? [],
    [catalogQuery.data?.airports],
  );
  const defaultHomeAirportId = useMemo(
    () =>
      catalogAirports.find((ap) => ap.runwayCount > 0 && ap.movementsPerHour > 0)?.id ??
      catalogAirports[0]?.id ??
      '',
    [catalogAirports],
  );
  const selectedHomeAirportId = useMemo(() => {
    if (
      setupDraft.homeAirportId &&
      catalogAirports.some((ap) => ap.id === setupDraft.homeAirportId)
    ) {
      return setupDraft.homeAirportId;
    }
    return defaultHomeAirportId;
  }, [catalogAirports, defaultHomeAirportId, setupDraft.homeAirportId]);

  const filteredAirports = useMemo(() => {
    const q = airportSearch.trim().toLowerCase();
    if (!q) return catalogAirports;
    return catalogAirports.filter(
      (ap) =>
        ap.iataCode.toLowerCase().includes(q) ||
        ap.name.toLowerCase().includes(q) ||
        ap.city.toLowerCase().includes(q) ||
        ap.region.toLowerCase().includes(q) ||
        ap.id.toLowerCase().includes(q),
    );
  }, [catalogAirports, airportSearch]);

  const effectiveHomeAirportId = useMemo(() => {
    if (
      selectedHomeAirportId &&
      filteredAirports.some((ap) => ap.id === selectedHomeAirportId)
    ) {
      return selectedHomeAirportId;
    }
    return filteredAirports[0]?.id ?? selectedHomeAirportId;
  }, [filteredAirports, selectedHomeAirportId]);

  const handleCreateSubmit = async (evt: SyntheticEvent<HTMLFormElement>) => {
    evt.preventDefault();
    if (!effectiveHomeAirportId) return;
    setLastError(null);
    setImportNotice(null);
    try {
      const created = await createWorldMutation.mutateAsync({
        seed: setupDraft.seed.trim() || 'skyline-2026',
        name: setupDraft.name.trim() || 'Airline Sandbox',
        airlineName: setupDraft.airlineName.trim() || 'Skyline Air',
        homeAirportId: asAirportId(effectiveHomeAirportId),
        difficulty: setupDraft.difficulty,
        maxPartnersPerAirline: setupDraft.maxPartnersPerAirline,
      });
      resetForNewWorld(
        created.worldId,
        created.player.operatingBaseIds[0] ?? created.player.homeAirportId,
      );
    } catch (err) {
      if (err instanceof ApiClientError) {
        setLastError(err.toEnvelopeError());
      } else {
        setLastError({ code: 'INTERNAL_ERROR', message: String(err) });
      }
    }
  };

  const handleOpenWorld = (worldId: WorldId) => {
    setLastError(null);
    setActiveWorldId(worldId);
    setActiveScreen('overview');
  };

  const handleLoadSaveSlot = async (slot: WorldSaveSlot) => {
    if (loadSaveMutation.isPending || deleteSaveMutation.isPending) return;
    setLastError(null);
    setSaveNotice(null);
    setConfirmDeleteSlot(null);
    try {
      const restored = await loadSaveMutation.mutateAsync(slot.saveId);
      resetForLoadedWorld(
        restored.worldId,
        restored.player.operatingBaseIds[0] ?? restored.player.homeAirportId,
      );
    } catch (err) {
      if (err instanceof ApiClientError) {
        setLastError(err.toEnvelopeError());
      } else {
        setLastError({ code: 'INTERNAL_ERROR', message: String(err) });
      }
    }
  };

  const handleDeleteSaveSlot = async (slot: WorldSaveSlot) => {
    if (deleteSaveMutation.isPending) return;
    setLastError(null);
    setSaveNotice(null);
    setConfirmDeleteSlot(null);
    try {
      await deleteSaveMutation.mutateAsync(slot.saveId);
      setSaveNotice(t('saves.deletedNotice', { name: slot.name }));
    } catch (err) {
      if (err instanceof ApiClientError) {
        setLastError(err.toEnvelopeError());
      } else {
        setLastError({ code: 'INTERNAL_ERROR', message: String(err) });
      }
    }
  };

  const handleImportFile = async (evt: ChangeEvent<HTMLInputElement>) => {
    const file = evt.target.files?.[0];
    if (!file) return;
    setLastError(null);
    setImportNotice(null);
    try {
      const rawText = await file.text();
      const parsed: unknown = JSON.parse(rawText);
      const imported = await importWorldMutation.mutateAsync(parsed);
      setImportNotice(t('setup.importSuccess', { worldId: imported.worldId }));
      resetForNewWorld(
        imported.worldId,
        imported.player.operatingBaseIds[0] ?? imported.player.homeAirportId,
      );
    } catch (err) {
      if (err instanceof ApiClientError) {
        setLastError(err.toEnvelopeError());
      } else {
        setLastError({
          code: 'INVALID_INPUT',
          message: err instanceof Error ? err.message : 'Invalid JSON save file',
        });
      }
    } finally {
      evt.target.value = '';
    }
  };

  return (
    <div className="grid gap-4 lg:grid-cols-2" data-testid="setup-screen">
      <PanelCard title={t('setup.createSection')}>
        <form
          onSubmit={(e) => {
            void handleCreateSubmit(e);
          }}
          className="space-y-3"
        >
          <div>
            <label htmlFor="setup-airline-name" className="block text-xs font-medium text-slate-300">
              {t('setup.airlineNameLabel')}
            </label>
            <input
              id="setup-airline-name"
              data-testid="setup-airline-name"
              type="text"
              required
              value={setupDraft.airlineName}
              onChange={(e) => {
                patchSetupDraft({ airlineName: e.target.value });
              }}
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 focus:border-sky-500 focus:outline-none"
            />
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label htmlFor="setup-world-name" className="block text-xs font-medium text-slate-300">
                {t('setup.worldNameLabel')}
              </label>
              <input
                id="setup-world-name"
                data-testid="setup-world-name"
                type="text"
                required
                value={setupDraft.name}
                onChange={(e) => {
                  patchSetupDraft({ name: e.target.value });
                }}
                className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 focus:border-sky-500 focus:outline-none"
              />
            </div>

            <div>
              <label htmlFor="setup-seed" className="block text-xs font-medium text-slate-300">
                {t('setup.seedLabel')}
              </label>
              <input
                id="setup-seed"
                data-testid="setup-seed"
                type="text"
                required
                value={setupDraft.seed}
                onChange={(e) => {
                  patchSetupDraft({ seed: e.target.value });
                }}
                className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 focus:border-sky-500 focus:outline-none"
              />
            </div>
          </div>

          <div>
            <label htmlFor="setup-airport-search" className="block text-xs font-medium text-slate-300">
              {t('setup.homeAirportSearchLabel')}
            </label>
            <input
              id="setup-airport-search"
              data-testid="setup-airport-search"
              type="search"
              value={airportSearch}
              placeholder={t('setup.homeAirportSearchPlaceholder')}
              onChange={(e) => {
                setAirportSearch(e.target.value);
              }}
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 focus:border-sky-500 focus:outline-none"
            />
          </div>

          <div>
            <label htmlFor="setup-home-airport" className="block text-xs font-medium text-slate-300">
              {t('setup.homeAirportLabel')}
            </label>
            <select
              id="setup-home-airport"
              data-testid="setup-home-airport"
              value={effectiveHomeAirportId}
              onChange={(e) => {
                patchSetupDraft({ homeAirportId: e.target.value });
              }}
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 focus:border-sky-500 focus:outline-none"
            >
              {catalogQuery.isLoading && (
                <option value={effectiveHomeAirportId}>{t('states.loading')}</option>
              )}
              {filteredAirports.map((ap) => (
                <option key={ap.id} value={ap.id}>
                  {ap.iataCode} — {ap.name} ({ap.region}, UTC{formatFixedUtcOffset(asUtcOffsetMinutes(ap.utcOffsetMinutes))})
                </option>
              ))}
            </select>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label htmlFor="setup-difficulty" className="block text-xs font-medium text-slate-300">
                {t('setup.difficultyLabel')}
              </label>
              <select
                id="setup-difficulty"
                data-testid="setup-difficulty"
                value={setupDraft.difficulty}
                onChange={(e) => {
                  patchSetupDraft({ difficulty: e.target.value as Difficulty });
                }}
                className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 focus:border-sky-500 focus:outline-none"
              >
                <option value="easy">{t('setup.difficulties.easy')}</option>
                <option value="normal">{t('setup.difficulties.normal')}</option>
                <option value="hard">{t('setup.difficulties.hard')}</option>
              </select>
            </div>

            <div>
              <label htmlFor="setup-max-partners" className="block text-xs font-medium text-slate-300">
                {t('setup.maxPartnersLabel')}
              </label>
              <input
                id="setup-max-partners"
                data-testid="setup-max-partners"
                type="number"
                min={0}
                max={5}
                value={setupDraft.maxPartnersPerAirline}
                onChange={(e) => {
                  const val = Math.max(0, Math.min(5, Number(e.target.value) || 0));
                  patchSetupDraft({ maxPartnersPerAirline: val });
                }}
                className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 focus:border-sky-500 focus:outline-none"
              />
            </div>
          </div>

          <button
            type="submit"
            data-testid="setup-create-submit"
            disabled={createWorldMutation.isPending || !effectiveHomeAirportId}
            className="w-full rounded-lg bg-sky-600 px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-sky-500 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {createWorldMutation.isPending ? t('setup.creating') : t('setup.createAction')}
          </button>
        </form>
      </PanelCard>

      <div className="space-y-4">
        <PanelCard
          title={t('saves.setupSectionTitle')}
          actions={
            onRequestExit ? (
              <button
                type="button"
                data-testid="setup-exit-game-btn"
                disabled={isExitDisabled}
                onClick={onRequestExit}
                className="rounded-lg border border-rose-700/70 bg-rose-950/70 px-3 py-1 text-xs font-semibold text-rose-200 hover:bg-rose-900/80 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {t('exitGame.buttonLabel')}
              </button>
            ) : undefined
          }
        >
          <div className="space-y-2" data-testid="setup-saves-panel">
            {saveNotice && (
              <p
                data-testid="setup-save-notice"
                className="rounded border border-emerald-700/60 bg-emerald-950/50 px-3 py-2 text-xs text-emerald-200"
              >
                {saveNotice}
              </p>
            )}

            {confirmDeleteSlot && (
              <div
                role="alert"
                data-testid="setup-save-delete-confirm"
                className="space-y-2 rounded-lg border border-amber-600/70 bg-amber-950/50 p-3 text-xs text-amber-100"
              >
                <p>{t('saves.deleteConfirm', { name: confirmDeleteSlot.name })}</p>
                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setConfirmDeleteSlot(null);
                    }}
                    className="rounded border border-slate-600 bg-slate-800 px-2.5 py-1 text-xs text-slate-200 hover:bg-slate-700"
                  >
                    {t('saves.cancelAction')}
                  </button>
                  <button
                    type="button"
                    data-testid="setup-save-delete-confirm-btn"
                    disabled={deleteSaveMutation.isPending}
                    onClick={() => {
                      void handleDeleteSaveSlot(confirmDeleteSlot);
                    }}
                    className="rounded bg-rose-600 px-2.5 py-1 text-xs font-semibold text-white hover:bg-rose-500 disabled:opacity-50"
                  >
                    {t('saves.confirmAction')}
                  </button>
                </div>
              </div>
            )}

            {savesQuery.isLoading ? (
              <p className="text-sm text-slate-400">{t('states.loading')}</p>
            ) : (savesQuery.data?.saves.length ?? 0) === 0 ? (
              <p className="text-sm text-slate-400" data-testid="setup-no-saves">
                {t('saves.noSaves')}
              </p>
            ) : (
              <ul className="space-y-2" data-testid="setup-saves-list">
                {(savesQuery.data?.saves ?? []).map((slot) => (
                  <li
                    key={slot.saveId}
                    data-testid={`setup-save-row-${slot.saveId}`}
                    data-slot-kind={slot.slotKind}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-800 bg-slate-950/70 p-3"
                  >
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <StatusBadge
                          tone={slot.slotKind === 'manual' ? 'info' : 'neutral'}
                          label={t(`saves.slotKind.${slot.slotKind}`)}
                        />
                        <span className="font-medium text-slate-100">{slot.name}</span>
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
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        data-testid={`setup-load-save-${slot.saveId}`}
                        disabled={loadSaveMutation.isPending || deleteSaveMutation.isPending}
                        onClick={() => {
                          void handleLoadSaveSlot(slot);
                        }}
                        className="rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
                      >
                        {loadSaveMutation.isPending ? t('saves.loading') : t('saves.loadAction')}
                      </button>
                      <button
                        type="button"
                        data-testid={`setup-delete-save-${slot.saveId}`}
                        disabled={deleteSaveMutation.isPending}
                        onClick={() => {
                          setConfirmDeleteSlot(slot);
                        }}
                        className="rounded-lg border border-rose-700/70 bg-rose-950/60 px-2.5 py-1.5 text-xs font-semibold text-rose-200 hover:bg-rose-900/70 disabled:opacity-50"
                      >
                        {t('saves.deleteAction')}
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </PanelCard>

        <PanelCard title={t('setup.existingWorldsTitle')}>
          {worldsQuery.isLoading ? (
            <p className="text-sm text-slate-400">{t('states.loading')}</p>
          ) : (worldsQuery.data?.worlds.length ?? 0) === 0 ? (
            <p className="text-sm text-slate-400" data-testid="setup-no-worlds">
              {t('setup.noWorlds')}
            </p>
          ) : (
            <ul className="space-y-2" data-testid="setup-worlds-list">
              {(worldsQuery.data?.worlds ?? []).map((w) => (
                <li
                  key={w.worldId}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-800 bg-slate-950/70 p-3"
                >
                  <div className="min-w-0">
                    <div className="font-medium text-slate-100">{w.name}</div>
                    <div className="text-xs text-slate-400">
                      {w.worldId} · {t('header.weekBadge', { week: formatWeekNumber(w.simMinute) })} ·{' '}
                      {t('header.versionBadge', { version: w.stateVersion })}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <StatusBadge
                      tone={w.status === 'READY' ? 'success' : w.status === 'RUNNING' ? 'info' : 'danger'}
                      label={t(`worldStatus.${w.status}`)}
                    />
                    <button
                      type="button"
                      data-testid={`load-world-${w.worldId}`}
                      onClick={() => {
                        handleOpenWorld(w.worldId);
                      }}
                      className="rounded-lg border border-sky-600/70 bg-sky-950/70 px-3 py-1.5 text-xs font-semibold text-sky-200 hover:bg-sky-900/70"
                    >
                      {t('setup.loadAction')}
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </PanelCard>

        <PanelCard title={t('setup.importSectionTitle')}>
          <div className="space-y-2">
            <label
              htmlFor="setup-import-file"
              className="inline-flex cursor-pointer items-center rounded-lg border border-slate-600 bg-slate-800 px-3 py-2 text-xs font-semibold text-slate-100 hover:bg-slate-700"
            >
              {t('setup.importAction')}
            </label>
            <input
              id="setup-import-file"
              data-testid="setup-import-file"
              type="file"
              accept="application/json,.json"
              onChange={(e) => {
                void handleImportFile(e);
              }}
              className="sr-only"
            />
            {importNotice && (
              <p className="text-xs text-emerald-300" data-testid="setup-import-notice">
                {importNotice}
              </p>
            )}
          </div>
        </PanelCard>
      </div>
    </div>
  );
}
