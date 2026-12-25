import {
  asAircraftId,
  asAirportId,
  asBatchId,
  asCommandId,
  asRevisionId,
  computeConfiguredCabinStats,
  computeFleetCommonalityMetrics,
  evaluateMarginalAircraftCommonalityImpact,
  asRotationId,
  hasRealAircraftPhysics,
  resolveAircraftCabinConfig,
  resolveCarrierPositioningMode,
  resolveWorldClockMode,
  type AircraftCabinConfig,
  type AircraftTypeFixture,
  type AirportId,
  type CommandEnvelope,
  type OwnAircraftView,
  type PlannedAircraftView,
  type PublicAirportView,
  type SubmitCommandBatchResponse,
  type WorldSummaryResponse,
} from '@airline-tycoon/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ApiClientError,
  getTrackedPlanQueueRevision,
  useAirportsQuery,
  useAmendCommandBatchMutation,
  useFleetQuery,
  usePlanProjectionQuery,
  useRoutesQuery,
  useSubmitCommandBatchMutation,
} from '../api/index.js';
import { AircraftMarketPicker } from '../components/AircraftMarketPicker.js';
import {
  AirportPicker,
  type AirportEligibilityResult,
} from '../components/AirportPicker.js';
import { isAirportOperationalForBase } from '../components/airportSearch.js';
import { AirfieldElevationIcon } from '../components/AirfieldElevationIcon.js';
import { AviationGlyphSvg, AviationStatusIcon } from '../components/AviationStatusIcon.js';
import {
  AircraftLineageBadges,
  MarginalCommonalityBadge,
} from '../components/CarrierPositioningBadges.js';
import {
  CabinConfiguratorModal,
  type CabinScheduledLegCheckInput,
} from '../components/CabinConfiguratorModal.js';
import { PanelCard, StatusBadge } from '../components/UiPrimitives.js';
import {
  formatBpsPercent,
  formatDecimalCentsString,
  formatDistanceKm,
  formatIntegerCount,
  formatWeekNumber,
  parseDecimalBigInt,
  translateApiError,
} from '../i18n/format.js';
import type { SupportedLocale } from '../i18n/index.js';
import { useAppStore } from '../state/useAppStore.js';
import { useRealtimeStore } from '../state/useRealtimeStore.js';
import { checkBaseAirportAircraftCompatibility } from './aircraftPhysicsUi.js';
import {
  formatCommonalityMultiplierDisplay,
  formatMultiplierFromBps,
} from './carrierPositioningUi.js';
import {
  compilePendingAircraftBatchAmendment,
  computeEligibleBaseIdsForPlan,
} from './pendingPlanCompiler.js';
import {
  buildCancelPendingTransitionBatch,
  buildRecallAircraftToBaseBatch,
  describePendingTailTransition,
  describePostLandingStagingNotice,
  describeTailOperationalState,
  estimatePendingTransitionActivationMinute,
  formatSimMinuteWeekdayTime,
  isMandatoryOutstationFerryTransition,
  resolveLiveExpectedVersion,
  type TailLiveStateLike,
} from './realtimeTailHelpers.js';
import {
  computeAircraftScheduledUtilization,
  estimateBlockMinutes,
  estimateDistanceMeters,
} from './scheduleHelpers.js';
import {
  evaluateAircraftOperationalEligibility,
  type AircraftActionBlockerCode,
} from './workspaceMetrics.js';

export interface FleetScreenProps {
  readonly world: WorldSummaryResponse;
  readonly locale: SupportedLocale;
  readonly mode: 'fleet' | 'aircraft';
  readonly onOpenQueuedPlans?: () => void;
}

let fleetCmdSeq = 1;
function createFleetSuffix(version: number): string {
  const n = fleetCmdSeq;
  fleetCmdSeq += 1;
  return `${String(version)}-${String(n)}`;
}

interface AircraftMarketWorkspaceProps {
  readonly world: WorldSummaryResponse;
  readonly locale: SupportedLocale;
}

