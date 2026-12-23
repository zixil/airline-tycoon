// @vitest-environment jsdom
import {
  asAirlineId,
  asAirportId,
  buildGeographicPairKey,
  type AirportId,
} from '@airline-tycoon/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_MAP_LAYER_PREFERENCES, partitionMapRoutePairs } from './routePairs.js';
import type { MapAirportView, MapRendererProps, MapRouteView } from './types.js';

interface MockMapInstance {
  readonly listeners: Map<string, Set<(...args: unknown[]) => void>>;
  readonly canvas: HTMLCanvasElement;
  readonly sourceSetData: ReturnType<typeof vi.fn>;
  readonly addControl: ReturnType<typeof vi.fn>;
  readonly setProjection: ReturnType<typeof vi.fn>;
  readonly setRenderWorldCopies: ReturnType<typeof vi.fn>;
  readonly jumpTo: ReturnType<typeof vi.fn>;
  readonly easeTo: ReturnType<typeof vi.fn>;
  readonly stop: ReturnType<typeof vi.fn>;
  readonly resize: ReturnType<typeof vi.fn>;
  readonly setPaintProperty: ReturnType<typeof vi.fn>;
  readonly triggerRepaint: ReturnType<typeof vi.fn>;
  readonly queryRenderedFeatures: ReturnType<typeof vi.fn>;
  readonly remove: ReturnType<typeof vi.fn>;
  moving: boolean;
  emit: (event: string, payload?: unknown) => void;
}

interface MockOverlayInstance {
  readonly setProps: ReturnType<typeof vi.fn>;
  readonly finalize: ReturnType<typeof vi.fn>;
  readonly pickMultipleObjects: ReturnType<typeof vi.fn>;
}

const mockState: {
  latestMap: MockMapInstance | null;
  latestOverlay: MockOverlayInstance | null;
} = {
  latestMap: null,
  latestOverlay: null,
};

vi.mock('maplibre-gl/dist/maplibre-gl-worker.mjs?url', () => ({
  default: '/mock-maplibre-worker.mjs',
}));

vi.mock('maplibre-gl', () => {
  class MockMap {
    public readonly listeners = new Map<string, Set<(...args: unknown[]) => void>>();
    public readonly canvas = document.createElement('canvas');
    public readonly sourceSetData = vi.fn();
    public readonly addControl = vi.fn();
    public readonly setProjection = vi.fn();
    public readonly setRenderWorldCopies = vi.fn();
    public readonly jumpTo = vi.fn();
    public readonly easeTo = vi.fn(() => {
      this.moving = true;
    });
    public readonly stop = vi.fn(() => {
      this.moving = false;
    });
    public readonly resize = vi.fn();
    public readonly setPaintProperty = vi.fn();
    public readonly triggerRepaint = vi.fn();
    public readonly queryRenderedFeatures = vi.fn(() => []);
    public readonly remove = vi.fn();
    public moving = false;

    public constructor() {
      mockState.latestMap = this;
    }

    public on(event: string, fn: (...args: unknown[]) => void): void {
      const set = this.listeners.get(event) ?? new Set();
      set.add(fn);
      this.listeners.set(event, set);
    }

    public off(event: string, fn: (...args: unknown[]) => void): void {
      this.listeners.get(event)?.delete(fn);
    }

    public emit(event: string, payload?: unknown): void {
      for (const fn of this.listeners.get(event) ?? []) {
        fn(payload);
      }
    }

    public getCanvas(): HTMLCanvasElement {
      return this.canvas;
    }

    public getCenter(): { lng: number; lat: number } {
      return { lng: -95, lat: 35 };
    }

    public getZoom(): number {
      return 3.5;
    }

    public getBearing(): number {
      return 0;
    }

    public getPitch(): number {
      return 0;
    }

    public isMoving(): boolean {
      return this.moving;
    }

    public project([lon, lat]: [number, number]): { x: number; y: number } {
      return { x: 400 + lon, y: 300 - lat };
    }

    public getLayer(): object {
      return {};
    }

    public getSource(): { setData: ReturnType<typeof vi.fn> } {
      return { setData: this.sourceSetData };
    }
  }

  return {
    Map: MockMap,
    setWorkerUrl: vi.fn(),
  };
});

