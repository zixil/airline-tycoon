import { QueryClient, QueryClientProvider, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ApiClientError,
  requestSystemExit,
  useSystemRuntimeQuery,
  useWorldSummaryQuery,
} from './api/index.js';
import { ExitGameDialog, ExitedScreen } from './components/ExitGameDialog.js';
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
import { OverviewScreen } from './screens/OverviewScreen.js';
import { ReportsScreen } from './screens/ReportsScreen.js';
import { RivalsScreen } from './screens/RivalsScreen.js';
import { RouteEditorScreen } from './screens/RouteEditorScreen.js';
import { SettingsScreen } from './screens/SettingsScreen.js';
import { SetupScreen } from './screens/SetupScreen.js';
import { WorldMapScreen } from './screens/WorldMapScreen.js';
import { useAppStore, type AppScreenId } from './state/useAppStore.js';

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
  const setActiveWorldId = useAppStore((s) => s.setActiveWorldId);
  const activeJobId = useAppStore((s) => s.activeJobId);
  const setActiveJobId = useAppStore((s) => s.setActiveJobId);
  const routeEditorDirty = useAppStore((s) => s.routeEditorDirty);
  const lastError = useAppStore((s) => s.lastError);
  const setLastError = useAppStore((s) => s.setLastError);

  const [recoveryDismissed, setRecoveryDismissed] = useState(false);
  const [saveLoadOpen, setSaveLoadOpen] = useState(false);
  const [exitDialogOpen, setExitDialogOpen] = useState(false);
  const [isExiting, setIsExiting] = useState(false);

  const runtimeQuery = useSystemRuntimeQuery(!isExiting);
  const deploymentMode = runtimeQuery.data?.deploymentMode ?? 'local_singleplayer';
  const recoveryNotice = !recoveryDismissed ? (runtimeQuery.data?.recoveryNotice ?? null) : null;

  const worldQuery = useWorldSummaryQuery(isExiting ? null : activeWorldId);
  const world = worldQuery.data ?? null;

  const isWorldBusy = activeJobId !== null || world?.status === 'RUNNING';

  const hasUnsavedTurns =
    world !== null &&
    (world.lastManualSaveVersion === null || world.stateVersion !== world.lastManualSaveVersion);
  const hasUnsavedDrafts = world !== null && routeEditorDirty;
  const hasPendingBatches =
    world !== null && world.recentBatches.some((b) => b.status === 'PENDING');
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

  const exitGame = async (didJustSave: boolean) => {
    if (isExiting) return;
    setIsExiting(true);
    setActiveJobId(null);
    await qc.cancelQueries();

    const savedOrClean = didJustSave || !hasUnsavedProgress;

    if (deploymentMode === 'local_singleplayer') {
      try {
        await requestSystemExit();
      } catch (err) {
        setIsExiting(false);
        setExitDialogOpen(false);
        if (err instanceof ApiClientError) {
          setLastError(err.toEnvelopeError());
        } else {
          setLastError({ code: 'INTERNAL_ERROR', message: String(err) });
        }
        return;
      }

      setExitDialogOpen(false);
      setSaveLoadOpen(false);
      qc.clear();
      onEnteredExited({ savedOrClean });
      invokeDesktopWindowClose();
      return;
    }

    // Online deployment mode: never call /api/v1/system/exit; return cleanly to SetupScreen.
    setExitDialogOpen(false);
    setSaveLoadOpen(false);
    setIsExiting(false);
    setActiveWorldId(null);
    setActiveScreen('setup');
    const electronApi = (
      window as unknown as {
        readonly electronAPI?: { readonly closeWindow?: () => void };
      }
    ).electronAPI;
    electronApi?.closeWindow?.();
  };

  const navItems: readonly AppScreenId[] = ['setup', ...WORLD_SCREENS];

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100">
      <header className="border-b border-slate-800 bg-slate-900/90 px-4 py-3">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <h1 className="text-lg font-bold tracking-tight text-slate-50">{t('common:appTitle')}</h1>
            <p className="text-xs text-slate-400">{t('common:subtitle')}</p>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-xs">
            {world ? (
              <>
                <span className="font-semibold text-sky-300" data-testid="header-airline-name">
                  {world.player.name}
                </span>
                <StatusBadge
                  tone={world.status === 'READY' ? 'success' : world.status === 'RUNNING' ? 'info' : 'danger'}
                  label={t(`common:worldStatus.${world.status}`)}
                />
                <span className="rounded border border-slate-700 bg-slate-950 px-2 py-0.5 font-mono" data-testid="header-week">
                  {t('common:header.weekBadge', { week: formatWeekNumber(world.simMinute) })}
                </span>
                <span className="rounded border border-slate-700 bg-slate-950 px-2 py-0.5 font-mono" data-testid="header-version">
                  {t('common:header.versionBadge', { version: world.stateVersion })}
                </span>
                <span className="rounded border border-slate-700 bg-slate-950 px-2 py-0.5 font-semibold text-emerald-300" data-testid="header-cash">
                  {t('common:header.cashLabel')}: {formatDecimalCentsString(world.player.cashCents, currentLocale)}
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
                  className="rounded border border-sky-600/70 bg-sky-950/70 px-2.5 py-1 font-medium text-sky-200 hover:bg-sky-900/70 disabled:opacity-50"
                >
                  {t('common:header.saveLoadAction')}
                </button>
                <button
                  type="button"
                  onClick={handleRefresh}
                  className="rounded border border-slate-700 bg-slate-800 px-2.5 py-1 text-slate-200 hover:bg-slate-700"
                >
                  {t('common:header.refreshAction')}
                </button>
              </>
            ) : (
              <span className="text-slate-400">{t('common:header.noWorldActive')}</span>
            )}

            <button
              type="button"
              data-testid="header-exit-game-btn"
              disabled={isWorldBusy || isExiting}
              onClick={() => {
                setExitDialogOpen(true);
              }}
              className="rounded border border-rose-700/70 bg-rose-950/70 px-2.5 py-1 font-medium text-rose-200 hover:bg-rose-900/80 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {t('common:header.exitGameAction')}
            </button>

            <label htmlFor="language-select" className="ml-2 text-slate-300">
              {t('common:languageSelectorLabel')}
            </label>
            <select
              id="language-select"
              aria-label={t('common:languageSelectorLabel')}
              value={currentLocale}
              onChange={(event) => {
                handleLanguageChange(event.target.value as SupportedLocale);
              }}
              className="rounded border border-slate-700 bg-slate-950 px-2 py-1 text-slate-100"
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
          {navItems.map((screenId) => {
            const disabled = screenId !== 'setup' && !world;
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
                className={`rounded-lg px-3 py-1.5 text-xs font-medium transition focus:outline-none focus:ring-2 focus:ring-sky-500 ${
                  active
                    ? 'bg-sky-600 text-white'
                    : 'border border-slate-800 bg-slate-950/70 text-slate-300 hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-40'
                }`}
              >
                {t(`common:nav.${screenId}`)}
              </button>
            );
          })}
        </nav>
      </header>

      <main className="mx-auto max-w-7xl space-y-4 p-4">
        {recoveryNotice && (
          <div
            role="status"
            data-testid="recovery-notice-banner"
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-sky-600/70 bg-sky-950/60 px-3 py-2 text-xs text-sky-100"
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
              className="rounded border border-sky-500/60 px-2 py-0.5 text-xs text-sky-100 hover:bg-sky-900"
            >
              {t('common:states.dismiss')}
            </button>
          </div>
        )}

        {worldQuery.isStale && world && (
          <div
            role="status"
            data-testid="stale-data-banner"
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-700/60 bg-amber-950/40 px-3 py-2 text-xs text-amber-200"
          >
            <span>▲ {t('common:states.staleData', { version: world.stateVersion })}</span>
            <button
              type="button"
              onClick={handleRefresh}
              className="rounded border border-amber-500/60 px-2 py-0.5 text-xs font-medium text-amber-100"
            >
              {t('common:header.refreshAction')}
            </button>
          </div>
        )}

        {lastError && (
          <div
            role="alert"
            data-testid="api-error-banner"
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-rose-600/70 bg-rose-950/70 px-3 py-2 text-xs text-rose-100"
          >
            <span>
              ✕ [{lastError.code}] {translateApiError(t, lastError, currentLocale)}
            </span>
            <button
              type="button"
              onClick={() => {
                setLastError(null);
              }}
              className="rounded border border-rose-500/60 px-2 py-0.5 text-xs text-rose-100 hover:bg-rose-900"
            >
              {t('common:states.dismiss')}
            </button>
          </div>
        )}

        {activeScreen === 'setup' && (
          <SetupScreen
            locale={currentLocale}
            isExitDisabled={isWorldBusy || isExiting}
            onRequestExit={() => {
              setExitDialogOpen(true);
            }}
          />
        )}
        {activeScreen !== 'setup' && worldQuery.isLoading && (
          <p className="text-sm text-slate-400">{t('common:states.loading')}</p>
        )}
        {activeScreen !== 'setup' && world && (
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

      {exitDialogOpen && (
        <ExitGameDialog
          world={world}
          hasUnsavedTurns={hasUnsavedTurns}
          hasUnsavedDrafts={hasUnsavedDrafts}
          hasPendingBatches={hasPendingBatches}
          isExiting={isExiting}
          onCancel={() => {
            setExitDialogOpen(false);
          }}
          onConfirmExit={exitGame}
        />
      )}

      {/* Authoritative Bankruptcy Pause Dialog */}
      {world?.pausedForBankruptcy && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="bankruptcy-dialog-title"
          data-testid="bankruptcy-dialog"
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 p-4"
        >
          <div className="w-full max-w-md rounded-xl border border-rose-600/80 bg-slate-900 p-5 shadow-xl">
            <h2 id="bankruptcy-dialog-title" className="text-base font-bold text-rose-200">
              ✕ {t('common:bankruptcy.title')}
            </h2>
            <p className="mt-2 text-sm text-slate-200">
              {t('common:bankruptcy.body', { week: formatWeekNumber(world.simMinute) })}
            </p>
            <div className="mt-4 flex flex-wrap justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  setActiveWorldId(null);
                  setActiveScreen('setup');
                }}
                className="rounded-lg bg-sky-600 px-3 py-2 text-xs font-semibold text-white hover:bg-sky-500"
              >
                {t('common:bankruptcy.newWorldAction')}
              </button>
              <button
                type="button"
                onClick={() => {
                  setActiveScreen('settings');
                }}
                className="rounded-lg border border-slate-600 bg-slate-800 px-3 py-2 text-xs font-semibold text-slate-100 hover:bg-slate-700"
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
