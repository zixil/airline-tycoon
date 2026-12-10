import type { Feature, FeatureCollection, LineString, Point, Polygon } from 'geojson';
import type { ExpressionSpecification, StyleSpecification } from 'maplibre-gl';
import {
  buildMultiAirportCityIndex,
  computeAirportDotVisualMeta,
  computeSpatiallyThinnedDotMinZooms,
  type MultiAirportCityIndex,
} from './airportLabels.js';
import type { MapAirportView, MapProjectionMode } from './types.js';

export const BASEMAP_LAND_SOURCE_ID = 'offline-world-land';
export const BASEMAP_GRATICULE_SOURCE_ID = 'offline-world-graticule';
export const AIRPORTS_SOURCE_ID = 'world-airports';
export const AIRPORT_CLUSTER_LAYER_ID = 'airport-clusters';
export const AIRPORT_POINT_LAYER_ID = 'airport-points';
export const AIRPORT_HUB_HALO_LAYER_ID = 'airport-hub-halo';

interface LandFeatureSpec {
  readonly id: string;
  readonly name: string;
  readonly region: string;
  readonly ring: readonly (readonly [number, number])[];
}

/**
 * Project-original offline world landmasses matching `data/fixtures/world-basemap-offline-v1.geojson`
 * (`PROJECT-ORIGINAL-OFFLINE-BASEMAP-V1`). Bundled directly so offline local play makes zero network requests.
 */
