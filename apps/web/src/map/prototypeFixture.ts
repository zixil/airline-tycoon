import { asAirportId, createSeededRng } from '@airline-tycoon/shared';
import { stepGeoPointAlongBearing } from './geometry.js';
import type { MapAirportView, MapFlightView, MapRouteView } from './types.js';

export type PrototypeDatasetMode = 'stress' | 'cardinal';

export interface PrototypeDataset {
  readonly mode: PrototypeDatasetMode;
  readonly airports: readonly MapAirportView[];
  readonly routes: readonly MapRouteView[];
  readonly flights: readonly MapFlightView[];
}

interface HubSeed {
  readonly iata: string;
  readonly en: string;
  readonly zh: string;
  readonly city: string;
  readonly region: string;
  readonly lon: number;
  readonly lat: number;
  readonly movementsPerHour: number;
}

const MAJOR_HUB_SEEDS: readonly HubSeed[] = [
  { iata: 'JFK', en: 'New York Kennedy', zh: '纽约肯尼迪', city: 'New York', region: 'NA', lon: -73.7781, lat: 40.6413, movementsPerHour: 84 },
  { iata: 'LAX', en: 'Los Angeles Intl', zh: '洛杉矶国际', city: 'Los Angeles', region: 'NA', lon: -118.4085, lat: 33.9416, movementsPerHour: 92 },
  { iata: 'SFO', en: 'San Francisco Intl', zh: '旧金山国际', city: 'San Francisco', region: 'NA', lon: -122.3789, lat: 37.6213, movementsPerHour: 76 },
  { iata: 'ORD', en: 'Chicago O-Hare', zh: '芝加哥奥黑尔', city: 'Chicago', region: 'NA', lon: -87.9073, lat: 41.9742, movementsPerHour: 98 },
  { iata: 'ATL', en: 'Atlanta Hartsfield', zh: '亚特兰大哈茨菲尔德', city: 'Atlanta', region: 'NA', lon: -84.4277, lat: 33.6407, movementsPerHour: 106 },
  { iata: 'YYZ', en: 'Toronto Pearson', zh: '多伦多皮尔逊', city: 'Toronto', region: 'NA', lon: -79.6248, lat: 43.6777, movementsPerHour: 74 },
  { iata: 'ANC', en: 'Anchorage Ted Stevens', zh: '安克雷奇泰德史蒂文斯', city: 'Anchorage', region: 'NA', lon: -149.9962, lat: 61.1743, movementsPerHour: 52 },
  { iata: 'HNL', en: 'Honolulu Intl', zh: '檀香山国际', city: 'Honolulu', region: 'OC', lon: -157.9225, lat: 21.3187, movementsPerHour: 58 },
  { iata: 'LHR', en: 'London Heathrow', zh: '伦敦希思罗', city: 'London', region: 'EU', lon: -0.4543, lat: 51.47, movementsPerHour: 88 },
  { iata: 'CDG', en: 'Paris Charles de Gaulle', zh: '巴黎戴高乐', city: 'Paris', region: 'EU', lon: 2.5479, lat: 49.0097, movementsPerHour: 86 },
  { iata: 'FRA', en: 'Frankfurt Main', zh: '法兰克福国际', city: 'Frankfurt', region: 'EU', lon: 8.5622, lat: 50.0379, movementsPerHour: 84 },
  { iata: 'AMS', en: 'Amsterdam Schiphol', zh: '阿姆斯特丹史基浦', city: 'Amsterdam', region: 'EU', lon: 4.7683, lat: 52.3105, movementsPerHour: 82 },
  { iata: 'IST', en: 'Istanbul Intl', zh: '伊斯坦布尔国际', city: 'Istanbul', region: 'EU', lon: 28.7519, lat: 41.2753, movementsPerHour: 90 },
  { iata: 'KEF', en: 'Reykjavik Keflavik', zh: '雷克雅未克凯夫拉维克', city: 'Reykjavik', region: 'EU', lon: -22.6056, lat: 63.985, movementsPerHour: 36 },
  { iata: 'DXB', en: 'Dubai Intl', zh: '迪拜国际', city: 'Dubai', region: 'ME', lon: 55.3644, lat: 25.2532, movementsPerHour: 76 },
  { iata: 'DOH', en: 'Doha Hamad', zh: '多哈哈马德', city: 'Doha', region: 'ME', lon: 51.6081, lat: 25.2731, movementsPerHour: 72 },
  { iata: 'PEK', en: 'Beijing Capital', zh: '北京首都', city: 'Beijing', region: 'AS', lon: 116.5975, lat: 40.0799, movementsPerHour: 90 },
  { iata: 'PVG', en: 'Shanghai Pudong', zh: '上海浦东', city: 'Shanghai', region: 'AS', lon: 121.8058, lat: 31.1443, movementsPerHour: 88 },
  { iata: 'HKG', en: 'Hong Kong Intl', zh: '香港国际', city: 'Hong Kong', region: 'AS', lon: 113.9185, lat: 22.308, movementsPerHour: 82 },
  { iata: 'HND', en: 'Tokyo Haneda', zh: '东京羽田', city: 'Tokyo', region: 'AS', lon: 139.7798, lat: 35.5494, movementsPerHour: 86 },
  { iata: 'ICN', en: 'Seoul Incheon', zh: '首尔仁川', city: 'Seoul', region: 'AS', lon: 126.4407, lat: 37.4602, movementsPerHour: 82 },
  { iata: 'SIN', en: 'Singapore Changi', zh: '新加坡樟宜', city: 'Singapore', region: 'AS', lon: 103.9915, lat: 1.3644, movementsPerHour: 78 },
  { iata: 'DEL', en: 'New Delhi Indira Gandhi', zh: '新德里英迪拉甘地', city: 'Delhi', region: 'AS', lon: 77.1025, lat: 28.5562, movementsPerHour: 80 },
  { iata: 'SYD', en: 'Sydney Kingsford', zh: '悉尼金斯福德', city: 'Sydney', region: 'OC', lon: 151.1772, lat: -33.9461, movementsPerHour: 68 },
  { iata: 'AKL', en: 'Auckland Intl', zh: '奥克兰国际', city: 'Auckland', region: 'OC', lon: 174.785, lat: -37.0082, movementsPerHour: 52 },
  { iata: 'NAN', en: 'Nadi Fiji Intl', zh: '楠迪斐济国际', city: 'Nadi', region: 'OC', lon: 177.4431, lat: -17.7554, movementsPerHour: 32 },
  { iata: 'GRU', en: 'Sao Paulo Guarulhos', zh: '圣保罗瓜鲁柳斯', city: 'Sao Paulo', region: 'SA', lon: -46.473, lat: -23.4356, movementsPerHour: 66 },
  { iata: 'SCL', en: 'Santiago Arturo Merino', zh: '圣地亚哥阿图罗梅里诺', city: 'Santiago', region: 'SA', lon: -70.7858, lat: -33.393, movementsPerHour: 54 },
  { iata: 'JNB', en: 'Johannesburg O.R. Tambo', zh: '约翰内斯堡坦博', city: 'Johannesburg', region: 'AF', lon: 28.246, lat: -26.1392, movementsPerHour: 64 },
  { iata: 'CAI', en: 'Cairo Intl', zh: '开罗国际', city: 'Cairo', region: 'AF', lon: 31.4056, lat: 30.1219, movementsPerHour: 60 },
];

