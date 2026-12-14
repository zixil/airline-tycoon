import { asUtcOffsetMinutes } from '@airline-tycoon/shared';
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react';
import { useTranslation } from 'react-i18next';
import { shouldIgnoreShortcutEvent } from '../hooks/useKeyboardShortcuts.js';
import { formatFixedUtcOffset } from '../i18n/format.js';
import type { SupportedLocale } from '../i18n/index.js';
import {
  getAirportByIdMap,
  resolveLocalizedCountryName,
  resolveSearchAirportName,
  searchAirports,
  type SearchableAirportRecord,
} from './airportSearch.js';

export interface AirportEligibilityResult {
  readonly eligible: boolean;
  readonly reason?: string;
  readonly badgeLabel?: string;
  readonly badgeTone?: 'success' | 'info' | 'warning' | 'danger' | 'neutral';
}

export interface AirportPickerAllOption {
  readonly value: string;
  readonly label: string;
}

export interface AirportPickerProps<T extends SearchableAirportRecord = SearchableAirportRecord> {
  readonly id?: string;
  readonly testId: string;
  readonly ariaLabel?: string;
  readonly airports: readonly T[];
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly locale: SupportedLocale;
  readonly disabled?: boolean;
  readonly compact?: boolean;
  readonly placeholder?: string;
  readonly ownedBaseIds?: readonly string[];
  readonly plannedBaseIds?: readonly string[];
  readonly recentAirportIds?: readonly string[];
  readonly allowAllOption?: AirportPickerAllOption;
  /** Optional explicit eligibility evaluator (infeasible airports remain inspectable with reasons). */
  readonly evaluateEligibility?: ((airport: T) => AirportEligibilityResult) | undefined;
  /** Optional zero-allocation boolean fast-path used for ranking; falls back to evaluateEligibility. */
  readonly isAirportEligible?: ((airport: T) => boolean) | undefined;
  /** When true, ineligible airports can still be clicked (e.g. for read-only inspection or server validation). */
  readonly allowSelectIneligible?: boolean;
  /** Optional capped result count per view (default 40; never renders unfiltered 3,000+ lists). */
  readonly maxResults?: number;
  /** Optional Pick-on-Map trigger handler; renders an inline map-pick button when provided. */
  readonly onPickOnMap?: (() => void) | undefined;
  readonly mapPickDisabled?: boolean | undefined;
  readonly mapPickButtonLabel?: string | undefined;
  readonly className?: string | undefined;
}

type FlatPickerItem<T extends SearchableAirportRecord> =
  | {
      readonly kind: 'all';
      readonly key: string;
      readonly value: string;
      readonly label: string;
      readonly eligible: true;
      readonly section: 'all';
    }
  | {
      readonly kind: 'airport';
      readonly key: string;
      readonly value: string;
      readonly airport: T;
      readonly section: 'bases' | 'recent' | 'results';
      readonly isOwnedBase: boolean;
      readonly isPlannedBase: boolean;
      readonly eligibility: AirportEligibilityResult;
    };

const EMPTY_IDS: readonly string[] = Object.freeze([]);
const EMPTY_FLAT_ITEMS: readonly never[] = Object.freeze([]);
const DEFAULT_ELIGIBLE_RESULT: AirportEligibilityResult = Object.freeze({ eligible: true });

function isImeComposingKeyEvent(
  event: KeyboardEvent<HTMLInputElement>,
  composingRef: boolean,
): boolean {
  return composingRef || shouldIgnoreShortcutEvent(event.nativeEvent, { allowInInputs: true });
}

function getToneClasses(tone: AirportEligibilityResult['badgeTone']): string {
  switch (tone) {
    case 'success':
      return 'border-[var(--status-positive)]/50 bg-[var(--status-positive)]/15 text-[#A7DFBF]';
    case 'warning':
      return 'border-[var(--status-warning)]/55 bg-[var(--status-warning)]/15 text-[#EDD49F]';
    case 'danger':
      return 'border-[var(--status-negative)]/60 bg-[var(--status-negative)]/15 text-[#F4B6B6]';
    case 'info':
      return 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]';
    default:
      return 'border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] text-[var(--text-secondary)]';
  }
}

