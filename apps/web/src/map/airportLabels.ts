import type { MapAirportView, MapLabelMode, MapRouteView } from './types.js';

export const MULTI_AIRPORT_CITY_RADIUS_KM = 100;
export const CITY_DISAMBIGUATION_MIN_ZOOM = 6;
export const AIRPORT_DOT_FADE_ZOOM_SPAN = 0.6;

export const SPATIAL_DOT_BANDS = [
  { minZoom: 0, minDistanceKm: 800, maxHubRank: 200 },
  { minZoom: 2.0, minDistanceKm: 400, maxHubRank: 600 },
  { minZoom: 3.4, minDistanceKm: 180, maxHubRank: 1_400 },
  { minZoom: 4.8, minDistanceKm: 60, maxHubRank: Number.POSITIVE_INFINITY },
] as const;

export const METRO_LOCAL_DOT_MIN_ZOOM = 6.0;

export type AirportDotTier = 1 | 2 | 3 | 4;

export interface AirportDotVisualMeta {
  readonly dotTier: AirportDotTier;
  readonly dotMinZoom: number;
  readonly isBase: boolean;
  readonly isPlannedBase: boolean;
  readonly isRouteEndpoint: boolean;
  readonly isSelected: boolean;
  readonly isHovered: boolean;
  readonly sortKey: number;
}

const EARTH_RADIUS_KM = 6371.0088;
const DEG_TO_RAD = Math.PI / 180;

const PRIORITY_SELECTED = 1_000_000_000;
const PRIORITY_HOVERED = 900_000_000;
const PRIORITY_PLAYER_BASE = 500_000_000;
const PRIORITY_PLANNED_BASE = 450_000_000;

export const PLANNED_BASE_LABEL_COLOR_RGBA = [234, 179, 8, 255] as const;

export type AirportLabelTier = 'selected' | 'hovered' | 'base' | 'plannedBase' | 'normal';

export interface MultiAirportCityGroup {
  readonly groupKey: string;
  readonly country: string;
  readonly normalizedCity: string;
  readonly primaryAirportId: string;
  readonly memberIds: readonly string[];
}

export interface MultiAirportCityIndex {
  readonly groupsByAirportId: ReadonlyMap<string, MultiAirportCityGroup>;
  readonly hubRankByAirportId: ReadonlyMap<string, number>;
  readonly hubScoreByAirportId: ReadonlyMap<string, number>;
}

export interface ScreenBox2D {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
}

export interface VisibleAirportLabel {
  readonly id: string;
  readonly airportId: string;
  readonly lon: number;
  readonly lat: number;
  readonly text: string;
  readonly tier: AirportLabelTier;
  readonly priority: number;
  readonly size: number;
  readonly color: readonly [number, number, number, number];
  readonly screenX: number;
  readonly screenY: number;
  readonly box: ScreenBox2D;
}

export interface SelectVisibleAirportLabelsParams {
  readonly airports: readonly MapAirportView[];
  readonly cityIndex: MultiAirportCityIndex;
  readonly labelMode: MapLabelMode;
  readonly zoom: number;
  readonly selectedAirportId?: string | null;
  readonly hoveredAirportId?: string | null;
  readonly baseAirportIds?: ReadonlySet<string>;
  readonly plannedBaseAirportIds?: ReadonlySet<string>;
  readonly project: (lon: number, lat: number) => { readonly x: number; readonly y: number } | null;
  readonly viewport?: { readonly width: number; readonly height: number };
  readonly maxVisibleLabels?: number;
  /** Optional semantic accent RGBA for player base labels (defaults to Champagne #C9A66B). */
  readonly accentColorRgba?: readonly [number, number, number, number];
}

/**
 * Normalizes a city name for case-insensitive, diacritic-insensitive, whitespace-collapsed matching.
 */
export function normalizeCityName(city: string): string {
  return city
    .trim()
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ');
}

/**
 * Great-circle Haversine distance in kilometers for UI airport grouping.
 */
