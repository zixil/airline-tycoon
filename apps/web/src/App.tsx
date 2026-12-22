import { resolveWorldClockMode, type WorldSummaryResponse } from '@airline-tycoon/shared';
import { QueryClient, QueryClientProvider, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ApiClientError,
  queryKeys,
  requestSystemExit,
  setWorldClock,
  useAirportsQuery,
  useDefaultCatalogQuery,
  usePlanProjectionQuery,
  useRoutePairsQuery,
  useSystemRuntimeQuery,
  useWorldSummaryQuery,
} from './api/index.js';
import { AirportModal } from './components/AirportModal.js';
import {
  ExitGameDialog,
  ExitedScreen,
  type SessionLeaveDialogMode,
} from './components/ExitGameDialog.js';
import { FlightLineEditorModal } from './components/FlightLineEditorModal.js';
import { FloatingToolbar } from './components/FloatingToolbar.js';
import { GameDialog } from './components/GameDialog.js';
import { GameHUD, type HudSaveStatusBadge } from './components/GameHUD.js';
import { InGameMenuModal } from './components/InGameMenuModal.js';
import { QueuedPlansModal } from './components/QueuedPlansModal.js';
import { SaveLoadModal } from './components/SaveLoadModal.js';
import { SinglePairModal } from './components/SinglePairModal.js';
import { useAdvanceWeekController } from './hooks/useAdvanceWeekController.js';
import { useGlobalGameShortcuts } from './hooks/useKeyboardShortcuts.js';
import { useRealtimeWorldStream } from './hooks/useRealtimeWorldStream.js';
import { formatWeekNumber, translateApiError } from './i18n/format.js';
import type { SupportedLocale } from './i18n/index.js';
import { AirportMarketScreen } from './screens/AirportMarketScreen.js';
import { FleetScreen } from './screens/FleetScreen.js';
import { GlobePrototypeView } from './screens/GlobePrototypeView.js';
import { MainMenuScreen } from './screens/MainMenuScreen.js';
import { OverviewScreen } from './screens/OverviewScreen.js';
import { ReportsScreen } from './screens/ReportsScreen.js';
import { RivalsScreen } from './screens/RivalsScreen.js';
import { RouteEditorScreen } from './screens/RouteEditorScreen.js';
import { RoutesPortfolioScreen } from './screens/RoutesPortfolioScreen.js';
import { SettingsScreen } from './screens/SettingsScreen.js';
import { WorldMapScreen } from './screens/WorldMapScreen.js';
import { useAppStore, type AppScreenId } from './state/useAppStore.js';
import { useRealtimeStore } from './state/useRealtimeStore.js';
import { applyAppearanceTokensToDocument } from './theme/tokens.js';

interface ExitedState {
  readonly savedOrClean: boolean;
}

interface AppShellProps {
  readonly onEnteredExited: (state: ExitedState) => void;
}

