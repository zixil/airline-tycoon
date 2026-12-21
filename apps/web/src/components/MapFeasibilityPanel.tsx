import type { AircraftTypeFixture, PublicAirportView } from '@airline-tycoon/shared';
import { useTranslation } from 'react-i18next';
import { formatDistanceKm, formatIntegerCount } from '../i18n/format.js';
import type { SupportedLocale } from '../i18n/index.js';
import type {
  AirportFeasibilityEvaluation,
  FeasibilityPayloadMode,
  MapFeasibilityOverlayEvaluation,
} from '../map/index.js';
import {
  formatEnvelopeIssueCopy,
  resolveIssueAviationIconCategory,
} from '../screens/envelopeIssueCopy.js';
import { AviationStatusIcon } from './AviationStatusIcon.js';

export interface MapFeasibilityPanelProps {
  readonly referenceBase: PublicAirportView;
  readonly aircraftType: AircraftTypeFixture;
  readonly evaluation: MapFeasibilityOverlayEvaluation;
  readonly inspectedAirport: PublicAirportView | null;
  readonly inspectedResult: AirportFeasibilityEvaluation | null;
  readonly locale: SupportedLocale;
  readonly onChangePayloadMode: (mode: FeasibilityPayloadMode) => void;
  readonly onClose: () => void;
}