export function greatCircleDistanceKm(
  a: { readonly lon: number; readonly lat: number },
  b: { readonly lon: number; readonly lat: number },
): number {
  const lat1 = a.lat * DEG_TO_RAD;
  const lat2 = b.lat * DEG_TO_RAD;
  const dLat = (b.lat - a.lat) * DEG_TO_RAD;
  const dLon = (b.lon - a.lon) * DEG_TO_RAD;
  const sinHalfLat = Math.sin(dLat / 2);
  const sinHalfLon = Math.sin(dLon / 2);
  const h =
    sinHalfLat * sinHalfLat +
    Math.cos(lat1) * Math.cos(lat2) * sinHalfLon * sinHalfLon;
  const clamped = Math.min(1, Math.max(0, h));
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.sqrt(clamped));
}

/**
 * Deterministic hub prominence score derived strictly from airport capacity & catchment population.
 * Active routes intentionally do NOT influence this score.
 */
export function computeAirportHubScore(airport: MapAirportView): number {
  const mph = Math.max(0, airport.movementsPerHour ?? 0);
  const pop = Math.max(0, airport.populationCatchment ?? 0);
  return Math.round(mph * 10 + Math.min(500, pop / 50_000));
}

function compareAirportTieBreak(a: MapAirportView, b: MapAirportView): number {
  if (a.iataCode < b.iataCode) return -1;
  if (a.iataCode > b.iataCode) return 1;
  if (a.id < b.id) return -1;
  if (a.id > b.id) return 1;
  return 0;
}

/**
 * Derives the player airline's base airport IDs (authoritative `operatingBaseIds` when provided,
 * falling back to primary `homeAirportId` + any distinct non-sold fleet maintenance bases +
 * optional additional hub/base IDs).
 */
export function derivePlayerBaseAirportIds(params: {
  readonly homeAirportId: string;
  readonly operatingBaseIds?: readonly string[];
  readonly fleet?: readonly { readonly maintenanceBaseId: string; readonly lifecycle?: string }[];
  readonly additionalBaseAirportIds?: readonly string[];
}): ReadonlySet<string> {
  const ids = new Set<string>();
  if (params.operatingBaseIds && params.operatingBaseIds.length > 0) {
    for (const baseId of params.operatingBaseIds) {
      if (baseId) {
        ids.add(baseId);
      }
    }
  } else if (params.homeAirportId) {
    ids.add(params.homeAirportId);
  }
  if (params.fleet) {
    for (const ac of params.fleet) {
      if (ac.lifecycle === 'sold') continue;
      if (ac.maintenanceBaseId) {
        ids.add(ac.maintenanceBaseId);
      }
    }
  }
  if (params.additionalBaseAirportIds) {
    for (const baseId of params.additionalBaseAirportIds) {
      if (baseId) {
        ids.add(baseId);
      }
    }
  }
  return ids;
}

/**
 * Precomputes hub scores, hub ranks, and multi-airport city clusters where airports share
 * `(country, normalizedCity)` and lie within `radiusKm` (default 100 km).
 */
