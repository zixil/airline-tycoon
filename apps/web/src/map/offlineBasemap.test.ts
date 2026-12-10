import { asAirportId } from '@airline-tycoon/shared';
import { describe, expect, it } from 'vitest';
import {
  AIRPORTS_SOURCE_ID,
  AIRPORT_HUB_HALO_LAYER_ID,
  AIRPORT_POINT_LAYER_ID,
  buildAirportsGeoJson,
  buildOfflineGraticuleGeoJson,
  buildOfflineMapStyle,
  buildOfflineWorldLandGeoJson,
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
      expect(pointLayer.paint?.['circle-stroke-color']).toBe('#08111f');
    }

    const baseHaloLayer = style.layers.find((l) => l.id === AIRPORT_HUB_HALO_LAYER_ID);
    expect(baseHaloLayer).toBeDefined();
    if (baseHaloLayer?.type === 'circle') {
      expect(baseHaloLayer.filter).toEqual(['==', ['get', 'isBase'], 1]);
    }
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

  it('builds valid closed world landmass rings and graticule lines within globe/mercator bounds', () => {
    const land = buildOfflineWorldLandGeoJson();
    expect(land.features.length).toBeGreaterThanOrEqual(15);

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
          expect(lat).toBeGreaterThanOrEqual(-85);
          expect(lat).toBeLessThanOrEqual(85);
        }
      }
    }

    const graticule = buildOfflineGraticuleGeoJson();
    expect(graticule.features.length).toBeGreaterThanOrEqual(15);
  });
});