export function MapFeasibilityPanel({
  referenceBase,
  aircraftType,
  evaluation,
  inspectedAirport,
  inspectedResult,
  locale,
  onChangePayloadMode,
  onClose,
}: MapFeasibilityPanelProps) {
  const { t } = useTranslation(['common']);
  const showDualRingRange =
    evaluation.maxFuelRangeMeters > evaluation.fullCabinRangeMeters + 25_000;

  const baseIssueCopy = evaluation.baseBlockingIssue
    ? formatEnvelopeIssueCopy(evaluation.baseBlockingIssue, t, locale)
    : null;
  const inspectedIssue = inspectedResult?.limitingIssue ?? null;
  const inspectedIssueCopy = inspectedIssue
    ? formatEnvelopeIssueCopy(inspectedIssue, t, locale)
    : null;

  return (
    <div
      data-testid="map-feasibility-overlay-panel"
      role="region"
      aria-label={t('common:map.feasibilityTitle')}
      className="pointer-events-auto w-80 max-w-[calc(100vw-1.5rem)] space-y-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)]/95 p-2.5 text-xs text-[var(--text-primary)] shadow-2xl"
    >
      {/* Header */}
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <span className="font-mono text-xs font-bold text-[var(--accent)]">
              {referenceBase.iataCode}
            </span>
            <span className="truncate font-semibold text-[var(--text-primary)]">
              {aircraftType.name}
            </span>
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[10px] text-[var(--text-secondary)] tabular-nums">
            <span className="text-[#34D399]">
              {t('common:map.feasibilityFullRange', {
                range: formatDistanceKm(evaluation.fullCabinRangeMeters, locale),
                seats: formatIntegerCount(evaluation.configuredSeats, locale),
              })}
            </span>
            {showDualRingRange && (
              <span className="text-[#F59E0B]">
                {t('common:map.feasibilityMaxRange', {
                  range: formatDistanceKm(evaluation.maxFuelRangeMeters, locale),
                })}
              </span>
            )}
          </div>
        </div>
        <button
          type="button"
          data-testid="map-feasibility-close-btn"
          aria-label={t('common:saves.closeAction')}
          onClick={onClose}
          className="shrink-0 rounded border border-[var(--border-subtle)] px-1.5 py-0.5 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]"
        >
          ✕
        </button>
      </div>

      {/* Payload Mode Switch */}
      <div
        role="group"
        aria-label={t('common:map.feasibilityPayloadModeLabel')}
        className="grid grid-cols-2 overflow-hidden rounded border border-[var(--border-subtle)] bg-[var(--bg-workspace)] text-[10px]"
      >
        <button
          type="button"
          data-testid="map-feasibility-panel-mode-full"
          aria-pressed={evaluation.payloadMode === 'full_cabin'}
          onClick={() => {
            onChangePayloadMode('full_cabin');
          }}
          className={`px-2 py-1 font-medium transition ${
            evaluation.payloadMode === 'full_cabin'
              ? 'at-accent-btn font-semibold'
              : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
          }`}
        >
          {t('common:map.feasibilityModeFullCabin')}
        </button>
        <button
          type="button"
          data-testid="map-feasibility-panel-mode-capped"
          aria-pressed={evaluation.payloadMode === 'allow_payload_cap'}
          onClick={() => {
            onChangePayloadMode('allow_payload_cap');
          }}
          className={`border-l border-[var(--border-subtle)] px-2 py-1 font-medium transition ${
            evaluation.payloadMode === 'allow_payload_cap'
              ? 'at-accent-btn font-semibold'
              : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
          }`}
        >
          {t('common:map.feasibilityModePayloadCapped')}
        </button>
      </div>

      {/* Classification Counts Legend */}
      <div
        data-testid="map-feasibility-counts"
        className="grid grid-cols-2 gap-1 font-mono text-[10px] tabular-nums"
      >
        <div className="flex items-center justify-between rounded bg-[var(--bg-workspace)] px-2 py-1">
          <span className="flex items-center gap-1.5 text-[var(--text-secondary)]">
            <span aria-hidden="true" className="h-2 w-2 rounded-full bg-[#34D399]" />
            <span>{t('common:map.feasibilityLegendFeasible')}</span>
          </span>
          <span className="font-semibold text-[#34D399]">
            {formatIntegerCount(evaluation.counts.feasibleFull, locale)}
          </span>
        </div>
        <div className="flex items-center justify-between rounded bg-[var(--bg-workspace)] px-2 py-1">
          <span className="flex items-center gap-1.5 text-[var(--text-secondary)]">
            <span aria-hidden="true" className="h-2 w-2 rounded-full bg-[#F59E0B]" />
            <span>{t('common:map.feasibilityLegendCapped')}</span>
          </span>
          <span className="font-semibold text-[#F59E0B]">
            {formatIntegerCount(evaluation.counts.payloadCapped, locale)}
          </span>
        </div>
        <div className="flex items-center justify-between rounded bg-[var(--bg-workspace)] px-2 py-1">
          <span className="flex items-center gap-1.5 text-[var(--text-secondary)]">
            <span aria-hidden="true" className="h-2 w-2 rounded-full bg-[#EF4444]" />
            <span>{t('common:map.feasibilityLegendIncompatible')}</span>
          </span>
          <span className="font-semibold text-[#FCA5A5]">
            {formatIntegerCount(evaluation.counts.incompatible, locale)}
          </span>
        </div>
        <div className="flex items-center justify-between rounded bg-[var(--bg-workspace)] px-2 py-1">
          <span className="flex items-center gap-1.5 text-[var(--text-secondary)]">
            <span aria-hidden="true" className="h-2 w-2 rounded-full bg-[#4B5563]" />
            <span>{t('common:map.feasibilityLegendOutOfRange')}</span>
          </span>
          <span className="font-semibold text-[var(--text-secondary)]">
            {formatIntegerCount(evaluation.counts.outOfRange, locale)}
          </span>
        </div>
      </div>

      {/* Base Blocking Warning (if reference base itself cannot dispatch this model) */}
      {evaluation.baseBlockingIssue && baseIssueCopy && (
        <div
          data-testid="map-feasibility-base-blocked"
          className="flex items-start gap-2 rounded border border-[#EF4444]/45 bg-[#231516] px-2 py-1.5 text-[11px] text-[#FEE2E2]"
        >
          <AviationStatusIcon
            category={resolveIssueAviationIconCategory(evaluation.baseBlockingIssue)}
            variant="blocked"
            size={14}
            title={baseIssueCopy.title}
            detail={baseIssueCopy.detail}
            testId="map-feasibility-base-issue-icon"
          />
          <div className="min-w-0">
            <div className="font-semibold leading-tight">{baseIssueCopy.title}</div>
            <div className="mt-0.5 text-[10px] leading-snug opacity-90">{baseIssueCopy.detail}</div>
          </div>
        </div>
      )}

      {/* Inspected Airport Feasibility Readout (hovered or selected) */}
      {inspectedAirport && inspectedResult && inspectedAirport.id !== referenceBase.id && (
        <div
          data-testid="map-feasibility-inspected-airport"
          className="space-y-1 border-t border-[var(--border-subtle)] pt-2"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="min-w-0 truncate">
              <span className="font-mono font-semibold text-[var(--accent)]">
                {inspectedAirport.iataCode}
              </span>{' '}
              <span className="text-[11px] text-[var(--text-primary)]">{inspectedAirport.city}</span>
            </span>
            <span className="shrink-0 font-mono text-[10px] text-[var(--text-secondary)] tabular-nums">
              {formatDistanceKm(inspectedResult.distanceMeters, locale)}
            </span>
          </div>

          {inspectedResult.status === 'feasible_full' ? (
            <div className="text-[11px] font-medium text-[#34D399]">
              {t('common:map.feasibilityAirportFeasibleDetail', {
                seats: formatIntegerCount(inspectedResult.configuredSeats, locale),
              })}
            </div>
          ) : inspectedIssue && inspectedIssueCopy ? (
            <div className="flex items-start gap-2 rounded border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 py-1.5">
              <AviationStatusIcon
                category={resolveIssueAviationIconCategory(inspectedIssue)}
                variant={inspectedResult.status === 'payload_capped' ? 'capped' : 'blocked'}
                size={14}
                title={inspectedIssueCopy.title}
                detail={inspectedIssueCopy.detail}
                testId="map-feasibility-airport-issue-icon"
                dataIssueKind={inspectedIssue.kind}
                dataIssueSeverity={inspectedIssue.severity ?? 'error'}
              />
              <div className="min-w-0 text-[10px] leading-snug">
                <div
                  className={
                    inspectedResult.status === 'payload_capped'
                      ? 'font-semibold text-[#FBBF24]'
                      : 'font-semibold text-[#FCA5A5]'
                  }
                >
                  {inspectedIssueCopy.title}
                </div>
                <div className="mt-0.5 text-[var(--text-secondary)]">
                  {inspectedIssueCopy.detail}
                </div>
              </div>
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}