export function buildMultiAirportCityIndex(
  airports: readonly MapAirportView[],
  radiusKm: number = MULTI_AIRPORT_CITY_RADIUS_KM,
): MultiAirportCityIndex {
  const hubScoreByAirportId = new Map<string, number>();
  for (const ap of airports) {
    hubScoreByAirportId.set(ap.id, computeAirportHubScore(ap));
  }

  const ranked = [...airports].sort((a, b) => {
    const scoreDiff = (hubScoreByAirportId.get(b.id) ?? 0) - (hubScoreByAirportId.get(a.id) ?? 0);
    if (scoreDiff !== 0) return scoreDiff;
    return compareAirportTieBreak(a, b);
  });

  const hubRankByAirportId = new Map<string, number>();
  for (let i = 0; i < ranked.length; i += 1) {
    const ap = ranked[i];
    if (ap) {
      hubRankByAirportId.set(ap.id, i);
    }
  }

  const buckets = new Map<string, MapAirportView[]>();
  for (const ap of airports) {
    const normCity = normalizeCityName(ap.city);
    if (!normCity) continue;
    const countryKey = (ap.country ?? '').trim().toUpperCase();
    const bucketKey = `${countryKey}::${normCity}`;
    const list = buckets.get(bucketKey);
    if (list) {
      list.push(ap);
    } else {
      buckets.set(bucketKey, [ap]);
    }
  }

  const groupsByAirportId = new Map<string, MultiAirportCityGroup>();

  for (const [bucketKey, members] of buckets.entries()) {
    if (members.length < 2) continue;
    const visited = new Uint8Array(members.length);

    for (let i = 0; i < members.length; i += 1) {
      if (visited[i] === 1) continue;
      const component: MapAirportView[] = [];
      const queue: number[] = [i];
      visited[i] = 1;

      while (queue.length > 0) {
        const curIdx = queue.shift();
        if (curIdx === undefined) break;
        const cur = members[curIdx];
        if (!cur) continue;
        component.push(cur);

        for (let j = 0; j < members.length; j += 1) {
          if (visited[j] === 1) continue;
          const other = members[j];
          if (!other) continue;
          if (greatCircleDistanceKm(cur, other) <= radiusKm) {
            visited[j] = 1;
            queue.push(j);
          }
        }
      }

      if (component.length < 2) continue;

      component.sort((a, b) => {
        const scoreDiff =
          (hubScoreByAirportId.get(b.id) ?? 0) - (hubScoreByAirportId.get(a.id) ?? 0);
        if (scoreDiff !== 0) return scoreDiff;
        return compareAirportTieBreak(a, b);
      });

      const primary = component[0];
      if (!primary) continue;
      const country = (primary.country ?? '').trim().toUpperCase();
      const normalizedCity = normalizeCityName(primary.city);
      const group: MultiAirportCityGroup = {
        groupKey: `${bucketKey}#${primary.id}`,
        country,
        normalizedCity,
        primaryAirportId: primary.id,
        memberIds: component.map((ap) => ap.id),
      };

      for (const ap of component) {
        groupsByAirportId.set(ap.id, group);
      }
    }
  }

  return {
    groupsByAirportId,
    hubRankByAirportId,
    hubScoreByAirportId,
  };
}

/**
 * Formats the display text for an airport label according to `labelMode`, `zoom`,
 * multi-airport city grouping, selection/hover state, and player base membership.
 * Returns `null` when the label should be suppressed.
 */
export function formatAirportLabelText(params: {
  readonly airport: MapAirportView;
  readonly cityIndex: MultiAirportCityIndex;
  readonly labelMode: MapLabelMode;
  readonly zoom: number;
  readonly isSelectedOrHovered: boolean;
  readonly isPlayerBase: boolean;
}): string | null {
  const { airport, cityIndex, labelMode, zoom, isSelectedOrHovered, isPlayerBase } = params;
  const city = airport.city.trim();

  if (labelMode === 'none') {
    if (!isSelectedOrHovered) {
      return null;
    }
    return city ? `${city} (${airport.iataCode})` : airport.iataCode;
  }

  if (labelMode === 'iata') {
    return airport.iataCode;
  }

  if (labelMode === 'icao') {
    const icao = airport.icaoCode?.trim();
    return icao && icao.length > 0 ? icao : airport.iataCode;
  }

  // `city` mode
  if (!city) {
    return airport.iataCode;
  }

  const group = cityIndex.groupsByAirportId.get(airport.id);
  if (!group) {
    return city;
  }

  const isPrimary = group.primaryAirportId === airport.id;
  if (zoom < CITY_DISAMBIGUATION_MIN_ZOOM) {
    if (!isPrimary && !isSelectedOrHovered && !isPlayerBase) {
      return null;
    }
    if (isSelectedOrHovered || (!isPrimary && isPlayerBase)) {
      return `${city} (${airport.iataCode})`;
    }
    return city;
  }

  return `${city} (${airport.iataCode})`;
}

/**
 * Computes deterministic display priority:
 * selected > hovered > player base(s) > normal hub score.
 */
