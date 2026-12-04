import { asMoneyCents, asSimMinute, asUtcOffsetMinutes } from '@airline-tycoon/shared';
import { useTranslation } from 'react-i18next';
import { formatAirportLocalTime, formatUsdCents } from './i18n/format.js';
import { SUPPORTED_LOCALES, type SupportedLocale } from './i18n/index.js';

export function App() {
  const { t, i18n } = useTranslation(['common', 'glossary']);
  const currentLocale: SupportedLocale = i18n.language === 'zh-CN' ? 'zh-CN' : 'en';

  const sampleCapital = formatUsdCents(asMoneyCents(10_000_000_000), currentLocale);
  const sampleClock = formatAirportLocalTime(
    asSimMinute(1380),
    asUtcOffsetMinutes(480),
    currentLocale,
  );

  const handleLanguageChange = (nextLocale: SupportedLocale) => {
    void i18n.changeLanguage(nextLocale);
  };

  return (
    <main>
      <header>
        <h1>{t('common:appTitle')}</h1>
        <p>{t('common:subtitle')}</p>
        <label htmlFor="language-select">{t('common:languageSelectorLabel')}</label>
        <select
          id="language-select"
          aria-label={t('common:languageSelectorLabel')}
          value={currentLocale}
          onChange={(event) => {
            const value = event.target.value as SupportedLocale;
            handleLanguageChange(value);
          }}
        >
          {SUPPORTED_LOCALES.map((locale) => (
            <option key={locale} value={locale}>
              {t(`common:languages.${locale}`)}
            </option>
          ))}
        </select>
      </header>
      <section>
        <p>{t('common:finance.currencyNotice')}</p>
        <p>{t('common:finance.cashSample', { amount: sampleCapital })}</p>
        <p>{t('common:time.fixedStandardTimeBadge')}</p>
        <p>{t('common:time.localClockSample', { iata: 'SHN', formatted: sampleClock.formatted })}</p>
        <p>{t('common:forecast.estimateDisclaimer')}</p>
      </section>
    </main>
  );
}
