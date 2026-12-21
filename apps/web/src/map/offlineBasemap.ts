import type { Feature, FeatureCollection, GeoJsonProperties, LineString, Point, Polygon, Position } from 'geojson';
import type { ExpressionSpecification, StyleSpecification } from 'maplibre-gl';
import worldBasemapRaw from '../../../../data/fixtures/world-basemap-offline-v1.geojson?raw';
import {
  buildMultiAirportCityIndex,
  computeAirportDotVisualMeta,
  computeSpatiallyThinnedDotMinZooms,
  type MultiAirportCityIndex,
} from './airportLabels.js';
import { parseMapHexToRgb } from './colorUtils.js';
import type {
  FeasibilityAirportStatus,
  MapAirportView,
  MapProjectionMode,
} from './types.js';

export { parseMapHexToRgb };

export const BASEMAP_LAND_SOURCE_ID = 'offline-world-land';
export const BASEMAP_BORDERS_SOURCE_ID = 'offline-world-borders';
export const BASEMAP_GRATICULE_SOURCE_ID = 'offline-world-graticule';
export const COUNTRY_FILL_LAYER_ID = 'country-fill';
export const COUNTRY_COASTLINE_LAYER_ID = 'country-coastline';
export const COUNTRY_BORDERS_LAYER_ID = 'country-borders';
export const AIRPORTS_SOURCE_ID = 'world-airports';
export const AIRPORT_CLUSTER_LAYER_ID = 'airport-clusters';
export const AIRPORT_POINT_LAYER_ID = 'airport-points';
export const AIRPORT_HUB_HALO_LAYER_ID = 'airport-hub-halo';
export const AIRPORT_PLANNED_BASE_HALO_LAYER_ID = 'airport-planned-base-halo';
export const PLANNED_BASE_YELLOW_HEX = '#EAB308';

export interface OfflineCountryLabelAnchor {
  readonly id: string;
  readonly countryCode: string | null;
  readonly nameEn: string;
  readonly nameZh: string;
  readonly labelRank: number;
  readonly lon: number;
  readonly lat: number;
}

export interface ParsedOfflineBasemap {
  readonly countries: FeatureCollection<Polygon>;
  readonly borders: FeatureCollection<LineString>;
  readonly labels: readonly OfflineCountryLabelAnchor[];
}

export interface VisibleCountryLabelDatum {
  readonly id: string;
  readonly countryCode: string | null;
  readonly text: string;
  readonly lon: number;
  readonly lat: number;
  readonly labelRank: number;
  readonly size: number;
  readonly highlighted: boolean;
}

