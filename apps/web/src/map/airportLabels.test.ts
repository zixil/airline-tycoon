import { asAirportId } from '@airline-tycoon/shared';
import { describe, expect, it } from 'vitest';
import {
  METRO_LOCAL_DOT_MIN_ZOOM,
  buildMultiAirportCityIndex,
  classifyAirportDotTier,
  collectActiveRouteEndpointIds,
  computeAirportDotVisualMeta,
  computeAirportHubScore,
  computeAirportLabelPriority,
  computeSpatiallyThinnedDotMinZooms,
  derivePlayerBaseAirportIds,
  formatAirportLabelText,
  normalizeCityName,
  pickTopVisibleAirportId,
  selectVisibleAirportLabels,
} from './airportLabels.js';
import type { MapAirportView, MapRouteView } from './types.js';

function makeAirport(
  overrides: Partial<Omit<MapAirportView, 'id'>> & {
    readonly id: string;
    readonly iataCode: string;
    readonly city: string;
  },
): MapAirportView {
  return {
    id: asAirportId(overrides.id),
    iataCode: overrides.iataCode,
    icaoCode: overrides.icaoCode ?? `K${overrides.iataCode}`,
    name: overrides.name ?? `${overrides.city} Airport`,
    city: overrides.city,
    country: overrides.country ?? 'US',
    region: overrides.region ?? 'NA',
    lon: overrides.lon ?? -73.78,
    lat: overrides.lat ?? 40.64,
    isHub: overrides.isHub ?? false,
    movementsPerHour: overrides.movementsPerHour ?? 60,
    populationCatchment: overrides.populationCatchment ?? 1_000_000,
  };
}