const REGION_BOUNDS: readonly {
  readonly region: string;
  readonly lonMin: number;
  readonly lonMax: number;
  readonly latMin: number;
  readonly latMax: number;
  readonly zhPrefix: string;
}[] = [
  { region: 'NA', lonMin: -125, lonMax: -70, latMin: 24, latMax: 54, zhPrefix: '北美区域站' },
  { region: 'EU', lonMin: -8, lonMax: 32, latMin: 38, latMax: 61, zhPrefix: '欧洲区域站' },
  { region: 'AS', lonMin: 74, lonMax: 142, latMin: 10, latMax: 48, zhPrefix: '亚太区域站' },
  { region: 'ME', lonMin: 38, lonMax: 60, latMin: 18, latMax: 34, zhPrefix: '中东区域站' },
  { region: 'SA', lonMin: -76, lonMax: -38, latMin: -38, latMax: 8, zhPrefix: '南美区域站' },
  { region: 'AF', lonMin: -14, lonMax: 42, latMin: -32, latMax: 32, zhPrefix: '非洲区域站' },
  { region: 'OC', lonMin: 116, lonMax: 176, latMin: -42, latMax: -14, zhPrefix: '大洋洲区域站' },
];

/**
 * Generates 100 deterministic global airports (30 named bilingual hubs + 70 synthetic regional airports).
 */
