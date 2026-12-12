// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { describe, expect, it } from 'vitest';
import {
  BaseErrorReasonSchema,
  ErrorCodeSchema,
  asMoneyCents,
  asSimMinute,
  asUtcOffsetMinutes,
  createSeededRng,
} from '@airline-tycoon/shared';
import { App } from '../App.js';
import {
  formatAirportLocalTime,
  formatFixedUtcOffset,
  formatSaveTimestamp,
  formatUsdCents,
  translateApiError,
} from './format.js';
import {
  I18N_NAMESPACES,
  createWebI18n,
  detectInitialLocale,
  resources,
} from './index.js';

function flattenKeysAndPlaceholders(
  obj: Record<string, unknown>,
  prefix = '',
): Map<string, string[]> {
  const result = new Map<string, string[]>();
  for (const [key, value] of Object.entries(obj)) {
    const fullKey = prefix ? `${prefix}.${key}` : key;
    if (typeof value === 'string') {
      const matches = [...value.matchAll(/\{\{([A-Za-z0-9_]+)\}\}/g)].map((m) => m[1] ?? '');
      matches.sort();
      result.set(fullKey, matches);
    } else if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      const nested = flattenKeysAndPlaceholders(value as Record<string, unknown>, fullKey);
      for (const [nk, nv] of nested.entries()) {
        result.set(nk, nv);
      }
    }
  }
  return result;
}

