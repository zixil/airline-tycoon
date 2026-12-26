import {
  buildGeographicPairKey,
  compareCodepoint,
  computeGoldenAngleBrandRgb,
  normalizeGeographicPair,
  parseBrandHexToRgb,
  type AirlineId,
  type AirportId,
  type RoutePairIndexItem,
} from '@airline-tycoon/shared';
import {
  MERCATOR_MAX_LAT_DEG,
  buildGreatCircleArcSegments,
  greatCircleCentralAngleRad,
} from './geometry.js';
import { parseMapHexToRgb } from './colorUtils.js';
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
  showOwnUnassigned: true,
  showPartner: true,
  showRival: true,
  highlightedRivalIds: [],
  rivalOpacity: 0.26,
});

const OWN_UNASSIGNED_RGB: readonly [number, number, number] = [122, 130, 142]; // Muted neutral grey #7A828E
const PARTNER_RGB: readonly [number, number, number] = [96, 182, 160]; // Jade #60B6A0
const ORDINARY_RIVAL_RGB: readonly [number, number, number] = [168, 174, 184];

export const RIVAL_HIGHLIGHT_PALETTE_RGB: readonly (readonly [number, number, number])[] =
  Array.from({ length: 240 }, (_, idx) => computeGoldenAngleBrandRgb(idx + 1));

function isReadonlyStringMap(
  val: ReadonlyMap<string, string> | Readonly<Record<string, string>>,
): val is ReadonlyMap<string, string> {
  return val instanceof Map;
}

export function resolveRivalHighlightRgb(
  airlineId: string,
  rivalOrder?: readonly string[],
  brandColorHexById?: ReadonlyMap<string, string> | Readonly<Record<string, string>> | string | null,
): readonly [number, number, number] {
  if (typeof brandColorHexById === 'string') {
    const parsed = parseBrandHexToRgb(brandColorHexById);
    if (parsed) return parsed;
  } else if (brandColorHexById) {
    const hex: string | undefined = isReadonlyStringMap(brandColorHexById)
      ? brandColorHexById.get(airlineId)
      : brandColorHexById[airlineId];
    const parsed = parseBrandHexToRgb(hex);
    if (parsed) return parsed;
  }

  if (rivalOrder && rivalOrder.length > 0) {
    const idx = rivalOrder.indexOf(airlineId);
    if (idx >= 0) {
      return computeGoldenAngleBrandRgb(idx + 1);
    }
  }
  const numMatch = /(\d+)$/.exec(airlineId);
  if (numMatch?.[1]) {
    const n = Number.parseInt(numMatch[1], 10);
    if (Number.isSafeInteger(n) && n >= 1) {
      return computeGoldenAngleBrandRgb(n);
    }
  }
  let hash = 0;
  for (let i = 0; i < airlineId.length; i += 1) {
    hash = (hash * 31 + airlineId.charCodeAt(i)) >>> 0;
  }
  return computeGoldenAngleBrandRgb((hash % 1_024) + 1);
}

