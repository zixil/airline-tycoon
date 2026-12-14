import {
  buildGeographicPairKey,
  compareCodepoint,
  normalizeGeographicPair,
  type AirlineId,
  type AirportId,
  type RoutePairIndexItem,
} from '@airline-tycoon/shared';
import { buildGreatCircleArcSegments } from './geometry.js';
import { parseMapHexToRgb } from './offlineBasemap.js';
import type {
  MapAirportView,
  MapGeoPoint,
  MapProjectionMode,
  MapRouteBaseRelationship,
  MapRouteLayerPreferences,
  MapRouteLineStyle,
  MapRoutePairTier,
  PartitionedRouteLayers,
  PartitionedRoutePair,
  PickedRoutePairCandidate,
} from './types.js';

export type {
  MapRouteBaseRelationship,
  MapRouteLayerPreferences,
  MapRouteLineStyle,
  MapRoutePairTier,
  PartitionedRouteLayers,
  PartitionedRoutePair,
  PickedRoutePairCandidate,
} from './types.js';

export const DEFAULT_MAP_LAYER_PREFERENCES: MapRouteLayerPreferences = Object.freeze({
  showOwn: true,
  showPartner: true,
  showRival: true,
  highlightedRivalIds: [],
  rivalOpacity: 0.26,
});

const PARTNER_RGB: readonly [number, number, number] = [96, 182, 160]; // Jade #60B6A0
const ORDINARY_RIVAL_RGB: readonly [number, number, number] = [168, 174, 184];

export const RIVAL_HIGHLIGHT_PALETTE_RGB: readonly (readonly [number, number, number])[] = [
  [224, 108, 117], // Coral
  [107, 168, 229], // Sky
  [181, 137, 214], // Orchid
  [229, 154, 84], // Tangerine
  [133, 148, 228], // Periwinkle
  [217, 122, 158], // Rose
];

export function resolveRivalHighlightRgb(
  airlineId: string,
  rivalOrder?: readonly string[],
): readonly [number, number, number] {
  if (rivalOrder && rivalOrder.length > 0) {
    const idx = rivalOrder.indexOf(airlineId);
    if (idx >= 0) {
      return RIVAL_HIGHLIGHT_PALETTE_RGB[idx % RIVAL_HIGHLIGHT_PALETTE_RGB.length] ?? [107, 168, 229];
    }
  }
  let hash = 0;
  for (let i = 0; i < airlineId.length; i += 1) {
    hash = (hash * 31 + airlineId.charCodeAt(i)) >>> 0;
  }
  return RIVAL_HIGHLIGHT_PALETTE_RGB[hash % RIVAL_HIGHLIGHT_PALETTE_RGB.length] ?? [107, 168, 229];
}

export function resolveRivalHighlightHex(
  airlineId: string,
  rivalOrder?: readonly string[],
): string {
  const [r, g, b] = resolveRivalHighlightRgb(airlineId, rivalOrder);
  return `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${b.toString(16).padStart(2, '0')}`;
}

export function clampRivalOpacity(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_MAP_LAYER_PREFERENCES.rivalOpacity;
  return Math.max(0.15, Math.min(0.5, value));
}

export function getTierPriorityRank(tier: MapRoutePairTier | MapRouteBaseRelationship): number {
  switch (tier) {
    case 'selected':
      return 0;
    case 'own_committed':
      return 1;
    case 'own_queued':
      return 2;
    case 'partner':
      return 3;
    case 'rival_highlighted':
      return 4;
    case 'rival_ordinary':
      return 5;
    case 'draft_preview':
      return 6;
  }
}

export interface PartitionMapRoutePairsInput {
  readonly routePairs: readonly RoutePairIndexItem[];
  readonly airportById: ReadonlyMap<string, MapAirportView>;
  readonly preferences: MapRouteLayerPreferences;
  readonly accentColorHex: string;
  readonly selectedPairKey?: string | null;
  readonly hoveredPairKey?: string | null;
  readonly draftPreviewPairs?: readonly (readonly [AirportId, AirportId])[];
  readonly rivalOrder?: readonly AirlineId[];
}

