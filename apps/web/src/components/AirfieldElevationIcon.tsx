import type { PlateauCategory } from '@airline-tycoon/shared';
import { useTranslation } from 'react-i18next';
import { formatIntegerCount } from '../i18n/format.js';
import type { SupportedLocale } from '../i18n/index.js';
import { resolveAirportPlateauCategory } from '../screens/aircraftPhysicsUi.js';
import { AviationStatusIcon, type AviationIconCategory } from './AviationStatusIcon.js';

export interface AirfieldElevationIconProps {
  readonly airport: {
    readonly iataCode: string;
    readonly elevationMeters: number;
    readonly plateauCategory?: PlateauCategory | undefined;
  };
  readonly locale: SupportedLocale;
  readonly size?: number | undefined;
  readonly testId?: string | undefined;
}

/**
 * Renders the elevation-tier SVG icon for any airport:
 * - High-Plateau (`>= 2,438 m`): red twin mountain peaks (`high_plateau`, no slash)
 * - Plateau (`1,524–2,437 m`): amber flat-top mesa/foothill (`plateau_airfield`)
 * - Standard (`< 1,524 m`): neutral slate lowland airfield horizon (`standard_airfield`)
 * Always backed by a viewport-portaled plain-language hover/focus tooltip.
 */
export function AirfieldElevationIcon({
  airport,
  locale,
  size = 15,
  testId,
}: AirfieldElevationIconProps) {
  const { t } = useTranslation('common');
  const plateau = resolveAirportPlateauCategory(airport);
  const elevText = formatIntegerCount(airport.elevationMeters, locale);

  let category: AviationIconCategory;
  let title: string;
  let detail: string;

  if (plateau === 'high_plateau') {
    category = 'high_plateau';
    title = t('airports.highPlateauAirportIconTitle');
    detail = t('airports.highPlateauAirportIconDetail', {
      airport: airport.iataCode,
      elevation: elevText,
    });
  } else if (plateau === 'plateau') {
    category = 'plateau_airfield';
    title = t('airports.plateauAirportIconTitle');
    detail = t('airports.plateauAirportIconDetail', {
      airport: airport.iataCode,
      elevation: elevText,
    });
  } else {
    category = 'standard_airfield';
    title = t('airports.standardAirportIconTitle');
    detail = t('airports.standardAirportIconDetail', {
      airport: airport.iataCode,
      elevation: elevText,
    });
  }

  return (
    <AviationStatusIcon
      category={category}
      variant="airport"
      title={title}
      detail={detail}
      size={size}
      testId={testId}
    />
  );
}
