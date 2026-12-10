import { describe, expect, it } from 'vitest';
import { createPersistence } from '@airline-tycoon/database';
import {
  ApiErrorEnvelopeSchema,
  DefaultCatalogResponseSchema,
  HealthResponseSchema,
} from '@airline-tycoon/shared';
import { buildServerApp } from './app.js';

describe('apps/server M0 baseline', () => {
  it('serves /api/v1/health and structured 404 error envelopes', async () => {
    const persistence = await createPersistence({
      driver: 'pglite',
      pgliteDataDir: 'memory://',
    });
    await persistence.migrate();

    const app = buildServerApp({ persistence });
    try {
      const healthRes = await app.inject({
        method: 'GET',
        url: '/api/v1/health',
      });
      expect(healthRes.statusCode).toBe(200);
      const parsedHealth = HealthResponseSchema.parse(healthRes.json());
      expect(parsedHealth.dbDriver).toBe('pglite');

      const notFoundRes = await app.inject({
        method: 'GET',
        url: '/api/v1/does-not-exist',
      });
      expect(notFoundRes.statusCode).toBe(404);
      const parsedErr = ApiErrorEnvelopeSchema.parse(notFoundRes.json());
      expect(parsedErr.error.code).toBe('NOT_FOUND');

      const catalogRes = await app.inject({
        method: 'GET',
        url: '/api/v1/catalog/default',
      });
      expect(catalogRes.statusCode).toBe(200);
      const parsedCatalog = DefaultCatalogResponseSchema.parse(catalogRes.json());
      expect(parsedCatalog.catalogId).toBe('cat-real-iata-5000-v1');
      expect(parsedCatalog.airports.length).toBeGreaterThan(3_000);
    } finally {
      await app.close();
      await persistence.close();
    }
  });
});
