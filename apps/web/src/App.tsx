import { QueryClient, QueryClientProvider, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ApiClientError,
  requestSystemExit,
  usePlanProjectionQuery,
  useSystemRuntimeQuery,
  useWorldSummaryQuery,
} from './api/index.js';
import {
  ExitGameDialog,
  ExitedScreen,
  type SessionLeaveDialogMode,
} from './components/ExitGameDialog.js';
import { InGameMenuModal } from './components/InGameMenuModal.js';
import { SaveLoadModal } from './components/SaveLoadModal.js';
import { StatusBadge } from './components/UiPrimitives.js';
import {
  formatDecimalCentsString,
  formatWeekNumber,
  translateApiError,
} from './i18n/format.js';
import { SUPPORTED_LOCALES, type SupportedLocale } from './i18n/index.js';
import { AirportMarketScreen } from './screens/AirportMarketScreen.js';
import { FleetScreen } from './screens/FleetScreen.js';
import { GlobePrototypeView } from './screens/GlobePrototypeView.js';
import { MainMenuScreen } from './screens/MainMenuScreen.js';
import { OverviewScreen } from './screens/OverviewScreen.js';
import { ReportsScreen } from './screens/ReportsScreen.js';
import { RivalsScreen } from './screens/RivalsScreen.js';
import { RouteEditorScreen } from './screens/RouteEditorScreen.js';
import { SettingsScreen } from './screens/SettingsScreen.js';
import { WorldMapScreen } from './screens/WorldMapScreen.js';
import { useAppStore, type AppScreenId } from './state/useAppStore.js';
import { applyAppearanceTokensToDocument } from './theme/tokens.js';

const WORLD_SCREENS: readonly AppScreenId[] = [
  'overview',
  'map',
  'airports',
  'fleet',
  'routes',
  'reports',
  'rivals',
  'settings',
];

interface ExitedState {
  readonly savedOrClean: boolean;
}

interface AppShellProps {
  readonly onEnteredExited: (state: ExitedState) => void;
}

function invokeDesktopWindowClose(): void {
  if (typeof window === 'undefined') return;
  const electronApi = (
    window as unknown as {
      readonly electronAPI?: { readonly closeWindow?: () => void };
    }
  ).electronAPI;
  electronApi?.closeWindow?.();
  try {
    window.close();
  } catch {
    // Standard browser tabs may ignore or block window.close(); static ExitedScreen remains visible.
  }
}