export function normalizeIso2CountryCode(country: string | null | undefined): string | null {
  if (!country) {
    return null;
  }
  const normalized = country.trim().toUpperCase();
  return /^[A-Z]{2}$/.test(normalized) ? normalized : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseCoord(coord: unknown): Position {
  if (
    !Array.isArray(coord) ||
    coord.length < 2 ||
    typeof coord[0] !== 'number' ||
    !Number.isFinite(coord[0]) ||
    typeof coord[1] !== 'number' ||
    !Number.isFinite(coord[1])
  ) {
    throw new Error('Invalid offline basemap coordinate: expected finite [lon, lat]');
  }
  return [coord[0], coord[1]];
}

function parseRing(ring: unknown): Position[] {
  if (!Array.isArray(ring) || ring.length < 4) {
    throw new Error('Invalid offline basemap ring: expected at least 4 coordinates');
  }
  return ring.map(parseCoord);
}

function parseLine(line: unknown): Position[] {
  if (!Array.isArray(line) || line.length < 2) {
    throw new Error('Invalid offline basemap line: expected at least 2 coordinates');
  }
  return line.map(parseCoord);
}

function parsePolygonRings(coordinates: unknown): Position[][] {
  if (!Array.isArray(coordinates) || coordinates.length === 0) {
    throw new Error('Invalid offline basemap polygon: expected non-empty rings array');
  }
  return coordinates.map(parseRing);
}

/**
 * Parses and validates an offline world basemap GeoJSON payload, partitioning all three
 * feature kinds (`country` polygons, `border` lines, and `country_label` points) while
 * rejecting genuinely invalid or unsupported geometry types.
 */
export function parseOfflineBasemapGeoJson(rawGeoJson: string): ParsedOfflineBasemap {
  const parsed: unknown = JSON.parse(rawGeoJson);
  if (!isRecord(parsed) || parsed.type !== 'FeatureCollection' || !Array.isArray(parsed.features)) {
    throw new Error('Invalid offline basemap GeoJSON: expected a FeatureCollection');
  }

  const countries: Feature<Polygon>[] = [];
  const borders: Feature<LineString>[] = [];
  const labels: OfflineCountryLabelAnchor[] = [];

  for (let idx = 0; idx < parsed.features.length; idx += 1) {
    const rawFeature: unknown = parsed.features[idx];
    if (!isRecord(rawFeature) || rawFeature.type !== 'Feature' || !isRecord(rawFeature.geometry)) {
      throw new Error('Invalid offline basemap feature: expected Feature with geometry');
    }

    const properties: GeoJsonProperties = isRecord(rawFeature.properties)
      ? { ...rawFeature.properties }
      : null;
    const featureKind =
      properties && typeof properties.featureKind === 'string' ? properties.featureKind : null;
    const { type: geometryType, coordinates } = rawFeature.geometry;

    if (geometryType === 'Polygon') {
      if (featureKind === null || featureKind === 'country') {
        countries.push({
          type: 'Feature',
          properties,
          geometry: {
            type: 'Polygon',
            coordinates: parsePolygonRings(coordinates),
          },
        });
      }
    } else if (geometryType === 'MultiPolygon') {
      if (!Array.isArray(coordinates) || coordinates.length === 0) {
        throw new Error('Invalid offline basemap MultiPolygon: expected non-empty polygons array');
      }
      if (featureKind === null || featureKind === 'country') {
        for (const polygonCoords of coordinates) {
          countries.push({
            type: 'Feature',
            properties: properties ? { ...properties } : null,
            geometry: {
              type: 'Polygon',
              coordinates: parsePolygonRings(polygonCoords),
            },
          });
        }
      }
    } else if (geometryType === 'LineString') {
      const lineCoords = parseLine(coordinates);
      if (featureKind === null || featureKind === 'border') {
        borders.push({
          type: 'Feature',
          properties,
          geometry: {
            type: 'LineString',
            coordinates: lineCoords,
          },
        });
      }
    } else if (geometryType === 'MultiLineString') {
      if (!Array.isArray(coordinates) || coordinates.length === 0) {
        throw new Error('Invalid offline basemap MultiLineString: expected non-empty lines array');
      }
      for (const lineCoords of coordinates) {
        const parsedLine = parseLine(lineCoords);
        if (featureKind === null || featureKind === 'border') {
          borders.push({
            type: 'Feature',
            properties: properties ? { ...properties } : null,
            geometry: {
              type: 'LineString',
              coordinates: parsedLine,
            },
          });
        }
      }
    } else if (geometryType === 'Point') {
      const [lon, lat] = parseCoord(coordinates);
      if (featureKind === null || featureKind === 'country_label') {
        const rawCode =
          properties && typeof properties.countryCode === 'string'
            ? properties.countryCode
            : properties && typeof properties.country === 'string'
              ? properties.country
              : null;
        const countryCode = normalizeIso2CountryCode(rawCode);
        const nameEn =
          properties && typeof properties.nameEn === 'string'
            ? properties.nameEn.trim()
            : properties && typeof properties.name === 'string'
              ? properties.name.trim()
              : '';
        const nameZh =
          properties && typeof properties.nameZh === 'string' && properties.nameZh.trim().length > 0
            ? properties.nameZh.trim()
            : nameEn;
        const labelRank =
          properties && typeof properties.labelRank === 'number' && Number.isFinite(properties.labelRank)
            ? properties.labelRank
            : 5;
        if (nameEn.length > 0 || nameZh.length > 0) {
          labels.push({
            id: `country-lbl-${countryCode ?? String(idx)}-${String(idx)}`,
            countryCode,
            nameEn,
            nameZh,
            labelRank,
            lon: lon ?? 0,
            lat: lat ?? 0,
          });
        }
      }
    } else {
      throw new Error(`Unsupported offline basemap geometry type: ${String(geometryType)}`);
    }
  }

  return {
    countries: {
      type: 'FeatureCollection',
      features: countries,
    },
    borders: {
      type: 'FeatureCollection',
      features: borders,
    },
    labels,
  };
}

/**
 * Parses and validates an offline world landmass GeoJSON payload into `Polygon` features,
 * normalizing any `MultiPolygon` features so single-polygon consumers remain compatible.
 */
export function parseOfflineWorldLandGeoJson(rawGeoJson: string): FeatureCollection<Polygon> {
  return parseOfflineBasemapGeoJson(rawGeoJson).countries;
}

let cachedBuiltInBasemap: ParsedOfflineBasemap | null = null;

/**
 * Returns the parsed built-in offline basemap (`countries`, `borders`, `labels`) sourced from
 * `data/fixtures/world-basemap-offline-v1.geojson` and bundled inline with zero network requests.
 */
export function getOfflineBasemapData(): ParsedOfflineBasemap {
  cachedBuiltInBasemap ??= parseOfflineBasemapGeoJson(worldBasemapRaw);
  return cachedBuiltInBasemap;
}

/**
 * Offline world country polygons sourced from `data/fixtures/world-basemap-offline-v1.geojson`
 * and bundled inline so offline local play makes zero network requests.
 */
export function buildOfflineWorldLandGeoJson(): FeatureCollection<Polygon> {
  return getOfflineBasemapData().countries;
}

/**
 * Offline international land border lines sourced from `data/fixtures/world-basemap-offline-v1.geojson`.
 */
export function buildOfflineWorldBordersGeoJson(): FeatureCollection<LineString> {
  return getOfflineBasemapData().borders;
}

/**
 * Offline bilingual country label anchor points sourced from `data/fixtures/world-basemap-offline-v1.geojson`.
 */
export function getOfflineCountryLabels(): readonly OfflineCountryLabelAnchor[] {
  return getOfflineBasemapData().labels;
}

export function maxCountryLabelRankForZoom(zoom: number): number {
  if (zoom < 1.1) return 0;
  if (zoom < 2.2) return 2;
  if (zoom < 3.4) return 3;
  if (zoom < 4.6) return 4;
  if (zoom < 5.8) return 5;
  return 7;
}

export function selectVisibleCountryLabels(
  anchors: readonly OfflineCountryLabelAnchor[],
  options: {
    readonly locale: 'en' | 'zh-CN';
    readonly zoom: number;
    readonly highlightedCountryIso2?: string | null;
    readonly isVisible?: (lon: number, lat: number) => boolean;
  },
): readonly VisibleCountryLabelDatum[] {
  const maxRank = maxCountryLabelRankForZoom(options.zoom);
  const highlightedIso2 = normalizeIso2CountryCode(options.highlightedCountryIso2);
  if (maxRank === 0 && !highlightedIso2) {
    return [];
  }

  const results: VisibleCountryLabelDatum[] = [];
  for (const anchor of anchors) {
    const highlighted =
      highlightedIso2 !== null &&
      anchor.countryCode !== null &&
      anchor.countryCode === highlightedIso2;
    if (!highlighted && anchor.labelRank > maxRank) {
      continue;
    }
    if (options.isVisible && !options.isVisible(anchor.lon, anchor.lat)) {
      continue;
    }
    const text = options.locale === 'zh-CN' ? anchor.nameZh || anchor.nameEn : anchor.nameEn || anchor.nameZh;
    if (!text) continue;
    results.push({
      id: anchor.id,
      countryCode: anchor.countryCode,
      text,
      lon: anchor.lon,
      lat: anchor.lat,
      labelRank: anchor.labelRank,
      size: highlighted ? 12.5 : anchor.labelRank <= 2 ? 11.5 : anchor.labelRank <= 4 ? 10.5 : 9.5,
      highlighted,
    });
  }
  return results;
}

export function buildCountryFillColorExpression(
  highlightedCountryIso2: string | null,
): ExpressionSpecification {
  // Neutral Graphite Dark landmasses (UI_DESIGN_v0.2.2 §2.1 & §4.3 — zero navy/blue tint)
  const baseColorExpr: ExpressionSpecification = [
    'match',
    ['get', 'colorGroup'],
    0,
    '#1D1E21',
    1,
    '#1F2023',
    2,
    '#212225',
    3,
    '#1E1F22',
    4,
    '#202124',
    5,
    '#1C1D20',
    '#1F2023',
  ];

  const normalizedIso2 = normalizeIso2CountryCode(highlightedCountryIso2);
  if (!normalizedIso2) {
    return baseColorExpr;
  }

  return [
    'case',
    [
      'any',
      ['==', ['get', 'country'], normalizedIso2],
      ['==', ['get', 'countryCode'], normalizedIso2],
    ],
    '#2A2C30',
    baseColorExpr,
  ];
}

const DEFAULT_MAP_ACCENT_HEX = '#C9A66B';

export function buildAirportHubHaloFillColor(accentColorHex?: string): string {
  const [r, g, b] = parseMapHexToRgb(accentColorHex);
  return `rgba(${String(r)}, ${String(g)}, ${String(b)}, 0.22)`;
}

export function buildAirportHubHaloStrokeColor(accentColorHex?: string): string {
  const clean = (accentColorHex ?? DEFAULT_MAP_ACCENT_HEX).trim();
  return /^#[0-9A-Fa-f]{6}$/.test(clean) ? clean : DEFAULT_MAP_ACCENT_HEX;
}

export function buildAirportPointColorExpression(accentColorHex?: string): ExpressionSpecification {
  const accent = buildAirportHubHaloStrokeColor(accentColorHex);
  return [
    'case',
    ['==', ['get', 'isSelected'], 1],
    '#F5F5F5',
    ['==', ['get', 'isHovered'], 1],
    '#E8E8E8',
    ['==', ['get', 'feasibilityStatus'], 'reference_base'],
    accent,
    ['==', ['get', 'feasibilityStatus'], 'feasible_full'],
    '#34D399',
    ['==', ['get', 'feasibilityStatus'], 'payload_capped'],
    '#F59E0B',
    ['==', ['get', 'feasibilityStatus'], 'incompatible'],
    '#EF4444',
    ['==', ['get', 'feasibilityStatus'], 'out_of_range'],
    '#4B5563',
    ['==', ['get', 'isBase'], 1],
    accent,
    ['==', ['get', 'isPlannedBase'], 1],
    PLANNED_BASE_YELLOW_HEX,
    ['match', ['get', 'dotTier'], 1, '#D8D8D8', 2, '#9A9A9A', '#737373'],
  ];
}

/**
 * Generates a 30° latitude/longitude graticule GeoJSON for spatial reference on both globe and mercator views.
 */
export function buildOfflineGraticuleGeoJson(): FeatureCollection<LineString> {
  const features: FeatureCollection<LineString>['features'] = [];

  // Parallels every 30 degrees from -60 to +60 (plus equator highlight)
  for (let lat = -60; lat <= 60; lat += 30) {
    const coords: [number, number][] = [];
    for (let lon = -180; lon <= 180; lon += 10) {
      coords.push([lon, lat]);
    }
    features.push({
      type: 'Feature',
      properties: { kind: lat === 0 ? 'equator' : 'parallel', deg: lat },
      geometry: { type: 'LineString', coordinates: coords },
    });
  }

  // Meridians every 30 degrees from -180 to +150
  for (let lon = -180; lon < 180; lon += 30) {
    const coords: [number, number][] = [];
    for (let lat = -80; lat <= 80; lat += 10) {
      coords.push([lon, lat]);
    }
    features.push({
      type: 'Feature',
      properties: {
        kind: lon === 0 ? 'prime-meridian' : lon === -180 ? 'antimeridian' : 'meridian',
        deg: lon,
      },
      geometry: { type: 'LineString', coordinates: coords },
    });
  }

  return { type: 'FeatureCollection', features };
}

export interface BuildAirportsGeoJsonOptions {
  readonly cityIndex?: MultiAirportCityIndex;
  readonly dotMinZoomByAirportId?: ReadonlyMap<string, number>;
  readonly baseAirportIds?: ReadonlySet<string>;
  readonly plannedBaseAirportIds?: ReadonlySet<string>;
  readonly activeRouteEndpointIds?: ReadonlySet<string>;
  readonly selectedAirportId?: string | null;
  readonly hoveredAirportId?: string | null;
  readonly selectedCountryIso2?: string | null;
  readonly accentColorHex?: string;
  readonly feasibilityStatusByAirportId?: ReadonlyMap<string, FeasibilityAirportStatus> | null;
}

export function buildAirportsGeoJson(
  airports: readonly MapAirportView[],
  options?: BuildAirportsGeoJsonOptions,
): FeatureCollection<Point> {
  const cityIndex = options?.cityIndex ?? buildMultiAirportCityIndex(airports);
  const dotMinZoomByAirportId =
    options?.dotMinZoomByAirportId ??
    computeSpatiallyThinnedDotMinZooms(airports, cityIndex, options?.baseAirportIds);
  const items: { readonly sortKey: number; readonly id: string; readonly feature: Feature<Point> }[] =
    airports.map((ap) => {
      const meta = computeAirportDotVisualMeta({
        airport: ap,
        cityIndex,
        dotMinZoomByAirportId,
        ...(options?.baseAirportIds !== undefined
          ? { baseAirportIds: options.baseAirportIds }
          : {}),
        ...(options?.plannedBaseAirportIds !== undefined
          ? { plannedBaseAirportIds: options.plannedBaseAirportIds }
          : {}),
        ...(options?.activeRouteEndpointIds !== undefined
          ? { activeRouteEndpointIds: options.activeRouteEndpointIds }
          : {}),
        ...(options?.selectedAirportId !== undefined
          ? { selectedAirportId: options.selectedAirportId }
          : {}),
        ...(options?.hoveredAirportId !== undefined
          ? { hoveredAirportId: options.hoveredAirportId }
          : {}),
      });
      return {
        sortKey: meta.sortKey,
        id: ap.id,
        feature: {
          type: 'Feature',
          properties: {
            id: ap.id,
            iataCode: ap.iataCode,
            region: ap.region,
            isHub: ap.isHub ? 1 : 0,
            movementsPerHour: ap.movementsPerHour ?? 0,
            dotTier: meta.dotTier,
            dotMinZoom: meta.dotMinZoom,
            isBase: meta.isBase ? 1 : 0,
            isPlannedBase: meta.isPlannedBase ? 1 : 0,
            isRouteEndpoint: meta.isRouteEndpoint ? 1 : 0,
            isSelected: meta.isSelected ? 1 : 0,
            isHovered: meta.isHovered ? 1 : 0,
            feasibilityStatus:
              options?.feasibilityStatusByAirportId?.get(ap.id) ?? 'none',
            sortKey: meta.sortKey,
          },
          geometry: {
            type: 'Point',
            coordinates: [ap.lon, ap.lat],
          },
        },
      };
    });

  // Sort ascending by sortKey so regional dots always draw underneath hubs, bases, and selected/hovered dots
  items.sort((a, b) => {
    if (a.sortKey !== b.sortKey) return a.sortKey - b.sortKey;
    if (a.id < b.id) return -1;
    if (a.id > b.id) return 1;
    return 0;
  });

  return {
    type: 'FeatureCollection',
    features: items.map((item) => item.feature),
  };
}

function buildAirportFadeOpacityExpression(
  targetOpacityExpr: ExpressionSpecification,
): ExpressionSpecification {
  return [
    'interpolate',
    ['linear'],
    ['zoom'],
    0,
    ['case', ['<=', ['get', 'dotMinZoom'], 0], targetOpacityExpr, 0],
    2.0,
    ['case', ['<=', ['get', 'dotMinZoom'], 0], targetOpacityExpr, 0],
    2.6,
    ['case', ['<=', ['get', 'dotMinZoom'], 2.0], targetOpacityExpr, 0],
    3.4,
    ['case', ['<=', ['get', 'dotMinZoom'], 2.0], targetOpacityExpr, 0],
    4.0,
    ['case', ['<=', ['get', 'dotMinZoom'], 3.4], targetOpacityExpr, 0],
    4.8,
    ['case', ['<=', ['get', 'dotMinZoom'], 3.4], targetOpacityExpr, 0],
    5.4,
    ['case', ['<=', ['get', 'dotMinZoom'], 4.8], targetOpacityExpr, 0],
    6.0,
    ['case', ['<=', ['get', 'dotMinZoom'], 4.8], targetOpacityExpr, 0],
    6.6,
    targetOpacityExpr,
  ];
}

/**
 * Builds a 100% self-contained MapLibre StyleSpecification with ZERO external tile,
 * sprite, or glyph URLs. Offline bilingual text labels render via deck.gl Canvas SDF TextLayer.
 */
export function buildOfflineMapStyle(
  airports: readonly MapAirportView[],
  projection: MapProjectionMode,
  airportOptions?: BuildAirportsGeoJsonOptions,
): StyleSpecification {
  const landGeoJson: FeatureCollection = buildOfflineWorldLandGeoJson();
  const bordersGeoJson: FeatureCollection = buildOfflineWorldBordersGeoJson();
  const graticuleGeoJson: FeatureCollection = buildOfflineGraticuleGeoJson();
  const airportsGeoJson: FeatureCollection = buildAirportsGeoJson(airports, airportOptions);

  const selectedAirport =
    airportOptions?.selectedAirportId !== undefined && airportOptions.selectedAirportId !== null
      ? airports.find((a) => a.id === airportOptions.selectedAirportId)
      : undefined;
  const highlightedCountryIso2 =
    airportOptions?.selectedCountryIso2 !== undefined
      ? normalizeIso2CountryCode(airportOptions.selectedCountryIso2)
      : normalizeIso2CountryCode(selectedAirport?.country);

  const dotTargetFillOpacity: ExpressionSpecification = [
    'case',
    [
      'any',
      ['==', ['get', 'isSelected'], 1],
      ['==', ['get', 'isHovered'], 1],
      ['==', ['get', 'isBase'], 1],
      ['==', ['get', 'isPlannedBase'], 1],
    ],
    1,
    [
      'match',
      ['get', 'dotTier'],
      1,
      0.95,
      2,
      0.85,
      3,
      0.72,
      0.62,
    ],
  ];

  const dotTargetStrokeOpacity: ExpressionSpecification = [
    'case',
    [
      'any',
      ['==', ['get', 'isSelected'], 1],
      ['==', ['get', 'isHovered'], 1],
      ['==', ['get', 'isBase'], 1],
      ['==', ['get', 'isPlannedBase'], 1],
    ],
    1,
    [
      'match',
      ['get', 'dotTier'],
      1,
      0.95,
      2,
      0.88,
      3,
      0.78,
      0.68,
    ],
  ];

  return {
    version: 8,
    name: 'airline-tycoon-offline-v1',
    projection: { type: projection },
    sources: {
      [BASEMAP_LAND_SOURCE_ID]: {
        type: 'geojson',
        data: landGeoJson,
      },
      [BASEMAP_BORDERS_SOURCE_ID]: {
        type: 'geojson',
        data: bordersGeoJson,
      },
      [BASEMAP_GRATICULE_SOURCE_ID]: {
        type: 'geojson',
        data: graticuleGeoJson,
      },
      [AIRPORTS_SOURCE_ID]: {
        type: 'geojson',
        data: airportsGeoJson,
        cluster: false,
      },
    },
    layers: [
      {
        id: 'ocean-background',
        type: 'background',
        paint: {
          'background-color': '#0D0E10',
        },
      },
      {
        id: 'graticule-lines',
        type: 'line',
        source: BASEMAP_GRATICULE_SOURCE_ID,
        paint: {
          'line-color': [
            'match',
            ['get', 'kind'],
            'equator',
            'rgba(255, 255, 255, 0.10)',
            'antimeridian',
            'rgba(255, 255, 255, 0.12)',
            'rgba(255, 255, 255, 0.045)',
          ],
          'line-width': [
            'match',
            ['get', 'kind'],
            'equator',
            1.0,
            'antimeridian',
            1.0,
            0.65,
          ],
        },
      },
      {
        id: COUNTRY_FILL_LAYER_ID,
        type: 'fill',
        source: BASEMAP_LAND_SOURCE_ID,
        paint: {
          'fill-color': buildCountryFillColorExpression(highlightedCountryIso2),
          'fill-antialias': true,
        },
      },
      {
        id: COUNTRY_COASTLINE_LAYER_ID,
        type: 'line',
        source: BASEMAP_LAND_SOURCE_ID,
        paint: {
          'line-color': '#303236',
          'line-width': 0.9,
        },
      },
      {
        id: COUNTRY_BORDERS_LAYER_ID,
        type: 'line',
        source: BASEMAP_BORDERS_SOURCE_ID,
        paint: {
          'line-color': '#2B2D31',
          'line-width': ['interpolate', ['linear'], ['zoom'], 1, 0.55, 5, 1.0],
          'line-opacity': 0.6,
        },
      },
      {
        id: AIRPORT_HUB_HALO_LAYER_ID,
        type: 'circle',
        source: AIRPORTS_SOURCE_ID,
        filter: ['==', ['get', 'isBase'], 1],
        paint: {
          'circle-radius': ['interpolate', ['linear'], ['zoom'], 1, 8.2, 7, 11.8],
          'circle-color': buildAirportHubHaloFillColor(airportOptions?.accentColorHex),
          'circle-stroke-width': 1.5,
          'circle-stroke-color': buildAirportHubHaloStrokeColor(airportOptions?.accentColorHex),
          'circle-stroke-opacity': 0.92,
        },
      },
      {
        id: AIRPORT_PLANNED_BASE_HALO_LAYER_ID,
        type: 'circle',
        source: AIRPORTS_SOURCE_ID,
        filter: ['==', ['get', 'isPlannedBase'], 1],
        paint: {
          'circle-radius': ['interpolate', ['linear'], ['zoom'], 1, 8.2, 7, 11.8],
          'circle-color': 'rgba(234, 179, 8, 0.24)',
          'circle-stroke-width': 1.6,
          'circle-stroke-color': PLANNED_BASE_YELLOW_HEX,
          'circle-stroke-opacity': 0.95,
        },
      },
      {
        id: AIRPORT_POINT_LAYER_ID,
        type: 'circle',
        source: AIRPORTS_SOURCE_ID,
        layout: {
          'circle-sort-key': ['get', 'sortKey'],
        },
        paint: {
          'circle-radius': [
            'interpolate',
            ['linear'],
            ['zoom'],
            1,
            [
              'case',
              ['==', ['get', 'isSelected'], 1],
              5.8,
              ['==', ['get', 'isHovered'], 1],
              5.4,
              ['any', ['==', ['get', 'isBase'], 1], ['==', ['get', 'isPlannedBase'], 1]],
              4.8,
              ['match', ['get', 'dotTier'], 1, 3.8, 2, 2.6, 3, 2.0, 1.6],
            ],
            3.5,
            [
              'case',
              ['==', ['get', 'isSelected'], 1],
              6.6,
              ['==', ['get', 'isHovered'], 1],
              6.2,
              ['any', ['==', ['get', 'isBase'], 1], ['==', ['get', 'isPlannedBase'], 1]],
              5.6,
              ['match', ['get', 'dotTier'], 1, 4.8, 2, 3.3, 3, 2.5, 2.0],
            ],
            7,
            [
              'case',
              ['==', ['get', 'isSelected'], 1],
              7.5,
              ['==', ['get', 'isHovered'], 1],
              7.0,
              ['any', ['==', ['get', 'isBase'], 1], ['==', ['get', 'isPlannedBase'], 1]],
              6.8,
              ['match', ['get', 'dotTier'], 1, 6.4, 2, 4.2, 3, 3.0, 2.4],
            ],
          ],
          'circle-color': buildAirportPointColorExpression(airportOptions?.accentColorHex),
          'circle-opacity': buildAirportFadeOpacityExpression(dotTargetFillOpacity),
          'circle-stroke-width': [
            'case',
            [
              'any',
              ['==', ['get', 'isSelected'], 1],
              ['==', ['get', 'isHovered'], 1],
              ['==', ['get', 'isBase'], 1],
              ['==', ['get', 'isPlannedBase'], 1],
            ],
            1.5,
            ['==', ['get', 'dotTier'], 1],
            1.35,
            1.0,
          ],
          'circle-stroke-color': '#0D0E10',
          'circle-stroke-opacity': buildAirportFadeOpacityExpression(dotTargetStrokeOpacity),
        },
      },
    ],
  };
}
