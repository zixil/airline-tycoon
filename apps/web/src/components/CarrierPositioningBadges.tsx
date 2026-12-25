import {
  resolveAircraftCommonality,
  type AircraftTypeFixture,
  type MarginalCommonalityImpact,
} from '@airline-tycoon/shared';
import { memo } from 'react';
import { useTranslation } from 'react-i18next';
import type { SupportedLocale } from '../i18n/index.js';
import {
  formatCockpitGroupDisplay,
  formatMaintenanceFamilyDisplay,
  formatMultiplierFromBps,
  formatScoreOutOf100,
  formatSignedPercentFromDeltaBps,
  type PublicAirlinePositioningSummary,
} from '../screens/carrierPositioningUi.js';

export interface AircraftLineageBadgesProps {
  readonly aircraftType: Pick<AircraftTypeFixture, 'id'> & {
    readonly maintenanceFamily?: string | undefined;
    readonly cockpitGroup?: string | undefined;
  };
  readonly compact?: boolean | undefined;
  readonly testId?: string | undefined;
}

export const AircraftLineageBadges = memo(function AircraftLineageBadges({
  aircraftType,
  compact = false,
  testId,
}: AircraftLineageBadgesProps) {
  const { t } = useTranslation('common');
  const comm = resolveAircraftCommonality(aircraftType);
  const famLabel = formatMaintenanceFamilyDisplay(comm.maintenanceFamily);
  const cockpitLabel = formatCockpitGroupDisplay(comm.cockpitGroup);
  const textSize = compact ? 'text-[9px]' : 'text-[10px]';

  return (
    <div
      data-testid={testId}
      data-maint-family={comm.maintenanceFamily}
      data-cockpit-group={comm.cockpitGroup}
      className={`inline-flex flex-wrap items-center gap-1 ${textSize}`}
    >
      <span
        title={`${t('commonality.maintFamilyLabel')}: ${famLabel} (${comm.maintenanceFamily})`}
        className="rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-1.5 py-0.5 font-mono text-[var(--text-primary)]"
      >
        {t('commonality.maintFamilyBadge', { family: famLabel })}
      </span>
      <span
        title={`${t('commonality.cockpitGroupLabel')}: ${cockpitLabel} (${comm.cockpitGroup})`}
        className="rounded-[3px] border border-[var(--accent-border)]/70 bg-[var(--accent-soft)]/50 px-1.5 py-0.5 font-mono text-[var(--text-primary)]"
      >
        {t('commonality.cockpitGroupBadge', { cockpit: cockpitLabel })}
      </span>
    </div>
  );
});

export interface MarginalCommonalityBadgeProps {
  readonly impact: MarginalCommonalityImpact;
  readonly compact?: boolean | undefined;
  readonly showDilution?: boolean | undefined;
  readonly testId?: string | undefined;
}

export const MarginalCommonalityBadge = memo(function MarginalCommonalityBadge({
  impact,
  compact = false,
  showDilution = true,
  testId,
}: MarginalCommonalityBadgeProps) {
  const { t } = useTranslation('common');

  const maintDeltaText = formatSignedPercentFromDeltaBps(impact.maintDeltaBps);
  const crewDeltaText = formatSignedPercentFromDeltaBps(impact.crewDeltaBps);
  const afterMaintMult = formatMultiplierFromBps(impact.after.maintCommonalityMultiplierBps);
  const afterCrewMult = formatMultiplierFromBps(impact.after.crewCommonalityMultiplierBps);

  let toneClasses: string;
  let primaryLabel: string;
  let dilutionLabel: string | null = null;

  switch (impact.tier) {
    case 'first_aircraft':
      toneClasses =
        'border-[var(--status-positive)]/55 bg-[var(--status-positive)]/14 text-[#A7DFBF]';
      primaryLabel = compact
        ? t('commonality.tiers.firstAircraftShort', {
            maintMult: afterMaintMult,
            crewMult: afterCrewMult,
          })
        : t('commonality.tiers.firstAircraftFull', {
            maintMult: afterMaintMult,
            crewMult: afterCrewMult,
          });
      dilutionLabel = showDilution ? t('commonality.dilution.none') : null;
      break;

    case 'in_fleet_model':
      toneClasses =
        'border-[var(--status-positive)]/55 bg-[var(--status-positive)]/14 text-[#A7DFBF]';
      primaryLabel = compact
        ? t('commonality.tiers.inFleetShort', {
            maintDelta: maintDeltaText,
            crewDelta: crewDeltaText,
          })
        : t('commonality.tiers.inFleetFull', {
            maintDelta: maintDeltaText,
            crewDelta: crewDeltaText,
          });
      break;

    case 'same_family_variant':
      toneClasses = 'border-[#38BDF8]/55 bg-[#0EA5E9]/14 text-[#BAE6FD]';
      primaryLabel = compact
        ? t('commonality.tiers.sameFamilyShort', {
            maintDelta: maintDeltaText,
            crewDelta: crewDeltaText,
          })
        : t('commonality.tiers.sameFamilyFull', {
            maintDelta: maintDeltaText,
            crewDelta: crewDeltaText,
          });
      dilutionLabel = showDilution ? t('commonality.dilution.low') : null;
      break;

    case 'shared_cockpit_ccq':
      toneClasses =
        'border-[var(--status-warning)]/55 bg-[var(--status-warning)]/14 text-[#FDE68A]';
      primaryLabel = compact
        ? t('commonality.tiers.sharedCockpitShort', {
            maintDelta: maintDeltaText,
            crewDelta: crewDeltaText,
          })
        : t('commonality.tiers.sharedCockpitFull', {
            maintDelta: maintDeltaText,
            crewDelta: crewDeltaText,
          });
      dilutionLabel = showDilution ? t('commonality.dilution.moderate') : null;
      break;

    case 'new_family_and_cockpit':
      toneClasses =
        'border-[var(--status-negative)]/55 bg-[var(--status-negative)]/14 text-[#F7C6C6]';
      primaryLabel = compact
        ? t('commonality.tiers.newPoolShort', {
            maintDelta: maintDeltaText,
            crewDelta: crewDeltaText,
          })
        : t('commonality.tiers.newPoolFull', {
            maintDelta: maintDeltaText,
            crewDelta: crewDeltaText,
          });
      dilutionLabel = showDilution ? t('commonality.dilution.full') : null;
      break;
  }

  const tooltipText = t('commonality.marginalTooltip', {
    beforeMaint: formatMultiplierFromBps(impact.before.maintCommonalityMultiplierBps),
    afterMaint: afterMaintMult,
    beforeCrew: formatMultiplierFromBps(impact.before.crewCommonalityMultiplierBps),
    afterCrew: afterCrewMult,
    dilution: dilutionLabel ?? t('commonality.dilution.none'),
  });

  return (
    <div
      data-testid={testId}
      data-commonality-tier={impact.tier}
      data-maint-delta-bps={String(impact.maintDeltaBps)}
      data-crew-delta-bps={String(impact.crewDeltaBps)}
      title={tooltipText}
      className="inline-flex flex-col items-start gap-0.5"
    >
      <span
        className={`inline-flex items-center rounded-[4px] border px-1.5 py-0.5 font-mono font-semibold whitespace-nowrap tabular-nums ${
          compact ? 'text-[9px]' : 'text-[10px]'
        } ${toneClasses}`}
      >
        {primaryLabel}
      </span>
      {!compact && dilutionLabel && (
        <span className="text-[10px] text-[var(--text-secondary)]">{dilutionLabel}</span>
      )}
    </div>
  );
});