const OFFLINE_LAND_SPECS: readonly LandFeatureSpec[] = [
  {
    id: 'north-america',
    name: 'North America',
    region: 'NA',
    ring: [
      [-166, 65], [-162, 55], [-148, 60], [-136, 58], [-128, 50], [-124, 42],
      [-120, 34], [-112, 24], [-105, 20], [-92, 15], [-83, 9], [-78, 8],
      [-82, 14], [-88, 21], [-97, 22], [-95, 29], [-82, 25], [-80, 32],
      [-75, 36], [-70, 42], [-60, 46], [-55, 52], [-64, 60], [-78, 62],
      [-82, 52], [-94, 58], [-92, 68], [-115, 70], [-140, 70], [-160, 71],
      [-166, 65],
    ],
  },
  {
    id: 'greenland',
    name: 'Greenland',
    region: 'NA',
    ring: [
      [-52, 60], [-44, 60], [-36, 66], [-22, 72], [-18, 80], [-35, 83],
      [-58, 81], [-70, 76], [-56, 68], [-52, 60],
    ],
  },
  {
    id: 'cuba-caribbean',
    name: 'Caribbean',
    region: 'NA',
    ring: [
      [-84, 22], [-75, 20], [-74, 21], [-80, 23], [-84, 22],
    ],
  },
  {
    id: 'south-america',
    name: 'South America',
    region: 'SA',
    ring: [
      [-78, 9], [-81, -4], [-77, -12], [-71, -18], [-72, -35], [-74, -48],
      [-68, -55], [-63, -42], [-57, -35], [-48, -26], [-39, -14], [-35, -6],
      [-48, 0], [-56, 6], [-65, 11], [-75, 11], [-78, 9],
    ],
  },
  {
    id: 'europe-asia',
    name: 'Eurasia',
    region: 'EU-AS',
    ring: [
      [-9, 37], [-5, 36], [3, 43], [12, 42], [16, 38], [23, 37], [28, 41],
      [26, 36], [36, 36], [35, 31], [39, 21], [44, 13], [54, 17], [59, 22],
      [51, 26], [56, 27], [66, 25], [73, 19], [77, 8], [80, 14], [88, 22],
      [96, 16], [100, 7], [103, 1], [104, 10], [109, 13], [107, 21],
      [116, 22], [122, 31], [120, 38], [126, 35], [129, 36], [131, 43],
      [141, 48], [142, 55], [156, 51], [162, 60], [178, 66], [170, 70],
      [145, 72], [115, 74], [95, 76], [70, 72], [50, 69], [36, 69],
      [28, 71], [18, 69], [10, 64], [5, 59], [11, 56], [18, 60], [22, 64],
      [28, 60], [18, 54], [9, 54], [4, 52], [-4, 48], [-1, 44], [-9, 43],
      [-9, 37],
    ],
  },
  {
    id: 'british-isles',
    name: 'British Isles',
    region: 'EU',
    ring: [
      [-6, 50], [1, 51], [1, 53], [-2, 58], [-6, 58], [-6, 54], [-10, 52], [-6, 50],
    ],
  },
  {
    id: 'iceland',
    name: 'Iceland',
    region: 'EU',
    ring: [
      [-24, 64], [-14, 64], [-14, 66], [-23, 66], [-24, 64],
    ],
  },
  {
    id: 'africa',
    name: 'Africa',
    region: 'AF',
    ring: [
      [-17, 15], [-14, 8], [-5, 5], [6, 4], [10, -2], [14, -15], [18, -34],
      [28, -33], [35, -24], [41, -12], [41, -2], [51, 11], [43, 12],
      [38, 22], [33, 31], [22, 33], [11, 37], [0, 36], [-6, 35], [-13, 27],
      [-17, 15],
    ],
  },
  {
    id: 'madagascar',
    name: 'Madagascar',
    region: 'AF',
    ring: [
      [44, -25], [47, -25], [50, -15], [49, -12], [44, -18], [44, -25],
    ],
  },
  {
    id: 'japan',
    name: 'Japan',
    region: 'AS',
    ring: [
      [130, 31], [134, 34], [140, 35], [142, 41], [145, 44], [141, 45],
      [139, 39], [135, 36], [130, 34], [130, 31],
    ],
  },
  {
    id: 'taiwan',
    name: 'Taiwan',
    region: 'AS',
    ring: [
      [120, 22], [122, 22], [122, 25], [120, 25], [120, 22],
    ],
  },
  {
    id: 'philippines',
    name: 'Philippines',
    region: 'AS',
    ring: [
      [120, 14], [123, 12], [126, 7], [125, 13], [122, 18], [120, 18], [120, 14],
    ],
  },
  {
    id: 'sumatra-java',
    name: 'Sumatra-Java',
    region: 'AS',
    ring: [
      [95, 5], [101, 0], [106, -6], [114, -8], [114, -7], [105, -5], [99, 2], [95, 5],
    ],
  },
  {
    id: 'borneo',
    name: 'Borneo',
    region: 'AS',
    ring: [
      [109, -3], [116, -4], [119, 1], [117, 7], [112, 3], [109, 1], [109, -3],
    ],
  },
  {
    id: 'new-guinea',
    name: 'New Guinea',
    region: 'OC',
    ring: [
      [132, -2], [141, -8], [150, -10], [148, -7], [141, -3], [134, -1], [132, -2],
    ],
  },
  {
    id: 'australia',
    name: 'Australia',
    region: 'OC',
    ring: [
      [114, -22], [115, -34], [128, -32], [138, -35], [147, -38], [153, -28],
      [145, -15], [142, -11], [136, -12], [129, -15], [122, -18], [114, -22],
    ],
  },
  {
    id: 'new-zealand',
    name: 'New Zealand',
    region: 'OC',
    ring: [
      [167, -46], [171, -44], [176, -39], [174, -35], [172, -40], [167, -45], [167, -46],
    ],
  },
  {
    id: 'antarctica',
    name: 'Antarctica',
    region: 'AQ',
    ring: [
      [-180, -84], [180, -84], [180, -72], [140, -67], [90, -67], [40, -68],
      [0, -70], [-55, -64], [-70, -73], [-120, -74], [-180, -75], [-180, -84],
    ],
  },
];