export function computeAirportLabelPriority(params: {
  readonly airport: MapAirportView;
  readonly hubScore: number;
  readonly isSelected: boolean;
  readonly isHovered: boolean;
  readonly isPlayerBase: boolean;
  readonly isPlannedBase?: boolean;
}): { readonly tier: AirportLabelTier; readonly priority: number } {
  const { hubScore, isSelected, isHovered, isPlayerBase, isPlannedBase = false } = params;
  if (isSelected) {
    return { tier: 'selected', priority: PRIORITY_SELECTED + hubScore };
  }
  if (isHovered) {
    return { tier: 'hovered', priority: PRIORITY_HOVERED + hubScore };
  }
  if (isPlayerBase) {
    return { tier: 'base', priority: PRIORITY_PLAYER_BASE + hubScore };
  }
  if (isPlannedBase) {
    return { tier: 'plannedBase', priority: PRIORITY_PLANNED_BASE + hubScore };
  }
  return { tier: 'normal', priority: hubScore };
}

/**
 * Progressive zoom-tiered eligibility for normal airports.
 * Selected, hovered, and player base airports bypass zoom-tier culling.
 */
export function isNormalAirportEligibleAtZoom(
  hubRank: number,
  hubScore: number,
  zoom: number,
): boolean {
  if (zoom >= 6.5) return true;
  if (zoom >= 5.0) return hubRank < 900 || hubScore >= 300;
  if (zoom >= 3.5) return hubRank < 320 || hubScore >= 550;
  if (zoom >= 2.2) return hubRank < 120 || hubScore >= 850;
  return hubRank < 45 || hubScore >= 1_100;
}

function estimateTextWidthPx(text: string, fontSizePx: number): number {
  let width = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    // Approximate CJK / wide glyphs as 1.05x font size, Latin/digits as 0.62x
    width += code >= 0x2e80 ? fontSizePx * 1.05 : fontSizePx * 0.62;
  }
  return width + 10;
}

function computeLabelScreenBox(
  screenX: number,
  screenY: number,
  text: string,
  fontSizePx: number,
): ScreenBox2D {
  const width = estimateTextWidthPx(text, fontSizePx);
  const height = fontSizePx + 6;
  const padX = 4;
  const padY = 3;
  // TextLayer uses getPixelOffset: [0, 12], centered horizontally around screenX
  const centerY = screenY + 12;
  return {
    minX: screenX - width / 2 - padX,
    maxX: screenX + width / 2 + padX,
    minY: centerY - height / 2 - padY,
    maxY: centerY + height / 2 + padY,
  };
}

function boxesOverlap(a: ScreenBox2D, b: ScreenBox2D): boolean {
  return a.minX < b.maxX && a.maxX > b.minX && a.minY < b.maxY && a.maxY > b.minY;
}

function getTierVisuals(
  tier: AirportLabelTier,
  accentColorRgba: readonly [number, number, number, number] = [201, 166, 107, 255],
): {
  readonly size: number;
  readonly color: readonly [number, number, number, number];
} {
  switch (tier) {
    case 'selected':
      return { size: 12, color: [245, 245, 245, 255] };
    case 'hovered':
      return { size: 12, color: [232, 232, 232, 255] };
    case 'base':
      return { size: 11.5, color: accentColorRgba };
    case 'plannedBase':
      return { size: 11.5, color: PLANNED_BASE_LABEL_COLOR_RGBA };
    case 'normal':
      return { size: 10.5, color: [214, 214, 214, 235] };
  }
}

/**
 * Selects visible airport labels using deterministic priority ordering, zoom-tiered eligibility,
 * multi-airport city disambiguation, and 2D screen-space bounding-box collision suppression.
 */
