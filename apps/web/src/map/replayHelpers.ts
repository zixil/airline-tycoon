import {
  MINUTES_PER_WEEK,
  asSimMinute,
  asUtcOffsetMinutes,
  type AirlineId,
  type CompletedWeekReplayFlightView,
  type RealtimeFlightOccurrenceView,
} from '@airline-tycoon/shared';
import {
  formatAirportLocalTime,
  type TimeDisplayFormat,
} from '../i18n/format.js';
import type { SupportedLocale } from '../i18n/index.js';
import { parseMapHexToRgb } from './offlineBasemap.js';
import { resolveRivalHighlightRgb } from './routePairs.js';
import type {
  MapAirportView,
  MapFlightView,
  MapRouteLayerPreferences,
} from './types.js';

export type ReplaySpeedMultiplier = 1 | 4 | 16;
export type ReplayTimezoneMode = 'utc' | 'base_local';

export const REPLAY_SPEED_OPTIONS: readonly ReplaySpeedMultiplier[] = [1, 4, 16] as const;

/** Simulation minutes elapsed per real second at `1x` visual replay speed (15 min/s). */
export const REPLAY_BASE_SIM_MINUTES_PER_SEC = 15;

const PARTNER_FLIGHT_RGBA: readonly [number, number, number, number] = [96, 182, 160, 240];
const ORDINARY_RIVAL_FLIGHT_RGBA: readonly [number, number, number, number] = [184, 190, 200, 210];
const OWN_FERRY_FLIGHT_RGBA: readonly [number, number, number, number] = [245, 196, 81, 245];

/**
 * Advances the weekly replay cursor offset in `[0, MINUTES_PER_WEEK)` smoothly by `dtSec * speed`,
 * clamping frame deltas to `<= 0.1s` so background tab throttling never jumps erratically.
 */
export function advanceReplayCursorOffset(
  currentOffsetMinute: number,
  dtSec: number,
  speed: ReplaySpeedMultiplier,
): number {
  if (!Number.isFinite(currentOffsetMinute) || !Number.isFinite(dtSec) || dtSec <= 0) {
    return Math.max(0, Math.min(MINUTES_PER_WEEK - 0.01, currentOffsetMinute || 0));
  }
  const safeDt = Math.min(0.1, dtSec);
  const next = currentOffsetMinute + safeDt * REPLAY_BASE_SIM_MINUTES_PER_SEC * speed;
  if (next >= MINUTES_PER_WEEK) {
    return next % MINUTES_PER_WEEK;
  }
  return Math.max(0, next);
}

/**
 * Converts actor-isolated `CompletedWeekReplayFlightView` items into `MapFlightView` records
 * filtered strictly by the player's active map layer preferences (`showOwn`, `showPartner`, `showRival`)
 * and colored consistently with the map's route tiers.
 */
export function buildReplayMapFlights(params: {
  readonly flights: readonly CompletedWeekReplayFlightView[];
  readonly airportById: ReadonlyMap<string, MapAirportView>;
  readonly layerPrefs: MapRouteLayerPreferences;
  readonly accentColorHex: string;
  readonly rivalOrder?: readonly AirlineId[];
  readonly rivalBrandColorsById?: ReadonlyMap<string, string>;
}): readonly MapFlightView[] {
  const { flights, airportById, layerPrefs, accentColorHex, rivalOrder, rivalBrandColorsById } =
    params;
  if (flights.length === 0) {
    return [];
  }

  const [accR, accG, accB] = parseMapHexToRgb(accentColorHex);
  const ownColor: readonly [number, number, number, number] = [accR, accG, accB, 255];
  const highlightedRivals = new Set<string>(layerPrefs.highlightedRivalIds);

  const out: MapFlightView[] = [];
  for (const flt of flights) {
    if (flt.relationship === 'own' && !layerPrefs.showOwn) continue;
    if (flt.relationship === 'partner' && !layerPrefs.showPartner) continue;
    if (flt.relationship === 'rival' && !layerPrefs.showRival) continue;

    const orig = airportById.get(flt.originId);
    const dest = airportById.get(flt.destinationId);
    if (!orig || !dest) continue;

    let colorRgba: readonly [number, number, number, number];
    if (flt.relationship === 'own') {
      colorRgba = ownColor;
    } else if (flt.relationship === 'partner') {
      colorRgba = PARTNER_FLIGHT_RGBA;
    } else if (highlightedRivals.has(flt.operatingAirlineId)) {
      const [rr, rg, rb] = resolveRivalHighlightRgb(
        flt.operatingAirlineId,
        rivalOrder,
        rivalBrandColorsById,
      );
      colorRgba = [rr, rg, rb, 245];
    } else {
      colorRgba = ORDINARY_RIVAL_FLIGHT_RGBA;
    }

    out.push({
      id: flt.occurrenceId,
      serviceId: flt.serviceId,
      label: `${flt.airlineName} · ${orig.iataCode}→${dest.iataCode}`,
      origin: { lon: orig.lon, lat: orig.lat },
      destination: { lon: dest.lon, lat: dest.lat },
      departureMinute: flt.departureMinute,
      arrivalMinute: flt.arrivalMinute,
      cruiseAltitudeMeters: flt.relationship === 'own' ? 14_000 : 10_500,
      status: 'airborne',
      isPlayerOwned: flt.relationship === 'own',
      colorRgba,
    });
  }

  return out;
}