export function resolveRivalHighlightHex(
  airlineId: string,
  rivalOrder?: readonly string[],
  brandColorHexById?: ReadonlyMap<string, string> | Readonly<Record<string, string>> | string | null,
): string {
  const [r, g, b] = resolveRivalHighlightRgb(airlineId, rivalOrder, brandColorHexById);
  return `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${b.toString(16).padStart(2, '0')}`.toUpperCase();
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
    case 'own_unassigned':
      return 3;
    case 'own_queued_unassigned':
      return 4;
    case 'partner':
      return 5;
    case 'rival_highlighted':
      return 6;
    case 'rival_ordinary':
      return 7;
    case 'draft_preview':
      return 8;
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
  readonly rivalBrandColorsById?: ReadonlyMap<string, string>;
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
    rivalBrandColorsById,
  } = input;

  const [accR, accG, accB] = parseMapHexToRgb(accentColorHex);
  const highlightedRivalSet = new Set<string>(preferences.highlightedRivalIds);
  const rivalAlpha = Math.round(clampRivalOpacity(preferences.rivalOpacity) * 255);
  const showOwnUnassigned = preferences.showOwnUnassigned ?? true;

  // Step 1: Canonical deduplication across all input pairs.
  const merged = new Map<
    string,
    {
      readonly pairKey: string;
      readonly airportAId: AirportId;
      readonly airportBId: AirportId;
      hasOwnCommitted: boolean;
      hasOwnQueued: boolean;
      hasOwnUnassigned: boolean;
      hasOwnQueuedUnassigned: boolean;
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
        hasOwnUnassigned: false,
        hasOwnQueuedUnassigned: false,
        partnerIds: new Set<AirlineId>(),
        rivalIds: new Set<AirlineId>(),
        isDraftPreview: false,
      };
      merged.set(pairKey, rec);
    }
    if (item.hasOwnCommitted) rec.hasOwnCommitted = true;
    if (item.hasOwnQueued) rec.hasOwnQueued = true;
    if (item.hasOwnUnassigned) rec.hasOwnUnassigned = true;
    if (item.hasOwnQueuedUnassigned) rec.hasOwnQueuedUnassigned = true;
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
        hasOwnUnassigned: false,
        hasOwnQueuedUnassigned: false,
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
  const ownUnassigned: PartitionedRoutePair[] = [];
  const ownQueuedUnassigned: PartitionedRoutePair[] = [];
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
        hasOwnUnassigned: rec.hasOwnUnassigned,
        hasOwnQueuedUnassigned: rec.hasOwnQueuedUnassigned,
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
    } else if (preferences.showOwn && showOwnUnassigned && rec.hasOwnUnassigned) {
      baseRel = 'own_unassigned';
      baseColor = [OWN_UNASSIGNED_RGB[0], OWN_UNASSIGNED_RGB[1], OWN_UNASSIGNED_RGB[2], 179]; // ~70%
      baseWidth = 1.5;
      baseStyle = 'solid';
      basePickable = true;
    } else if (preferences.showOwn && showOwnUnassigned && rec.hasOwnQueuedUnassigned) {
      baseRel = 'own_queued_unassigned';
      baseColor = [OWN_UNASSIGNED_RGB[0], OWN_UNASSIGNED_RGB[1], OWN_UNASSIGNED_RGB[2], 191]; // ~75%
      baseWidth = 1.5;
      baseStyle = 'dashed';
      basePickable = true;
    } else if (preferences.showPartner && partnerAirlineIds.length > 0) {
      baseRel = 'partner';
      baseColor = [PARTNER_RGB[0], PARTNER_RGB[1], PARTNER_RGB[2], 166]; // 65%
      baseWidth = 1.2;
      baseStyle = 'solid';
      basePickable = true;
    } else if (preferences.showRival && matchingHighlightedRivals.length > 0) {
      const [rr, rg, rb] = resolveRivalHighlightRgb(
        matchingHighlightedRivals[0] ?? '',
        rivalOrder,
        rivalBrandColorsById,
      );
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
        // Preserve dashed pattern when a queued pair (assigned or unassigned) is selected (UI_DESIGN_v0.2.2 §4.5).
        lineStyle:
          baseRel === 'own_queued' || baseRel === 'own_queued_unassigned' ? 'dashed' : 'solid',
        colorRgba: selColor,
        widthPx: 3,
        pickable: true,
        hasOwnCommitted: rec.hasOwnCommitted,
        hasOwnQueued: rec.hasOwnQueued,
        hasOwnUnassigned: rec.hasOwnUnassigned,
        hasOwnQueuedUnassigned: rec.hasOwnQueuedUnassigned,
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
      hasOwnUnassigned: rec.hasOwnUnassigned,
      hasOwnQueuedUnassigned: rec.hasOwnQueuedUnassigned,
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
      case 'own_unassigned':
        ownUnassigned.push(entry);
        break;
      case 'own_queued_unassigned':
        ownQueuedUnassigned.push(entry);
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
    ownUnassigned,
    ownQueuedUnassigned,
    partner,
    rivalHighlighted,
    rivalOrdinary,
    draftPreview,
    byPairKey,
    activeEndpointIds,
  };
}

const MAX_DASHES_PER_POLYLINE = 240;

