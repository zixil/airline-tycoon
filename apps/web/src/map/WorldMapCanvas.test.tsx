// @vitest-environment jsdom
import { act, render } from '@testing-library/react';
import { useState } from 'react';
import { I18nextProvider } from 'react-i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWebI18n } from '../i18n/index.js';
import { WorldMapCanvas } from './WorldMapCanvas.js';
import type {
  MapAirportView,
  MapFlightView,
  MapProjectionMode,
  MapRendererAdapter,
  MapRendererProps,
  MapRouteView,
  MapRuntimeTelemetry,
} from './types.js';

const EMPTY_AIRPORTS: readonly MapAirportView[] = [];
const EMPTY_ROUTES: readonly MapRouteView[] = [];
const EMPTY_FLIGHTS: readonly MapFlightView[] = [];

function createMockAdapter() {
  let latestProps: MapRendererProps | null = null;
  let frameCount = 0;
  let updateCount = 0;
  let isMapIdle = true;

  const getTelemetry = (): MapRuntimeTelemetry => ({
    webgl2Supported: true,
    workerLoaded: true,
    workerUrl: '/mock-worker.mjs',
    styleLoaded: true,
    projection: latestProps?.projection ?? 'globe',
    interleaved: true,
    webglAntialiasActual: true,
    webglRenderer: 'Mock GPU',
    airportCount: latestProps?.airports.length ?? 0,
    routeCount: latestProps?.routes.length ?? 0,
    routeSegmentCount: 0,
    activeFlightCount: latestProps?.flights.length ?? 0,
    domAirportMarkerCount: 0,
    frameCount,
    updateCount,
    isMapIdle,
    lastFrameMs: 16,
    avgFrameMs: 16,
    p50FrameMs: 16,
    p95FrameMs: 16,
    iconOrientationMode: latestProps?.iconOrientationMode ?? 'billboard-projected',
    errors: [],
  });

  const mount = vi.fn((_container: HTMLElement, initialProps: MapRendererProps) => {
    latestProps = initialProps;
    isMapIdle = false;
  });

  const update = vi.fn((nextProps: MapRendererProps) => {
    latestProps = nextProps;
    updateCount += 1;
    isMapIdle = false;
  });

  const adapter: MapRendererAdapter = {
    id: 'mock-adapter',
    supportsGlobe: true,
    mount,
    update,
    setProjection: vi.fn(),
    setCamera: vi.fn(),
    resetFrameStats: vi.fn(),
    measureCardinalProbes: () => [],
    getTelemetry,
    destroy: vi.fn(),
  };

  return {
    adapter,
    mount,
    update,
    emitRenderFrame: () => {
      frameCount += 1;
    },
    emitTelemetry: () => {
      latestProps?.onTelemetry?.(getTelemetry());
    },
  };
}

