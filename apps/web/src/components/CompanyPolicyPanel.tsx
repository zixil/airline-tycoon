import {
  DEFAULT_AIRLINE_POLICY,
  DEFAULT_PREMIUMNESS_REPUTATION_BPS,
  DEFAULT_SATISFACTION_REPUTATION_BPS,
  DEFAULT_STAFF_PROFICIENCY_BPS,
  ECONOMY_LUGGAGE_POLICIES,
  ECONOMY_MEAL_POLICIES,
  MINUTES_PER_WEEK,
  PREMIUM_CABIN_SERVICE_STANDARDS,
  SALARY_TIERS,
  SALARY_TIER_SUMMARY_SPECS,
  asBatchId,
  asCommandId,
  computeEffectiveTargetProficiencyBps,
  resolveWorldClockMode,
  type AirlinePolicyState,
  type EconomyLuggagePolicy,
  type EconomyMealPolicy,
  type GetWorldOverviewResponse,
  type PlanProjectionResponse,
  type PlayerAirlineSummary,
  type PremiumCabinServiceStandard,
  type SalaryTier,
  type WorldSummaryResponse,
} from '@airline-tycoon/shared';
import { useQueryClient } from '@tanstack/react-query';
import { memo, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ApiClientError,
  getTrackedPlanQueueRevision,
  queryKeys,
  useSubmitCommandBatchMutation,
} from '../api/index.js';
import { translateApiError } from '../i18n/format.js';
import type { SupportedLocale } from '../i18n/index.js';
import {
  areAirlinePoliciesEqual,
  evaluatePolicyCooldown,
  formatMultiplierFromBps,
  formatPolicyCooldownRemaining,
  formatScoreOutOf100,
  type PolicyCooldownEvaluation,
} from '../screens/carrierPositioningUi.js';
import { resolveLiveExpectedVersion } from '../screens/realtimeTailHelpers.js';
import { useRealtimeStore } from '../state/useRealtimeStore.js';
import { PanelCard, StatusBadge } from './UiPrimitives.js';

export interface CompanyPolicyPanelProps {
  readonly world: WorldSummaryResponse;
  readonly livePlayer?: PlayerAirlineSummary | undefined;
  readonly planProjection?: PlanProjectionResponse | null | undefined;
  readonly locale: SupportedLocale;
}

/**
 * Isolated hook subscribing to quantized `15-minute` real-time simulation buckets so
 * `CompanyPolicyPanel` never re-renders at 60 FPS or on every `5m` sub-tick unless
 * cooldown state / displayed hour-minute readout changes.
 */
function useLiveCooldownEvaluation(
  world: WorldSummaryResponse,
  lastPolicyChangeMinute: number | null | undefined,
  isRealtime: boolean,
): PolicyCooldownEvaluation {
  const liveQuantizedSimMinute = useRealtimeStore((s) => {
    if (!isRealtime || s.worldId !== world.worldId) {
      return world.simMinute;
    }
    const raw = Math.max(0, Math.floor(s.anchorSimMinute));
    if (lastPolicyChangeMinute === null || lastPolicyChangeMinute === undefined) {
      return 0;
    }
    const avail = lastPolicyChangeMinute + 10_080;
    if (raw >= avail) {
      return avail;
    }
    return Math.floor(raw / 15) * 15;
  });

  const effectiveMinute = isRealtime
    ? liveQuantizedSimMinute
    : Math.ceil(world.simMinute / MINUTES_PER_WEEK) * MINUTES_PER_WEEK;

  return useMemo(
    () => evaluatePolicyCooldown(lastPolicyChangeMinute, effectiveMinute),
    [effectiveMinute, lastPolicyChangeMinute],
  );
}