describe('airportLabels: multi-airport city grouping & disambiguation', () => {
  const jfk = makeAirport({
    id: 'APT_JFK',
    iataCode: 'JFK',
    icaoCode: 'KJFK',
    city: 'New York',
    country: 'US',
    lon: -73.779,
    lat: 40.639,
    movementsPerHour: 144,
    populationCatchment: 12_300_000,
  });
  const lga = makeAirport({
    id: 'APT_LGA',
    iataCode: 'LGA',
    icaoCode: 'KLGA',
    city: 'New York',
    country: 'US',
    lon: -73.872,
    lat: 40.777,
    movementsPerHour: 88,
    populationCatchment: 12_300_000,
  });
  const ewr = makeAirport({
    id: 'APT_EWR',
    iataCode: 'EWR',
    icaoCode: 'KEWR',
    city: 'New York',
    country: 'US',
    lon: -74.174,
    lat: 40.692,
    movementsPerHour: 102,
    populationCatchment: 12_300_000,
  });
  const lhr = makeAirport({
    id: 'APT_LHR',
    iataCode: 'LHR',
    icaoCode: 'EGLL',
    city: 'London',
    country: 'GB',
    region: 'EU',
    lon: -0.454,
    lat: 51.47,
    movementsPerHour: 130,
    populationCatchment: 9_500_000,
  });
  const lgw = makeAirport({
    id: 'APT_LGW',
    iataCode: 'LGW',
    icaoCode: 'EGKK',
    city: 'London',
    country: 'GB',
    region: 'EU',
    lon: -0.19,
    lat: 51.153,
    movementsPerHour: 76,
    populationCatchment: 9_500_000,
  });
  const yxu = makeAirport({
    id: 'APT_YXU',
    iataCode: 'YXU',
    icaoCode: 'CYXU',
    city: 'London',
    country: 'CA',
    region: 'NA',
    lon: -81.153,
    lat: 43.035,
    movementsPerHour: 24,
    populationCatchment: 420_000,
  });
  const spiIl = makeAirport({
    id: 'APT_SPI',
    iataCode: 'SPI',
    icaoCode: 'KSPI',
    city: 'Springfield',
    country: 'US',
    lon: -89.678,
    lat: 39.844,
    movementsPerHour: 20,
    populationCatchment: 210_000,
  });
  const sgfMo = makeAirport({
    id: 'APT_SGF',
    iataCode: 'SGF',
    icaoCode: 'KSGF',
    city: 'Springfield',
    country: 'US',
    lon: -93.388,
    lat: 37.245,
    movementsPerHour: 28,
    populationCatchment: 470_000,
  });

  const sampleAirports = [jfk, lga, ewr, lhr, lgw, yxu, spiIl, sgfMo];

  it('normalizes diacritics and whitespace consistently', () => {
    expect(normalizeCityName('  São   Paulo ')).toBe('sao paulo');
    expect(normalizeCityName('München')).toBe('munchen');
  });

  it('groups co-terminals within 100 km while keeping cross-country and distant homonyms separate', () => {
    const index = buildMultiAirportCityIndex(sampleAirports);

    const nycGroup = index.groupsByAirportId.get(jfk.id);
    expect(nycGroup).toBeDefined();
    expect(nycGroup?.primaryAirportId).toBe(jfk.id);
    expect(nycGroup?.memberIds).toEqual([jfk.id, ewr.id, lga.id]);
    expect(index.groupsByAirportId.get(lga.id)).toBe(nycGroup);
    expect(index.groupsByAirportId.get(ewr.id)).toBe(nycGroup);

    // London, GB forms a 2-airport group; London, CA stays a single-airport city
    const lonGbGroup = index.groupsByAirportId.get(lhr.id);
    expect(lonGbGroup).toBeDefined();
    expect(lonGbGroup?.primaryAirportId).toBe(lhr.id);
    expect(lonGbGroup?.memberIds).toEqual([lhr.id, lgw.id]);
    expect(index.groupsByAirportId.get(yxu.id)).toBeUndefined();

    // Springfield, IL and Springfield, MO are > 100 km apart -> separate single-airport cities
    expect(index.groupsByAirportId.get(spiIl.id)).toBeUndefined();
    expect(index.groupsByAirportId.get(sgfMo.id)).toBeUndefined();
  });

  it('formats city, iata, icao, and none modes with zoom-aware multi-airport disambiguation', () => {
    const index = buildMultiAirportCityIndex(sampleAirports);

    // zoom < 6 in city mode: primary gets plain city, secondary is suppressed unless base/selected/hovered
    expect(
      formatAirportLabelText({
        airport: jfk,
        cityIndex: index,
        labelMode: 'city',
        zoom: 3,
        isSelectedOrHovered: false,
        isPlayerBase: false,
      }),
    ).toBe('New York');
    expect(
      formatAirportLabelText({
        airport: lga,
        cityIndex: index,
        labelMode: 'city',
        zoom: 3,
        isSelectedOrHovered: false,
        isPlayerBase: false,
      }),
    ).toBeNull();
    expect(
      formatAirportLabelText({
        airport: lga,
        cityIndex: index,
        labelMode: 'city',
        zoom: 3,
        isSelectedOrHovered: false,
        isPlayerBase: true,
      }),
    ).toBe('New York (LGA)');
    expect(
      formatAirportLabelText({
        airport: ewr,
        cityIndex: index,
        labelMode: 'city',
        zoom: 3,
        isSelectedOrHovered: true,
        isPlayerBase: false,
      }),
    ).toBe('New York (EWR)');

    // zoom >= 6 in city mode: multi-airport cities disambiguate, single-airport cities stay plain
    expect(
      formatAirportLabelText({
        airport: jfk,
        cityIndex: index,
        labelMode: 'city',
        zoom: 6,
        isSelectedOrHovered: false,
        isPlayerBase: false,
      }),
    ).toBe('New York (JFK)');
    expect(
      formatAirportLabelText({
        airport: lga,
        cityIndex: index,
        labelMode: 'city',
        zoom: 6,
        isSelectedOrHovered: false,
        isPlayerBase: false,
      }),
    ).toBe('New York (LGA)');
    expect(
      formatAirportLabelText({
        airport: yxu,
        cityIndex: index,
        labelMode: 'city',
        zoom: 7,
        isSelectedOrHovered: false,
        isPlayerBase: false,
      }),
    ).toBe('London');

    // iata & icao modes
    expect(
      formatAirportLabelText({
        airport: lhr,
        cityIndex: index,
        labelMode: 'iata',
        zoom: 2,
        isSelectedOrHovered: false,
        isPlayerBase: false,
      }),
    ).toBe('LHR');
    expect(
      formatAirportLabelText({
        airport: lhr,
        cityIndex: index,
        labelMode: 'icao',
        zoom: 2,
        isSelectedOrHovered: false,
        isPlayerBase: false,
      }),
    ).toBe('EGLL');

    // none mode hides non-selected/non-hovered labels and reveals selected/hovered
    expect(
      formatAirportLabelText({
        airport: jfk,
        cityIndex: index,
        labelMode: 'none',
        zoom: 8,
        isSelectedOrHovered: false,
        isPlayerBase: true,
      }),
    ).toBeNull();
    expect(
      formatAirportLabelText({
        airport: jfk,
        cityIndex: index,
        labelMode: 'none',
        zoom: 2,
        isSelectedOrHovered: true,
        isPlayerBase: false,
      }),
    ).toBe('New York (JFK)');
  });
});

