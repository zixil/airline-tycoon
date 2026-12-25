import {
  AIRLINE_POLICY_COOLDOWN_MINUTES,
  DEFAULT_AIRLINE_POLICY,
  resolveCarrierPositioningMode,
  type AirlinePolicyState,
  type EconomyLuggagePolicy,
  type EconomyMealPolicy,
  type PremiumCabinServiceStandard,
  type WorldSummaryResponse,
} from '@airline-tycoon/shared';
import type { TFunction } from 'i18next';
import type { SupportedLocale } from '../i18n/index.js';

export interface PublicAirlinePositioningSummary {
  readonly airlineId: string;
  readonly airlineName: string;
  readonly premiumnessReputationBps: number;
  readonly satisfactionReputationBps: number;
  readonly economyLuggagePolicy: EconomyLuggagePolicy;
  readonly economyMealPolicy: EconomyMealPolicy;
  readonly premiumCabinServiceStandard: PremiumCabinServiceStandard;
  readonly activeModelCount?: number | undefined;
  readonly activeMaintenanceFamilyCount?: number | undefined;
  readonly activeCockpitGroupCount?: number | undefined;
}

const KNOWN_MAINT_FAMILY_DISPLAY: Readonly<Record<string, string>> = Object.freeze({
  A320_FAM: 'A320',
  A330_FAM: 'A330',
  A340_FAM: 'A340',
  A350_FAM: 'A350',
  A380_FAM: 'A380',
  A220_FAM: 'A220',
  A300_A310_FAM: 'A300/A310',
  B737_ORIG_FAM: '737-200',
  B737_CL_FAM: '737 Classic',
  B737_NG_MAX_FAM: '737 NG/MAX',
  B757_FAM: '757',
  B767_FAM: '767',
  B777_FAM: '777',
  B777X_FAM: '777X',
  B787_FAM: '787',
  B747_CLASSIC_FAM: '747 Classic',
  B747_MODERN_FAM: '747-400/8',
  B707_FAM: '707',
  B717_FAM: '717',
  B727_FAM: '727',
  EJET_E1_FAM: 'E-Jet E1',
  EJET_E2_FAM: 'E-Jet E2',
  ERJ_FAM: 'ERJ 135/145',
  EMB120_FAM: 'EMB 120',
  CRJ_FAM: 'CRJ',
  DASH8_FAM: 'Dash 8',
  DHC6_FAM: 'DHC-6',
  DHC7_FAM: 'Dash 7',
  ATR_FAM: 'ATR 42/72',
  MD80_MD90_FAM: 'MD-80/90',
  MD11_FAM: 'MD-11',
  DC8_FAM: 'DC-8',
  DC9_FAM: 'DC-9',
  DC10_FAM: 'DC-10',
  L1011_FAM: 'L-1011',
  F28_FAM: 'Fokker F28',
  F50_FAM: 'Fokker 50',
  F70_F100_FAM: 'Fokker 70/100',
  BAE146_FAM: 'BAe 146/Avro',
  BAE_ATP_FAM: 'BAe ATP',
  JETSTREAM_FAM: 'Jetstream',
  DO328_TP_FAM: 'Do 328 TP',
  DO328_JET_FAM: 'Do 328JET',
  SF340_FAM: 'Saab 340',
  SB2000_FAM: 'Saab 2000',
  C909_FAM: 'COMAC C909',
  C919_FAM: 'COMAC C919',
  SSJ100_FAM: 'SSJ100',
  MC21_FAM: 'MC-21',
  AN148_FAM: 'An-148/158',
  TU154_FAM: 'Tu-154',
  TU204_FAM: 'Tu-204/214',
  IL86_FAM: 'Il-86',
  IL96_FAM: 'Il-96',
  IL114_FAM: 'Il-114',
  YAK42_FAM: 'Yak-42',
  MA60_FAM: 'MA60',
  L410_FAM: 'L-410',
  B1900_FAM: 'Beech 1900',
  SH360_FAM: 'Short 360',
  C208_FAM: 'Caravan',
  C402_FAM: 'Cessna 402',
  BN2_FAM: 'BN-2 Islander',
  CONCORDE_FAM: 'Concorde',
  SYNTH_TP_FAM: 'Synth TP',
  SYNTH_RJ_FAM: 'Synth RJ',
  SYNTH_NB_FAM: 'Synth NB',
  SYNTH_WB_FAM: 'Synth WB',
  SYNTH_VL_FAM: 'Synth VL',
});