const WORKSPACE_TITLE_KEY: Readonly<Record<Exclude<AppScreenId, 'map'>, string>> = {
  overview: 'common:nav.overview',
  airports: 'common:nav.airports',
  fleet: 'common:toolbar.fleet',
  aircraft: 'common:toolbar.aircraft',
  routes: 'common:toolbar.routes',
  schedule: 'common:toolbar.schedule',
  reports: 'common:toolbar.finance',
  rivals: 'common:toolbar.rivals',
  settings: 'common:nav.settings',
};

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
  const isSwitchingWorld = useAppStore((s) => s.isSwitchingWorld);
  const leaveWorldToMainMenu = useAppStore((s) => s.leaveWorldToMainMenu);
  const setMainMenuView = useAppStore((s) => s.setMainMenuView);
  const activeJobId = useAppStore((s) => s.activeJobId);
  const setActiveJobId = useAppStore((s) => s.setActiveJobId);
  const suspendedForMapPick = useAppStore((s) => s.suspendedForMapPick);
  const mapPickSession = useAppStore((s) => s.mapPickSession);
  const airportModalAirportId = useAppStore((s) => s.airportModalAirportId);
  const closeAirportModal = useAppStore((s) => s.closeAirportModal);
  const routePairModalTarget = useAppStore((s) => s.routePairModalTarget);
  const openRoutePairModal = useAppStore((s) => s.openRoutePairModal);
  const closeRoutePairModal = useAppStore((s) => s.closeRoutePairModal);
  const flightLineEditorTarget = useAppStore((s) => s.flightLineEditorTarget);
  const openFlightLineEditor = useAppStore((s) => s.openFlightLineEditor);
  const closeFlightLineEditor = useAppStore((s) => s.closeFlightLineEditor);
  const flightLineEditorDirty = useAppStore((s) => s.flightLineEditorDirty);
  const setSelectedAirportId = useAppStore((s) => s.setSelectedAirportId);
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

  const [hasActivatedMap, setHasActivatedMap] = useState(false);
  const [recoveryDismissed, setRecoveryDismissed] = useState(false);
  const [inGameMenuOpen, setInGameMenuOpen] = useState(false);
  const [saveLoadOpen, setSaveLoadOpen] = useState(false);
  const [queuedPlansOpen, setQueuedPlansOpen] = useState(false);
  const [leaveDialogMode, setLeaveDialogMode] = useState<SessionLeaveDialogMode | null>(null);
  const [isExiting, setIsExiting] = useState(false);
  const [prevWorldId, setPrevWorldId] = useState(activeWorldId);

  // Close any transient shell dialogs whenever the active world switches (create, import, load, or leave).
  if (prevWorldId !== activeWorldId) {
    setPrevWorldId(activeWorldId);
    setInGameMenuOpen(false);
    setSaveLoadOpen(false);
    setQueuedPlansOpen(false);
    setLeaveDialogMode(null);
    if (flightLineEditorTarget !== null) {
      closeFlightLineEditor();
    }
  }

  const isMapPickActive = suspendedForMapPick || mapPickSession !== null;
  if (!hasActivatedMap && (activeWorldId !== null || isMapPickActive)) {
    setHasActivatedMap(true);
  }

  const runtimeQuery = useSystemRuntimeQuery(!isExiting);
  const defaultCatalogQuery = useDefaultCatalogQuery();
  const deploymentMode = runtimeQuery.data?.deploymentMode ?? 'local_singleplayer';
  const recoveryNotice = !recoveryDismissed ? (runtimeQuery.data?.recoveryNotice ?? null) : null;

  const worldQuery = useWorldSummaryQuery(isExiting ? null : activeWorldId);
  const world = worldQuery.data ?? null;
  const isRealtimeWorld = Boolean(world && resolveWorldClockMode(world.settings) === 'realtime');

  useRealtimeWorldStream({
    world,
    enabled: activeWorldId !== null && !isExiting,
  });

  const planProjectionQuery = usePlanProjectionQuery(
    isExiting || isRealtimeWorld ? null : activeWorldId,
    world?.stateVersion,
    world?.planQueueRevision ?? 0,
  );
  const planProjection = planProjectionQuery.data ?? null;

  const modalNeedsAirports =
    airportModalAirportId !== null || flightLineEditorTarget !== null;
  const shellAirportsQuery = useAirportsQuery(
    modalNeedsAirports && !isExiting ? activeWorldId : null,
    world?.stateVersion,
  );
  const shellRoutePairsQuery = useRoutePairsQuery(
    airportModalAirportId !== null && !isExiting ? activeWorldId : null,
    world?.stateVersion,
    world?.planQueueRevision ?? 0,
  );

  const advanceController = useAdvanceWeekController(world);

  const pendingPlanCount =
    planProjection?.pendingPlans.length ??
    (world
      ? world.recentBatches.filter(
          (b) => b.airlineId === world.playerAirlineId && b.status === 'PENDING',
        ).length
      : 0);

  const isWorldBusy = activeJobId !== null || world?.status === 'RUNNING' || advanceController.isAdvancing;

  const hasUnsavedTurns =
    world !== null &&
    (world.lastManualSaveVersion === null || world.stateVersion !== world.lastManualSaveVersion);
  const hasUnsavedDrafts = world !== null && (routeEditorDirty || flightLineEditorDirty);
  const hasPendingBatches = world !== null && pendingPlanCount > 0;
  const hasUnsavedProgress = hasUnsavedTurns || hasUnsavedDrafts || hasPendingBatches;

  const isUpdatingData =
    (worldQuery.isFetching && worldQuery.isPlaceholderData) ||
    (planProjectionQuery.isFetching && planProjectionQuery.isPlaceholderData);

  const saveStatusBadge = useMemo<HudSaveStatusBadge | null>(() => {
    if (!world) {
      return null;
    }
    if (hasUnsavedDrafts) {
      return {
        tone: 'warning',
        label: t('common:header.saveStatusUnsaved'),
      };
    }
    if (
      !hasPendingBatches &&
      world.latestSave &&
      world.latestSave.slotKind === 'manual' &&
      world.latestSave.stateVersion === world.stateVersion
    ) {
      return {
        tone: 'success',
        label: t('common:header.saveStatusSaved', { name: world.latestSave.name }),
      };
    }
    if (
      !hasPendingBatches &&
      world.latestSave &&
      world.latestSave.slotKind === 'autosave' &&
      world.latestSave.stateVersion === world.stateVersion
    ) {
      return {
        tone: 'info',
        label: t('common:header.saveStatusAutosaved', {
          week: formatWeekNumber(world.latestSave.simMinute),
        }),
      };
    }
    return null;
  }, [hasPendingBatches, hasUnsavedDrafts, t, world]);

  const isWorkspaceOpen = activeScreen !== 'map';
  const hasSystemModalOpen =
    inGameMenuOpen ||
    saveLoadOpen ||
    leaveDialogMode !== null ||
    Boolean(world?.pausedForBankruptcy);
  const hasOpenModal =
    !isMapPickActive &&
    (hasSystemModalOpen ||
      queuedPlansOpen ||
      airportModalAirportId !== null ||
      routePairModalTarget !== null ||
      flightLineEditorTarget !== null);

  // Auto-pause active `'realtime'` worlds whenever opening a system/destructive dialog (`ADR 0015 §2.1`).
  useEffect(() => {
    if (!hasSystemModalOpen || !world || !isRealtimeWorld || isExiting) {
      return;
    }
    const rt = useRealtimeStore.getState();
    const currentlyUnpaused =
      (rt.worldId === world.worldId && !rt.paused) ||
      (rt.worldId !== world.worldId && world.clock?.paused === false);
    if (!currentlyUnpaused) {
      return;
    }
    void setWorldClock(world.worldId, { paused: true })
      .then((res) => {
        useRealtimeStore.getState().applyClockResponse(res);
        qc.setQueryData<WorldSummaryResponse>(queryKeys.worldSummary(world.worldId), (prev) =>
          prev
            ? {
                ...prev,
                simMinute: res.simMinute,
                stateVersion: Math.max(prev.stateVersion, res.stateVersion),
                clock: {
                  paused: res.paused,
                  speed: res.speed,
                  simMinute: res.simMinute,
                  stateVersion: Math.max(prev.stateVersion, res.stateVersion),
                },
              }
            : prev,
        );
      })
      .catch(() => {
        // Ignore transient network errors; server shutdown/save routes also pause safely.
      });
  }, [hasSystemModalOpen, isExiting, isRealtimeWorld, qc, world]);

  const handleToggleRealtimePause = useCallback(() => {
    if (!world || !isRealtimeWorld || world.pausedForBankruptcy || isExiting || isSwitchingWorld) {
      return;
    }
    const rt = useRealtimeStore.getState();
    const isPaused = rt.worldId === world.worldId ? rt.paused : (world.clock?.paused ?? true);
    const resumeSpeed =
      rt.worldId === world.worldId ? rt.lastActiveSpeed : (world.clock?.speed ?? 1);
    const payload = isPaused ? { paused: false, speed: resumeSpeed } : { paused: true };
    void setWorldClock(world.worldId, payload)
      .then((res) => {
        useRealtimeStore.getState().applyClockResponse(res);
        if (res.paused) {
          qc.setQueryData<WorldSummaryResponse>(queryKeys.worldSummary(world.worldId), (prev) =>
            prev
              ? {
                  ...prev,
                  simMinute: res.simMinute,
                  stateVersion: Math.max(prev.stateVersion, res.stateVersion),
                  clock: {
                    paused: res.paused,
                    speed: res.speed,
                    simMinute: res.simMinute,
                    stateVersion: Math.max(prev.stateVersion, res.stateVersion),
                  },
                }
              : prev,
          );
        }
      })
      .catch((err: unknown) => {
        if (err instanceof ApiClientError) {
          setLastError(err.toEnvelopeError());
        } else {
          setLastError({ code: 'INTERNAL_ERROR', message: String(err) });
        }
      });
  }, [isExiting, isRealtimeWorld, isSwitchingWorld, qc, setLastError, world]);

  const handleBackToMap = useCallback(() => {
    setActiveScreen('map');
  }, [setActiveScreen]);

  useGlobalGameShortcuts({
    enabled: activeWorldId !== null && !isExiting && !isSwitchingWorld && !isMapPickActive,
    hasOpenModal,
    hasSystemModalOpen,
    isRealtimeWorld,
    activeScreen,
    onBackToMap: handleBackToMap,
    onToggleRealtimePause: handleToggleRealtimePause,
  });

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
      if (world && isRealtimeWorld) {
        await setWorldClock(world.worldId, { paused: true }).catch(() => {});
      }
      setLeaveDialogMode(null);
      setInGameMenuOpen(false);
      setSaveLoadOpen(false);
      setQueuedPlansOpen(false);
      useRealtimeStore.getState().clearWorld();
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
      setQueuedPlansOpen(false);
      qc.clear();
      onEnteredExited({ savedOrClean });
      invokeDesktopWindowClose();
      return;
    }

    // Online deployment mode: never call /api/v1/system/exit; return cleanly to Main Menu.
    setLeaveDialogMode(null);
    setInGameMenuOpen(false);
    setSaveLoadOpen(false);
    setQueuedPlansOpen(false);
    setIsExiting(false);
    leaveWorldToMainMenu();
  };

  const renderNotifications = () => (
    <>
      {recoveryNotice && (
        <div
          role="status"
          data-testid="recovery-notice-banner"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--accent-border)] bg-[var(--accent-soft)] px-3 py-2 text-xs text-[var(--text-primary)] shadow-lg"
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
          className="flex flex-wrap items-center justify-between gap-2 rounded-[5px] border border-[#DF7474]/65 bg-[#2A1919] px-3 py-2 text-xs text-[#F7C6C6] shadow-lg"
        >
          <span>
            ✕ [{lastError.code}] {translateApiError(t, lastError, currentLocale)}
          </span>
          <button
            type="button"
            onClick={() => {
              setLastError(null);
            }}
            className="rounded-[4px] border border-[#DF7474]/60 px-2 py-0.5 text-xs text-[#F7C6C6] hover:bg-[#DF7474]/25"
          >
            {t('common:states.dismiss')}
          </button>
        </div>
      )}
    </>
  );

  const isMapInert =
    activeWorldId === null
      ? !isMapPickActive
      : !isMapPickActive && (isWorkspaceOpen || hasOpenModal);
  const isMapSuspended =
    activeWorldId === null
      ? !isMapPickActive
      : !isMapPickActive && isWorkspaceOpen;
  const isMapDimmed =
    activeWorldId !== null && !isMapPickActive && hasOpenModal && !isWorkspaceOpen;
  const hasNotifications = recoveryNotice !== null || lastError !== null;

  return (
    <div
      className={
        activeWorldId === null && !isMapPickActive
          ? 'relative min-h-screen bg-[var(--bg-workspace)] text-[var(--text-primary)]'
          : 'relative h-[100dvh] w-[100vw] overflow-hidden bg-[var(--bg-workspace)] text-[var(--text-primary)]'
      }
      data-testid={activeWorldId !== null ? 'gameplay-shell' : 'preworld-shell'}
    >
      {/* Single Shared Persistent Edge-to-Edge WorldMapCanvas Layer (Setup + Gameplay; never remounted) */}
      {hasActivatedMap && (
        <div
          data-testid="persistent-map-layer"
          inert={isMapInert}
          aria-hidden={isMapInert ? 'true' : undefined}
          className="fixed inset-0 z-0 h-[100dvh] w-[100vw]"
        >
          {activeWorldId === null || world ? (
            <WorldMapScreen
              world={activeWorldId === null ? null : world}
              preWorldAirports={defaultCatalogQuery.data?.airports ?? []}
              locale={currentLocale}
              suspended={isMapSuspended}
              dimmed={isMapDimmed}
            />
          ) : (
            <div className="flex h-full w-full items-center justify-center bg-[var(--bg-workspace)] text-sm text-[var(--text-secondary)]">
              {t('common:states.loading')}
            </div>
          )}
        </div>
      )}

      {/* Dedicated Main Menu / Setup outside gameplay shell whenever no world is active (UI_DESIGN_v0.2.2 §4.1) */}
      {activeWorldId === null ? (
        <>
          <div
            data-testid="main-menu-layer"
            inert={leaveDialogMode !== null || isMapPickActive}
            aria-hidden={leaveDialogMode !== null || isMapPickActive ? 'true' : undefined}
            className={`relative z-10 min-h-screen bg-[var(--bg-workspace)] ${
              isMapPickActive ? 'pointer-events-none invisible opacity-0' : ''
            }`}
          >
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
          </div>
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
        </>
      ) : (
        <>
          {/* Interactive Shell Layer (inert + hidden without unmounting during Map-Pick so drafts & scroll survive) */}
          <div
            data-testid="gameplay-chrome-layer"
            inert={hasOpenModal || isMapPickActive}
            aria-hidden={hasOpenModal || isMapPickActive ? 'true' : undefined}
            className={`relative z-10 flex h-full w-full flex-col ${
              isMapPickActive
                ? 'pointer-events-none invisible opacity-0'
                : isWorkspaceOpen
                  ? 'pointer-events-auto bg-[var(--bg-workspace)]'
                  : 'pointer-events-none'
            }`}
          >
        {world && (
          <GameHUD
            world={world}
            planProjection={planProjection}
            locale={currentLocale}
            activeScreen={activeScreen}
            advanceController={advanceController}
            saveStatusBadge={saveStatusBadge}
            isUpdatingData={isUpdatingData}
            isSwitchingWorld={isSwitchingWorld}
            isExiting={isExiting}
            onOpenQueuedPlans={() => {
              setQueuedPlansOpen(true);
            }}
            onOpenSaveLoad={() => {
              setSaveLoadOpen(true);
            }}
            onOpenScreen={(screen) => {
              setActiveScreen(screen);
            }}
          />
        )}

        {/* Middle viewport slot: transparent passthrough on Map, opaque scrollable workspace overlay otherwise */}
        {!isWorkspaceOpen ? (
          <div className="pointer-events-none relative min-h-0 flex-1">
            {hasNotifications && (
              <div className="pointer-events-auto absolute left-1/2 top-3 z-30 w-full max-w-2xl -translate-x-1/2 space-y-2 px-3">
                {renderNotifications()}
              </div>
            )}
          </div>
        ) : (
          world && (
            <div
              data-testid="workspace-overlay"
              className="pointer-events-auto flex min-h-0 flex-1 flex-col bg-[var(--bg-workspace)]"
            >
              <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]/80 px-4 py-2">
                <div className="flex items-center gap-3">
                  <button
                    type="button"
                    data-testid="workspace-back-to-map-btn"
                    disabled={isExiting || isSwitchingWorld}
                    onClick={handleBackToMap}
                    className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-3 py-1 text-xs font-semibold text-[var(--text-primary)] transition hover:bg-[var(--bg-surface-hover)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-focus)] disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <span aria-hidden="true">←</span>
                    <span>{t('common:workspace.backToMap')}</span>
                  </button>
                  <h1
                    data-testid="workspace-title"
                    className="text-sm font-semibold text-[var(--text-primary)]"
                  >
                    {t(WORKSPACE_TITLE_KEY[activeScreen])}
                  </h1>
                </div>

                <div className="flex items-center gap-2 text-xs">
                  <button
                    type="button"
                    data-testid="workspace-save-load-btn"
                    disabled={isExiting || isSwitchingWorld}
                    onClick={() => {
                      setSaveLoadOpen(true);
                    }}
                    className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-2.5 py-1 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)] disabled:opacity-50 xl:hidden"
                  >
                    {t('common:header.saveLoadAction')}
                  </button>
                  <button
                    type="button"
                    data-testid="workspace-refresh-btn"
                    disabled={isExiting || isSwitchingWorld}
                    onClick={handleRefresh}
                    className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-2.5 py-1 text-xs text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)] disabled:opacity-50"
                  >
                    {t('common:header.refreshAction')}
                  </button>
                </div>
              </div>

              <main
                data-testid="workspace-scroll-body"
                className="min-h-0 flex-1 overflow-y-auto"
                style={{ padding: 'var(--shell-pad)' }}
              >
                <div className="w-full space-y-4 pb-24">
                  {renderNotifications()}

                  {activeScreen === 'overview' && (
                    <OverviewScreen
                      world={world}
                      planProjection={planProjection}
                      locale={currentLocale}
                      onOpenQueuedPlans={() => {
                        setQueuedPlansOpen(true);
                      }}
                    />
                  )}
                  {activeScreen === 'airports' && (
                    <AirportMarketScreen world={world} locale={currentLocale} />
                  )}
                  {activeScreen === 'fleet' && (
                    <FleetScreen
                      world={world}
                      locale={currentLocale}
                      mode="fleet"
                      onOpenQueuedPlans={() => {
                        setQueuedPlansOpen(true);
                      }}
                    />
                  )}
                  {activeScreen === 'aircraft' && (
                    <FleetScreen
                      world={world}
                      locale={currentLocale}
                      mode="aircraft"
                      onOpenQueuedPlans={() => {
                        setQueuedPlansOpen(true);
                      }}
                    />
                  )}
                  {activeScreen === 'routes' && (
                    <RoutesPortfolioScreen
                      world={world}
                      locale={currentLocale}
                      onOpenQueuedPlans={() => {
                        setQueuedPlansOpen(true);
                      }}
                    />
                  )}
                  {activeScreen === 'schedule' && (
                    <RouteEditorScreen world={world} locale={currentLocale} />
                  )}
                  {activeScreen === 'reports' && (
                    <ReportsScreen world={world} locale={currentLocale} />
                  )}
                  {activeScreen === 'rivals' && (
                    <RivalsScreen world={world} locale={currentLocale} />
                  )}
                  {activeScreen === 'settings' && (
                    <SettingsScreen
                      world={world}
                      locale={currentLocale}
                      onChangeLocale={handleLanguageChange}
                    />
                  )}
                </div>
              </main>
            </div>
          )
        )}

        {world && (
          <FloatingToolbar
            activeScreen={activeScreen}
            isExiting={isExiting}
            isSwitchingWorld={isSwitchingWorld}
            onOpenMenu={() => {
              setInGameMenuOpen(true);
            }}
            onSelectScreen={(screen) => {
              setActiveScreen(screen);
            }}
          />
        )}
      </div>

      {/* Accessible Modal Stack (outside inert background layer) */}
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
              if (isRealtimeWorld) {
                void setWorldClock(world.worldId, { paused: true }).catch(() => {});
              }
              useRealtimeStore.getState().clearWorld();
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

      {queuedPlansOpen && world && (
        <QueuedPlansModal
          open={queuedPlansOpen}
          world={world}
          planProjection={planProjection}
          isLoadingProjection={planProjectionQuery.isLoading}
          locale={currentLocale}
          isWorldBusy={isWorldBusy}
          onClose={() => {
            setQueuedPlansOpen(false);
          }}
          onJumpToWorkspace={(screen) => {
            setActiveScreen(screen);
          }}
        />
      )}

      {airportModalAirportId !== null && world && (
        <AirportModal
          open
          airportId={airportModalAirportId}
          world={world}
          airports={shellAirportsQuery.data?.airports ?? []}
          routePairs={shellRoutePairsQuery.data?.pairs ?? []}
          locale={currentLocale}
          onClose={closeAirportModal}
          onOpenPair={(a, b) => {
            openRoutePairModal(a, b);
          }}
          onCreateService={(originId) => {
            openFlightLineEditor({ initialBaseId: originId, initialStep: 1 });
          }}
          onCompareInMarket={(airportId) => {
            setSelectedAirportId(airportId);
            closeAirportModal();
            setActiveScreen('airports');
          }}
        />
      )}

      {routePairModalTarget !== null && world && (
        <SinglePairModal
          open
          airportAId={routePairModalTarget.airportAId}
          airportBId={routePairModalTarget.airportBId}
          {...(routePairModalTarget.initialTab !== undefined
            ? { initialTab: routePairModalTarget.initialTab }
            : {})}
          world={world}
          locale={currentLocale}
          onClose={closeRoutePairModal}
          onOpenCreateService={(originId, destinationId) => {
            openFlightLineEditor({
              initialBaseId: originId,
              initialDestinationId: destinationId,
              initialStep: 1,
            });
          }}
          onOpenInSchedule={(originId, destinationId, options) => {
            const firstSvcId = options?.preferredServiceIds?.[0] ?? null;
            openFlightLineEditor({
              initialServiceId: firstSvcId,
              initialBaseId: originId,
              initialDestinationId: destinationId,
              initialStep: firstSvcId ? 1 : 1,
            });
          }}
        />
      )}

      {flightLineEditorTarget !== null && world && (
        <FlightLineEditorModal
          open
          target={flightLineEditorTarget}
          world={world}
          airports={shellAirportsQuery.data?.airports ?? []}
          locale={currentLocale}
          suspendedForMapPick={isMapPickActive}
          onClose={closeFlightLineEditor}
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

          {world?.pausedForBankruptcy && (
            <GameDialog
              open
              suspendedForMapPick={isMapPickActive}
              titleId="bankruptcy-dialog-title"
              testId="bankruptcy-dialog"
              maxWidthClass="max-w-md"
              borderClass="border-[#DF7474]/70"
              dismissible={false}
            >
              <div className="p-5">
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
            </GameDialog>
          )}
        </>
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