/**
 * Deduplicates all unordered `{A, B}` geographic pairs across airlines, directions, and flights,
 * then assigns each unique visible pair to **exactly one** mutually exclusive GPU layer
 * (`UI_DESIGN_v0.2.2.md` §4.5 & §7).
 *
 * Invariants:
 * - Zero duplicate geometry: selected, hovered-preview, and draft-preview pairs restyle/move in place.
 * - Priority `2b` (`own_queued` with no active own flights) renders dashed and preserves dashed when selected.
 * - Committed + queued own pairs stay solid (`own_committed`).
 * - Hidden layers are omitted completely so they never leave invisible pick targets.
 * - Ordinary rival-only pairs always receive `pickable: false`.
 */
export function partitionMapRoutePairs(input: PartitionMapRoutePairsInput): PartitionedRouteLayers {
  const {
    routePairs,
    airportById,
    preferences,
    accentColorHex,
    selectedPairKey = null,
    hoveredPairKey = null,
    draftPreviewPairs = [],
    rivalOrder,
  } = input;

  const [accR, accG, accB] = parseMapHexToRgb(accentColorHex);
  const highlightedRivalSet = new Set<string>(preferences.highlightedRivalIds);
  const rivalAlpha = Math.round(clampRivalOpacity(preferences.rivalOpacity) * 255);

  // Step 1: Canonical deduplication across all input pairs.
  const merged = new Map<
    string,
    {
      readonly pairKey: string;
      readonly airportAId: AirportId;
      readonly airportBId: AirportId;
      hasOwnCommitted: boolean;
      hasOwnQueued: boolean;
      readonly partnerIds: Set<AirlineId>;
      readonly rivalIds: Set<AirlineId>;
      isDraftPreview: boolean;
    }
  >();

  for (const item of routePairs) {
    if (item.airportAId === item.airportBId) continue;
    const [airportAId, airportBId] = normalizeGeographicPair(item.airportAId, item.airportBId);
    const pairKey = buildGeographicPairKey(airportAId, airportBId);
    let rec = merged.get(pairKey);
    if (!rec) {
      rec = {
        pairKey,
        airportAId,
        airportBId,
        hasOwnCommitted: false,
        hasOwnQueued: false,
        partnerIds: new Set<AirlineId>(),
        rivalIds: new Set<AirlineId>(),
        isDraftPreview: false,
      };
      merged.set(pairKey, rec);
    }
    if (item.hasOwnCommitted) rec.hasOwnCommitted = true;
    if (item.hasOwnQueued) rec.hasOwnQueued = true;
    for (const pid of item.partnerAirlineIds) rec.partnerIds.add(pid);
    for (const rid of item.rivalAirlineIds) rec.rivalIds.add(rid);
  }

  for (const [rawA, rawB] of draftPreviewPairs) {
    if (rawA === rawB) continue;
    const [airportAId, airportBId] = normalizeGeographicPair(rawA, rawB);
    const pairKey = buildGeographicPairKey(airportAId, airportBId);
    let rec = merged.get(pairKey);
    if (!rec) {
      rec = {
        pairKey,
        airportAId,
        airportBId,
        hasOwnCommitted: false,
        hasOwnQueued: false,
        partnerIds: new Set<AirlineId>(),
        rivalIds: new Set<AirlineId>(),
        isDraftPreview: true,
      };
      merged.set(pairKey, rec);
    } else {
      // Temporary draft preview restyles the existing pair in-place without duplicating geometry.
      rec.isDraftPreview = true;
    }
  }

  const selected: PartitionedRoutePair[] = [];
  const ownCommitted: PartitionedRoutePair[] = [];
  const ownQueued: PartitionedRoutePair[] = [];
  const partner: PartitionedRoutePair[] = [];
  const rivalHighlighted: PartitionedRoutePair[] = [];
  const rivalOrdinary: PartitionedRoutePair[] = [];
  const draftPreview: PartitionedRoutePair[] = [];
  const byPairKey = new Map<string, PartitionedRoutePair>();
  const activeEndpointIds = new Set<string>();

  const sortedKeys = [...merged.keys()].sort(compareCodepoint);
  for (const pairKey of sortedKeys) {
    const rec = merged.get(pairKey);
    if (!rec) continue;
    const apA = airportById.get(rec.airportAId);
    const apB = airportById.get(rec.airportBId);
    if (!apA || !apB) continue;

    const partnerAirlineIds = [...rec.partnerIds].sort(compareCodepoint);
    const rivalAirlineIds = [...rec.rivalIds].sort(compareCodepoint);
    const matchingHighlightedRivals = rivalAirlineIds.filter((id) => highlightedRivalSet.has(id));
    const representativeRivalId = matchingHighlightedRivals[0] ?? rivalAirlineIds[0] ?? null;

    // Temporary dotted draft preview takes precedence in-place.
    if (rec.isDraftPreview) {
      const entry: PartitionedRoutePair = {
        pairKey,
        airportAId: rec.airportAId,
        airportBId: rec.airportBId,
        origin: { lon: apA.lon, lat: apA.lat },
        destination: { lon: apB.lon, lat: apB.lat },
        tier: 'draft_preview',
        baseRelationship: 'draft_preview',
        lineStyle: 'dotted',
        colorRgba: [accR, accG, accB, 255],
        widthPx: 2.5,
        pickable: false,
        hasOwnCommitted: rec.hasOwnCommitted,
        hasOwnQueued: rec.hasOwnQueued,
        partnerAirlineIds,
        rivalAirlineIds,
        representativeRivalId,
      };
      draftPreview.push(entry);
      byPairKey.set(pairKey, entry);
      activeEndpointIds.add(rec.airportAId);
      activeEndpointIds.add(rec.airportBId);
      continue;
    }

    // Determine highest-priority visible base relationship (hidden layers omitted completely).
    let baseRel: MapRouteBaseRelationship | null = null;
    let baseColor: readonly [number, number, number, number] = [accR, accG, accB, 255];
    let baseWidth = 2;
    let baseStyle: MapRouteLineStyle = 'solid';
    let basePickable = false;

    if (preferences.showOwn && rec.hasOwnCommitted) {
      baseRel = 'own_committed';
      baseColor = [accR, accG, accB, 255];
      baseWidth = 2;
      baseStyle = 'solid';
      basePickable = true;
    } else if (preferences.showOwn && rec.hasOwnQueued) {
      baseRel = 'own_queued';
      baseColor = [accR, accG, accB, 255];
      baseWidth = 2;
      baseStyle = 'dashed';
      basePickable = true;
    } else if (preferences.showPartner && partnerAirlineIds.length > 0) {
      baseRel = 'partner';
      baseColor = [PARTNER_RGB[0], PARTNER_RGB[1], PARTNER_RGB[2], 166]; // 65%
      baseWidth = 1.2;
      baseStyle = 'solid';
      basePickable = true;
    } else if (preferences.showRival && matchingHighlightedRivals.length > 0) {
      const [rr, rg, rb] = resolveRivalHighlightRgb(matchingHighlightedRivals[0] ?? '', rivalOrder);
      baseRel = 'rival_highlighted';
      baseColor = [rr, rg, rb, 230]; // 90%
      baseWidth = 1.8;
      baseStyle = 'solid';
      basePickable = true;
    } else if (preferences.showRival && rivalAirlineIds.length > 0) {
      baseRel = 'rival_ordinary';
      baseColor = [ORDINARY_RIVAL_RGB[0], ORDINARY_RIVAL_RGB[1], ORDINARY_RIVAL_RGB[2], rivalAlpha];
      baseWidth = 0.6;
      baseStyle = 'solid';
      basePickable = false;
    }

    if (baseRel === null) {
      continue;
    }

    // Only own, partner, and highlighted-rival pairs force endpoint reveal (ADR 0009: never reveal all 3,436 dots for ordinary rivals).
    if (baseRel !== 'rival_ordinary') {
      activeEndpointIds.add(rec.airportAId);
      activeEndpointIds.add(rec.airportBId);
    }

    const isSelectedOrHovered =
      basePickable && (pairKey === selectedPairKey || pairKey === hoveredPairKey);

    if (isSelectedOrHovered) {
      const selColor: readonly [number, number, number, number] = [
        baseColor[0],
        baseColor[1],
        baseColor[2],
        255,
      ];
      const entry: PartitionedRoutePair = {
        pairKey,
        airportAId: rec.airportAId,
        airportBId: rec.airportBId,
        origin: { lon: apA.lon, lat: apA.lat },
        destination: { lon: apB.lon, lat: apB.lat },
        tier: 'selected',
        baseRelationship: baseRel,
        // Preserve dashed pattern when a 2b queued-only pair is selected (UI_DESIGN_v0.2.2 §4.5).
        lineStyle: baseRel === 'own_queued' ? 'dashed' : 'solid',
        colorRgba: selColor,
        widthPx: 3,
        pickable: true,
        hasOwnCommitted: rec.hasOwnCommitted,
        hasOwnQueued: rec.hasOwnQueued,
        partnerAirlineIds,
        rivalAirlineIds,
        representativeRivalId,
      };
      selected.push(entry);
      byPairKey.set(pairKey, entry);
      continue;
    }

    const entry: PartitionedRoutePair = {
      pairKey,
      airportAId: rec.airportAId,
      airportBId: rec.airportBId,
      origin: { lon: apA.lon, lat: apA.lat },
      destination: { lon: apB.lon, lat: apB.lat },
      tier: baseRel,
      baseRelationship: baseRel,
      lineStyle: baseStyle,
      colorRgba: baseColor,
      widthPx: baseWidth,
      pickable: basePickable,
      hasOwnCommitted: rec.hasOwnCommitted,
      hasOwnQueued: rec.hasOwnQueued,
      partnerAirlineIds,
      rivalAirlineIds,
      representativeRivalId,
    };

    byPairKey.set(pairKey, entry);
    switch (baseRel) {
      case 'own_committed':
        ownCommitted.push(entry);
        break;
      case 'own_queued':
        ownQueued.push(entry);
        break;
      case 'partner':
        partner.push(entry);
        break;
      case 'rival_highlighted':
        rivalHighlighted.push(entry);
        break;
      case 'rival_ordinary':
        rivalOrdinary.push(entry);
        break;
    }
  }

  return {
    selected,
    ownCommitted,
    ownQueued,
    partner,
    rivalHighlighted,
    rivalOrdinary,
    draftPreview,
    byPairKey,
    activeEndpointIds,
  };
}