const KNOWN_COCKPIT_GROUP_DISPLAY: Readonly<Record<string, string>> = Object.freeze({
  AIRBUS_FBW: 'Airbus FBW',
  AIRBUS_A220: 'Airbus A220',
  AIRBUS_A300_A310: 'Airbus A300/310',
  BOEING_737: 'Boeing 737',
  BOEING_757_767: 'Boeing 757/767',
  BOEING_777_787: 'Boeing 777/787',
  BOEING_747_CLASSIC: 'Boeing 747 FE',
  BOEING_747_MODERN: 'Boeing 747 Glass',
  BOEING_707: 'Boeing 707',
  BOEING_717: 'Boeing 717',
  BOEING_727: 'Boeing 727',
  EMBRAER_EJET: 'Embraer E-Jet',
  EMBRAER_ERJ: 'Embraer ERJ',
  EMBRAER_EMB120: 'EMB 120',
  BOMBARDIER_CRJ: 'Bombardier CRJ',
  DHC8_DASH8: 'De Havilland Dash 8',
  DHC7_DASH7: 'Dash 7',
  DHC6_TWIN_OTTER: 'Twin Otter',
  ATR_42_72: 'ATR 42/72',
  MDD_MD80_90: 'MD-80/90',
  MDD_MD11: 'MD-11',
  MDD_DC10: 'DC-10',
  DOUGLAS_DC8: 'DC-8',
  DOUGLAS_DC9: 'DC-9',
  LOCKHEED_L1011: 'L-1011',
  FOKKER_F28: 'Fokker F28',
  FOKKER_50: 'Fokker 50',
  FOKKER_70_100: 'Fokker 70/100',
  BAE_146_AVRO: 'BAe 146/Avro',
  BAE_ATP: 'BAe ATP',
  BAE_JETSTREAM: 'Jetstream',
  DORNIER_328_TP: 'Do 328 TP',
  DORNIER_328_JET: 'Do 328JET',
  SAAB_340: 'Saab 340',
  SAAB_2000: 'Saab 2000',
  COMAC_C909: 'COMAC C909',
  COMAC_C919: 'COMAC C919',
  SUKHOI_SSJ100: 'SSJ100',
  YAKOVLEV_MC21: 'MC-21',
  YAKOVLEV_YAK42: 'Yak-42',
  ANTONOV_148_158: 'An-148/158',
  TUPOLEV_TU154: 'Tu-154',
  TUPOLEV_TU204: 'Tu-204/214',
  ILYUSHIN_IL86: 'Il-86',
  ILYUSHIN_IL96: 'Il-96',
  ILYUSHIN_IL114: 'Il-114',
  XIAN_MA60: 'Xian MA60',
  LET_L410: 'Let L-410',
  BEECH_1900: 'Beech 1900',
  SHORT_360: 'Short 360',
  CESSNA_CARAVAN: 'Cessna Caravan',
  CESSNA_400: 'Cessna 402',
  BN2_ISLANDER: 'BN-2 Islander',
  CONCORDE_SST: 'Concorde SST',
  SYNTH_FBW_COCKPIT: 'Synth FBW',
  SYNTH_TP_COCKPIT: 'Synth TP',
  SYNTH_RJ_COCKPIT: 'Synth RJ',
  SYNTH_VL_COCKPIT: 'Synth VL',
});

export function formatMaintenanceFamilyDisplay(familyId: string): string {
  const known = KNOWN_MAINT_FAMILY_DISPLAY[familyId];
  if (known !== undefined) {
    return known;
  }
  return familyId
    .replace(/^MAINT_/, '')
    .replace(/_FAM$/, '')
    .replace(/_/g, ' ');
}

