import {
  asBatchId,
  asCommandId,
  type WorldSummaryResponse,
} from '@airline-tycoon/shared';
import { useState, type ChangeEvent } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ApiClientError,
  exportWorldSave,
  useImportWorldMutation,
  useSubmitCommandBatchMutation,
  useUpdateWorldSettingsMutation,
} from '../api/index.js';
import { PanelCard } from '../components/UiPrimitives.js';
import { SUPPORTED_LOCALES, type SupportedLocale } from '../i18n/index.js';
import { useAppStore } from '../state/useAppStore.js';

export interface SettingsScreenProps {
  readonly world: WorldSummaryResponse;
  readonly locale: SupportedLocale;
  readonly onChangeLocale: (next: SupportedLocale) => void;
}

export function SettingsScreen({ world, locale, onChangeLocale }: SettingsScreenProps) {
  const { t } = useTranslation('common');
  const setLastError = useAppStore((s) => s.setLastError);
  const resetForNewWorld = useAppStore((s) => s.resetForNewWorld);

  const [partnerCap, setPartnerCap] = useState<number>(world.settings.maxPartnersPerAirline);
  const [optimisticAutosave, setOptimisticAutosave] = useState<boolean | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);

  const submitMutation = useSubmitCommandBatchMutation(world.worldId);
  const importMutation = useImportWorldMutation();
  const updateSettingsMutation = useUpdateWorldSettingsMutation(world.worldId);

  const effectiveAutosaveEnabled = optimisticAutosave ?? world.autosaveEnabled;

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
    setLastError(null);
    setNotice(null);
    const suffix = `${String(world.stateVersion)}-${String(Date.now() % 100_000)}`;
    try {
      const receipt = await submitMutation.mutateAsync({
        id: asBatchId(`batch-partner-cap-${suffix}`),
        commands: [
          {
            id: asCommandId(`cmd-partner-cap-${suffix}`),
            worldId: world.worldId,
            airlineId: world.playerAirlineId,
            expectedVersion: world.stateVersion,
            command: {
              kind: 'SetPartnerLimit',
              maxPartnersPerAirline: partnerCap,
            },
          },
        ],
      });
      setNotice(
        t('fleet.batchQueuedNotice', {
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
    if (!file) return;
    setLastError(null);
    setNotice(null);
    try {
      const parsed: unknown = JSON.parse(await file.text());
      const imported = await importMutation.mutateAsync(parsed);
      setNotice(t('setup.importSuccess', { worldId: imported.worldId }));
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
          message: err instanceof Error ? err.message : 'Invalid save JSON',
        });
      }
    } finally {
      evt.target.value = '';
    }
  };

  return (
    <div className="grid gap-4 lg:grid-cols-2" data-testid="settings-screen">
      <div className="space-y-4">
        <PanelCard title={t('settings.languageSectionTitle')}>
          <div className="space-y-2">
            <label htmlFor="settings-language-select" className="block text-xs text-slate-300">
              {t('languageSelectorLabel')}
            </label>
            <select
              id="settings-language-select"
              data-testid="settings-language-select"
              value={locale}
              onChange={(e) => {
                onChangeLocale(e.target.value as SupportedLocale);
              }}
              className="w-full max-w-xs rounded border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100"
            >
              {SUPPORTED_LOCALES.map((loc) => (
                <option key={loc} value={loc}>
                  {t(`languages.${loc}`)}
                </option>
              ))}
            </select>
            <p className="text-xs text-slate-400">{t('settings.languageHint')}</p>
          </div>
        </PanelCard>

        <PanelCard title={t('settings.autosaveSectionTitle')}>
          <div className="space-y-2">
            <label className="flex cursor-pointer items-center gap-3 text-sm text-slate-100">
              <input
                type="checkbox"
                data-testid="settings-autosave-toggle"
                checked={effectiveAutosaveEnabled}
                disabled={updateSettingsMutation.isPending}
                onChange={(e) => {
                  void handleToggleAutosave(e.target.checked);
                }}
                className="h-4 w-4 rounded border-slate-600 bg-slate-950 text-sky-500 focus:ring-sky-500"
              />
              <span className="font-medium">{t('settings.autosaveToggleLabel')}</span>
            </label>
            <p className="text-xs text-slate-400">{t('settings.autosaveToggleHint')}</p>
          </div>
        </PanelCard>

        <PanelCard title={t('settings.partnerLimitTitle')}>
          <div className="flex flex-wrap items-end gap-3">
            <div>
              <label htmlFor="settings-partner-limit" className="block text-xs text-slate-300">
                {t('settings.partnerLimitLabel')}
              </label>
              <input
                id="settings-partner-limit"
                data-testid="settings-partner-limit"
                type="number"
                min={0}
                max={5}
                value={partnerCap}
                onChange={(e) => {
                  setPartnerCap(Math.max(0, Math.min(5, Number(e.target.value) || 0)));
                }}
                className="mt-1 w-28 rounded border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-slate-100"
              />
            </div>
            <button
              type="button"
              data-testid="settings-partner-save"
              disabled={submitMutation.isPending}
              onClick={() => {
                void handleSavePartnerCap();
              }}
              className="rounded-lg bg-sky-600 px-3 py-2 text-xs font-semibold text-white hover:bg-sky-500 disabled:opacity-50"
            >
              {t('settings.partnerLimitSave')}
            </button>
          </div>
          <p className="mt-2 text-xs text-slate-400" data-testid="settings-partner-cap-hint">
            {t('settings.partnerLimitEffectiveHint', {
              configured: world.settings.maxPartnersPerAirline,
              effective: world.settings.effectivePartnerCap,
              active: world.player.activePartnerCount,
            })}
          </p>
        </PanelCard>
      </div>

      <div className="space-y-4">
        <PanelCard title={t('settings.savePortabilityTitle')}>
          <div className="space-y-3">
            <div className="flex flex-wrap items-center gap-3">
              <button
                type="button"
                data-testid="settings-export-btn"
                disabled={exporting}
                onClick={() => {
                  void handleExport();
                }}
                className="rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
              >
                {t('settings.exportAction')}
              </button>

              <label
                htmlFor="settings-import-file"
                className="inline-flex cursor-pointer items-center rounded-lg border border-slate-600 bg-slate-800 px-3 py-2 text-xs font-semibold text-slate-100 hover:bg-slate-700"
              >
                {t('settings.importAction')}
              </label>
              <input
                id="settings-import-file"
                data-testid="settings-import-file"
                type="file"
                accept="application/json,.json"
                onChange={(e) => {
                  void handleImportFile(e);
                }}
                className="sr-only"
              />
            </div>
            {notice && (
              <p
                data-testid="settings-notice"
                className="rounded border border-emerald-700/60 bg-emerald-950/50 px-3 py-2 text-xs text-emerald-200"
              >
                {notice}
              </p>
            )}
          </div>
        </PanelCard>

        <PanelCard title={t('settings.worldMetaTitle')}>
          <dl className="grid grid-cols-2 gap-2 text-xs">
            <dt className="text-slate-400">{t('settings.seed')}</dt>
            <dd className="font-mono text-slate-200">{world.seed}</dd>
            <dt className="text-slate-400">{t('settings.rulesVersion')}</dt>
            <dd className="break-all font-mono text-slate-200">{world.rulesVersion}</dd>
            <dt className="text-slate-400">{t('settings.catalogVersion')}</dt>
            <dd className="font-mono text-slate-200">{world.catalogVersion}</dd>
            <dt className="text-slate-400">{t('settings.eventCursor')}</dt>
            <dd className="font-mono text-slate-200">{world.eventCursor}</dd>
          </dl>
        </PanelCard>
      </div>
    </div>
  );
}