export function AirportPicker<T extends SearchableAirportRecord = SearchableAirportRecord>({
  id,
  testId,
  ariaLabel,
  airports,
  value,
  onChange,
  locale,
  disabled = false,
  compact = false,
  placeholder,
  ownedBaseIds = EMPTY_IDS,
  plannedBaseIds = EMPTY_IDS,
  recentAirportIds = EMPTY_IDS,
  allowAllOption,
  evaluateEligibility,
  isAirportEligible,
  allowSelectIneligible = false,
  maxResults = 40,
  onPickOnMap,
  mapPickDisabled = false,
  mapPickButtonLabel,
  className = '',
}: AirportPickerProps<T>) {
  const { t } = useTranslation('common');
  const generatedId = useId();
  const inputId = id ?? `airport-picker-${generatedId}`;
  const listboxId = `${inputId}-listbox`;

  const containerRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const isComposingRef = useRef(false);

  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState<number>(0);

  const airportById = useMemo(() => getAirportByIdMap(airports), [airports]);

  const ownedBaseSet = useMemo(() => new Set<string>(ownedBaseIds), [ownedBaseIds]);
  const plannedBaseSet = useMemo(() => new Set<string>(plannedBaseIds), [plannedBaseIds]);
  const priorityBaseSet = useMemo(() => {
    const set = new Set<string>(ownedBaseIds);
    for (const idItem of plannedBaseIds) {
      set.add(idItem);
    }
    return set;
  }, [ownedBaseIds, plannedBaseIds]);

  const selectedAirport = useMemo(
    () => (value && (!allowAllOption || value !== allowAllOption.value) ? (airportById.get(value) ?? null) : null),
    [airportById, allowAllOption, value],
  );

  const selectedDisplayText = useMemo(() => {
    if (allowAllOption && value === allowAllOption.value) {
      return allowAllOption.label;
    }
    if (selectedAirport) {
      const localName = resolveSearchAirportName(selectedAirport, locale);
      return compact
        ? `${selectedAirport.iataCode} · ${selectedAirport.city || localName}`
        : `${selectedAirport.iataCode} — ${localName} (${selectedAirport.city})`;
    }
    return '';
  }, [allowAllOption, compact, locale, selectedAirport, value]);

  const getEligibility = useCallback(
    (airport: T): AirportEligibilityResult =>
      evaluateEligibility ? evaluateEligibility(airport) : DEFAULT_ELIGIBLE_RESULT,
    [evaluateEligibility],
  );

  const checkEligibleFast = useMemo<((airport: T) => boolean) | undefined>(() => {
    if (isAirportEligible) return isAirportEligible;
    if (evaluateEligibility) return (ap: T) => evaluateEligibility(ap).eligible;
    return undefined;
  }, [evaluateEligibility, isAirportEligible]);

  const { flatItems, totalMatched } = useMemo<{
    readonly flatItems: readonly FlatPickerItem<T>[];
    readonly totalMatched: number;
  }>(() => {
    if (!open) {
      return {
        flatItems: EMPTY_FLAT_ITEMS,
        totalMatched: 0,
      };
    }

    const trimmed = query.trim();
    const items: FlatPickerItem<T>[] = [];
    const seen = new Set<string>();

    if (trimmed.length === 0) {
      if (allowAllOption) {
        items.push({
          kind: 'all',
          key: `all:${allowAllOption.value}`,
          value: allowAllOption.value,
          label: allowAllOption.label,
          eligible: true,
          section: 'all',
        });
      }

      // 1. Owned & planned operating bases
      const baseList: T[] = [];
      for (const bId of ownedBaseIds) {
        const ap = airportById.get(bId);
        if (ap && !seen.has(ap.id)) {
          seen.add(ap.id);
          baseList.push(ap);
        }
      }
      for (const bId of plannedBaseIds) {
        const ap = airportById.get(bId);
        if (ap && !seen.has(ap.id)) {
          seen.add(ap.id);
          baseList.push(ap);
        }
      }
      for (const ap of baseList) {
        items.push({
          kind: 'airport',
          key: `base:${ap.id}`,
          value: ap.id,
          airport: ap,
          section: 'bases',
          isOwnedBase: ownedBaseSet.has(ap.id),
          isPlannedBase: !ownedBaseSet.has(ap.id) && plannedBaseSet.has(ap.id),
          eligibility: getEligibility(ap),
        });
      }

      // 2. Recent / relevant airports
      let recentAdded = 0;
      for (const rId of recentAirportIds) {
        if (recentAdded >= 6) break;
        const ap = airportById.get(rId);
        if (ap && !seen.has(ap.id)) {
          seen.add(ap.id);
          recentAdded += 1;
          items.push({
            kind: 'airport',
            key: `recent:${ap.id}`,
            value: ap.id,
            airport: ap,
            section: 'recent',
            isOwnedBase: ownedBaseSet.has(ap.id),
            isPlannedBase: !ownedBaseSet.has(ap.id) && plannedBaseSet.has(ap.id),
            eligibility: getEligibility(ap),
          });
        }
      }

      // 3. Remaining airports (hub-ranked, capped to maxResults total; pass full `airports` ref for WeakMap index hit)
      const remainingSlots = Math.max(0, maxResults - items.length);
      if (remainingSlots > 0) {
        const ranked = searchAirports(airports, {
          query: '',
          locale,
          limit: remainingSlots,
          priorityAirportIds: priorityBaseSet,
          excludeIds: seen,
          ...(checkEligibleFast ? { isEligible: checkEligibleFast } : {}),
        });
        for (const ap of ranked.items) {
          seen.add(ap.id);
          items.push({
            kind: 'airport',
            key: `res:${ap.id}`,
            value: ap.id,
            airport: ap,
            section: 'results',
            isOwnedBase: ownedBaseSet.has(ap.id),
            isPlannedBase: !ownedBaseSet.has(ap.id) && plannedBaseSet.has(ap.id),
            eligibility: getEligibility(ap),
          });
        }
      }

      return {
        flatItems: items,
        totalMatched: airports.length + (allowAllOption ? 1 : 0),
      };
    }

    // Non-empty search query: check if `allowAllOption` matches, then ranked search across all airports
    if (
      allowAllOption &&
      allowAllOption.label.toLowerCase().includes(trimmed.toLowerCase())
    ) {
      items.push({
        kind: 'all',
        key: `all:${allowAllOption.value}`,
        value: allowAllOption.value,
        label: allowAllOption.label,
        eligible: true,
        section: 'all',
      });
    }

    const searchResult = searchAirports(airports, {
      query: trimmed,
      locale,
      limit: Math.max(1, maxResults - items.length),
      priorityAirportIds: priorityBaseSet,
      ...(checkEligibleFast ? { isEligible: checkEligibleFast } : {}),
    });

    for (const ap of searchResult.items) {
      items.push({
        kind: 'airport',
        key: `res:${ap.id}`,
        value: ap.id,
        airport: ap,
        section: 'results',
        isOwnedBase: ownedBaseSet.has(ap.id),
        isPlannedBase: !ownedBaseSet.has(ap.id) && plannedBaseSet.has(ap.id),
        eligibility: getEligibility(ap),
      });
    }

    return {
      flatItems: items,
      totalMatched: searchResult.totalMatched + (items[0]?.kind === 'all' ? 1 : 0),
    };
  }, [
    airportById,
    airports,
    allowAllOption,
    checkEligibleFast,
    getEligibility,
    locale,
    maxResults,
    open,
    ownedBaseIds,
    ownedBaseSet,
    plannedBaseIds,
    plannedBaseSet,
    priorityBaseSet,
    query,
    recentAirportIds,
  ]);

  const clampedActiveIndex =
    flatItems.length === 0 ? -1 : Math.max(0, Math.min(activeIndex, flatItems.length - 1));

  useEffect(() => {
    if (!open) return;
    const handleOutsideMouseDown = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
        setQuery('');
      }
    };
    document.addEventListener('mousedown', handleOutsideMouseDown);
    return () => {
      document.removeEventListener('mousedown', handleOutsideMouseDown);
    };
  }, [open]);

  const commitItem = useCallback(
    (item: FlatPickerItem<T>) => {
      if (item.kind === 'airport' && !item.eligibility.eligible && !allowSelectIneligible) {
        return;
      }
      onChange(item.value);
      setOpen(false);
      setQuery('');
    },
    [allowSelectIneligible, onChange],
  );

  const openDropdown = useCallback(() => {
    if (disabled) return;
    setOpen(true);
    setActiveIndex(0);
  }, [disabled]);

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposingKeyEvent(event, isComposingRef.current)) {
      return;
    }

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (!open) {
        openDropdown();
        return;
      }
      if (flatItems.length > 0) {
        setActiveIndex((prev) => (prev + 1) % flatItems.length);
      }
      return;
    }

    if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (!open) {
        openDropdown();
        return;
      }
      if (flatItems.length > 0) {
        setActiveIndex((prev) => (prev - 1 + flatItems.length) % flatItems.length);
      }
      return;
    }

    if (event.key === 'Home' && open && flatItems.length > 0) {
      event.preventDefault();
      setActiveIndex(0);
      return;
    }

    if (event.key === 'End' && open && flatItems.length > 0) {
      event.preventDefault();
      setActiveIndex(flatItems.length - 1);
      return;
    }

    if (event.key === 'Enter') {
      if (!open) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      const target =
        clampedActiveIndex >= 0
          ? flatItems[clampedActiveIndex]
          : flatItems.find((item) => item.kind === 'all' || item.eligibility.eligible);
      if (target) {
        commitItem(target);
      }
      return;
    }

    if (event.key === 'Escape') {
      if (open) {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        setQuery('');
      }
    }
  };

  useEffect(() => {
    if (!open || clampedActiveIndex < 0 || !listRef.current) return;
    const activeEl = listRef.current.querySelector<HTMLElement>(
      `[data-option-index="${String(clampedActiveIndex)}"]`,
    );
    if (activeEl && typeof activeEl.scrollIntoView === 'function') {
      activeEl.scrollIntoView({ block: 'nearest' });
    }
  }, [clampedActiveIndex, open]);

  const activeItem = clampedActiveIndex >= 0 ? flatItems[clampedActiveIndex] : undefined;
  const activeOptionDomId =
    open && activeItem ? `${inputId}-opt-${String(clampedActiveIndex)}` : undefined;

  const isTrimmedEmpty = query.trim().length === 0;
  const shownAirportCount = flatItems.filter((i) => i.kind === 'airport').length;
  const truncatedCount = Math.max(0, totalMatched - flatItems.length);

  return (
    <div
      ref={containerRef}
      data-testid={`${testId}-wrapper`}
      className={`relative ${className}`}
    >
      <div className="flex items-stretch gap-1">
        <div className="relative min-w-0 flex-1">
          <input
            ref={inputRef}
            id={inputId}
            data-testid={testId}
            data-selected-value={value}
            type="text"
            role="combobox"
            aria-label={ariaLabel}
            aria-expanded={open}
            aria-controls={listboxId}
            aria-autocomplete="list"
            aria-activedescendant={activeOptionDomId}
            autoComplete="off"
            spellCheck={false}
            disabled={disabled}
            value={open ? query : selectedDisplayText}
            placeholder={
              open
                ? (placeholder ?? t('airportPicker.searchPlaceholder'))
                : (placeholder ?? t('airportPicker.selectPlaceholder'))
            }
            onFocus={() => {
              if (!disabled && !open) {
                setOpen(true);
                setQuery('');
                setActiveIndex(0);
              }
            }}
            onClick={() => {
              if (!disabled && !open) {
                setOpen(true);
                setQuery('');
                setActiveIndex(0);
              }
            }}
            onCompositionStart={() => {
              isComposingRef.current = true;
            }}
            onCompositionEnd={(event) => {
              isComposingRef.current = false;
              setQuery(event.currentTarget.value);
              setActiveIndex(0);
            }}
            onChange={(event) => {
              if (!open) {
                setOpen(true);
              }
              setQuery(event.target.value);
              setActiveIndex(0);
            }}
            onKeyDown={handleKeyDown}
            className={`w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] pr-7 text-[var(--text-primary)] placeholder:text-[var(--text-secondary)] focus:border-[var(--accent)] focus:outline-none disabled:cursor-not-allowed disabled:opacity-60 ${
              compact ? 'px-2 py-1 text-xs' : 'px-2.5 py-1.5 text-xs'
            }`}
          />
          <button
            type="button"
            tabIndex={-1}
            disabled={disabled}
            aria-label={t('airportPicker.toggleDropdownAria')}
            onMouseDown={(event) => {
              event.preventDefault();
            }}
            onClick={() => {
              if (disabled) return;
              if (open) {
                setOpen(false);
                setQuery('');
              } else {
                setOpen(true);
                setQuery('');
                setActiveIndex(0);
                inputRef.current?.focus();
              }
            }}
            className="absolute inset-y-0 right-0 flex items-center px-2 text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-40"
          >
            <span aria-hidden="true" className="text-[10px]">
              {open ? '▲' : '▼'}
            </span>
          </button>
        </div>

        {onPickOnMap && (
          <button
            type="button"
            data-testid={`${testId}-map-pick-btn`}
            disabled={disabled || mapPickDisabled}
            title={mapPickButtonLabel ?? t('airportPicker.pickOnMapAction')}
            aria-label={mapPickButtonLabel ?? t('airportPicker.pickOnMapAction')}
            onClick={() => {
              setOpen(false);
              setQuery('');
              onPickOnMap();
            }}
            className={`inline-flex shrink-0 items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] font-medium text-[var(--text-primary)] transition hover:border-[var(--accent-border)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--accent)] disabled:cursor-not-allowed disabled:opacity-45 ${
              compact ? 'px-2 py-1 text-[11px]' : 'px-2.5 py-1.5 text-xs'
            }`}
          >
            <svg
              aria-hidden="true"
              viewBox="0 0 24 24"
              className="h-3.5 w-3.5 shrink-0 fill-none stroke-current"
              strokeWidth="1.9"
            >
              <path d="M12 2C8.13 2 5 5.13 5 9c0 5.25 7 13 7 13s7-7.75 7-13c0-3.87-3.13-7-7-7z" />
              <circle cx="12" cy="9" r="2.4" />
            </svg>
            <span className={compact ? 'hidden sm:inline' : ''}>
              {mapPickButtonLabel ?? t('airportPicker.pickOnMapShort')}
            </span>
          </button>
        )}
      </div>

      {open && (
        <div
          ref={listRef}
          id={listboxId}
          role="listbox"
          aria-label={ariaLabel ?? t('airportPicker.listboxAria')}
          data-testid={`${testId}-listbox`}
          className="absolute left-0 right-0 z-50 mt-1 max-h-72 min-w-[260px] overflow-y-auto rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] p-1 shadow-2xl"
        >
          {flatItems.length === 0 ? (
            <div
              data-testid={`${testId}-empty`}
              className="px-2.5 py-3 text-center text-xs text-[var(--text-secondary)]"
            >
              {t('airportPicker.noMatches')}
            </div>
          ) : (
            flatItems.map((item, idx) => {
              const prevItem = idx > 0 ? flatItems[idx - 1] : null;
              const showSectionHeader =
                isTrimmedEmpty &&
                item.section !== 'all' &&
                (!prevItem || prevItem.section !== item.section);

              const isHighlighted = idx === clampedActiveIndex;
              const isSelected = item.value === value;
              const isIneligible =
                item.kind === 'airport' && !item.eligibility.eligible;
              const isBlocked = isIneligible && !allowSelectIneligible;

              return (
                <div key={item.key}>
                  {showSectionHeader && (
                    <div
                      role="presentation"
                      className="px-2 pb-1 pt-1.5 text-[10px] font-semibold tracking-wide text-[var(--text-secondary)]"
                    >
                      {item.section === 'bases'
                        ? t('airportPicker.sectionBases')
                        : item.section === 'recent'
                          ? t('airportPicker.sectionRecent')
                          : t('airportPicker.sectionAirports')}
                    </div>
                  )}
                  <div
                    id={`${inputId}-opt-${String(idx)}`}
                    role="option"
                    aria-selected={isSelected}
                    aria-disabled={isBlocked || undefined}
                    data-option-index={idx}
                    data-testid={`${testId}-option-${item.value}`}
                    onMouseEnter={() => {
                      setActiveIndex(idx);
                    }}
                    onMouseDown={(event) => {
                      event.preventDefault();
                      commitItem(item);
                    }}
                    className={`flex flex-col gap-0.5 rounded-[4px] px-2 py-1.5 text-left text-xs transition ${
                      isBlocked ? 'cursor-not-allowed opacity-65' : 'cursor-pointer'
                    } ${
                      isHighlighted
                        ? 'bg-[var(--bg-surface-hover)]'
                        : isSelected
                          ? 'bg-[var(--accent-soft)]'
                          : ''
                    }`}
                  >
                    {item.kind === 'all' ? (
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium text-[var(--text-primary)]">
                          {item.label}
                        </span>
                        {isSelected && (
                          <span className="text-[10px] font-semibold text-[var(--accent)]">✓</span>
                        )}
                      </div>
                    ) : (
                      <>
                        <div className="flex flex-wrap items-center justify-between gap-1.5">
                          <div className="min-w-0 truncate">
                            <span className="font-mono font-semibold text-[var(--accent)]">
                              {item.airport.iataCode}
                            </span>
                            {item.airport.icaoCode && (
                              <span className="ml-1 font-mono text-[10px] text-[var(--text-secondary)]">
                                {item.airport.icaoCode}
                              </span>
                            )}
                            <span className="ml-1.5 text-[var(--text-primary)]">
                              {resolveSearchAirportName(item.airport, locale)}
                            </span>
                          </div>
                          <div className="flex shrink-0 flex-wrap items-center gap-1">
                            {item.isOwnedBase && (
                              <span className="rounded border border-[var(--status-positive)]/50 bg-[var(--status-positive)]/15 px-1.5 py-0.2 text-[10px] font-medium text-[#A7DFBF]">
                                {t('airportPicker.badgeOwnedBase')}
                              </span>
                            )}
                            {item.isPlannedBase && (
                              <span className="rounded border border-[var(--status-warning)]/55 bg-[var(--status-warning)]/15 px-1.5 py-0.2 text-[10px] font-medium text-[#EDD49F]">
                                {t('airportPicker.badgePlannedBase')}
                              </span>
                            )}
                            {item.eligibility.badgeLabel && (
                              <span
                                className={`rounded border px-1.5 py-0.2 text-[10px] font-medium ${getToneClasses(
                                  item.eligibility.badgeTone ??
                                    (item.eligibility.eligible ? 'info' : 'danger'),
                                )}`}
                              >
                                {item.eligibility.badgeLabel}
                              </span>
                            )}
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center justify-between gap-1 text-[11px] text-[var(--text-secondary)]">
                          <span className="truncate">
                            {item.airport.city}
                            {item.airport.country
                              ? ` · ${resolveLocalizedCountryName(item.airport.country, locale)} (${item.airport.country})`
                              : ''}
                          </span>
                          {item.airport.utcOffsetMinutes !== undefined && (
                            <span className="shrink-0 font-mono text-[10px] tabular-nums">
                              UTC{formatFixedUtcOffset(asUtcOffsetMinutes(item.airport.utcOffsetMinutes))}
                            </span>
                          )}
                        </div>

                        {item.eligibility.reason && (
                          <div
                            data-testid={`${testId}-option-reason-${item.value}`}
                            className={`text-[10px] ${
                              item.eligibility.eligible
                                ? 'text-[var(--text-secondary)]'
                                : 'text-[#F4B6B6]'
                            }`}
                          >
                            {item.eligibility.reason}
                          </div>
                        )}
                      </>
                    )}
                  </div>
                </div>
              );
            })
          )}

          {truncatedCount > 0 && (
            <div
              data-testid={`${testId}-truncated-hint`}
              className="mt-1 border-t border-[var(--border-subtle)] px-2 py-1 text-center text-[10px] text-[var(--text-secondary)]"
            >
              {t('airportPicker.truncatedHint', {
                shown: shownAirportCount,
                total: totalMatched,
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