export function selectVisibleAirportLabels(
  params: SelectVisibleAirportLabelsParams,
): readonly VisibleAirportLabel[] {
  const {
    airports,
    cityIndex,
    labelMode,
    zoom,
    selectedAirportId = null,
    hoveredAirportId = null,
    baseAirportIds,
    plannedBaseAirportIds,
    project,
    viewport,
    maxVisibleLabels = 140,
    accentColorRgba,
  } = params;

  interface Candidate {
    readonly airport: MapAirportView;
    readonly text: string;
    readonly tier: AirportLabelTier;
    readonly priority: number;
    readonly size: number;
    readonly color: readonly [number, number, number, number];
    readonly screenX: number;
    readonly screenY: number;
    readonly box: ScreenBox2D;
  }

  const candidates: Candidate[] = [];
  const marginX = 90;
  const marginY = 48;

  for (const airport of airports) {
    const isSelected = selectedAirportId !== null && airport.id === selectedAirportId;
    const isHovered = hoveredAirportId !== null && airport.id === hoveredAirportId;
    const isSelectedOrHovered = isSelected || isHovered;
    const isPlayerBase = baseAirportIds !== undefined && baseAirportIds.has(airport.id);
    const isPlannedBase =
      !isPlayerBase &&
      plannedBaseAirportIds !== undefined &&
      plannedBaseAirportIds.has(airport.id);

    const hubScore = cityIndex.hubScoreByAirportId.get(airport.id) ?? computeAirportHubScore(airport);
    const hubRank = cityIndex.hubRankByAirportId.get(airport.id) ?? Number.MAX_SAFE_INTEGER;

    if (!isSelectedOrHovered && !isPlayerBase && !isPlannedBase) {
      if (labelMode === 'none') continue;
      if (!isNormalAirportEligibleAtZoom(hubRank, hubScore, zoom)) continue;
    }

    const text = isPlannedBase
      ? airport.iataCode
      : formatAirportLabelText({
          airport,
          cityIndex,
          labelMode,
          zoom,
          isSelectedOrHovered,
          isPlayerBase,
        });
    if (text === null) continue;

    const projected = project(airport.lon, airport.lat);
    if (!projected || !Number.isFinite(projected.x) || !Number.isFinite(projected.y)) {
      continue;
    }
    if (viewport) {
      if (
        projected.x < -marginX ||
        projected.x > viewport.width + marginX ||
        projected.y < -marginY ||
        projected.y > viewport.height + marginY
      ) {
        continue;
      }
    }

    const { tier, priority } = computeAirportLabelPriority({
      airport,
      hubScore,
      isSelected,
      isHovered,
      isPlayerBase,
      isPlannedBase,
    });
    const visuals = getTierVisuals(tier, accentColorRgba);
    const box = computeLabelScreenBox(projected.x, projected.y, text, visuals.size);

    candidates.push({
      airport,
      text,
      tier,
      priority,
      size: visuals.size,
      color: visuals.color,
      screenX: projected.x,
      screenY: projected.y,
      box,
    });
  }

  candidates.sort((a, b) => {
    if (b.priority !== a.priority) return b.priority - a.priority;
    return compareAirportTieBreak(a.airport, b.airport);
  });

  const accepted: VisibleAirportLabel[] = [];
  const acceptedBoxes: ScreenBox2D[] = [];

  for (const cand of candidates) {
    if (accepted.length >= maxVisibleLabels && cand.tier === 'normal') {
      continue;
    }

    const alwaysShow = cand.tier === 'selected' || cand.tier === 'hovered';
    if (!alwaysShow) {
      let collided = false;
      for (const existing of acceptedBoxes) {
        if (boxesOverlap(cand.box, existing)) {
          collided = true;
          break;
        }
      }
      if (collided) continue;
    }

    acceptedBoxes.push(cand.box);
    accepted.push({
      id: `ap-lbl-${cand.airport.id}`,
      airportId: cand.airport.id,
      lon: cand.airport.lon,
      lat: cand.airport.lat,
      text: cand.text,
      tier: cand.tier,
      priority: cand.priority,
      size: cand.size,
      color: cand.color,
      screenX: cand.screenX,
      screenY: cand.screenY,
      box: cand.box,
    });
  }

  return accepted;
}

/**
 * Classifies an airport into a visual dot tier (1..4) and base reveal zoom from its deterministic `hubRank`.
 * - Tier 1 (top 150 global hubs): always visible (`dotMinZoom = 0`)
 * - Tier 2 (ranks 151..650): reveals at `dotMinZoom = 2.5`
 * - Tier 3 (ranks 651..1,600): reveals at `dotMinZoom = 4.2`
 * - Tier 4 (remaining regional/commuter): reveals at `dotMinZoom = 5.8`
 */
