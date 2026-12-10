#!/usr/bin/env node
/**
 * Standalone Windows/macOS/Linux Offline Country Basemap Generator
 * Zero external dependencies (requires Node.js 20+).
 * Reads Natural Earth 1:50m Cultural Vectors (.zip) via pure-Node ZIP + SHP + DBF parser.
 *
 * Usage (PowerShell / CMD from repo root):
 *   node scripts\generate-world-basemap.mjs
 *   node scripts\generate-world-basemap.mjs --refresh --out=data\fixtures\world-basemap-offline-v1.geojson --tolerance=0.045 --decimals=2
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const CACHE_DIR = path.join(REPO_ROOT, '.cache', 'open-data');
const DEFAULT_OUT = path.join(REPO_ROOT, 'data', 'fixtures', 'world-basemap-offline-v1.geojson');

const USER_AGENT = 'AirlineTycoonBasemapBuilder/1.0 (offline-fixture-prep)';

// Natural Earth 1:50m cultural endpoints (with fallback mirror)
const SOURCES = {
  countries: [
    'https://naciscdn.org/naturalearth/50m/cultural/ne_50m_admin_0_countries.zip',
    'https://naturalearth.s3.amazonaws.com/50m_cultural/ne_50m_admin_0_countries.zip',
  ],
  borders: [
    'https://naciscdn.org/naturalearth/50m/cultural/ne_50m_admin_0_boundary_lines_land.zip',
    'https://naturalearth.s3.amazonaws.com/50m_cultural/ne_50m_admin_0_boundary_lines_land.zip',
  ],
};

function parseArgs(argv) {
  let refresh = false;
  let outFile = DEFAULT_OUT;
  let decimals = 2;
  let tolerance = 0.045;

  for (const arg of argv) {
    if (arg === '--refresh') refresh = true;
    else if (arg.startsWith('--out=')) {
      outFile = path.resolve(process.cwd(), arg.slice('--out='.length));
    } else if (arg.startsWith('--decimals=')) {
      const d = Number.parseInt(arg.slice('--decimals='.length), 10);
      if (Number.isFinite(d) && d >= 1 && d <= 6) decimals = d;
    } else if (arg.startsWith('--tolerance=')) {
      const t = Number.parseFloat(arg.slice('--tolerance='.length));
      if (Number.isFinite(t) && t >= 0 && t <= 5) tolerance = t;
    }
  }
  return { refresh, outFile, decimals, tolerance };
}

async function fetchCachedZip(cacheName, urls, refresh = false) {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const cachePath = path.join(CACHE_DIR, cacheName);
  if (!refresh && fs.existsSync(cachePath) && fs.statSync(cachePath).size > 0) {
    console.log(`  [cache] ${cacheName}`);
    return fs.readFileSync(cachePath);
  }

  let lastErr = null;
  for (const url of urls) {
    console.log(`  [fetch] ${url}`);
    try {
      const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT } });
      if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
      const buf = Buffer.from(await res.arrayBuffer());
      fs.writeFileSync(cachePath, buf);
      return buf;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}

// ---------------------------------------------------------------------------
// Pure-Node PKZIP Extractor (supports Store=0 and Deflate=8)
// ---------------------------------------------------------------------------

function extractZipEntries(zipBuf) {
  let eocdOffset = -1;
  const minSearch = Math.max(0, zipBuf.length - 65558);
  for (let i = zipBuf.length - 22; i >= minSearch; i--) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error('Invalid ZIP: EOCD not found.');

  const totalEntries = zipBuf.readUInt16LE(eocdOffset + 10);
  let cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);
  const entries = new Map();

  for (let e = 0; e < totalEntries; e++) {
    if (zipBuf.readUInt32LE(cdOffset) !== 0x02014b50) {
      throw new Error('Invalid ZIP Central Directory header.');
    }
    const method = zipBuf.readUInt16LE(cdOffset + 10);
    const compressedSize = zipBuf.readUInt32LE(cdOffset + 20);
    const nameLen = zipBuf.readUInt16LE(cdOffset + 28);
    const extraLen = zipBuf.readUInt16LE(cdOffset + 30);
    const commentLen = zipBuf.readUInt16LE(cdOffset + 32);
    const localOff = zipBuf.readUInt32LE(cdOffset + 42);
    const name = zipBuf.toString('utf8', cdOffset + 46, cdOffset + 46 + nameLen);

    if (zipBuf.readUInt32LE(localOff) !== 0x04034b50) {
      throw new Error('Invalid ZIP Local File header.');
    }
    const localNameLen = zipBuf.readUInt16LE(localOff + 26);
    const localExtraLen = zipBuf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + localNameLen + localExtraLen;
    const raw = zipBuf.subarray(dataStart, dataStart + compressedSize);

    if (method === 0) entries.set(path.basename(name), raw);
    else if (method === 8) entries.set(path.basename(name), zlib.inflateRawSync(raw));
    else throw new Error(`Unsupported ZIP method ${method} for ${name}`);

    cdOffset += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

// ---------------------------------------------------------------------------
// Pure-Node DBF Attribute Reader
// ---------------------------------------------------------------------------

function readDbfRecords(dbfBuf) {
  const numRecords = dbfBuf.readUInt32LE(4);
  const headerLen = dbfBuf.readUInt16LE(8);
  const recordLen = dbfBuf.readUInt16LE(10);

  const fields = [];
  let offset = 32;
  while (offset + 32 <= headerLen && dbfBuf[offset] !== 0x0d) {
    const rawName = dbfBuf.toString('latin1', offset, offset + 11).replace(/\0.*$/, '').trim();
    const type = String.fromCharCode(dbfBuf[offset + 11]);
    const length = dbfBuf[offset + 16];
    fields.push({ name: rawName, type, length });
    offset += 32;
  }

  const records = [];
  for (let r = 0; r < numRecords; r++) {
    const recStart = headerLen + r * recordLen;
    if (recStart + recordLen > dbfBuf.length) break;
    if (dbfBuf[recStart] === 0x2a) continue; // deleted record flag '*'

    const row = {};
    let pos = recStart + 1;
    for (const f of fields) {
      const slice = dbfBuf.subarray(pos, pos + f.length);
      pos += f.length;
      const text = slice.toString('utf8').replace(/\0/g, '').trim();
      if (f.type === 'N' || f.type === 'F') {
        const num = Number(text);
        row[f.name] = text === '' || !Number.isFinite(num) ? null : num;
      } else {
        row[f.name] = text;
      }
    }
    records.push(row);
  }
  return records;
}

// ---------------------------------------------------------------------------
// Pure-Node ESRI Shapefile Geometry Reader (PolyLine=3, Polygon=5, Point=1)
// ---------------------------------------------------------------------------

function readShpGeometries(shpBuf) {
  const shapeType = shpBuf.readUInt32LE(32);
  const geoms = [];
  let pos = 100;

  while (pos + 8 <= shpBuf.length) {
    const contentLenWords = shpBuf.readUInt32BE(pos + 4);
    const recStart = pos + 8;
    const recEnd = recStart + contentLenWords * 2;
    if (recEnd > shpBuf.length) break;

    const recType = shpBuf.readUInt32LE(recStart);
    if (recType === 0) {
      geoms.push(null);
    } else if (recType === 1 || shapeType === 1) {
      const x = shpBuf.readDoubleLE(recStart + 4);
      const y = shpBuf.readDoubleLE(recStart + 12);
      geoms.push({ type: 'Point', coordinates: [x, y] });
    } else if (recType === 3 || recType === 5) {
      const numParts = shpBuf.readUInt32LE(recStart + 36);
      const numPoints = shpBuf.readUInt32LE(recStart + 40);
      const partsOff = recStart + 44;
      const pointsOff = partsOff + numParts * 4;

      const partStarts = [];
      for (let p = 0; p < numParts; p++) {
        partStarts.push(shpBuf.readUInt32LE(partsOff + p * 4));
      }

      const rings = [];
      for (let p = 0; p < numParts; p++) {
        const start = partStarts[p];
        const end = p + 1 < numParts ? partStarts[p + 1] : numPoints;
        const pts = [];
        for (let i = start; i < end; i++) {
          const ptOff = pointsOff + i * 16;
          pts.push([shpBuf.readDoubleLE(ptOff), shpBuf.readDoubleLE(ptOff + 8)]);
        }
        rings.push(pts);
      }

      if (recType === 3) {
        geoms.push(
          rings.length === 1
            ? { type: 'LineString', coordinates: rings[0] }
            : { type: 'MultiLineString', coordinates: rings },
        );
      } else {
        // Polygon: outer rings have clockwise shoelace area > 0 in lon/lat; holes < 0
        const signedArea = (ring) => {
          let area = 0;
          for (let i = 0; i < ring.length - 1; i++) {
            area += (ring[i + 1][0] - ring[i][0]) * (ring[i + 1][1] + ring[i][1]);
          }
          return area * 0.5;
        };
        const polys = [];
        let cur = null;
        for (const ring of rings) {
          if (ring.length < 4) continue;
          if (signedArea(ring) >= 0 || !cur) {
            cur = [ring];
            polys.push(cur);
          } else {
            cur.push(ring);
          }
        }
        geoms.push(
          polys.length === 1
            ? { type: 'Polygon', coordinates: polys[0] }
            : { type: 'MultiPolygon', coordinates: polys },
        );
      }
    } else {
      geoms.push(null);
    }

    pos = recEnd;
  }

  return geoms;
}

// ---------------------------------------------------------------------------
// Coordinate Quantization, Deterministic Douglas-Peucker Simplification & Ring Preservation
// ---------------------------------------------------------------------------

function quantizeCoord(coord, factor) {
  const qLon = Math.round(coord[0] * factor) / factor;
  const qLat = Math.round(coord[1] * factor) / factor;
  return [Object.is(qLon, -0) ? 0 : qLon, Object.is(qLat, -0) ? 0 : qLat];
}

function pointToSegmentDistanceSq(point, start, end) {
  const dx = end[0] - start[0];
  const dy = end[1] - start[1];
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) {
    const px = point[0] - start[0];
    const py = point[1] - start[1];
    return px * px + py * py;
  }
  let t = ((point[0] - start[0]) * dx + (point[1] - start[1]) * dy) / lenSq;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  const projX = start[0] + t * dx;
  const projY = start[1] + t * dy;
  const px = point[0] - projX;
  const py = point[1] - projY;
  return px * px + py * py;
}

function simplifyPolylineDP(coords, tolerance) {
  if (tolerance <= 0 || coords.length <= 2) return coords;
  const tolSq = tolerance * tolerance;
  const keep = new Uint8Array(coords.length);
  keep[0] = 1;
  keep[coords.length - 1] = 1;

  const stack = [[0, coords.length - 1]];
  while (stack.length > 0) {
    const [startIdx, endIdx] = stack.pop();
    if (endIdx - startIdx <= 1) continue;

    let maxDistSq = -1;
    let maxIdx = -1;
    const startPt = coords[startIdx];
    const endPt = coords[endIdx];
    for (let i = startIdx + 1; i < endIdx; i++) {
      const distSq = pointToSegmentDistanceSq(coords[i], startPt, endPt);
      if (distSq > maxDistSq) {
        maxDistSq = distSq;
        maxIdx = i;
      }
    }
    if (maxDistSq > tolSq && maxIdx > startIdx && maxIdx < endIdx) {
      keep[maxIdx] = 1;
      stack.push([startIdx, maxIdx]);
      stack.push([maxIdx, endIdx]);
    }
  }

  const out = [];
  for (let i = 0; i < coords.length; i++) {
    if (keep[i]) out.push(coords[i]);
  }
  return out;
}

function dedupeLine(coords, factor) {
  const out = [];
  for (const c of coords) {
    const qc = quantizeCoord(c, factor);
    const prev = out[out.length - 1];
    if (!prev || prev[0] !== qc[0] || prev[1] !== qc[1]) {
      out.push(qc);
    }
  }
  return out;
}

function cleanLineCoords(coords, decimals, tolerance) {
  const baseFactor = 10 ** decimals;
  let quantized = dedupeLine(coords, baseFactor);
  if (quantized.length < 2 && coords.length >= 2) {
    for (let extra = 1; extra <= 3 && quantized.length < 2; extra++) {
      quantized = dedupeLine(coords, 10 ** (decimals + extra));
    }
  }
  if (quantized.length < 2) return null;
  const simplified = simplifyPolylineDP(quantized, tolerance);
  return simplified.length >= 2 ? simplified : quantized;
}

function dedupeClosedRing(ring, factor) {
  const cleaned = [];
  for (const c of ring) {
    const qc = quantizeCoord(c, factor);
    const prev = cleaned[cleaned.length - 1];
    if (!prev || prev[0] !== qc[0] || prev[1] !== qc[1]) {
      cleaned.push(qc);
    }
  }
  if (cleaned.length < 3) return null;
  const first = cleaned[0];
  const last = cleaned[cleaned.length - 1];
  if (first[0] !== last[0] || first[1] !== last[1]) {
    cleaned.push([first[0], first[1]]);
  }
  return cleaned.length >= 4 ? cleaned : null;
}

function cleanRingCoords(ring, decimals, tolerance) {
  let quantized = dedupeClosedRing(ring, 10 ** decimals);
  if (!quantized && ring.length >= 4) {
    // Preserve tiny sovereign states & island hubs (e.g. SG, HK, BH, MT, MC) by increasing precision
    for (let extra = 1; extra <= 3 && !quantized; extra++) {
      quantized = dedupeClosedRing(ring, 10 ** (decimals + extra));
    }
  }
  if (!quantized) return null;
  if (tolerance <= 0 || quantized.length <= 4) return quantized;

  // Split closed ring at vertex farthest from quantized[0] to avoid pinching the seam
  const origin = quantized[0];
  let splitIdx = 1;
  let maxDistSq = -1;
  for (let i = 1; i < quantized.length - 1; i++) {
    const dx = quantized[i][0] - origin[0];
    const dy = quantized[i][1] - origin[1];
    const dSq = dx * dx + dy * dy;
    if (dSq > maxDistSq) {
      maxDistSq = dSq;
      splitIdx = i;
    }
  }

  const firstHalf = simplifyPolylineDP(quantized.slice(0, splitIdx + 1), tolerance);
  const secondHalf = simplifyPolylineDP(quantized.slice(splitIdx), tolerance);
  const merged = [...firstHalf.slice(0, -1), ...secondHalf];

  // Ensure valid closed ring with >= 4 vertices; otherwise keep quantized vertices intact
  const simplified = [];
  for (const pt of merged) {
    const prev = simplified[simplified.length - 1];
    if (!prev || prev[0] !== pt[0] || prev[1] !== pt[1]) {
      simplified.push(pt);
    }
  }
  if (simplified.length >= 3) {
    const first = simplified[0];
    const last = simplified[simplified.length - 1];
    if (first[0] !== last[0] || first[1] !== last[1]) {
      simplified.push([first[0], first[1]]);
    }
  }
  return simplified.length >= 4 ? simplified : quantized;
}

function quantizeGeometry(geom, decimals, tolerance) {
  if (!geom) return null;
  const factor = 10 ** decimals;
  if (geom.type === 'Point') {
    return { type: 'Point', coordinates: quantizeCoord(geom.coordinates, factor) };
  }
  if (geom.type === 'LineString') {
    const line = cleanLineCoords(geom.coordinates, decimals, tolerance);
    return line ? { type: 'LineString', coordinates: line } : null;
  }
  if (geom.type === 'MultiLineString') {
    const lines = geom.coordinates.map((l) => cleanLineCoords(l, decimals, tolerance)).filter(Boolean);
    if (lines.length === 0) return null;
    return lines.length === 1
      ? { type: 'LineString', coordinates: lines[0] }
      : { type: 'MultiLineString', coordinates: lines };
  }
  if (geom.type === 'Polygon') {
    const outer = cleanRingCoords(geom.coordinates[0], decimals, tolerance);
    if (!outer) return null;
    const holes = geom.coordinates.slice(1).map((r) => cleanRingCoords(r, decimals, tolerance)).filter(Boolean);
    return { type: 'Polygon', coordinates: [outer, ...holes] };
  }
  if (geom.type === 'MultiPolygon') {
    const polys = [];
    for (const poly of geom.coordinates) {
      const outer = cleanRingCoords(poly[0], decimals, tolerance);
      if (!outer) continue;
      const holes = poly.slice(1).map((r) => cleanRingCoords(r, decimals, tolerance)).filter(Boolean);
      polys.push([outer, ...holes]);
    }
    if (polys.length === 0) return null;
    return polys.length === 1
      ? { type: 'Polygon', coordinates: polys[0] }
      : { type: 'MultiPolygon', coordinates: polys };
  }
  return null;
}

function resolveIso2CountryCode(props) {
  const candidates = [props.ISO_A2_EH, props.ISO_A2, props.WB_A2, props.ADM0_A3_IS];
  for (const raw of candidates) {
    const code = String(raw || '').trim().toUpperCase();
    if (/^[A-Z]{2}$/.test(code) && code !== '-99') return code;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const { refresh, outFile, decimals, tolerance } = parseArgs(process.argv.slice(2));
  const factor = 10 ** decimals;

  console.log('1. Fetching / reading cached Natural Earth 1:50m cultural datasets...');
  const [countriesZip, bordersZip] = await Promise.all([
    fetchCachedZip('ne_50m_admin_0_countries.zip', SOURCES.countries, refresh),
    fetchCachedZip('ne_50m_admin_0_boundary_lines_land.zip', SOURCES.borders, refresh),
  ]);

  const countryEntries = extractZipEntries(countriesZip);
  const borderEntries = extractZipEntries(bordersZip);

  const cShpBuf = countryEntries.get('ne_50m_admin_0_countries.shp');
  const cDbfBuf = countryEntries.get('ne_50m_admin_0_countries.dbf');
  if (!cShpBuf || !cDbfBuf) throw new Error('Missing .shp or .dbf in ne_50m_admin_0_countries.zip');

  const countryRecords = readDbfRecords(cDbfBuf);
  const countryGeoms = readShpGeometries(cShpBuf);

  const features = [];
  let countryCount = 0;
  let labelCount = 0;

  for (let i = 0; i < Math.min(countryRecords.length, countryGeoms.length); i++) {
    const rec = countryRecords[i];
    const iso2 = resolveIso2CountryCode(rec);
    const qGeom = quantizeGeometry(countryGeoms[i], decimals, tolerance);
    const nameEn = String(rec.NAME_EN || rec.NAME || rec.ADMIN || iso2 || '').trim();
    const nameZh = String(rec.NAME_ZH || rec.NAME_ZHT || nameEn).trim();

    if (qGeom) {
      features.push({
        type: 'Feature',
        properties: {
          featureKind: 'country',
          country: iso2 || String(rec.ADM0_A3 || '').trim().toUpperCase() || null,
          countryCode: iso2,
          nameEn,
          nameZh,
          colorGroup: iso2 ? iso2.charCodeAt(0) % 6 : i % 6,
        },
        geometry: qGeom,
      });
      countryCount++;
    }

    if (typeof rec.LABEL_X === 'number' && typeof rec.LABEL_Y === 'number') {
      const lx = Math.round(rec.LABEL_X * factor) / factor;
      const ly = Math.round(rec.LABEL_Y * factor) / factor;
      if (lx >= -180 && lx <= 180 && ly >= -85 && ly <= 85 && nameEn) {
        features.push({
          type: 'Feature',
          properties: {
            featureKind: 'country_label',
            country: iso2,
            countryCode: iso2,
            nameEn,
            nameZh,
            labelRank: typeof rec.LABELRANK === 'number' ? rec.LABELRANK : 5,
          },
          geometry: {
            type: 'Point',
            coordinates: [Object.is(lx, -0) ? 0 : lx, Object.is(ly, -0) ? 0 : ly],
          },
        });
        labelCount++;
      }
    }
  }

  let borderCount = 0;
  const bShpBuf = borderEntries.get('ne_50m_admin_0_boundary_lines_land.shp');
  const bDbfBuf = borderEntries.get('ne_50m_admin_0_boundary_lines_land.dbf');
  if (bShpBuf) {
    const bRecords = bDbfBuf ? readDbfRecords(bDbfBuf) : [];
    const bGeoms = readShpGeometries(bShpBuf);
    for (let i = 0; i < bGeoms.length; i++) {
      const qGeom = quantizeGeometry(bGeoms[i], decimals, tolerance);
      if (!qGeom) continue;
      const bRec = bRecords[i] || {};
      features.push({
        type: 'Feature',
        properties: {
          featureKind: 'border',
          borderFeatureCla: String(bRec.FEATURECLA || 'International boundary').trim(),
        },
        geometry: qGeom,
      });
      borderCount++;
    }
  }

  const geojson = {
    type: 'FeatureCollection',
    name: 'world-basemap-offline-v1',
    properties: {
      source: 'Natural Earth 1:50m Cultural Vectors (Public Domain)',
      quantizationDecimals: decimals,
      simplificationToleranceDeg: tolerance,
      countryMatchField: 'country (ISO 3166-1 alpha-2)',
    },
    features,
  };

  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  const serialized = JSON.stringify(geojson);
  fs.writeFileSync(outFile, serialized, 'utf8');

  const sizeKb = (Buffer.byteLength(serialized, 'utf8') / 1024).toFixed(1);
  console.log(
    `Wrote ${path.relative(REPO_ROOT, outFile)} (${sizeKb} KB): ${countryCount} country polygons, ${borderCount} border lines, ${labelCount} label anchors.`,
  );
}

main().catch((err) => {
  console.error('\n[ERROR] Failed to generate basemap GeoJSON:', err);
  process.exit(1);
});