export function buildPrototypeAirports(): readonly MapAirportView[] {
  const rng = createSeededRng('m2c-prototype-airports-v1');
  const airports: MapAirportView[] = MAJOR_HUB_SEEDS.map((h) => ({
    id: asAirportId(`ap-${h.iata.toLowerCase()}`),
    iataCode: h.iata,
    name: h.en,
    localizedNames: { en: h.en, 'zh-CN': h.zh },
    city: h.city,
    region: h.region,
    lon: h.lon,
    lat: h.lat,
    isHub: true,
    movementsPerHour: h.movementsPerHour,
  }));

  for (let i = 0; i < 70; i += 1) {
    const reg = REGION_BOUNDS[i % REGION_BOUNDS.length];
    if (!reg) continue;
    const lon = reg.lonMin + (rng.nextUint32() / 0x1_0000_0000) * (reg.lonMax - reg.lonMin);
    const lat = reg.latMin + (rng.nextUint32() / 0x1_0000_0000) * (reg.latMax - reg.latMin);
    const numStr = String(i + 1).padStart(2, '0');
    const iata = `${reg.region[0] ?? 'X'}${numStr}`;
    airports.push({
      id: asAirportId(`ap-syn-${numStr}`),
      iataCode: iata,
      name: `${reg.region} Regional ${numStr}`,
      localizedNames: {
        en: `${reg.region} Regional ${numStr}`,
        'zh-CN': `${reg.zhPrefix} ${numStr}`,
      },
      city: `${reg.region} City ${numStr}`,
      region: reg.region,
      lon: Math.round(lon * 1000) / 1000,
      lat: Math.round(lat * 1000) / 1000,
      isHub: false,
      movementsPerHour: 24 + (i % 32),
    });
  }

  return airports;
}

/**
 * Generates the deterministic 1,000-aircraft / 5,000-route stress prototype dataset,
 * explicitly seeding trans-Pacific antimeridian crossings (170°E <-> -170°W).
 */
export function buildStressPrototypeDataset(): PrototypeDataset {
  const airports = buildPrototypeAirports();
  const rng = createSeededRng('m2c-stress-5000-routes-1000-flights-v1');
  const byIata = new Map<string, MapAirportView>();
  for (const ap of airports) {
    byIata.set(ap.iataCode, ap);
  }

  const routes: MapRouteView[] = [];
  const usedPairs = new Set<string>();

  const addRoute = (a: MapAirportView, b: MapAirportView, isPlayerOwned: boolean) => {
    if (a.id === b.id) return false;
    const key = `${a.id}->${b.id}`;
    if (usedPairs.has(key)) return false;
    usedPairs.add(key);
    routes.push({
      id: `rt-${String(routes.length + 1).padStart(4, '0')}`,
      originId: a.id,
      destinationId: b.id,
      origin: { lon: a.lon, lat: a.lat },
      destination: { lon: b.lon, lat: b.lat },
      isPlayerOwned,
      active: true,
    });
    return true;
  };

  // Seed explicit trans-Pacific antimeridian routes first so they are guaranteed in both routes & active flights
  const pacificPairs: readonly (readonly [string, string])[] = [
    ['HND', 'LAX'],
    ['LAX', 'HND'],
    ['PVG', 'SFO'],
    ['SFO', 'PVG'],
    ['SYD', 'LAX'],
    ['LAX', 'SYD'],
    ['AKL', 'SFO'],
    ['SFO', 'AKL'],
    ['NAN', 'HNL'],
    ['HNL', 'NAN'],
    ['ICN', 'SFO'],
    ['HKG', 'LAX'],
    ['PEK', 'LAX'],
    ['AKL', 'HNL'],
    ['HND', 'HNL'],
    ['PVG', 'LAX'],
  ];

  for (const [oCode, dCode] of pacificPairs) {
    const o = byIata.get(oCode);
    const d = byIata.get(dCode);
    if (o && d) {
      addRoute(o, d, true);
    }
  }

  // Fill up to exactly 5,000 directed unique routes across the 100 airports
  const targetRoutes = 5000;
  let attempts = 0;
  while (routes.length < targetRoutes && attempts < 100_000) {
    attempts += 1;
    const oIdx = rng.nextInt(0, airports.length - 1);
    const dIdx = rng.nextInt(0, airports.length - 1);
    if (oIdx === dIdx) continue;
    const o = airports[oIdx];
    const d = airports[dIdx];
    if (!o || !d) continue;
    const isPlayer = routes.length < 400;
    addRoute(o, d, isPlayer);
  }

  // Build exactly 1,000 active interpolated aircraft spanning [0, 1440] minutes
  // so every aircraft remains continuously airborne throughout the entire [320, 460] playback window
  const targetFlights = 1000;
  const flights: MapFlightView[] = [];
  for (let i = 0; i < targetFlights; i += 1) {
    const route = routes[i % routes.length];
    if (!route) continue;
    const duration = 600 + (i % 480); // 10h..18h flights
    // Phase at simMinute = 360 spans [0.10, 0.70], keeping departure <= 300 and arrival >= 540
    const initialPhase = 0.1 + (((i * 37) % 60) / 100);
    const departureMinute = Math.round(360 - initialPhase * duration);
    const arrivalMinute = departureMinute + duration;
    flights.push({
      id: `flt-${String(i + 1).padStart(4, '0')}`,
      serviceId: route.id,
      origin: route.origin,
      destination: route.destination,
      departureMinute,
      arrivalMinute,
      cruiseAltitudeMeters: 9_500 + (i % 4) * 800,
      status: 'airborne',
      isPlayerOwned: route.isPlayerOwned,
    });
  }

  return {
    mode: 'stress',
    airports,
    routes,
    flights,
  };
}

