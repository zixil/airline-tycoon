import { useTranslation } from 'react-i18next';
import type { TimeDisplayFormat } from '../i18n/format.js';
import { SUPPORTED_LOCALES, type SupportedLocale } from '../i18n/index.js';
import { useAppStore } from '../state/useAppStore.js';
import { ACCENT_PRESETS, type UiDensityMode } from '../theme/tokens.js';
import { PanelCard } from './UiPrimitives.js';

export interface AppearanceControlsProps {
  readonly locale: SupportedLocale;
  readonly onChangeLocale: (next: SupportedLocale) => void;
}

export function AppearanceControls({ locale, onChangeLocale }: AppearanceControlsProps) {
  const { t } = useTranslation('common');
  const accentPreset = useAppStore((s) => s.accentPreset);
  const customAccentHex = useAppStore((s) => s.customAccentHex);
  const density = useAppStore((s) => s.density);
  const timeFormat = useAppStore((s) => s.timeFormat);
  const setAccentPreset = useAppStore((s) => s.setAccentPreset);
  const setCustomAccentHex = useAppStore((s) => s.setCustomAccentHex);
  const setDensity = useAppStore((s) => s.setDensity);
  const setTimeFormat = useAppStore((s) => s.setTimeFormat);
  const resetAppearancePreferences = useAppStore((s) => s.resetAppearancePreferences);

  return (
    <PanelCard title={t('appearance.sectionTitle')} testId="appearance-controls-panel">
      <div className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-3">
          <div>
            <label
              htmlFor="settings-language-select"
              className="block text-xs font-medium text-[var(--text-secondary)]"
            >
              {t('languageSelectorLabel')}
            </label>
            <select
              id="settings-language-select"
              data-testid="settings-language-select"
              value={locale}
              onChange={(e) => {
                onChangeLocale(e.target.value as SupportedLocale);
              }}
              className="mt-1 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-3 py-2 text-sm text-[var(--text-primary)] focus:outline-none"
            >
              {SUPPORTED_LOCALES.map((loc) => (
                <option key={loc} value={loc}>
                  {t(`languages.${loc}`)}
                </option>
              ))}
            </select>
          </div>

          <div>
            <span className="block text-xs font-medium text-[var(--text-secondary)]">
              {t('appearance.densityLabel')}
            </span>
            <div
              role="group"
              aria-label={t('appearance.densityLabel')}
              className="mt-1 grid grid-cols-2 gap-1.5"
            >
              {(['comfortable', 'compact'] as const satisfies readonly UiDensityMode[]).map(
                (mode) => {
                  const active = density === mode;
                  return (
                    <button
                      key={mode}
                      type="button"
                      data-testid={`appearance-density-${mode}`}
                      aria-pressed={active}
                      onClick={() => {
                        setDensity(mode);
                      }}
                      className={`rounded-lg border px-3 py-2 text-xs font-semibold transition ${
                        active
                          ? 'at-accent-btn border-transparent'
                          : 'border-[var(--border-subtle)] bg-[var(--bg-workspace)] text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)]'
                      }`}
                    >
                      {t(`appearance.densities.${mode}`)}
                    </button>
                  );
                },
              )}
            </div>
          </div>

          <div>
            <span className="block text-xs font-medium text-[var(--text-secondary)]">
              {t('appearance.timeFormatLabel')}
            </span>
            <div
              role="group"
              aria-label={t('appearance.timeFormatLabel')}
              className="mt-1 grid grid-cols-2 gap-1.5"
            >
              {(['24h', '12h'] as const satisfies readonly TimeDisplayFormat[]).map((mode) => {
                const active = timeFormat === mode;
                return (
                  <button
                    key={mode}
                    type="button"
                    data-testid={`appearance-time-format-${mode}`}
                    aria-pressed={active}
                    onClick={() => {
                      setTimeFormat(mode);
                    }}
                    className={`rounded-lg border px-2.5 py-2 text-xs font-semibold transition ${
                      active
                        ? 'at-accent-btn border-transparent'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-workspace)] text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)]'
                    }`}
                  >
                    {t(`appearance.timeFormats.${mode}`)}
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        <div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-medium text-[var(--text-secondary)]">
              {t('appearance.accentLabel')}
            </span>
            <span className="text-xs text-[var(--text-secondary)]">
              {t('appearance.themeGraphiteBadge')}
            </span>
          </div>

          <div
            role="group"
            aria-label={t('appearance.accentLabel')}
            className="mt-2 flex flex-wrap gap-2"
          >
            {ACCENT_PRESETS.map((preset) => {
              const active = accentPreset === preset.id;
              return (
                <button
                  key={preset.id}
                  type="button"
                  data-testid={`appearance-accent-${preset.id}`}
                  aria-pressed={active}
                  onClick={() => {
                    setAccentPreset(preset.id);
                  }}
                  className={`inline-flex items-center gap-2 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition ${
                    active
                      ? 'border-[var(--accent)] bg-[var(--bg-surface-hover)] text-[var(--text-primary)] ring-1 ring-[var(--accent)]'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-workspace)] text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <span
                    aria-hidden="true"
                    className="h-3.5 w-3.5 rounded-full border border-black/30"
                    style={{ backgroundColor: preset.hex }}
                  />
                  <span>{t(`appearance.accents.${preset.id}`)}</span>
                </button>
              );
            })}
          </div>

          <div className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-3 py-2">
            <label
              htmlFor="appearance-custom-accent-input"
              className="flex cursor-pointer items-center gap-2.5 text-xs text-[var(--text-primary)]"
            >
              <input
                id="appearance-custom-accent-input"
                data-testid="appearance-custom-accent-input"
                type="color"
                value={customAccentHex}
                onChange={(e) => {
                  setCustomAccentHex(e.target.value);
                }}
                className="h-6 w-8 cursor-pointer rounded border border-[var(--border-subtle)] bg-transparent p-0"
              />
              <span className="font-medium">{t('appearance.customAccentLabel')}</span>
              <span className="font-mono text-[var(--text-secondary)]">{customAccentHex}</span>
            </label>

            <button
              type="button"
              data-testid="appearance-reset-btn"
              onClick={resetAppearancePreferences}
              className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-2.5 py-1 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)]"
            >
              {t('appearance.resetAction')}
            </button>
          </div>
        </div>

        {/* Live Density & Surface Preview */}
        <div
          data-testid="appearance-density-preview"
          className="rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2.5 text-xs"
        >
          <div className="mb-1.5 flex items-center justify-between text-[11px] text-[var(--text-secondary)]">
            <span className="font-medium">{t('appearance.densityPreviewTitle')}</span>
            <span className="font-mono text-[var(--accent)]">
              {t('appearance.densityPreviewActive', {
                density: t(`appearance.densities.${density}`),
              })}
            </span>
          </div>
          <div className="divide-y divide-[var(--border-subtle)]/60 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] font-mono text-[11px]">
            <div
              className={`flex items-center justify-between px-2.5 ${
                density === 'compact' ? 'py-1.5' : 'py-2.5'
              }`}
            >
              <span className="text-[var(--text-primary)]">{t('appearance.densityPreviewRowA')}</span>
              <span className="text-[var(--status-positive)] tabular-nums">+$14,250.00</span>
            </div>
            <div
              className={`flex items-center justify-between px-2.5 ${
                density === 'compact' ? 'py-1.5' : 'py-2.5'
              }`}
            >
              <span className="text-[var(--text-secondary)]">{t('appearance.densityPreviewRowB')}</span>
              <span className="rounded-[3px] bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--accent)]">
                {t('appearance.themeGraphiteBadge')}
              </span>
            </div>
          </div>
        </div>

        <p className="text-xs text-[var(--text-secondary)]">{t('settings.languageHint')}</p>
      </div>
    </PanelCard>
  );
}