/**
 * Splits polylines into crisp dashed sub-segments (2 steps on, 1 step off).
 */
export function buildDashedSegmentsFromPolylines(
  polylines: readonly (readonly (readonly [number, number, number])[])[],
): (readonly [number, number, number])[][] {
  const dashed: (readonly [number, number, number])[][] = [];
  for (const part of polylines) {
    if (part.length < 2) continue;
    for (let i = 0; i + 1 < part.length; i += 3) {
      const p0 = part[i];
      const p1 = part[i + 1];
      const p2 = part[i + 2];
      if (!p0 || !p1) continue;
      if (p2) {
        dashed.push([p0, p1, p2]);
      } else {
        dashed.push([p0, p1]);
      }
    }
  }
  return dashed;
}

/**
 * Splits polylines into dotted sub-segments (1 step on, 1 step off).
 */
export function buildDottedSegmentsFromPolylines(
  polylines: readonly (readonly (readonly [number, number, number])[])[],
): (readonly [number, number, number])[][] {
  const dotted: (readonly [number, number, number])[][] = [];
  for (const part of polylines) {
    if (part.length < 2) continue;
    for (let i = 0; i + 1 < part.length; i += 2) {
      const p0 = part[i];
      const p1 = part[i + 1];
      if (!p0 || !p1) continue;
      dotted.push([p0, p1]);
    }
  }
  return dotted;
}

