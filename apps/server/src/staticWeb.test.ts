import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createPersistence } from '@airline-tycoon/database';
import { buildServerApp } from './app.js';

async function rawHttpGet(
  port: number,
  rawPath: string,
): Promise<{ readonly statusCode: number; readonly body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: rawPath,
        method: 'GET',
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
        });
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

describe('Single-port static web hosting (apps/server/src/staticWeb.ts)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  function createFixtureDist(): { readonly root: string; readonly distDir: string } {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'airline-tycoon-static-web-'));
    tempDirs.push(root);
    const distDir = path.join(root, 'dist');
    const assetsDir = path.join(distDir, 'assets');
    fs.mkdirSync(assetsDir, { recursive: true });

    fs.writeFileSync(path.join(root, 'secret.txt'), 'TOP_SECRET_DO_NOT_LEAK', 'utf8');
    fs.writeFileSync(
      path.join(distDir, 'index.html'),
      '<!doctype html><html><body><div id="root">Airline Tycoon SPA</div></body></html>',
      'utf8',
    );
    fs.writeFileSync(path.join(assetsDir, 'app.js'), 'console.log("app");', 'utf8');
    fs.writeFileSync(
      path.join(assetsDir, 'maplibre-worker.mjs'),
      'export const workerReady = true;',
      'utf8',
    );
    fs.writeFileSync(path.join(assetsDir, 'styles.css'), 'body { color: white; }', 'utf8');
    fs.writeFileSync(
      path.join(assetsDir, 'world.geojson'),
      '{"type":"FeatureCollection","features":[]}',
      'utf8',
    );
    fs.writeFileSync(path.join(assetsDir, 'engine.wasm'), Buffer.from([0x00, 0x61, 0x73, 0x6d]));
    fs.writeFileSync(path.join(assetsDir, 'tiles.pbf'), Buffer.from([0x0a, 0x0b]));
    fs.writeFileSync(path.join(assetsDir, 'icon.svg'), '<svg></svg>', 'utf8');
    fs.writeFileSync(path.join(assetsDir, 'custom.ttf'), Buffer.from([0x00, 0x01, 0x00, 0x00]));

    return { root, distDir };
  }

  it('serves static assets with explicit MIME types, SPA fallback, /api/* 404 preservation, and path-traversal rejection', async () => {
    const { distDir } = createFixtureDist();
    const persistence = await createPersistence({ driver: 'pglite', pgliteDataDir: 'memory://' });
    const app = buildServerApp({
      persistence,
      staticWebDistDir: distDir,
      serveStaticWeb: true,
    });

    try {
      // 1. Root & query-string root serve index.html
      const rootRes = await app.inject({ method: 'GET', url: '/' });
      expect(rootRes.statusCode).toBe(200);
      expect(rootRes.headers['content-type']).toBe('text/html; charset=utf-8');
      expect(rootRes.body).toContain('Airline Tycoon SPA');

      const headRootRes = await app.inject({ method: 'HEAD', url: '/?prototype=globe' });
      expect(headRootRes.statusCode).toBe(200);
      expect(headRootRes.headers['content-type']).toBe('text/html; charset=utf-8');
      expect(headRootRes.body).toBe('');

      // 2. Explicit MIME types + query-string stripping (including .mjs worker & unlisted .ttf fallback)
      const mjsRes = await app.inject({
        method: 'GET',
        url: '/assets/maplibre-worker.mjs?v=12345',
      });
      expect(mjsRes.statusCode).toBe(200);
      expect(mjsRes.headers['content-type']).toBe('text/javascript; charset=utf-8');
      expect(mjsRes.body).toContain('workerReady');

      const geoRes = await app.inject({ method: 'GET', url: '/assets/world.geojson' });
      expect(geoRes.statusCode).toBe(200);
      expect(geoRes.headers['content-type']).toBe('application/json; charset=utf-8');

      const wasmRes = await app.inject({ method: 'GET', url: '/assets/engine.wasm' });
      expect(wasmRes.statusCode).toBe(200);
      expect(wasmRes.headers['content-type']).toBe('application/wasm');

      const pbfRes = await app.inject({ method: 'GET', url: '/assets/tiles.pbf' });
      expect(pbfRes.statusCode).toBe(200);
      expect(pbfRes.headers['content-type']).toBe('application/octet-stream');

      const svgRes = await app.inject({ method: 'GET', url: '/assets/icon.svg' });
      expect(svgRes.statusCode).toBe(200);
      expect(svgRes.headers['content-type']).toBe('image/svg+xml');

      const cssRes = await app.inject({ method: 'GET', url: '/assets/styles.css' });
      expect(cssRes.statusCode).toBe(200);
      expect(cssRes.headers['content-type']).toBe('text/css; charset=utf-8');

      const unlistedExtRes = await app.inject({ method: 'GET', url: '/assets/custom.ttf' });
      expect(unlistedExtRes.statusCode).toBe(200);
      expect(unlistedExtRes.headers['content-type']).toBe('application/octet-stream');

      // 3. SPA fallback for extensionless non-/api navigation routes
      const spaRes = await app.inject({ method: 'GET', url: '/worlds/campaign-1/overview' });
      expect(spaRes.statusCode).toBe(200);
      expect(spaRes.headers['content-type']).toBe('text/html; charset=utf-8');
      expect(spaRes.body).toContain('Airline Tycoon SPA');

      // 4. Missing extensioned asset returns 404 (never index.html)
      const missingMjsRes = await app.inject({
        method: 'GET',
        url: '/assets/nonexistent-worker.mjs?v=9',
      });
      expect(missingMjsRes.statusCode).toBe(404);
      expect(missingMjsRes.body).not.toContain('Airline Tycoon SPA');
      const missingMjsJson = missingMjsRes.json<{ error: { code: string } }>();
      expect(missingMjsJson.error.code).toBe('NOT_FOUND');

      // 5. Existing API routes and unknown /api/* JSON 404 remain intact
      const healthRes = await app.inject({ method: 'GET', url: '/api/v1/health' });
      expect(healthRes.statusCode).toBe(200);

      const unknownApiRes = await app.inject({ method: 'GET', url: '/api/v1/does-not-exist' });
      expect(unknownApiRes.statusCode).toBe(404);
      const unknownApiJson = unknownApiRes.json<{ error: { code: string } }>();
      expect(unknownApiJson.error.code).toBe('NOT_FOUND');

      // 6. Real wire-level path traversal rejection over raw HTTP (bypasses client URL normalization)
      await app.listen({ host: '127.0.0.1', port: 0 });
      const addr = app.server.address();
      if (!addr || typeof addr === 'string') {
        throw new Error('Expected TCP address from Fastify server');
      }

      const traversalUrls = [
        '/../secret.txt',
        '/%2e%2e/secret.txt',
        '/assets/%2e%2e/%2e%2e/secret.txt',
        '/..%5csecret.txt',
        '/%00index.html',
      ];
      for (const badUrl of traversalUrls) {
        const res = await rawHttpGet(addr.port, badUrl);
        expect(res.statusCode, `Expected 403 traversal rejection for ${badUrl}`).toBe(403);
        expect(res.body).not.toContain('TOP_SECRET_DO_NOT_LEAK');
      }
    } finally {
      await app.close();
      await persistence.close();
    }
  });

  it('disables static web serving cleanly when serveStaticWeb is false', async () => {
    const { distDir } = createFixtureDist();
    const persistence = await createPersistence({ driver: 'pglite', pgliteDataDir: 'memory://' });
    const app = buildServerApp({
      persistence,
      staticWebDistDir: distDir,
      serveStaticWeb: false,
    });

    try {
      const rootRes = await app.inject({ method: 'GET', url: '/' });
      expect(rootRes.statusCode).toBe(404);
      const body = rootRes.json<{ error: { code: string } }>();
      expect(body.error.code).toBe('NOT_FOUND');
    } finally {
      await app.close();
      await persistence.close();
    }
  });
});
