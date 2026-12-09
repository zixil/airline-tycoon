import { asAirportId } from '@airline-tycoon/shared';
import { describe, expect, it } from 'vitest';
import {
  AIRPORTS_SOURCE_ID,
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
      expect(airportsSource.cluster).toBe(true);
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
