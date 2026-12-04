import type {
  CatalogId,
  CommandBatch,
  RngStateSnapshot,
  SimMinute,
  WorldId,
  WorldStatus,
} from '@airline-tycoon/shared';

export interface WorldSettings {
  readonly maxPartnersPerAirline: number;
}

export interface WorldStateHeader {
  readonly worldId: WorldId;
  readonly rulesVersion: string;
  readonly schemaVersion: number;
  readonly catalogId: CatalogId;
  readonly simMinute: SimMinute;
  readonly currentVersion: number;
  readonly status: WorldStatus;
  readonly rng: RngStateSnapshot;
  readonly settings: WorldSettings;
}

export interface StepInput {
  readonly state: WorldStateHeader;
  readonly commands: readonly CommandBatch[];
  readonly targetMinute: SimMinute;
}