/**
 * Generates the 16-aircraft N/E/S/W cardinal heading, billboarding & culling inspection rig
 * across four latitudes (0°, +35°, -35°, +60°), plus a far-side antipodal occlusion probe.
 */
export function buildCardinalRigDataset(): PrototypeDataset {
  const airports = buildPrototypeAirports();
  const latitudeBands = [0, 35, -35, 60] as const;
  const cardinals: readonly {
    readonly code: 'N' | 'E' | 'S' | 'W';
    readonly bearingDeg: number;
    readonly lonOffset: number;
    readonly color: readonly [number, number, number, number];
  }[] = [
    { code: 'N', bearingDeg: 0, lonOffset: -18, color: [56, 189, 248, 255] },
    { code: 'E', bearingDeg: 90, lonOffset: -6, color: [52, 211, 153, 255] },
    { code: 'S', bearingDeg: 180, lonOffset: 6, color: [251, 191, 36, 255] },
    { code: 'W', bearingDeg: 270, lonOffset: 18, color: [248, 113, 113, 255] },
  ];

  const routes: MapRouteView[] = [];
  const flights: MapFlightView[] = [];

  for (const latBand of latitudeBands) {
    for (const c of cardinals) {
      const origin = { lon: c.lonOffset, lat: latBand };
      const target = stepGeoPointAlongBearing(origin, c.bearingDeg, 6.5);
      const probeId = `probe-lat${latBand >= 0 ? 'p' : 'm'}${String(Math.abs(latBand))}-${c.code}`;
      routes.push({
        id: `rt-${probeId}`,
        originId: asAirportId(`ap-${probeId}-o`),
        destinationId: asAirportId(`ap-${probeId}-d`),
        origin,
        destination: target,
        isPlayerOwned: true,
        active: true,
        colorRgba: c.color,
      });
      flights.push({
        id: probeId,
        serviceId: `rt-${probeId}`,
        label: `${c.code} ${String(c.bearingDeg)}° (${latBand >= 0 ? '+' : ''}${String(latBand)}°)`,
        origin,
        destination: target,
        departureMinute: 0,
        arrivalMinute: 1000,
        cruiseAltitudeMeters: 11_000,
        status: 'airborne',
        isPlayerOwned: true,
        colorRgba: c.color,
        staticProbe: {
          position: origin,
          headingDeg: c.bearingDeg,
          cardinal: c.code,
          latitudeBandDeg: latBand,
        },
      });
    }
  }

  // Add one antipodal probe on the far hemisphere (lon 180°, lat 0°) to verify globe hemisphere occlusion
  const farOrigin = { lon: 180, lat: 0 };
  const farTarget = stepGeoPointAlongBearing(farOrigin, 0, 6);
  flights.push({
    id: 'probe-farside-N',
    label: 'FAR N 0° (180°E)',
    origin: farOrigin,
    destination: farTarget,
    departureMinute: 0,
    arrivalMinute: 1000,
    cruiseAltitudeMeters: 11_000,
    status: 'airborne',
    isPlayerOwned: false,
    colorRgba: [192, 132, 252, 255],
    staticProbe: {
      position: farOrigin,
      headingDeg: 0,
      cardinal: 'N',
      latitudeBandDeg: 0,
    },
  });

  return {
    mode: 'cardinal',
    airports,
    routes,
    flights,
  };
}