vi.mock('@deck.gl/maplibre', () => {
  class MockMapLibreOverlay {
    public readonly setProps = vi.fn();
    public readonly finalize = vi.fn();
    public readonly pickMultipleObjects = vi.fn(() => []);

    public constructor() {
      mockState.latestOverlay = this;
    }
  }

  return {
    MapLibreOverlay: MockMapLibreOverlay,
  };
});

import { MapLibreDeckAdapter } from './maplibreDeckAdapter.js';

const AIRPORTS_A: readonly MapAirportView[] = [
  {
    id: 'APT_WST' as AirportId,
    iataCode: 'WST',
    icaoCode: 'KWST',
    name: 'Westgate International',
    city: 'Westgate',
    country: 'US',
    region: 'NA',
    lon: -118.4,
    lat: 33.9,
    isHub: true,
    movementsPerHour: 90,
    populationCatchment: 8_000_000,
  },
  {
    id: 'APT_PAC' as AirportId,
    iataCode: 'PAC',
    icaoCode: 'KPAC',
    name: 'Pacific Basin Metro',
    city: 'Solaria',
    country: 'US',
    region: 'NA',
    lon: -122.4,
    lat: 37.6,
    isHub: false,
    movementsPerHour: 60,
    populationCatchment: 5_000_000,
  },
];

const ROUTES_A: readonly MapRouteView[] = [
  {
    id: 'SVC_WST_PAC',
    originId: 'APT_WST' as AirportId,
    destinationId: 'APT_PAC' as AirportId,
    origin: { lon: -118.4, lat: 33.9 },
    destination: { lon: -122.4, lat: 37.6 },
    isPlayerOwned: true,
    active: true,
  },
];

function createBaseProps(overrides?: Partial<MapRendererProps>): MapRendererProps {
  return {
    airports: AIRPORTS_A,
    routes: [],
    flights: [],
    simMinute: 0,
    projection: 'mercator',
    locale: 'en',
    labelMode: 'iata',
    baseAirportIds: new Set(['APT_WST']),
    selectedAirportId: null,
    accentColorHex: '#C9A66B',
    singleWorldMercator: true,
    suspended: false,
    ...overrides,
  };
}

function setContainerSize(el: HTMLElement, width: number, height: number): void {
  Object.defineProperty(el, 'clientWidth', { configurable: true, value: width });
  Object.defineProperty(el, 'clientHeight', { configurable: true, value: height });
}

