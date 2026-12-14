import type { AirportId, OccurrenceId, ServiceId } from '@airline-tycoon/shared';

export type MapProjectionMode = 'globe' | 'mercator';

export type MapLabelMode = 'city' | 'iata' | 'icao' | 'none';

export type MapLocale = 'en' | 'zh-CN';

export type MapIconOrientationMode = 'billboard-projected' | 'surface-flat';

export type MapFlightStatus = 'scheduled' | 'airborne' | 'arrived' | 'cancelled';

export interface MapGeoPoint {
  readonly lon: number;
  readonly lat: number;
}

export interface MapAirportView {
  readonly id: AirportId;
  readonly iataCode: string;
  readonly icaoCode?: string;
  readonly name: string;
  readonly localizedNames?: Readonly<Record<string, string>>;
  readonly city: string;
  readonly country?: string;
  readonly region: string;
  readonly lon: number;
  readonly lat: number;
  readonly isHub?: boolean;
  readonly movementsPerHour?: number;
  readonly populationCatchment?: number;
}

export interface MapRouteView {
  readonly id: ServiceId | string;
  readonly originId: AirportId;
  readonly destinationId: AirportId;
  readonly origin: MapGeoPoint;
  readonly destination: MapGeoPoint;
  readonly isPlayerOwned: boolean;
  readonly active?: boolean;
  readonly style?: 'solid' | 'dotted';
  readonly colorRgba?: readonly [number, number, number, number];
}

export interface MapFlightView {
  readonly id: OccurrenceId | string;
  readonly serviceId?: ServiceId | string;
  readonly label?: string;
  readonly origin: MapGeoPoint;
  readonly destination: MapGeoPoint;
  readonly departureMinute: number;
  readonly arrivalMinute: number;
  readonly cruiseAltitudeMeters?: number;
  readonly status?: MapFlightStatus;
  readonly isPlayerOwned: boolean;
  readonly colorRgba?: readonly [number, number, number, number];
  /** Optional explicit cardinal/static probe override for compass heading inspection rigs. */
  readonly staticProbe?: {
    readonly position: MapGeoPoint;
    readonly headingDeg: number;
    readonly cardinal: 'N' | 'E' | 'S' | 'W';
    readonly latitudeBandDeg: number;
  };
}

export interface InterpolatedFlightPosition {
  readonly id: string;
  readonly lon: number;
  readonly lat: number;
  readonly altitudeMeters: number;
  /** Clamped progress in [0, 1]. */
  readonly progress: number;
  /** Instantaneous true-north forward bearing along the great-circle arc in [0, 360). */
  readonly headingDeg: number;
  readonly isPlayerOwned: boolean;
  readonly colorRgba: readonly [number, number, number, number];
  readonly label?: string;
  readonly staticProbe?: MapFlightView['staticProbe'];
}

export interface MapCameraView {
  readonly centerLon: number;
  readonly centerLat: number;
  readonly zoom: number;
  readonly bearing?: number;
  readonly pitch?: number;
}

export interface MapCameraController {
  readonly getCamera: () => MapCameraView | null;
  readonly setCamera: (camera: MapCameraView) => void;
  readonly zoomBy: (delta: number) => void;
  readonly focusPoint: (lon: number, lat: number, zoom?: number) => void;
}

export interface MapRendererProps {
  readonly airports: readonly MapAirportView[];
  readonly routes: readonly MapRouteView[];
  readonly flights: readonly MapFlightView[];
  /** Authoritative simulation clock minute (may be fractional during continuous interpolation). */
  readonly simMinute: number;
  readonly projection: MapProjectionMode;
  readonly locale: MapLocale;
  readonly labelMode?: MapLabelMode;
  readonly baseAirportIds?: ReadonlySet<string>;
  readonly iconOrientationMode?: MapIconOrientationMode;
  readonly selectedAirportId?: AirportId | null;
  readonly initialCamera?: MapCameraView;
  /** Active semantic accent hex color (e.g. `#C9A66B`) used for own routes and base highlights. */
  readonly accentColorHex?: string;
  /** When true, disables world repetition in Mercator so continents never duplicate horizontally. */
  readonly singleWorldMercator?: boolean;
  /** Suspends hover picking and unnecessary redraws while the canvas is covered by an opaque workspace. */
  readonly suspended?: boolean;
  readonly onSelectAirport?: (airportId: AirportId | null) => void;
  readonly onTelemetry?: (telemetry: MapRuntimeTelemetry) => void;
}

