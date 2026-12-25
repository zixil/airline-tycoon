import type { TFunction } from 'i18next';
import {
  MINUTES_PER_WEEK,
  ceilToFiveMinutes,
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

export type TimeDisplayFormat = '24h' | '12h';

export function formatClockTimeOfDay(
  minuteOfDay: number,
  timeFormat: TimeDisplayFormat = '24h',
): string {
  const safe = ((Math.trunc(minuteOfDay) % 1440) + 1440) % 1440;
  const hour24 = Math.floor(safe / 60);
  const mm = (safe % 60).toString(10).padStart(2, '0');
  if (timeFormat === '12h') {
    const period = hour24 >= 12 ? 'PM' : 'AM';
    const hour12 = hour24 % 12 === 0 ? 12 : hour24 % 12;
    return `${String(hour12)}:${mm} ${period}`;
  }
  return `${hour24.toString(10).padStart(2, '0')}:${mm}`;
}

export function formatClockTimeOfDayParts(
  minuteOfDay: number,
  timeFormat: TimeDisplayFormat = '24h',
): { readonly text: string; readonly period: 'AM' | 'PM' } {
  const safe = ((Math.trunc(minuteOfDay) % 1440) + 1440) % 1440;
  const hour24 = Math.floor(safe / 60);
  const mm = (safe % 60).toString(10).padStart(2, '0');
  const period: 'AM' | 'PM' = hour24 >= 12 ? 'PM' : 'AM';
  if (timeFormat === '12h') {
    const hour12 = hour24 % 12 === 0 ? 12 : hour24 % 12;
    return { text: `${String(hour12)}:${mm}`, period };
  }
  return { text: `${hour24.toString(10).padStart(2, '0')}:${mm}`, period };
}

export function formatGanttHourTick(
  hour: number,
  timeFormat: TimeDisplayFormat = '24h',
): string {
  const clamped = Math.max(0, Math.min(24, Math.trunc(hour)));
  if (timeFormat === '12h') {
    if (clamped === 0 || clamped === 24) return '12a';
    if (clamped === 12) return '12p';
    return clamped < 12 ? `${String(clamped)}a` : `${String(clamped - 12)}p`;
  }
  return `${clamped.toString(10).padStart(2, '0')}:00`;
}

/**
 * Parses a user-entered clock string (`8:05`, `0805`, `14:30`, `2:15 pm`, etc.) into
 * a minute-of-day in `[0, 1435]` rounded UP onto the 5-minute grid (`1440 -> 0`).
 */
export function parseClockTimeInput(
  raw: string,
  timeFormat: TimeDisplayFormat = '24h',
  defaultPeriod: 'AM' | 'PM' = 'AM',
): number | null {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.length === 0) return null;

  let explicitPeriod: 'AM' | 'PM' | null = null;
  let core = trimmed;
  const periodMatch = /^(.+?)\s*([ap])\.?m?\.?$/i.exec(trimmed);
  if (periodMatch && periodMatch[1] && periodMatch[2]) {
    core = periodMatch[1].trim();
    explicitPeriod = periodMatch[2].toLowerCase() === 'p' ? 'PM' : 'AM';
  }

  let hours: number;
  let minutes: number;
  if (core.includes(':')) {
    const parts = core.split(':');
    if (parts.length !== 2) return null;
    if (!/^\d{1,2}$/.test(parts[0] ?? '') || !/^\d{1,2}$/.test(parts[1] ?? '')) {
      return null;
    }
    hours = Number(parts[0]);
    minutes = Number(parts[1]);
  } else if (/^\d{3,4}$/.test(core)) {
    const padded = core.padStart(4, '0');
    hours = Number(padded.slice(0, 2));
    minutes = Number(padded.slice(2, 4));
  } else if (/^\d{1,2}$/.test(core)) {
    hours = Number(core);
    minutes = 0;
  } else {
    return null;
  }

  if (!Number.isInteger(hours) || !Number.isInteger(minutes) || minutes < 0 || minutes > 59) {
    return null;
  }

  const use12h = explicitPeriod !== null || (timeFormat === '12h' && hours <= 12 && hours >= 1);
  let hour24 = hours;
  if (use12h) {
    if (hours < 1 || hours > 12) return null;
    const period = explicitPeriod ?? defaultPeriod;
    hour24 = period === 'PM' ? (hours === 12 ? 12 : hours + 12) : hours === 12 ? 0 : hours;
  } else {
    if (hours === 24 && minutes === 0) {
      hour24 = 0;
    } else if (hours < 0 || hours > 23) {
      return null;
    }
  }

  const totalMinutes = hour24 * 60 + minutes;
  return ceilToFiveMinutes(totalMinutes) % 1440;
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
  timeFormat: TimeDisplayFormat = '24h',
): FormattedAirportLocalTime {
  const parts = simMinuteToLocalParts(simMinute, utcOffsetMinutes);
  const timeText = formatClockTimeOfDay(
    parts.localHour * 60 + parts.localMinuteOfHour,
    timeFormat,
  );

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

  const aircraftModel = pickParamString(details, params, ['aircraftModel', 'aircraftTypeId']);
  if (aircraftModel !== undefined) {
    merged.aircraftModel = aircraftModel;
  }

  const elevationRaw = pickParamString(details, params, ['elevationMeters']);
  if (elevationRaw !== undefined) {
    merged.elevationMeters = /^-?[0-9]+$/.test(elevationRaw)
      ? formatIntegerCount(Number(elevationRaw), locale)
      : elevationRaw;
  }

  const reason = typeof details.reason === 'string' ? details.reason : undefined;
  if (
    reason === 'AIRLINE_POLICY_COOLDOWN_ACTIVE' ||
    reason === 'SET_AIRLINE_POLICY_COOLDOWN'
  ) {
    const rawRem = pickParamString(details, params, ['cooldownRemainingMinutes']);
    const remMinutes =
      rawRem !== undefined && /^-?[0-9]+$/.test(rawRem)
        ? Math.max(1, Number(rawRem))
        : 10_080;
    const totalHours = Math.max(1, Math.ceil(remMinutes / 60));
    merged.remainingDays = Math.floor(totalHours / 24);
    merged.remainingHours = totalHours % 24;
    return t('errors:SET_AIRLINE_POLICY_COOLDOWN', { ...merged, defaultValue: error.message });
  }
  if (reason === 'ROTATION_RING_OVERLAP') {
    if (!merged.aircraftId) merged.aircraftId = '—';
    return t('errors:ROTATION_RING_OVERLAP', { ...merged, defaultValue: error.message });
  }
  if (reason === 'CABIN_REFIT_BREAKS_SCHEDULED_LEG') {
    const originCode = pickParamString(details, params, ['originCode', 'originId']) ?? '—';
    const destinationCode =
      pickParamString(details, params, ['destinationCode', 'destinationId']) ?? '—';
    merged.originCode = originCode;
    merged.destinationCode = destinationCode;
    if (!merged.aircraftId) merged.aircraftId = '—';
    return t('errors:CABIN_REFIT_BREAKS_SCHEDULED_LEG', { ...merged, defaultValue: error.message });
  }
  if (reason === 'HIGH_PLATEAU_UNCERTIFIED') {
    if (!merged.airportCode) merged.airportCode = '—';
    if (!merged.aircraftModel) merged.aircraftModel = '—';
    if (!merged.elevationMeters) merged.elevationMeters = '2,438';
    return t('errors:HIGH_PLATEAU_UNCERTIFIED', { ...merged, defaultValue: error.message });
  }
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