export interface PublicCarrierPositioningPillsProps {
  readonly positioning: PublicAirlinePositioningSummary;
  readonly locale: SupportedLocale;
  readonly compact?: boolean | undefined;
  readonly showReputation?: boolean | undefined;
  readonly showPolicies?: boolean | undefined;
  readonly testId?: string | undefined;
}

/**
 * Strictly public-only carrier brand (`Premiumness` & `Satisfaction`) and service policy badges.
 * Never receives or renders private `salaryTier`, `staffProficiencyBps`, or financial fields.
 */
export const PublicCarrierPositioningPills = memo(function PublicCarrierPositioningPills({
  positioning,
  locale,
  compact = false,
  showReputation = true,
  showPolicies = true,
  testId,
}: PublicCarrierPositioningPillsProps) {
  const { t } = useTranslation('common');
  const premText = formatScoreOutOf100(positioning.premiumnessReputationBps, locale);
  const satText = formatScoreOutOf100(positioning.satisfactionReputationBps, locale);
  const pillSize = compact ? 'text-[9px] px-1.5 py-0.5' : 'text-[10px] px-1.5 py-0.5';

  const premTone =
    positioning.premiumnessReputationBps >= 7_500
      ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--text-primary)]'
      : 'border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] text-[var(--text-primary)]';

  const satTone =
    positioning.satisfactionReputationBps >= 7_500
      ? 'border-[var(--status-positive)]/50 bg-[var(--status-positive)]/12 text-[#A7DFBF]'
      : positioning.satisfactionReputationBps < 5_500
        ? 'border-[var(--status-negative)]/50 bg-[var(--status-negative)]/12 text-[#F7C6C6]'
        : 'border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] text-[var(--text-primary)]';

  return (
    <div
      data-testid={testId}
      className="inline-flex flex-wrap items-center gap-1"
    >
      {showReputation && (
        <>
          <span
            title={t('brandPolicy.premiumnessDesc')}
            className={`inline-flex items-center rounded-[3px] border font-mono font-semibold whitespace-nowrap tabular-nums ${pillSize} ${premTone}`}
          >
            {compact
              ? `${t('brandPolicy.premiumnessShort')} ${premText}`
              : `${t('brandPolicy.premiumnessLabel')} ${premText}`}
          </span>
          <span
            title={t('brandPolicy.satisfactionDesc')}
            className={`inline-flex items-center rounded-[3px] border font-mono font-semibold whitespace-nowrap tabular-nums ${pillSize} ${satTone}`}
          >
            {compact
              ? `${t('brandPolicy.satisfactionShort')} ${satText}`
              : `${t('brandPolicy.satisfactionLabel')} ${satText}`}
          </span>
        </>
      )}
      {showPolicies && (
        <>
          <span
            className={`inline-flex items-center rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] text-[var(--text-secondary)] whitespace-nowrap ${pillSize}`}
          >
            {t(
              compact
                ? `brandPolicy.luggageShort.${positioning.economyLuggagePolicy}`
                : `brandPolicy.luggage.${positioning.economyLuggagePolicy}`,
            )}
          </span>
          <span
            className={`inline-flex items-center rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] text-[var(--text-secondary)] whitespace-nowrap ${pillSize}`}
          >
            {t(
              compact
                ? `brandPolicy.mealShort.${positioning.economyMealPolicy}`
                : `brandPolicy.meal.${positioning.economyMealPolicy}`,
            )}
          </span>
          <span
            className={`inline-flex items-center rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] text-[var(--text-secondary)] whitespace-nowrap ${pillSize}`}
          >
            {t(
              compact
                ? `brandPolicy.premiumStandardShort.${positioning.premiumCabinServiceStandard}`
                : `brandPolicy.premiumStandard.${positioning.premiumCabinServiceStandard}`,
            )}
          </span>
        </>
      )}
    </div>
  );
});
