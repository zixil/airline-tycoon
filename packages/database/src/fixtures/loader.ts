import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { CatalogBundleSchema, type CatalogBundle } from '@airline-tycoon/shared';

export interface LoadedCatalogFixture {
  readonly bundle: CatalogBundle;
  readonly contentHash: string;
}

export function resolveDefaultCatalogFixturePath(): string {
  return path.resolve(import.meta.dirname, '../../../../data/fixtures/catalog-m0-v1.json');
}

export function resolveMvp100CatalogFixturePath(): string {
  return path.resolve(import.meta.dirname, '../../../../data/fixtures/catalog-mvp-100-v1.json');
}

export function resolveRealIata5000CatalogFixturePath(): string {
  return path.resolve(
    import.meta.dirname,
    '../../../../data/fixtures/catalog-real-iata-5000-v1.json',
  );
}

/**
 * Single switch for the live server's active default game catalog.
 * Change this one line to point the game at a different catalog fixture.
 */
export const ACTIVE_GAME_CATALOG_FIXTURE_PATH = resolveRealIata5000CatalogFixturePath();

export function loadCatalogFixture(filePath = resolveDefaultCatalogFixturePath()): LoadedCatalogFixture {
  const raw = fs.readFileSync(filePath, 'utf8');
  const parsedJson: unknown = JSON.parse(raw);
  const bundle = CatalogBundleSchema.parse(parsedJson);
  const canonical = JSON.stringify(bundle);
  const contentHash = createHash('sha256').update(canonical, 'utf8').digest('hex');
  return { bundle, contentHash };
}