describe('MapLibreDeckAdapter suspended lifecycle', () => {
  const originalWebGL2 = globalThis.WebGL2RenderingContext;

  beforeEach(() => {
    mockState.latestMap = null;
    mockState.latestOverlay = null;
    Object.defineProperty(globalThis, 'WebGL2RenderingContext', {
      configurable: true,
      writable: true,
      value: function MockWebGL2RenderingContext() {
        // marker constructor
      },
    });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(((contextId: string) => {
      if (contextId === 'webgl2') {
        return {
          getContextAttributes: () => ({ antialias: true }),
          getExtension: () => ({ loseContext: () => undefined }),
          getParameter: () => 'Mock GPU',
          RENDERER: 0x1f01,
        } as unknown as WebGL2RenderingContext;
      }
      if (contextId === '2d') {
        return {
          clearRect: vi.fn(),
          beginPath: vi.fn(),
          moveTo: vi.fn(),
          lineTo: vi.fn(),
          closePath: vi.fn(),
          fill: vi.fn(),
          fillStyle: '#ffffff',
        } as unknown as CanvasRenderingContext2D;
      }
      return null;
    }) as typeof HTMLCanvasElement.prototype.getContext);
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/png;base64,AA==');
  });

  afterEach(() => {
    Object.defineProperty(globalThis, 'WebGL2RenderingContext', {
      configurable: true,
      writable: true,
      value: originalWebGL2,
    });
    vi.restoreAllMocks();
  });

  function requireMockInstances(): {
    readonly map: MockMapInstance;
    readonly overlay: MockOverlayInstance;
  } {
    if (!mockState.latestMap || !mockState.latestOverlay) {
      throw new Error('Expected mock MapLibreMap and MapLibreOverlay instances to be created');
    }
    return { map: mockState.latestMap, overlay: mockState.latestOverlay };
  }

  function clearRenderSpies(map: MockMapInstance, overlay: MockOverlayInstance): void {
    overlay.setProps.mockClear();
    map.sourceSetData.mockClear();
    map.setPaintProperty.mockClear();
    map.setProjection.mockClear();
    map.setRenderWorldCopies.mockClear();
    map.jumpTo.mockClear();
    map.easeTo.mockClear();
    map.resize.mockClear();
    map.triggerRepaint.mockClear();
    map.stop.mockClear();
  }

  it('triggers zero repaints when entering suspended and resuming with no changes, and never deadlocks isMapIdle', () => {
    const container = document.createElement('div');
    setContainerSize(container, 1440, 900);
    const adapter = new MapLibreDeckAdapter();
    const props = createBaseProps();

    adapter.mount(container, props);
    const { map, overlay } = requireMockInstances();
    map.emit('load');
    map.emit('render');
    map.emit('idle');
    expect(adapter.getTelemetry().isMapIdle).toBe(true);

    clearRenderSpies(map, overlay);

    // Transition false -> true with no hover and no visual prop changes
    adapter.update({ ...props, suspended: true });
    expect(map.stop).toHaveBeenCalledTimes(1);
    expect(overlay.setProps).toHaveBeenCalledTimes(0);
    expect(map.sourceSetData).toHaveBeenCalledTimes(0);
    expect(map.setPaintProperty).toHaveBeenCalledTimes(0);
    expect(map.setProjection).toHaveBeenCalledTimes(0);
    expect(map.jumpTo).toHaveBeenCalledTimes(0);
    expect(map.triggerRepaint).toHaveBeenCalledTimes(0);
    expect(adapter.getTelemetry().suspended).toBe(true);
    expect(adapter.getTelemetry().isMapIdle).toBe(true);

    // Resume true -> false with zero changes while covered -> 0 GPU uploads & 0 repaints
    adapter.update({ ...props, suspended: false });
    expect(overlay.setProps).toHaveBeenCalledTimes(0);
    expect(map.sourceSetData).toHaveBeenCalledTimes(0);
    expect(map.setPaintProperty).toHaveBeenCalledTimes(0);
    expect(map.resize).toHaveBeenCalledTimes(0);
    expect(map.triggerRepaint).toHaveBeenCalledTimes(0);
    expect(adapter.getTelemetry().suspended).toBe(false);

    adapter.destroy();
  });

  it('defers hover clear, route/airport/theme/projection updates, and imperative camera calls while suspended and flushes once on resume', () => {
    const container = document.createElement('div');
    setContainerSize(container, 1440, 900);
    const adapter = new MapLibreDeckAdapter();
    const initialProps = createBaseProps();

    adapter.mount(container, initialProps);
    const { map, overlay } = requireMockInstances();
    map.emit('load');
    map.emit('render');
    map.emit('idle');

    // Simulate active hover before entering suspended
    map.queryRenderedFeatures.mockReturnValueOnce([
      { properties: { id: 'APT_WST', dotMinZoom: 0 } },
    ]);
    map.emit('mousemove', { point: { x: 100, y: 100 } });
    expect(map.canvas.style.cursor).toBe('pointer');

    clearRenderSpies(map, overlay);

    // Enter suspended -> clears hover cursor and stops camera, but triggers ZERO repaints
    adapter.update({ ...initialProps, suspended: true });
    expect(map.stop).toHaveBeenCalledTimes(1);
    expect(map.canvas.style.cursor).toBe('');
    expect(overlay.setProps).toHaveBeenCalledTimes(0);
    expect(map.sourceSetData).toHaveBeenCalledTimes(0);
    expect(map.setPaintProperty).toHaveBeenCalledTimes(0);
    expect(map.triggerRepaint).toHaveBeenCalledTimes(0);

    // Mutate routes, airports, accentColorHex, selectedAirportId, labelMode, projection while suspended
    const updatedAirports = [...AIRPORTS_A];
    const mutatedProps = createBaseProps({
      airports: updatedAirports,
      routes: ROUTES_A,
      accentColorHex: '#60B6A0',
      selectedAirportId: 'APT_PAC' as AirportId,
      labelMode: 'city',
      projection: 'globe',
      suspended: true,
    });
    adapter.update(mutatedProps);

    // Imperative calls while suspended must also perform 0 MapLibre/deck.gl mutations
    adapter.setProjection('globe');
    adapter.setCamera({ centerLon: -100, centerLat: 36, zoom: 4.5 });
    adapter.zoomBy(1);
    adapter.focusPoint(-118.4, 33.9, 6);

    expect(overlay.setProps).toHaveBeenCalledTimes(0);
    expect(map.sourceSetData).toHaveBeenCalledTimes(0);
    expect(map.setPaintProperty).toHaveBeenCalledTimes(0);
    expect(map.setProjection).toHaveBeenCalledTimes(0);
    expect(map.jumpTo).toHaveBeenCalledTimes(0);
    expect(map.easeTo).toHaveBeenCalledTimes(0);
    expect(map.triggerRepaint).toHaveBeenCalledTimes(0);

    // Resume -> flushes all stashed mutations in a single pass
    adapter.update({ ...mutatedProps, suspended: false });
    expect(overlay.setProps).toHaveBeenCalledTimes(1);
    expect(map.sourceSetData).toHaveBeenCalledTimes(1);
    expect(map.setPaintProperty).toHaveBeenCalled();
    expect(map.setProjection).toHaveBeenCalledWith({ type: 'globe' });
    expect(map.jumpTo).toHaveBeenCalledWith(
      expect.objectContaining({ center: [-100, 36], zoom: 4.5 }),
    );
    expect(map.resize).toHaveBeenCalledTimes(0);

    adapter.destroy();
  });

  it('tracks container resize while suspended without repainting and calls map.resize() once on resume', () => {
    const container = document.createElement('div');
    setContainerSize(container, 1440, 900);
    const adapter = new MapLibreDeckAdapter();
    const props = createBaseProps();

    adapter.mount(container, props);
    const { map, overlay } = requireMockInstances();
    map.emit('load');
    map.emit('render');
    map.emit('idle');
    clearRenderSpies(map, overlay);

    adapter.update({ ...props, suspended: true });
    setContainerSize(container, 1920, 1080);
    map.emit('resize');
    expect(map.resize).toHaveBeenCalledTimes(0);
    expect(overlay.setProps).toHaveBeenCalledTimes(0);
    expect(adapter.getTelemetry().isMapIdle).toBe(true);

    adapter.update({ ...props, suspended: false });
    expect(map.resize).toHaveBeenCalledTimes(1);
    expect(overlay.setProps).toHaveBeenCalledTimes(1);

    adapter.destroy();
  });

  it('allows an already-in-flight render/idle pair to drain cleanly after suspended becomes true without deadlocking isMapIdle', () => {
    const container = document.createElement('div');
    setContainerSize(container, 1440, 900);
    const adapter = new MapLibreDeckAdapter();
    const props = createBaseProps();

    adapter.mount(container, props);
    const { map } = requireMockInstances();
    map.emit('load');
    map.emit('render');
    map.emit('idle');

    // Queue a camera repaint immediately before covering the map
    adapter.setCamera({ centerLon: -95.25, centerLat: 34.5, zoom: 4.25 });
    expect(adapter.getTelemetry().isMapIdle).toBe(false);

    // Cover map while that frame is still in flight
    adapter.update({ ...props, suspended: true });
    const framesBeforeDrain = adapter.getTelemetry().frameCount;
    expect(adapter.getTelemetry().isMapIdle).toBe(false);

    // In-flight frame finishes and fires render + idle
    map.emit('render');
    map.emit('idle');
    expect(adapter.getTelemetry().frameCount).toBe(framesBeforeDrain + 1);
    expect(adapter.getTelemetry().isMapIdle).toBe(true);

    adapter.destroy();
  });

  it('renders dotted preview arcs via great-circle segments and clears them cleanly on map-pick exit', () => {
    const container = document.createElement('div');
    setContainerSize(container, 1440, 900);
    const adapter = new MapLibreDeckAdapter();
    const baseProps = createBaseProps();

    adapter.mount(container, baseProps);
    const { map } = requireMockInstances();
    map.emit('load');
    map.emit('render');
    map.emit('idle');
    expect(adapter.getTelemetry().routeSegmentCount).toBe(0);

    const sampleRoute = ROUTES_A[0];
    expect(sampleRoute).toBeDefined();
    const dottedPreview: readonly MapRouteView[] = sampleRoute
      ? [
          {
            ...sampleRoute,
            id: 'map-pick-preview-0',
            style: 'dotted',
          },
        ]
      : [];
    adapter.update({ ...baseProps, routes: dottedPreview });
    // Uniform pixel-spaced great-circle dashes (proportional to projected arc length, not fixed step count)
    expect(adapter.getTelemetry().routeSegmentCount).toBeGreaterThanOrEqual(4);

    // Clearing preview routes removes all temporary geometry
    adapter.update({ ...baseProps, routes: [] });
    expect(adapter.getTelemetry().routeSegmentCount).toBe(0);

    adapter.destroy();
  });

  it('partitions undirected pairs with non-pickable ordinary rivals, stable route buffer cache across camera moves, and airport click priority over arcs', () => {
    const container = document.createElement('div');
    setContainerSize(container, 1440, 900);
    const adapter = new MapLibreDeckAdapter();

    const aptWst = asAirportId('APT_WST');
    const aptPac = asAirportId('APT_PAC');
    const airportById = new Map(AIRPORTS_A.map((ap) => [ap.id, ap] as const));

    const partitioned = partitionMapRoutePairs({
      routePairs: [
        {
          pairKey: buildGeographicPairKey(aptWst, aptPac),
          airportAId: aptPac,
          airportBId: aptWst,
          hasOwnCommitted: false,
          hasOwnQueued: true,
          partnerAirlineIds: [],
          rivalAirlineIds: [asAirlineId('AIRLINE_AI_1')],
        },
      ],
      airportById,
      preferences: DEFAULT_MAP_LAYER_PREFERENCES,
      accentColorHex: '#C9A66B',
    });

    const onSelectAirport = vi.fn();
    const onPickRoutePairs = vi.fn();
    const baseProps = createBaseProps({
      catalogId: 'cat-test',
      partitionedRouteLayers: partitioned,
      onSelectAirport,
      onPickRoutePairs,
    });

    adapter.mount(container, baseProps);
    const { map, overlay } = requireMockInstances();
    map.emit('load');

    const snap1 = adapter.getRouteLayerSnapshot();
    expect(snap1.layerIds).toEqual(['route-pairs-own-queued']);
    expect(snap1.pickableLayerIds).toEqual(['route-pairs-own-queued']);
    expect(snap1.dashedPairKeys).toEqual([buildGeographicPairKey(aptWst, aptPac)]);
    expect(snap1.routeBufferRebuildCount).toBe(1);

    // Camera move and unrelated airport selection change must NOT rebuild route buffers
    map.emit('move');
    adapter.update({ ...baseProps, selectedAirportId: aptWst });
    const snap2 = adapter.getRouteLayerSnapshot();
    expect(snap2.routeBufferRebuildCount).toBe(1);
    expect(snap2.geometryComputeCount).toBe(1);

    // Clicking on a visible airport dot takes strict priority over route arcs
    map.queryRenderedFeatures.mockReturnValueOnce([
      { properties: { id: aptWst, dotMinZoom: 0, sortKey: 10 } },
    ]);
    overlay.pickMultipleObjects.mockReturnValueOnce([
      {
        object: {
          pairKey: buildGeographicPairKey(aptWst, aptPac),
          airportAId: aptPac,
          airportBId: aptWst,
          tier: 'own_queued',
          baseRelationship: 'own_queued',
        },
      },
    ]);
    map.emit('click', { point: { x: 200, y: 200 }, originalEvent: { clientX: 200, clientY: 200 } });
    expect(onSelectAirport).toHaveBeenCalledWith(aptWst);
    expect(onPickRoutePairs).not.toHaveBeenCalled();

    // Clicking on route arc (no airport hit) triggers onPickRoutePairs with deduplicated candidates
    map.queryRenderedFeatures.mockReturnValueOnce([]);
    overlay.pickMultipleObjects.mockReturnValueOnce([
      {
        object: {
          pairKey: buildGeographicPairKey(aptWst, aptPac),
          airportAId: aptPac,
          airportBId: aptWst,
          tier: 'own_queued',
          baseRelationship: 'own_queued',
        },
      },
    ]);
    map.emit('click', { point: { x: 280, y: 265 }, originalEvent: { clientX: 280, clientY: 265 } });
    expect(onPickRoutePairs).toHaveBeenCalledTimes(1);
    const pickArg = onPickRoutePairs.mock.calls[0]?.[0] as {
      readonly candidates: readonly { readonly pairKey: string }[];
    };
    expect(pickArg.candidates).toHaveLength(1);
    expect(pickArg.candidates[0]?.pairKey).toBe(buildGeographicPairKey(aptWst, aptPac));

    // When only ordinary rival routes exist, rival-ordinary layer is mounted with pickable: false
    const rivalOnlyPartitioned = partitionMapRoutePairs({
      routePairs: [
        {
          pairKey: buildGeographicPairKey(aptWst, aptPac),
          airportAId: aptPac,
          airportBId: aptWst,
          hasOwnCommitted: false,
          hasOwnQueued: false,
          partnerAirlineIds: [],
          rivalAirlineIds: [asAirlineId('AIRLINE_AI_1')],
        },
      ],
      airportById,
      preferences: DEFAULT_MAP_LAYER_PREFERENCES,
      accentColorHex: '#C9A66B',
    });
    adapter.update({ ...baseProps, partitionedRouteLayers: rivalOnlyPartitioned });
    const snap3 = adapter.getRouteLayerSnapshot();
    expect(snap3.layerIds).toEqual(['route-pairs-rival-ordinary']);
    expect(snap3.pickableLayerIds).toEqual([]);

    // Committed 0/wk unassigned Flight Line pair mounts pickable route-pairs-own-unassigned layer
    const unassignedPartitioned = partitionMapRoutePairs({
      routePairs: [
        {
          pairKey: buildGeographicPairKey(aptWst, aptPac),
          airportAId: aptPac,
          airportBId: aptWst,
          hasOwnCommitted: false,
          hasOwnQueued: false,
          hasOwnUnassigned: true,
          partnerAirlineIds: [],
          rivalAirlineIds: [],
        },
      ],
      airportById,
      preferences: DEFAULT_MAP_LAYER_PREFERENCES,
      accentColorHex: '#C9A66B',
    });
    adapter.update({ ...baseProps, partitionedRouteLayers: unassignedPartitioned });
    const snap4 = adapter.getRouteLayerSnapshot();
    expect(snap4.layerIds).toEqual(['route-pairs-own-unassigned']);
    expect(snap4.pickableLayerIds).toEqual(['route-pairs-own-unassigned']);

    // P1-1.6f: Default Mercator enables cylindrical world copies (`renderWorldCopies: true`) for Pacific wrapping
    const wrapAdapter = new MapLibreDeckAdapter();
    wrapAdapter.mount(container, createBaseProps({ singleWorldMercator: false }));
    expect(wrapAdapter.getTelemetry().renderWorldCopies).toBe(true);
    wrapAdapter.destroy();

    adapter.destroy();
  });

  it('RT-4d: skips WebGL repaints when zero aircraft are airborne and throttles slow-GPU updates', async () => {
    const { MapLibreDeckAdapter } = await import('./maplibreDeckAdapter.js');
    const container = document.createElement('div');
    setContainerSize(container, 1280, 720);
    document.body.appendChild(container);
    const adapter = new MapLibreDeckAdapter();
    adapter.mount(container, createBaseProps());

    const { map, overlay } = requireMockInstances();
    map.emit('load');

    // Initial sync complete; reset setProps counter
    overlay.setProps.mockClear();

    // 1. Zero airborne flights -> 0 WebGL repaints
    adapter.setRealtimeFlights([], 100);
    adapter.setRealtimeFlights([], 101);
    expect(overlay.setProps).toHaveBeenCalledTimes(0);

    const sampleFlight = {
      id: 'LEG_1',
      serviceId: 'SVC_1',
      origin: { lon: -118.4, lat: 33.9 },
      destination: { lon: -122.4, lat: 37.6 },
      departureMinute: 60,
      arrivalMinute: 300,
      isPlayerOwned: true,
      colorRgba: [201, 166, 107, 255] as const,
    };

    // 2. Visibility transition (0 -> 1 airborne) paints immediately
    const nowSpy = vi.spyOn(performance, 'now');
    nowSpy.mockReturnValue(1_000);
    adapter.setRealtimeFlights([sampleFlight], 120);
    expect(overlay.setProps).toHaveBeenCalledTimes(1);
    const firstCallLayers = (overlay.setProps.mock.calls[0]?.[0] as { layers: unknown[] }).layers;
    expect(firstCallLayers.some((l) => (l as { id?: string }).id === 'airline-active-aircraft')).toBe(
      true,
    );

    // Simulate slow software GPU frame (>50ms) and still-pending repaint
    map.emit('render');
    nowSpy.mockReturnValue(1_600); // 600ms slow frame
    map.emit('render');

    // Calling setRealtimeFlights while repaint is pending / within adaptive slow-GPU interval is skipped
    nowSpy.mockReturnValue(1_620);
    adapter.setRealtimeFlights([sampleFlight], 121);
    expect(overlay.setProps).toHaveBeenCalledTimes(1);

    // Once map becomes idle and adaptive interval elapses, next paint proceeds
    map.emit('idle');
    nowSpy.mockReturnValue(2_700);
    adapter.setRealtimeFlights([sampleFlight], 130);
    expect(overlay.setProps).toHaveBeenCalledTimes(2);

    // 3. Visibility transition (1 -> 0 airborne) clears immediately even within slow-GPU interval
    nowSpy.mockReturnValue(2_710);
    adapter.setRealtimeFlights([], 310);
    expect(overlay.setProps).toHaveBeenCalledTimes(3);

    // Subsequent empty ticks do 0 WebGL work
    nowSpy.mockReturnValue(3_800);
    adapter.setRealtimeFlights([], 315);
    expect(overlay.setProps).toHaveBeenCalledTimes(3);

    nowSpy.mockRestore();
    adapter.destroy();
  });
});
