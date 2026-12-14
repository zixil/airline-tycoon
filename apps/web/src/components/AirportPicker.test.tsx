// @vitest-environment jsdom
import { asAirportId } from '@airline-tycoon/shared';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWebI18n } from '../i18n/index.js';
import { AirportPicker } from './AirportPicker.js';
import * as airportSearchMod from './airportSearch.js';
import {
  getAirportByIdMap,
  isAirportOperationalForBase,
  searchAirports,
  type SearchableAirportRecord,
} from './airportSearch.js';

afterEach(() => {
  cleanup();
});

const SAMPLE_AIRPORTS: readonly SearchableAirportRecord[] = [
  {
    id: asAirportId('APT_PEK'),
    iataCode: 'PEK',
    icaoCode: 'ZBAA',
    name: 'Beijing Capital International',
    localizedNames: { 'zh-CN': '北京首都国际机场' },
    city: 'Beijing',
    country: 'CN',
    region: 'APAC',
    movementsPerHour: 110,
    movementsPer15Minutes: 30,
    populationCatchment: 21_000_000,
    runwayCount: 3,
    longestRunwayMeters: 3800,
    utcOffsetMinutes: 480,
  },
  {
    id: asAirportId('APT_JFK'),
    iataCode: 'JFK',
    icaoCode: 'KJFK',
    name: 'John F. Kennedy International',
    localizedNames: { 'zh-CN': '纽约肯尼迪国际机场' },
    city: 'New York',
    country: 'US',
    region: 'NA',
    movementsPerHour: 100,
    movementsPer15Minutes: 28,
    populationCatchment: 19_000_000,
    runwayCount: 4,
    longestRunwayMeters: 4423,
    utcOffsetMinutes: -300,
  },
  {
    id: asAirportId('APT_LHR'),
    iataCode: 'LHR',
    icaoCode: 'EGLL',
    name: 'London Heathrow',
    localizedNames: { 'zh-CN': '伦敦希思罗机场' },
    city: 'London',
    country: 'GB',
    region: 'EU',
    movementsPerHour: 95,
    movementsPer15Minutes: 25,
    populationCatchment: 14_000_000,
    runwayCount: 2,
    longestRunwayMeters: 3902,
    utcOffsetMinutes: 0,
  },
  {
    id: asAirportId('APT_ZER'),
    iataCode: 'ZER',
    icaoCode: 'KZER',
    name: 'Zero Capacity Strip',
    city: 'Nowhere',
    country: 'US',
    region: 'NA',
    movementsPerHour: 0,
    movementsPer15Minutes: 0,
    populationCatchment: 10_000,
    runwayCount: 0,
    longestRunwayMeters: 900,
    utcOffsetMinutes: -300,
  },
];

function buildLargeCatalog(count: number): readonly SearchableAirportRecord[] {
  const list: SearchableAirportRecord[] = [...SAMPLE_AIRPORTS];
  for (let i = 0; i < count; i += 1) {
    const code = `${String.fromCharCode(65 + (i % 26))}${String.fromCharCode(65 + (Math.floor(i / 26) % 26))}${String(i % 10)}`;
    list.push({
      id: asAirportId(`APT_GEN_${String(i)}`),
      iataCode: code,
      icaoCode: `K${code}`,
      name: `Regional Field ${String(i)}`,
      city: `City ${String(i)}`,
      country: 'US',
      region: 'NA',
      movementsPerHour: 15,
      movementsPer15Minutes: 5,
      populationCatchment: 100_000,
      runwayCount: 1,
      longestRunwayMeters: 2200,
      utcOffsetMinutes: -300,
    });
  }
  return list;
}

