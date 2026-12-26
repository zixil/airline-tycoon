import {
  asAirlineId,
  asAirportId,
  buildGeographicPairKey,
  type RoutePairIndexItem,
} from '@airline-tycoon/shared';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MAP_LAYER_PREFERENCES,
  PairArcGeometryCache,
  buildGreatCircleArcSegments,
  buildUniformDashedPolylines,
  orderPickedRoutePairCandidates,
  partitionMapRoutePairs,
  resolveRivalHighlightHex,
  resolveRivalHighlightRgb,
  type MapAirportView,
  type PickedRoutePairCandidate,
} from './index.js';

const APT_A = asAirportId('APT_AAA');
const APT_B = asAirportId('APT_BBB');
const APT_C = asAirportId('APT_CCC');
const APT_D = asAirportId('APT_DDD');

const AIRLINE_PARTNER = asAirlineId('AIRLINE_AI_1');
const AIRLINE_RIVAL_1 = asAirlineId('AIRLINE_AI_2');
const AIRLINE_RIVAL_2 = asAirlineId('AIRLINE_AI_3');

const AIRPORTS: readonly MapAirportView[] = [
  { id: APT_A, iataCode: 'AAA', name: 'Alpha', city: 'Alpha City', country: 'US', region: 'NA', lon: -100, lat: 40 },
  { id: APT_B, iataCode: 'BBB', name: 'Bravo', city: 'Bravo City', country: 'US', region: 'NA', lon: -80, lat: 40 },
  { id: APT_C, iataCode: 'CCC', name: 'Charlie', city: 'Charlie City', country: 'US', region: 'NA', lon: -90, lat: 45 },
  { id: APT_D, iataCode: 'DDD', name: 'Delta', city: 'Delta City', country: 'US', region: 'NA', lon: -90, lat: 35 },
];

const AIRPORT_BY_ID = new Map(AIRPORTS.map((ap) => [ap.id, ap] as const));