export function classifyAirportDotTier(hubRank: number): {
  readonly dotTier: AirportDotTier;
  readonly baseDotMinZoom: number;
} {
  if (hubRank < 150) {
    return { dotTier: 1, baseDotMinZoom: 0 };
  }
  if (hubRank < 650) {
    return { dotTier: 2, baseDotMinZoom: 2.5 };
  }
  if (hubRank < 1_600) {
    return { dotTier: 3, baseDotMinZoom: 4.2 };
  }
  return { dotTier: 4, baseDotMinZoom: 5.8 };
}

/**
 * Collects all origin and destination airport IDs touched by active routes so route arcs
 * never terminate in blank space at low zoom levels.
 */
export function collectActiveRouteEndpointIds(
  routes: readonly MapRouteView[],
): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const route of routes) {
    if (route.active === false) continue;
    ids.add(route.originId);
    ids.add(route.destinationId);
  }
  return ids;
}

/**
 * Precomputes spatially thinned `dotMinZoom` values using a deterministic greedy Haversine spacing pass:
 * - `0` (Global): `baseAirportIds` seeded first, then `hubRank < 200` at >= 800 km spacing
 * - `2.0` (Sub-Global): remaining `hubRank < 600` at >= 400 km from all `zoom <= 2.0` airports
 * - `3.4` (Continental): remaining `hubRank < 1,400` at >= 180 km from all `zoom <= 3.4` airports
 * - `4.8` (Regional): remaining airports at >= 60 km from all `zoom <= 4.8` airports
 * - `6.0` (Metro / Local): all remaining co-terminals and nearby commuter fields
 */
export function computeSpatiallyThinnedDotMinZooms(
  airports: readonly MapAirportView[],
  cityIndex: MultiAirportCityIndex,
  baseAirportIds?: ReadonlySet<string>,
): ReadonlyMap<string, number> {
  const result = new Map<string, number>();
  if (airports.length === 0) {
    return result;
  }

  const ranked = [...airports].sort((a, b) => {
    const rankA = cityIndex.hubRankByAirportId.get(a.id) ?? Number.MAX_SAFE_INTEGER;
    const rankB = cityIndex.hubRankByAirportId.get(b.id) ?? Number.MAX_SAFE_INTEGER;
    if (rankA !== rankB) return rankA - rankB;
    return compareAirportTieBreak(a, b);
  });

  const accepted: { readonly lon: number; readonly lat: number }[] = [];

  const isFarEnough = (
    candidate: { readonly lon: number; readonly lat: number },
    minDistanceKm: number,
  ): boolean => {
    // Fast latitude prefilter (~111 km per degree) before exact Haversine
    const latDegThreshold = minDistanceKm / 110.574;
    for (let i = 0; i < accepted.length; i += 1) {
      const other = accepted[i];
      if (!other) continue;
      if (Math.abs(candidate.lat - other.lat) > latDegThreshold) {
        continue;
      }
      if (greatCircleDistanceKm(candidate, other) < minDistanceKm) {
        return false;
      }
    }
    return true;
  };

  // Seed Global (dotMinZoom = 0) with player home base(s) first so chosen secondary bases claim their metro slot cleanly
  if (baseAirportIds && baseAirportIds.size > 0) {
    for (const ap of ranked) {
      if (!baseAirportIds.has(ap.id)) continue;
      result.set(ap.id, 0);
      accepted.push({ lon: ap.lon, lat: ap.lat });
    }
  }

  for (const band of SPATIAL_DOT_BANDS) {
    for (const ap of ranked) {
      if (result.has(ap.id)) continue;
      const hubRank = cityIndex.hubRankByAirportId.get(ap.id) ?? Number.MAX_SAFE_INTEGER;
      if (hubRank >= band.maxHubRank) continue;
      if (isFarEnough(ap, band.minDistanceKm)) {
        result.set(ap.id, band.minZoom);
        accepted.push({ lon: ap.lon, lat: ap.lat });
      }
    }
  }

  for (const ap of ranked) {
    if (!result.has(ap.id)) {
      result.set(ap.id, METRO_LOCAL_DOT_MIN_ZOOM);
    }
  }

  return result;
}

/**
 * Computes zoom-reveal threshold and deterministic draw order (`sortKey`, ascending) for an airport dot.
 * Player bases, selected/hovered airports, and active route endpoints remain visible at all zooms (`dotMinZoom = 0`),
 * while small regional dots always draw underneath major hubs, player bases, and selected/hovered markers.
 */