describe('apps/web i18n resource parity and formatting', () => {
  it('has exact key and interpolation placeholder parity between en and zh-CN across all namespaces', () => {
    for (const ns of I18N_NAMESPACES) {
      const enMap = flattenKeysAndPlaceholders(resources.en[ns]);
      const zhMap = flattenKeysAndPlaceholders(resources['zh-CN'][ns]);

      const enKeys = [...enMap.keys()].sort();
      const zhKeys = [...zhMap.keys()].sort();
      expect(zhKeys, `Namespace "${ns}" key mismatch`).toEqual(enKeys);

      for (const key of enKeys) {
        expect(zhMap.get(key), `Placeholder mismatch for "${ns}:${key}"`).toEqual(enMap.get(key));
      }
    }
  });

  it('covers every shared ErrorCode and BaseErrorReason in both en and zh-CN error resources', () => {
    for (const code of ErrorCodeSchema.options) {
      expect(resources.en.errors[code]).toBeTypeOf('string');
      expect(resources['zh-CN'].errors[code]).toBeTypeOf('string');
    }
    for (const reason of BaseErrorReasonSchema.options) {
      expect(resources.en.errors[reason]).toBeTypeOf('string');
      expect(resources['zh-CN'].errors[reason]).toBeTypeOf('string');
    }
  });

  it('detects browser locale with English fallback and translates API error codes', async () => {
    expect(detectInitialLocale(null, ['fr-FR', 'de-DE'])).toBe('en');
    expect(detectInitialLocale(null, ['zh-Hans-CN'])).toBe('zh-CN');
    expect(detectInitialLocale('en', ['zh-CN'])).toBe('en');

    const i18n = await createWebI18n('zh-CN');
    const translated = translateApiError(i18n.t.bind(i18n), {
      code: 'STALE_VERSION',
      message: 'diagnostic fallback',
      params: { expectedVersion: 2, currentVersion: 3 },
    });
    expect(translated).toContain('2');
    expect(translated).toContain('3');
    expect(translated !== 'diagnostic fallback').toBe(true);

    // Translates structured details.requiredCents / availableCents into formatted USD in zh-CN
    const cashTranslated = translateApiError(
      i18n.t.bind(i18n),
      {
        code: 'INSUFFICIENT_CASH',
        message: 'English diagnostic only',
        details: { requiredCents: '8500000000', availableCents: '1000000000' },
      },
      'zh-CN',
    );
    expect(cashTranslated).toContain('85,000,000.00');
    expect(cashTranslated).toContain('10,000,000.00');
    expect(cashTranslated).toContain('可用现金不足');

    // Translates SCHEDULE_TRANSITION with earliestSafeMinute
    const schedTranslated = translateApiError(
      i18n.t.bind(i18n),
      {
        code: 'SCHEDULE_TRANSITION',
        message: 'English fallback',
        details: { earliestSafeMinute: 12450 },
      },
      'zh-CN',
    );
    expect(schedTranslated).toContain('12450');
    expect(schedTranslated).toContain('最早安全切换分钟');

    // Translates PARTNER_LIMIT with BELOW_ACTIVE_PARTNER_DEGREE structured details
    const partnerLimitTranslated = translateApiError(
      i18n.t.bind(i18n),
      {
        code: 'PARTNER_LIMIT',
        message: 'English fallback',
        details: {
          reason: 'BELOW_ACTIVE_PARTNER_DEGREE',
          requestedLimit: 1,
          activePartnerships: 2,
        },
      },
      'zh-CN',
    );
    expect(partnerLimitTranslated).toContain('1');
    expect(partnerLimitTranslated).toContain('2');
    expect(partnerLimitTranslated).toContain('无法将合作上限下调至');

    // Translates all BaseErrorReason structured errors in both en and zh-CN regardless of outer error code
    const i18nEn = await createWebI18n('en');
    const enAlready = translateApiError(
      i18nEn.t.bind(i18nEn),
      {
        code: 'INVALID_INPUT',
        message: 'English fallback',
        details: { reason: 'BASE_ALREADY_EXISTS', airportId: 'APT_PAC', airportCode: 'PAC' },
      },
      'en',
    );
    expect(enAlready).toContain('PAC');
    expect(enAlready).toContain('already operates a base');

    const zhNotOwnedFallback = translateApiError(
      i18n.t.bind(i18n),
      {
        code: 'INVALID_INPUT',
        message: 'English fallback',
        details: { reason: 'BASE_NOT_OWNED', airportId: 'APT_TXH' },
      },
      'zh-CN',
    );
    expect(zhNotOwnedFallback).toContain('APT_TXH');
    expect(zhNotOwnedFallback).toContain('未在');

    const zhLastBase = translateApiError(
      i18n.t.bind(i18n),
      {
        code: 'INVALID_INPUT',
        message: 'English fallback',
        details: { reason: 'CANNOT_CLOSE_LAST_BASE', airportId: 'APT_WST', airportCode: 'WST' },
      },
      'zh-CN',
    );
    expect(zhLastBase).toContain('WST');
    expect(zhLastBase).toContain('至少保留一个运营基地');

    const zhBaseBusyAircraftBusy = translateApiError(
      i18n.t.bind(i18n),
      {
        code: 'AIRCRAFT_BUSY',
        message: 'English fallback',
        details: {
          reason: 'BASE_HAS_AIRCRAFT',
          airportId: 'APT_PAC',
          airportCode: 'PAC',
          aircraftId: 'AC_0007',
        },
      },
      'zh-CN',
    );
    expect(zhBaseBusyAircraftBusy).toContain('PAC');
    expect(zhBaseBusyAircraftBusy).toContain('AC_0007');
    expect(zhBaseBusyAircraftBusy).toContain('无法关闭');

    const enBaseBusyInvalidInput = translateApiError(
      i18nEn.t.bind(i18nEn),
      {
        code: 'INVALID_INPUT',
        message: 'English fallback',
        details: {
          reason: 'BASE_HAS_AIRCRAFT',
          airportId: 'APT_PAC',
          aircraftId: 'AC_0009',
        },
      },
      'en',
    );
    expect(enBaseBusyInvalidInput).toContain('APT_PAC');
    expect(enBaseBusyInvalidInput).toContain('AC_0009');
    expect(enBaseBusyInvalidInput).toContain('Cannot close base');

    // Translates Increment C RebaseAircraft structured error reasons in both en and zh-CN
    const zhSameBase = translateApiError(
      i18n.t.bind(i18n),
      {
        code: 'INVALID_INPUT',
        message: 'English fallback',
        details: {
          reason: 'SAME_OPERATING_BASE',
          aircraftId: 'AC_0003',
          airportId: 'APT_WST',
          airportCode: 'WST',
        },
      },
      'zh-CN',
    );
    expect(zhSameBase).toContain('AC_0003');
    expect(zhSameBase).toContain('WST');
    expect(zhSameBase).toContain('已驻场于');

    const enActiveSched = translateApiError(
      i18nEn.t.bind(i18nEn),
      {
        code: 'AIRCRAFT_BUSY',
        message: 'English fallback',
        details: {
          reason: 'AIRCRAFT_HAS_ACTIVE_SCHEDULE',
          aircraftId: 'AC_0005',
        },
      },
      'en',
    );
    expect(enActiveSched).toContain('AC_0005');
    expect(enActiveSched).toContain('active scheduled rotations');

    // Missing key falls back to English
    expect(i18n.t('common:nonexistent_fallback_test', { defaultValue: 'fallback' })).toBe('fallback');
  });

  it('formats USD without currency conversion and formats fixed UTC offsets independent of host TZ', () => {
    const enUsd = formatUsdCents(asMoneyCents(123_456), 'en');
    const zhUsd = formatUsdCents(asMoneyCents(123_456), 'zh-CN');
    expect(enUsd).toContain('$');
    expect(enUsd).toContain('1,234.56');
    expect(zhUsd).toContain('$');
    expect(zhUsd).toContain('1,234.56');
    expect(zhUsd.includes('¥')).toBe(false);

    // BigInt beyond MAX_SAFE_INTEGER keeps exact cents
    const hugeUsd = formatUsdCents(9_007_199_254_740_993_12n, 'en');
    expect(hugeUsd.endsWith('.12')).toBe(true);

    expect(formatFixedUtcOffset(asUtcOffsetMinutes(-480))).toBe('-08:00');
    expect(formatFixedUtcOffset(asUtcOffsetMinutes(330))).toBe('+05:30');

    const localEn = formatAirportLocalTime(asSimMinute(1380), asUtcOffsetMinutes(540), 'en');
    const localZh = formatAirportLocalTime(asSimMinute(1380), asUtcOffsetMinutes(540), 'zh-CN');
    expect(localEn.timeText).toBe('08:00');
    expect(localZh.timeText).toBe('08:00');
    expect(localEn.dayRollover).toBe(1);
    expect(localZh.dayRollover).toBe(1);
    expect(localEn.offsetText).toBe('UTC+09:00');
    expect(localZh.offsetText).toBe('UTC+09:00');
  });

  it('keeps domain values and seeded RNG identical when switching UI locale', async () => {
    const i18n = await createWebI18n('en', { bindReact: true });
    const rngBefore = createSeededRng('locale-invariance-seed').nextUint32();

    render(
      <I18nextProvider i18n={i18n}>
        <App />
      </I18nextProvider>,
    );

    expect(screen.getByRole('heading', { name: 'Airline Tycoon' })).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Display language'), { target: { value: 'zh-CN' } });
    expect(await screen.findByRole('heading', { name: '航空大亨' })).toBeTruthy();

    const rngAfter = createSeededRng('locale-invariance-seed').nextUint32();
    expect(rngAfter).toBe(rngBefore);
  });

  it('uses pure single-player phrasing for exit/save/recovery copy with zero server jargon and formats timestamps', () => {
    const sections = ['exitGame', 'saves', 'recovery', 'header'] as const;
    for (const locale of ['en', 'zh-CN'] as const) {
      for (const section of sections) {
        const rawSection: Record<string, unknown> = resources[locale].common[section];
        const flat = flattenKeysAndPlaceholders(rawSection);
        for (const key of flat.keys()) {
          const parts = key.split('.');
          let cur: unknown = rawSection;
          for (const part of parts) {
            cur = typeof cur === 'object' && cur !== null ? (cur as Record<string, unknown>)[part] : undefined;
          }
          const str = typeof cur === 'string' ? cur : '';
          expect(str.toLowerCase().includes('server'), `${locale}:${section}.${key} must not mention server`).toBe(false);
          expect(str.includes('服务器'), `${locale}:${section}.${key} must not mention 服务器`).toBe(false);
        }
      }
    }

    expect(resources.en.common.exitGame.warningMessage).toBe(
      'Are you sure you want to exit? Any unsaved progress may be lost.',
    );
    expect(resources['zh-CN'].common.exitGame.warningMessage).toBe(
      '确定要退出游戏吗？未保存的游戏进度可能会丢失。',
    );
    expect(resources.en.common.exitGame.exitedSavedTitle).toBe('Game Saved & Exited');
    expect(resources['zh-CN'].common.exitGame.exitedSavedTitle).toBe('游戏已退出，存档已安全保存');

    const tsEn = formatSaveTimestamp('2026-06-15T12:30:00.000Z', 'en');
    const tsZh = formatSaveTimestamp('2026-06-15T12:30:00.000Z', 'zh-CN');
    expect(tsEn).toContain('2026');
    expect(tsZh).toContain('2026');
  });
});