function projectPointToMercatorUnit(lon: number, lat: number): readonly [number, number] {
  const clampedLat = Math.max(-MERCATOR_MAX_LAT_DEG, Math.min(MERCATOR_MAX_LAT_DEG, lat));
  const mx = (lon + 180) / 360;
  const latRad = (clampedLat * Math.PI) / 180;
  const my = 0.5 - Math.log(Math.tan(Math.PI / 4 + latRad / 2)) / (2 * Math.PI);
  return [mx, my];
}

function measureSegmentNormalizedWorldLength(
  p0: readonly [number, number, number],
  p1: readonly [number, number, number],
  projection: MapProjectionMode,
): number {
  if (projection === 'mercator') {
    const [x0, y0] = projectPointToMercatorUnit(p0[0], p0[1]);
    const [x1, y1] = projectPointToMercatorUnit(p1[0], p1[1]);
    return Math.hypot(x1 - x0, y1 - y0);
  }
  return (
    greatCircleCentralAngleRad(
      { lon: p0[0], lat: p0[1] },
      { lon: p1[0], lat: p1[1] },
    ) /
    (2 * Math.PI)
  );
}

function interpolatePolylinePointAt(
  part: readonly (readonly [number, number, number])[],
  cumLen: readonly number[],
  segIdx: number,
  targetDist: number,
): readonly [number, number, number] {
  const p0 = part[segIdx];
  const p1 = part[segIdx + 1];
  if (!p0) return [0, 0, 0];
  if (!p1) return p0;
  const d0 = cumLen[segIdx] ?? 0;
  const d1 = cumLen[segIdx + 1] ?? d0;
  const span = d1 - d0;
  if (span <= 1e-12) return p0;
  const t = Math.max(0, Math.min(1, (targetDist - d0) / span));
  return [
    p0[0] + (p1[0] - p0[0]) * t,
    p0[1] + (p1[1] - p0[1]) * t,
    p0[2] + (p1[2] - p0[2]) * t,
  ];
}

export function quantizeDashZoomBucket(zoom: number): number {
  if (!Number.isFinite(zoom)) return 2;
  const clamped = Math.max(0.5, Math.min(10, zoom));
  return Math.round(clamped * 2) / 2;
}

/**
 * Resamples continuous great-circle polylines into pixel-uniform dash/gap segments using
 * projection-aware normalized world length (`Mercator` world square `[0,1]×[0,1]` or `Globe`
 * spherical arc fraction `θ / 2π`) scaled by `512 * 2^zoom`, ensuring short and long legs
 * render identical screen-pixel dash and gap lengths without per-vertex restarts.
 */
export function buildUniformDashedPolylines(
  polylines: readonly (readonly (readonly [number, number, number])[])[],
  options: {
    readonly projection: MapProjectionMode;
    readonly zoom: number;
    readonly dashPx: number;
    readonly gapPx: number;
  },
): (readonly [number, number, number])[][] {
  const worldPixels = 512 * Math.pow(2, Math.max(0.5, Math.min(12, options.zoom)));
  const baseDashWorld = Math.max(1e-7, options.dashPx / worldPixels);
  const baseGapWorld = Math.max(1e-7, options.gapPx / worldPixels);
  const basePeriodWorld = baseDashWorld + baseGapWorld;
  const dashRatio = baseDashWorld / basePeriodWorld;

  const result: (readonly [number, number, number])[][] = [];

  for (const part of polylines) {
    if (part.length < 2) continue;

    const cumLen: number[] = [0];
    let totalLen = 0;
    for (let i = 0; i + 1 < part.length; i += 1) {
      const a = part[i];
      const b = part[i + 1];
      if (!a || !b) {
        cumLen.push(totalLen);
        continue;
      }
      totalLen += measureSegmentNormalizedWorldLength(a, b, options.projection);
      cumLen.push(totalLen);
    }

    if (totalLen <= baseDashWorld * 1.15) {
      result.push([...part]);
      continue;
    }

    const periodWorld = Math.max(basePeriodWorld, totalLen / MAX_DASHES_PER_POLYLINE);
    const dashWorld = periodWorld * dashRatio;

    let segCursor = 0;
    for (let startDist = 0; startDist < totalLen - 1e-12; startDist += periodWorld) {
      const endDist = Math.min(totalLen, startDist + dashWorld);
      if (endDist - startDist <= 1e-12) break;

      while (segCursor + 1 < cumLen.length - 1 && (cumLen[segCursor + 1] ?? 0) <= startDist) {
        segCursor += 1;
      }

      const dashPts: (readonly [number, number, number])[] = [
        interpolatePolylinePointAt(part, cumLen, segCursor, startDist),
      ];

      let scanIdx = segCursor;
      while (scanIdx + 1 < part.length && (cumLen[scanIdx + 1] ?? totalLen) < endDist) {
        const v = part[scanIdx + 1];
        if (v) {
          dashPts.push(v);
        }
        scanIdx += 1;
      }

      const endSegIdx = Math.min(part.length - 2, scanIdx);
      dashPts.push(interpolatePolylinePointAt(part, cumLen, endSegIdx, endDist));

      if (dashPts.length >= 2) {
        result.push(dashPts);
      }
    }
  }

  return result;
}