describe('AirportPicker & airportSearch', () => {
  it('supports ranked search by IATA, ICAO, localized airport name, ISO code, and localized country name', () => {
    const byIcao = searchAirports(SAMPLE_AIRPORTS, { query: 'EGLL', locale: 'en' });
    expect(byIcao.items[0]?.id).toBe('APT_LHR');

    const byZhName = searchAirports(SAMPLE_AIRPORTS, { query: '首都', locale: 'zh-CN' });
    expect(byZhName.items[0]?.id).toBe('APT_PEK');

    const byZhCountry = searchAirports(SAMPLE_AIRPORTS, { query: '中国', locale: 'zh-CN' });
    expect(byZhCountry.items[0]?.id).toBe('APT_PEK');

    const byIso = searchAirports(SAMPLE_AIRPORTS, { query: 'GB', locale: 'en' });
    expect(byIso.items[0]?.id).toBe('APT_LHR');
  });

  it('supports keyboard navigation, IME isComposing / keyCode 229 guards, quick sections, eligibility reasons, and map-pick trigger', async () => {
    const i18n = await createWebI18n('en', { bindReact: true });
    const onChange = vi.fn();
    const onPickOnMap = vi.fn();

    render(
      <I18nextProvider i18n={i18n}>
        <AirportPicker
          testId="test-airport-picker"
          ariaLabel="Select airport"
          airports={SAMPLE_AIRPORTS}
          value="APT_JFK"
          locale="en"
          ownedBaseIds={['APT_JFK']}
          plannedBaseIds={['APT_LHR']}
          recentAirportIds={['APT_PEK']}
          evaluateEligibility={(ap) =>
            isAirportOperationalForBase(ap)
              ? { eligible: true }
              : {
                  eligible: false,
                  badgeLabel: 'No Slots',
                  badgeTone: 'danger',
                  reason: 'Airport has zero operational runway or slot capacity.',
                }
          }
          onChange={onChange}
          onPickOnMap={onPickOnMap}
        />
      </I18nextProvider>,
    );

    const input = screen.getByTestId<HTMLInputElement>('test-airport-picker');
    expect(input.getAttribute('role')).toBe('combobox');
    expect(input.getAttribute('aria-expanded')).toBe('false');

    // Open dropdown with focus and verify quick-choice sections + ineligible reason
    fireEvent.focus(input);
    expect(input.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByTestId('test-airport-picker-listbox')).toBeTruthy();
    expect(screen.getByTestId('test-airport-picker-option-reason-APT_ZER').textContent).toContain(
      'zero operational runway',
    );

    // Clicking ineligible airport must not invoke onChange
    fireEvent.mouseDown(screen.getByTestId('test-airport-picker-option-APT_ZER'));
    expect(onChange).not.toHaveBeenCalled();

    // IME composition guards: keyCode 229 and isComposing must NOT select or close
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 });
    expect(onChange).not.toHaveBeenCalled();
    expect(input.getAttribute('aria-expanded')).toBe('true');

    fireEvent.compositionStart(input);
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(input.getAttribute('aria-expanded')).toBe('true');
    fireEvent.compositionEnd(input, { target: { value: 'PEK' } });

    // Non-composing Enter selects the top ranked match (PEK)
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledWith('APT_PEK');
    expect(input.getAttribute('aria-expanded')).toBe('false');

    // Keyboard navigation: ArrowDown opens, ArrowDown moves highlight, Escape closes cleanly
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(input.getAttribute('aria-expanded')).toBe('true');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledWith('APT_LHR');

    // Pick on Map button fires callback
    fireEvent.click(screen.getByTestId('test-airport-picker-map-pick-btn'));
    expect(onPickOnMap).toHaveBeenCalledTimes(1);
  });

  it('caps rendered DOM options for large catalogs instead of rendering all rows', async () => {
    const i18n = await createWebI18n('en', { bindReact: true });
    const largeCatalog = buildLargeCatalog(250);

    render(
      <I18nextProvider i18n={i18n}>
        <AirportPicker
          testId="capped-picker"
          airports={largeCatalog}
          value="APT_JFK"
          locale="en"
          maxResults={25}
          onChange={vi.fn()}
        />
      </I18nextProvider>,
    );

    const input = screen.getByTestId('capped-picker');
    fireEvent.focus(input);

    const options = screen.getAllByRole('option');
    expect(options.length).toBeLessThanOrEqual(25);
    expect(screen.getByTestId('capped-picker-truncated-hint')).toBeTruthy();
  });

  it('P0-3.2: skips searchAirports while closed, shares WeakMap byId map, and evaluates isEligible at most once per airport', async () => {
    const i18n = await createWebI18n('en', { bindReact: true });
    const largeCatalog = buildLargeCatalog(250);

    // WeakMap byId lookup returns the exact same Map instance for the same catalog array reference
    const mapA = getAirportByIdMap(largeCatalog);
    const mapB = getAirportByIdMap(largeCatalog);
    expect(mapA).toBe(mapB);
    expect(mapA.get('APT_JFK')?.iataCode).toBe('JFK');

    // Empty-query and non-empty-query searchAirports never evaluate isEligible inside a sort comparator
    const emptyQueryEligibleSpy = vi.fn((ap: SearchableAirportRecord) => ap.id === 'APT_JFK');
    const emptyRes = searchAirports(largeCatalog, {
      query: '',
      locale: 'en',
      limit: 20,
      isEligible: emptyQueryEligibleSpy,
    });
    expect(emptyRes.items[0]?.id).toBe('APT_JFK');
    expect(emptyQueryEligibleSpy.mock.calls.length).toBeLessThanOrEqual(largeCatalog.length);

    const matchQueryEligibleSpy = vi.fn((ap: SearchableAirportRecord) => ap.id === 'APT_LHR');
    const matchRes = searchAirports(largeCatalog, {
      query: 'EGLL',
      locale: 'en',
      limit: 20,
      isEligible: matchQueryEligibleSpy,
    });
    expect(matchRes.items.length).toBe(1);
    expect(matchRes.items[0]?.id).toBe('APT_LHR');
    expect(matchQueryEligibleSpy).toHaveBeenCalledTimes(1);

    // Mounting and re-rendering closed AirportPicker MUST NOT invoke searchAirports
    const searchSpy = vi.spyOn(airportSearchMod, 'searchAirports');
    try {
      const { rerender } = render(
        <I18nextProvider i18n={i18n}>
          <AirportPicker
            testId="closed-picker"
            airports={largeCatalog}
            value="APT_JFK"
            locale="en"
            onChange={vi.fn()}
          />
        </I18nextProvider>,
      );

      expect(searchSpy).not.toHaveBeenCalled();

      // Re-rendering while still closed (even with omitted default array props) still skips searchAirports
      rerender(
        <I18nextProvider i18n={i18n}>
          <AirportPicker
            testId="closed-picker"
            airports={largeCatalog}
            value="APT_LHR"
            locale="en"
            onChange={vi.fn()}
          />
        </I18nextProvider>,
      );
      expect(searchSpy).not.toHaveBeenCalled();

      // Pressing ArrowDown while closed opens dropdown, highlights index 0, and invokes searchAirports
      const input = screen.getByTestId('closed-picker');
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      expect(input.getAttribute('aria-expanded')).toBe('true');
      expect(input.getAttribute('aria-activedescendant')).toMatch(/-opt-0$/);
      expect(searchSpy).toHaveBeenCalledTimes(1);
    } finally {
      searchSpy.mockRestore();
    }
  });
});
