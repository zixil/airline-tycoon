import { asAirportId } from '@airline-tycoon/shared';
import { describe, expect, it } from 'vitest';
import worldBasemapRaw from '../../../../data/fixtures/world-basemap-offline-v1.geojson?raw';
import {
  AIRPORTS_SOURCE_ID,
  AIRPORT_HUB_HALO_LAYER_ID,
  AIRPORT_PLANNED_BASE_HALO_LAYER_ID,
  AIRPORT_POINT_LAYER_ID,
  BASEMAP_BORDERS_SOURCE_ID,
  BASEMAP_LAND_SOURCE_ID,
  COUNTRY_BORDERS_LAYER_ID,
  COUNTRY_COASTLINE_LAYER_ID,
  COUNTRY_FILL_LAYER_ID,
  PLANNED_BASE_YELLOW_HEX,
  buildAirportsGeoJson,
  buildCountryFillColorExpression,
  buildOfflineGraticuleGeoJson,
  buildOfflineMapStyle,
  buildOfflineWorldBordersGeoJson,
  buildOfflineWorldLandGeoJson,
  getOfflineBasemapData,
  getOfflineCountryLabels,
  normalizeIso2CountryCode,
  parseOfflineBasemapGeoJson,
  selectVisibleCountryLabels,
} from './offlineBasemap.js';
import type { MapAirportView } from './types.js';