function AircraftMarketWorkspace({ world, locale }: AircraftMarketWorkspaceProps) {
  const { t } = useTranslation(['common', 'errors']);
  const setActiveScreen = useAppStore((s) => s.setActiveScreen);
  const openMapFeasibilityOverlay = useAppStore((s) => s.openMapFeasibilityOverlay);
  const setLastError = useAppStore((s) => s.setLastError);
  const recentAirportIds = useAppStore((s) => s.recentAirportIds);
  const recordRecentAirport = useAppStore((s) => s.recordRecentAirport);
  const startMapPick = useAppStore((s) => s.startMapPick);
  const isRealtime = resolveWorldClockMode(world.settings) === 'realtime';
  const isV1Positioning = resolveCarrierPositioningMode(world.settings) === 'v1';
  const liveCashCents = useRealtimeStore((s) =>
    isRealtime && s.worldId === world.worldId && s.playerHud ? s.playerHud.cashCents : null,
  );

  const ownedBaseIds = useMemo(
    () =>
      world.player.operatingBaseIds.length > 0
        ? world.player.operatingBaseIds
        : [world.player.homeAirportId],
    [world.player.homeAirportId, world.player.operatingBaseIds],
  );

  const [baseAirportId, setBaseAirportId] = useState<string>(
    ownedBaseIds[0] ?? world.player.homeAirportId,
  );
  const [inspectedTypeId, setInspectedTypeId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const fleetQuery = useFleetQuery(world.worldId, world.stateVersion);
  const airportsQuery = useAirportsQuery(world.worldId, world.stateVersion);
  const planProjectionQuery = usePlanProjectionQuery(
    isRealtime ? null : world.worldId,
    world.stateVersion,
    world.planQueueRevision ?? 0,
  );
  const submitMutation = useSubmitCommandBatchMutation(world.worldId);

  const pendingPlans = useMemo(
    () => planProjectionQuery.data?.pendingPlans ?? [],
    [planProjectionQuery.data?.pendingPlans],
  );

  // Delivery bases for NEW BuyAircraft include both committed operating bases and queued EstablishBase plans
  const deliveryBaseScope = useMemo(
    () =>
      computeEligibleBaseIdsForPlan({
        committedOperatingBaseIds: ownedBaseIds,
        homeAirportId: world.player.homeAirportId,
        pendingPlans,
        targetPlanId: null,
      }),
    [ownedBaseIds, pendingPlans, world.player.homeAirportId],
  );
  const deliveryEligibleSet = useMemo(
    () => new Set<string>(deliveryBaseScope.allEligibleBaseIds),
    [deliveryBaseScope.allEligibleBaseIds],
  );

  const effectiveDeliveryBaseId = deliveryEligibleSet.has(baseAirportId)
    ? baseAirportId
    : (deliveryBaseScope.allEligibleBaseIds[0] ?? world.player.homeAirportId);

  const buyContextRef = useRef({
    effectiveDeliveryBaseId,
    worldId: world.worldId,
    playerAirlineId: world.playerAirlineId,
    stateVersion: world.stateVersion,
    isRealtime,
    mutateAsync: submitMutation.mutateAsync,
    t,
  });
  useEffect(() => {
    buyContextRef.current = {
      effectiveDeliveryBaseId,
      worldId: world.worldId,
      playerAirlineId: world.playerAirlineId,
      stateVersion: world.stateVersion,
      isRealtime,
      mutateAsync: submitMutation.mutateAsync,
      t,
    };
  }, [
    effectiveDeliveryBaseId,
    isRealtime,
    submitMutation.mutateAsync,
    t,
    world.playerAirlineId,
    world.stateVersion,
    world.worldId,
  ]);

  const handleBuyAircraft = useCallback(
    (acType: AircraftTypeFixture) => {
      const ctx = buyContextRef.current;
      setLastError(null);
      setNotice(null);
      const expectedVersion = ctx.isRealtime
        ? resolveLiveExpectedVersion(ctx.worldId, ctx.stateVersion)
        : ctx.stateVersion;
      const suffix = createFleetSuffix(expectedVersion);
      void (async () => {
        try {
          const receipt = await ctx.mutateAsync({
            id: asBatchId(`batch-buy-${suffix}`),
            commands: [
              {
                id: asCommandId(`cmd-buy-${suffix}`),
                worldId: ctx.worldId,
                airlineId: ctx.playerAirlineId,
                expectedVersion,
                command: {
                  kind: 'BuyAircraft',
                  ref: `buy-${suffix}`,
                  typeId: acType.id,
                  baseId: asAirportId(ctx.effectiveDeliveryBaseId),
                },
              },
            ],
          });
          setNotice(
            ctx.isRealtime
              ? ctx.t('common:realtime.fleet.boughtImmediateNotice', {
                  model: acType.name,
                })
              : ctx.t('common:fleet.batchQueuedNotice', {
                  batchId: receipt.batchId,
                  status: ctx.t(`common:batchStatus.${receipt.status}`),
                }),
          );
        } catch (err) {
          if (err instanceof ApiClientError) {
            setLastError(err.toEnvelopeError());
          } else {
            setLastError({ code: 'INTERNAL_ERROR', message: String(err) });
          }
        }
      })();
    },
    [setLastError],
  );

  const aircraftTypes = useMemo(
    () => fleetQuery.data?.aircraftTypes ?? [],
    [fleetQuery.data?.aircraftTypes],
  );
  const activeDeliveredFleetTypes = useMemo<readonly AircraftTypeFixture[]>(() => {
    const byId = new Map<string, AircraftTypeFixture>();
    for (const at of aircraftTypes) {
      byId.set(at.id, at);
    }
    const list: AircraftTypeFixture[] = [];
    for (const ac of fleetQuery.data?.fleet ?? []) {
      if (ac.lifecycle === 'sold') continue;
      const found = byId.get(ac.typeId);
      if (found) {
        list.push(found);
      }
    }
    return list;
  }, [aircraftTypes, fleetQuery.data?.fleet]);
  const airports = useMemo(() => airportsQuery.data?.airports ?? [], [airportsQuery.data?.airports]);

  const inspectedAircraft = useMemo(() => {
    if (inspectedTypeId) {
      const found = aircraftTypes.find((ac) => ac.id === inspectedTypeId);
      if (found) return found;
    }
    return aircraftTypes[0] ?? null;
  }, [aircraftTypes, inspectedTypeId]);

  const inspectedCommonalityImpact = useMemo(
    () =>
      isV1Positioning && inspectedAircraft
        ? evaluateMarginalAircraftCommonalityImpact(activeDeliveredFleetTypes, inspectedAircraft)
        : null,
    [activeDeliveredFleetTypes, inspectedAircraft, isV1Positioning],
  );

  const deliveryBaseAirport = useMemo(
    () => airports.find((ap) => ap.id === effectiveDeliveryBaseId) ?? null,
    [airports, effectiveDeliveryBaseId],
  );

  const handleInspectAircraft = useCallback((acType: AircraftTypeFixture) => {
    setInspectedTypeId(acType.id);
  }, []);

  const availableCashCents = parseDecimalBigInt(
    isRealtime
      ? (liveCashCents ?? world.player.cashCents)
      : (planProjectionQuery.data?.projectedRemainingCashCents ?? world.player.cashCents),
  );

  const deliveryEligibilityResults = useMemo<{
    readonly eligible: AirportEligibilityResult;
    readonly zeroCapacity: AirportEligibilityResult;
    readonly notBase: AirportEligibilityResult;
  }>(
    () => ({
      eligible: { eligible: true },
      zeroCapacity: {
        eligible: false,
        badgeLabel: t('common:airportPicker.badgeZeroCapacity'),
        badgeTone: 'danger',
        reason: t('common:airportPicker.ineligibleZeroCapacity'),
      },
      notBase: {
        eligible: false,
        badgeLabel: t('common:airportPicker.badgeNotBase'),
        badgeTone: 'warning',
        reason: t('common:airportPicker.ineligibleNotOperatingBase'),
      },
    }),
    [t],
  );

  const isDeliveryBaseEligible = useCallback(
    (ap: PublicAirportView): boolean =>
      deliveryEligibleSet.has(ap.id) && isAirportOperationalForBase(ap),
    [deliveryEligibleSet],
  );

  const evaluateDeliveryBaseEligibility = useCallback(
    (ap: PublicAirportView): AirportEligibilityResult => {
      if (!isAirportOperationalForBase(ap)) {
        return deliveryEligibilityResults.zeroCapacity;
      }
      if (!deliveryEligibleSet.has(ap.id)) {
        return deliveryEligibilityResults.notBase;
      }
      return deliveryEligibilityResults.eligible;
    },
    [deliveryEligibilityResults, deliveryEligibleSet],
  );

  return (
    <div className="space-y-4" data-testid="aircraft-market-screen">
      {notice && (
        <div
          data-testid="fleet-batch-notice"
          className="rounded-[5px] border border-[var(--status-positive)]/55 bg-[var(--status-positive)]/14 px-3 py-2 text-xs text-[#A7DFBF]"
        >
          {notice}
        </div>
      )}

      {inspectedAircraft && (
        <PanelCard
          title={t('common:fleet.inspectorTitle')}
          testId="aircraft-inspector-panel"
          actions={
            <div className="flex flex-wrap items-center gap-2">
              {inspectedAircraft.icaoTypeCode && (
                <StatusBadge tone="info" label={inspectedAircraft.icaoTypeCode} />
              )}
              {deliveryBaseAirport && (
                <button
                  type="button"
                  data-testid="aircraft-inspector-preview-range-btn"
                  onClick={() => {
                    openMapFeasibilityOverlay({
                      referenceBaseId: deliveryBaseAirport.id,
                      aircraftTypeId: inspectedAircraft.id,
                    });
                  }}
                  className="inline-flex items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-2.5 py-1 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)]"
                >
                  <span>{t('common:map.previewRangeOnMapAction')}</span>
                </button>
              )}
              {inspectedAircraft.highPlateauCertified && (
                <AviationStatusIcon
                  category="high_plateau"
                  variant="certified"
                  size={15}
                  title={t('common:fleet.highPlateauCertifiedShort')}
                  detail={t('common:fleet.inspectorPlateauNoteCertified')}
                  testId="inspector-high-plateau-certified-icon"
                />
              )}
              {(() => {
                const inspectorBaseCompat = deliveryBaseAirport
                  ? checkBaseAirportAircraftCompatibility(deliveryBaseAirport, inspectedAircraft)
                  : null;
                const inspectorBaseBlocked =
                  inspectorBaseCompat !== null && !inspectorBaseCompat.compatible;
                const inspectorPriceCents = parseDecimalBigInt(
                  inspectedAircraft.purchasePriceCents,
                );
                const inspectorInsufficientCash = inspectorPriceCents > availableCashCents;
                const inspectorShortfallCents = inspectorInsufficientCash
                  ? inspectorPriceCents - availableCashCents
                  : 0n;
                if (inspectorBaseBlocked || inspectorInsufficientCash) {
                  return (
                    <div
                      data-testid="inspector-buy-blocked"
                      className="inline-flex items-center gap-1.5"
                    >
                      {inspectorBaseBlocked && deliveryBaseAirport && (
                        <AviationStatusIcon
                          category={
                            inspectorBaseCompat.reason === 'HIGH_PLATEAU_UNCERTIFIED'
                              ? 'high_plateau'
                              : 'runway_short'
                          }
                          variant="blocked"
                          size={15}
                          title={
                            inspectorBaseCompat.reason === 'HIGH_PLATEAU_UNCERTIFIED'
                              ? t('common:envelopeIssues.highPlateauTitle')
                              : t('common:envelopeIssues.runwayTitle')
                          }
                          detail={
                            inspectorBaseCompat.reason === 'HIGH_PLATEAU_UNCERTIFIED'
                              ? t('common:envelopeIssues.highPlateauDetail', {
                                  airport: `${deliveryBaseAirport.iataCode} (${deliveryBaseAirport.name})`,
                                  elevation: formatIntegerCount(
                                    deliveryBaseAirport.elevationMeters,
                                    locale,
                                  ),
                                })
                              : inspectorBaseCompat.requiredRunwayMeters !== undefined
                                ? t('common:envelopeIssues.runwayRequiredDetail', {
                                    airport: `${deliveryBaseAirport.iataCode} (${deliveryBaseAirport.name})`,
                                    runway: formatIntegerCount(
                                      deliveryBaseAirport.longestRunwayMeters,
                                      locale,
                                    ),
                                    requiredRunway: formatIntegerCount(
                                      inspectorBaseCompat.requiredRunwayMeters,
                                      locale,
                                    ),
                                  })
                                : t('common:envelopeIssues.runwayDetail', {
                                    airport: `${deliveryBaseAirport.iataCode} (${deliveryBaseAirport.name})`,
                                    runway: formatIntegerCount(
                                      deliveryBaseAirport.longestRunwayMeters,
                                      locale,
                                    ),
                                  })
                          }
                          testId="inspector-base-blocked-icon"
                          dataIssueKind={inspectorBaseCompat.reason}
                          dataIssueSeverity="error"
                        />
                      )}
                      {inspectorInsufficientCash && (
                        <AviationStatusIcon
                          category="insufficient_cash"
                          variant="blocked"
                          size={15}
                          title={t('common:fleet.insufficientCashShort')}
                          detail={t('common:fleet.insufficientCashShortfallDetail', {
                            required: formatDecimalCentsString(
                              inspectedAircraft.purchasePriceCents,
                              locale,
                            ),
                            available: formatDecimalCentsString(availableCashCents, locale),
                            shortfall: formatDecimalCentsString(inspectorShortfallCents, locale),
                          })}
                          testId="inspector-cash-blocked-icon"
                          dataIssueKind="INSUFFICIENT_CASH"
                          dataIssueSeverity="error"
                        />
                      )}
                    </div>
                  );
                }
                return (
                  <button
                    type="button"
                    data-testid="aircraft-inspector-buy-btn"
                    disabled={submitMutation.isPending}
                    onClick={() => {
                      handleBuyAircraft(inspectedAircraft);
                    }}
                    className="at-accent-btn inline-flex items-center gap-1.5 rounded-[4px] px-3 py-1 text-xs font-semibold disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    <AviationGlyphSvg category="cash" size={13} />
                    <span>
                      {submitMutation.isPending
                        ? t('common:fleet.buying')
                        : t('common:fleet.buyAction')}
                    </span>
                  </button>
                );
              })()}
            </div>
          }
        >
          {(() => {
            const realAc = hasRealAircraftPhysics(inspectedAircraft) ? inspectedAircraft : null;
            const purchaseCents = parseDecimalBigInt(inspectedAircraft.purchasePriceCents);
            const cashRemainingCents = availableCashCents - purchaseCents;
            const hourlyTotal =
              inspectedAircraft.crewCentsPerBlockHour +
              inspectedAircraft.maintenanceCentsPerBlockHour;
            const baseCompat = deliveryBaseAirport
              ? checkBaseAirportAircraftCompatibility(deliveryBaseAirport, inspectedAircraft)
              : null;

            return (
              <div className="space-y-3 text-xs">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <div>
                    <span
                      data-testid="aircraft-inspector-name"
                      className="text-sm font-semibold text-[var(--text-primary)]"
                    >
                      {inspectedAircraft.name}
                    </span>
                    <span className="ml-2 font-mono text-[11px] text-[var(--text-secondary)]">
                      {inspectedAircraft.manufacturer}
                      {inspectedAircraft.family ? ` · ${inspectedAircraft.family}` : ''} ·{' '}
                      {inspectedAircraft.modelCode}
                      {inspectedAircraft.introYear ? ` · ${String(inspectedAircraft.introYear)}` : ''}
                    </span>
                  </div>
                  <span className="text-[11px] text-[var(--text-secondary)]">
                    {t('common:fleet.inspectorHint')}
                  </span>
                </div>

                <div className="grid gap-3 md:grid-cols-3">
                  {/* Cabin & Structural Mass */}
                  <div className="space-y-1 rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2.5">
                    <div className="text-[11px] font-semibold text-[var(--text-secondary)]">
                      {t('common:fleet.inspectorCabinMassTitle')}
                    </div>
                    {realAc ? (
                      <>
                        <div className="font-mono text-[var(--text-primary)] tabular-nums">
                          {t('common:fleet.inspectorSeatsDefaultMax', {
                            defaultSeats: formatIntegerCount(realAc.economySeats, locale),
                            maxExit: formatIntegerCount(realAc.maxExitSeats, locale),
                          })}
                        </div>
                        <div className="font-mono text-[11px] text-[var(--text-secondary)] tabular-nums">
                          {t('common:fleet.inspectorCabinDims', {
                            lengthCm: formatIntegerCount(realAc.cabinLengthCm, locale),
                            widthCm: formatIntegerCount(realAc.cabinWidthCm, locale),
                            aisles: realAc.aisleCount,
                            abreast: realAc.standardEconomyAbreast,
                          })}
                        </div>
                        <div className="font-mono text-[11px] text-[var(--text-primary)] tabular-nums">
                          {t('common:fleet.inspectorMassSpec', {
                            oew: formatIntegerCount(realAc.operatingEmptyWeightKg, locale),
                            mzfw: formatIntegerCount(realAc.maxZeroFuelWeightKg, locale),
                            mtow: formatIntegerCount(realAc.maxTakeoffWeightKg, locale),
                          })}
                        </div>
                        <div className="font-mono text-[11px] text-[var(--text-secondary)] tabular-nums">
                          {t('common:fleet.inspectorMaxFuel', {
                            fuel: formatIntegerCount(realAc.maxFuelCapacityKg, locale),
                          })}
                        </div>
                      </>
                    ) : (
                      <>
                        <div className="font-mono text-[var(--text-primary)] tabular-nums">
                          {t('common:fleet.configuredSeatsSummary', {
                            seats: formatIntegerCount(inspectedAircraft.economySeats, locale),
                          })}
                        </div>
                        <div className="text-[11px] text-[var(--text-secondary)]">
                          {t('common:fleet.inspectorNoDataLegacy')}
                        </div>
                      </>
                    )}
                  </div>

                  {/* Range & Sea-Level Airfield Specs */}
                  <div className="space-y-1 rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2.5">
                    <div className="text-[11px] font-semibold text-[var(--text-secondary)]">
                      {t('common:fleet.inspectorAirfieldRangeTitle')}
                    </div>
                    <div className="font-mono text-[var(--text-primary)] tabular-nums">
                      {formatDistanceKm(inspectedAircraft.rangeMeters, locale)}
                      {inspectedAircraft.maxFuelRangeMeters !== undefined
                        ? ` · ${t('common:fleet.maxFuelRangeShort', {
                            range: formatDistanceKm(inspectedAircraft.maxFuelRangeMeters, locale),
                          })}`
                        : ''}
                    </div>
                    <div className="font-mono text-[11px] text-[var(--text-primary)] tabular-nums">
                      {inspectedAircraft.takeoffRunwayMtowSlMeters !== undefined &&
                      inspectedAircraft.landingRunwayMlwSlMeters !== undefined
                        ? t('common:fleet.inspectorRunwaysSl', {
                            to: formatIntegerCount(
                              inspectedAircraft.takeoffRunwayMtowSlMeters,
                              locale,
                            ),
                            ldg: formatIntegerCount(
                              inspectedAircraft.landingRunwayMlwSlMeters,
                              locale,
                            ),
                          })
                        : t('common:fleet.inspectorMinRunway', {
                            meters: formatIntegerCount(
                              inspectedAircraft.minRunwayLengthMeters,
                              locale,
                            ),
                          })}
                    </div>
                    <div className="text-[11px] text-[var(--text-secondary)]">
                      {inspectedAircraft.highPlateauCertified
                        ? t('common:fleet.inspectorPlateauNoteCertified')
                        : t('common:fleet.inspectorPlateauNoteUncertified')}
                    </div>
                    {deliveryBaseAirport && baseCompat && (
                      <div
                        className={`text-[11px] font-medium ${
                          baseCompat.compatible
                            ? 'text-[var(--status-positive)]'
                            : 'text-[var(--status-warning)]'
                        }`}
                      >
                        {baseCompat.compatible
                          ? t('common:fleet.inspectorBaseCompatOk', {
                              iata: deliveryBaseAirport.iataCode,
                              runway: formatIntegerCount(
                                deliveryBaseAirport.longestRunwayMeters,
                                locale,
                              ),
                            })
                          : baseCompat.reason === 'HIGH_PLATEAU_UNCERTIFIED'
                            ? t('common:fleet.inspectorBaseCompatHighPlateau', {
                                iata: deliveryBaseAirport.iataCode,
                                elevation: formatIntegerCount(
                                  deliveryBaseAirport.elevationMeters,
                                  locale,
                                ),
                              })
                            : t('common:fleet.inspectorBaseCompatWarn', {
                                iata: deliveryBaseAirport.iataCode,
                                runway: formatIntegerCount(
                                  deliveryBaseAirport.longestRunwayMeters,
                                  locale,
                                ),
                              })}
                      </div>
                    )}
                  </div>

                  {/* Acquisition & Operating Cost */}
                  <div className="space-y-1 rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2.5">
                    <div className="text-[11px] font-semibold text-[var(--text-secondary)]">
                      {t('common:fleet.inspectorEconomicsTitle')}
                    </div>
                    <div className="font-mono text-sm font-semibold text-[var(--text-primary)] tabular-nums">
                      {formatDecimalCentsString(inspectedAircraft.purchasePriceCents, locale)}
                    </div>
                    <div
                      data-testid="aircraft-inspector-cash-after"
                      className={`font-mono text-[11px] font-medium tabular-nums ${
                        cashRemainingCents >= 0n
                          ? 'text-[var(--status-positive)]'
                          : 'text-[var(--status-negative)]'
                      }`}
                    >
                      {t('common:fleet.inspectorCashAfterPurchase', {
                        amount: formatDecimalCentsString(cashRemainingCents, locale),
                      })}
                    </div>
                    <div className="font-mono text-[11px] text-[var(--text-primary)] tabular-nums">
                      {formatDecimalCentsString(hourlyTotal, locale)} / hr (
                      {t('common:fleet.inspectorHourlyBreakdown', {
                        crew: formatDecimalCentsString(
                          inspectedAircraft.crewCentsPerBlockHour,
                          locale,
                        ),
                        maint: formatDecimalCentsString(
                          inspectedAircraft.maintenanceCentsPerBlockHour,
                          locale,
                        ),
                      })}
                      )
                    </div>
                    <div className="text-[10px] text-[var(--text-secondary)]">
                      {t('common:fleet.inspectorCatalogEstimateNote')}
                    </div>
                  </div>
                </div>

                {isV1Positioning && inspectedCommonalityImpact && (
                  <div
                    data-testid="inspector-commonality-panel"
                    className="flex flex-wrap items-center justify-between gap-3 rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-3 py-2.5"
                  >
                    <div className="space-y-1">
                      <div className="text-[11px] font-semibold text-[var(--text-secondary)]">
                        {t('common:commonality.inspectorTitle')}
                      </div>
                      <AircraftLineageBadges
                        aircraftType={inspectedAircraft}
                        testId="inspector-lineage-badges"
                      />
                    </div>
                    <div className="flex flex-wrap items-center gap-3">
                      <MarginalCommonalityBadge
                        impact={inspectedCommonalityImpact}
                        testId="inspector-commonality-impact"
                      />
                      <div className="font-mono text-[11px] text-[var(--text-secondary)] tabular-nums">
                        <div>
                          {t('common:commonality.inspectorMaintTransition', {
                            before: formatMultiplierFromBps(
                              inspectedCommonalityImpact.before.maintCommonalityMultiplierBps,
                            ),
                            after: formatMultiplierFromBps(
                              inspectedCommonalityImpact.after.maintCommonalityMultiplierBps,
                            ),
                          })}
                        </div>
                        <div>
                          {t('common:commonality.inspectorCrewTransition', {
                            before: formatMultiplierFromBps(
                              inspectedCommonalityImpact.before.crewCommonalityMultiplierBps,
                            ),
                            after: formatMultiplierFromBps(
                              inspectedCommonalityImpact.after.crewCommonalityMultiplierBps,
                            ),
                          })}
                        </div>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            );
          })()}
        </PanelCard>
      )}

      <PanelCard
        title={t('common:fleet.catalogTitle')}
        actions={
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <label htmlFor="fleet-delivery-base" className="text-[var(--text-secondary)]">
              {t('common:fleet.baseSelectLabel')}
            </label>
            <div className="w-64">
              <AirportPicker
                id="fleet-delivery-base"
                testId="fleet-delivery-base"
                ariaLabel={t('common:fleet.baseSelectLabel')}
                airports={airports}
                value={effectiveDeliveryBaseId}
                locale={locale}
                compact
                ownedBaseIds={deliveryBaseScope.ownedBaseIds}
                plannedBaseIds={deliveryBaseScope.plannedOnlyBaseIds}
                recentAirportIds={recentAirportIds}
                evaluateEligibility={evaluateDeliveryBaseEligibility}
                isAirportEligible={isDeliveryBaseEligible}
                onChange={(nextId) => {
                  buyContextRef.current.effectiveDeliveryBaseId = nextId;
                  setBaseAirportId(nextId);
                  recordRecentAirport(asAirportId(nextId));
                }}
                onPickOnMap={() => {
                  startMapPick({
                    mode: 'single',
                    title: t('common:mapPick.deliveryBaseTitle'),
                    instruction: t('common:mapPick.deliveryBaseInstruction'),
                    initialSelectedIds: effectiveDeliveryBaseId
                      ? [asAirportId(effectiveDeliveryBaseId)]
                      : [],
                    eligibleAirportIds: deliveryEligibleSet,
                    defaultIneligibleReason: t('common:airportPicker.ineligibleNotOperatingBase'),
                    onConfirm: (pickedIds: readonly AirportId[]) => {
                      const picked = pickedIds[0];
                      if (picked) {
                        buyContextRef.current.effectiveDeliveryBaseId = picked;
                        setBaseAirportId(picked);
                      }
                    },
                  });
                }}
              />
            </div>
            <button
              type="button"
              data-testid="fleet-open-base-link"
              onClick={() => {
                setActiveScreen('airports');
              }}
              className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-2.5 py-1 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)]"
            >
              {t('common:fleet.openNewBaseLink')}
            </button>
            <button
              type="button"
              data-testid="aircraft-view-fleet-btn"
              onClick={() => {
                setActiveScreen('fleet');
              }}
              className="at-accent-outline rounded-[4px] border px-2.5 py-1 text-xs font-semibold"
            >
              {t('common:fleet.viewFleetAction')}
            </button>
          </div>
        }
      >
        {fleetQuery.isLoading ? (
          <p className="text-sm text-[var(--text-secondary)]">{t('common:states.loading')}</p>
        ) : (
          <AircraftMarketPicker
            aircraftTypes={aircraftTypes}
            locale={locale}
            actionMode="buy"
            inspectedTypeId={inspectedAircraft?.id ?? null}
            actionPending={submitMutation.isPending}
            availableCashCents={availableCashCents}
            deliveryBaseAirport={deliveryBaseAirport}
            showCommonality={isV1Positioning}
            activeFleetTypes={activeDeliveredFleetTypes}
            onAction={handleBuyAircraft}
            onInspect={handleInspectAircraft}
          />
        )}
      </PanelCard>
    </div>
  );
}

interface OwnedFleetWorkspaceProps {
  readonly world: WorldSummaryResponse;
  readonly locale: SupportedLocale;
  readonly onOpenQueuedPlans?: () => void;
}

function OwnedFleetWorkspace({ world, locale, onOpenQueuedPlans }: OwnedFleetWorkspaceProps) {
  const { t } = useTranslation(['common', 'errors']);
  const { t: tCommon } = useTranslation('common');
  const setActiveScreen = useAppStore((s) => s.setActiveScreen);
  const openTailSchedule = useAppStore((s) => s.openTailSchedule);
  const setLastError = useAppStore((s) => s.setLastError);
  const recentAirportIds = useAppStore((s) => s.recentAirportIds);
  const recordRecentAirport = useAppStore((s) => s.recordRecentAirport);
  const startMapPick = useAppStore((s) => s.startMapPick);
  const suspendedForMapPick = useAppStore((s) => s.suspendedForMapPick);
  const timeFormat = useAppStore((s) => s.timeFormat);
  const tzMode = useAppStore((s) => s.timetableTimezoneMode);
  const isRealtime = resolveWorldClockMode(world.settings) === 'realtime';
  const isV1Positioning = resolveCarrierPositioningMode(world.settings) === 'v1';
  const liveTailStateById = useRealtimeStore((s) =>
    isRealtime && s.worldId === world.worldId ? s.tailStateById : null,
  );
  const liveOwnInFlightByTailId = useRealtimeStore((s) =>
    isRealtime && s.worldId === world.worldId ? s.ownInFlightByTailId : null,
  );
  const liveCashCents = useRealtimeStore((s) =>
    isRealtime && s.worldId === world.worldId && s.playerHud ? s.playerHud.cashCents : null,
  );

  const ownedBaseIds = useMemo(
    () =>
      world.player.operatingBaseIds.length > 0
        ? world.player.operatingBaseIds
        : [world.player.homeAirportId],
    [world.player.homeAirportId, world.player.operatingBaseIds],
  );
  const ownedBaseSet = useMemo(() => new Set<string>(ownedBaseIds), [ownedBaseIds]);

  const [baseFilter, setBaseFilter] = useState<string>('ALL');
  const [notice, setNotice] = useState<string | null>(null);
  const [configuringAircraftId, setConfiguringAircraftId] = useState<string | null>(null);
  const [configuringPlannedKey, setConfiguringPlannedKey] = useState<string | null>(null);
  const [cabinServerError, setCabinServerError] = useState<string | null>(null);
  const [rebaseTargetByAircraftId, setRebaseTargetByAircraftId] = useState<
    Record<string, string>
  >({});
  const [plannedBaseDraftByKey, setPlannedBaseDraftByKey] = useState<
    Record<string, string>
  >({});
  const [plannedBaseErrorByKey, setPlannedBaseErrorByKey] = useState<
    Record<string, string>
  >({});

  const queryClient = useQueryClient();
  const fleetQuery = useFleetQuery(world.worldId, world.stateVersion);
  const airportsQuery = useAirportsQuery(world.worldId, world.stateVersion);
  const routesQuery = useRoutesQuery(world.worldId, world.stateVersion, 'own');
  const planProjectionQuery = usePlanProjectionQuery(
    isRealtime ? null : world.worldId,
    world.stateVersion,
    world.planQueueRevision ?? 0,
  );
  const submitMutation = useSubmitCommandBatchMutation(world.worldId);
  const amendMutation = useAmendCommandBatchMutation(world.worldId);

  const pendingPlans = useMemo(
    () => planProjectionQuery.data?.pendingPlans ?? [],
    [planProjectionQuery.data?.pendingPlans],
  );

  // Eligible bases for filtering include both committed operating bases and queued EstablishBase plans
  const deliveryBaseScope = useMemo(
    () =>
      computeEligibleBaseIdsForPlan({
        committedOperatingBaseIds: ownedBaseIds,
        homeAirportId: world.player.homeAirportId,
        pendingPlans,
        targetPlanId: null,
      }),
    [ownedBaseIds, pendingPlans, world.player.homeAirportId],
  );
  const deliveryEligibleSet = useMemo(
    () => new Set<string>(deliveryBaseScope.allEligibleBaseIds),
    [deliveryBaseScope.allEligibleBaseIds],
  );

  const fleetEligibilityResults = useMemo<{
    readonly eligible: AirportEligibilityResult;
    readonly notOwnedAtPlanOrder: AirportEligibilityResult;
    readonly notOwnedActiveBase: AirportEligibilityResult;
    readonly zeroCapacityRunway: AirportEligibilityResult;
    readonly highPlateauUncertified: AirportEligibilityResult;
    readonly runwayTooShort: AirportEligibilityResult;
  }>(
    () => ({
      eligible: { eligible: true },
      notOwnedAtPlanOrder: {
        eligible: false,
        badgeLabel: t('common:airportPicker.badgeNotBase'),
        badgeTone: 'warning',
        reason: t('common:airportPicker.ineligibleNotOwnedAtPlanOrder'),
      },
      notOwnedActiveBase: {
        eligible: false,
        badgeLabel: t('common:airportPicker.badgeNotBase'),
        badgeTone: 'warning',
        reason: t('common:airportPicker.ineligibleNotOwnedActiveBase'),
      },
      zeroCapacityRunway: {
        eligible: false,
        badgeLabel: t('common:airportPicker.badgeRunwayIncompatible'),
        badgeTone: 'danger',
        reason: t('common:airportPicker.ineligibleZeroCapacity'),
      },
      highPlateauUncertified: {
        eligible: false,
        badgeLabel: t('common:airportPicker.badgeHighPlateauUncertified'),
        badgeTone: 'danger',
        reason: t('common:airportPicker.ineligibleHighPlateauUncertified'),
      },
      runwayTooShort: {
        eligible: false,
        badgeLabel: t('common:airportPicker.badgeRunwayIncompatible'),
        badgeTone: 'danger',
        reason: t('common:airportPicker.ineligibleRunwayTooShort'),
      },
    }),
    [t],
  );

  const effectiveBaseFilter =
    baseFilter === 'ALL' || deliveryEligibleSet.has(baseFilter) ? baseFilter : 'ALL';

  const resolveExpectedVersion = () =>
    isRealtime ? resolveLiveExpectedVersion(world.worldId, world.stateVersion) : world.stateVersion;
  const nextIdSuffix = () => createFleetSuffix(resolveExpectedVersion());

  const formatReceiptNotice = (
    receipt: SubmitCommandBatchResponse,
    ac: OwnAircraftView,
    immediateText: string,
    iataLookup: ReadonlyMap<string, string>,
  ): string => {
    if (!isRealtime) {
      return t('common:fleet.batchQueuedNotice', {
        batchId: receipt.batchId,
        status: t(`common:batchStatus.${receipt.status}`),
      });
    }
    const staged = receipt.stagedTransitions?.[0];
    if (staged) {
      const desc = describePendingTailTransition(
        tCommon,
        staged.transition,
        {
          aircraftId: ac.id,
          maintenanceBaseId: ac.maintenanceBaseId,
          currentAirportId: ac.currentAirportId,
          groundOccupancyUntilMinute: ac.groundOccupancyUntilMinute,
          operationalState: ac.operationalState,
          pendingTransition: staged.transition,
          inFlightOccurrence: ac.inFlightOccurrence,
        },
        iataLookup,
      );
      return t('common:realtime.fleet.transitionStagedNotice', {
        aircraftId: ac.id,
        summary: desc.badgeLabel,
      });
    }
    return immediateText;
  };

  const handleSellAircraft = async (ac: OwnAircraftView) => {
    setLastError(null);
    setNotice(null);
    const expectedVersion = resolveExpectedVersion();
    const suffix = createFleetSuffix(expectedVersion);
    try {
      const receipt = await submitMutation.mutateAsync({
        id: asBatchId(`batch-sell-${suffix}`),
        commands: [
          {
            id: asCommandId(`cmd-sell-${suffix}`),
            worldId: world.worldId,
            airlineId: world.playerAirlineId,
            expectedVersion,
            command: {
              kind: 'SellAircraft',
              aircraftId: asAircraftId(ac.id),
            },
          },
        ],
      });
      setNotice(
        formatReceiptNotice(
          receipt,
          ac,
          t('common:realtime.fleet.soldImmediateNotice', { aircraftId: ac.id }),
          iataByAirportId,
        ),
      );
    } catch (err) {
      if (err instanceof ApiClientError) {
        setLastError(err.toEnvelopeError());
      } else {
        setLastError({ code: 'INTERNAL_ERROR', message: String(err) });
      }
    }
  };

  const handleRetireAircraft = async (ac: OwnAircraftView) => {
    setLastError(null);
    setNotice(null);
    const expectedVersion = resolveExpectedVersion();
    const suffix = createFleetSuffix(expectedVersion);
    const nextBoundary = fleetQuery.data?.nextBoundaryMinute ?? world.simMinute;
    const effectiveMinute = Math.max(
      nextBoundary,
      ac.earliestUnfrozenTransitionMinute ?? nextBoundary,
    );
    try {
      const receipt = await submitMutation.mutateAsync({
        id: asBatchId(`batch-retire-${suffix}`),
        commands: [
          {
            id: asCommandId(`cmd-retire-${suffix}`),
            worldId: world.worldId,
            airlineId: world.playerAirlineId,
            expectedVersion,
            command: {
              kind: 'RetireAircraft',
              aircraftId: asAircraftId(ac.id),
              effectiveFromMinute: effectiveMinute,
            },
          },
        ],
      });
      setNotice(
        t('common:fleet.batchQueuedNotice', {
          batchId: receipt.batchId,
          status: t(`common:batchStatus.${receipt.status}`),
        }),
      );
    } catch (err) {
      if (err instanceof ApiClientError) {
        setLastError(err.toEnvelopeError());
      } else {
        setLastError({ code: 'INTERNAL_ERROR', message: String(err) });
      }
    }
  };

  const handleReconfigureCabin = async (ac: OwnAircraftView, cabinConfig: AircraftCabinConfig) => {
    setLastError(null);
    setNotice(null);
    setCabinServerError(null);
    const expectedVersion = resolveExpectedVersion();
    const suffix = createFleetSuffix(expectedVersion);
    try {
      const receipt = await submitMutation.mutateAsync({
        id: asBatchId(`batch-cabin-${suffix}`),
        commands: [
          {
            id: asCommandId(`cmd-cabin-${suffix}`),
            worldId: world.worldId,
            airlineId: world.playerAirlineId,
            expectedVersion,
            command: {
              kind: 'ReconfigureAircraftCabin',
              aircraft: { aircraftId: asAircraftId(ac.id) },
              cabinConfig,
            },
          },
        ],
      });
      setConfiguringAircraftId(null);
      setNotice(
        formatReceiptNotice(
          receipt,
          ac,
          t('common:realtime.fleet.cabinAppliedImmediateNotice', { aircraftId: ac.id }),
          iataByAirportId,
        ),
      );
    } catch (err) {
      if (err instanceof ApiClientError) {
        setCabinServerError(translateApiError(t, err.toEnvelopeError(), locale));
        setLastError(err.toEnvelopeError());
      } else {
        setCabinServerError(String(err));
        setLastError({ code: 'INTERNAL_ERROR', message: String(err) });
      }
    }
  };

  const handleAmendPlannedCabin = async (
    pf: PlannedAircraftView,
    acType: AircraftTypeFixture,
    cabinConfig: AircraftCabinConfig,
  ) => {
    setLastError(null);
    setNotice(null);
    setCabinServerError(null);
    const parentPlan = pendingPlans.find((p) => p.batchId === pf.planId);
    if (!parentPlan) {
      setCabinServerError(t('common:fleet.pendingPlanMissingError'));
      return;
    }
    const suffix = nextIdSuffix();
    const amendedBatch = compilePendingAircraftBatchAmendment({
      parentPlan,
      batchRef: pf.batchRef,
      aircraftType: acType,
      worldId: world.worldId,
      airlineId: world.playerAirlineId,
      expectedVersion: world.stateVersion,
      commandTag: suffix,
      nextCabinConfig: cabinConfig,
    });
    try {
      const expectedQueueRevision = getTrackedPlanQueueRevision(
        queryClient,
        world.worldId,
        world.stateVersion,
        planProjectionQuery.data?.planQueueRevision ?? world.planQueueRevision ?? 0,
      );
      const receipt = await amendMutation.mutateAsync({
        batchId: parentPlan.batchId,
        payload: {
          expectedWorldVersion: world.stateVersion,
          expectedQueueRevision,
          expectedPlanRevision: parentPlan.planRevision,
          ...(parentPlan.label ? { label: parentPlan.label } : {}),
          batch: amendedBatch,
        },
      });
      setConfiguringPlannedKey(null);
      setNotice(
        t('common:fleet.pendingCabinAmendedNotice', {
          ref: pf.batchRef,
          batchId: receipt.batchId,
        }),
      );
    } catch (err) {
      if (err instanceof ApiClientError) {
        const msg = translateApiError(t, err.toEnvelopeError(), locale);
        setCabinServerError(msg);
        setLastError(err.toEnvelopeError());
      } else {
        setCabinServerError(String(err));
        setLastError({ code: 'INTERNAL_ERROR', message: String(err) });
      }
    }
  };

  const handleAmendPlannedBase = async (
    pf: PlannedAircraftView,
    acType: AircraftTypeFixture,
    nextBaseId: AirportId,
  ) => {
    setLastError(null);
    setNotice(null);
    setPlannedBaseErrorByKey((prev) => {
      if (!(pf.planningKey in prev)) return prev;
      return Object.fromEntries(
        Object.entries(prev).filter(([k]) => k !== pf.planningKey),
      );
    });
    const parentPlan = pendingPlans.find((p) => p.batchId === pf.planId);
    if (!parentPlan) {
      setPlannedBaseErrorByKey((prev) => ({
        ...prev,
        [pf.planningKey]: t('common:fleet.pendingPlanMissingError'),
      }));
      return;
    }
    const suffix = nextIdSuffix();
    const amendedBatch = compilePendingAircraftBatchAmendment({
      parentPlan,
      batchRef: pf.batchRef,
      aircraftType: acType,
      worldId: world.worldId,
      airlineId: world.playerAirlineId,
      expectedVersion: world.stateVersion,
      commandTag: suffix,
      nextBaseId,
    });
    try {
      const expectedQueueRevision = getTrackedPlanQueueRevision(
        queryClient,
        world.worldId,
        world.stateVersion,
        planProjectionQuery.data?.planQueueRevision ?? world.planQueueRevision ?? 0,
      );
      const receipt = await amendMutation.mutateAsync({
        batchId: parentPlan.batchId,
        payload: {
          expectedWorldVersion: world.stateVersion,
          expectedQueueRevision,
          expectedPlanRevision: parentPlan.planRevision,
          ...(parentPlan.label ? { label: parentPlan.label } : {}),
          batch: amendedBatch,
        },
      });
      setPlannedBaseDraftByKey((prev) =>
        Object.fromEntries(Object.entries(prev).filter(([k]) => k !== pf.planningKey)),
      );
      const nextAp = airportById.get(nextBaseId);
      setNotice(
        t('common:fleet.pendingBaseAmendedNotice', {
          ref: pf.batchRef,
          base: nextAp ? nextAp.iataCode : nextBaseId,
          batchId: receipt.batchId,
        }),
      );
    } catch (err) {
      if (err instanceof ApiClientError) {
        const msg = translateApiError(t, err.toEnvelopeError(), locale);
        setPlannedBaseErrorByKey((prev) => ({
          ...prev,
          [pf.planningKey]: msg,
        }));
        setLastError(err.toEnvelopeError());
      } else {
        setPlannedBaseErrorByKey((prev) => ({
          ...prev,
          [pf.planningKey]: String(err),
        }));
        setLastError({ code: 'INTERNAL_ERROR', message: String(err) });
      }
    }
  };

  const handleUnassignSchedule = async (ac: OwnAircraftView) => {
    setLastError(null);
    setNotice(null);
    const expectedVersion = resolveExpectedVersion();
    const suffix = createFleetSuffix(expectedVersion);
    const nextBoundary = isRealtime
      ? world.simMinute
      : (fleetQuery.data?.nextBoundaryMinute ?? world.simMinute);
    const effectiveMinute = isRealtime
      ? world.simMinute
      : Math.max(nextBoundary, ac.earliestUnfrozenTransitionMinute ?? nextBoundary);
    try {
      const receipt = await submitMutation.mutateAsync({
        id: asBatchId(`batch-unassign-${suffix}`),
        commands: [
          {
            id: asCommandId(`cmd-unassign-${suffix}`),
            worldId: world.worldId,
            airlineId: world.playerAirlineId,
            expectedVersion,
            command: {
              kind: 'SetAircraftSchedule',
              aircraft: { aircraftId: asAircraftId(ac.id) },
              revision: {
                revisionId: asRevisionId(`rev-clear-${ac.id}-${suffix}`),
                effectiveFromMinute: effectiveMinute,
                rotations: [],
              },
            },
          },
        ],
      });
      setNotice(
        formatReceiptNotice(
          receipt,
          ac,
          t('common:realtime.fleet.unassignedImmediateNotice', { aircraftId: ac.id }),
          iataByAirportId,
        ),
      );
    } catch (err) {
      if (err instanceof ApiClientError) {
        setLastError(err.toEnvelopeError());
      } else {
        setLastError({ code: 'INTERNAL_ERROR', message: String(err) });
      }
    }
  };

  const handleRebaseAircraft = async (
    ac: OwnAircraftView,
    targetBaseId: string,
    clearScheduleFirst: boolean,
  ) => {
    setLastError(null);
    setNotice(null);
    const expectedVersion = resolveExpectedVersion();
    const suffix = createFleetSuffix(expectedVersion);
    const nextBoundary = isRealtime
      ? world.simMinute
      : (fleetQuery.data?.nextBoundaryMinute ?? world.simMinute);
    const commands: CommandEnvelope[] = [];
    if (clearScheduleFirst) {
      commands.push({
        id: asCommandId(`cmd-clear-${suffix}`),
        worldId: world.worldId,
        airlineId: world.playerAirlineId,
        expectedVersion,
        command: {
          kind: 'SetAircraftSchedule',
          aircraft: { aircraftId: asAircraftId(ac.id) },
          revision: {
            revisionId: asRevisionId(`rev-rebase-clear-${ac.id}-${suffix}`),
            effectiveFromMinute: nextBoundary,
            rotations: [],
          },
        },
      });
    }
    commands.push({
      id: asCommandId(`cmd-rebase-${suffix}`),
      worldId: world.worldId,
      airlineId: world.playerAirlineId,
      expectedVersion,
      command: {
        kind: 'RebaseAircraft',
        aircraftId: asAircraftId(ac.id),
        newBaseId: asAirportId(targetBaseId),
      },
    });
    try {
      const receipt = await submitMutation.mutateAsync({
        id: asBatchId(`batch-rebase-${suffix}`),
        commands,
      });
      const targetCode = iataByAirportId.get(targetBaseId) ?? targetBaseId;
      setNotice(
        formatReceiptNotice(
          receipt,
          ac,
          t('common:realtime.fleet.rebasedImmediateNotice', {
            aircraftId: ac.id,
            base: targetCode,
          }),
          iataByAirportId,
        ),
      );
    } catch (err) {
      if (err instanceof ApiClientError) {
        setLastError(err.toEnvelopeError());
      } else {
        setLastError({ code: 'INTERNAL_ERROR', message: String(err) });
      }
    }
  };

  const handleRecallToBase = async (ac: OwnAircraftView) => {
    setLastError(null);
    setNotice(null);
    const expectedVersion = resolveExpectedVersion();
    try {
      const batch = buildRecallAircraftToBaseBatch({
        worldId: world.worldId,
        airlineId: world.playerAirlineId,
        expectedVersion,
        aircraftId: asAircraftId(ac.id),
      });
      const receipt = await submitMutation.mutateAsync(batch);
      const baseCode = iataByAirportId.get(ac.maintenanceBaseId) ?? ac.maintenanceBaseId;
      setNotice(
        formatReceiptNotice(
          receipt,
          ac,
          t('common:realtime.fleet.recalledNotice', {
            aircraftId: ac.id,
            base: baseCode,
          }),
          iataByAirportId,
        ),
      );
    } catch (err) {
      if (err instanceof ApiClientError) {
        setLastError(err.toEnvelopeError());
      } else {
        setLastError({ code: 'INTERNAL_ERROR', message: String(err) });
      }
    }
  };

  const handleCancelPendingTransition = async (ac: OwnAircraftView) => {
    setLastError(null);
    setNotice(null);
    const expectedVersion = resolveExpectedVersion();
    try {
      const batch = buildCancelPendingTransitionBatch({
        worldId: world.worldId,
        airlineId: world.playerAirlineId,
        expectedVersion,
        aircraftId: asAircraftId(ac.id),
      });
      await submitMutation.mutateAsync(batch);
      setNotice(
        t('common:realtime.fleet.transitionCanceledNotice', {
          aircraftId: ac.id,
        }),
      );
    } catch (err) {
      if (err instanceof ApiClientError) {
        setLastError(err.toEnvelopeError());
      } else {
        setLastError({ code: 'INTERNAL_ERROR', message: String(err) });
      }
    }
  };

  const aircraftTypes = useMemo(
    () => fleetQuery.data?.aircraftTypes ?? [],
    [fleetQuery.data?.aircraftTypes],
  );
  const aircraftTypeById = useMemo(() => {
    const map = new Map<string, AircraftTypeFixture>();
    for (const acType of aircraftTypes) {
      map.set(acType.id, acType);
    }
    return map;
  }, [aircraftTypes]);
  const ownedFleet = useMemo(() => {
    const raw = fleetQuery.data?.fleet ?? [];
    if (!isRealtime || !liveTailStateById || liveTailStateById.size === 0) {
      return raw;
    }
    return raw.map((ac) => {
      const live = liveTailStateById.get(ac.id);
      if (!live) return ac;
      const liveFl = liveOwnInFlightByTailId?.get(ac.id);
      const mergedInFlight =
        live.inFlightOccurrenceId === null
          ? null
          : liveFl
            ? {
                id: liveFl.occurrenceId,
                rotationId: asRotationId('ROT_LIVE'),
                serviceId: liveFl.serviceId,
                operatingAirlineId: ac.ownerAirlineId,
                originId: liveFl.originId,
                destinationId: liveFl.destinationId,
                departureMinute: liveFl.departureMinute,
                arrivalMinute: liveFl.arrivalMinute,
                capacity: liveFl.capacity,
                ...(liveFl.boardedPassengers !== undefined
                  ? { reservedSeats: liveFl.boardedPassengers }
                  : {}),
                ...(liveFl.isFerry !== undefined ? { isFerry: liveFl.isFerry } : {}),
              }
            : (ac.inFlightOccurrence ?? null);
      return {
        ...ac,
        maintenanceBaseId: live.maintenanceBaseId,
        currentAirportId: live.currentAirportId,
        groundOccupancyUntilMinute: live.groundOccupancyUntilMinute,
        operationalState: live.operationalState,
        pendingTransition: live.pendingTransition,
        inFlightOccurrence: mergedInFlight,
        inFlightOccurrenceId: live.inFlightOccurrenceId,
      };
    });
  }, [fleetQuery.data?.fleet, isRealtime, liveOwnInFlightByTailId, liveTailStateById]);
  const airports = useMemo(() => airportsQuery.data?.airports ?? [], [airportsQuery.data?.airports]);

  const airportById = useMemo(() => {
    const map = new Map<string, PublicAirportView>();
    for (const ap of airports) {
      map.set(ap.id, ap);
    }
    return map;
  }, [airports]);

  const iataByAirportId = useMemo(() => {
    const map = new Map<string, string>();
    for (const ap of airports) {
      map.set(ap.id, ap.iataCode);
    }
    return map;
  }, [airports]);

  const homeBaseAirport = airportById.get(world.player.homeAirportId);
  const displayUtcOffset =
    tzMode === 'base_local' ? (homeBaseAirport?.utcOffsetMinutes ?? 0) : 0;
  const displayTzLabel =
    tzMode === 'base_local'
      ? (homeBaseAirport?.iataCode ?? world.player.homeAirportId)
      : 'UTC';

  const ownServiceById = useMemo(() => {
    const map = new Map<string, { readonly originId: string; readonly destinationId: string }>();
    for (const svc of routesQuery.data?.services ?? []) {
      map.set(svc.id, { originId: svc.originId, destinationId: svc.destinationId });
    }
    for (const svc of planProjectionQuery.data?.plannedServices ?? []) {
      if (!map.has(svc.id)) {
        map.set(svc.id, { originId: svc.originId, destinationId: svc.destinationId });
      }
    }
    return map;
  }, [planProjectionQuery.data?.plannedServices, routesQuery.data?.services]);

  const computeBlockMapForType = useCallback(
    (acType: AircraftTypeFixture | undefined): ReadonlyMap<string, number> => {
      const cruiseKmh = acType?.cruiseKmh ?? 820;
      const map = new Map<string, number>();
      for (const [svcId, pair] of ownServiceById.entries()) {
        const orig = airportById.get(pair.originId);
        const dest = airportById.get(pair.destinationId);
        if (orig && dest) {
          map.set(svcId, estimateBlockMinutes(estimateDistanceMeters(orig, dest), cruiseKmh));
        }
      }
      return map;
    },
    [airportById, ownServiceById],
  );

  const translateSellBlocker = (
    code: AircraftActionBlockerCode,
    retirementEffectiveMinute: number | null,
  ): string => {
    switch (code) {
      case 'retiring':
        return t('common:fleet.blockerSellRetiring', {
          week: formatWeekNumber(retirementEffectiveMinute ?? world.simMinute),
        });
      case 'airborne':
        return t('common:fleet.blockerSellAirborne');
      case 'pending_rebase':
        return t('common:fleet.blockerSellPendingRebase');
      case 'frozen_or_booked':
        return t('common:fleet.blockerSellCommitments');
      case 'assigned_schedule':
        return t('common:fleet.blockerSellSchedule');
    }
  };

  const translateReconfigBlocker = (code: AircraftActionBlockerCode): string => {
    switch (code) {
      case 'retiring':
        return t('common:fleet.blockerReconfigRetiring');
      case 'airborne':
        return t('common:fleet.blockerReconfigAirborne');
      case 'assigned_schedule':
        return t('common:fleet.blockerReconfigSchedule');
      case 'frozen_or_booked':
      case 'pending_rebase':
        return t('common:fleet.blockerReconfigCommitments');
    }
  };

  const plannedFleet = useMemo(
    () => planProjectionQuery.data?.plannedFleet ?? [],
    [planProjectionQuery.data?.plannedFleet],
  );

  const configuringAircraft = useMemo(
    () =>
      configuringAircraftId
        ? (ownedFleet.find((ac) => ac.id === configuringAircraftId) ?? null)
        : null,
    [configuringAircraftId, ownedFleet],
  );
  const configuringAircraftType = useMemo(() => {
    if (!configuringAircraft) return null;
    const found = aircraftTypeById.get(configuringAircraft.typeId);
    return found && hasRealAircraftPhysics(found) ? found : null;
  }, [aircraftTypeById, configuringAircraft]);

  const configuringPlannedAircraft = useMemo(
    () =>
      configuringPlannedKey
        ? (plannedFleet.find((pf) => pf.planningKey === configuringPlannedKey) ?? null)
        : null,
    [configuringPlannedKey, plannedFleet],
  );
  const configuringPlannedType = useMemo(() => {
    if (!configuringPlannedAircraft) return null;
    const found = aircraftTypeById.get(configuringPlannedAircraft.typeId);
    return found && hasRealAircraftPhysics(found) ? found : null;
  }, [aircraftTypeById, configuringPlannedAircraft]);

  const filteredOwnedFleet = useMemo(() => {
    if (effectiveBaseFilter === 'ALL') return ownedFleet;
    return ownedFleet.filter((ac) => ac.maintenanceBaseId === effectiveBaseFilter);
  }, [effectiveBaseFilter, ownedFleet]);

  const fleetCommonality = useMemo(() => {
    if (!isV1Positioning) return null;
    if (fleetQuery.data?.fleet) {
      const activeList = fleetQuery.data.fleet
        .filter((ac) => ac.lifecycle !== 'sold')
        .map((ac) => aircraftTypeById.get(ac.typeId) ?? { id: ac.typeId });
      return computeFleetCommonalityMetrics(activeList);
    }
    return world.player.fleetCommonality ?? computeFleetCommonalityMetrics([]);
  }, [aircraftTypeById, fleetQuery.data?.fleet, isV1Positioning, world.player.fleetCommonality]);

  const maintMultiplierDisplay = useMemo(
    () =>
      fleetCommonality
        ? formatCommonalityMultiplierDisplay(
            fleetCommonality.maintCommonalityMultiplierBps,
            tCommon,
          )
        : null,
    [fleetCommonality, tCommon],
  );

  const crewMultiplierDisplay = useMemo(
    () =>
      fleetCommonality
        ? formatCommonalityMultiplierDisplay(fleetCommonality.crewCommonalityMultiplierBps, tCommon)
        : null,
    [fleetCommonality, tCommon],
  );

  const filteredPlannedFleet = useMemo(() => {
    if (effectiveBaseFilter === 'ALL') return plannedFleet;
    return plannedFleet.filter((ac) => ac.plannedBaseId === effectiveBaseFilter);
  }, [effectiveBaseFilter, plannedFleet]);

  const deliveryBaseAirports = useMemo(
    () => airports.filter((ap) => deliveryEligibleSet.has(ap.id)),
    [airports, deliveryEligibleSet],
  );

  const openScheduleForPlannedAircraft = (pf: PlannedAircraftView) => {
    openTailSchedule(`planned:${pf.planningKey}`);
  };

  return (
    <div className="space-y-4" data-testid="fleet-screen">
      {notice && (
        <div
          data-testid="fleet-batch-notice"
          className="rounded-[5px] border border-[var(--status-positive)]/55 bg-[var(--status-positive)]/14 px-3 py-2 text-xs text-[#A7DFBF]"
        >
          {notice}
        </div>
      )}

      {/* Planned Purchases (Accepted Queued Plans) */}
      {isV1Positioning && fleetCommonality && maintMultiplierDisplay && crewMultiplierDisplay && (
        <PanelCard
          title={tCommon('commonality.fleetSummaryTitle')}
          testId="fleet-commonality-summary"
          actions={
            <StatusBadge
              tone={
                fleetCommonality.activeAircraftCount === 0
                  ? 'neutral'
                  : fleetCommonality.maintCommonalityMultiplierBps <= 10_000 &&
                      fleetCommonality.crewCommonalityMultiplierBps <= 10_200
                    ? 'success'
                    : 'warning'
              }
              label={tCommon('commonality.activeFleetBadge', {
                count: fleetCommonality.activeAircraftCount,
              })}
            />
          }
        >
          <div className="grid grid-cols-2 gap-2.5 text-xs sm:grid-cols-5">
            <div
              data-testid="fleet-commonality-families"
              className="rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-3 py-2"
            >
              <div className="text-[11px] text-[var(--text-secondary)]">
                {tCommon('commonality.activeFamiliesMetric')}
              </div>
              <div className="mt-0.5 font-mono text-base font-bold text-[var(--text-primary)] tabular-nums">
                {String(fleetCommonality.activeMaintenanceFamilyCount)}
              </div>
            </div>
            <div
              data-testid="fleet-commonality-models"
              className="rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-3 py-2"
            >
              <div className="text-[11px] text-[var(--text-secondary)]">
                {tCommon('commonality.activeModelsMetric')}
              </div>
              <div className="mt-0.5 font-mono text-base font-bold text-[var(--text-primary)] tabular-nums">
                {String(fleetCommonality.activeModelCount)}
              </div>
            </div>
            <div
              data-testid="fleet-commonality-cockpits"
              className="rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-3 py-2"
            >
              <div className="text-[11px] text-[var(--text-secondary)]">
                {tCommon('commonality.activeCockpitsMetric')}
              </div>
              <div className="mt-0.5 font-mono text-base font-bold text-[var(--text-primary)] tabular-nums">
                {String(fleetCommonality.activeCockpitGroupCount)}
              </div>
            </div>
            <div
              data-testid="fleet-maint-multiplier"
              className="rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-3 py-2"
            >
              <div className="text-[11px] text-[var(--text-secondary)]">
                {tCommon('commonality.maintMultiplierMetric')}
              </div>
              <div
                className={`mt-0.5 font-mono text-sm font-bold tabular-nums ${
                  maintMultiplierDisplay.tone === 'success'
                    ? 'text-[var(--status-positive)]'
                    : maintMultiplierDisplay.tone === 'danger'
                      ? 'text-[var(--status-negative)]'
                      : maintMultiplierDisplay.tone === 'warning'
                        ? 'text-[#FDE68A]'
                        : 'text-[var(--text-primary)]'
                }`}
              >
                {maintMultiplierDisplay.fullText}
              </div>
            </div>
            <div
              data-testid="fleet-crew-multiplier"
              className="rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-3 py-2 col-span-2 sm:col-span-1"
            >
              <div className="text-[11px] text-[var(--text-secondary)]">
                {tCommon('commonality.crewMultiplierMetric')}
              </div>
              <div
                className={`mt-0.5 font-mono text-sm font-bold tabular-nums ${
                  crewMultiplierDisplay.tone === 'success'
                    ? 'text-[var(--status-positive)]'
                    : crewMultiplierDisplay.tone === 'danger'
                      ? 'text-[var(--status-negative)]'
                      : crewMultiplierDisplay.tone === 'warning'
                        ? 'text-[#FDE68A]'
                        : 'text-[var(--text-primary)]'
                }`}
              >
                {crewMultiplierDisplay.fullText}
              </div>
            </div>
          </div>
        </PanelCard>
      )}

      {/* Planned Purchases (Accepted Queued Plans) */}
      {plannedFleet.length > 0 && (
        <PanelCard
          title={t('common:fleet.plannedTitle', { count: filteredPlannedFleet.length })}
          testId="planned-fleet-panel"
          actions={
            onOpenQueuedPlans ? (
              <button
                type="button"
                data-testid="planned-fleet-open-queue-btn"
                onClick={onOpenQueuedPlans}
                className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-2.5 py-1 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)]"
              >
                {t('common:fleet.manageQueuedPlansAction')}
              </button>
            ) : undefined
          }
        >
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs" data-testid="planned-fleet-table">
              <thead className="border-b border-[var(--border-subtle)] text-[var(--text-secondary)]">
                <tr>
                  <th className="py-2 pr-3">{t('common:fleet.colPlannedRef')}</th>
                  <th className="py-2 pr-3">{t('common:fleet.colModel')}</th>
                  <th className="py-2 pr-3">{t('common:fleet.colCabin')}</th>
                  <th className="py-2 pr-3">{t('common:fleet.colPlannedBase')}</th>
                  <th className="py-2 pr-3">{t('common:fleet.colEffectiveWeek')}</th>
                  <th className="py-2 pr-3">{t('common:fleet.colPrice')}</th>
                  <th className="py-2">{t('common:fleet.colOwnedActions')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]/70">
                {filteredPlannedFleet.map((pf) => {
                  const acType = aircraftTypeById.get(pf.typeId);
                  const realType = acType && hasRealAircraftPhysics(acType) ? acType : null;
                  const resolvedCabin = realType
                    ? resolveAircraftCabinConfig(realType, pf.cabinConfig)
                    : null;
                  const cabinStats =
                    realType && resolvedCabin
                      ? computeConfiguredCabinStats(realType, resolvedCabin.sections)
                      : null;
                  const baseAirport = airportById.get(pf.plannedBaseId);
                  const refitCents = parseDecimalBigInt(pf.cabinRefitCostCents);
                  const totalCost = parseDecimalBigInt(pf.purchasePriceCents) + refitCents;

                  const planBaseScope = computeEligibleBaseIdsForPlan({
                    committedOperatingBaseIds: ownedBaseIds,
                    homeAirportId: world.player.homeAirportId,
                    pendingPlans,
                    targetPlanId: pf.planId,
                  });
                  const planEligibleBaseSet = new Set<string>(planBaseScope.allEligibleBaseIds);
                  const draftTargetBaseId = plannedBaseDraftByKey[pf.planningKey] ?? pf.plannedBaseId;
                  const hasPendingBaseDraft = draftTargetBaseId !== pf.plannedBaseId;
                  const baseAmendError = plannedBaseErrorByKey[pf.planningKey] ?? null;

                  const isPlannedBaseEligible = (ap: PublicAirportView): boolean => {
                    if (!planEligibleBaseSet.has(ap.id)) return false;
                    if (acType) {
                      return checkBaseAirportAircraftCompatibility(ap, acType, pf.cabinConfig)
                        .compatible;
                    }
                    return true;
                  };

                  const evaluatePlannedBaseEligibility = (
                    ap: PublicAirportView,
                  ): AirportEligibilityResult => {
                    if (!planEligibleBaseSet.has(ap.id)) {
                      return fleetEligibilityResults.notOwnedAtPlanOrder;
                    }
                    if (acType) {
                      const compat = checkBaseAirportAircraftCompatibility(
                        ap,
                        acType,
                        pf.cabinConfig,
                      );
                      if (!compat.compatible) {
                        return compat.reason === 'ZERO_AIRPORT_CAPACITY'
                          ? fleetEligibilityResults.zeroCapacityRunway
                          : compat.reason === 'HIGH_PLATEAU_UNCERTIFIED'
                            ? fleetEligibilityResults.highPlateauUncertified
                            : fleetEligibilityResults.runwayTooShort;
                      }
                    }
                    return fleetEligibilityResults.eligible;
                  };

                  const selectedDraftAirport = airportById.get(draftTargetBaseId);
                  const selectedDraftCompat =
                    acType && selectedDraftAirport
                      ? evaluatePlannedBaseEligibility(selectedDraftAirport)
                      : fleetEligibilityResults.eligible;

                  return (
                    <tr key={pf.planningKey} data-testid={`planned-aircraft-row-${pf.batchRef}`}>
                      <td className="py-2 pr-3 align-top">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-mono font-semibold text-[var(--accent)]">
                            {pf.batchRef}
                          </span>
                          <StatusBadge
                            tone="warning"
                            label={t('common:fleet.statusPlannedDelivery')}
                          />
                        </div>
                        <div className="font-mono text-[11px] text-[var(--text-secondary)]">
                          {pf.planId}
                        </div>
                      </td>
                      <td className="py-2 pr-3 align-top text-[var(--text-primary)]">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-medium">{acType ? acType.name : pf.typeId}</span>
                          {acType?.highPlateauCertified && (
                            <AviationStatusIcon
                              category="high_plateau"
                              variant="certified"
                              size={13}
                              title={t('common:fleet.highPlateauCertifiedShort')}
                              detail={t('common:fleet.inspectorPlateauNoteCertified')}
                              testId={`planned-hp-certified-icon-${pf.batchRef}`}
                            />
                          )}
                        </div>
                        <div className="font-mono text-[11px] text-[var(--text-secondary)]">
                          {acType?.modelCode ?? pf.typeId}
                        </div>
                      </td>
                      <td className="py-2 pr-3 align-top text-[var(--text-primary)] tabular-nums">
                        {realType && resolvedCabin && cabinStats ? (
                          <div className="space-y-0.5">
                            <div className="font-medium">
                              {t('common:fleet.configuredSeatsSummary', {
                                seats: formatIntegerCount(cabinStats.totalSeats, locale),
                              })}
                            </div>
                            <div className="text-[11px] text-[var(--text-secondary)]">
                              {resolvedCabin.sections
                                .map(
                                  (sec) =>
                                    `${String(sec.seats)} ${t(`common:cabin.seatClassesShort.${sec.seatClassId}`)}`,
                                )
                                .join(' · ')}
                            </div>
                            <div className="font-mono text-[11px] text-[var(--text-secondary)]">
                              {t('common:fleet.oewZfwSummary', {
                                oew: formatIntegerCount(cabinStats.configuredOewKg, locale),
                                zfw: formatIntegerCount(cabinStats.zeroFuelWeightKg, locale),
                                mzfw: formatIntegerCount(realType.maxZeroFuelWeightKg, locale),
                              })}
                            </div>
                          </div>
                        ) : (
                          <span>
                            {t('common:fleet.configuredSeatsSummary', {
                              seats: formatIntegerCount(pf.configuredSeats, locale),
                            })}
                          </span>
                        )}
                      </td>
                      <td className="py-2 pr-3 align-top">
                        <div className="space-y-1.5">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <StatusBadge
                              tone="info"
                              label={baseAirport ? baseAirport.iataCode : pf.plannedBaseId}
                            />
                            {baseAirport && (
                              <AirfieldElevationIcon
                                airport={baseAirport}
                                locale={locale}
                                size={13}
                              />
                            )}
                            {pf.plannedScheduleRevision &&
                              pf.plannedScheduleRevision.rotations.length > 0 && (
                                <StatusBadge
                                  tone="neutral"
                                  label={t('common:fleet.plannedScheduleAttachedBadge', {
                                    count: pf.plannedScheduleRevision.rotations.length,
                                  })}
                                />
                              )}
                          </div>
                          {planBaseScope.allEligibleBaseIds.length >= 2 && (
                            <div className="flex flex-wrap items-center gap-1">
                              <div className="w-52">
                                <AirportPicker
                                  testId={`planned-base-target-${pf.batchRef}`}
                                  ariaLabel={t('common:fleet.amendPlannedBaseAria', {
                                    ref: pf.batchRef,
                                  })}
                                  airports={airports}
                                  value={draftTargetBaseId}
                                  locale={locale}
                                  compact
                                  ownedBaseIds={planBaseScope.ownedBaseIds}
                                  plannedBaseIds={planBaseScope.plannedOnlyBaseIds}
                                  recentAirportIds={recentAirportIds}
                                  evaluateEligibility={evaluatePlannedBaseEligibility}
                                  isAirportEligible={isPlannedBaseEligible}
                                  onChange={(nextId) => {
                                    setPlannedBaseDraftByKey((prev) => ({
                                      ...prev,
                                      [pf.planningKey]: nextId,
                                    }));
                                    recordRecentAirport(asAirportId(nextId));
                                  }}
                                  onPickOnMap={() => {
                                    const eligibleMapBaseIds = new Set<string>();
                                    const mapIneligibleReasons = new Map<string, string>();
                                    for (const ap of airports) {
                                      const res = evaluatePlannedBaseEligibility(ap);
                                      if (res.eligible) {
                                        eligibleMapBaseIds.add(ap.id);
                                      } else if (res.reason) {
                                        mapIneligibleReasons.set(ap.id, res.reason);
                                      }
                                    }
                                    startMapPick({
                                      mode: 'single',
                                      title: t('common:mapPick.plannedBaseTitle', {
                                        ref: pf.batchRef,
                                      }),
                                      instruction: t('common:mapPick.plannedBaseInstruction'),
                                      initialSelectedIds: [asAirportId(draftTargetBaseId)],
                                      eligibleAirportIds: eligibleMapBaseIds,
                                      ineligibleReasonByAirportId: mapIneligibleReasons,
                                      defaultIneligibleReason: t(
                                        'common:airportPicker.ineligibleNotOwnedAtPlanOrder',
                                      ),
                                      onConfirm: (pickedIds: readonly AirportId[]) => {
                                        const picked = pickedIds[0];
                                        if (picked) {
                                          setPlannedBaseDraftByKey((prev) => ({
                                            ...prev,
                                            [pf.planningKey]: picked,
                                          }));
                                        }
                                      },
                                    });
                                  }}
                                />
                              </div>
                              {hasPendingBaseDraft && acType && (
                                <button
                                  type="button"
                                  data-testid={`planned-base-apply-${pf.batchRef}`}
                                  disabled={
                                    amendMutation.isPending || !selectedDraftCompat.eligible
                                  }
                                  onClick={() => {
                                    void handleAmendPlannedBase(
                                      pf,
                                      acType,
                                      asAirportId(draftTargetBaseId),
                                    );
                                  }}
                                  className="rounded-[4px] border border-[var(--status-positive)]/55 bg-[var(--status-positive)]/14 px-2 py-1 text-[11px] font-semibold text-[#A7DFBF] hover:bg-[var(--status-positive)]/24 disabled:cursor-not-allowed disabled:opacity-45"
                                >
                                  {amendMutation.isPending
                                    ? t('common:fleet.updatingBase')
                                    : t('common:fleet.updateBaseAction')}
                                </button>
                              )}
                            </div>
                          )}
                          {baseAmendError && (
                            <div
                              role="alert"
                              data-testid={`planned-base-error-${pf.batchRef}`}
                              className="space-y-1 rounded-[4px] border border-[var(--status-negative)]/60 bg-[var(--status-negative)]/14 px-2 py-1.5 text-[11px] text-[#F7C6C6]"
                            >
                              <div>✕ {baseAmendError}</div>
                              <button
                                type="button"
                                data-testid={`planned-base-fix-in-schedule-${pf.batchRef}`}
                                onClick={() => {
                                  openScheduleForPlannedAircraft(pf);
                                }}
                                className="at-accent-outline rounded-[4px] border px-2 py-0.5 text-[11px] font-semibold"
                              >
                                {t('common:fleet.openInScheduleToUpdateBaseAction')}
                              </button>
                            </div>
                          )}
                        </div>
                      </td>
                      <td className="py-2 pr-3 align-top font-mono text-[var(--text-primary)] tabular-nums">
                        {t('common:header.weekBadge', {
                          week: formatWeekNumber(pf.effectiveFromMinute),
                        })}
                      </td>
                      <td className="py-2 pr-3 align-top font-mono text-[var(--text-primary)] tabular-nums">
                        <div>{formatDecimalCentsString(totalCost, locale)}</div>
                        {refitCents > 0n && (
                          <div className="text-[10px] text-[var(--text-secondary)]">
                            {t('common:fleet.includesRefitCostInline', {
                              cost: formatDecimalCentsString(refitCents, locale),
                            })}
                          </div>
                        )}
                      </td>
                      <td className="py-2 align-top">
                        <div className="flex flex-wrap gap-1.5">
                          {realType && (
                            <button
                              type="button"
                              data-testid={`planned-configure-cabin-${pf.batchRef}`}
                              onClick={() => {
                                setCabinServerError(null);
                                setConfiguringPlannedKey(pf.planningKey);
                              }}
                              className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-2 py-1 text-xs text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)]"
                            >
                              {t('common:fleet.configureCabinAction')}
                            </button>
                          )}
                          <button
                            type="button"
                            data-testid={`planned-schedule-${pf.batchRef}`}
                            onClick={() => {
                              openScheduleForPlannedAircraft(pf);
                            }}
                            className="at-accent-outline rounded-[4px] border px-2 py-1 text-xs font-medium"
                          >
                            {t('common:fleet.scheduleAction')}
                          </button>
                          {onOpenQueuedPlans && (
                            <button
                              type="button"
                              onClick={onOpenQueuedPlans}
                              className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-2 py-1 text-xs text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)]"
                            >
                              {t('common:hud.queuedPlansButton')}
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </PanelCard>
      )}

      <PanelCard
        title={t('common:fleet.ownedTitle')}
        actions={
          <div className="flex flex-wrap items-center gap-2 text-xs">
            {deliveryBaseAirports.length > 0 && (
              <>
                <label htmlFor="fleet-base-filter" className="text-[var(--text-secondary)]">
                  {t('common:fleet.baseFilterLabel')}
                </label>
                <div className="w-60">
                  <AirportPicker
                    id="fleet-base-filter"
                    testId="fleet-base-filter"
                    ariaLabel={t('common:fleet.baseFilterLabel')}
                    airports={deliveryBaseAirports}
                    value={effectiveBaseFilter}
                    locale={locale}
                    compact
                    ownedBaseIds={deliveryBaseScope.ownedBaseIds}
                    plannedBaseIds={deliveryBaseScope.plannedOnlyBaseIds}
                    allowAllOption={{
                      value: 'ALL',
                      label: t('common:fleet.baseFilterAll', {
                        count: deliveryBaseAirports.length,
                      }),
                    }}
                    onChange={(nextVal) => {
                      setBaseFilter(nextVal);
                      if (nextVal !== 'ALL') {
                        recordRecentAirport(asAirportId(nextVal));
                      }
                    }}
                    onPickOnMap={() => {
                      startMapPick({
                        mode: 'single',
                        title: t('common:mapPick.fleetFilterTitle'),
                        instruction: t('common:mapPick.fleetFilterInstruction'),
                        initialSelectedIds:
                          effectiveBaseFilter !== 'ALL'
                            ? [asAirportId(effectiveBaseFilter)]
                            : [],
                        eligibleAirportIds: deliveryEligibleSet,
                        defaultIneligibleReason: t(
                          'common:airportPicker.ineligibleNotOperatingBase',
                        ),
                        onConfirm: (pickedIds: readonly AirportId[]) => {
                          const picked = pickedIds[0];
                          if (picked) {
                            setBaseFilter(picked);
                          }
                        },
                      });
                    }}
                  />
                </div>
              </>
            )}
            <button
              type="button"
              data-testid="fleet-browse-market-btn"
              onClick={() => {
                setActiveScreen('aircraft');
              }}
              className="at-accent-btn rounded-[4px] px-3 py-1 text-xs font-semibold transition"
            >
              {t('common:fleet.browseAircraftMarketAction')}
            </button>
          </div>
        }
      >
        {ownedFleet.length === 0 ? (
          <div className="flex flex-wrap items-center justify-between gap-3 py-2" data-testid="fleet-empty">
            <p className="text-sm text-[var(--text-secondary)]">{t('common:fleet.noOwnedAircraft')}</p>
            <button
              type="button"
              onClick={() => {
                setActiveScreen('aircraft');
              }}
              className="at-accent-outline rounded-[4px] border px-3 py-1.5 text-xs font-semibold"
            >
              {t('common:fleet.browseAircraftMarketAction')}
            </button>
          </div>
        ) : filteredOwnedFleet.length === 0 ? (
          <p className="text-sm text-[var(--text-secondary)]" data-testid="fleet-filter-empty">
            {t('common:fleet.noOwnedAircraftInBase')}
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs" data-testid="owned-fleet-table">
              <thead className="border-b border-[var(--border-subtle)] text-[var(--text-secondary)]">
                <tr>
                  <th className="py-2 pr-3">{t('common:fleet.colAircraftId')}</th>
                  <th className="py-2 pr-3">{t('common:fleet.colModel')}</th>
                  <th className="py-2 pr-3">{t('common:fleet.colCabin')}</th>
                  <th className="py-2 pr-3">{t('common:fleet.colBase')}</th>
                  <th className="py-2 pr-3">{t('common:fleet.colUtilization')}</th>
                  <th className="py-2 pr-3">{t('common:fleet.colAge')}</th>
                  <th className="py-2 pr-3">{t('common:fleet.colLifecycle')}</th>
                  <th className="py-2 pr-3">
                    {isRealtime
                      ? t('common:realtime.fleet.colLiveStatusAndTransitions')
                      : t('common:fleet.colSafeTransition')}
                  </th>
                  <th className="py-2">{t('common:fleet.colOwnedActions')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]/70">
                {filteredOwnedFleet.map((ac) => {
                  const netBook =
                    parseDecimalBigInt(ac.purchasePriceCents) -
                    parseDecimalBigInt(ac.accumulatedDepreciationCents);
                  const baseAirport = airportById.get(ac.maintenanceBaseId);
                  const currentAirport = airportById.get(ac.currentAirportId);
                  const acType = aircraftTypeById.get(ac.typeId);
                  const realType = acType && hasRealAircraftPhysics(acType) ? acType : null;
                  const resolvedCabin = realType
                    ? resolveAircraftCabinConfig(realType, ac.cabinConfig)
                    : null;
                  const cabinStats =
                    realType && resolvedCabin
                      ? computeConfiguredCabinStats(realType, resolvedCabin.sections)
                      : null;

                  const nextBoundary = fleetQuery.data?.nextBoundaryMinute ?? world.simMinute;
                  const opEligibility = evaluateAircraftOperationalEligibility(ac, nextBoundary);
                  const {
                    hasAssignedRotations,
                    hasAirborne,
                    hasGroundBlock,
                    hasFrozenOrBookedOcc,
                    canClearAtBoundary,
                  } = opEligibility;
                  const tailLiveLike: TailLiveStateLike = {
                    aircraftId: ac.id,
                    maintenanceBaseId: ac.maintenanceBaseId,
                    currentAirportId: ac.currentAirportId,
                    groundOccupancyUntilMinute: ac.groundOccupancyUntilMinute,
                    operationalState: ac.operationalState,
                    pendingTransition: ac.pendingTransition,
                    inFlightOccurrence: ac.inFlightOccurrence,
                  };
                  const opDesc = describeTailOperationalState(
                    tCommon,
                    tailLiveLike,
                    iataByAirportId,
                    world.simMinute,
                  );
                  const ptDesc = ac.pendingTransition
                    ? describePendingTailTransition(
                        tCommon,
                        ac.pendingTransition,
                        tailLiveLike,
                        iataByAirportId,
                      )
                    : null;
                  const ptEta = ac.pendingTransition
                    ? estimatePendingTransitionActivationMinute(
                        tailLiveLike,
                        acType?.turnaroundMinutes ?? 45,
                      )
                    : null;
                  const hasActiveCommercialRotations = Boolean(
                    ac.activeRevision && ac.activeRevision.rotations.length > 0,
                  );
                  const mandatoryFerry = isMandatoryOutstationFerryTransition(
                    tailLiveLike,
                    hasActiveCommercialRotations,
                  );
                  const hasStagedNonEmptySchedule =
                    ac.pendingTransition?.action.kind === 'set_schedule' &&
                    ac.pendingTransition.action.rotations.length > 0;
                  const canShowUnassign = hasAssignedRotations || (isRealtime && hasStagedNonEmptySchedule);
                  const blockMap = computeBlockMapForType(acType);
                  const effectiveRotationsForUtil =
                    isRealtime && ac.pendingTransition?.action.kind === 'set_schedule'
                      ? ac.pendingTransition.action.rotations
                      : (ac.activeRevision?.rotations ?? []);
                  const scheduledUtil = computeAircraftScheduledUtilization({
                    rotations: effectiveRotationsForUtil,
                    blockMinutesByServiceId: blockMap,
                    fallbackBlockMinutes: 90,
                    minTurnaroundMinutes: acType?.turnaroundMinutes ?? 45,
                  });

                  const pendingRebaseTargetAirport = ac.pendingRebase
                    ? airportById.get(ac.pendingRebase.newBaseId)
                    : undefined;

                  const rebaseCandidateAirports = ownedBaseIds
                    .filter((bId) => bId !== ac.maintenanceBaseId)
                    .map((bId) => airportById.get(bId))
                    .filter((ap): ap is PublicAirportView => ap !== undefined);

                  const evaluateRebaseTargetEligibility = (
                    ap: PublicAirportView,
                  ): AirportEligibilityResult => {
                    if (ap.id === ac.maintenanceBaseId) {
                      return {
                        eligible: false,
                        badgeLabel: t('common:airportPicker.badgeCurrentBase'),
                        badgeTone: 'neutral',
                        reason: t('common:airportPicker.ineligibleCurrentBase'),
                      };
                    }
                    if (!ownedBaseSet.has(ap.id)) {
                      return fleetEligibilityResults.notOwnedActiveBase;
                    }
                    if (acType) {
                      const compat = checkBaseAirportAircraftCompatibility(
                        ap,
                        acType,
                        ac.cabinConfig,
                      );
                      if (!compat.compatible) {
                        return compat.reason === 'ZERO_AIRPORT_CAPACITY'
                          ? fleetEligibilityResults.zeroCapacityRunway
                          : compat.reason === 'HIGH_PLATEAU_UNCERTIFIED'
                            ? fleetEligibilityResults.highPlateauUncertified
                            : fleetEligibilityResults.runwayTooShort;
                      }
                    }
                    return fleetEligibilityResults.eligible;
                  };

                  const compatibleRebaseAirports = rebaseCandidateAirports.filter(
                    (ap) => evaluateRebaseTargetEligibility(ap).eligible,
                  );
                  const blockedHighPlateauRebaseAirport =
                    compatibleRebaseAirports.length === 0 && acType
                      ? (rebaseCandidateAirports.find(
                          (ap) =>
                            ap.id !== ac.maintenanceBaseId &&
                            checkBaseAirportAircraftCompatibility(ap, acType, ac.cabinConfig)
                              .reason === 'HIGH_PLATEAU_UNCERTIFIED',
                        ) ?? null)
                      : null;
                  const storedRebaseTarget = rebaseTargetByAircraftId[ac.id];
                  const effectiveRebaseTargetId =
                    storedRebaseTarget &&
                    compatibleRebaseAirports.some((ap) => ap.id === storedRebaseTarget)
                      ? storedRebaseTarget
                      : (compatibleRebaseAirports[0]?.id ?? '');

                  const compatibleRebaseIdSet = new Set<string>(
                    compatibleRebaseAirports.map((ap) => ap.id),
                  );

                  let rebaseDisabledReason: string | null = null;
                  if (ac.pendingRebase) {
                    rebaseDisabledReason = t('common:fleet.rebaseDisabledPending');
                  } else if (ac.lifecycle !== 'active') {
                    rebaseDisabledReason = t('common:fleet.rebaseDisabledRetiring');
                  } else if (compatibleRebaseAirports.length === 0) {
                    rebaseDisabledReason = t('common:fleet.rebaseDisabledNoCompatibleBase');
                  } else if (!isRealtime) {
                    if (hasAirborne) {
                      rebaseDisabledReason = t('common:fleet.rebaseDisabledAirborne');
                    } else if (hasAssignedRotations && !canClearAtBoundary) {
                      rebaseDisabledReason = t('common:fleet.rebaseDisabledCommitments');
                    } else if (!hasAssignedRotations && (hasGroundBlock || hasFrozenOrBookedOcc)) {
                      rebaseDisabledReason = t('common:fleet.rebaseDisabledCommitments');
                    }
                  }
                  const canSubmitRebase =
                    rebaseDisabledReason === null &&
                    effectiveRebaseTargetId.length > 0 &&
                    !submitMutation.isPending;
                  const needsClearBeforeRebase = isRealtime
                    ? opDesc.opState === 'idle_at_base' && hasAssignedRotations
                    : hasAssignedRotations && canClearAtBoundary;

                  return (
                    <tr key={ac.id} data-testid={`owned-aircraft-row-${ac.id}`}>
                      <td className="py-2 pr-3 font-mono font-semibold text-[var(--accent)]">
                        {ac.id}
                      </td>
                      <td className="py-2 pr-3 text-[var(--text-primary)]">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-medium">
                            {acType ? acType.name : ac.typeId}
                          </span>
                          {acType?.highPlateauCertified && (
                            <AviationStatusIcon
                              category="high_plateau"
                              variant="certified"
                              size={13}
                              title={t('common:fleet.highPlateauCertifiedShort')}
                              detail={t('common:fleet.inspectorPlateauNoteCertified')}
                              testId={`owned-hp-certified-icon-${ac.id}`}
                            />
                          )}
                        </div>
                        <div className="font-mono text-[11px] text-[var(--text-secondary)]">
                          {acType?.modelCode ?? ac.typeId}
                        </div>
                        {isV1Positioning && (
                          <div className="mt-1">
                            <AircraftLineageBadges
                              aircraftType={acType ?? { id: ac.typeId }}
                              compact
                              testId={`owned-lineage-badges-${ac.id}`}
                            />
                          </div>
                        )}
                      </td>
                      <td className="py-2 pr-3 text-[var(--text-primary)] tabular-nums">
                        {realType && resolvedCabin && cabinStats ? (
                          <div className="space-y-0.5">
                            <div className="font-medium">
                              {t('common:fleet.configuredSeatsSummary', {
                                seats: formatIntegerCount(cabinStats.totalSeats, locale),
                              })}
                            </div>
                            <div className="text-[11px] text-[var(--text-secondary)]">
                              {resolvedCabin.sections
                                .map(
                                  (sec) =>
                                    `${String(sec.seats)} ${t(`common:cabin.seatClassesShort.${sec.seatClassId}`)}`,
                                )
                                .join(' · ')}
                            </div>
                            <div className="font-mono text-[11px] text-[var(--text-secondary)]">
                              {t('common:fleet.oewZfwSummary', {
                                oew: formatIntegerCount(cabinStats.configuredOewKg, locale),
                                zfw: formatIntegerCount(cabinStats.zeroFuelWeightKg, locale),
                                mzfw: formatIntegerCount(realType.maxZeroFuelWeightKg, locale),
                              })}
                            </div>
                            {!cabinStats.validMzfw && (
                              <StatusBadge
                                tone="warning"
                                label={t('common:fleet.mzfwTightBadge')}
                              />
                            )}
                          </div>
                        ) : (
                          <span>{ac.configuredSeats ?? acType?.economySeats ?? '—'}</span>
                        )}
                      </td>
                      <td className="py-2 pr-3 text-[var(--text-primary)]">
                        <div className="space-y-0.5">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-[10px] text-[var(--text-secondary)]">
                              {t('common:fleet.maintenanceBaseLabel')}:
                            </span>
                            <StatusBadge
                              tone="info"
                              label={baseAirport ? baseAirport.iataCode : ac.maintenanceBaseId}
                            />
                            {baseAirport && (
                              <AirfieldElevationIcon
                                airport={baseAirport}
                                locale={locale}
                                size={13}
                              />
                            )}
                          </div>
                          <div className="flex flex-wrap items-center gap-1.5 font-mono text-[11px] text-[var(--text-secondary)]">
                            <span>{t('common:fleet.currentLocationLabel')}:</span>
                            <span className="text-[var(--text-primary)]">
                              {currentAirport ? currentAirport.iataCode : ac.currentAirportId}
                            </span>
                            {hasAirborne && (
                              <StatusBadge tone="warning" label={t('common:fleet.inFlightTag')} />
                            )}
                          </div>
                        </div>
                        {ac.pendingRebase && (
                          <div className="mt-1" data-testid={`pending-rebase-badge-${ac.id}`}>
                            <StatusBadge
                              tone="warning"
                              label={t('common:fleet.rebasePendingBadge', {
                                iata: pendingRebaseTargetAirport
                                  ? pendingRebaseTargetAirport.iataCode
                                  : ac.pendingRebase.newBaseId,
                              })}
                            />
                          </div>
                        )}
                      </td>
                      <td
                        className="py-2 pr-3 font-mono text-[var(--text-primary)] tabular-nums"
                        data-testid={`fleet-utilization-${ac.id}`}
                      >
                        {scheduledUtil.totalOccupiedMinutes > 0 ? (
                          <div className="space-y-1">
                            <div>
                              {t('common:fleet.utilizationSummary', {
                                hours: (scheduledUtil.totalOccupiedMinutes / 60).toFixed(1),
                                pct: formatBpsPercent(scheduledUtil.utilizationBps, locale),
                              })}
                            </div>
                            <div className="h-1.5 w-24 overflow-hidden rounded-full bg-[var(--bg-surface-elevated)]">
                              <div
                                className="h-full bg-[var(--accent)]"
                                style={{
                                  width: `${Math.min(100, scheduledUtil.utilizationBps / 100).toFixed(1)}%`,
                                }}
                              />
                            </div>
                          </div>
                        ) : (
                          <span className="text-[var(--text-secondary)]">
                            {t('common:fleet.utilizationIdle')}
                          </span>
                        )}
                      </td>
                      <td className="py-2 pr-3 text-[var(--text-primary)] tabular-nums">
                        {ac.ageWeeks}w · {formatDecimalCentsString(netBook, locale)}
                      </td>
                      <td className="py-2 pr-3">
                        <StatusBadge
                          tone={
                            ac.lifecycle === 'active'
                              ? 'success'
                              : ac.lifecycle === 'retiring'
                                ? 'warning'
                                : 'neutral'
                          }
                          label={t(`common:lifecycle.${ac.lifecycle}`)}
                        />
                        {ac.lifecycle === 'retiring' && ac.retirementEffectiveMinute !== null && (
                          <div className="mt-1 font-mono text-[11px] text-[#EDD49F] tabular-nums">
                            {t('common:fleet.retiringEffectiveWeek', {
                              week: formatWeekNumber(ac.retirementEffectiveMinute),
                            })}
                          </div>
                        )}
                        {ac.pendingRevisions.length > 0 && (
                          <div className="mt-1 text-[11px] text-[var(--accent)]">
                            {t('common:fleet.pendingRevisionsCount', {
                              count: ac.pendingRevisions.length,
                            })}
                          </div>
                        )}
                      </td>
                      <td className="py-2 pr-3 font-mono text-[var(--text-secondary)] tabular-nums">
                        {isRealtime ? (
                          <div className="space-y-1 font-sans">
                            <div data-testid={`tail-op-state-${ac.id}`}>
                              <StatusBadge tone={opDesc.tone} label={opDesc.label} />
                            </div>
                            {ptDesc && (
                              <div
                                data-testid={`tail-pending-transition-${ac.id}`}
                                className="rounded-[4px] border border-[var(--status-warning)]/55 bg-[var(--status-warning)]/14 px-2 py-1 text-[11px] text-[#FDE68A]"
                              >
                                <div className="font-semibold">{ptDesc.actionSummary}</div>
                                <div className="text-[10px] text-[#EDD49F]">
                                  {ptDesc.triggerLabel}
                                  {ptEta
                                    ? ` · ${
                                        ptEta.exact
                                          ? tCommon('realtime.transitions.etaExact', {
                                              time: formatSimMinuteWeekdayTime(
                                                tCommon,
                                                ptEta.minute,
                                                displayUtcOffset,
                                                timeFormat,
                                                displayTzLabel,
                                              ),
                                            })
                                          : tCommon('realtime.transitions.etaAfterLanding', {
                                              time: formatSimMinuteWeekdayTime(
                                                tCommon,
                                                ptEta.minute,
                                                displayUtcOffset,
                                                timeFormat,
                                                displayTzLabel,
                                              ),
                                            })
                                      }`
                                    : ''}
                                </div>
                              </div>
                            )}
                          </div>
                        ) : ac.earliestUnfrozenTransitionMinute !== null ? (
                          String(ac.earliestUnfrozenTransitionMinute)
                        ) : (
                          '—'
                        )}
                      </td>
                      <td className="py-2">
                        <div className="flex flex-wrap gap-1.5">
                          {realType && (
                            <button
                              type="button"
                              data-testid={`configure-cabin-${ac.id}`}
                              onClick={() => {
                                setCabinServerError(null);
                                setConfiguringAircraftId(ac.id);
                              }}
                              className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-2 py-1 text-xs text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)]"
                            >
                              {t('common:fleet.configureCabinAction')}
                            </button>
                          )}
                          <button
                            type="button"
                            data-testid={`open-gantt-${ac.id}`}
                            onClick={() => {
                              openTailSchedule(ac.id);
                            }}
                            className="at-accent-outline rounded-[4px] border px-2 py-1 text-xs font-medium"
                          >
                            {t('common:fleet.scheduleAction')}
                          </button>
                          {ac.lifecycle === 'active' && (
                            <>
                              {canShowUnassign && (
                                <button
                                  type="button"
                                  data-testid={`unassign-schedule-${ac.id}`}
                                  disabled={submitMutation.isPending}
                                  onClick={() => {
                                    void handleUnassignSchedule(ac);
                                  }}
                                  className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-2 py-1 text-xs text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)] disabled:opacity-50"
                                >
                                  {t('common:fleet.unassignScheduleAction')}
                                </button>
                              )}
                              {isRealtime && opDesc.opState !== 'idle_at_base' && (
                                <button
                                  type="button"
                                  data-testid={`recall-to-base-btn-${ac.id}`}
                                  disabled={submitMutation.isPending}
                                  onClick={() => {
                                    void handleRecallToBase(ac);
                                  }}
                                  className="rounded-[4px] border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 py-1 text-xs font-medium text-[var(--accent)] hover:brightness-110 disabled:opacity-50"
                                >
                                  {t('common:realtime.transitions.recallToBaseAction')}
                                </button>
                              )}
                              {isRealtime && ac.pendingTransition != null && (
                                <button
                                  type="button"
                                  data-testid={`cancel-transition-btn-${ac.id}`}
                                  disabled={submitMutation.isPending || mandatoryFerry}
                                  title={
                                    mandatoryFerry
                                      ? t('common:realtime.transitions.mandatoryFerryCannotCancelHint')
                                      : undefined
                                  }
                                  onClick={() => {
                                    void handleCancelPendingTransition(ac);
                                  }}
                                  className="rounded-[4px] border border-[#DF7474]/55 bg-[#DF7474]/14 px-2 py-1 text-xs font-medium text-[#F4B6B6] hover:bg-[#DF7474]/24 disabled:cursor-not-allowed disabled:opacity-45"
                                >
                                  {t('common:realtime.transitions.cancelTransitionAction')}
                                </button>
                              )}
                              <button
                                type="button"
                                data-testid={`sell-aircraft-${ac.id}`}
                                disabled={submitMutation.isPending}
                                onClick={() => {
                                  void handleSellAircraft(ac);
                                }}
                                className="rounded-[4px] border border-[var(--status-warning)]/55 bg-[var(--status-warning)]/12 px-2 py-1 text-xs text-[#EDD49F] hover:bg-[var(--status-warning)]/20 disabled:opacity-50"
                              >
                                {t('common:fleet.sellAction')}
                              </button>
                              {!isRealtime && (
                                <button
                                  type="button"
                                  data-testid={`retire-aircraft-${ac.id}`}
                                  onClick={() => {
                                    void handleRetireAircraft(ac);
                                  }}
                                  className="rounded-[4px] border border-[var(--status-negative)]/55 bg-[var(--status-negative)]/12 px-2 py-1 text-xs text-[#F4B6B6] hover:bg-[var(--status-negative)]/22"
                                >
                                  {t('common:fleet.retireAction')}
                                </button>
                              )}
                            </>
                          )}
                        </div>
                        {isRealtime && ac.lifecycle === 'active' && opDesc.opState !== 'idle_at_base' && (
                          <div
                            data-testid={`fleet-realtime-staging-hint-${ac.id}`}
                            className="mt-1 text-[11px] text-[#FDE68A]"
                          >
                            ▲{' '}
                            {describePostLandingStagingNotice(
                              tCommon,
                              tailLiveLike,
                              iataByAirportId,
                              'base_return',
                            )}
                          </div>
                        )}
                        {!isRealtime &&
                          (opEligibility.sellBlocker !== null ||
                            (realType && opEligibility.reconfigureBlocker !== null)) && (
                          <div
                            data-testid={`fleet-eligibility-hints-${ac.id}`}
                            className="mt-1 space-y-0.5 text-[11px] text-[#EDD49F]"
                          >
                            {opEligibility.sellBlocker && (
                              <div>
                                ▲{' '}
                                {translateSellBlocker(
                                  opEligibility.sellBlocker,
                                  ac.retirementEffectiveMinute,
                                )}
                              </div>
                            )}
                            {realType &&
                              opEligibility.reconfigureBlocker &&
                              opEligibility.reconfigureBlocker !== opEligibility.sellBlocker && (
                                <div>
                                  ▲ {translateReconfigBlocker(opEligibility.reconfigureBlocker)}
                                </div>
                              )}
                          </div>
                        )}
                        {ownedBaseIds.length >= 2 && ac.lifecycle !== 'sold' && (
                          <div
                            className="mt-1.5 flex flex-wrap items-center gap-1.5"
                            data-testid={`rebase-controls-${ac.id}`}
                          >
                            <div className="w-48">
                              <AirportPicker
                                testId={`rebase-target-${ac.id}`}
                                ariaLabel={t('common:fleet.rebaseTargetAria', {
                                  aircraftId: ac.id,
                                })}
                                airports={rebaseCandidateAirports}
                                value={effectiveRebaseTargetId}
                                locale={locale}
                                compact
                                disabled={
                                  compatibleRebaseAirports.length === 0 ||
                                  Boolean(ac.pendingRebase)
                                }
                                ownedBaseIds={ownedBaseIds.filter(
                                  (bId) => bId !== ac.maintenanceBaseId,
                                )}
                                evaluateEligibility={evaluateRebaseTargetEligibility}
                                onChange={(nextId) => {
                                  setRebaseTargetByAircraftId((prev) => ({
                                    ...prev,
                                    [ac.id]: nextId,
                                  }));
                                  recordRecentAirport(asAirportId(nextId));
                                }}
                                onPickOnMap={() => {
                                  startMapPick({
                                    mode: 'single',
                                    title: t('common:mapPick.rebaseTargetTitle', {
                                      aircraftId: ac.id,
                                    }),
                                    instruction: t('common:mapPick.rebaseTargetInstruction'),
                                    initialSelectedIds: effectiveRebaseTargetId
                                      ? [asAirportId(effectiveRebaseTargetId)]
                                      : [],
                                    eligibleAirportIds: compatibleRebaseIdSet,
                                    defaultIneligibleReason: t(
                                      'common:airportPicker.ineligibleRebaseTarget',
                                    ),
                                    onConfirm: (pickedIds: readonly AirportId[]) => {
                                      const picked = pickedIds[0];
                                      if (picked) {
                                        setRebaseTargetByAircraftId((prev) => ({
                                          ...prev,
                                          [ac.id]: picked,
                                        }));
                                      }
                                    },
                                  });
                                }}
                              />
                            </div>
                            <button
                              type="button"
                              data-testid={`rebase-btn-${ac.id}`}
                              disabled={!canSubmitRebase}
                              onClick={() => {
                                if (canSubmitRebase) {
                                  void handleRebaseAircraft(
                                    ac,
                                    effectiveRebaseTargetId,
                                    needsClearBeforeRebase,
                                  );
                                }
                              }}
                              className="rounded-[4px] border border-[var(--status-positive)]/55 bg-[var(--status-positive)]/12 px-2 py-1 text-[11px] font-medium text-[#A7DFBF] hover:bg-[var(--status-positive)]/22 disabled:cursor-not-allowed disabled:opacity-45"
                            >
                              {needsClearBeforeRebase
                                ? t('common:fleet.clearAndRebaseAction')
                                : t('common:fleet.rebaseAction')}
                            </button>
                            {blockedHighPlateauRebaseAirport && (
                              <AviationStatusIcon
                                category="high_plateau"
                                variant="blocked"
                                size={14}
                                title={t('common:envelopeIssues.highPlateauTitle')}
                                detail={t('common:envelopeIssues.highPlateauDetail', {
                                  airport: `${blockedHighPlateauRebaseAirport.iataCode} (${blockedHighPlateauRebaseAirport.name})`,
                                  elevation: formatIntegerCount(
                                    blockedHighPlateauRebaseAirport.elevationMeters,
                                    locale,
                                  ),
                                })}
                                testId={`rebase-blocked-icon-${ac.id}`}
                                dataIssueKind="HIGH_PLATEAU_UNCERTIFIED"
                                dataIssueSeverity="error"
                              />
                            )}
                            {rebaseDisabledReason && (
                              <span
                                data-testid={`rebase-disabled-hint-${ac.id}`}
                                className="text-[11px] text-[var(--text-secondary)]"
                              >
                                {rebaseDisabledReason}
                              </span>
                            )}
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </PanelCard>

      {configuringAircraft && configuringAircraftType && (
        <CabinConfiguratorModal
          aircraft={configuringAircraft}
          aircraftType={configuringAircraftType}
          scheduledLegs={(() => {
            if (!isRealtime || !configuringAircraft.activeRevision) return undefined;
            const serviceById = new Map(
              (routesQuery.data?.services ?? []).map((s) => [String(s.id), s] as const),
            );
            const seen = new Set<string>();
            const legs: CabinScheduledLegCheckInput[] = [];
            for (const rot of configuringAircraft.activeRevision.rotations) {
              for (const leg of rot.legs) {
                const svc = serviceById.get(String(leg.serviceId));
                if (!svc) continue;
                const orig = airportById.get(svc.originId);
                const dest = airportById.get(svc.destinationId);
                if (!orig || !dest) continue;
                const cap = svc.maxBoardedPassengers ?? null;
                const key = `${svc.originId}|${svc.destinationId}|${cap === null ? 'none' : String(cap)}`;
                if (seen.has(key)) continue;
                seen.add(key);
                legs.push({
                  origin: orig,
                  destination: dest,
                  distanceMeters: estimateDistanceMeters(orig, dest),
                  maxBoardedPassengers: cap,
                });
              }
            }
            return legs;
          })()}
          availableCashCents={
            isRealtime
              ? (liveCashCents ?? world.player.cashCents)
              : (planProjectionQuery.data?.projectedRemainingCashCents ?? world.player.cashCents)
          }
          nextBoundaryMinute={
            isRealtime
              ? world.simMinute
              : (fleetQuery.data?.nextBoundaryMinute ?? world.simMinute)
          }
          locale={locale}
          isSubmitting={submitMutation.isPending}
          clockMode={isRealtime ? 'realtime' : 'weekly'}
          tailOperationalState={
            describeTailOperationalState(
              tCommon,
              {
                aircraftId: configuringAircraft.id,
                maintenanceBaseId: configuringAircraft.maintenanceBaseId,
                currentAirportId: configuringAircraft.currentAirportId,
                groundOccupancyUntilMinute: configuringAircraft.groundOccupancyUntilMinute,
                operationalState: configuringAircraft.operationalState,
                pendingTransition: configuringAircraft.pendingTransition,
                inFlightOccurrence: configuringAircraft.inFlightOccurrence,
              },
              iataByAirportId,
              world.simMinute,
            ).opState
          }
          stagingNotice={describePostLandingStagingNotice(
            tCommon,
            {
              aircraftId: configuringAircraft.id,
              maintenanceBaseId: configuringAircraft.maintenanceBaseId,
              currentAirportId: configuringAircraft.currentAirportId,
              groundOccupancyUntilMinute: configuringAircraft.groundOccupancyUntilMinute,
              operationalState: configuringAircraft.operationalState,
              pendingTransition: configuringAircraft.pendingTransition,
              inFlightOccurrence: configuringAircraft.inFlightOccurrence,
            },
            iataByAirportId,
            'cabin_refit',
          )}
          serverError={cabinServerError}
          suspendedForMapPick={suspendedForMapPick}
          onClose={() => {
            setConfiguringAircraftId(null);
            setCabinServerError(null);
          }}
          onSubmit={(nextConfig) => handleReconfigureCabin(configuringAircraft, nextConfig)}
        />
      )}

      {configuringPlannedAircraft && configuringPlannedType && (
        <CabinConfiguratorModal
          plannedAircraft={configuringPlannedAircraft}
          aircraftType={configuringPlannedType}
          availableCashCents={
            planProjectionQuery.data?.projectedRemainingCashCents ?? world.player.cashCents
          }
          nextBoundaryMinute={
            planProjectionQuery.data?.nextBoundaryMinute ??
            fleetQuery.data?.nextBoundaryMinute ??
            world.simMinute
          }
          locale={locale}
          isSubmitting={amendMutation.isPending}
          serverError={cabinServerError}
          suspendedForMapPick={suspendedForMapPick}
          onClose={() => {
            setConfiguringPlannedKey(null);
            setCabinServerError(null);
          }}
          onSubmit={(nextConfig) =>
            handleAmendPlannedCabin(
              configuringPlannedAircraft,
              configuringPlannedType,
              nextConfig,
            )
          }
        />
      )}
    </div>
  );
}

export function FleetScreen({ world, locale, mode, onOpenQueuedPlans }: FleetScreenProps) {
  if (mode === 'aircraft') {
    return <AircraftMarketWorkspace world={world} locale={locale} />;
  }
  return (
    <OwnedFleetWorkspace
      world={world}
      locale={locale}
      {...(onOpenQueuedPlans ? { onOpenQueuedPlans } : {})}
    />
  );
}
