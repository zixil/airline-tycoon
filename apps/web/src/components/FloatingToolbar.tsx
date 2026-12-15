import { useTranslation } from 'react-i18next';
import type { AppScreenId } from '../state/useAppStore.js';

export interface FloatingToolbarProps {
  readonly activeScreen: AppScreenId;
  readonly isExiting: boolean;
  readonly isSwitchingWorld?: boolean;
  readonly onOpenMenu: () => void;
  readonly onSelectScreen: (screen: AppScreenId) => void;
}

interface ToolbarItem {
  readonly screen: AppScreenId;
  readonly labelKey: string;
  readonly testId: string;
  readonly iconPath: string;
}

const TOOLBAR_ITEMS: readonly ToolbarItem[] = [
  {
    screen: 'overview',
    labelKey: 'toolbar.overview',
    testId: 'nav-overview',
    iconPath: 'M3 13h8V3H3v10zm0 8h8v-6H3v6zm10 0h8V11h-8v10zm0-18v6h8V3h-8z',
  },
  {
    screen: 'routes',
    labelKey: 'toolbar.routes',
    testId: 'nav-routes',
    iconPath: 'M4 17l5-5 4 4 7-9M16 7h4v4',
  },
  {
    screen: 'fleet',
    labelKey: 'toolbar.fleet',
    testId: 'nav-fleet',
    iconPath: 'M21 16v-2l-8-5V3.5a1.5 1.5 0 00-3 0V9l-8 5v2l8-2.5V19l-2 1.5V22l3.5-1 3.5 1v-1.5L13 19v-5.5l8 2.5z',
  },
  {
    screen: 'aircraft',
    labelKey: 'toolbar.aircraft',
    testId: 'nav-aircraft',
    iconPath: 'M4 7h16M4 12h16M4 17h10',
  },
  {
    screen: 'schedule',
    labelKey: 'toolbar.schedule',
    testId: 'nav-schedule',
    iconPath: 'M8 2v3M16 2v3M3 9h18M5 5h14a2 2 0 012 2v12a2 2 0 01-2 2H5a2 2 0 01-2-2V7a2 2 0 012-2z',
  },
  {
    screen: 'airports',
    labelKey: 'toolbar.airports',
    testId: 'nav-airports',
    iconPath: 'M12 2C8.13 2 5 5.13 5 9c0 5.25 7 13 7 13s7-7.75 7-13c0-3.87-3.13-7-7-7zm0 9.5a2.5 2.5 0 110-5 2.5 2.5 0 010 5z',
  },
  {
    screen: 'reports',
    labelKey: 'toolbar.finance',
    testId: 'nav-reports',
    iconPath: 'M4 19h16M7 15v-4M12 15V7M17 15v-6',
  },
  {
    screen: 'rivals',
    labelKey: 'toolbar.rivals',
    testId: 'nav-rivals',
    iconPath: 'M16 11c1.66 0 2.99-1.34 2.99-3S17.66 5 16 5s-3 1.34-3 3 1.34 3 3 3zm-8 0c1.66 0 2.99-1.34 2.99-3S9.66 5 8 5 5 6.34 5 8s1.34 3 3 3zm0 2c-2.33 0-7 1.17-7 3.5V19h14v-2.5c0-2.33-4.67-3.5-7-3.5z',
  },
];

export function FloatingToolbar({
  activeScreen,
  isExiting,
  isSwitchingWorld = false,
  onOpenMenu,
  onSelectScreen,
}: FloatingToolbarProps) {
  const { t } = useTranslation('common');
  const isFloatingOnMap = activeScreen === 'map';
  const isDisabled = isExiting || isSwitchingWorld;

  return (
    <nav
      aria-label={t('nav.ariaLabel')}
      data-testid="floating-toolbar"
      className={
        isFloatingOnMap
          ? 'pointer-events-none flex shrink-0 justify-center px-3 pb-3'
          : 'pointer-events-auto shrink-0 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2'
      }
    >
      <div
        className={
          isFloatingOnMap
            ? 'pointer-events-auto flex max-w-full flex-wrap items-center justify-center gap-1.5 rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-surface)]/95 px-2.5 py-1.5 shadow-2xl'
            : 'mx-auto flex max-w-full flex-wrap items-center justify-center gap-1.5'
        }
      >
        <button
          type="button"
          data-testid="header-ingame-menu-btn"
          disabled={isDisabled}
          onClick={onOpenMenu}
          className="inline-flex items-center gap-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-2.5 py-1.5 text-xs font-semibold text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-focus)] disabled:cursor-not-allowed disabled:opacity-50"
        >
          <svg aria-hidden="true" viewBox="0 0 24 24" className="h-3.5 w-3.5 fill-none stroke-current" strokeWidth="2">
            <path d="M4 6h16M4 12h16M4 18h16" strokeLinecap="round" />
          </svg>
          <span>{t('inGameMenu.buttonLabel')}</span>
        </button>

        <span aria-hidden="true" className="mx-0.5 h-5 w-px bg-[var(--border-subtle)]" />

        {TOOLBAR_ITEMS.map((item) => {
          const active = activeScreen === item.screen;
          return (
            <button
              key={item.screen}
              type="button"
              data-testid={item.testId}
              aria-current={active ? 'page' : undefined}
              disabled={isDisabled}
              onClick={() => {
                onSelectScreen(item.screen);
              }}
              className={`inline-flex items-center gap-1.5 rounded-[4px] px-2.5 py-1.5 text-xs font-medium focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-focus)] disabled:cursor-not-allowed disabled:opacity-50 ${
                active
                  ? 'at-accent-btn font-semibold'
                  : 'border border-transparent bg-transparent text-[var(--text-secondary)] hover:border-[var(--border-subtle)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]'
              }`}
            >
              <svg
                aria-hidden="true"
                viewBox="0 0 24 24"
                className="h-3.5 w-3.5 shrink-0 fill-none stroke-current"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d={item.iconPath} />
              </svg>
              <span>{t(item.labelKey)}</span>
            </button>
          );
        })}
      </div>
    </nav>
  );
}
