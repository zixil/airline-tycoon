import type { DeploymentMode, WorldSummaryResponse } from '@airline-tycoon/shared';
import { useTranslation } from 'react-i18next';
import { formatWeekNumber } from '../i18n/format.js';

export interface InGameMenuModalProps {
  readonly world: WorldSummaryResponse;
  readonly deploymentMode: DeploymentMode;
  readonly isWorldBusy: boolean;
  readonly isExiting: boolean;
  readonly onResume: () => void;
  readonly onOpenSaveLoad: () => void;
  readonly onOpenSettings: () => void;
  readonly onExitToMainMenu: () => void;
  readonly onExitToDesktop: () => void;
}

export function InGameMenuModal({
  world,
  deploymentMode,
  isWorldBusy,
  isExiting,
  onResume,
  onOpenSaveLoad,
  onOpenSettings,
  onExitToMainMenu,
  onExitToDesktop,
}: InGameMenuModalProps) {
  const { t } = useTranslation('common');
  const week = formatWeekNumber(world.simMinute);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="ingame-menu-title"
      data-testid="ingame-menu-dialog"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
    >
      <div className="w-full max-w-sm rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] p-5 shadow-2xl">
        <div className="border-b border-[var(--border-subtle)] pb-3">
          <h2 id="ingame-menu-title" className="text-base font-bold text-[var(--text-primary)]">
            {t('inGameMenu.title')}
          </h2>
          <p className="mt-0.5 text-xs text-[var(--text-secondary)] tabular-nums">
            {world.player.name} · {t('header.weekBadge', { week })}
          </p>
        </div>

        <div className="mt-4 flex flex-col gap-2">
          <button
            type="button"
            data-testid="ingame-menu-resume-btn"
            onClick={onResume}
            className="at-accent-btn w-full rounded-lg px-4 py-2.5 text-left text-sm font-semibold transition"
          >
            {t('inGameMenu.resumeAction')}
          </button>

          <button
            type="button"
            data-testid="ingame-menu-save-btn"
            disabled={isWorldBusy || isExiting}
            onClick={onOpenSaveLoad}
            className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-2 text-left text-sm font-medium text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)] disabled:cursor-not-allowed disabled:opacity-50"
          >
            {t('inGameMenu.saveAction')}
          </button>

          <button
            type="button"
            data-testid="ingame-menu-load-btn"
            disabled={isWorldBusy || isExiting}
            onClick={onOpenSaveLoad}
            className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-2 text-left text-sm font-medium text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)] disabled:cursor-not-allowed disabled:opacity-50"
          >
            {t('inGameMenu.loadAction')}
          </button>

          <button
            type="button"
            data-testid="ingame-menu-settings-btn"
            disabled={isExiting}
            onClick={onOpenSettings}
            className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-2 text-left text-sm font-medium text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)] disabled:opacity-50"
          >
            {t('inGameMenu.settingsAction')}
          </button>

          <button
            type="button"
            data-testid="ingame-menu-portability-btn"
            disabled={isExiting}
            onClick={onOpenSettings}
            className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-2 text-left text-sm font-medium text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)] disabled:opacity-50"
          >
            {t('inGameMenu.exportImportAction')}
          </button>

          <hr className="my-1 border-[var(--border-subtle)]" />

          <button
            type="button"
            data-testid="ingame-menu-exit-main-btn"
            disabled={isWorldBusy || isExiting}
            onClick={onExitToMainMenu}
            className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-2 text-left text-sm font-medium text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)] disabled:cursor-not-allowed disabled:opacity-50"
          >
            {t('inGameMenu.exitToMainMenuAction')}
          </button>

          {deploymentMode === 'local_singleplayer' && (
            <button
              type="button"
              data-testid="ingame-menu-exit-desktop-btn"
              disabled={isWorldBusy || isExiting}
              onClick={onExitToDesktop}
              className="w-full rounded-lg border border-[#DF7474]/50 bg-[#DF7474]/15 px-4 py-2 text-left text-sm font-medium text-[#F2B5B5] hover:bg-[#DF7474]/25 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {t('inGameMenu.exitToDesktopAction')}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
