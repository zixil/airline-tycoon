import {
  asAirportId,
  asUtcOffsetMinutes,
  type Difficulty,
} from '@airline-tycoon/shared';
import { useMemo, useState, type SyntheticEvent } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ApiClientError,
  useCreateWorldMutation,
  useDefaultCatalogQuery,
} from '../api/index.js';
import { PanelCard } from '../components/UiPrimitives.js';
import { formatFixedUtcOffset } from '../i18n/format.js';
import type { SupportedLocale } from '../i18n/index.js';
import { useAppStore } from '../state/useAppStore.js';
import { ACCENT_PRESETS } from '../theme/tokens.js';

export interface SetupScreenProps {
  readonly locale: SupportedLocale;
  readonly onBackToMenu?: () => void;
}

export function SetupScreen({ onBackToMenu }: SetupScreenProps) {
  const { t } = useTranslation('common');
  const setupDraft = useAppStore((s) => s.setupDraft);
  const patchSetupDraft = useAppStore((s) => s.patchSetupDraft);
  const resetForNewWorld = useAppStore((s) => s.resetForNewWorld);
  const setLastError = useAppStore((s) => s.setLastError);
  const accentPreset = useAppStore((s) => s.accentPreset);
  const setAccentPreset = useAppStore((s) => s.setAccentPreset);

  const [airportSearch, setAirportSearch] = useState('');

  const catalogQuery = useDefaultCatalogQuery();
  const createWorldMutation = useCreateWorldMutation();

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
        ap.icaoCode.toLowerCase().includes(q) ||
        ap.name.toLowerCase().includes(q) ||
        ap.city.toLowerCase().includes(q) ||
        ap.country.toLowerCase().includes(q) ||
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

  return (
    <div className="mx-auto max-w-2xl" data-testid="setup-screen">
      <PanelCard
        title={t('setup.createSection')}
        actions={
          onBackToMenu ? (
            <button
              type="button"
              data-testid="setup-back-to-menu-btn"
              onClick={onBackToMenu}
              className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)]"
            >
              {t('mainMenu.backToMenuAction')}
            </button>
          ) : undefined
        }
      >
        <form
          onSubmit={(e) => {
            void handleCreateSubmit(e);
          }}
          className="space-y-3.5"
        >
          <div>
            <label
              htmlFor="setup-airline-name"
              className="block text-xs font-medium text-[var(--text-secondary)]"
            >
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
              className="mt-1 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-3 py-2 text-sm text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
            />
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label
                htmlFor="setup-world-name"
                className="block text-xs font-medium text-[var(--text-secondary)]"
              >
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
                className="mt-1 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-3 py-2 text-sm text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
              />
            </div>

            <div>
              <label
                htmlFor="setup-seed"
                className="block text-xs font-medium text-[var(--text-secondary)]"
              >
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
                className="mt-1 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-3 py-2 text-sm text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
              />
            </div>
          </div>

          <div>
            <label
              htmlFor="setup-airport-search"
              className="block text-xs font-medium text-[var(--text-secondary)]"
            >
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
              className="mt-1 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-3 py-2 text-sm text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
            />
          </div>

          <div>
            <label
              htmlFor="setup-home-airport"
              className="block text-xs font-medium text-[var(--text-secondary)]"
            >
              {t('setup.homeAirportLabel')}
            </label>
            <select
              id="setup-home-airport"
              data-testid="setup-home-airport"
              value={effectiveHomeAirportId}
              onChange={(e) => {
                patchSetupDraft({ homeAirportId: e.target.value });
              }}
              className="mt-1 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-3 py-2 text-sm text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
            >
              {catalogQuery.isLoading && (
                <option value={effectiveHomeAirportId}>{t('states.loading')}</option>
              )}
              {filteredAirports.map((ap) => (
                <option key={ap.id} value={ap.id}>
                  {ap.iataCode} — {ap.name} ({ap.region}, UTC
                  {formatFixedUtcOffset(asUtcOffsetMinutes(ap.utcOffsetMinutes))})
                </option>
              ))}
            </select>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label
                htmlFor="setup-difficulty"
                className="block text-xs font-medium text-[var(--text-secondary)]"
              >
                {t('setup.difficultyLabel')}
              </label>
              <select
                id="setup-difficulty"
                data-testid="setup-difficulty"
                value={setupDraft.difficulty}
                onChange={(e) => {
                  patchSetupDraft({ difficulty: e.target.value as Difficulty });
                }}
                className="mt-1 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-3 py-2 text-sm text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
              >
                <option value="easy">{t('setup.difficulties.easy')}</option>
                <option value="normal">{t('setup.difficulties.normal')}</option>
                <option value="hard">{t('setup.difficulties.hard')}</option>
              </select>
            </div>

            <div>
              <label
                htmlFor="setup-max-partners"
                className="block text-xs font-medium text-[var(--text-secondary)]"
              >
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
                className="mt-1 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-3 py-2 text-sm text-[var(--text-primary)] tabular-nums focus:border-[var(--accent)] focus:outline-none"
              />
            </div>
          </div>

          <div>
            <span className="block text-xs font-medium text-[var(--text-secondary)]">
              {t('appearance.accentLabel')}
            </span>
            <div className="mt-1.5 flex flex-wrap gap-1.5">
              {ACCENT_PRESETS.map((preset) => {
                const active = accentPreset === preset.id;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    data-testid={`setup-accent-${preset.id}`}
                    aria-pressed={active}
                    onClick={() => {
                      setAccentPreset(preset.id);
                    }}
                    className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition ${
                      active
                        ? 'border-[var(--accent)] bg-[var(--bg-surface-hover)] text-[var(--text-primary)]'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-workspace)] text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)]'
                    }`}
                  >
                    <span
                      aria-hidden="true"
                      className="h-3 w-3 rounded-full"
                      style={{ backgroundColor: preset.hex }}
                    />
                    <span>{t(`appearance.accents.${preset.id}`)}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <button
            type="submit"
            data-testid="setup-create-submit"
            disabled={createWorldMutation.isPending || !effectiveHomeAirportId}
            className="at-accent-btn w-full rounded-lg px-4 py-2.5 text-sm font-semibold transition disabled:cursor-not-allowed disabled:opacity-60"
          >
            {createWorldMutation.isPending ? t('setup.creating') : t('setup.createAction')}
          </button>
        </form>
      </PanelCard>
    </div>
  );
}