describe('apps/web/src/map offline basemap and zero-network style', () => {
  it('produces a 100% self-contained MapLibre style with zero external URLs', () => {
    const sampleAirports: MapAirportView[] = [
      {
        id: asAirportId('ap-pvg'),
        iataCode: 'PVG',
        name: 'Shanghai Pudong',
        localizedNames: { en: 'Shanghai Pudong', 'zh-CN': '上海浦东' },
        city: 'Shanghai',
        region: 'AS',
        lon: 121.8058,
        lat: 31.1443,
        isHub: true,
        movementsPerHour: 80,
      },
    ];

    const style = buildOfflineMapStyle(sampleAirports, 'globe');
    const serialized = JSON.stringify(style);

    expect('glyphs' in style).toBe(false);
    expect('sprite' in style).toBe(false);
    expect(serialized.includes('http://')).toBe(false);
    expect(serialized.includes('https://')).toBe(false);
    expect(serialized.includes('mapbox://')).toBe(false);
    expect(serialized.includes('maptiler://')).toBe(false);

    const airportsSource = style.sources[AIRPORTS_SOURCE_ID];
    expect(airportsSource?.type).toBe('geojson');
    if (airportsSource?.type === 'geojson') {
      expect(airportsSource.cluster).toBe(false);
    }

    const pointLayer = style.layers.find((l) => l.id === AIRPORT_POINT_LAYER_ID);
    expect(pointLayer).toBeDefined();
    expect(pointLayer?.type).toBe('circle');
    if (pointLayer?.type === 'circle') {
      expect(pointLayer.layout?.['circle-sort-key']).toEqual(['get', 'sortKey']);
      expect(pointLayer.paint?.['circle-stroke-color']).toBe('#0D0E10');
    }

    const baseHaloLayer = style.layers.find((l) => l.id === AIRPORT_HUB_HALO_LAYER_ID);
    expect(baseHaloLayer).toBeDefined();
    if (baseHaloLayer?.type === 'circle') {
      expect(baseHaloLayer.filter).toEqual(['==', ['get', 'isBase'], 1]);
    }

    const plannedHaloLayer = style.layers.find(
      (l) => l.id === AIRPORT_PLANNED_BASE_HALO_LAYER_ID,
    );
    expect(plannedHaloLayer).toBeDefined();
    if (plannedHaloLayer?.type === 'circle') {
      expect(plannedHaloLayer.filter).toEqual(['==', ['get', 'isPlannedBase'], 1]);
      expect(plannedHaloLayer.paint?.['circle-stroke-color']).toBe(PLANNED_BASE_YELLOW_HEX);
    }

    expect(style.sources[BASEMAP_LAND_SOURCE_ID]?.type).toBe('geojson');
    expect(style.sources[BASEMAP_BORDERS_SOURCE_ID]?.type).toBe('geojson');

    const layerIds = style.layers.map((l) => l.id);
    const fillIdx = layerIds.indexOf(COUNTRY_FILL_LAYER_ID);
    const coastIdx = layerIds.indexOf(COUNTRY_COASTLINE_LAYER_ID);
    const bordersIdx = layerIds.indexOf(COUNTRY_BORDERS_LAYER_ID);
    const airportIdx = layerIds.indexOf(AIRPORT_POINT_LAYER_ID);
    expect(fillIdx).toBeGreaterThan(-1);
    expect(coastIdx).toBeGreaterThan(fillIdx);
    expect(bordersIdx).toBeGreaterThan(coastIdx);
    expect(airportIdx).toBeGreaterThan(bordersIdx);
  });

  it('sorts GeoJSON airport features ascending by sortKey so hubs, bases, and selected draw on top', () => {
    const regional: MapAirportView = {
      id: asAirportId('ap-reg'),
      iataCode: 'REG',
      name: 'Regional Strip',
      city: 'Smallville',
      country: 'US',
      region: 'NA',
      lon: -95,
      lat: 39,
      movementsPerHour: 12,
      populationCatchment: 40_000,
    };
    const majorHub: MapAirportView = {
      id: asAirportId('ap-hub'),
      iataCode: 'HUB',
      name: 'Global Hub',
      city: 'Metro',
      country: 'US',
      region: 'NA',
      lon: -74,
      lat: 40.6,
      movementsPerHour: 140,
      populationCatchment: 12_000_000,
    };
    const playerBase: MapAirportView = {
      id: asAirportId('ap-base'),
      iataCode: 'BAS',
      name: 'Player Base',
      city: 'Basetown',
      country: 'US',
      region: 'NA',
      lon: -118,
      lat: 34,
      movementsPerHour: 24,
      populationCatchment: 120_000,
    };
    const selectedApt: MapAirportView = {
      id: asAirportId('ap-sel'),
      iataCode: 'SEL',
      name: 'Selected Field',
      city: 'SelectCity',
      country: 'US',
      region: 'NA',
      lon: -87,
      lat: 41.9,
      movementsPerHour: 15,
      populationCatchment: 50_000,
    };

    const fc = buildAirportsGeoJson([selectedApt, playerBase, majorHub, regional], {
      baseAirportIds: new Set([playerBase.id]),
      selectedAirportId: selectedApt.id,
    });

    const orderedIds = fc.features.map((f) => String(f.properties?.id));
    expect(orderedIds).toEqual([regional.id, majorHub.id, playerBase.id, selectedApt.id]);
    const sortKeys = fc.features.map((f) => Number(f.properties?.sortKey));
    for (let i = 1; i < sortKeys.length; i += 1) {
      const curr = sortKeys[i] ?? 0;
      const prev = sortKeys[i - 1] ?? 0;
      expect(curr).toBeGreaterThan(prev);
    }
  });

  it('parses compact offline GeoJSON into valid countries, borders, labels, and preserves small sovereign states', () => {
    const byteLength = new TextEncoder().encode(worldBasemapRaw).byteLength;
    expect(byteLength).toBeGreaterThan(10_000);
    expect(byteLength).toBeLessThanOrEqual(2 * 1024 * 1024);

    const parsed = getOfflineBasemapData();
    const land = buildOfflineWorldLandGeoJson();
    const borders = buildOfflineWorldBordersGeoJson();
    const labels = getOfflineCountryLabels();

    expect(parsed.countries).toBe(land);
    expect(parsed.borders).toBe(borders);
    expect(parsed.labels).toBe(labels);
    expect(land.features.length).toBeGreaterThan(200);
    expect(borders.features.length).toBeGreaterThan(100);
    expect(labels.length).toBeGreaterThan(200);

    const countryCodes = new Set(
      land.features.map((f) => normalizeIso2CountryCode(String(f.properties?.countryCode ?? ''))),
    );
    for (const expectedIso2 of ['US', 'CN', 'GB', 'JP', 'AU', 'SG', 'HK', 'BH', 'MT']) {
      expect(countryCodes.has(expectedIso2)).toBe(true);
    }

    for (const feature of land.features) {
      expect(feature.geometry.type).toBe('Polygon');
      const ring = feature.geometry.coordinates[0];
      expect(ring).toBeDefined();
      if (ring) {
        expect(ring.length).toBeGreaterThanOrEqual(4);
        expect(ring[0]).toEqual(ring[ring.length - 1]);
        for (const coord of ring) {
          const lon = coord[0] ?? 0;
          const lat = coord[1] ?? 0;
          expect(lon).toBeGreaterThanOrEqual(-180);
          expect(lon).toBeLessThanOrEqual(180);
          expect(lat).toBeGreaterThanOrEqual(-90);
          expect(lat).toBeLessThanOrEqual(90);
        }
      }
    }

    for (const border of borders.features) {
      expect(border.geometry.type).toBe('LineString');
      expect(border.geometry.coordinates.length).toBeGreaterThanOrEqual(2);
    }

    const graticule = buildOfflineGraticuleGeoJson();
    expect(graticule.features.length).toBeGreaterThanOrEqual(15);
  });

  it('highlights ISO country codes safely and selects bilingual country labels by zoom and labelRank', () => {
    expect(normalizeIso2CountryCode('cn')).toBe('CN');
    expect(normalizeIso2CountryCode(' US ')).toBe('US');
    expect(normalizeIso2CountryCode('Cascadia')).toBeNull();
    expect(normalizeIso2CountryCode(null)).toBeNull();

    const highlightedExpr = buildCountryFillColorExpression('CN');
    expect(JSON.stringify(highlightedExpr)).toContain('"CN"');

    const syntheticExpr = buildCountryFillColorExpression('Cascadia');
    expect(JSON.stringify(syntheticExpr)).not.toContain('Cascadia');

    const labels = getOfflineCountryLabels();
    const enLowZoom = selectVisibleCountryLabels(labels, { locale: 'en', zoom: 1.5 });
    const zhLowZoom = selectVisibleCountryLabels(labels, { locale: 'zh-CN', zoom: 1.5 });
    const enHighZoom = selectVisibleCountryLabels(labels, { locale: 'en', zoom: 6.0 });

    expect(enLowZoom.length).toBeGreaterThan(10);
    expect(enLowZoom.length).toBeLessThan(enHighZoom.length);
    const cnEn = enLowZoom.find((l) => l.countryCode === 'CN');
    const cnZh = zhLowZoom.find((l) => l.countryCode === 'CN');
    expect(cnEn?.text).toMatch(/China/i);
    expect(cnZh?.text).toBe('中华人民共和国');
    expect(cnZh?.text).not.toBe(cnEn?.text);

    const sgHighlighted = selectVisibleCountryLabels(labels, {
      locale: 'en',
      zoom: 1.5,
      highlightedCountryIso2: 'SG',
    });
    expect(sgHighlighted.some((l) => l.countryCode === 'SG' && l.highlighted)).toBe(true);
  });

  it('partitions all three feature kinds and rejects malformed or unsupported geometry types', () => {
    const mixedRaw = JSON.stringify({
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          properties: { featureKind: 'country', country: 'NZ', countryCode: 'NZ', nameEn: 'New Zealand', nameZh: '新西兰' },
          geometry: {
            type: 'MultiPolygon',
            coordinates: [
              [[[170, -45], [172, -45], [172, -43], [170, -45]]],
              [[[174, -40], [176, -40], [175, -38], [174, -40]]],
            ],
          },
        },
        {
          type: 'Feature',
          properties: { featureKind: 'border', borderFeatureCla: 'International boundary' },
          geometry: {
            type: 'MultiLineString',
            coordinates: [
              [[10, 45], [11, 46]],
              [[12, 46], [13, 47]],
            ],
          },
        },
        {
          type: 'Feature',
          properties: { featureKind: 'country_label', country: 'NZ', countryCode: 'NZ', nameEn: 'New Zealand', nameZh: '新西兰', labelRank: 4 },
          geometry: {
            type: 'Point',
            coordinates: [173, -41],
          },
        },
      ],
    });

    const parsed = parseOfflineBasemapGeoJson(mixedRaw);
    expect(parsed.countries.features).toHaveLength(2);
    expect(parsed.borders.features).toHaveLength(2);
    expect(parsed.labels).toHaveLength(1);
    expect(parsed.labels[0]?.countryCode).toBe('NZ');
    expect(parsed.labels[0]?.nameZh).toBe('新西兰');

    expect(() => parseOfflineBasemapGeoJson('{"type":"Feature"}')).toThrow(
      /expected a FeatureCollection/i,
    );
    expect(() =>
      parseOfflineBasemapGeoJson(
        JSON.stringify({
          type: 'FeatureCollection',
          features: [
            {
              type: 'Feature',
              properties: {},
              geometry: { type: 'GeometryCollection', geometries: [] },
            },
          ],
        }),
      ),
    ).toThrow(/Unsupported offline basemap geometry type/i);
  });
});