/**
 * Converts live SSE `RealtimeFlightOccurrenceView` records into `MapFlightView` markers,
 * honoring carrier layer toggles (`showOwn`, `showPartner`, `showRival`, highlighted rivals),
 * preserving DOT T-100 actor isolation, and visually distinguishing own positioning ferry flights.
 */
export function buildRealtimeMapFlights(params: {
  readonly flights: readonly RealtimeFlightOccurrenceView[];
  readonly airportById: ReadonlyMap<string, MapAirportView>;
  readonly layerPrefs: MapRouteLayerPreferences;
  readonly accentColorHex: string;
  readonly rivalOrder?: readonly AirlineId[];
  readonly rivalBrandColorsById?: ReadonlyMap<string, string>;
}): readonly MapFlightView[] {
  const { flights, airportById, layerPrefs, accentColorHex, rivalOrder, rivalBrandColorsById } =
    params;
  if (flights.length === 0) {
    return [];
  }

  const [accR, accG, accB] = parseMapHexToRgb(accentColorHex);
  const ownColor: readonly [number, number, number, number] = [accR, accG, accB, 255];
  const highlightedRivals = new Set<string>(layerPrefs.highlightedRivalIds);

  const out: MapFlightView[] = [];
  for (const flt of flights) {
    if (flt.status !== undefined && flt.status !== 'airborne') continue;
    if (flt.relationship === 'own' && !layerPrefs.showOwn) continue;
    if (flt.relationship === 'partner' && !layerPrefs.showPartner) continue;
    if (flt.relationship === 'rival' && !layerPrefs.showRival) continue;

    const orig = airportById.get(flt.originId);
    const dest = airportById.get(flt.destinationId);
    if (!orig || !dest) continue;

    const isOwnFerry = flt.relationship === 'own' && flt.isFerry === true;
    let colorRgba: readonly [number, number, number, number];
    if (isOwnFerry) {
      colorRgba = OWN_FERRY_FLIGHT_RGBA;
    } else if (flt.relationship === 'own') {
      colorRgba = ownColor;
    } else if (flt.relationship === 'partner') {
      colorRgba = PARTNER_FLIGHT_RGBA;
    } else if (highlightedRivals.has(flt.airlineId)) {
      const [rr, rg, rb] = resolveRivalHighlightRgb(
        flt.airlineId,
        rivalOrder,
        rivalBrandColorsById,
      );
      colorRgba = [rr, rg, rb, 245];
    } else {
      colorRgba = ORDINARY_RIVAL_FLIGHT_RGBA;
    }

    const tailTag = flt.relationship === 'own' && flt.aircraftId ? ` (${flt.aircraftId})` : '';
    const ferryTag = isOwnFerry ? ' [Ferry]' : '';

    out.push({
      id: flt.occurrenceId,
      serviceId: flt.serviceId,
      label: `${flt.airlineName}${tailTag} · ${orig.iataCode}→${dest.iataCode}${ferryTag}`,
      origin: { lon: orig.lon, lat: orig.lat },
      destination: { lon: dest.lon, lat: dest.lat },
      departureMinute: flt.departureMinute,
      arrivalMinute: flt.arrivalMinute,
      cruiseAltitudeMeters: flt.relationship === 'own' ? 14_000 : 10_500,
      status: 'airborne',
      isPlayerOwned: flt.relationship === 'own',
      colorRgba,
    });
  }

  return out;
}

/**
 * Counts how many replay flights are simultaneously airborne at `absoluteSimMinute`.
 */
export function countAirborneReplayFlightsAtMinute(
  flights: readonly MapFlightView[],
  absoluteSimMinute: number,
): number {
  let count = 0;
  for (const flt of flights) {
    if (absoluteSimMinute >= flt.departureMinute && absoluteSimMinute <= flt.arrivalMinute) {
      count += 1;
    }
  }
  return count;
}

/**
 * Formats the active replay timestamp in the player's chosen `24h | 12h` format and `UTC | Home Base Local`
 * offset using the cached `Intl.DateTimeFormat` helpers (no browser timezone/DST leakage).
 */
export function formatReplayClockDisplay(params: {
  readonly absoluteSimMinute: number;
  readonly tzMode: ReplayTimezoneMode;
  readonly homeBaseUtcOffsetMinutes: number;
  readonly locale: SupportedLocale;
  readonly timeFormat: TimeDisplayFormat;
}): {
  readonly weekdayText: string;
  readonly timeText: string;
  readonly tzLabel: string;
} {
  const utcOffset = params.tzMode === 'base_local' ? params.homeBaseUtcOffsetMinutes : 0;
  const formatted = formatAirportLocalTime(
    asSimMinute(Math.max(0, Math.floor(params.absoluteSimMinute))),
    asUtcOffsetMinutes(utcOffset),
    params.locale,
    params.timeFormat,
  );
  return {
    weekdayText: formatted.weekdayText,
    timeText: formatted.timeText,
    tzLabel: params.tzMode === 'utc' ? 'UTC' : formatted.offsetText,
  };
}