describe('airportLabels: multi-base priority, zoom culling & collision suppression', () => {
  it('derives multiple player base IDs from homeAirportId, non-sold fleet bases, and extra bases', () => {
    const bases = derivePlayerBaseAirportIds({
      homeAirportId: 'APT_JFK',
      fleet: [
        { maintenanceBaseId: 'APT_LAX', lifecycle: 'active' },
        { maintenanceBaseId: 'APT_ORD', lifecycle: 'retiring' },
        { maintenanceBaseId: 'APT_MIA', lifecycle: 'sold' },
      ],
      additionalBaseAirportIds: ['APT_SFO'],
    });

    expect(bases.has('APT_JFK')).toBe(true);
    expect(bases.has('APT_LAX')).toBe(true);
    expect(bases.has('APT_ORD')).toBe(true);
    expect(bases.has('APT_SFO')).toBe(true);
    expect(bases.has('APT_MIA')).toBe(false);
  });

  it('prefers authoritative operatingBaseIds when provided so a closed original homeAirportId is excluded', () => {
    const bases = derivePlayerBaseAirportIds({
      homeAirportId: 'APT_JFK',
      operatingBaseIds: ['APT_LAX', 'APT_ORD'],
      fleet: [{ maintenanceBaseId: 'APT_LAX', lifecycle: 'active' }],
    });

    expect(bases.has('APT_LAX')).toBe(true);
    expect(bases.has('APT_ORD')).toBe(true);
    expect(bases.has('APT_JFK')).toBe(false);
  });

  it('P1-1.6f: highlights planned operating bases with yellow tier, persistent IATA label, and zoom-0 dot visibility', () => {
    const lxa = makeAirport({
      id: 'APT_LXA',
      iataCode: 'LXA',
      city: 'Lhasa',
      country: 'CN',
      lon: 90.91,
      lat: 29.3,
      movementsPerHour: 18,
      populationCatchment: 500_000,
    });
    const jfk = makeAirport({
      id: 'APT_JFK',
      iataCode: 'JFK',
      city: 'New York',
      country: 'US',
      lon: -73.78,
      lat: 40.64,
      movementsPerHour: 120,
      populationCatchment: 12_000_000,
    });
    const index = buildMultiAirportCityIndex([jfk, lxa]);
    const meta = computeAirportDotVisualMeta({
      airport: lxa,
      cityIndex: index,
      baseAirportIds: new Set([jfk.id]),
      plannedBaseAirportIds: new Set([lxa.id]),
    });
    expect(meta.isPlannedBase).toBe(true);
    expect(meta.isBase).toBe(false);
    expect(meta.dotMinZoom).toBe(0);

    const labels = selectVisibleAirportLabels({
      airports: [jfk, lxa],
      cityIndex: index,
      labelMode: 'none',
      zoom: 1.5,
      baseAirportIds: new Set([jfk.id]),
      plannedBaseAirportIds: new Set([lxa.id]),
      project: (lon, lat) => ({ x: 400 + lon * 2, y: 300 - lat * 2 }),
      viewport: { width: 1280, height: 720 },
    });
    const lxaLbl = labels.find((l) => l.airportId === lxa.id);
    expect(lxaLbl).toBeDefined();
    expect(lxaLbl?.tier).toBe('plannedBase');
    expect(lxaLbl?.text).toBe('LXA');
    expect(lxaLbl?.color).toEqual([234, 179, 8, 255]);
  });

  it('orders priority strictly as selected > hovered > player base(s) > normal hub score', () => {
    const hub = makeAirport({
      id: 'APT_HUB',
      iataCode: 'HUB',
      city: 'MegaHub',
      movementsPerHour: 150,
      populationCatchment: 20_000_000,
    });
    const smallBase = makeAirport({
      id: 'APT_BSE',
      iataCode: 'BSE',
      city: 'SmallBase',
      movementsPerHour: 20,
      populationCatchment: 100_000,
    });

    const pSelected = computeAirportLabelPriority({
      airport: smallBase,
      hubScore: computeAirportHubScore(smallBase),
      isSelected: true,
      isHovered: false,
      isPlayerBase: false,
    });
    const pHovered = computeAirportLabelPriority({
      airport: smallBase,
      hubScore: computeAirportHubScore(smallBase),
      isSelected: false,
      isHovered: true,
      isPlayerBase: false,
    });
    const pBase = computeAirportLabelPriority({
      airport: smallBase,
      hubScore: computeAirportHubScore(smallBase),
      isSelected: false,
      isHovered: false,
      isPlayerBase: true,
    });
    const pNormalHub = computeAirportLabelPriority({
      airport: hub,
      hubScore: computeAirportHubScore(hub),
      isSelected: false,
      isHovered: false,
      isPlayerBase: false,
    });

    expect(pSelected.priority).toBeGreaterThan(pHovered.priority);
    expect(pHovered.priority).toBeGreaterThan(pBase.priority);
    expect(pBase.priority).toBeGreaterThan(pNormalHub.priority);
  });

  it('elevates multiple player bases over normal hubs while treating active-route non-base airports as normal', () => {
    // Build 60 major hubs so normal rank-45 culling at zoom=1.5 excludes low-score airports
    const airports: MapAirportView[] = [];
    for (let i = 0; i < 60; i += 1) {
      const code = `H${String(i).padStart(2, '0')}`;
      airports.push(
        makeAirport({
          id: `APT_${code}`,
          iataCode: code,
          city: `HubCity ${String(i)}`,
          country: 'US',
          lon: -120 + (i % 10) * 12,
          lat: 10 + Math.floor(i / 10) * 10,
          movementsPerHour: 120 - i,
          populationCatchment: 8_000_000 - i * 50_000,
        }),
      );
    }

    // Two small player bases (primary home + secondary fleet base)
    const homeBase = makeAirport({
      id: 'APT_HB1',
      iataCode: 'HB1',
      city: 'HomeBaseOne',
      lon: -70,
      lat: 42,
      movementsPerHour: 18,
      populationCatchment: 90_000,
    });
    const secondBase = makeAirport({
      id: 'APT_HB2',
      iataCode: 'HB2',
      city: 'HomeBaseTwo',
      lon: 12,
      lat: 48,
      movementsPerHour: 16,
      populationCatchment: 80_000,
    });
    // A small regional airport that might have an active route in WorldMapScreen, but is NOT a player base
    const activeRouteRegional = makeAirport({
      id: 'APT_REG',
      iataCode: 'REG',
      city: 'RouteSpoke',
      lon: 45,
      lat: 25,
      movementsPerHour: 14,
      populationCatchment: 60_000,
    });
    airports.push(homeBase, secondBase, activeRouteRegional);

    const cityIndex = buildMultiAirportCityIndex(airports);
    const baseAirportIds = derivePlayerBaseAirportIds({
      homeAirportId: homeBase.id,
      fleet: [{ maintenanceBaseId: secondBase.id, lifecycle: 'active' }],
    });

    // Spread projections widely so collision does not interfere with zoom-tier check
    const visible = selectVisibleAirportLabels({
      airports,
      cityIndex,
      labelMode: 'city',
      zoom: 1.5,
      baseAirportIds,
      project: (lon, lat) => ({ x: (lon + 180) * 10, y: (90 - lat) * 10 }),
      viewport: { width: 4000, height: 2000 },
    });

    const visibleIds = new Set(visible.map((v) => v.airportId));
    expect(visibleIds.has(homeBase.id)).toBe(true);
    expect(visibleIds.has(secondBase.id)).toBe(true);
    // Active-route regional airport is NOT elevated above normal hub culling at global zoom
    expect(visibleIds.has(activeRouteRegional.id)).toBe(false);
  });

  it('suppresses overlapping lower-priority labels deterministically in 2D screen space', () => {
    const bigHub = makeAirport({
      id: 'APT_BIG',
      iataCode: 'BIG',
      city: 'Metropolis',
      lon: 10,
      lat: 50,
      movementsPerHour: 140,
      populationCatchment: 10_000_000,
    });
    const nearbyMedium = makeAirport({
      id: 'APT_MED',
      iataCode: 'MED',
      city: 'NearbyCity',
      lon: 10.2,
      lat: 50.1,
      movementsPerHour: 95,
      populationCatchment: 2_000_000,
    });
    const backHemisphere = makeAirport({
      id: 'APT_BCK',
      iataCode: 'BCK',
      city: 'BackSide',
      lon: -170,
      lat: -30,
      movementsPerHour: 150,
      populationCatchment: 12_000_000,
    });

    const airports = [bigHub, nearbyMedium, backHemisphere];
    const cityIndex = buildMultiAirportCityIndex(airports);

    const visible = selectVisibleAirportLabels({
      airports,
      cityIndex,
      labelMode: 'city',
      zoom: 7,
      project: (lon) => {
        if (lon < -100) return null; // Back of globe
        // Place bigHub and nearbyMedium only 8px apart so their bounding boxes collide
        return lon === 10 ? { x: 400, y: 300 } : { x: 408, y: 302 };
      },
      viewport: { width: 960, height: 520 },
    });

    expect(visible.map((v) => v.airportId)).toEqual([bigHub.id]);

    // Selecting nearbyMedium promotes it above bigHub and culls bigHub instead
    const visibleWithSelected = selectVisibleAirportLabels({
      airports,
      cityIndex,
      labelMode: 'city',
      zoom: 7,
      selectedAirportId: nearbyMedium.id,
      project: (lon) => {
        if (lon < -100) return null;
        return lon === 10 ? { x: 400, y: 300 } : { x: 408, y: 302 };
      },
      viewport: { width: 960, height: 520 },
    });

    expect(visibleWithSelected.map((v) => v.airportId)).toEqual([nearbyMedium.id]);
  });
});

