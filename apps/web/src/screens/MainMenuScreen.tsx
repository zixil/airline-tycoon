import type {
  AirportId,
  DeploymentMode,
  WorldListItem,
  WorldSaveSlot,
} from '@airline-tycoon/shared';
import { useMemo, useState, type ChangeEvent } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ApiClientError,
  useAllSavesQuery,
  useDefaultCatalogQuery,
  useDeleteWorldSaveMutation,
  useImportWorldMutation,
  useLoadWorldSaveMutation,
  useWorldsListQuery,
} from '../api/index.js';
import { AppearanceControls } from '../components/AppearanceControls.js';
import { PanelCard, StatusBadge } from '../components/UiPrimitives.js';
import {
  formatDecimalCentsString,
  formatSaveTimestamp,
  formatWeekNumber,
} from '../i18n/format.js';
import { SUPPORTED_LOCALES, type SupportedLocale } from '../i18n/index.js';
import { useAppStore } from '../state/useAppStore.js';
import { SetupScreen } from './SetupScreen.js';

export interface MainMenuScreenProps {
  readonly locale: SupportedLocale;
  readonly deploymentMode: DeploymentMode;
  readonly isExiting: boolean;
  readonly onChangeLocale: (next: SupportedLocale) => void;
  readonly onRequestExitDesktop: () => void;
}

