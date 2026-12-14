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
  orderPickedRoutePairCandidates,
  partitionMapRoutePairs,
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
});