export function buildOfflineWorldLandGeoJson(): FeatureCollection<Polygon> {
  return {
    type: 'FeatureCollection',
    features: OFFLINE_LAND_SPECS.map((spec) => ({
      type: 'Feature',
      properties: {
        id: spec.id,
        name: spec.name,
        region: spec.region,
      },
      geometry: {
        type: 'Polygon',
        coordinates: [spec.ring.map(([lon, lat]) => [lon, lat])],
      },
    })),
  };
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
  readonly activeRouteEndpointIds?: ReadonlySet<string>;
  readonly selectedAirportId?: string | null;
  readonly hoveredAirportId?: string | null;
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
            isRouteEndpoint: meta.isRouteEndpoint ? 1 : 0,
            isSelected: meta.isSelected ? 1 : 0,
            isHovered: meta.isHovered ? 1 : 0,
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
  const graticuleGeoJson: FeatureCollection = buildOfflineGraticuleGeoJson();
  const airportsGeoJson: FeatureCollection = buildAirportsGeoJson(airports, airportOptions);

  const dotTargetFillOpacity: ExpressionSpecification = [
    'case',
    ['any', ['==', ['get', 'isSelected'], 1], ['==', ['get', 'isHovered'], 1], ['==', ['get', 'isBase'], 1]],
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
    ['any', ['==', ['get', 'isSelected'], 1], ['==', ['get', 'isHovered'], 1], ['==', ['get', 'isBase'], 1]],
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
          'background-color': '#0b1829',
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
            'rgba(100, 160, 220, 0.35)',
            'antimeridian',
            'rgba(245, 158, 11, 0.35)',
            'rgba(100, 140, 185, 0.16)',
          ],
          'line-width': [
            'match',
            ['get', 'kind'],
            'equator',
            1.2,
            'antimeridian',
            1.2,
            0.7,
          ],
        },
      },
      {
        id: 'land-fill',
        type: 'fill',
        source: BASEMAP_LAND_SOURCE_ID,
        paint: {
          'fill-color': '#182b40',
          'fill-antialias': true,
        },
      },
      {
        id: 'land-coastline',
        type: 'line',
        source: BASEMAP_LAND_SOURCE_ID,
        paint: {
          'line-color': '#35567a',
          'line-width': 1.1,
        },
      },
      {
        id: AIRPORT_HUB_HALO_LAYER_ID,
        type: 'circle',
        source: AIRPORTS_SOURCE_ID,
        filter: ['==', ['get', 'isBase'], 1],
        paint: {
          'circle-radius': ['interpolate', ['linear'], ['zoom'], 1, 8.2, 7, 11.8],
          'circle-color': 'rgba(56, 189, 248, 0.22)',
          'circle-stroke-width': 1.5,
          'circle-stroke-color': '#38bdf8',
          'circle-stroke-opacity': 0.92,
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
              ['==', ['get', 'isBase'], 1],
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
              ['==', ['get', 'isBase'], 1],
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
              ['==', ['get', 'isBase'], 1],
              6.8,
              ['match', ['get', 'dotTier'], 1, 6.4, 2, 4.2, 3, 3.0, 2.4],
            ],
          ],
          'circle-color': [
            'case',
            ['==', ['get', 'isSelected'], 1],
            '#fde047',
            ['==', ['get', 'isHovered'], 1],
            '#7dd3fc',
            ['==', ['get', 'isBase'], 1],
            '#38bdf8',
            ['match', ['get', 'dotTier'], 1, '#f8fafc', 2, '#cbd5e1', '#93c5fd'],
          ],
          'circle-opacity': buildAirportFadeOpacityExpression(dotTargetFillOpacity),
          'circle-stroke-width': [
            'case',
            ['any', ['==', ['get', 'isSelected'], 1], ['==', ['get', 'isHovered'], 1], ['==', ['get', 'isBase'], 1]],
            1.5,
            ['==', ['get', 'dotTier'], 1],
            1.35,
            1.0,
          ],
          'circle-stroke-color': '#08111f',
          'circle-stroke-opacity': buildAirportFadeOpacityExpression(dotTargetStrokeOpacity),
        },
      },
    ],
  };
}
