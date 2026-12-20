import type { TFunction } from 'i18next';
import type { AviationIconCategory } from '../components/AviationStatusIcon.js';
import { formatIntegerCount } from '../i18n/format.js';
import type { SupportedLocale } from '../i18n/index.js';
import type { LegCompatibilityIssue } from './scheduleHelpers.js';

export function resolveIssueAviationIconCategory(
  issue: LegCompatibilityIssue,
): AviationIconCategory {
  switch (issue.kind) {
    case 'HIGH_PLATEAU_UNCERTIFIED':
      return 'high_plateau';
    case 'RANGE_EXCEEDED':
    case 'FUEL_CAPACITY_EXCEEDED':
    case 'DISCONTINUOUS':
      return 'out_of_range';
    case 'RUNWAY_TOO_SHORT':
    case 'ZERO_SLOTS':
      return 'runway_short';
    case 'MTOW_OR_ORIGIN_RUNWAY':
      return issue.mtowGoverningLimit === 'origin_runway' ? 'runway_short' : 'weight_limit';
    case 'MLW_OR_DEST_RUNWAY':
      return issue.mlwGoverningLimit === 'dest_runway' ? 'runway_short' : 'weight_limit';
    case 'MZFW_EXCEEDED':
      return 'weight_limit';
  }
}

