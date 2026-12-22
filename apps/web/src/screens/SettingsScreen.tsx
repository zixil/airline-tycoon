import {
  asBatchId,
  asCommandId,
  resolveWorldClockMode,
  type WorldSummaryResponse,
} from '@airline-tycoon/shared';
import { useMemo, useState, type ChangeEvent } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ApiClientError,
  exportWorldSave,
  useImportWorldMutation,
  useSubmitCommandBatchMutation,
  useUpdateWorldSettingsMutation,
} from '../api/index.js';
import { AppearanceControls } from '../components/AppearanceControls.js';
import { PanelCard } from '../components/UiPrimitives.js';
import { formatDecimalCentsString } from '../i18n/format.js';
import type { SupportedLocale } from '../i18n/index.js';
import { useAppStore } from '../state/useAppStore.js';
import { resolveLiveExpectedVersion } from './realtimeTailHelpers.js';
import { validatePartnerLimitInput } from './workspaceMetrics.js';

export interface SettingsScreenProps {
  readonly world: WorldSummaryResponse;
  readonly locale: SupportedLocale;
  readonly onChangeLocale: (next: SupportedLocale) => void;
}

export function SettingsScreen({ world, locale, onChangeLocale }: SettingsScreenProps) {
  const { t } = useTranslation('common');
  const setLastError = useAppStore((s) => s.setLastError);
  const resetForNewWorld = useAppStore((s) => s.resetForNewWorld);
  const isSwitchingWorld = useAppStore((s) => s.isSwitchingWorld);
  const setSwitchingWorld = useAppStore((s) => s.setSwitchingWorld);
  const isRealtime = resolveWorldClockMode(world.settings) === 'realtime';

  const [partnerCapRaw, setPartnerCapRaw] = useState<string>(
    String(world.settings.maxPartnersPerAirline),
  );
  const [optimisticAutosave, setOptimisticAutosave] = useState<boolean | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);

  const submitMutation = useSubmitCommandBatchMutation(world.worldId);
  const importMutation = useImportWorldMutation();
  const updateSettingsMutation = useUpdateWorldSettingsMutation(world.worldId);

  const isImporting = importMutation.isPending || isSwitchingWorld;

  const effectiveAutosaveEnabled = optimisticAutosave ?? world.autosaveEnabled;

  const parsedPartnerCap = Number(partnerCapRaw.trim());
  const partnerLimitValidation = useMemo(
    () =>
      validatePartnerLimitInput(
        world,
        partnerCapRaw.trim().length > 0 && Number.isFinite(parsedPartnerCap)
          ? parsedPartnerCap
          : Number.NaN,
      ),
    [parsedPartnerCap, partnerCapRaw, world],
  );

  const handleToggleAutosave = async (nextEnabled: boolean) => {
    setLastError(null);
    setNotice(null);
    setOptimisticAutosave(nextEnabled);
    try {
      const updated = await updateSettingsMutation.mutateAsync({
        autosaveEnabled: nextEnabled,
      });
      setOptimisticAutosave(null);
      setNotice(
        updated.autosaveEnabled
          ? t('settings.autosaveUpdatedEnabled')
          : t('settings.autosaveUpdatedDisabled'),
      );
    } catch (err) {
      setOptimisticAutosave(null);
      if (err instanceof ApiClientError) {
        setLastError(err.toEnvelopeError());
      } else {
        setLastError({ code: 'INTERNAL_ERROR', message: String(err) });
      }
    }
  };

  const handleSavePartnerCap = async () => {
    if (!partnerLimitValidation.valid) return;
    setLastError(null);
    setNotice(null);
    const expectedVersion = isRealtime
      ? resolveLiveExpectedVersion(world.worldId, world.stateVersion)
      : world.stateVersion;
    const suffix = `${String(expectedVersion)}-${String(Date.now() % 100_000)}`;
    try {
      const receipt = await submitMutation.mutateAsync({
        id: asBatchId(`batch-partner-cap-${suffix}`),
        commands: [
          {
            id: asCommandId(`cmd-partner-cap-${suffix}`),
            worldId: world.worldId,
            airlineId: world.playerAirlineId,
            expectedVersion,
            command: {
              kind: 'SetPartnerLimit',
              maxPartnersPerAirline: parsedPartnerCap,
            },
          },
        ],
      });
      setNotice(
        isRealtime
          ? t('realtime.settings.partnerLimitAppliedNotice', { cap: parsedPartnerCap })
          : t('fleet.batchQueuedNotice', {
              batchId: receipt.batchId,
              status: t(`batchStatus.${receipt.status}`),
            }),
      );
    } catch (err) {
      if (err instanceof ApiClientError) {
        setLastError(err.toEnvelopeError());
      } else {
        setLastError({ code: 'INTERNAL_ERROR', message: String(err) });
      }
    }
  };

  const handleExport = async () => {
    setLastError(null);
    setNotice(null);
    setExporting(true);
    try {
      const bundle = await exportWorldSave(world.worldId);
      const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `${world.worldId}-v${String(world.stateVersion)}.json`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      const hash = typeof bundle.stateHash === 'string' ? bundle.stateHash.slice(0, 12) : 'ok';
      setNotice(t('settings.exportSuccess', { hash }));
    } catch (err) {
      if (err instanceof ApiClientError) {
        setLastError(err.toEnvelopeError());
      } else {
        setLastError({ code: 'INTERNAL_ERROR', message: String(err) });
      }
    } finally {
      setExporting(false);
    }
  };

  const handleImportFile = async (evt: ChangeEvent<HTMLInputElement>) => {
    const file = evt.target.files?.[0];
    if (!file || isImporting) return;
    setLastError(null);
    setNotice(null);
    setSwitchingWorld(true);
    try {
      const parsed: unknown = JSON.parse(await file.text());
      const imported = await importMutation.mutateAsync(parsed);
      setNotice(t('setup.importSuccess', { worldId: imported.worldId }));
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
          message: err instanceof Error ? err.message : 'Invalid save JSON',
        });
      }
    } finally {
      evt.target.value = '';
    }
  };

  return (
    <div className="grid gap-4 lg:grid-cols-2" data-testid="settings-screen">
      {/* Left Column: Local Preferences — Appearance, Language, Display & Accessibility */}
      <div className="space-y-4">
        <AppearanceControls locale={locale} onChangeLocale={onChangeLocale} />

        <PanelCard
          title={t('settings.displayAccessibilityTitle')}
          testId="settings-display-accessibility-card"
        >
          <dl className="space-y-2.5 text-xs">
            <div>
              <dt className="font-medium text-[var(--text-secondary)]">
                {t('settings.unitsDisplayLabel')}
              </dt>
              <dd className="mt-0.5 text-[var(--text-primary)]">
                {t('settings.unitsDisplayValue')}
              </dd>
            </div>
            <div>
              <dt className="font-medium text-[var(--text-secondary)]">
                {t('settings.timeStandardLabel')}
              </dt>
              <dd className="mt-0.5 text-[var(--text-primary)]">
                {t('settings.timeStandardValue')}
              </dd>
            </div>
            <div>
              <dt className="font-medium text-[var(--text-secondary)]">
                {t('settings.accessibilityMotionLabel')}
              </dt>
              <dd className="mt-0.5 text-[var(--text-primary)]">
                {t('settings.accessibilityMotionValue')}
              </dd>
            </div>
          </dl>
        </PanelCard>
      </div>

      {/* Right Column: World Rules, Owner Controls, Autosave & Save Portability */}
      <div className="space-y-4">
        {notice && (
          <p
            data-testid="settings-notice"
            className="rounded-[5px] border border-[#65B88A]/55 bg-[#65B88A]/15 px-3 py-2 text-xs text-[#A7DFBF]"
          >
            {notice}
          </p>
        )}

        <PanelCard title={t('settings.worldRulesTitle')} testId="settings-world-rules-card">
          <dl className="mb-3 grid grid-cols-2 gap-2 rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-3 text-xs">
            <dt className="text-[var(--text-secondary)]">
              {t('settings.authoritativeBaseFeeLabel')}
            </dt>
            <dd
              data-testid="settings-base-fee-value"
              className="text-right font-mono font-semibold text-[var(--text-primary)] tabular-nums"
            >
              {formatDecimalCentsString(world.settings.baseEstablishmentCostCents, locale)}
            </dd>
            <dt className="text-[var(--text-secondary)]">
              {t('settings.authoritativeExtraBaseOverheadLabel')}
            </dt>
            <dd
              data-testid="settings-extra-base-overhead-value"
              className="text-right font-mono font-semibold text-[var(--text-primary)] tabular-nums"
            >
              {t('airports.extraOverheadValue', {
                amount: formatDecimalCentsString(
                  world.settings.extraBaseWeeklyOverheadCents,
                  locale,
                ),
              })}
            </dd>
            <dt className="text-[var(--text-secondary)]">
              {isRealtime
                ? t('realtime.settings.clockScopeLabel')
                : t('settings.turnScopeLabel')}
            </dt>
            <dd className="text-right text-[var(--text-primary)]">
              {isRealtime
                ? t('realtime.settings.clockScopeValue')
                : t('settings.turnScopeValue')}
            </dd>
          </dl>

          <div className="space-y-3 border-t border-[var(--border-subtle)] pt-3">
            <div>
              <label className="flex cursor-pointer items-center gap-3 text-sm text-[var(--text-primary)]">
                <input
                  type="checkbox"
                  data-testid="settings-autosave-toggle"
                  checked={effectiveAutosaveEnabled}
                  disabled={updateSettingsMutation.isPending || isImporting}
                  onChange={(e) => {
                    void handleToggleAutosave(e.target.checked);
                  }}
                  className="h-4 w-4 rounded border-[var(--border-subtle)] bg-[var(--bg-workspace)]"
                />
                <span className="font-medium">{t('settings.autosaveToggleLabel')}</span>
              </label>
              <p className="mt-1 text-xs text-[var(--text-secondary)]">
                {t('settings.autosaveToggleHint')}
              </p>
            </div>

            <div className="border-t border-[var(--border-subtle)] pt-3">
              <div className="flex flex-wrap items-end gap-3">
                <div>
                  <label
                    htmlFor="settings-partner-limit"
                    className="block text-xs text-[var(--text-secondary)]"
                  >
                    {t('settings.partnerLimitRangeLabel', {
                      max: partnerLimitValidation.maxAllowedLimit,
                    })}
                  </label>
                  <input
                    id="settings-partner-limit"
                    data-testid="settings-partner-limit"
                    type="number"
                    min={0}
                    max={partnerLimitValidation.maxAllowedLimit}
                    step={1}
                    value={partnerCapRaw}
                    onChange={(e) => {
                      setPartnerCapRaw(e.target.value);
                    }}
                    className="mt-1 w-28 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-3 py-1.5 text-sm text-[var(--text-primary)] tabular-nums"
                  />
                </div>
                <button
                  type="button"
                  data-testid="settings-partner-save"
                  disabled={submitMutation.isPending || isImporting || !partnerLimitValidation.valid}
                  onClick={() => {
                    void handleSavePartnerCap();
                  }}
                  className="at-accent-btn rounded-lg px-3 py-2 text-xs font-semibold transition disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {t('settings.partnerLimitSave')}
                </button>
              </div>
              {!partnerLimitValidation.valid && (
                <p
                  role="alert"
                  data-testid="settings-partner-limit-error"
                  className="mt-1.5 text-xs text-[#F4B6B6]"
                >
                  ✕{' '}
                  {partnerLimitValidation.reason === 'BELOW_ACTIVE_PARTNER_DEGREE'
                    ? t('settings.partnerLimitBelowActiveError', {
                        requested: parsedPartnerCap,
                        highest: partnerLimitValidation.highestActivePartnerDegree,
                      })
                    : t('settings.partnerLimitOutOfRangeError', {
                        max: partnerLimitValidation.maxAllowedLimit,
                      })}
                </p>
              )}
              <p
                className="mt-2 text-xs text-[var(--text-secondary)]"
                data-testid="settings-partner-cap-hint"
              >
                {t('settings.partnerLimitEffectiveHint', {
                  configured: world.settings.maxPartnersPerAirline,
                  effective: world.settings.effectivePartnerCap,
                  active: world.player.activePartnerCount,
                })}{' '}
                {t('settings.partnerLimitHighestActiveHint', {
                  highest: partnerLimitValidation.highestActivePartnerDegree,
                })}
              </p>
            </div>
          </div>
        </PanelCard>

        <PanelCard title={t('settings.savePortabilityTitle')}>
          <div className="space-y-3">
            <div className="flex flex-wrap items-center gap-3">
              <button
                type="button"
                data-testid="settings-export-btn"
                disabled={exporting || isImporting}
                onClick={() => {
                  void handleExport();
                }}
                className="rounded-lg bg-[#65B88A] px-4 py-2 text-xs font-semibold text-[#141414] hover:opacity-90 disabled:opacity-50"
              >
                {t('settings.exportAction')}
              </button>

              <label
                htmlFor="settings-import-file"
                aria-disabled={isImporting ? 'true' : undefined}
                className={`inline-flex items-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-3 py-2 text-xs font-semibold text-[var(--text-primary)] ${
                  isImporting
                    ? 'pointer-events-none cursor-not-allowed opacity-50'
                    : 'cursor-pointer hover:bg-[var(--bg-surface-hover)]'
                }`}
              >
                {isImporting ? t('states.loading') : t('settings.importAction')}
              </label>
              <input
                id="settings-import-file"
                data-testid="settings-import-file"
                type="file"
                accept="application/json,.json"
                disabled={isImporting}
                onChange={(e) => {
                  void handleImportFile(e);
                }}
                className="sr-only"
              />
            </div>
          </div>
        </PanelCard>

        <PanelCard title={t('settings.worldMetaTitle')}>
          <dl className="grid grid-cols-2 gap-2 text-xs">
            <dt className="text-[var(--text-secondary)]">{t('settings.seed')}</dt>
            <dd className="font-mono text-[var(--text-primary)]">{world.seed}</dd>
            <dt className="text-[var(--text-secondary)]">{t('settings.rulesVersion')}</dt>
            <dd className="break-all font-mono text-[var(--text-primary)]">{world.rulesVersion}</dd>
            <dt className="text-[var(--text-secondary)]">{t('settings.catalogVersion')}</dt>
            <dd className="font-mono text-[var(--text-primary)]">{world.catalogVersion}</dd>
            <dt className="text-[var(--text-secondary)]">{t('settings.eventCursor')}</dt>
            <dd className="font-mono text-[var(--text-primary)]">{world.eventCursor}</dd>
          </dl>
        </PanelCard>
      </div>
    </div>
  );
}