export interface CachedPairArcGeometry {
  readonly solid: readonly (readonly [number, number, number])[][];
  dashed?: readonly (readonly [number, number, number])[][];
  dotted?: readonly (readonly [number, number, number])[][];
}

/**
 * Persistent great-circle arc cache keyed strictly by `(catalogId, pairKey, projection, density)`
 * so camera pan/zoom/rotation and modal open/close never recompute great-circle geometry.
 */
export class PairArcGeometryCache {
  private readonly cache = new Map<string, CachedPairArcGeometry>();
  private computeCount = 0;

  public getSegments(params: {
    readonly catalogId: string;
    readonly pairKey: string;
    readonly origin: MapGeoPoint;
    readonly destination: MapGeoPoint;
    readonly projection: MapProjectionMode;
    readonly lineStyle: MapRouteLineStyle;
    readonly isDense: boolean;
  }): readonly (readonly [number, number, number])[][] {
    const { catalogId, pairKey, origin, destination, projection, lineStyle, isDense } = params;
    const key = `${catalogId}|${pairKey}|${projection}|${isDense ? 'dense' : 'std'}`;
    let entry = this.cache.get(key);
    if (!entry) {
      this.computeCount += 1;
      const solid = buildGreatCircleArcSegments(origin, destination, {
        steps: isDense ? 8 : 28,
        peakAltitudeMeters: isDense ? 0 : 12_000,
        projection,
      });
      entry = { solid };
      this.cache.set(key, entry);
    }

    if (lineStyle === 'solid') {
      return entry.solid;
    }

    if (lineStyle === 'dashed') {
      if (!entry.dashed) {
        const denseForDash = isDense
          ? buildGreatCircleArcSegments(origin, destination, {
              steps: 36,
              peakAltitudeMeters: 12_000,
              projection,
            })
          : buildGreatCircleArcSegments(origin, destination, {
              steps: 36,
              peakAltitudeMeters: 12_000,
              projection,
            });
        entry.dashed = buildDashedSegmentsFromPolylines(denseForDash);
      }
      return entry.dashed;
    }

    if (!entry.dotted) {
      const denseForDot = buildGreatCircleArcSegments(origin, destination, {
        steps: 48,
        peakAltitudeMeters: 16_000,
        projection,
      });
      entry.dotted = buildDottedSegmentsFromPolylines(denseForDot);
    }
    return entry.dotted;
  }