export function formatCockpitGroupDisplay(cockpitGroupId: string): string {
  const known = KNOWN_COCKPIT_GROUP_DISPLAY[cockpitGroupId];
  if (known !== undefined) {
    return known;
  }
  return cockpitGroupId
    .replace(/^COCKPIT_/, '')
    .replace(/_COCKPIT$/, '')
    .replace(/_/g, ' ');
}

/**
 * Formats an integer `0..10_000` basis-point reputation or proficiency score onto `0–100`
 * (displaying integers cleanly when divisible by `100`, otherwise `1` decimal place).
 */
export function formatScoreOutOf100(
  bps: number | null | undefined,
  locale: SupportedLocale,
): string {
  if (bps === null || bps === undefined || !Number.isFinite(bps)) {
    return '—';
  }
  const clamped = Math.max(0, Math.min(10_000, Math.round(bps)));
  const score = clamped / 100;
  const hasTenths = clamped % 10 !== 0 || clamped % 100 !== 0;
  return new Intl.NumberFormat(locale, {
    minimumFractionDigits: 0,
    maximumFractionDigits: hasTenths ? 1 : 0,
  }).format(score);
}

export function formatMultiplierFromBps(bps: number): string {
  return `${(bps / 10_000).toFixed(2)}×`;
}

export function formatSignedPercentFromDeltaBps(deltaBps: number): string {
  const pct = Math.round(deltaBps / 100);
  return pct >= 0 ? `+${String(pct)}%` : `${String(pct)}%`;
}

export interface FormattedCommonalityMultiplier {
  readonly multiplierText: string;
  readonly deltaText: string;
  readonly fullText: string;
  readonly tone: 'success' | 'neutral' | 'warning' | 'danger';
}

export function formatCommonalityMultiplierDisplay(
  bps: number,
  t: TFunction<'common'>,
): FormattedCommonalityMultiplier {
  const multiplierText = formatMultiplierFromBps(bps);
  const deltaBps = bps - 10_000;
  if (deltaBps === 0) {
    const baseline = t('commonality.baselineShort');
    return {
      multiplierText,
      deltaText: baseline,
      fullText: `${multiplierText} (${baseline})`,
      tone: 'neutral',
    };
  }
  const deltaText = formatSignedPercentFromDeltaBps(deltaBps);
  const tone: FormattedCommonalityMultiplier['tone'] =
    deltaBps < 0 ? 'success' : deltaBps >= 1_000 ? 'danger' : 'warning';
  return {
    multiplierText,
    deltaText,
    fullText: `${multiplierText} (${deltaText})`,
    tone,
  };
}

export function areAirlinePoliciesEqual(a: AirlinePolicyState, b: AirlinePolicyState): boolean {
  return (
    a.salaryTier === b.salaryTier &&
    a.economyLuggagePolicy === b.economyLuggagePolicy &&
    a.economyMealPolicy === b.economyMealPolicy &&
    a.premiumCabinServiceStandard === b.premiumCabinServiceStandard
  );
}

export interface PolicyCooldownEvaluation {
  readonly onCooldown: boolean;
  readonly availableAtMinute: number | null;
  readonly remainingMinutes: number;
  readonly remainingDays: number;
  readonly remainingHours: number;
  readonly remainingMins: number;
}

export function evaluatePolicyCooldown(
  lastPolicyChangeMinute: number | null | undefined,
  effectiveSimMinute: number,
): PolicyCooldownEvaluation {
  if (lastPolicyChangeMinute === null || lastPolicyChangeMinute === undefined) {
    return {
      onCooldown: false,
      availableAtMinute: null,
      remainingMinutes: 0,
      remainingDays: 0,
      remainingHours: 0,
      remainingMins: 0,
    };
  }
  const availableAtMinute = lastPolicyChangeMinute + AIRLINE_POLICY_COOLDOWN_MINUTES;
  const nowInt = Math.max(0, Math.floor(effectiveSimMinute));
  const remainingMinutes = Math.max(0, availableAtMinute - nowInt);
  if (remainingMinutes <= 0) {
    return {
      onCooldown: false,
      availableAtMinute,
      remainingMinutes: 0,
      remainingDays: 0,
      remainingHours: 0,
      remainingMins: 0,
    };
  }
  const remainingDays = Math.floor(remainingMinutes / 1_440);
  const remainingHours = Math.floor((remainingMinutes % 1_440) / 60);
  const remainingMins = remainingMinutes % 60;
  return {
    onCooldown: true,
    availableAtMinute,
    remainingMinutes,
    remainingDays,
    remainingHours,
    remainingMins,
  };
}

