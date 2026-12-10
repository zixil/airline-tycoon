import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import type { FastifyReply, FastifyRequest } from 'fastify';

const MIME_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.geojson': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.pbf': 'application/octet-stream',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

const DEFAULT_MIME_TYPE = 'application/octet-stream';

export function resolveMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_TYPES[ext] ?? DEFAULT_MIME_TYPE;
}

/**
 * Resolves the default built frontend directory (`apps/web/dist`) relative to `apps/server/{src,dist}`.
 * Returns `null` if `index.html` does not exist or `SERVE_STATIC_WEB === 'false'`.
 */
export function resolveStaticWebDistDir(options?: {
  readonly staticWebDistDir?: string | null;
  readonly serveStaticWeb?: boolean;
  readonly env?: NodeJS.ProcessEnv;
}): string | null {
  const env = options?.env ?? process.env;
  const enabled =
    options?.serveStaticWeb !== undefined
      ? options.serveStaticWeb
      : env.SERVE_STATIC_WEB !== 'false';
  if (!enabled) {
    return null;
  }

  if (options?.staticWebDistDir === null) {
    return null;
  }

  const candidateDir =
    options?.staticWebDistDir !== undefined
      ? path.resolve(options.staticWebDistDir)
      : path.resolve(import.meta.dirname, '..', '..', 'web', 'dist');

  const indexPath = path.join(candidateDir, 'index.html');
  if (!fs.existsSync(indexPath)) {
    return null;
  }

  try {
    if (!fs.statSync(indexPath).isFile()) {
      return null;
    }
  } catch {
    return null;
  }

  return candidateDir;
}

export function isApiRoutePath(pathname: string): boolean {
  return pathname === '/api' || pathname.startsWith('/api/');
}

function isContainedInRoot(distRoot: string, resolvedTarget: string): boolean {
  const rel = path.relative(distRoot, resolvedTarget);
  if (rel === '') {
    return true;
  }
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || rel.startsWith('../') || path.isAbsolute(rel)) {
    return false;
  }
  return true;
}

async function sendFileResponse(
  filePath: string,
  method: string,
  reply: FastifyReply,
): Promise<FastifyReply> {
  const stat = await fsPromises.stat(filePath);
  const contentType = resolveMimeType(filePath);
  reply.header('Content-Type', contentType);
  reply.header('Content-Length', String(stat.size));
  if (path.extname(filePath).toLowerCase() === '.html') {
    reply.header('Cache-Control', 'no-cache');
  }
  if (method === 'HEAD') {
    return reply.status(200).send();
  }
  const content = await fsPromises.readFile(filePath);
  return reply.status(200).send(content);
}

export type StaticWebOutcome =
  | { readonly handled: false }
  | { readonly handled: true; readonly statusCode: number; readonly reason?: 'FORBIDDEN' | 'INVALID_PATH' | 'NOT_FOUND' };

/**
 * Attempts to serve a static web asset or SPA `index.html` fallback from `distRoot`.
 * Returns `{ handled: false }` for non-GET/HEAD requests or `/api/*` routes so Fastify's JSON
 * not-found handler handles them uniformly.
 */
export async function tryServeStaticWebRequest(
  request: FastifyRequest,
  reply: FastifyReply,
  distRoot: string,
): Promise<StaticWebOutcome> {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return { handled: false };
  }

  const rawUrl = request.raw.url ?? request.url;
  const rawPathOnly = rawUrl.split(/[?#]/, 1)[0] ?? '/';

  let normalizedUrlPathname: string;
  try {
    normalizedUrlPathname = new URL(rawUrl, 'http://127.0.0.1').pathname;
  } catch {
    return { handled: true, statusCode: 400, reason: 'INVALID_PATH' };
  }

  if (isApiRoutePath(normalizedUrlPathname) || isApiRoutePath(rawPathOnly)) {
    return { handled: false };
  }

  // Decode the pre-normalization raw path (stripped of query/fragment) so WHATWG URL
  // dot-segment collapsing does not hide raw `/../` or percent-encoded `/%2e%2e/` traversal.
  let decodedPathname: string;
  try {
    decodedPathname = decodeURIComponent(rawPathOnly);
  } catch {
    return { handled: true, statusCode: 400, reason: 'INVALID_PATH' };
  }

  if (decodedPathname.includes('\0') || decodedPathname.includes('\\')) {
    return { handled: true, statusCode: 403, reason: 'FORBIDDEN' };
  }

  const normalizedDistRoot = path.resolve(distRoot);
  const indexHtmlPath = path.join(normalizedDistRoot, 'index.html');

  if (decodedPathname === '/' || decodedPathname === '') {
    await sendFileResponse(indexHtmlPath, request.method, reply);
    return { handled: true, statusCode: 200 };
  }

  const relativeRequestPath = decodedPathname.replace(/^\/+/, '');
  const resolvedTarget = path.resolve(normalizedDistRoot, relativeRequestPath);

  if (!isContainedInRoot(normalizedDistRoot, resolvedTarget)) {
    return { handled: true, statusCode: 403, reason: 'FORBIDDEN' };
  }

  // Check if the resolved path exists as a regular file inside distRoot
  try {
    const stat = await fsPromises.stat(resolvedTarget);
    if (stat.isFile()) {
      await sendFileResponse(resolvedTarget, request.method, reply);
      return { handled: true, statusCode: 200 };
    }
  } catch {
    // Missing file — decide between 404 (asset with extension) and SPA fallback
  }

  // Never serve index.html for missing asset paths that include a file extension
  const ext = path.extname(decodedPathname);
  if (ext.length > 0) {
    return { handled: true, statusCode: 404, reason: 'NOT_FOUND' };
  }

  await sendFileResponse(indexHtmlPath, request.method, reply);
  return { handled: true, statusCode: 200 };
}
