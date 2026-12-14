import type { TFunction } from 'i18next';
import {
  MINUTES_PER_WEEK,
  simMinuteToLocalParts,
  type ApiErrorEnvelope,
  type MoneyCents,
  type SimMinute,
  type UtcOffsetMinutes,
} from '@airline-tycoon/shared';
import type { SupportedLocale } from './index.js';

const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

const numberFormatCache = new Map<string, Intl.NumberFormat>();
const dateTimeFormatCache = new Map<string, Intl.DateTimeFormat>();

function getCachedNumberFormat(
  locale: SupportedLocale,
  optionsKey: string,
  options: Intl.NumberFormatOptions,
): Intl.NumberFormat {
  const cacheKey = `${locale}:${optionsKey}`;
  const cached = numberFormatCache.get(cacheKey);
  if (cached) return cached;
  const created = new Intl.NumberFormat(locale, options);
  numberFormatCache.set(cacheKey, created);
  return created;
}

function getCachedDateTimeFormat(
  locale: SupportedLocale,
  optionsKey: string,
  options: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat {
  const cacheKey = `${locale}:${optionsKey}`;
  const cached = dateTimeFormatCache.get(cacheKey);
  if (cached) return cached;
  const created = new Intl.DateTimeFormat(locale, options);
  dateTimeFormatCache.set(cacheKey, created);
  return created;
}

/**
 * Formats integer/bigint USD cents for presentation without currency conversion.
 */
export function formatUsdCents(cents: MoneyCents | bigint, locale: SupportedLocale): string {
  const bigCents = typeof cents === 'bigint' ? cents : BigInt(cents);
  const absCents = bigCents < 0n ? -bigCents : bigCents;
  const formatter = getCachedNumberFormat(locale, 'currency:USD:2', {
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

export function parseDecimalBigInt(raw: string | number | bigint | null | undefined): bigint {
  if (typeof raw === 'bigint') return raw;
  if (typeof raw === 'number' && Number.isFinite(raw)) return BigInt(Math.trunc(raw));
  if (typeof raw === 'string' && /^-?[0-9]+$/.test(raw.trim())) {
    return BigInt(raw.trim());
  }
  return 0n;
}

export function formatDecimalCentsString(
  raw: string | number | bigint | null | undefined,
  locale: SupportedLocale,
): string {
  return formatUsdCents(parseDecimalBigInt(raw), locale);
}

export function formatBpsPercent(bps: number | null | undefined, locale: SupportedLocale): string {
  if (bps === null || bps === undefined || !Number.isFinite(bps)) {
    return '—';
  }
  return getCachedNumberFormat(locale, 'percent:1', {
    style: 'percent',
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  }).format(bps / 10_000);
}

/**
 * Formats COST_SCALE (10^6) scaled cents-per-km metrics (Yield / RASK / CASK) into USD cents/km.
 * Returns `—` cleanly when denominator was zero (null).
 */
export function formatUnitRateFixed(
  fixedRaw: string | number | bigint | null | undefined,
  locale: SupportedLocale,
): string {
  if (fixedRaw === null || fixedRaw === undefined) {
    return '—';
  }
  const val = parseDecimalBigInt(fixedRaw);
  const centsPerKm = Number(val) / 1_000_000;
  const formatted = getCachedNumberFormat(locale, 'decimal:2', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(centsPerKm);
  return `${formatted}¢`;
}

export function formatIntegerCount(
  raw: string | number | bigint | null | undefined,
  locale: SupportedLocale,
): string {
  if (raw === null || raw === undefined) return '—';
  const num = typeof raw === 'bigint' ? Number(raw) : typeof raw === 'string' ? Number(raw) : raw;
  if (!Number.isFinite(num)) return String(raw);
  return getCachedNumberFormat(locale, 'integer:0', { maximumFractionDigits: 0 }).format(num);
}

export function formatDistanceKm(distanceMeters: number, locale: SupportedLocale): string {
  const km = Math.round(distanceMeters / 1000);
  return `${getCachedNumberFormat(locale, 'integer:0', { maximumFractionDigits: 0 }).format(km)} km`;
}

export function formatWeekNumber(simMinute: number): number {
  return Math.floor(Math.max(0, simMinute) / MINUTES_PER_WEEK) + 1;
}

/**
 * Formats an ISO-8601 timestamp string for save-slot display according to the active UI locale.
 */
export function formatSaveTimestamp(isoString: string, locale: SupportedLocale): string {
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) {
    return isoString;
  }
  return getCachedDateTimeFormat(locale, 'saveTimestamp', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date);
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
  const refDate = new Date(
    Date.UTC(2024, 0, 1 + parts.localDayOfWeek, parts.localHour, parts.localMinuteOfHour),
  );
  const weekdayText = getCachedDateTimeFormat(locale, 'weekdayShortUtc', {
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

function asDetailsRecord(details: unknown): Record<string, unknown> {
  if (typeof details === 'object' && details !== null && !Array.isArray(details)) {
    return details as Record<string, unknown>;
  }
  return {};
}

function pickParamString(
  details: Record<string, unknown>,
  params: Record<string, string | number | boolean>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const pVal = params[key];
    if (pVal !== undefined) return String(pVal);
    const dVal = details[key];
    if (typeof dVal === 'string' || typeof dVal === 'number' || typeof dVal === 'boolean') {
      return String(dVal);
    }
  }
  return undefined;
}

/**
 * Translates structured API / domain errors by `code + details + params`, formatting currency amounts
 * in USD without parsing English diagnostic messages. Falls back to `error.message` only when unmapped.
 */
export function translateApiError(
  t: TFunction,
  error: ApiErrorEnvelope['error'],
  locale: SupportedLocale = 'en',
): string {
  const params = error.params ?? {};
  const details = asDetailsRecord(error.details);

  const merged: Record<string, string | number | boolean> = { ...params };

  const requiredRaw = pickParamString(details, params, ['requiredCents', 'requiredAmount']);
  if (requiredRaw !== undefined) {
    merged.requiredAmount = /^-?[0-9]+$/.test(requiredRaw)
      ? formatUsdCents(BigInt(requiredRaw), locale)
      : requiredRaw;
  }

  const availableRaw = pickParamString(details, params, ['availableCents', 'availableAmount']);
  if (availableRaw !== undefined) {
    merged.availableAmount = /^-?[0-9]+$/.test(availableRaw)
      ? formatUsdCents(BigInt(availableRaw), locale)
      : availableRaw;
  }

  const airportCode = pickParamString(details, params, ['airportCode', 'airportId']);
  if (airportCode !== undefined) {
    merged.airportCode = airportCode;
  }

  const aircraftId = pickParamString(details, params, ['aircraftId']);
  if (aircraftId !== undefined) {
    merged.aircraftId = aircraftId;
  }

  const worldId = pickParamString(details, params, ['worldId']);
  if (worldId !== undefined) {
    merged.worldId = worldId;
  }

  const expectedVersion = pickParamString(details, params, ['expectedVersion']);
  if (expectedVersion !== undefined) {
    merged.expectedVersion = expectedVersion;
  }

  const currentVersion = pickParamString(details, params, ['currentVersion']);
  if (currentVersion !== undefined) {
    merged.currentVersion = currentVersion;
  }

  const maxPartners = pickParamString(details, params, ['maxPartners', 'limit']);
  if (maxPartners !== undefined) {
    merged.maxPartners = maxPartners;
  }

  const activePartnerships = pickParamString(details, params, ['activePartnerships']);
  if (activePartnerships !== undefined) {
    merged.activePartnerships = activePartnerships;
  }

  const requestedLimit = pickParamString(details, params, ['requestedLimit']);
  if (requestedLimit !== undefined) {
    merged.requestedLimit = requestedLimit;
  }

  const earliestSafeMinute = pickParamString(details, params, ['earliestSafeMinute']);
  if (earliestSafeMinute !== undefined) {
    merged.earliestSafeMinute = earliestSafeMinute;
  }

  const limit = pickParamString(details, params, ['limit']);
  if (limit !== undefined) {
    merged.limit = limit;
  }

  const reason = typeof details.reason === 'string' ? details.reason : undefined;
  if (
    reason === 'BASE_ALREADY_EXISTS' ||
    reason === 'BASE_NOT_OWNED' ||
    reason === 'CANNOT_CLOSE_LAST_BASE' ||
    reason === 'BASE_HAS_AIRCRAFT' ||
    reason === 'SAME_OPERATING_BASE' ||
    reason === 'AIRCRAFT_HAS_ACTIVE_SCHEDULE'
  ) {
    if (!merged.airportCode) {
      merged.airportCode = '—';
    }
    if (
      (reason === 'BASE_HAS_AIRCRAFT' ||
        reason === 'SAME_OPERATING_BASE' ||
        reason === 'AIRCRAFT_HAS_ACTIVE_SCHEDULE') &&
      !merged.aircraftId
    ) {
      merged.aircraftId = '—';
    }
    return t(`errors:${reason}`, { ...merged, defaultValue: error.message });
  }

  // Choose richer detail key when structured parameters are present
  if (error.code === 'INSUFFICIENT_CASH' && merged.requiredAmount && merged.availableAmount) {
    return t('errors:INSUFFICIENT_CASH', { ...merged, defaultValue: error.message });
  }
  if (error.code === 'SCHEDULE_TRANSITION' && merged.earliestSafeMinute) {
    return t('errors:SCHEDULE_TRANSITION_WITH_SAFE_MINUTE', { ...merged, defaultValue: error.message });
  }
  if (error.code === 'SLOT_LIMIT' && !merged.airportCode) {
    merged.airportCode = '—';
  }
  if (error.code === 'AIRCRAFT_BUSY' && !merged.aircraftId) {
    merged.aircraftId = '—';
  }
  if (error.code === 'WORLD_BUSY' && !merged.worldId) {
    merged.worldId = '—';
  }
  if (error.code === 'PARTNER_LIMIT') {
    if (
      reason === 'BELOW_ACTIVE_PARTNER_DEGREE' &&
      merged.activePartnerships !== undefined &&
      merged.requestedLimit !== undefined
    ) {
      return t('errors:PARTNER_LIMIT_BELOW_ACTIVE', { ...merged, defaultValue: error.message });
    }
    if (reason === 'PARTNER_CAP_ZERO') {
      return t('errors:PARTNER_LIMIT_ZERO', { ...merged, defaultValue: error.message });
    }
    if (!merged.maxPartners) {
      merged.maxPartners = '3';
    }
  }

  return t(`errors:${error.code}`, {
    ...merged,
    defaultValue: error.message,
  });
}