export function formatPolicyCooldownRemaining(
  cooldown: PolicyCooldownEvaluation,
  t: TFunction<'common'>,
): string {
  if (!cooldown.onCooldown) {
    return t('brandPolicy.cooldownReadyBadge');
  }
  if (cooldown.remainingDays > 0) {
    return t('brandPolicy.cooldownDaysHours', {
      days: cooldown.remainingDays,
      hours: cooldown.remainingHours,
    });
  }
  if (cooldown.remainingHours > 0) {
    return t('brandPolicy.cooldownHoursMinutes', {
      hours: cooldown.remainingHours,
      minutes: cooldown.remainingMins,
    });
  }
  return t('brandPolicy.cooldownMinutesOnly', {
    minutes: Math.max(1, cooldown.remainingMins),
  });
}

/**
 * Builds a strictly public-only positioning lookup map across own and rival airlines when
 * `carrierPositioningMode === 'v1'`. Never includes internal `salaryTier` or `staffProficiencyBps`.
 */
export function buildPublicAirlinePositioningMap(
  world: WorldSummaryResponse,
): ReadonlyMap<string, PublicAirlinePositioningSummary> {
  const map = new Map<string, PublicAirlinePositioningSummary>();
  if (resolveCarrierPositioningMode(world.settings) !== 'v1') {
    return map;
  }

  const ownPolicy = world.player.policy ?? DEFAULT_AIRLINE_POLICY;
  map.set(world.player.id, {
    airlineId: world.player.id,
    airlineName: world.player.name,
    premiumnessReputationBps: world.player.premiumnessReputationBps ?? 5_000,
    satisfactionReputationBps: world.player.satisfactionReputationBps ?? 7_000,
    economyLuggagePolicy: ownPolicy.economyLuggagePolicy,
    economyMealPolicy: ownPolicy.economyMealPolicy,
    premiumCabinServiceStandard: ownPolicy.premiumCabinServiceStandard,
    activeModelCount: world.player.fleetCommonality?.activeModelCount,
    activeMaintenanceFamilyCount: world.player.fleetCommonality?.activeMaintenanceFamilyCount,
    activeCockpitGroupCount: world.player.fleetCommonality?.activeCockpitGroupCount,
  });

  for (const rival of world.rivals) {
    if (
      rival.premiumnessReputationBps === undefined &&
      rival.satisfactionReputationBps === undefined &&
      rival.economyLuggagePolicy === undefined
    ) {
      continue;
    }
    map.set(rival.id, {
      airlineId: rival.id,
      airlineName: rival.name,
      premiumnessReputationBps: rival.premiumnessReputationBps ?? 5_000,
      satisfactionReputationBps: rival.satisfactionReputationBps ?? 7_000,
      economyLuggagePolicy:
        rival.economyLuggagePolicy ?? DEFAULT_AIRLINE_POLICY.economyLuggagePolicy,
      economyMealPolicy: rival.economyMealPolicy ?? DEFAULT_AIRLINE_POLICY.economyMealPolicy,
      premiumCabinServiceStandard:
        rival.premiumCabinServiceStandard ?? DEFAULT_AIRLINE_POLICY.premiumCabinServiceStandard,
      activeModelCount: rival.activeModelCount ?? rival.fleetCommonality?.activeModelCount,
      activeMaintenanceFamilyCount:
        rival.activeMaintenanceFamilyCount ?? rival.fleetCommonality?.activeMaintenanceFamilyCount,
      activeCockpitGroupCount:
        rival.activeCockpitGroupCount ?? rival.fleetCommonality?.activeCockpitGroupCount,
    });
  }

  return map;
}