describe('P0-4 Geographic Route-Pair Partitioning, Caching & Chooser Ordering', () => {
  it('deduplicates pairs across directions/airlines into mutually exclusive layers with zero duplicate geometry', () => {
    const rawPairs: RoutePairIndexItem[] = [
      // Duplicate reversed pair entries for {A, B} with both own committed & rival
      {
        pairKey: buildGeographicPairKey(APT_A, APT_B),
        airportAId: APT_A,
        airportBId: APT_B,
        hasOwnCommitted: true,
        hasOwnQueued: true, // committed + queued -> must stay SOLID (own_committed)
        partnerAirlineIds: [AIRLINE_PARTNER],
        rivalAirlineIds: [AIRLINE_RIVAL_1],
      },
      {
        pairKey: buildGeographicPairKey(APT_B, APT_A),
        airportAId: APT_B,
        airportBId: APT_A,
        hasOwnCommitted: false,
        hasOwnQueued: false,
        partnerAirlineIds: [],
        rivalAirlineIds: [AIRLINE_RIVAL_2],
      },
      // Priority 2b: Queued own only (no active own) + partner -> must render DASHED own_queued
      {
        pairKey: buildGeographicPairKey(APT_A, APT_C),
        airportAId: APT_A,
        airportBId: APT_C,
        hasOwnCommitted: false,
        hasOwnQueued: true,
        partnerAirlineIds: [AIRLINE_PARTNER],
        rivalAirlineIds: [AIRLINE_RIVAL_1],
      },
      // Partner only
      {
        pairKey: buildGeographicPairKey(APT_B, APT_C),
        airportAId: APT_B,
        airportBId: APT_C,
        hasOwnCommitted: false,
        hasOwnQueued: false,
        partnerAirlineIds: [AIRLINE_PARTNER],
        rivalAirlineIds: [AIRLINE_RIVAL_1],
      },
      // Highlighted rival
      {
        pairKey: buildGeographicPairKey(APT_B, APT_D),
        airportAId: APT_B,
        airportBId: APT_D,
        hasOwnCommitted: false,
        hasOwnQueued: false,
        partnerAirlineIds: [],
        rivalAirlineIds: [AIRLINE_RIVAL_1],
      },
      // Ordinary rival only -> must have pickable: false
      {
        pairKey: buildGeographicPairKey(APT_C, APT_D),
        airportAId: APT_C,
        airportBId: APT_D,
        hasOwnCommitted: false,
        hasOwnQueued: false,
        partnerAirlineIds: [],
        rivalAirlineIds: [AIRLINE_RIVAL_2],
      },
    ];

    const res = partitionMapRoutePairs({
      routePairs: rawPairs,
      airportById: AIRPORT_BY_ID,
      preferences: {
        ...DEFAULT_MAP_LAYER_PREFERENCES,
        highlightedRivalIds: [AIRLINE_RIVAL_1],
      },
      accentColorHex: '#C9A66B',
    });

    const totalInLayers =
      res.selected.length +
      res.ownCommitted.length +
      res.ownQueued.length +
      res.partner.length +
      res.rivalHighlighted.length +
      res.rivalOrdinary.length +
      res.draftPreview.length;

    // 5 unique unordered pairs across all layers -> zero duplicates
    expect(totalInLayers).toBe(5);
    expect(res.byPairKey.size).toBe(5);

    // Committed + queued own stays SOLID in ownCommitted
    expect(res.ownCommitted).toHaveLength(1);
    expect(res.ownCommitted[0]?.pairKey).toBe(buildGeographicPairKey(APT_A, APT_B));
    expect(res.ownCommitted[0]?.lineStyle).toBe('solid');
    expect(res.ownCommitted[0]?.widthPx).toBe(2);
    expect(res.ownCommitted[0]?.pickable).toBe(true);

    // Queued-only own (2b) renders DASHED in ownQueued (precedes partner/rival)
    expect(res.ownQueued).toHaveLength(1);
    expect(res.ownQueued[0]?.pairKey).toBe(buildGeographicPairKey(APT_A, APT_C));
    expect(res.ownQueued[0]?.lineStyle).toBe('dashed');
    expect(res.ownQueued[0]?.widthPx).toBe(2);
    expect(res.ownQueued[0]?.pickable).toBe(true);

    // Partner
    expect(res.partner).toHaveLength(1);
    expect(res.partner[0]?.widthPx).toBe(1.2);
    expect(res.partner[0]?.pickable).toBe(true);

    // Highlighted rival
    expect(res.rivalHighlighted).toHaveLength(1);
    expect(res.rivalHighlighted[0]?.widthPx).toBe(1.8);
    expect(res.rivalHighlighted[0]?.pickable).toBe(true);

    // Ordinary rival -> non-pickable
    expect(res.rivalOrdinary).toHaveLength(1);
    expect(res.rivalOrdinary[0]?.widthPx).toBe(0.6);
    expect(res.rivalOrdinary[0]?.pickable).toBe(false);
  });

  it('moves selected 2b pair in-place preserving dashed pattern, restyles draft previews in-place, and restores next relationship on cancellation', () => {
    const keyAC = buildGeographicPairKey(APT_A, APT_C);
    const keyAB = buildGeographicPairKey(APT_A, APT_B);

    const pairs: RoutePairIndexItem[] = [
      {
        pairKey: keyAC,
        airportAId: APT_A,
        airportBId: APT_C,
        hasOwnCommitted: false,
        hasOwnQueued: true,
        partnerAirlineIds: [AIRLINE_PARTNER],
        rivalAirlineIds: [],
      },
      {
        pairKey: keyAB,
        airportAId: APT_A,
        airportBId: APT_B,
        hasOwnCommitted: true,
        hasOwnQueued: false,
        partnerAirlineIds: [],
        rivalAirlineIds: [],
      },
    ];

    // Select 2b queued pair -> moves to selected layer in-place, preserving dashed!
    // Draft preview on existing AB -> restyles AB in-place as dotted without duplicating geometry!
    const selectedRes = partitionMapRoutePairs({
      routePairs: pairs,
      airportById: AIRPORT_BY_ID,
      preferences: DEFAULT_MAP_LAYER_PREFERENCES,
      accentColorHex: '#C9A66B',
      selectedPairKey: keyAC,
      draftPreviewPairs: [[APT_A, APT_B]],
    });

    expect(selectedRes.ownQueued).toHaveLength(0);
    expect(selectedRes.selected).toHaveLength(1);
    expect(selectedRes.selected[0]?.pairKey).toBe(keyAC);
    expect(selectedRes.selected[0]?.lineStyle).toBe('dashed');
    expect(selectedRes.selected[0]?.widthPx).toBe(3);

    expect(selectedRes.ownCommitted).toHaveLength(0);
    expect(selectedRes.draftPreview).toHaveLength(1);
    expect(selectedRes.draftPreview[0]?.pairKey).toBe(keyAB);
    expect(selectedRes.draftPreview[0]?.lineStyle).toBe('dotted');
    expect(selectedRes.byPairKey.size).toBe(2);

    // Cancel queued own plan on AC -> restores next visible relationship (partner)
    const afterCancel = partitionMapRoutePairs({
      routePairs: [
        {
          pairKey: keyAC,
          airportAId: APT_A,
          airportBId: APT_C,
          hasOwnCommitted: false,
          hasOwnQueued: false,
          partnerAirlineIds: [AIRLINE_PARTNER],
          rivalAirlineIds: [],
        },
      ],
      airportById: AIRPORT_BY_ID,
      preferences: DEFAULT_MAP_LAYER_PREFERENCES,
      accentColorHex: '#C9A66B',
    });
    expect(afterCancel.ownQueued).toHaveLength(0);
    expect(afterCancel.partner).toHaveLength(1);
    expect(afterCancel.partner[0]?.pairKey).toBe(keyAC);
  });

  it('P1-1.6e: classifies queued 0-plane Flight Line pairs as dashed muted grey (own_queued_unassigned) and preserves dashed when selected', () => {
    const keyAB = buildGeographicPairKey(APT_A, APT_B);
    const keyAC = buildGeographicPairKey(APT_A, APT_C);
    const keyBC = buildGeographicPairKey(APT_B, APT_C);
    const pairs: RoutePairIndexItem[] = [
      {
        pairKey: keyAB,
        airportAId: APT_A,
        airportBId: APT_B,
        hasOwnCommitted: false,
        hasOwnQueued: false,
        hasOwnUnassigned: false,
        hasOwnQueuedUnassigned: true,
        partnerAirlineIds: [],
        rivalAirlineIds: [],
      },
      {
        pairKey: keyAC,
        airportAId: APT_A,
        airportBId: APT_C,
        hasOwnCommitted: false,
        hasOwnQueued: false,
        hasOwnUnassigned: true,
        hasOwnQueuedUnassigned: false,
        partnerAirlineIds: [],
        rivalAirlineIds: [],
      },
      {
        pairKey: keyBC,
        airportAId: APT_B,
        airportBId: APT_C,
        hasOwnCommitted: false,
        hasOwnQueued: true,
        hasOwnUnassigned: false,
        hasOwnQueuedUnassigned: false,
        partnerAirlineIds: [],
        rivalAirlineIds: [],
      },
    ];

    const res = partitionMapRoutePairs({
      routePairs: pairs,
      airportById: AIRPORT_BY_ID,
      preferences: DEFAULT_MAP_LAYER_PREFERENCES,
      accentColorHex: '#22C55E',
    });

    // Queued unassigned -> dashed muted grey (#7A828E), NEVER green accent!
    expect(res.ownQueuedUnassigned).toHaveLength(1);
    expect(res.ownQueuedUnassigned[0]?.pairKey).toBe(keyAB);
    expect(res.ownQueuedUnassigned[0]?.lineStyle).toBe('dashed');
    expect(res.ownQueuedUnassigned[0]?.colorRgba.slice(0, 3)).toEqual([122, 130, 142]);
    expect(res.ownQueuedUnassigned[0]?.pickable).toBe(true);

    // Committed unassigned -> solid muted grey
    expect(res.ownUnassigned).toHaveLength(1);
    expect(res.ownUnassigned[0]?.pairKey).toBe(keyAC);
    expect(res.ownUnassigned[0]?.lineStyle).toBe('solid');
    expect(res.ownUnassigned[0]?.colorRgba.slice(0, 3)).toEqual([122, 130, 142]);

    // Queued assigned -> dashed accent green
    expect(res.ownQueued).toHaveLength(1);
    expect(res.ownQueued[0]?.pairKey).toBe(keyBC);
    expect(res.ownQueued[0]?.lineStyle).toBe('dashed');
    expect(res.ownQueued[0]?.colorRgba.slice(0, 3)).toEqual([34, 197, 94]);

    // Selecting queued unassigned preserves dashed lineStyle
    const selectedRes = partitionMapRoutePairs({
      routePairs: pairs,
      airportById: AIRPORT_BY_ID,
      preferences: DEFAULT_MAP_LAYER_PREFERENCES,
      accentColorHex: '#22C55E',
      selectedPairKey: keyAB,
    });
    expect(selectedRes.selected).toHaveLength(1);
    expect(selectedRes.selected[0]?.baseRelationship).toBe('own_queued_unassigned');
    expect(selectedRes.selected[0]?.lineStyle).toBe('dashed');

    // Hiding showOwnUnassigned hides both committed and queued unassigned arcs
    const hiddenUnassigned = partitionMapRoutePairs({
      routePairs: pairs,
      airportById: AIRPORT_BY_ID,
      preferences: { ...DEFAULT_MAP_LAYER_PREFERENCES, showOwnUnassigned: false },
      accentColorHex: '#22C55E',
    });
    expect(hiddenUnassigned.ownQueuedUnassigned).toHaveLength(0);
    expect(hiddenUnassigned.ownUnassigned).toHaveLength(0);
    expect(hiddenUnassigned.ownQueued).toHaveLength(1);
  });

  it('omits hidden layers completely so they never leave invisible pick targets', () => {
    const pairs: RoutePairIndexItem[] = [
      {
        pairKey: buildGeographicPairKey(APT_A, APT_B),
        airportAId: APT_A,
        airportBId: APT_B,
        hasOwnCommitted: true,
        hasOwnQueued: false,
        partnerAirlineIds: [],
        rivalAirlineIds: [],
      },
      {
        pairKey: buildGeographicPairKey(APT_B, APT_C),
        airportAId: APT_B,
        airportBId: APT_C,
        hasOwnCommitted: false,
        hasOwnQueued: false,
        partnerAirlineIds: [AIRLINE_PARTNER],
        rivalAirlineIds: [],
      },
    ];

    const hidden = partitionMapRoutePairs({
      routePairs: pairs,
      airportById: AIRPORT_BY_ID,
      preferences: {
        showOwn: false,
        showPartner: false,
        showRival: false,
        highlightedRivalIds: [],
        rivalOpacity: 0.26,
      },
      accentColorHex: '#C9A66B',
      selectedPairKey: buildGeographicPairKey(APT_A, APT_B),
    });

    expect(hidden.byPairKey.size).toBe(0);
    expect(hidden.selected).toHaveLength(0);
    expect(hidden.ownCommitted).toHaveLength(0);
    expect(hidden.partner).toHaveLength(0);
  });

  it('caches great-circle geometry by (catalogId, pairKey, projection) without recomputing on style/selection moves', () => {
    const cache = new PairArcGeometryCache();
    const keyAB = buildGeographicPairKey(APT_A, APT_B);
    const orig = { lon: -100, lat: 40 };
    const dest = { lon: -80, lat: 40 };

    const s1 = cache.getSegments({
      catalogId: 'cat-1',
      pairKey: keyAB,
      origin: orig,
      destination: dest,
      projection: 'mercator',
      lineStyle: 'solid',
      isDense: false,
    });
    const s2 = cache.getSegments({
      catalogId: 'cat-1',
      pairKey: keyAB,
      origin: orig,
      destination: dest,
      projection: 'mercator',
      lineStyle: 'solid',
      isDense: false,
    });
    expect(s2).toBe(s1);
    expect(cache.getStats().computeCount).toBe(1);

    const d1 = cache.getSegments({
      catalogId: 'cat-1',
      pairKey: keyAB,
      origin: orig,
      destination: dest,
      projection: 'mercator',
      lineStyle: 'dashed',
      isDense: false,
    });
    expect(d1.length).toBeGreaterThan(2);
    expect(cache.getStats().computeCount).toBe(1);

    // Changing projection computes fresh projection-appropriate geometry
    cache.getSegments({
      catalogId: 'cat-1',
      pairKey: keyAB,
      origin: orig,
      destination: dest,
      projection: 'globe',
      lineStyle: 'solid',
      isDense: false,
    });
    expect(cache.getStats().computeCount).toBe(2);
  });

  it('deduplicates, excludes ordinary rivals, and deterministically orders nearby crossing-arc candidates', () => {
    const raw: PickedRoutePairCandidate[] = [
      {
        pairKey: buildGeographicPairKey(APT_C, APT_D),
        airportAId: APT_C,
        airportBId: APT_D,
        tier: 'rival_ordinary',
        baseRelationship: 'rival_ordinary',
        distancePx: 0.1,
      },
      {
        pairKey: buildGeographicPairKey(APT_B, APT_D),
        airportAId: APT_B,
        airportBId: APT_D,
        tier: 'partner',
        baseRelationship: 'partner',
        distancePx: 1.0,
      },
      {
        pairKey: buildGeographicPairKey(APT_A, APT_B),
        airportAId: APT_A,
        airportBId: APT_B,
        tier: 'own_committed',
        baseRelationship: 'own_committed',
        distancePx: 1.1, // Same half-pixel bucket (2) as partner -> own_committed ranks ahead!
      },
      {
        pairKey: buildGeographicPairKey(APT_A, APT_B),
        airportAId: APT_A,
        airportBId: APT_B,
        tier: 'own_committed',
        baseRelationship: 'own_committed',
        distancePx: 3.5, // Duplicate worse distance -> deduplicated
      },
      {
        pairKey: buildGeographicPairKey(APT_A, APT_C),
        airportAId: APT_A,
        airportBId: APT_C,
        tier: 'rival_highlighted',
        baseRelationship: 'rival_highlighted',
        distancePx: 0.2, // Closer than all others -> ranks first!
      },
    ];

    const ordered = orderPickedRoutePairCandidates(raw);
    expect(ordered.map((c) => c.pairKey)).toEqual([
      buildGeographicPairKey(APT_A, APT_C),
      buildGeographicPairKey(APT_A, APT_B),
      buildGeographicPairKey(APT_B, APT_D),
    ]);
  });

  it('P1-1.6a: partitions committed 0/wk ownUnassigned pairs as pickable muted grey (#7A828E ~70%) and toggles via showOwnUnassigned', () => {
    const keyAB = buildGeographicPairKey(APT_A, APT_B);
    const pairs: RoutePairIndexItem[] = [
      {
        pairKey: keyAB,
        airportAId: APT_A,
        airportBId: APT_B,
        hasOwnCommitted: false,
        hasOwnQueued: false,
        hasOwnUnassigned: true,
        partnerAirlineIds: [AIRLINE_PARTNER],
        rivalAirlineIds: [AIRLINE_RIVAL_1],
      },
    ];

    const shown = partitionMapRoutePairs({
      routePairs: pairs,
      airportById: AIRPORT_BY_ID,
      preferences: { ...DEFAULT_MAP_LAYER_PREFERENCES, showOwnUnassigned: true },
      accentColorHex: '#C9A66B',
    });
    expect(shown.ownUnassigned).toHaveLength(1);
    expect(shown.ownUnassigned[0]?.widthPx).toBe(1.5);
    expect(shown.ownUnassigned[0]?.colorRgba).toEqual([122, 130, 142, 179]);
    expect(shown.ownUnassigned[0]?.pickable).toBe(true);
    expect(shown.partner).toHaveLength(0);

    // Toggling showOwnUnassigned off falls back cleanly to next visible relationship (partner)
    const hidden = partitionMapRoutePairs({
      routePairs: pairs,
      airportById: AIRPORT_BY_ID,
      preferences: { ...DEFAULT_MAP_LAYER_PREFERENCES, showOwnUnassigned: false },
      accentColorHex: '#C9A66B',
    });
    expect(hidden.ownUnassigned).toHaveLength(0);
    expect(hidden.partner).toHaveLength(1);
  });

  it('P1-1.6a: resamples dashed polylines to pixel-uniform spacing across long (JFK->LHR) and short (IST->KWI) legs in Mercator and Globe', () => {
    const jfk = { lon: -73.7781, lat: 40.6413 };
    const lhr = { lon: -0.4543, lat: 51.47 };
    const ist = { lon: 28.7519, lat: 41.2753 };
    const kwi = { lon: 47.9689, lat: 29.2266 };

    const mercatorLenPx = (path: readonly (readonly [number, number, number])[], zoom: number) => {
      const worldPx = 512 * Math.pow(2, zoom);
      const proj = (lon: number, lat: number): readonly [number, number] => {
        const mx = (lon + 180) / 360;
        const rad = (lat * Math.PI) / 180;
        const my = 0.5 - Math.log(Math.tan(Math.PI / 4 + rad / 2)) / (2 * Math.PI);
        return [mx, my];
      };
      let total = 0;
      for (let i = 0; i + 1 < path.length; i += 1) {
        const a = path[i];
        const b = path[i + 1];
        if (!a || !b) continue;
        const [x0, y0] = proj(a[0], a[1]);
        const [x1, y1] = proj(b[0], b[1]);
        total += Math.hypot(x1 - x0, y1 - y0) * worldPx;
      }
      return total;
    };

    const zoom = 2.5;
    const longPoly = buildGreatCircleArcSegments(jfk, lhr, {
      steps: 48,
      peakAltitudeMeters: 12_000,
      projection: 'mercator',
    });
    const shortPoly = buildGreatCircleArcSegments(ist, kwi, {
      steps: 48,
      peakAltitudeMeters: 12_000,
      projection: 'mercator',
    });

    const longDashes = buildUniformDashedPolylines(longPoly, {
      projection: 'mercator',
      zoom,
      dashPx: 8,
      gapPx: 6,
    });
    const shortDashes = buildUniformDashedPolylines(shortPoly, {
      projection: 'mercator',
      zoom,
      dashPx: 8,
      gapPx: 6,
    });

    // Long leg has proportionally more dashes than short leg (not a fixed step count!)
    expect(longDashes.length).toBeGreaterThan(shortDashes.length * 2);

    // Full interior dashes on BOTH legs measure ~8 px (identical visual dash length)
    const longMidDashPx = mercatorLenPx(longDashes[1] ?? [], zoom);
    const shortMidDashPx = mercatorLenPx(shortDashes[1] ?? [], zoom);
    expect(longMidDashPx).toBeGreaterThan(7.5);
    expect(longMidDashPx).toBeLessThan(8.5);
    expect(shortMidDashPx).toBeGreaterThan(7.5);
    expect(shortMidDashPx).toBeLessThan(8.5);
    expect(Math.abs(longMidDashPx - shortMidDashPx)).toBeLessThan(0.5);

    // Globe projection also scales dash counts proportionally with spherical arc length
    const longGlobeDashes = buildUniformDashedPolylines(
      buildGreatCircleArcSegments(jfk, lhr, { steps: 48, peakAltitudeMeters: 12_000, projection: 'globe' }),
      { projection: 'globe', zoom, dashPx: 8, gapPx: 6 },
    );
    const shortGlobeDashes = buildUniformDashedPolylines(
      buildGreatCircleArcSegments(ist, kwi, { steps: 48, peakAltitudeMeters: 12_000, projection: 'globe' }),
      { projection: 'globe', zoom, dashPx: 8, gapPx: 6 },
    );
    expect(longGlobeDashes.length).toBeGreaterThan(shortGlobeDashes.length * 2);
  });

  it('SCALE-1: generates 200 distinct accessible golden-angle rival highlight colors and honors brandColorHex overrides', () => {
    const rivalOrder = Array.from({ length: 200 }, (_, i) => `AIRLINE_AI_${String(i + 1)}`);
    const hexSet = new Set<string>();

    for (let i = 0; i < rivalOrder.length; i += 1) {
      const id = rivalOrder[i] ?? '';
      const rgb = resolveRivalHighlightRgb(id, rivalOrder);
      const hex = resolveRivalHighlightHex(id, rivalOrder);
      expect(hex).toMatch(/^#[0-9A-F]{6}$/);
      hexSet.add(hex);

      // Verify readable brightness on Graphite Dark (#141414) background
      const perceivedLuma = 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
      expect(perceivedLuma).toBeGreaterThan(75);
      expect(perceivedLuma).toBeLessThan(235);
    }

    // All 200 golden-angle colors across 3 lightness bands must be distinct
    expect(hexSet.size).toBe(200);

    // Explicit carrier brandColorHex overrides fallback index
    const brandMap = new Map<string, string>([['AIRLINE_AI_7', '#4ECDC4']]);
    expect(resolveRivalHighlightRgb('AIRLINE_AI_7', rivalOrder, brandMap)).toEqual([78, 205, 196]);
    expect(resolveRivalHighlightHex('AIRLINE_AI_7', rivalOrder, { AIRLINE_AI_7: '#FF6B6B' })).toBe(
      '#FF6B6B',
    );
  });
});