export function computeAirportDotVisualMeta(params: {
  readonly airport: MapAirportView;
  readonly cityIndex: MultiAirportCityIndex;
  readonly dotMinZoomByAirportId?: ReadonlyMap<string, number>;
  readonly baseAirportIds?: ReadonlySet<string>;
  readonly plannedBaseAirportIds?: ReadonlySet<string>;
  readonly activeRouteEndpointIds?: ReadonlySet<string>;
  readonly selectedAirportId?: string | null;
  readonly hoveredAirportId?: string | null;
}): AirportDotVisualMeta {
  const {
    airport,
    cityIndex,
    dotMinZoomByAirportId,
    baseAirportIds,
    plannedBaseAirportIds,
    activeRouteEndpointIds,
    selectedAirportId = null,
    hoveredAirportId = null,
  } = params;

  const hubRank = cityIndex.hubRankByAirportId.get(airport.id) ?? Number.MAX_SAFE_INTEGER;
  const hubScore = cityIndex.hubScoreByAirportId.get(airport.id) ?? computeAirportHubScore(airport);
  const { dotTier, baseDotMinZoom } = classifyAirportDotTier(hubRank);

  const isBase = baseAirportIds !== undefined && baseAirportIds.has(airport.id);
  const isPlannedBase =
    !isBase && plannedBaseAirportIds !== undefined && plannedBaseAirportIds.has(airport.id);
  const isRouteEndpoint =
    activeRouteEndpointIds !== undefined && activeRouteEndpointIds.has(airport.id);
  const isSelected = selectedAirportId !== null && airport.id === selectedAirportId;
  const isHovered = hoveredAirportId !== null && airport.id === hoveredAirportId;

  const alwaysVisible = isSelected || isHovered || isBase || isPlannedBase || isRouteEndpoint;
  const thinnedMinZoom = dotMinZoomByAirportId?.get(airport.id) ?? baseDotMinZoom;
  const dotMinZoom = alwaysVisible ? 0 : thinnedMinZoom;

  let sortKey: number;
  if (isSelected) {
    sortKey = 900_000 + hubScore;
  } else if (isHovered) {
    sortKey = 800_000 + hubScore;
  } else if (isBase) {
    sortKey = 600_000 + hubScore;
  } else if (isPlannedBase) {
    sortKey = 550_000 + hubScore;
  } else {
    const tierBase = (5 - dotTier) * 100_000;
    sortKey = tierBase + hubScore;
  }

  return {
    dotTier,
    dotMinZoom,
    isBase,
    isPlannedBase,
    isRouteEndpoint,
    isSelected,
    isHovered,
    sortKey,
  };
}

/**
 * Returns whether an airport dot with `dotMinZoom` is currently visible and pickable at `zoom`.
 */
export function isAirportDotVisibleAtZoom(dotMinZoom: number, zoom: number): boolean {
  return zoom >= dotMinZoom;
}

/**
 * Picks the topmost visible airport ID from hit-tested MapLibre features at the active zoom level,
 * ignoring hidden dots (`zoom < dotMinZoom`) and breaking ties by highest `sortKey`.
 */
export function pickTopVisibleAirportId(
  features: readonly {
    readonly properties?: {
      readonly id?: unknown;
      readonly dotMinZoom?: unknown;
      readonly sortKey?: unknown;
    } | null;
  }[],
  zoom: number,
): string | null {
  let bestId: string | null = null;
  let bestSortKey = -Infinity;

  for (const feature of features) {
    const props = feature.properties;
    if (!props || typeof props.id !== 'string') continue;
    const minZoom = typeof props.dotMinZoom === 'number' ? props.dotMinZoom : 0;
    if (!isAirportDotVisibleAtZoom(minZoom, zoom)) continue;
    const sortKey = typeof props.sortKey === 'number' ? props.sortKey : 0;
    if (bestId === null || sortKey > bestSortKey) {
      bestId = props.id;
      bestSortKey = sortKey;
    }
  }

  return bestId;
}