export interface CardinalProbeScreenMeasurement {
  readonly id: string;
  readonly cardinal: 'N' | 'E' | 'S' | 'W';
  readonly latitudeBandDeg: number;
  readonly lon: number;
  readonly lat: number;
  readonly trueBearingDeg: number;
  /** Screen-space forward bearing (0=up, 90=right, 180=down, 270=left) measured from map.project tangent. */
  readonly projectedScreenHeadingDeg: number;
  /** Applied deck.gl IconLayer getAngle value in degrees. */
  readonly appliedIconAngleDeg: number;
  /** Whether the probe is on the visible hemisphere of the globe (always true in mercator). */
  readonly visibleHemisphere: boolean;
  readonly screenX: number;
  readonly screenY: number;
}

export interface MapRuntimeTelemetry {
  readonly instanceId?: number;
  readonly suspended?: boolean;
  readonly webgl2Supported: boolean;
  readonly workerLoaded: boolean;
  readonly workerUrl: string;
  readonly styleLoaded: boolean;
  readonly projection: MapProjectionMode;
  readonly interleaved: boolean;
  readonly webglAntialiasActual: boolean | null;
  readonly webglRenderer: string | null;
  readonly airportCount: number;
  readonly routeCount: number;
  readonly routeSegmentCount: number;
  readonly activeFlightCount: number;
  readonly domAirportMarkerCount: number;
  readonly frameCount: number;
  readonly updateCount: number;
  readonly isMapIdle: boolean;
  readonly lastFrameMs: number;
  readonly avgFrameMs: number;
  readonly p50FrameMs: number;
  readonly p95FrameMs: number;
  readonly iconOrientationMode: MapIconOrientationMode;
  readonly cameraCenterLon?: number;
  readonly cameraCenterLat?: number;
  readonly cameraZoom?: number;
  readonly errors: readonly string[];
}

export interface MapDebugBridge {
  readonly getTelemetry: () => MapRuntimeTelemetry | null;
  readonly measureCardinalProbes: () => readonly CardinalProbeScreenMeasurement[];
  readonly setProjection: (mode: MapProjectionMode) => void;
  readonly setCamera: (camera: MapCameraView) => void;
  readonly getCamera?: () => MapCameraView | null;
  readonly zoomBy?: (delta: number) => void;
  readonly focusPoint?: (lon: number, lat: number, zoom?: number) => void;
  readonly resetFrameStats: () => void;
}

/**
 * Engine-independent rendering adapter contract (`ARCHITECTURE.md` §6).
 * Implementations accept geographic view models and simulation time only;
 * they must never import from `@airline-tycoon/simulation` or influence simulation outcomes.
 */
export interface MapRendererAdapter {
  readonly id: string;
  readonly supportsGlobe: boolean;
  mount(container: HTMLElement, initialProps: MapRendererProps): void;
  update(nextProps: MapRendererProps): void;
  setProjection(mode: MapProjectionMode): void;
  setCamera(camera: MapCameraView): void;
  getCamera?(): MapCameraView | null;
  zoomBy?(delta: number): void;
  focusPoint?(lon: number, lat: number, zoom?: number): void;
  resetFrameStats(): void;
  measureCardinalProbes(): readonly CardinalProbeScreenMeasurement[];
  getTelemetry(): MapRuntimeTelemetry;
  destroy(): void;
}