export const CompanyPolicyPanel = memo(function CompanyPolicyPanel({
  world,
  livePlayer,
  planProjection = null,
  locale,
}: CompanyPolicyPanelProps) {
  const { t } = useTranslation(['common', 'errors']);
  const { t: tCommon } = useTranslation('common');
  const queryClient = useQueryClient();
  const isRealtime = resolveWorldClockMode(world.settings) === 'realtime';
  const submitMutation = useSubmitCommandBatchMutation(world.worldId);
  const seqRef = useRef(0);

  const player = livePlayer ?? world.player;

  // Check if a `SetAirlinePolicy` is already queued in legacy weekly mode
  const queuedWeeklyPolicy = useMemo<AirlinePolicyState | null>(() => {
    if (isRealtime || !planProjection) return null;
    let found: AirlinePolicyState | null = null;
    for (const plan of planProjection.pendingPlans) {
      for (const env of plan.batch.commands) {
        if (env.command.kind === 'SetAirlinePolicy') {
          found = env.command.policy;
        }
      }
    }
    return found;
  }, [isRealtime, planProjection]);

  const committedPolicy: AirlinePolicyState = useMemo(
    () => queuedWeeklyPolicy ?? player.policy ?? DEFAULT_AIRLINE_POLICY,
    [player.policy, queuedWeeklyPolicy],
  );

  // Render-isolated draft state: keyed by `worldId` so background `1s`/`10Hz` query & SSE updates
  // never overwrite unsaved user selections while the real-time clock runs at 16x / 32x.
  const [draftState, setDraftState] = useState<{
    readonly worldId: string;
    readonly draft: AirlinePolicyState | null;
  }>({
    worldId: world.worldId,
    draft: null,
  });
  const [feedbackNotice, setFeedbackNotice] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const activeDraftOverride =
    draftState.worldId === world.worldId ? draftState.draft : null;
  const effectiveDraft = activeDraftOverride ?? committedPolicy;
  const isDirty =
    activeDraftOverride !== null && !areAirlinePoliciesEqual(activeDraftOverride, committedPolicy);

  const lastPolicyChangeMinute =
    player.lastPolicyChangeMinute !== undefined
      ? player.lastPolicyChangeMinute
      : (world.player.lastPolicyChangeMinute ?? null);

  const cooldown = useLiveCooldownEvaluation(world, lastPolicyChangeMinute, isRealtime);
  const cooldownText = formatPolicyCooldownRemaining(cooldown, tCommon);

  const premiumnessBps =
    player.premiumnessReputationBps ?? DEFAULT_PREMIUMNESS_REPUTATION_BPS;
  const satisfactionBps =
    player.satisfactionReputationBps ?? DEFAULT_SATISFACTION_REPUTATION_BPS;
  const staffProficiencyBps =
    player.staffProficiencyBps ?? DEFAULT_STAFF_PROFICIENCY_BPS;

  const activeFamilies = player.fleetCommonality?.activeMaintenanceFamilyCount ?? 0;
  const activeCockpits = player.fleetCommonality?.activeCockpitGroupCount ?? 0;

  const activeSalarySpec = SALARY_TIER_SUMMARY_SPECS[committedPolicy.salaryTier];
  const effectiveTargetProfBps = computeEffectiveTargetProficiencyBps(
    committedPolicy.salaryTier,
    activeFamilies,
    activeCockpits,
  );
  const hasCockpitDrag = effectiveTargetProfBps < activeSalarySpec.targetProficiencyBps;

  const updateDraftField = <K extends keyof AirlinePolicyState>(
    field: K,
    value: AirlinePolicyState[K],
  ) => {
    setFeedbackNotice(null);
    setSubmitError(null);
    const nextDraft: AirlinePolicyState = {
      ...effectiveDraft,
      [field]: value,
    };
    setDraftState({
      worldId: world.worldId,
      draft: areAirlinePoliciesEqual(nextDraft, committedPolicy) ? null : nextDraft,
    });
  };

  const handleResetDraft = () => {
    setSubmitError(null);
    setFeedbackNotice(null);
    setDraftState({ worldId: world.worldId, draft: null });
  };

  const handleApplyPolicy = async () => {
    if (!isDirty || cooldown.onCooldown || submitMutation.isPending) {
      return;
    }
    setSubmitError(null);
    setFeedbackNotice(null);
    seqRef.current += 1;
    const expectedVersion = isRealtime
      ? resolveLiveExpectedVersion(world.worldId, world.stateVersion)
      : world.stateVersion;
    const suffix = `${String(expectedVersion)}-${String(seqRef.current)}`;
    const submittedPolicy: AirlinePolicyState = { ...effectiveDraft };

    try {
      const expectedQueueRevision = isRealtime
        ? undefined
        : getTrackedPlanQueueRevision(
            queryClient,
            world.worldId,
            world.stateVersion,
            planProjection?.planQueueRevision ?? world.planQueueRevision ?? 0,
          );
      const receipt = await submitMutation.mutateAsync({
        batch: {
          id: asBatchId(`batch-policy-${suffix}`),
          commands: [
            {
              id: asCommandId(`cmd-policy-${suffix}`),
              worldId: world.worldId,
              airlineId: world.playerAirlineId,
              expectedVersion,
              command: {
                kind: 'SetAirlinePolicy',
                policy: submittedPolicy,
              },
            },
          ],
        },
        ...(expectedQueueRevision !== undefined ? { expectedQueueRevision } : {}),
        label: tCommon('queuedPlans.cmdSetAirlinePolicy'),
      });

      if (isRealtime) {
        const appliedMinute =
          receipt.simMinute ??
          Math.floor(useRealtimeStore.getState().anchorSimMinute || world.simMinute);
        queryClient.setQueryData<WorldSummaryResponse>(
          queryKeys.worldSummary(world.worldId),
          (prev) =>
            prev
              ? {
                  ...prev,
                  stateVersion: Math.max(prev.stateVersion, receipt.stateVersion),
                  player: {
                    ...prev.player,
                    policy: submittedPolicy,
                    lastPolicyChangeMinute: appliedMinute,
                  },
                }
              : prev,
        );
        queryClient.setQueryData<GetWorldOverviewResponse>(
          queryKeys.worldOverview(world.worldId),
          (prev) =>
            prev
              ? {
                  ...prev,
                  stateVersion: Math.max(prev.stateVersion, receipt.stateVersion),
                  player: {
                    ...prev.player,
                    policy: submittedPolicy,
                    lastPolicyChangeMinute: appliedMinute,
                  },
                }
              : prev,
        );
      }

      setDraftState({ worldId: world.worldId, draft: null });
      setFeedbackNotice(
        isRealtime
          ? tCommon('brandPolicy.appliedImmediateNotice')
          : tCommon('brandPolicy.queuedWeeklyNotice', { batchId: receipt.batchId }),
      );
    } catch (err) {
      if (err instanceof ApiClientError) {
        setSubmitError(translateApiError(t, err.toEnvelopeError(), locale));
      } else {
        setSubmitError(err instanceof Error ? err.message : t('errors:INTERNAL_ERROR'));
      }
    }
  };

  const canApply =
    isDirty && !cooldown.onCooldown && !submitMutation.isPending && queuedWeeklyPolicy === null;

  return (
    <PanelCard
      title={tCommon('brandPolicy.panelTitle')}
      testId="company-policy-panel"
      actions={
        <div className="flex flex-wrap items-center gap-2">
          {isDirty && (
            <StatusBadge tone="warning" label={tCommon('brandPolicy.unsavedDraftBadge')} />
          )}
          {queuedWeeklyPolicy !== null && (
            <StatusBadge tone="info" label={tCommon('brandPolicy.queuedForNextWeekBadge')} />
          )}
          <span
            data-testid="policy-cooldown-status"
            data-on-cooldown={cooldown.onCooldown ? 'true' : 'false'}
          >
            <StatusBadge
              tone={cooldown.onCooldown ? 'warning' : 'success'}
              label={cooldownText}
            />
          </span>
        </div>
      }
    >
      <div className="space-y-4 text-xs">
        {/* 1. Reputation & Crew Readiness Meters (0–100) */}
        <div className="grid gap-3 md:grid-cols-3">
          {/* Premiumness */}
          <div
            data-testid="brand-meter-premiumness"
            className="space-y-1.5 rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-3"
          >
            <div className="flex items-baseline justify-between gap-2">
              <span className="font-semibold text-[var(--text-primary)]">
                {tCommon('brandPolicy.premiumnessLabel')}
              </span>
              <span
                data-testid="brand-score-premiumness"
                className="font-mono text-base font-bold text-[var(--accent)] tabular-nums"
              >
                {formatScoreOutOf100(premiumnessBps, locale)}{' '}
                <span className="text-[11px] font-normal text-[var(--text-secondary)]">/ 100</span>
              </span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg-surface-elevated)]">
              <div
                className="h-full rounded-full bg-[var(--accent)] transition-all"
                style={{ width: `${Math.min(100, Math.max(0, premiumnessBps / 100)).toFixed(1)}%` }}
              />
            </div>
            <div className="flex items-center justify-between text-[11px] text-[var(--text-secondary)]">
              <span>{tCommon('brandPolicy.publicMarketBadge')}</span>
              <span className="font-mono tabular-nums">
                {tCommon('brandPolicy.proficiencyCeilingShort', {
                  cap: formatScoreOutOf100(activeSalarySpec.proficiencyCapBps, locale),
                })}
              </span>
            </div>
            <p className="text-[11px] leading-snug text-[var(--text-secondary)]">
              {tCommon('brandPolicy.premiumnessDesc')}
            </p>
          </div>

          {/* Satisfaction */}
          <div
            data-testid="brand-meter-satisfaction"
            className="space-y-1.5 rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-3"
          >
            <div className="flex items-baseline justify-between gap-2">
              <span className="font-semibold text-[var(--text-primary)]">
                {tCommon('brandPolicy.satisfactionLabel')}
              </span>
              <span
                data-testid="brand-score-satisfaction"
                className="font-mono text-base font-bold text-[var(--status-positive)] tabular-nums"
              >
                {formatScoreOutOf100(satisfactionBps, locale)}{' '}
                <span className="text-[11px] font-normal text-[var(--text-secondary)]">/ 100</span>
              </span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg-surface-elevated)]">
              <div
                className="h-full rounded-full bg-[var(--status-positive)] transition-all"
                style={{ width: `${Math.min(100, Math.max(0, satisfactionBps / 100)).toFixed(1)}%` }}
              />
            </div>
            <div className="flex items-center justify-between text-[11px] text-[var(--text-secondary)]">
              <span>{tCommon('brandPolicy.publicMarketBadge')}</span>
              <span>{tCommon('brandPolicy.allCohortsTag')}</span>
            </div>
            <p className="text-[11px] leading-snug text-[var(--text-secondary)]">
              {tCommon('brandPolicy.satisfactionDesc')}
            </p>
          </div>

          {/* Staff Proficiency (Actor-Private) */}
          <div
            data-testid="brand-meter-proficiency"
            className="space-y-1.5 rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-3"
          >
            <div className="flex items-baseline justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <span className="font-semibold text-[var(--text-primary)]">
                  {tCommon('brandPolicy.staffProficiencyLabel')}
                </span>
                <span className="rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]">
                  {tCommon('brandPolicy.actorPrivateBadge')}
                </span>
              </div>
              <span
                data-testid="brand-score-proficiency"
                className="font-mono text-base font-bold text-[#7DD3FC] tabular-nums"
              >
                {formatScoreOutOf100(staffProficiencyBps, locale)}{' '}
                <span className="text-[11px] font-normal text-[var(--text-secondary)]">/ 100</span>
              </span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg-surface-elevated)]">
              <div
                className="h-full rounded-full bg-[#38BDF8] transition-all"
                style={{
                  width: `${Math.min(100, Math.max(0, staffProficiencyBps / 100)).toFixed(1)}%`,
                }}
              />
            </div>
            <div className="flex flex-wrap items-center justify-between gap-1 text-[11px] text-[var(--text-secondary)] tabular-nums">
              <span>
                {tCommon('brandPolicy.targetCeilingInline', {
                  target: formatScoreOutOf100(effectiveTargetProfBps, locale),
                })}
              </span>
              {hasCockpitDrag && (
                <span className="text-[#EDD49F]">
                  {tCommon('brandPolicy.cockpitDragInline', {
                    baseTarget: formatScoreOutOf100(activeSalarySpec.targetProficiencyBps, locale),
                  })}
                </span>
              )}
            </div>
            <p className="text-[11px] leading-snug text-[var(--text-secondary)]">
              {tCommon('brandPolicy.staffProficiencyDesc')}
            </p>
          </div>
        </div>

        {/* 2. Interactive Company Policy Editor (SetAirlinePolicy) */}
        <div
          data-testid="company-policy-editor"
          className="space-y-3 rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-xs font-semibold text-[var(--text-primary)]">
                {tCommon('brandPolicy.editorTitle')}
              </h3>
              <p className="text-[11px] text-[var(--text-secondary)]">
                {tCommon('brandPolicy.editorSubtitle')}
              </p>
            </div>
          </div>

          <div className="grid gap-3 lg:grid-cols-2">
            {/* Salary & Training Tier */}
            <div className="space-y-1.5" role="group" aria-label={tCommon('brandPolicy.salaryTierGroupLabel')}>
              <div className="flex items-center justify-between text-[11px]">
                <span className="font-semibold text-[var(--text-primary)]">
                  {tCommon('brandPolicy.salaryTierGroupLabel')}
                </span>
                <span className="text-[10px] text-[var(--text-secondary)]">
                  {tCommon('brandPolicy.actorPrivateBadge')}
                </span>
              </div>
              <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
                {SALARY_TIERS.map((tier: SalaryTier) => {
                  const spec = SALARY_TIER_SUMMARY_SPECS[tier];
                  const selected = effectiveDraft.salaryTier === tier;
                  const committed = committedPolicy.salaryTier === tier;
                  return (
                    <button
                      key={tier}
                      type="button"
                      data-testid={`policy-salary-${tier}`}
                      aria-pressed={selected}
                      onClick={() => {
                        updateDraftField('salaryTier', tier);
                      }}
                      className={`flex flex-col items-start rounded-[4px] border p-2 text-left transition ${
                        selected
                          ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--text-primary)]'
                          : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      <div className="flex w-full items-center justify-between gap-1">
                        <span className="font-semibold text-[var(--text-primary)]">
                          {tCommon(`brandPolicy.salary.${tier}`)}
                        </span>
                        {committed && (
                          <span className="font-mono text-[9px] text-[var(--accent)]">●</span>
                        )}
                      </div>
                      <span className="mt-0.5 font-mono text-[10px] tabular-nums">
                        {tCommon('brandPolicy.salaryMeta', {
                          mult: formatMultiplierFromBps(spec.salaryTierMultiplierBps),
                          target: formatScoreOutOf100(spec.targetProficiencyBps, locale),
                          cap: formatScoreOutOf100(spec.proficiencyCapBps, locale),
                        })}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Premium Cabin Service Standard */}
            <div className="space-y-1.5" role="group" aria-label={tCommon('brandPolicy.premiumStandardGroupLabel')}>
              <div className="flex items-center justify-between text-[11px]">
                <span className="font-semibold text-[var(--text-primary)]">
                  {tCommon('brandPolicy.premiumStandardGroupLabel')}
                </span>
                <span className="text-[10px] text-[var(--text-secondary)]">
                  {tCommon('brandPolicy.publicMarketBadge')}
                </span>
              </div>
              <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                {PREMIUM_CABIN_SERVICE_STANDARDS.map((std: PremiumCabinServiceStandard) => {
                  const selected = effectiveDraft.premiumCabinServiceStandard === std;
                  const committed = committedPolicy.premiumCabinServiceStandard === std;
                  return (
                    <button
                      key={std}
                      type="button"
                      data-testid={`policy-premium-${std}`}
                      aria-pressed={selected}
                      onClick={() => {
                        updateDraftField('premiumCabinServiceStandard', std);
                      }}
                      className={`flex flex-col items-start rounded-[4px] border p-2 text-left transition ${
                        selected
                          ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--text-primary)]'
                          : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      <div className="flex w-full items-center justify-between gap-1">
                        <span className="font-semibold text-[var(--text-primary)]">
                          {tCommon(`brandPolicy.premiumStandard.${std}`)}
                        </span>
                        {committed && (
                          <span className="font-mono text-[9px] text-[var(--accent)]">●</span>
                        )}
                      </div>
                      <span className="mt-0.5 text-[10px] leading-snug">
                        {tCommon(`brandPolicy.premiumStandardTradeoff.${std}`)}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Economy Luggage Policy */}
            <div className="space-y-1.5" role="group" aria-label={tCommon('brandPolicy.luggageGroupLabel')}>
              <div className="flex items-center justify-between text-[11px]">
                <span className="font-semibold text-[var(--text-primary)]">
                  {tCommon('brandPolicy.luggageGroupLabel')}
                </span>
                <span className="text-[10px] text-[var(--text-secondary)]">
                  {tCommon('brandPolicy.publicMarketBadge')}
                </span>
              </div>
              <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-3">
                {ECONOMY_LUGGAGE_POLICIES.map((pol: EconomyLuggagePolicy) => {
                  const selected = effectiveDraft.economyLuggagePolicy === pol;
                  const committed = committedPolicy.economyLuggagePolicy === pol;
                  return (
                    <button
                      key={pol}
                      type="button"
                      data-testid={`policy-luggage-${pol}`}
                      aria-pressed={selected}
                      onClick={() => {
                        updateDraftField('economyLuggagePolicy', pol);
                      }}
                      className={`flex flex-col items-start rounded-[4px] border p-2 text-left transition ${
                        selected
                          ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--text-primary)]'
                          : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      <div className="flex w-full items-center justify-between gap-1">
                        <span className="font-semibold text-[var(--text-primary)]">
                          {tCommon(`brandPolicy.luggage.${pol}`)}
                        </span>
                        {committed && (
                          <span className="font-mono text-[9px] text-[var(--accent)]">●</span>
                        )}
                      </div>
                      <span className="mt-0.5 text-[10px] leading-snug">
                        {tCommon(`brandPolicy.luggageTradeoff.${pol}`)}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Economy Meal Policy */}
            <div className="space-y-1.5" role="group" aria-label={tCommon('brandPolicy.mealGroupLabel')}>
              <div className="flex items-center justify-between text-[11px]">
                <span className="font-semibold text-[var(--text-primary)]">
                  {tCommon('brandPolicy.mealGroupLabel')}
                </span>
                <span className="text-[10px] text-[var(--text-secondary)]">
                  {tCommon('brandPolicy.publicMarketBadge')}
                </span>
              </div>
              <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-3">
                {ECONOMY_MEAL_POLICIES.map((pol: EconomyMealPolicy) => {
                  const selected = effectiveDraft.economyMealPolicy === pol;
                  const committed = committedPolicy.economyMealPolicy === pol;
                  return (
                    <button
                      key={pol}
                      type="button"
                      data-testid={`policy-meal-${pol}`}
                      aria-pressed={selected}
                      onClick={() => {
                        updateDraftField('economyMealPolicy', pol);
                      }}
                      className={`flex flex-col items-start rounded-[4px] border p-2 text-left transition ${
                        selected
                          ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--text-primary)]'
                          : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      <div className="flex w-full items-center justify-between gap-1">
                        <span className="font-semibold text-[var(--text-primary)]">
                          {tCommon(`brandPolicy.meal.${pol}`)}
                        </span>
                        {committed && (
                          <span className="font-mono text-[9px] text-[var(--accent)]">●</span>
                        )}
                      </div>
                      <span className="mt-0.5 text-[10px] leading-snug">
                        {tCommon(`brandPolicy.mealTradeoff.${pol}`)}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          {submitError && (
            <div
              role="alert"
              data-testid="policy-error-alert"
              className="rounded-[4px] border border-[var(--status-negative)]/60 bg-[var(--status-negative)]/14 px-3 py-2 text-xs text-[#F7C6C6]"
            >
              ✕ {submitError}
            </div>
          )}

          {feedbackNotice && (
            <div
              role="status"
              data-testid="policy-feedback-notice"
              className="rounded-[4px] border border-[var(--status-positive)]/55 bg-[var(--status-positive)]/14 px-3 py-2 text-xs text-[#A7DFBF]"
            >
              ✓ {feedbackNotice}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)]/70 pt-2.5">
            <span className="text-[11px] text-[var(--text-secondary)]">
              {cooldown.onCooldown
                ? tCommon('brandPolicy.cooldownLockedNote', { remaining: cooldownText })
                : tCommon('brandPolicy.cooldownRuleNote')}
            </span>

            <div className="flex items-center gap-2">
              {isDirty && (
                <button
                  type="button"
                  data-testid="policy-reset-btn"
                  disabled={submitMutation.isPending}
                  onClick={handleResetDraft}
                  className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-2.5 py-1 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)] disabled:opacity-45"
                >
                  {tCommon('brandPolicy.resetDraftAction')}
                </button>
              )}
              <button
                type="button"
                data-testid="policy-apply-btn"
                disabled={!canApply}
                onClick={() => {
                  void handleApplyPolicy();
                }}
                className="at-accent-btn rounded-[4px] px-3 py-1 text-xs font-semibold transition disabled:cursor-not-allowed disabled:opacity-45"
              >
                {submitMutation.isPending
                  ? tCommon('actions.saving')
                  : isRealtime
                    ? tCommon('brandPolicy.applyPolicyAction')
                    : tCommon('brandPolicy.queuePolicyAction')}
              </button>
            </div>
          </div>
        </div>
      </div>
    </PanelCard>
  );
});