describe('WorldMapCanvas telemetry & update stability', () => {
  const originalWebGL2 = globalThis.WebGL2RenderingContext;

  beforeEach(() => {
    Object.defineProperty(globalThis, 'WebGL2RenderingContext', {
      configurable: true,
      writable: true,
      value: function MockWebGL2RenderingContext() {
        // marker constructor for detectWebGL2Support()
      },
    });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(((contextId: string) => {
      if (contextId === 'webgl2') {
        return {
          getExtension: () => ({ loseContext: () => undefined }),
        } as unknown as WebGL2RenderingContext;
      }
      return null;
    }) as typeof HTMLCanvasElement.prototype.getContext);
  });

  afterEach(() => {
    Object.defineProperty(globalThis, 'WebGL2RenderingContext', {
      configurable: true,
      writable: true,
      value: originalWebGL2,
    });
    vi.restoreAllMocks();
    delete window.__AIRLINE_TYCOON_MAP_DEBUG__;
  });

  it('does not re-enter adapter.update() when parent state updates from onTelemetry or inline callbacks, while updating on explicit data/config prop changes', async () => {
    const i18n = await createWebI18n('en');
    const mock = createMockAdapter();

    function Harness({
      simMinute,
      projection,
    }: {
      readonly simMinute: number;
      readonly projection: MapProjectionMode;
    }) {
      const [telemetry, setTelemetry] = useState<MapRuntimeTelemetry | null>(null);
      return (
        <div>
          <span data-testid="telemetry-frames">{telemetry?.frameCount ?? -1}</span>
          <WorldMapCanvas
            airports={EMPTY_AIRPORTS}
            routes={EMPTY_ROUTES}
            flights={EMPTY_FLIGHTS}
            simMinute={simMinute}
            projection={projection}
            locale="en"
            initialCamera={{ centerLon: 0, centerLat: 0, zoom: 1.5 }}
            onTelemetry={(next) => {
              setTelemetry(next);
            }}
            adapterFactory={() => mock.adapter}
          />
        </div>
      );
    }

    const { rerender, getByTestId } = render(
      <I18nextProvider i18n={i18n}>
        <Harness simMinute={360} projection="globe" />
      </I18nextProvider>,
    );

    expect(mock.mount).toHaveBeenCalledTimes(1);
    expect(mock.update).toHaveBeenCalledTimes(0);

    // Simulate live frames advancing in adapter: debug handle reads live frameCount immediately
    mock.emitRenderFrame();
    mock.emitRenderFrame();
    expect(window.__AIRLINE_TYCOON_MAP_DEBUG__?.getTelemetry()?.frameCount).toBe(2);
    expect(getByTestId('telemetry-frames').textContent).toBe('-1');

    // Emit telemetry to parent -> causes parent React re-render with fresh inline callbacks & initialCamera
    act(() => {
      mock.emitTelemetry();
    });
    expect(getByTestId('telemetry-frames').textContent).toBe('2');
    // Must remain idle: zero extra adapter.update() calls!
    expect(mock.update).toHaveBeenCalledTimes(0);
    expect(window.__AIRLINE_TYCOON_MAP_DEBUG__?.getTelemetry()?.updateCount).toBe(0);

    // Emit again with another frame -> still zero adapter.update() calls
    mock.emitRenderFrame();
    act(() => {
      mock.emitTelemetry();
    });
    expect(getByTestId('telemetry-frames').textContent).toBe('3');
    expect(mock.update).toHaveBeenCalledTimes(0);
    expect(window.__AIRLINE_TYCOON_MAP_DEBUG__?.getTelemetry()?.updateCount).toBe(0);

    // Explicit simMinute change -> triggers exactly one adapter.update()
    rerender(
      <I18nextProvider i18n={i18n}>
        <Harness simMinute={365} projection="globe" />
      </I18nextProvider>,
    );
    expect(mock.update).toHaveBeenCalledTimes(1);
    expect(window.__AIRLINE_TYCOON_MAP_DEBUG__?.getTelemetry()?.updateCount).toBe(1);

    // Explicit projection change -> triggers exactly one more adapter.update()
    rerender(
      <I18nextProvider i18n={i18n}>
        <Harness simMinute={365} projection="mercator" />
      </I18nextProvider>,
    );
    expect(mock.update).toHaveBeenCalledTimes(2);
    expect(window.__AIRLINE_TYCOON_MAP_DEBUG__?.getTelemetry()?.updateCount).toBe(2);
  });

  it('toggles suspended state without unmounting or remounting the WebGL adapter', async () => {
    const i18n = await createWebI18n('en');
    const mock = createMockAdapter();

    const { rerender } = render(
      <I18nextProvider i18n={i18n}>
        <WorldMapCanvas
          airports={EMPTY_AIRPORTS}
          routes={EMPTY_ROUTES}
          flights={EMPTY_FLIGHTS}
          simMinute={0}
          projection="mercator"
          locale="en"
          suspended={false}
          fullViewport
          adapterFactory={() => mock.adapter}
        />
      </I18nextProvider>,
    );

    expect(mock.mount).toHaveBeenCalledTimes(1);
    expect(mock.update).toHaveBeenCalledTimes(0);

    rerender(
      <I18nextProvider i18n={i18n}>
        <WorldMapCanvas
          airports={EMPTY_AIRPORTS}
          routes={EMPTY_ROUTES}
          flights={EMPTY_FLIGHTS}
          simMinute={0}
          projection="mercator"
          locale="en"
          suspended
          fullViewport
          adapterFactory={() => mock.adapter}
        />
      </I18nextProvider>,
    );

    expect(mock.mount).toHaveBeenCalledTimes(1);
    expect(mock.update).toHaveBeenCalledTimes(1);
    expect(mock.update.mock.calls[0]?.[0].suspended).toBe(true);

    rerender(
      <I18nextProvider i18n={i18n}>
        <WorldMapCanvas
          airports={EMPTY_AIRPORTS}
          routes={EMPTY_ROUTES}
          flights={EMPTY_FLIGHTS}
          simMinute={0}
          projection="mercator"
          locale="en"
          suspended={false}
          fullViewport
          adapterFactory={() => mock.adapter}
        />
      </I18nextProvider>,
    );

    expect(mock.mount).toHaveBeenCalledTimes(1);
    expect(mock.update).toHaveBeenCalledTimes(2);
    expect(mock.update.mock.calls[1]?.[0].suspended).toBe(false);
  });
});