export function formatEnvelopeIssueCopy(
  issue: LegCompatibilityIssue,
  t: TFunction,
  locale: SupportedLocale,
): { readonly title: string; readonly detail: string } {
  const airportCode = issue.airportCode ?? issue.originCode ?? '—';
  const airportLabel =
    issue.airportName && issue.airportCode
      ? `${issue.airportCode} (${issue.airportName})`
      : airportCode;
  const originCode = issue.originCode ?? '—';
  const destCode = issue.destinationCode ?? '—';
  const elevText =
    issue.elevationMeters !== undefined ? formatIntegerCount(issue.elevationMeters, locale) : '—';
  const runwayText =
    issue.runwayMeters !== undefined ? formatIntegerCount(issue.runwayMeters, locale) : '—';
  const requiredRunwayText =
    issue.requiredRunwayMeters !== undefined
      ? formatIntegerCount(issue.requiredRunwayMeters, locale)
      : '—';
  const effectiveWeightText =
    issue.effectiveWeightKg !== undefined
      ? formatIntegerCount(issue.effectiveWeightKg, locale)
      : '—';
  const plannedWeightText =
    issue.plannedWeightKg !== undefined ? formatIntegerCount(issue.plannedWeightKg, locale) : '—';
  const distText =
    issue.distanceKm !== undefined ? formatIntegerCount(issue.distanceKm, locale) : '—';
  const maxRangeText =
    issue.maxRangeKm !== undefined ? formatIntegerCount(issue.maxRangeKm, locale) : '—';
  const capText =
    issue.maxAllowedSeats !== undefined ? formatIntegerCount(issue.maxAllowedSeats, locale) : '0';
  const seatsText =
    issue.configuredSeats !== undefined ? formatIntegerCount(issue.configuredSeats, locale) : '—';
  const hasPayloadCap = issue.maxAllowedSeats !== undefined && issue.maxAllowedSeats > 0;

  switch (issue.kind) {
    case 'HIGH_PLATEAU_UNCERTIFIED':
      return {
        title: t('common:envelopeIssues.highPlateauTitle'),
        detail: t('common:envelopeIssues.highPlateauDetail', {
          airport: airportLabel,
          elevation: elevText,
        }),
      };
    case 'FUEL_CAPACITY_EXCEEDED':
      return {
        title: t('common:envelopeIssues.fuelLimitTitle'),
        detail: hasPayloadCap
          ? t('common:envelopeIssues.rangeCappedDetail', {
              origin: originCode,
              dest: destCode,
              distanceKm: distText,
              maxRangeKm: maxRangeText,
              maxSeats: capText,
              configuredSeats: seatsText,
            })
          : t('common:envelopeIssues.fuelLimitDetail', {
              origin: originCode,
              dest: destCode,
              distanceKm: distText,
              maxRangeKm: maxRangeText,
            }),
      };
    case 'RANGE_EXCEEDED':
      return {
        title: t('common:envelopeIssues.rangeTitle'),
        detail: hasPayloadCap
          ? t('common:envelopeIssues.rangeCappedDetail', {
              origin: originCode,
              dest: destCode,
              distanceKm: distText,
              maxRangeKm: maxRangeText,
              maxSeats: capText,
              configuredSeats: seatsText,
            })
          : t('common:envelopeIssues.rangeDetail', {
              origin: originCode,
              dest: destCode,
              distanceKm: distText,
              maxRangeKm: maxRangeText,
            }),
      };
    case 'MTOW_OR_ORIGIN_RUNWAY':
      if (issue.mtowGoverningLimit === 'origin_runway') {
        return {
          title: t('common:envelopeIssues.originRunwayTitle'),
          detail: hasPayloadCap
            ? t('common:envelopeIssues.originRunwayCappedDetail', {
                airport: airportLabel,
                runway: runwayText,
                requiredRunway: requiredRunwayText,
                maxSeats: capText,
                configuredSeats: seatsText,
              })
            : t('common:envelopeIssues.originRunwayHardDetail', {
                airport: airportLabel,
                runway: runwayText,
                requiredRunway: requiredRunwayText,
              }),
        };
      }
      return {
        title: t('common:envelopeIssues.mtowOriginTitle'),
        detail: hasPayloadCap
          ? t('common:envelopeIssues.mtowOriginCappedDetail', {
              airport: airportLabel,
              runway: runwayText,
              elevation: elevText,
              maxWeightKg: effectiveWeightText,
              plannedWeightKg: plannedWeightText,
              maxSeats: capText,
              configuredSeats: seatsText,
            })
          : t('common:envelopeIssues.mtowOriginHardDetail', {
              airport: airportLabel,
              runway: runwayText,
              elevation: elevText,
              maxWeightKg: effectiveWeightText,
              plannedWeightKg: plannedWeightText,
            }),
      };
    case 'MLW_OR_DEST_RUNWAY':
      if (issue.mlwGoverningLimit === 'dest_runway') {
        return {
          title: t('common:envelopeIssues.destRunwayTitle'),
          detail: hasPayloadCap
            ? t('common:envelopeIssues.destRunwayCappedDetail', {
                airport: airportLabel,
                runway: runwayText,
                requiredRunway: requiredRunwayText,
                maxSeats: capText,
                configuredSeats: seatsText,
              })
            : t('common:envelopeIssues.destRunwayHardDetail', {
                airport: airportLabel,
                runway: runwayText,
                requiredRunway: requiredRunwayText,
              }),
        };
      }
      return {
        title: t('common:envelopeIssues.mlwDestTitle'),
        detail: hasPayloadCap
          ? t('common:envelopeIssues.mlwDestCappedDetail', {
              airport: airportLabel,
              runway: runwayText,
              elevation: elevText,
              maxWeightKg: effectiveWeightText,
              plannedWeightKg: plannedWeightText,
              maxSeats: capText,
              configuredSeats: seatsText,
            })
          : t('common:envelopeIssues.mlwDestHardDetail', {
              airport: airportLabel,
              runway: runwayText,
              elevation: elevText,
              maxWeightKg: effectiveWeightText,
              plannedWeightKg: plannedWeightText,
            }),
      };
    case 'MZFW_EXCEEDED':
      return {
        title: t('common:envelopeIssues.mzfwTitle'),
        detail: hasPayloadCap
          ? t('common:envelopeIssues.mzfwCappedDetail', {
              maxWeightKg: effectiveWeightText,
              plannedWeightKg: plannedWeightText,
              maxSeats: capText,
              configuredSeats: seatsText,
            })
          : t('common:envelopeIssues.mzfwHardDetail', {
              maxWeightKg: effectiveWeightText,
              plannedWeightKg: plannedWeightText,
            }),
      };
    case 'RUNWAY_TOO_SHORT':
      return {
        title: t('common:envelopeIssues.runwayTitle'),
        detail:
          issue.requiredRunwayMeters !== undefined
            ? t('common:envelopeIssues.runwayRequiredDetail', {
                airport: airportLabel,
                runway: runwayText,
                requiredRunway: requiredRunwayText,
              })
            : t('common:envelopeIssues.runwayDetail', {
                airport: airportLabel,
                runway: runwayText,
              }),
      };
    case 'ZERO_SLOTS':
      return {
        title: t('common:envelopeIssues.zeroSlotsTitle'),
        detail: t('common:envelopeIssues.zeroSlotsDetail', {
          airport: airportLabel,
        }),
      };
    case 'DISCONTINUOUS':
      return {
        title: t('common:envelopeIssues.discontinuousTitle'),
        detail: t('common:envelopeIssues.discontinuousDetail'),
      };
  }
}
