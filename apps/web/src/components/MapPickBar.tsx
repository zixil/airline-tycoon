import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { shouldIgnoreShortcutEvent } from '../hooks/useKeyboardShortcuts.js';
import type { SupportedLocale } from '../i18n/index.js';
import { resolveLocalizedAirportName, type MapAirportView } from '../map/index.js';
import { useAppStore } from '../state/useAppStore.js';
import { resolveLocalizedCountryName, searchAirports } from './airportSearch.js';

export interface MapPickBarProps {
  readonly airports: readonly MapAirportView[];
  readonly baseAirportIds: ReadonlySet<string>;
  readonly locale: SupportedLocale;
  readonly onFocusAirport: (airport: MapAirportView) => void;
}

const MAX_INLINE_SEARCH_RESULTS = 12;

export function MapPickBar({
  airports,
  baseAirportIds,
  locale,
  onFocusAirport,
}: MapPickBarProps) {
  const { t } = useTranslation('common');
  const session = useAppStore((s) => s.mapPickSession);
  const feedback = useAppStore((s) => s.mapPickFeedback);
  const pickAirport = useAppStore((s) => s.pickAirportInMapSession);
  const undoMapPick = useAppStore((s) => s.undoMapPick);
  const removeMapPickAt = useAppStore((s) => s.removeMapPickAt);
  const reorderMapPickItem = useAppStore((s) => s.reorderMapPickItem);
  const confirmMapPick = useAppStore((s) => s.confirmMapPick);
  const cancelMapPick = useAppStore((s) => s.cancelMapPick);

  const [searchQuery, setSearchQuery] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const [activeIdx, setActiveIdx] = useState(0);
  const isComposingRef = useRef(false);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const searchBoxRef = useRef<HTMLDivElement | null>(null);

  const airportById = useMemo(() => {
    const map = new Map<string, MapAirportView>();
    for (const ap of airports) {
      map.set(ap.id, ap);
    }
    return map;
  }, [airports]);

  const searchMatches = useMemo(() => {
    if (!session) return [];
    const eligibleSet = session.eligibleAirportIds;
    return searchAirports(airports, {
      query: searchQuery,
      locale,
      limit: MAX_INLINE_SEARCH_RESULTS,
      priorityAirportIds: baseAirportIds,
      ...(eligibleSet ? { isEligible: (ap: MapAirportView) => eligibleSet.has(ap.id) } : {}),
    }).items;
  }, [airports, baseAirportIds, locale, searchQuery, session]);

  const sessionId = session?.id ?? null;

  useEffect(() => {
    if (!sessionId) return;
    window.requestAnimationFrame(() => {
      searchInputRef.current?.focus();
    });
  }, [sessionId]);

  useEffect(() => {
    if (!searchOpen) return;
    const handleOutside = (event: MouseEvent) => {
      if (searchBoxRef.current && !searchBoxRef.current.contains(event.target as Node)) {
        setSearchOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
    };
  }, [searchOpen]);

  // Global IME-safe Escape cancels map-pick without modifying caller draft
  useEffect(() => {
    if (!session) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (
        isComposingRef.current ||
        shouldIgnoreShortcutEvent(event, { allowInInputs: true })
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      if (searchOpen && searchQuery.trim().length > 0) {
        setSearchOpen(false);
        setSearchQuery('');
        return;
      }
      cancelMapPick();
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [cancelMapPick, searchOpen, searchQuery, session]);

  if (!session) {
    return null;
  }

  const canConfirm = session.selectedIds.length >= session.minCount;
  const canUndo = session.selectedIds.length > (session.lockFirstStop ? 1 : 0);
  const clampedIdx =
    searchMatches.length === 0 ? -1 : Math.max(0, Math.min(activeIdx, searchMatches.length - 1));

  const handleChooseFromSearch = (ap: MapAirportView) => {
    onFocusAirport(ap);
    pickAirport(ap.id);
    setSearchOpen(false);
    setSearchQuery('');
  };

  const feedbackText = feedback
    ? feedback.code === 'ineligible'
      ? (feedback.reason ?? t('mapPick.feedbackIneligibleDefault'))
      : feedback.code === 'duplicate_adjacent'
        ? t('mapPick.feedbackDuplicateAdjacent')
        : t('mapPick.feedbackMaxStops', { max: session.maxCount })
    : null;

  return (
    <div
      role="region"
      aria-label={t('mapPick.barAriaLabel')}
      data-testid="map-pick-bar"
      data-map-pick-mode={session.mode}
      className="pointer-events-none fixed inset-x-0 top-3 z-40 flex justify-center px-3"
    >
      <div className="pointer-events-auto w-full max-w-4xl space-y-2.5 rounded-lg border border-[var(--accent-border)] bg-[var(--bg-surface)]/96 p-3 shadow-2xl">
        {/* Top Row: Title + Instruction + Actions */}
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="rounded bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-[var(--accent)]">
                {t(`mapPick.modeBadge.${session.mode}`)}
              </span>
              <h2 className="text-xs font-semibold text-[var(--text-primary)]" data-testid="map-pick-title">
                {session.title}
              </h2>
            </div>
            <p className="mt-0.5 text-[11px] text-[var(--text-secondary)]" data-testid="map-pick-instruction">
              {session.instruction}
            </p>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            {(session.mode === 'stop_chain' || session.mode === 'origin_destination') && (
              <button
                type="button"
                data-testid="map-pick-undo-btn"
                disabled={!canUndo}
                onClick={undoMapPick}
                className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-2.5 py-1 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)] disabled:opacity-45"
              >
                {t('mapPick.undoAction')}
              </button>
            )}
            <button
              type="button"
              data-testid="map-pick-cancel-btn"
              onClick={cancelMapPick}
              className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-2.5 py-1 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)]"
            >
              {t('mapPick.cancelAction')}
            </button>
            <button
              type="button"
              data-testid="map-pick-confirm-btn"
              disabled={!canConfirm}
              onClick={confirmMapPick}
              className="at-accent-btn rounded-[4px] px-3 py-1 text-xs font-semibold transition disabled:cursor-not-allowed disabled:opacity-45"
            >
              {t('mapPick.confirmAction')}
            </button>
          </div>
        </div>

        {/* Middle Row: Inline Search (focuses & force-reveals hidden low-zoom dots) + Selected Chips */}
        <div className="flex flex-wrap items-center gap-2">
          <div ref={searchBoxRef} className="relative w-full sm:w-72">
            <label htmlFor="map-pick-search-input" className="sr-only">
              {t('mapPick.searchLabel')}
            </label>
            <input
              ref={searchInputRef}
              id="map-pick-search-input"
              data-testid="map-pick-search-input"
              type="text"
              role="combobox"
              aria-expanded={searchOpen}
              aria-controls="map-pick-search-listbox"
              aria-autocomplete="list"
              autoComplete="off"
              value={searchQuery}
              placeholder={t('mapPick.searchPlaceholder')}
              onClick={() => {
                setSearchOpen(true);
              }}
              onCompositionStart={() => {
                isComposingRef.current = true;
              }}
              onCompositionEnd={(event) => {
                isComposingRef.current = false;
                setSearchQuery(event.currentTarget.value);
                setSearchOpen(true);
                setActiveIdx(0);
              }}
              onChange={(event) => {
                setSearchQuery(event.target.value);
                setSearchOpen(true);
                setActiveIdx(0);
              }}
              onKeyDown={(event) => {
                if (
                  isComposingRef.current ||
                  shouldIgnoreShortcutEvent(event.nativeEvent, { allowInInputs: true })
                ) {
                  return;
                }
                if (event.key === 'ArrowDown') {
                  event.preventDefault();
                  setSearchOpen(true);
                  if (searchMatches.length > 0) {
                    setActiveIdx((prev) => (prev + 1) % searchMatches.length);
                  }
                } else if (event.key === 'ArrowUp') {
                  event.preventDefault();
                  setSearchOpen(true);
                  if (searchMatches.length > 0) {
                    setActiveIdx((prev) => (prev - 1 + searchMatches.length) % searchMatches.length);
                  }
                } else if (event.key === 'Enter' && searchOpen && clampedIdx >= 0) {
                  const chosen = searchMatches[clampedIdx];
                  if (chosen) {
                    event.preventDefault();
                    handleChooseFromSearch(chosen);
                  }
                }
              }}
              className="w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-secondary)] focus:border-[var(--accent)] focus:outline-none"
            />

            {searchOpen && (
              <ul
                id="map-pick-search-listbox"
                role="listbox"
                data-testid="map-pick-search-results"
                className="absolute left-0 right-0 z-50 mt-1 max-h-60 overflow-y-auto rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] p-1 shadow-2xl"
              >
                {searchMatches.length === 0 ? (
                  <li className="px-2 py-2 text-xs text-[var(--text-secondary)]">
                    {t('airportPicker.noMatches')}
                  </li>
                ) : (
                  searchMatches.map((ap, idx) => {
                    const eligible =
                      !session.eligibleAirportIds || session.eligibleAirportIds.has(ap.id);
                    const isBase = baseAirportIds.has(ap.id);
                    const reason = !eligible
                      ? (session.ineligibleReasonByAirportId?.get(ap.id) ??
                        session.defaultIneligibleReason)
                      : undefined;
                    return (
                      <li key={ap.id} role="option" aria-selected={idx === clampedIdx}>
                        <button
                          type="button"
                          data-testid={`map-pick-search-result-${ap.iataCode}`}
                          onMouseEnter={() => {
                            setActiveIdx(idx);
                          }}
                          onMouseDown={(event) => {
                            event.preventDefault();
                            handleChooseFromSearch(ap);
                          }}
                          className={`flex w-full flex-col gap-0.5 rounded-[4px] px-2 py-1.5 text-left text-xs ${
                            idx === clampedIdx ? 'bg-[var(--bg-surface-hover)]' : ''
                          } ${!eligible ? 'opacity-70' : ''}`}
                        >
                          <div className="flex items-center justify-between gap-1.5">
                            <span className="min-w-0 truncate">
                              <span className="font-mono font-semibold text-[var(--accent)]">
                                {ap.iataCode}
                              </span>{' '}
                              <span className="text-[var(--text-primary)]">
                                {resolveLocalizedAirportName(ap, locale)}
                              </span>
                            </span>
                            <div className="flex shrink-0 items-center gap-1">
                              {isBase && (
                                <span className="rounded border border-[var(--status-positive)]/50 bg-[var(--status-positive)]/15 px-1 py-0.2 text-[10px] text-[#A7DFBF]">
                                  {t('airportPicker.badgeOwnedBase')}
                                </span>
                              )}
                              {!eligible && (
                                <span className="rounded border border-[var(--status-negative)]/60 bg-[var(--status-negative)]/15 px-1 py-0.2 text-[10px] text-[#F4B6B6]">
                                  {t('airportPicker.badgeIneligible')}
                                </span>
                              )}
                            </div>
                          </div>
                          <div className="truncate text-[10px] text-[var(--text-secondary)]">
                            {ap.city}
                            {ap.country
                              ? ` · ${resolveLocalizedCountryName(ap.country, locale)} (${ap.country})`
                              : ''}
                          </div>
                          {reason && <div className="text-[10px] text-[#F4B6B6]">{reason}</div>}
                        </button>
                      </li>
                    );
                  })
                )}
              </ul>
            )}
          </div>

          {/* Selected Airport Chip Trail */}
          <div
            data-testid="map-pick-chips"
            className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5"
          >
            {session.selectedIds.length === 0 ? (
              <span className="text-xs text-[var(--text-secondary)]" data-testid="map-pick-empty-selection">
                {t('mapPick.noSelectionYet')}
              </span>
            ) : (
              <>
                {session.selectedIds.map((apId, idx) => {
                  const ap = airportById.get(apId);
                  const isLocked = idx === 0 && session.lockFirstStop;
                  const canMoveLeft = !isLocked && idx > (session.lockFirstStop ? 1 : 0);
                  const canMoveRight = !isLocked && idx < session.selectedIds.length - 1;
                  return (
                    <span
                      key={`${apId}-${String(idx)}`}
                      data-testid={`map-pick-chip-${String(idx)}`}
                      data-airport-id={apId}
                      className="inline-flex items-center gap-1 rounded-[4px] border border-[var(--accent-border)] bg-[var(--bg-workspace)] px-2 py-1 text-xs text-[var(--text-primary)]"
                    >
                      {session.mode !== 'single' && (
                        <span className="font-mono text-[10px] text-[var(--text-secondary)]">
                          {idx + 1}.
                        </span>
                      )}
                      <button
                        type="button"
                        onClick={() => {
                          if (ap) onFocusAirport(ap);
                        }}
                        className="font-mono font-semibold text-[var(--accent)] hover:underline"
                      >
                        {ap ? ap.iataCode : apId}
                      </button>
                      {ap && session.mode === 'single' && (
                        <span className="max-w-[14rem] truncate text-[11px] text-[var(--text-secondary)]">
                          {resolveLocalizedAirportName(ap, locale)}
                        </span>
                      )}
                      {session.mode === 'stop_chain' && canMoveLeft && (
                        <button
                          type="button"
                          aria-label={t('mapPick.moveEarlierAria', {
                            iata: ap?.iataCode ?? apId,
                          })}
                          data-testid={`map-pick-move-left-${String(idx)}`}
                          onClick={() => {
                            reorderMapPickItem(idx, -1);
                          }}
                          className="rounded px-1 text-[10px] text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]"
                        >
                          ←
                        </button>
                      )}
                      {session.mode === 'stop_chain' && canMoveRight && (
                        <button
                          type="button"
                          aria-label={t('mapPick.moveLaterAria', {
                            iata: ap?.iataCode ?? apId,
                          })}
                          data-testid={`map-pick-move-right-${String(idx)}`}
                          onClick={() => {
                            reorderMapPickItem(idx, 1);
                          }}
                          className="rounded px-1 text-[10px] text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]"
                        >
                          →
                        </button>
                      )}
                      {!isLocked && session.mode !== 'single' && (
                        <button
                          type="button"
                          aria-label={t('mapPick.removeStopAria', {
                            iata: ap?.iataCode ?? apId,
                          })}
                          data-testid={`map-pick-remove-${String(idx)}`}
                          onClick={() => {
                            removeMapPickAt(idx);
                          }}
                          className="rounded px-1 text-[10px] text-[#F4B6B6] hover:bg-[var(--status-negative)]/20"
                        >
                          ×
                        </button>
                      )}
                    </span>
                  );
                })}
                {session.mode === 'stop_chain' && session.selectedIds.length >= 2 && (
                  <span
                    data-testid="map-pick-loop-closure"
                    className="rounded-[4px] border border-dashed border-[var(--border-subtle)] px-2 py-0.5 font-mono text-[11px] text-[var(--text-secondary)]"
                  >
                    → {airportById.get(session.selectedIds[0] as string)?.iataCode ?? session.selectedIds[0]}
                  </span>
                )}
              </>
            )}
          </div>
        </div>

        {feedbackText && (
          <div
            role="status"
            data-testid="map-pick-feedback"
            className="rounded-[4px] border border-[var(--status-warning)]/60 bg-[var(--status-warning)]/14 px-2.5 py-1.5 text-xs text-[#EDD49F]"
          >
            ▲ {feedbackText}
          </div>
        )}
      </div>
    </div>
  );
}