  public getStats(): { readonly size: number; readonly computeCount: number } {
    return { size: this.cache.size, computeCount: this.computeCount };
  }

  public clear(): void {
    this.cache.clear();
  }
}

/**
 * Exact 2D screen-space point-to-segment distance in pixels.
 */
export function pointToSegmentDistancePx(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-9) {
    return Math.hypot(px - ax, py - ay);
  }
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
  const projX = ax + t * dx;
  const projY = ay + t * dy;
  return Math.hypot(px - projX, py - projY);
}

/**
 * Deduplicates and deterministically orders picked nearby route pairs by:
 * 1. Half-pixel quantized screen-space proximity (`Math.round(distancePx * 2)`)
 * 2. Relationship priority (`selected > own_committed > own_queued > partner > rival_highlighted`)
 * 3. Canonical `pairKey` (`compareCodepoint`)
 *
 * Ordinary rival-only and draft-preview pairs are strictly excluded.
 */
export function orderPickedRoutePairCandidates(
  rawCandidates: readonly PickedRoutePairCandidate[],
): readonly PickedRoutePairCandidate[] {
  const bestByPair = new Map<string, PickedRoutePairCandidate>();
  for (const cand of rawCandidates) {
    if (cand.tier === 'rival_ordinary' || cand.tier === 'draft_preview') continue;
    const prev = bestByPair.get(cand.pairKey);
    if (!prev || cand.distancePx < prev.distancePx) {
      bestByPair.set(cand.pairKey, cand);
    }
  }

  return [...bestByPair.values()].sort((a, b) => {
    const distBucketA = Math.round(a.distancePx * 2);
    const distBucketB = Math.round(b.distancePx * 2);
    if (distBucketA !== distBucketB) return distBucketA - distBucketB;
    const rankDiff = getTierPriorityRank(a.tier) - getTierPriorityRank(b.tier);
    if (rankDiff !== 0) return rankDiff;
    const baseRankDiff =
      getTierPriorityRank(a.baseRelationship) - getTierPriorityRank(b.baseRelationship);
    if (baseRankDiff !== 0) return baseRankDiff;
    return compareCodepoint(a.pairKey, b.pairKey);
  });
}