describe('airportLabels: dot tiering, visibility overrides, sort-key & hit-testing', () => {
  it('assigns deterministic dot tiers and minZoom thresholds from hubRank', () => {
    expect(classifyAirportDotTier(0)).toEqual({ dotTier: 1, baseDotMinZoom: 0 });
    expect(classifyAirportDotTier(149)).toEqual({ dotTier: 1, baseDotMinZoom: 0 });
    expect(classifyAirportDotTier(150)).toEqual({ dotTier: 2, baseDotMinZoom: 2.5 });
    expect(classifyAirportDotTier(649)).toEqual({ dotTier: 2, baseDotMinZoom: 2.5 });
    expect(classifyAirportDotTier(650)).toEqual({ dotTier: 3, baseDotMinZoom: 4.2 });
    expect(classifyAirportDotTier(1_599)).toEqual({ dotTier: 3, baseDotMinZoom: 4.2 });
    expect(classifyAirportDotTier(1_600)).toEqual({ dotTier: 4, baseDotMinZoom: 5.8 });
  });

  it('keeps player bases, selected/hovered airports, and active route endpoints visible at all zooms while preserving sort-key hierarchy', () => {
    // Construct 1,650 synthetic airports so tail airports fall cleanly into Tier 4 (hubRank >= 1600)
    const airports: MapAirportView[] = [];
    for (let i = 0; i < 1_650; i += 1) {
      const code = `A${String(i).padStart(3, '0')}`;
      airports.push(
        makeAirport({
          id: `APT_${code}`,
          iataCode: code,
          city: `City ${String(i)}`,
          country: 'US',
          lon: -120 + (i % 60),
          lat: 20 + Math.floor(i / 60),
          movementsPerHour: Math.max(1, 200 - Math.floor(i / 10)),
          populationCatchment: Math.max(1_000, 10_000_000 - i * 5_000),
        }),
      );
    }

    const getAt = (idx: number): MapAirportView => {
      const item = airports[idx];
      if (!item) throw new Error(`Missing test airport at index ${String(idx)}`);
      return item;
    };

    const cityIndex = buildMultiAirportCityIndex(airports);
    const tier1Hub = getAt(0);
    const tier2Mid = getAt(200);
    const tier3Reg = getAt(900);
    const tier4Normal = getAt(1_610);
    const tier4Base = getAt(1_611);
    const tier4RouteEnd = getAt(1_612);
    const tier4Hovered = getAt(1_613);
    const tier4Selected = getAt(1_614);
    const tier4InactiveRouteEnd = getAt(1_615);

    const routes: readonly MapRouteView[] = [
      {
        id: 'r-active',
        originId: tier1Hub.id,
        destinationId: tier4RouteEnd.id,
        origin: { lon: tier1Hub.lon, lat: tier1Hub.lat },
        destination: { lon: tier4RouteEnd.lon, lat: tier4RouteEnd.lat },
        isPlayerOwned: true,
        active: true,
      },
      {
        id: 'r-inactive',
        originId: tier1Hub.id,
        destinationId: tier4InactiveRouteEnd.id,
        origin: { lon: tier1Hub.lon, lat: tier1Hub.lat },
        destination: { lon: tier4InactiveRouteEnd.lon, lat: tier4InactiveRouteEnd.lat },
        isPlayerOwned: false,
        active: false,
      },
    ];
    const activeRouteEndpointIds = collectActiveRouteEndpointIds(routes);
    const baseAirportIds = new Set<string>([tier4Base.id]);

    const common = {
      cityIndex,
      baseAirportIds,
      activeRouteEndpointIds,
      selectedAirportId: tier4Selected.id,
      hoveredAirportId: tier4Hovered.id,
    };

    const mTier1 = computeAirportDotVisualMeta({ airport: tier1Hub, ...common });
    const mTier2 = computeAirportDotVisualMeta({ airport: tier2Mid, ...common });
    const mTier3 = computeAirportDotVisualMeta({ airport: tier3Reg, ...common });
    const mTier4Normal = computeAirportDotVisualMeta({ airport: tier4Normal, ...common });
    const mTier4Base = computeAirportDotVisualMeta({ airport: tier4Base, ...common });
    const mTier4RouteEnd = computeAirportDotVisualMeta({ airport: tier4RouteEnd, ...common });
    const mTier4InactiveEnd = computeAirportDotVisualMeta({
      airport: tier4InactiveRouteEnd,
      ...common,
    });
    const mTier4Hovered = computeAirportDotVisualMeta({ airport: tier4Hovered, ...common });
    const mTier4Selected = computeAirportDotVisualMeta({ airport: tier4Selected, ...common });

    // Visibility overrides: base, route endpoint, hovered, selected all have dotMinZoom = 0
    expect(mTier1.dotMinZoom).toBe(0);
    expect(mTier2.dotMinZoom).toBe(2.5);
    expect(mTier3.dotMinZoom).toBe(4.2);
    expect(mTier4Normal.dotMinZoom).toBe(5.8);
    expect(mTier4InactiveEnd.dotMinZoom).toBe(5.8);
    expect(mTier4Base.dotMinZoom).toBe(0);
    expect(mTier4RouteEnd.dotMinZoom).toBe(0);
    expect(mTier4Hovered.dotMinZoom).toBe(0);
    expect(mTier4Selected.dotMinZoom).toBe(0);

    // Deterministic draw order: Tier 4 < Tier 3 < Tier 2 < Tier 1 < base < hovered < selected
    expect(mTier4Normal.sortKey).toBeLessThan(mTier3.sortKey);
    expect(mTier3.sortKey).toBeLessThan(mTier2.sortKey);
    expect(mTier2.sortKey).toBeLessThan(mTier1.sortKey);
    expect(mTier1.sortKey).toBeLessThan(mTier4Base.sortKey);
    expect(mTier4Base.sortKey).toBeLessThan(mTier4Hovered.sortKey);
    expect(mTier4Hovered.sortKey).toBeLessThan(mTier4Selected.sortKey);
  });

  it('ignores hidden airports during hit-testing and picks the highest sortKey visible dot', () => {
    const features = [
      { properties: { id: 'APT_HIDDEN', dotMinZoom: 5.8, sortKey: 999_999 } },
      { properties: { id: 'APT_MED', dotMinZoom: 2.5, sortKey: 300_500 } },
      { properties: { id: 'APT_HUB', dotMinZoom: 0, sortKey: 401_200 } },
    ];

    // At zoom 1.5, only APT_HUB is visible
    expect(pickTopVisibleAirportId(features, 1.5)).toBe('APT_HUB');

    // At zoom 3.0, both APT_MED and APT_HUB are visible -> APT_HUB wins by sortKey; APT_HIDDEN still ignored
    expect(pickTopVisibleAirportId(features, 3.0)).toBe('APT_HUB');

    // At zoom 6.0, APT_HIDDEN becomes visible and wins by highest sortKey
    expect(pickTopVisibleAirportId(features, 6.0)).toBe('APT_HIDDEN');

    // If only hidden features exist under cursor at low zoom, returns null
    expect(
      pickTopVisibleAirportId(
        [{ properties: { id: 'APT_ONLY_HIDDEN', dotMinZoom: 5.8, sortKey: 100_000 } }],
        2.0,
      ),
    ).toBeNull();
  });

  it('thins dense US East Coast hubs to one 800 km global anchor, seeds secondary base cleanly, and reveals co-terminals at zoom 6.0', () => {
    const jfk = makeAirport({
      id: 'APT_JFK',
      iataCode: 'JFK',
      icaoCode: 'KJFK',
      city: 'New York',
      country: 'US',
      lon: -73.779,
      lat: 40.639,
      movementsPerHour: 144,
      populationCatchment: 12_300_000,
    });
    const ewr = makeAirport({
      id: 'APT_EWR',
      iataCode: 'EWR',
      icaoCode: 'KEWR',
      city: 'New York',
      country: 'US',
      lon: -74.174,
      lat: 40.692,
      movementsPerHour: 110,
      populationCatchment: 12_300_000,
    });
    const lga = makeAirport({
      id: 'APT_LGA',
      iataCode: 'LGA',
      icaoCode: 'KLGA',
      city: 'New York',
      country: 'US',
      lon: -73.872,
      lat: 40.777,
      movementsPerHour: 95,
      populationCatchment: 12_300_000,
    });
    const phl = makeAirport({
      id: 'APT_PHL',
      iataCode: 'PHL',
      icaoCode: 'KPHL',
      city: 'Philadelphia',
      country: 'US',
      lon: -75.241,
      lat: 39.872,
      movementsPerHour: 100,
      populationCatchment: 6_200_000,
    });
    const bos = makeAirport({
      id: 'APT_BOS',
      iataCode: 'BOS',
      icaoCode: 'KBOS',
      city: 'Boston',
      country: 'US',
      lon: -71.005,
      lat: 42.364,
      movementsPerHour: 108,
      populationCatchment: 4_900_000,
    });
    const iad = makeAirport({
      id: 'APT_IAD',
      iataCode: 'IAD',
      icaoCode: 'KIAD',
      city: 'Washington',
      country: 'US',
      lon: -77.456,
      lat: 38.944,
      movementsPerHour: 112,
      populationCatchment: 6_300_000,
    });
    const dca = makeAirport({
      id: 'APT_DCA',
      iataCode: 'DCA',
      icaoCode: 'KDCA',
      city: 'Washington',
      country: 'US',
      lon: -77.038,
      lat: 38.852,
      movementsPerHour: 86,
      populationCatchment: 6_300_000,
    });
    const ord = makeAirport({
      id: 'APT_ORD',
      iataCode: 'ORD',
      icaoCode: 'KORD',
      city: 'Chicago',
      country: 'US',
      lon: -87.904,
      lat: 41.979,
      movementsPerHour: 150,
      populationCatchment: 9_500_000,
    });

    const corridor = [jfk, ewr, lga, phl, bos, iad, dca, ord];
    const cityIndex = buildMultiAirportCityIndex(corridor);

    // Without a base override: ORD and JFK (> 800 km apart) get dotMinZoom = 0; East Coast corridor thins to JFK only
    const thinnedDefault = computeSpatiallyThinnedDotMinZooms(corridor, cityIndex);
    const eastCoastGlobal = [jfk, ewr, lga, phl, bos, iad, dca].filter(
      (ap) => thinnedDefault.get(ap.id) === 0,
    );
    expect(eastCoastGlobal.map((ap) => ap.id)).toEqual([jfk.id]);
    expect(thinnedDefault.get(ord.id)).toBe(0);

    // BOS (~300 km from JFK) and IAD (~367 km from JFK) reveal at continental band (3.4)
    expect(thinnedDefault.get(bos.id)).toBe(3.4);
    expect(thinnedDefault.get(iad.id)).toBe(3.4);
    // PHL (~152 km from JFK) reveals at regional band (4.8)
    expect(thinnedDefault.get(phl.id)).toBe(4.8);
    // Co-terminals (< 60 km from metro anchors) reveal at metro/local band (6.0)
    expect(thinnedDefault.get(ewr.id)).toBe(METRO_LOCAL_DOT_MIN_ZOOM);
    expect(thinnedDefault.get(lga.id)).toBe(METRO_LOCAL_DOT_MIN_ZOOM);
    expect(thinnedDefault.get(dca.id)).toBe(METRO_LOCAL_DOT_MIN_ZOOM);

    // Choosing secondary co-terminal EWR as home base seeds EWR into the global slot without colliding with JFK
    const baseIds = new Set<string>([ewr.id]);
    const thinnedWithEwrBase = computeSpatiallyThinnedDotMinZooms(corridor, cityIndex, baseIds);
    expect(thinnedWithEwrBase.get(ewr.id)).toBe(0);
    expect(thinnedWithEwrBase.get(jfk.id)).toBe(METRO_LOCAL_DOT_MIN_ZOOM);
    expect(thinnedWithEwrBase.get(lga.id)).toBe(METRO_LOCAL_DOT_MIN_ZOOM);

    // Active route endpoint override still makes LGA visible at zoom 0 when a route touches it
    const lgaMetaWithRoute = computeAirportDotVisualMeta({
      airport: lga,
      cityIndex,
      dotMinZoomByAirportId: thinnedWithEwrBase,
      baseAirportIds: baseIds,
      activeRouteEndpointIds: new Set([lga.id]),
    });
    expect(lgaMetaWithRoute.dotMinZoom).toBe(0);
    expect(lgaMetaWithRoute.dotTier).toBe(1);
  });
});