function AppShell({ onEnteredExited }: AppShellProps) {
  const { t, i18n } = useTranslation(['common', 'errors', 'glossary']);
  const qc = useQueryClient();
  const currentLocale: SupportedLocale = i18n.language === 'zh-CN' ? 'zh-CN' : 'en';

  const activeScreen = useAppStore((s) => s.activeScreen);
  const setActiveScreen = useAppStore((s) => s.setActiveScreen);
  const activeWorldId = useAppStore((s) => s.activeWorldId);
  const leaveWorldToMainMenu = useAppStore((s) => s.leaveWorldToMainMenu);
  const setMainMenuView = useAppStore((s) => s.setMainMenuView);
  const activeJobId = useAppStore((s) => s.activeJobId);
  const setActiveJobId = useAppStore((s) => s.setActiveJobId);
  const routeEditorDirty = useAppStore((s) => s.routeEditorDirty);
  const lastError = useAppStore((s) => s.lastError);
  const setLastError = useAppStore((s) => s.setLastError);

  const theme = useAppStore((s) => s.theme);
  const accentPreset = useAppStore((s) => s.accentPreset);
  const customAccentHex = useAppStore((s) => s.customAccentHex);
  const density = useAppStore((s) => s.density);

  useEffect(() => {
    applyAppearanceTokensToDocument({
      theme,
      accentPreset,
      customAccentHex,
      density,
    });
  }, [accentPreset, customAccentHex, density, theme]);

  const [recoveryDismissed, setRecoveryDismissed] = useState(false);
  const [inGameMenuOpen, setInGameMenuOpen] = useState(false);
  const [saveLoadOpen, setSaveLoadOpen] = useState(false);
  const [leaveDialogMode, setLeaveDialogMode] = useState<SessionLeaveDialogMode | null>(null);
  const [isExiting, setIsExiting] = useState(false);

  const runtimeQuery = useSystemRuntimeQuery(!isExiting);
  const deploymentMode = runtimeQuery.data?.deploymentMode ?? 'local_singleplayer';
  const recoveryNotice = !recoveryDismissed ? (runtimeQuery.data?.recoveryNotice ?? null) : null;

  const worldQuery = useWorldSummaryQuery(isExiting ? null : activeWorldId);
  const world = worldQuery.data ?? null;

  const planProjectionQuery = usePlanProjectionQuery(
    isExiting ? null : activeWorldId,
    world?.stateVersion,
    world?.planQueueRevision ?? 0,
  );
  const pendingPlanCount =
    planProjectionQuery.data?.pendingPlans.length ??
    (world ? world.recentBatches.filter((b) => b.status === 'PENDING').length : 0);

  const isWorldBusy = activeJobId !== null || world?.status === 'RUNNING';

  const hasUnsavedTurns =
    world !== null &&
    (world.lastManualSaveVersion === null || world.stateVersion !== world.lastManualSaveVersion);
  const hasUnsavedDrafts = world !== null && routeEditorDirty;
  const hasPendingBatches = world !== null && pendingPlanCount > 0;
  const hasUnsavedProgress = hasUnsavedTurns || hasUnsavedDrafts || hasPendingBatches;

  const saveStatusBadge = useMemo(() => {
    if (!world) return null;
    if (
      !hasUnsavedProgress &&
      world.latestSave &&
      world.latestSave.slotKind === 'manual' &&
      world.latestSave.stateVersion === world.stateVersion
    ) {
      return {
        tone: 'success' as const,
        label: t('common:header.saveStatusSaved', { name: world.latestSave.name }),
      };
    }
    if (
      world.latestSave &&
      world.latestSave.slotKind === 'autosave' &&
      world.latestSave.stateVersion === world.stateVersion &&
      !hasUnsavedDrafts &&
      !hasPendingBatches
    ) {
      return {
        tone: 'info' as const,
        label: t('common:header.saveStatusAutosaved', {
          week: formatWeekNumber(world.latestSave.simMinute),
        }),
      };
    }
    if (!hasUnsavedProgress && world.latestSave) {
      return {
        tone: 'success' as const,
        label: t('common:header.saveStatusSaved', { name: world.latestSave.name }),
      };
    }
    return {
      tone: 'warning' as const,
      label: t('common:header.saveStatusUnsaved'),
    };
  }, [hasPendingBatches, hasUnsavedDrafts, hasUnsavedProgress, t, world]);

  const handleLanguageChange = (nextLocale: SupportedLocale) => {
    void i18n.changeLanguage(nextLocale);
  };

  const handleRefresh = () => {
    setLastError(null);
    void qc.invalidateQueries();
  };

  const handleConfirmLeaveOrExit = async (didJustSave: boolean) => {
    if (isExiting) return;
    if (leaveDialogMode === 'leave_to_menu') {
      setLeaveDialogMode(null);
      setInGameMenuOpen(false);
      setSaveLoadOpen(false);
      leaveWorldToMainMenu();
      void qc.invalidateQueries({ queryKey: ['worlds'] });
      void qc.invalidateQueries({ queryKey: ['saves', 'all'] });
      return;
    }

    setIsExiting(true);
    setActiveJobId(null);
    await qc.cancelQueries();

    const savedOrClean = didJustSave || !hasUnsavedProgress;

    if (deploymentMode === 'local_singleplayer') {
      try {
        await requestSystemExit();
      } catch (err) {
        setIsExiting(false);
        setLeaveDialogMode(null);
        if (err instanceof ApiClientError) {
          setLastError(err.toEnvelopeError());
        } else {
          setLastError({ code: 'INTERNAL_ERROR', message: String(err) });
        }
        return;
      }

      setLeaveDialogMode(null);
      setInGameMenuOpen(false);
      setSaveLoadOpen(false);
      qc.clear();
      onEnteredExited({ savedOrClean });
      invokeDesktopWindowClose();
      return;
    }

    // Online deployment mode: never call /api/v1/system/exit; return cleanly to Main Menu.
    setLeaveDialogMode(null);
    setInGameMenuOpen(false);
    setSaveLoadOpen(false);
    setIsExiting(false);
    leaveWorldToMainMenu();
  };

  const renderNotifications = () => (
    <>
      {recoveryNotice && (
        <div
          role="status"
          data-testid="recovery-notice-banner"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--accent-border)] bg-[var(--accent-soft)] px-3 py-2 text-xs text-[var(--text-primary)]"
        >
          <div>
            <span className="font-semibold">{t('common:recovery.bannerTitle')}: </span>
            <span>
              {t('common:recovery.bannerBody', {
                worlds: recoveryNotice.recoveredWorlds,
                saves: recoveryNotice.recoveredSaves,
              })}
            </span>
          </div>
          <button
            type="button"
            data-testid="recovery-notice-dismiss-btn"
            onClick={() => {
              setRecoveryDismissed(true);
            }}
            className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-xs text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)]"
          >
            {t('common:states.dismiss')}
          </button>
        </div>
      )}

      {lastError && (
        <div
          role="alert"
          data-testid="api-error-banner"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[#DF7474]/60 bg-[#DF7474]/18 px-3 py-2 text-xs text-[#F7C6C6]"
        >
          <span>
            ✕ [{lastError.code}] {translateApiError(t, lastError, currentLocale)}
          </span>
          <button
            type="button"
            onClick={() => {
              setLastError(null);
            }}
            className="rounded border border-[#DF7474]/60 px-2 py-0.5 text-xs text-[#F7C6C6] hover:bg-[#DF7474]/25"
          >
            {t('common:states.dismiss')}
          </button>
        </div>
      )}
    </>
  );

  // Dedicated Main Menu outside the active gameplay shell whenever no world is active (UI_DESIGN_v0.2.2 §4.1)
  if (activeWorldId === null) {
    return (
      <div className="min-h-screen bg-[var(--bg-workspace)] text-[var(--text-primary)]">
        {(recoveryNotice !== null || lastError !== null) && (
          <div className="mx-auto max-w-5xl space-y-2 px-6 pt-3">{renderNotifications()}</div>
        )}
        <MainMenuScreen
          locale={currentLocale}
          deploymentMode={deploymentMode}
          isExiting={isExiting}
          onChangeLocale={handleLanguageChange}
          onRequestExitDesktop={() => {
            setLeaveDialogMode('exit_to_desktop');
          }}
        />
        {leaveDialogMode !== null && (
          <ExitGameDialog
            mode={leaveDialogMode}
            world={null}
            hasUnsavedTurns={false}
            hasUnsavedDrafts={false}
            hasPendingBatches={false}
            isExiting={isExiting}
            onCancel={() => {
              setLeaveDialogMode(null);
            }}
            onConfirmExit={handleConfirmLeaveOrExit}
          />
        )}
      </div>
    );
  }

  return (
    <div
      className="min-h-screen bg-[var(--bg-workspace)] text-[var(--text-primary)]"
      data-testid="gameplay-shell"
    >
      <header className="border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-3">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3">
            <button
              type="button"
              data-testid="header-ingame-menu-btn"
              disabled={isExiting}
              onClick={() => {
                setInGameMenuOpen(true);
              }}
              className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-3 py-1.5 text-xs font-semibold text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)] disabled:opacity-50"
            >
              ☰ {t('common:inGameMenu.buttonLabel')}
            </button>
            <div className="min-w-0">
              <h1 className="text-lg font-bold tracking-tight text-[var(--text-primary)]">
                {t('common:appTitle')}
              </h1>
              <p className="text-xs text-[var(--text-secondary)]">{t('common:subtitle')}</p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-xs">
            {world ? (
              <>
                <span
                  className="font-semibold text-[var(--accent)]"
                  data-testid="header-airline-name"
                >
                  {world.player.name}
                </span>
                <StatusBadge
                  tone={
                    world.status === 'READY'
                      ? 'success'
                      : world.status === 'RUNNING'
                        ? 'info'
                        : 'danger'
                  }
                  label={t(`common:worldStatus.${world.status}`)}
                />
                <span
                  className="rounded border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 py-0.5 font-mono tabular-nums"
                  data-testid="header-week"
                >
                  {t('common:header.weekBadge', { week: formatWeekNumber(world.simMinute) })}
                </span>
                <span
                  className="rounded border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 py-0.5 font-mono tabular-nums"
                  data-testid="header-version"
                >
                  {t('common:header.versionBadge', { version: world.stateVersion })}
                </span>
                {pendingPlanCount > 0 && (
                  <span
                    className="rounded border border-[#D6AD60]/55 bg-[#D6AD60]/15 px-2 py-0.5 font-semibold text-[#EDD49F] tabular-nums"
                    data-testid="header-queued-plans"
                  >
                    {t('common:saves.pendingPlansBadge', { count: pendingPlanCount })}
                  </span>
                )}
                <span
                  className="rounded border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 py-0.5 font-semibold text-[#A7DFBF] tabular-nums"
                  data-testid="header-cash"
                >
                  {t('common:header.cashLabel')}:{' '}
                  {formatDecimalCentsString(world.player.cashCents, currentLocale)}
                </span>
                {saveStatusBadge && (
                  <span data-testid="header-save-status">
                    <StatusBadge tone={saveStatusBadge.tone} label={saveStatusBadge.label} />
                  </span>
                )}
                <button
                  type="button"
                  data-testid="header-save-load-btn"
                  disabled={isExiting}
                  onClick={() => {
                    setSaveLoadOpen(true);
                  }}
                  className="at-accent-outline rounded border px-2.5 py-1 font-medium disabled:opacity-50"
                >
                  {t('common:header.saveLoadAction')}
                </button>
                <button
                  type="button"
                  onClick={handleRefresh}
                  className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-2.5 py-1 text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)]"
                >
                  {t('common:header.refreshAction')}
                </button>
              </>
            ) : (
              <span className="text-[var(--text-secondary)]">
                {t('common:states.loading')}
              </span>
            )}

            {deploymentMode === 'local_singleplayer' && (
              <button
                type="button"
                data-testid="header-exit-game-btn"
                disabled={isWorldBusy || isExiting}
                onClick={() => {
                  setLeaveDialogMode('exit_to_desktop');
                }}
                className="rounded border border-[#DF7474]/55 bg-[#DF7474]/15 px-2.5 py-1 font-medium text-[#F4B6B6] hover:bg-[#DF7474]/25 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {t('common:header.exitGameAction')}
              </button>
            )}

            <label htmlFor="language-select" className="ml-2 text-[var(--text-secondary)]">
              {t('common:languageSelectorLabel')}
            </label>
            <select
              id="language-select"
              aria-label={t('common:languageSelectorLabel')}
              value={currentLocale}
              onChange={(event) => {
                handleLanguageChange(event.target.value as SupportedLocale);
              }}
              className="rounded border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 py-1 text-[var(--text-primary)]"
            >
              {SUPPORTED_LOCALES.map((locale) => (
                <option key={locale} value={locale}>
                  {t(`common:languages.${locale}`)}
                </option>
              ))}
            </select>
          </div>
        </div>

        <nav
          aria-label={t('common:nav.ariaLabel')}
          className="mx-auto mt-3 flex max-w-7xl flex-wrap gap-1.5"
        >
          {WORLD_SCREENS.map((screenId) => {
            const disabled = !world;
            const active = activeScreen === screenId;
            return (
              <button
                key={screenId}
                type="button"
                data-testid={`nav-${screenId}`}
                aria-current={active ? 'page' : undefined}
                disabled={disabled}
                onClick={() => {
                  setActiveScreen(screenId);
                }}
                className={`rounded-lg px-3 py-1.5 text-xs font-medium transition focus:outline-none ${
                  active
                    ? 'at-accent-btn font-semibold'
                    : 'border border-[var(--border-subtle)] bg-[var(--bg-workspace)] text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-40'
                }`}
              >
                {t(`common:nav.${screenId}`)}
              </button>
            );
          })}
        </nav>
      </header>

      <main
        className="mx-auto max-w-7xl space-y-4"
        style={{ padding: 'var(--shell-pad)' }}
      >
        {renderNotifications()}

        {worldQuery.isStale && world && (
          <div
            role="status"
            data-testid="stale-data-banner"
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[#D6AD60]/55 bg-[#D6AD60]/15 px-3 py-2 text-xs text-[#EDD49F]"
          >
            <span>▲ {t('common:states.staleData', { version: world.stateVersion })}</span>
            <button
              type="button"
              onClick={handleRefresh}
              className="rounded border border-[#D6AD60]/55 px-2 py-0.5 text-xs font-medium text-[#F3DFB3]"
            >
              {t('common:header.refreshAction')}
            </button>
          </div>
        )}

        {worldQuery.isLoading && (
          <p className="text-sm text-[var(--text-secondary)]">{t('common:states.loading')}</p>
        )}
        {world && (
          <>
            {activeScreen === 'overview' && <OverviewScreen world={world} locale={currentLocale} />}
            {activeScreen === 'map' && <WorldMapScreen world={world} locale={currentLocale} />}
            {activeScreen === 'airports' && (
              <AirportMarketScreen world={world} locale={currentLocale} />
            )}
            {activeScreen === 'fleet' && <FleetScreen world={world} locale={currentLocale} />}
            {activeScreen === 'routes' && <RouteEditorScreen world={world} locale={currentLocale} />}
            {activeScreen === 'reports' && <ReportsScreen world={world} locale={currentLocale} />}
            {activeScreen === 'rivals' && <RivalsScreen world={world} locale={currentLocale} />}
            {activeScreen === 'settings' && (
              <SettingsScreen
                world={world}
                locale={currentLocale}
                onChangeLocale={handleLanguageChange}
              />
            )}
          </>
        )}
      </main>

      {inGameMenuOpen && world && (
        <InGameMenuModal
          world={world}
          deploymentMode={deploymentMode}
          isWorldBusy={isWorldBusy}
          isExiting={isExiting}
          onResume={() => {
            setInGameMenuOpen(false);
          }}
          onOpenSaveLoad={() => {
            setInGameMenuOpen(false);
            setSaveLoadOpen(true);
          }}
          onOpenSettings={() => {
            setInGameMenuOpen(false);
            setActiveScreen('settings');
          }}
          onExitToMainMenu={() => {
            setInGameMenuOpen(false);
            if (!hasUnsavedDrafts && !hasUnsavedTurns && !hasPendingBatches) {
              leaveWorldToMainMenu();
            } else {
              setLeaveDialogMode('leave_to_menu');
            }
          }}
          onExitToDesktop={() => {
            setInGameMenuOpen(false);
            setLeaveDialogMode('exit_to_desktop');
          }}
        />
      )}

      {saveLoadOpen && world && (
        <SaveLoadModal
          world={world}
          locale={currentLocale}
          isWorldBusy={isWorldBusy}
          hasUnsavedProgress={hasUnsavedProgress}
          onClose={() => {
            setSaveLoadOpen(false);
          }}
        />
      )}

      {leaveDialogMode !== null && (
        <ExitGameDialog
          mode={leaveDialogMode}
          world={world}
          hasUnsavedTurns={hasUnsavedTurns}
          hasUnsavedDrafts={hasUnsavedDrafts}
          hasPendingBatches={hasPendingBatches}
          pendingPlanCount={pendingPlanCount}
          isWorldBusy={isWorldBusy}
          isExiting={isExiting}
          onCancel={() => {
            setLeaveDialogMode(null);
          }}
          onConfirmExit={handleConfirmLeaveOrExit}
        />
      )}

      {/* Authoritative Bankruptcy Pause Dialog */}
      {world?.pausedForBankruptcy && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="bankruptcy-dialog-title"
          data-testid="bankruptcy-dialog"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
        >
          <div className="w-full max-w-md rounded-xl border border-[#DF7474]/70 bg-[var(--bg-surface-elevated)] p-5 shadow-xl">
            <h2 id="bankruptcy-dialog-title" className="text-base font-bold text-[#F4B6B6]">
              ✕ {t('common:bankruptcy.title')}
            </h2>
            <p className="mt-2 text-sm text-[var(--text-primary)]">
              {t('common:bankruptcy.body', { week: formatWeekNumber(world.simMinute) })}
            </p>
            <div className="mt-4 flex flex-wrap justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  leaveWorldToMainMenu();
                  setMainMenuView('new_game');
                }}
                className="at-accent-btn rounded-lg px-3 py-2 text-xs font-semibold transition"
              >
                {t('common:bankruptcy.newWorldAction')}
              </button>
              <button
                type="button"
                onClick={() => {
                  setSaveLoadOpen(true);
                }}
                className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-xs font-semibold text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)]"
              >
                {t('common:bankruptcy.loadSaveAction')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export function App() {
  const [exitedState, setExitedState] = useState<ExitedState | null>(null);

  const queryClient = useMemo(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            retry: false,
            refetchOnWindowFocus: false,
            refetchOnReconnect: false,
          },
        },
      }),
    [],
  );

  const isGlobePrototype =
    typeof window !== 'undefined' &&
    new URLSearchParams(window.location.search).get('prototype') === 'globe';

  if (exitedState !== null) {
    return <ExitedScreen savedOrClean={exitedState.savedOrClean} />;
  }

  return (
    <QueryClientProvider client={queryClient}>
      {isGlobePrototype ? (
        <GlobePrototypeView />
      ) : (
        <AppShell onEnteredExited={setExitedState} />
      )}
    </QueryClientProvider>
  );
}
