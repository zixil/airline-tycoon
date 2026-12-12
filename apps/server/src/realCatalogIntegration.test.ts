import { describe, expect, it } from 'vitest';
import {
  getAiCandidateAircraftShortlist,
} from '@airline-tycoon/ai';
import {
  loadCatalogFixture,
  resolveMvp100CatalogFixturePath,
  resolveRealIata5000CatalogFixturePath,
} from '@airline-tycoon/database';
import { createCatalogIndex } from '@airline-tycoon/simulation';

describe('Real 144-aircraft / 3,436-airport catalog integration', () => {
  it('pre-indexes a deterministic 10-12 in-production Pareto shortlist on catalog-real-iata-5000-v1.json while keeping MVP-100 intact', () => {
    const mvp = loadCatalogFixture(resolveMvp100CatalogFixturePath());
    const mvpIdx = createCatalogIndex(mvp.bundle);
    expect(getAiCandidateAircraftShortlist(mvpIdx)).toHaveLength(10);

    const real = loadCatalogFixture(resolveRealIata5000CatalogFixturePath());
    expect(real.bundle.airports.length).toBe(3_436);
    expect(real.bundle.aircraftTypes.length).toBe(144);

    const realIdx = createCatalogIndex(real.bundle);
    const shortlist = getAiCandidateAircraftShortlist(realIdx);
    expect(shortlist.length).toBeGreaterThanOrEqual(10);
    expect(shortlist.length).toBeLessThanOrEqual(12);
    expect(shortlist.every((ac) => ac.inProduction === true)).toBe(true);
    expect(shortlist.some((a) => a.economySeats <= 85)).toBe(true);
    expect(shortlist.some((a) => a.economySeats >= 120 && a.economySeats <= 240)).toBe(true);
    expect(shortlist.some((a) => a.economySeats >= 241)).toBe(true);
  });
});