export function MainMenuScreen({
  locale,
  deploymentMode,
  isExiting,
  onChangeLocale,
  onRequestExitDesktop,
}: MainMenuScreenProps) {
  const { t } = useTranslation('common');
  const mainMenuView = useAppStore((s) => s.mainMenuView);
  const setMainMenuView = useAppStore((s) => s.setMainMenuView);
  const resetForNewWorld = useAppStore((s) => s.resetForNewWorld);
  const resetForLoadedWorld = useAppStore((s) => s.resetForLoadedWorld);
  const isSwitchingWorld = useAppStore((s) => s.isSwitchingWorld);
  const setSwitchingWorld = useAppStore((s) => s.setSwitchingWorld);
  const setLastError = useAppStore((s) => s.setLastError);

  const [importNotice, setImportNotice] = useState<string | null>(null);
  const [saveNotice, setSaveNotice] = useState<string | null>(null);
  const [confirmDeleteSlot, setConfirmDeleteSlot] = useState<WorldSaveSlot | null>(null);

  const catalogQuery = useDefaultCatalogQuery();
  const worldsQuery = useWorldsListQuery();
  const savesQuery = useAllSavesQuery();
  const importWorldMutation = useImportWorldMutation();
  const loadSaveMutation = useLoadWorldSaveMutation();
  const deleteSaveMutation = useDeleteWorldSaveMutation();

  const iataByAirportId = useMemo(() => {
    const map = new Map<string, string>();
    for (const ap of catalogQuery.data?.airports ?? []) {
      map.set(ap.id, ap.iataCode);
    }
    return map;
  }, [catalogQuery.data?.airports]);

  const worlds = useMemo(() => worldsQuery.data?.worlds ?? [], [worldsQuery.data?.worlds]);
  const saves = useMemo(() => savesQuery.data?.saves ?? [], [savesQuery.data?.saves]);

  const resumableWorld: WorldListItem | null = useMemo(
    () => worlds.find((w) => w.status === 'READY') ?? null,
    [worlds],
  );
  const latestSaveSlot: WorldSaveSlot | null = saves[0] ?? null;
  const canResume = resumableWorld !== null || latestSaveSlot !== null;
  const hasAnySavedData = worlds.length > 0 || saves.length > 0;

  const formatBasesIata = (ids: readonly AirportId[] | undefined): string => {
    if (!ids || ids.length === 0) return '—';
    return ids.map((id) => iataByAirportId.get(id) ?? id).join(', ');
  };

  const defaultCatalogHomeId = useMemo(() => {
    const firstOp = (catalogQuery.data?.airports ?? []).find(
      (ap) => ap.runwayCount > 0 && ap.movementsPerHour > 0,
    );
    return (firstOp?.id ?? catalogQuery.data?.airports[0]?.id ?? '') as AirportId;
  }, [catalogQuery.data?.airports]);

  const handleOpenWorld = (worldItem: WorldListItem) => {
    setLastError(null);
    const baseAirport =
      worldItem.operatingBaseIds?.[0] ??
      worldItem.latestSave?.operatingBaseIds?.[0] ??
      defaultCatalogHomeId;
    resetForLoadedWorld(worldItem.worldId, baseAirport);
  };

  const handleLoadSaveSlot = async (slot: WorldSaveSlot) => {
    if (loadSaveMutation.isPending || deleteSaveMutation.isPending || isSwitchingWorld) return;
    setLastError(null);
    setSaveNotice(null);
    setConfirmDeleteSlot(null);
    setSwitchingWorld(true);
    try {
      const restored = await loadSaveMutation.mutateAsync(slot.saveId);
      resetForLoadedWorld(
        restored.worldId,
        restored.player.operatingBaseIds[0] ?? restored.player.homeAirportId,
      );
    } catch (err) {
      setSwitchingWorld(false);
      if (err instanceof ApiClientError) {
        setLastError(err.toEnvelopeError());
      } else {
        setLastError({ code: 'INTERNAL_ERROR', message: String(err) });
      }
    }
  };

  const handleResume = async () => {
    if (resumableWorld) {
      handleOpenWorld(resumableWorld);
      return;
    }
    if (latestSaveSlot) {
      await handleLoadSaveSlot(latestSaveSlot);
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
    if (!file || importWorldMutation.isPending || isSwitchingWorld) return;
    setLastError(null);
    setImportNotice(null);
    setSwitchingWorld(true);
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
      setSwitchingWorld(false);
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

  const isImporting = importWorldMutation.isPending || isSwitchingWorld;

  const renderImportCard = () => (
    <PanelCard title={t('setup.importSectionTitle')}>
      <div className="space-y-2">
        <p className="text-xs text-[var(--text-secondary)]">{t('mainMenu.importHint')}</p>
        <label
          htmlFor="setup-import-file"
          aria-disabled={isImporting ? 'true' : undefined}
          className={`inline-flex items-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-3.5 py-2 text-xs font-semibold text-[var(--text-primary)] ${
            isImporting
              ? 'pointer-events-none cursor-not-allowed opacity-50'
              : 'cursor-pointer hover:bg-[var(--bg-surface-hover)]'
          }`}
        >
          {isImporting ? t('states.loading') : t('setup.importAction')}
        </label>
        <input
          id="setup-import-file"
          data-testid="setup-import-file"
          type="file"
          accept="application/json,.json"
          disabled={isImporting}
          onChange={(e) => {
            void handleImportFile(e);
          }}
          className="sr-only"
        />
        {importNotice && (
          <p className="text-xs text-[#A7DFBF]" data-testid="setup-import-notice">
            {importNotice}
          </p>
        )}
      </div>
    </PanelCard>
  );

  return (
    <div className="min-h-screen bg-[var(--bg-workspace)] text-[var(--text-primary)]" data-testid="main-menu-screen">
      <header className="border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-5 py-3.5">
        <div className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <span
              aria-hidden="true"
              className="h-2.5 w-2.5 rounded-full"
              style={{ backgroundColor: 'var(--accent)' }}
            />
            <div>
              <h1 className="text-lg font-bold tracking-tight text-[var(--text-primary)]">
                {t('appTitle')}
              </h1>
              <p className="text-xs text-[var(--text-secondary)]">{t('subtitle')}</p>
            </div>
          </div>

          <div className="flex items-center gap-2 text-xs">
            <label htmlFor="language-select" className="text-[var(--text-secondary)]">
              {t('languageSelectorLabel')}
            </label>
            <select
              id="language-select"
              aria-label={t('languageSelectorLabel')}
              value={locale}
              onChange={(event) => {
                onChangeLocale(event.target.value as SupportedLocale);
              }}
              className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2.5 py-1.5 text-[var(--text-primary)]"
            >
              {SUPPORTED_LOCALES.map((loc) => (
                <option key={loc} value={loc}>
                  {t(`languages.${loc}`)}
                </option>
              ))}
            </select>
          </div>
        </div>
      </header>

      <div className="mx-auto max-w-5xl p-6">
        {mainMenuView === 'home' && (
          <div className="mx-auto mt-6 grid max-w-4xl gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)]">
            <div className="space-y-4 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6 shadow-xl">
              <div>
                <h2 className="text-xl font-bold text-[var(--text-primary)]">
                  {t('mainMenu.welcomeTitle')}
                </h2>
                <p className="mt-1 text-xs text-[var(--text-secondary)]">
                  {t('mainMenu.welcomeSubtitle')}
                </p>
              </div>

              <nav
                aria-label={t('mainMenu.navAriaLabel')}
                className="flex flex-col gap-2.5 pt-2"
                data-testid="main-menu-actions"
              >
                {canResume && (
                  <button
                    type="button"
                    data-testid="main-menu-resume-btn"
                    disabled={loadSaveMutation.isPending || isExiting}
                    onClick={() => {
                      void handleResume();
                    }}
                    className="at-accent-btn w-full rounded-xl px-4 py-3 text-left text-sm font-semibold transition disabled:opacity-50"
                  >
                    {t('mainMenu.resumeAction')}
                  </button>
                )}

                {hasAnySavedData && (
                  <button
                    type="button"
                    data-testid="main-menu-load-btn"
                    disabled={isExiting}
                    onClick={() => {
                      setMainMenuView('load_game');
                    }}
                    className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-4 py-3 text-left text-sm font-semibold text-[var(--text-primary)] transition hover:bg-[var(--bg-surface-hover)] disabled:opacity-50"
                  >
                    {t('mainMenu.loadGameAction')}
                  </button>
                )}

                <button
                  type="button"
                  data-testid="main-menu-new-game-btn"
                  disabled={isExiting}
                  onClick={() => {
                    setMainMenuView('new_game');
                  }}
                  className={`w-full rounded-xl px-4 py-3 text-left text-sm font-semibold transition disabled:opacity-50 ${
                    !canResume
                      ? 'at-accent-btn'
                      : 'border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)]'
                  }`}
                >
                  {t('mainMenu.newGameAction')}
                </button>

                <button
                  type="button"
                  data-testid="main-menu-settings-btn"
                  disabled={isExiting}
                  onClick={() => {
                    setMainMenuView('settings');
                  }}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-4 py-3 text-left text-sm font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-surface-hover)] disabled:opacity-50"
                >
                  {t('mainMenu.settingsAction')}
                </button>

                {deploymentMode === 'local_singleplayer' && (
                  <button
                    type="button"
                    data-testid="main-menu-exit-desktop-btn"
                    disabled={isExiting}
                    onClick={onRequestExitDesktop}
                    className="mt-2 w-full rounded-xl border border-[#DF7474]/45 bg-[#DF7474]/12 px-4 py-2.5 text-left text-sm font-medium text-[#F4B6B6] transition hover:bg-[#DF7474]/22 disabled:opacity-50"
                  >
                    {t('mainMenu.exitToDesktopAction')}
                  </button>
                )}
              </nav>
            </div>

            <div className="space-y-4">
              {resumableWorld ? (
                <PanelCard title={t('mainMenu.resumePreviewTitle')} testId="main-menu-resume-card">
                  <div className="space-y-2.5 text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-base font-bold text-[var(--text-primary)]">
                        {resumableWorld.airlineName ?? resumableWorld.name}
                      </span>
                      <StatusBadge
                        tone="info"
                        label={t('header.weekBadge', {
                          week: formatWeekNumber(resumableWorld.simMinute),
                        })}
                      />
                    </div>
                    <div className="text-[var(--text-secondary)]">{resumableWorld.name}</div>
                    <dl className="grid grid-cols-2 gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-3 tabular-nums">
                      <div>
                        <dt className="text-[var(--text-secondary)]">{t('header.cashLabel')}</dt>
                        <dd className="mt-0.5 font-semibold text-[#A7DFBF]">
                          {resumableWorld.cashCents
                            ? formatDecimalCentsString(resumableWorld.cashCents, locale)
                            : '—'}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-[var(--text-secondary)]">{t('mainMenu.basesLabel')}</dt>
                        <dd className="mt-0.5 font-semibold text-[var(--text-primary)]">
                          {formatBasesIata(resumableWorld.operatingBaseIds)}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-[var(--text-secondary)]">
                          {t('overview.kpiFleetRoutes')}
                        </dt>
                        <dd className="mt-0.5 font-semibold text-[var(--text-primary)]">
                          {String(resumableWorld.fleetCount ?? 0)} /{' '}
                          {String(resumableWorld.routeCount ?? 0)}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-[var(--text-secondary)]">
                          {t('mainMenu.queuedPlansLabel')}
                        </dt>
                        <dd className="mt-0.5 font-semibold text-[var(--text-primary)]">
                          {String(resumableWorld.pendingPlanCount ?? 0)}
                        </dd>
                      </div>
                    </dl>
                    {resumableWorld.latestSave && (
                      <div className="text-[11px] text-[var(--text-secondary)] tabular-nums">
                        {t('saves.updatedAtLabel', {
                          timestamp: formatSaveTimestamp(
                            resumableWorld.latestSave.updatedAt,
                            locale,
                          ),
                        })}
                      </div>
                    )}
                  </div>
                </PanelCard>
              ) : latestSaveSlot ? (
                <PanelCard title={t('mainMenu.resumePreviewTitle')} testId="main-menu-resume-card">
                  <div className="space-y-2 text-xs tabular-nums">
                    <div className="text-base font-bold text-[var(--text-primary)]">
                      {latestSaveSlot.airlineName}
                    </div>
                    <div className="text-[var(--text-secondary)]">
                      {latestSaveSlot.name} ·{' '}
                      {t('header.weekBadge', {
                        week: formatWeekNumber(latestSaveSlot.simMinute),
                      })}{' '}
                      · {formatDecimalCentsString(latestSaveSlot.cashCents, locale)}
                    </div>
                    <div className="text-[var(--text-secondary)]">
                      {t('mainMenu.basesLabel')}: {formatBasesIata(latestSaveSlot.operatingBaseIds)}
                    </div>
                    <div className="text-[11px] text-[var(--text-secondary)]">
                      {t('saves.updatedAtLabel', {
                        timestamp: formatSaveTimestamp(latestSaveSlot.updatedAt, locale),
                      })}
                    </div>
                  </div>
                </PanelCard>
              ) : (
                <PanelCard title={t('mainMenu.emptyCampaignTitle')} testId="main-menu-empty-card">
                  <p className="text-sm text-[var(--text-secondary)]">
                    {t('mainMenu.emptyCampaignBody')}
                  </p>
                </PanelCard>
              )}

              {renderImportCard()}
            </div>
          </div>
        )}

        {mainMenuView === 'new_game' && (
          <SetupScreen
            locale={locale}
            onBackToMenu={() => {
              setMainMenuView('home');
            }}
          />
        )}

        {mainMenuView === 'load_game' && (
          <div className="space-y-4" data-testid="main-menu-load-view">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-lg font-bold text-[var(--text-primary)]">
                {t('saves.setupSectionTitle')}
              </h2>
              <button
                type="button"
                data-testid="load-back-to-menu-btn"
                onClick={() => {
                  setMainMenuView('home');
                }}
                className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)]"
              >
                {t('mainMenu.backToMenuAction')}
              </button>
            </div>

            <PanelCard title={t('saves.setupSectionTitle')}>
              <div className="space-y-2" data-testid="setup-saves-panel">
                {saveNotice && (
                  <p
                    data-testid="setup-save-notice"
                    className="rounded border border-[#65B88A]/55 bg-[#65B88A]/15 px-3 py-2 text-xs text-[#A7DFBF]"
                  >
                    {saveNotice}
                  </p>
                )}

                {confirmDeleteSlot && (
                  <div
                    role="alert"
                    data-testid="setup-save-delete-confirm"
                    className="space-y-2 rounded-lg border border-[#D6AD60]/60 bg-[#D6AD60]/15 p-3 text-xs text-[#F3DFB3]"
                  >
                    <p>{t('saves.deleteConfirm', { name: confirmDeleteSlot.name })}</p>
                    <div className="flex justify-end gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          setConfirmDeleteSlot(null);
                        }}
                        className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-xs text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)]"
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
                        className="rounded bg-[#DF7474] px-2.5 py-1 text-xs font-semibold text-[#141414] hover:opacity-90 disabled:opacity-50"
                      >
                        {t('saves.confirmAction')}
                      </button>
                    </div>
                  </div>
                )}

                {savesQuery.isLoading ? (
                  <p className="text-sm text-[var(--text-secondary)]">{t('states.loading')}</p>
                ) : saves.length === 0 ? (
                  <p className="text-sm text-[var(--text-secondary)]" data-testid="setup-no-saves">
                    {t('saves.noSaves')}
                  </p>
                ) : (
                  <ul className="space-y-2" data-testid="setup-saves-list">
                    {saves.map((slot) => (
                      <li
                        key={slot.saveId}
                        data-testid={`setup-save-row-${slot.saveId}`}
                        data-slot-kind={slot.slotKind}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-3"
                      >
                        <div className="min-w-0 flex-1 space-y-0.5">
                          <div className="flex flex-wrap items-center gap-2">
                            <StatusBadge
                              tone={slot.slotKind === 'manual' ? 'info' : 'neutral'}
                              label={t(`saves.slotKind.${slot.slotKind}`)}
                            />
                            <span className="font-medium text-[var(--text-primary)]">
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
                            {slot.operatingBaseIds && slot.operatingBaseIds.length > 0 && (
                              <span className="ml-2 text-[var(--text-secondary)]">
                                ·{' '}
                                {t('saves.basesInline', {
                                  bases: formatBasesIata(slot.operatingBaseIds),
                                })}
                              </span>
                            )}
                          </div>
                          <div className="text-[11px] text-[var(--text-secondary)] tabular-nums">
                            {t('saves.updatedAtLabel', {
                              timestamp: formatSaveTimestamp(slot.updatedAt, locale),
                            })}
                          </div>
                        </div>
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            data-testid={`setup-load-save-${slot.saveId}`}
                            disabled={
                              loadSaveMutation.isPending ||
                              deleteSaveMutation.isPending ||
                              isSwitchingWorld
                            }
                            onClick={() => {
                              void handleLoadSaveSlot(slot);
                            }}
                            className="at-accent-btn rounded-lg px-3 py-1.5 text-xs font-semibold transition disabled:opacity-50"
                          >
                            {loadSaveMutation.isPending
                              ? t('saves.loading')
                              : t('saves.loadAction')}
                          </button>
                          <button
                            type="button"
                            data-testid={`setup-delete-save-${slot.saveId}`}
                            disabled={deleteSaveMutation.isPending}
                            onClick={() => {
                              setConfirmDeleteSlot(slot);
                            }}
                            className="rounded-lg border border-[#DF7474]/55 bg-[#DF7474]/15 px-2.5 py-1.5 text-xs font-semibold text-[#F4B6B6] hover:bg-[#DF7474]/25 disabled:opacity-50"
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
                <p className="text-sm text-[var(--text-secondary)]">{t('states.loading')}</p>
              ) : worlds.length === 0 ? (
                <p className="text-sm text-[var(--text-secondary)]" data-testid="setup-no-worlds">
                  {t('setup.noWorlds')}
                </p>
              ) : (
                <ul className="space-y-2" data-testid="setup-worlds-list">
                  {worlds.map((w) => (
                    <li
                      key={w.worldId}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-3"
                    >
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-semibold text-[var(--text-primary)]">
                            {w.airlineName ?? w.name}
                          </span>
                          <span className="text-xs text-[var(--text-secondary)]">({w.name})</span>
                          {(w.pendingPlanCount ?? 0) > 0 && (
                            <StatusBadge
                              tone="warning"
                              label={t('saves.pendingPlansBadge', {
                                count: w.pendingPlanCount ?? 0,
                              })}
                            />
                          )}
                        </div>
                        <div className="text-xs text-[var(--text-secondary)] tabular-nums">
                          {t('header.weekBadge', { week: formatWeekNumber(w.simMinute) })} ·{' '}
                          {t('header.versionBadge', { version: w.stateVersion })}
                          {w.cashCents
                            ? ` · ${formatDecimalCentsString(w.cashCents, locale)}`
                            : ''}
                          {w.operatingBaseIds && w.operatingBaseIds.length > 0
                            ? ` · ${t('saves.basesInline', {
                                bases: formatBasesIata(w.operatingBaseIds),
                              })}`
                            : ''}
                        </div>
                      </div>
                      <div className="flex items-center gap-2">
                        <StatusBadge
                          tone={
                            w.status === 'READY'
                              ? 'success'
                              : w.status === 'RUNNING'
                                ? 'info'
                                : 'danger'
                          }
                          label={t(`worldStatus.${w.status}`)}
                        />
                        <button
                          type="button"
                          data-testid={`load-world-${w.worldId}`}
                          onClick={() => {
                            handleOpenWorld(w);
                          }}
                          className="at-accent-outline rounded-lg border px-3 py-1.5 text-xs font-semibold"
                        >
                          {t('setup.loadAction')}
                        </button>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </PanelCard>

            {renderImportCard()}
          </div>
        )}

        {mainMenuView === 'settings' && (
          <div className="mx-auto max-w-2xl space-y-4" data-testid="main-menu-settings-view">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-lg font-bold text-[var(--text-primary)]">
                {t('mainMenu.settingsAction')}
              </h2>
              <button
                type="button"
                data-testid="settings-back-to-menu-btn"
                onClick={() => {
                  setMainMenuView('home');
                }}
                className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)]"
              >
                {t('mainMenu.backToMenuAction')}
              </button>
            </div>
            <AppearanceControls locale={locale} onChangeLocale={onChangeLocale} />
            {renderImportCard()}
          </div>
        )}
      </div>
    </div>
  );
}
