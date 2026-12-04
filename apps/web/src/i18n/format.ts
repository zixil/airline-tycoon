import type { TFunction } from 'i18next';
import {
  simMinuteToLocalParts,
  type ApiErrorEnvelope,
  type MoneyCents,
  type SimMinute,
  type UtcOffsetMinutes,
} from '@airline-tycoon/shared';
import type { SupportedLocale } from './index.js';

const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

/**
 * Formats integer/bigint USD cents for presentation without currency conversion.
 */
export function formatUsdCents(cents: MoneyCents | bigint, locale: SupportedLocale): string {
  const bigCents = typeof cents === 'bigint' ? cents : BigInt(cents);
  const absCents = bigCents < 0n ? -bigCents : bigCents;
  const formatter = new Intl.NumberFormat(locale, {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });

  if (absCents <= MAX_SAFE_BIGINT) {
    return formatter.format(Number(bigCents) / 100);
  }

  const sign = bigCents < 0n ? -1n : 1n;
  const wholeDollars = (absCents / 100n) * sign;
  const fractionalCents = (absCents % 100n).toString(10).padStart(2, '0');
  const parts = formatter.formatToParts(wholeDollars);
  return parts.map((part) => (part.type === 'fraction' ? fractionalCents : part.value)).join('');
}

export function formatFixedUtcOffset(utcOffsetMinutes: UtcOffsetMinutes): string {
  const sign = utcOffsetMinutes >= 0 ? '+' : '-';
  const abs = Math.abs(utcOffsetMinutes);
  const hours = Math.floor(abs / 60)
    .toString(10)
    .padStart(2, '0');
  const minutes = (abs % 60).toString(10).padStart(2, '0');
  return `${sign}${hours}:${minutes}`;
}

export interface FormattedAirportLocalTime {
  readonly timeText: string;
  readonly weekdayText: string;
  readonly offsetText: string;
  readonly dayRollover: number;
  readonly formatted: string;
}

/**
 * Formats an authoritative UTC simulation minute using only the airport's fixed catalog UTC offset.
 * Uses timeZone: 'UTC' in Intl.DateTimeFormat so browser timezone and DST never affect output.
 */
export function formatAirportLocalTime(
  simMinute: SimMinute,
  utcOffsetMinutes: UtcOffsetMinutes,
  locale: SupportedLocale,
): FormattedAirportLocalTime {
  const parts = simMinuteToLocalParts(simMinute, utcOffsetMinutes);
  const hh = parts.localHour.toString(10).padStart(2, '0');
  const mm = parts.localMinuteOfHour.toString(10).padStart(2, '0');
  const timeText = `${hh}:${mm}`;

  // Epoch day 0 in simulation = Monday (fixed 2024-01-01T00:00:00Z reference Monday for weekday labels).
  const refDate = new Date(Date.UTC(2024, 0, 1 + parts.localDayOfWeek, parts.localHour, parts.localMinuteOfHour));
  const weekdayText = new Intl.DateTimeFormat(locale, {
    weekday: 'short',
    timeZone: 'UTC',
  }).format(refDate);

  const offsetText = `UTC${formatFixedUtcOffset(utcOffsetMinutes)}`;
  const rolloverSuffix =
    parts.dayRollover > 0
      ? ` (+${String(parts.dayRollover)}d)`
      : parts.dayRollover < 0
        ? ` (${String(parts.dayRollover)}d)`
        : '';

  return {
    timeText,
    weekdayText,
    offsetText,
    dayRollover: parts.dayRollover,
    formatted: `${weekdayText} ${timeText} (${offsetText})${rolloverSuffix}`,
  };
}

export function translateApiError(t: TFunction, error: ApiErrorEnvelope['error']): string {
  const params = error.params ?? {};
  return t(`errors:${error.code}`, {
    ...params,
    defaultValue: error.message,
  });
}