export interface CachedPairArcGeometry {
  readonly solid: readonly (readonly [number, number, number])[][];
  smoothContinuous?: readonly (readonly [number, number, number])[][];
  dashedByZoomBucket?: Map<number, readonly (readonly [number, number, number])[][]>;
  dottedByZoomBucket?: Map<number, readonly (readonly [number, number, number])[][]>;
}

/**
 * Persistent great-circle arc cache keyed strictly by `(catalogId, pairKey, projection, density)`
 * so camera pan/rotation and modal open/close never recompute great-circle geometry.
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
    readonly zoom?: number;
  }): readonly (readonly [number, number, number])[][] {
    const { catalogId, pairKey, origin, destination, projection, lineStyle, isDense, zoom = 2 } =
      params;
    const key = `${catalogId}|${pairKey}|${projection}|${isDense ? 'dense' : 'std'}`;
    let entry = this.cache.get(key);
    if (!entry) {
      this.computeCount += 1;
      const angleDeg = (greatCircleCentralAngleRad(origin, destination) * 180) / Math.PI;
      const smoothSteps = Math.max(24, Math.min(64, Math.ceil(angleDeg * 1.1)));
      const solid = buildGreatCircleArcSegments(origin, destination, {
        steps: isDense ? 8 : smoothSteps,
        peakAltitudeMeters: isDense ? 0 : 12_000,
        projection,
      });
      entry = {
        solid,
        ...(isDense
          ? {}
          : {
              smoothContinuous: solid,
            }),
      };
      this.cache.set(key, entry);
    }

    if (lineStyle === 'solid') {
      return entry.solid;
    }

    const zoomBucket = quantizeDashZoomBucket(zoom);
    let continuous = entry.smoothContinuous;
    if (!continuous) {
      continuous = buildGreatCircleArcSegments(origin, destination, {
        steps: Math.max(
          24,
          Math.min(64, Math.ceil(((greatCircleCentralAngleRad(origin, destination) * 180) / Math.PI) * 1.1)),
        ),
        peakAltitudeMeters: 12_000,
        projection,
      });
      entry.smoothContinuous = continuous;
    }

    if (lineStyle === 'dashed') {
      let byZoom = entry.dashedByZoomBucket;
      if (!byZoom) {
        byZoom = new Map();
        entry.dashedByZoomBucket = byZoom;
      }
      let cached = byZoom.get(zoomBucket);
      if (!cached) {
        cached = buildUniformDashedPolylines(continuous, {
          projection,
          zoom: zoomBucket,
          dashPx: 9,
          gapPx: 6,
        });
        byZoom.set(zoomBucket, cached);
      }
      return cached;
    }

    let byZoom = entry.dottedByZoomBucket;
    if (!byZoom) {
      byZoom = new Map();
      entry.dottedByZoomBucket = byZoom;
    }
    let cached = byZoom.get(zoomBucket);
    if (!cached) {
      cached = buildUniformDashedPolylines(continuous, {
        projection,
        zoom: zoomBucket,
        dashPx: 7,
        gapPx: 6,
      });
      byZoom.set(zoomBucket, cached);
    }
    return cached;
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
