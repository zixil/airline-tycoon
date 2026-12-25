import type { AircraftTypeFixture, SalaryTier } from '../contracts/core.js';

export interface AircraftCommonalityClassification {
  readonly maintenanceFamily: string;
  readonly cockpitGroup: string;
}

export interface FleetCommonalityMetrics {
  readonly activeAircraftCount: number;
  readonly activeModelCount: number;
  readonly activeMaintenanceFamilyCount: number;
  readonly activeCockpitGroupCount: number;
  readonly maintCommonalityMultiplierBps: number;
  readonly crewCommonalityMultiplierBps: number;
}

export type MarginalCommonalityTier =
  | 'first_aircraft'
  | 'in_fleet_model'
  | 'same_family_variant'
  | 'shared_cockpit_ccq'
  | 'new_family_and_cockpit';

export type MarginalDilutionTier = 'none' | 'low' | 'moderate' | 'full';

export interface MarginalCommonalityImpact {
  readonly tier: MarginalCommonalityTier;
  readonly candidateClassification: AircraftCommonalityClassification;
  readonly before: FleetCommonalityMetrics;
  readonly after: FleetCommonalityMetrics;
  readonly maintDeltaBps: number;
  readonly crewDeltaBps: number;
  readonly dilutionTier: MarginalDilutionTier;
  readonly dilutionFactorBps: number;
}

export interface SalaryTierSummarySpec {
  readonly salaryTierMultiplierBps: number;
  readonly targetProficiencyBps: number;
  readonly hireProficiencyBps: number;
  readonly proficiencyCapBps: number;
}

/**
 * Shared read-only UI & domain reference summary for company-wide `SalaryTier` (`ADR 0016 §2.3.1`).
 */
export const SALARY_TIER_SUMMARY_SPECS: Readonly<Record<SalaryTier, SalaryTierSummarySpec>> =
  Object.freeze({
    lean: Object.freeze({
      salaryTierMultiplierBps: 8_800,
      targetProficiencyBps: 5_200,
      hireProficiencyBps: 4_200,
      proficiencyCapBps: 6_200,
    }),
    standard: Object.freeze({
      salaryTierMultiplierBps: 10_000,
      targetProficiencyBps: 7_000,
      hireProficiencyBps: 5_200,
      proficiencyCapBps: 8_200,
    }),
    competitive: Object.freeze({
      salaryTierMultiplierBps: 11_400,
      targetProficiencyBps: 8_500,
      hireProficiencyBps: 6_000,
      proficiencyCapBps: 9_400,
    }),
    premier: Object.freeze({
      salaryTierMultiplierBps: 13_000,
      targetProficiencyBps: 9_700,
      hireProficiencyBps: 6_600,
      proficiencyCapBps: 10_000,
    }),
  });

/**
 * Computes effective steady-state `staffProficiencyBps` target accounting for multi-cockpit
 * simulator/training fragmentation (`ADR 0016 §2.3.2`).
 */
export function computeEffectiveTargetProficiencyBps(
  salaryTier: SalaryTier,
  activeMaintenanceFamilyCount: number,
  activeCockpitGroupCount: number,
): number {
  const spec = SALARY_TIER_SUMMARY_SPECS[salaryTier];
  const f = Math.max(0, Math.trunc(activeMaintenanceFamilyCount));
  const c = Math.max(0, Math.min(f, Math.trunc(activeCockpitGroupCount)));
  const cockpitDrag = 150 * Math.max(0, c - 1) + 40 * Math.max(0, f - c);
  return Math.max(2_500, spec.targetProficiencyBps - cockpitDrag);
}

/**
 * Exhaustive 144-model real-world catalog commonality lookup (`ADR 0016 §2.2.2`).
 * Maps every `aircraftTypeId` in `catalog-real-iata-5000-v1.json` into 64 `maintenanceFamily`
 * buckets and 54 `cockpitGroup` pools with strict functional hierarchy `cockpitGroup = f(maintenanceFamily)`
 * so `1 <= C <= F <= M` holds for every non-empty fleet subset.
 */
export const REAL_AIRCRAFT_COMMONALITY_BY_ID: Readonly<
  Record<string, AircraftCommonalityClassification>
> = Object.freeze({
  // 1. AIRBUS_FBW (5 maintenance families, 21 models)
  AC_A318: Object.freeze({ maintenanceFamily: 'A320_FAM', cockpitGroup: 'AIRBUS_FBW' }),
  AC_A319: Object.freeze({ maintenanceFamily: 'A320_FAM', cockpitGroup: 'AIRBUS_FBW' }),
  AC_A320_200: Object.freeze({ maintenanceFamily: 'A320_FAM', cockpitGroup: 'AIRBUS_FBW' }),
  AC_A321_200: Object.freeze({ maintenanceFamily: 'A320_FAM', cockpitGroup: 'AIRBUS_FBW' }),
  AC_A319NEO: Object.freeze({ maintenanceFamily: 'A320_FAM', cockpitGroup: 'AIRBUS_FBW' }),
  AC_A320NEO: Object.freeze({ maintenanceFamily: 'A320_FAM', cockpitGroup: 'AIRBUS_FBW' }),
  AC_A321NEO: Object.freeze({ maintenanceFamily: 'A320_FAM', cockpitGroup: 'AIRBUS_FBW' }),
  AC_A321LR: Object.freeze({ maintenanceFamily: 'A320_FAM', cockpitGroup: 'AIRBUS_FBW' }),
  AC_A321XLR: Object.freeze({ maintenanceFamily: 'A320_FAM', cockpitGroup: 'AIRBUS_FBW' }),
  AC_A330_200: Object.freeze({ maintenanceFamily: 'A330_FAM', cockpitGroup: 'AIRBUS_FBW' }),
  AC_A330_300: Object.freeze({ maintenanceFamily: 'A330_FAM', cockpitGroup: 'AIRBUS_FBW' }),
  AC_A330_800: Object.freeze({ maintenanceFamily: 'A330_FAM', cockpitGroup: 'AIRBUS_FBW' }),
  AC_A330_900: Object.freeze({ maintenanceFamily: 'A330_FAM', cockpitGroup: 'AIRBUS_FBW' }),
  AC_A340_200: Object.freeze({ maintenanceFamily: 'A340_FAM', cockpitGroup: 'AIRBUS_FBW' }),
  AC_A340_300: Object.freeze({ maintenanceFamily: 'A340_FAM', cockpitGroup: 'AIRBUS_FBW' }),
  AC_A340_500: Object.freeze({ maintenanceFamily: 'A340_FAM', cockpitGroup: 'AIRBUS_FBW' }),
  AC_A340_600: Object.freeze({ maintenanceFamily: 'A340_FAM', cockpitGroup: 'AIRBUS_FBW' }),
  AC_A350_900: Object.freeze({ maintenanceFamily: 'A350_FAM', cockpitGroup: 'AIRBUS_FBW' }),
  AC_A350_900ULR: Object.freeze({ maintenanceFamily: 'A350_FAM', cockpitGroup: 'AIRBUS_FBW' }),
  AC_A350_1000: Object.freeze({ maintenanceFamily: 'A350_FAM', cockpitGroup: 'AIRBUS_FBW' }),
  AC_A380_800: Object.freeze({ maintenanceFamily: 'A380_FAM', cockpitGroup: 'AIRBUS_FBW' }),

  // 2. BOEING_737 (3 maintenance families, 13 models)
  AC_B737_200: Object.freeze({ maintenanceFamily: 'B737_ORIG_FAM', cockpitGroup: 'BOEING_737' }),
  AC_B737_300: Object.freeze({ maintenanceFamily: 'B737_CL_FAM', cockpitGroup: 'BOEING_737' }),
  AC_B737_400: Object.freeze({ maintenanceFamily: 'B737_CL_FAM', cockpitGroup: 'BOEING_737' }),
  AC_B737_500: Object.freeze({ maintenanceFamily: 'B737_CL_FAM', cockpitGroup: 'BOEING_737' }),
  AC_B737_600: Object.freeze({ maintenanceFamily: 'B737_NG_MAX_FAM', cockpitGroup: 'BOEING_737' }),
  AC_B737_700: Object.freeze({ maintenanceFamily: 'B737_NG_MAX_FAM', cockpitGroup: 'BOEING_737' }),
  AC_B737_800: Object.freeze({ maintenanceFamily: 'B737_NG_MAX_FAM', cockpitGroup: 'BOEING_737' }),
  AC_B737_900ER: Object.freeze({ maintenanceFamily: 'B737_NG_MAX_FAM', cockpitGroup: 'BOEING_737' }),
  AC_B737_MAX7: Object.freeze({ maintenanceFamily: 'B737_NG_MAX_FAM', cockpitGroup: 'BOEING_737' }),
  AC_B737_MAX8: Object.freeze({ maintenanceFamily: 'B737_NG_MAX_FAM', cockpitGroup: 'BOEING_737' }),
  AC_B737_MAX8200: Object.freeze({
    maintenanceFamily: 'B737_NG_MAX_FAM',
    cockpitGroup: 'BOEING_737',
  }),
  AC_B737_MAX9: Object.freeze({ maintenanceFamily: 'B737_NG_MAX_FAM', cockpitGroup: 'BOEING_737' }),
  AC_B737_MAX10: Object.freeze({ maintenanceFamily: 'B737_NG_MAX_FAM', cockpitGroup: 'BOEING_737' }),

  // 3. BOEING_757_767 (2 maintenance families, 5 models)
  AC_B757_200: Object.freeze({ maintenanceFamily: 'B757_FAM', cockpitGroup: 'BOEING_757_767' }),
  AC_B757_300: Object.freeze({ maintenanceFamily: 'B757_FAM', cockpitGroup: 'BOEING_757_767' }),
  AC_B767_200ER: Object.freeze({ maintenanceFamily: 'B767_FAM', cockpitGroup: 'BOEING_757_767' }),
  AC_B767_300ER: Object.freeze({ maintenanceFamily: 'B767_FAM', cockpitGroup: 'BOEING_757_767' }),
  AC_B767_400ER: Object.freeze({ maintenanceFamily: 'B767_FAM', cockpitGroup: 'BOEING_757_767' }),

  // 4. BOEING_777_787 (3 maintenance families, 10 models)
  AC_B777_200: Object.freeze({ maintenanceFamily: 'B777_FAM', cockpitGroup: 'BOEING_777_787' }),
  AC_B777_200ER: Object.freeze({ maintenanceFamily: 'B777_FAM', cockpitGroup: 'BOEING_777_787' }),
  AC_B777_200LR: Object.freeze({ maintenanceFamily: 'B777_FAM', cockpitGroup: 'BOEING_777_787' }),
  AC_B777_300: Object.freeze({ maintenanceFamily: 'B777_FAM', cockpitGroup: 'BOEING_777_787' }),
  AC_B777_300ER: Object.freeze({ maintenanceFamily: 'B777_FAM', cockpitGroup: 'BOEING_777_787' }),
  AC_B777_8: Object.freeze({ maintenanceFamily: 'B777X_FAM', cockpitGroup: 'BOEING_777_787' }),
  AC_B777_9: Object.freeze({ maintenanceFamily: 'B777X_FAM', cockpitGroup: 'BOEING_777_787' }),
  AC_B787_8: Object.freeze({ maintenanceFamily: 'B787_FAM', cockpitGroup: 'BOEING_777_787' }),
  AC_B787_9: Object.freeze({ maintenanceFamily: 'B787_FAM', cockpitGroup: 'BOEING_777_787' }),
  AC_B787_10: Object.freeze({ maintenanceFamily: 'B787_FAM', cockpitGroup: 'BOEING_777_787' }),

  // 5. EMBRAER_EJET (2 maintenance families, 7 models)
  AC_E170: Object.freeze({ maintenanceFamily: 'EJET_E1_FAM', cockpitGroup: 'EMBRAER_EJET' }),
  AC_E175: Object.freeze({ maintenanceFamily: 'EJET_E1_FAM', cockpitGroup: 'EMBRAER_EJET' }),
  AC_E190: Object.freeze({ maintenanceFamily: 'EJET_E1_FAM', cockpitGroup: 'EMBRAER_EJET' }),
  AC_E195: Object.freeze({ maintenanceFamily: 'EJET_E1_FAM', cockpitGroup: 'EMBRAER_EJET' }),
  AC_E175_E2: Object.freeze({ maintenanceFamily: 'EJET_E2_FAM', cockpitGroup: 'EMBRAER_EJET' }),
  AC_E190_E2: Object.freeze({ maintenanceFamily: 'EJET_E2_FAM', cockpitGroup: 'EMBRAER_EJET' }),
  AC_E195_E2: Object.freeze({ maintenanceFamily: 'EJET_E2_FAM', cockpitGroup: 'EMBRAER_EJET' }),

  // Standalone Airbus lineages (ex-CSeries A220 and non-FBW A300/A310)
  AC_A220_100: Object.freeze({ maintenanceFamily: 'A220_FAM', cockpitGroup: 'AIRBUS_A220' }),
  AC_A220_300: Object.freeze({ maintenanceFamily: 'A220_FAM', cockpitGroup: 'AIRBUS_A220' }),
  AC_A300B4: Object.freeze({
    maintenanceFamily: 'A300_A310_FAM',
    cockpitGroup: 'AIRBUS_A300_A310',
  }),
  AC_A300_600R: Object.freeze({
    maintenanceFamily: 'A300_A310_FAM',
    cockpitGroup: 'AIRBUS_A300_A310',
  }),
  AC_A310_200: Object.freeze({
    maintenanceFamily: 'A300_A310_FAM',
    cockpitGroup: 'AIRBUS_A300_A310',
  }),
  AC_A310_300: Object.freeze({
    maintenanceFamily: 'A300_A310_FAM',
    cockpitGroup: 'AIRBUS_A300_A310',
  }),

  // Light / Commuter & Turboprops
  AC_BN2B: Object.freeze({ maintenanceFamily: 'BN2_FAM', cockpitGroup: 'BN2_ISLANDER' }),
  AC_C402C: Object.freeze({ maintenanceFamily: 'C402_FAM', cockpitGroup: 'CESSNA_400' }),
  AC_C208B: Object.freeze({ maintenanceFamily: 'C208_FAM', cockpitGroup: 'CESSNA_CARAVAN' }),
  AC_DHC6_400: Object.freeze({ maintenanceFamily: 'DHC6_FAM', cockpitGroup: 'DHC6_TWIN_OTTER' }),
  AC_L410NG: Object.freeze({ maintenanceFamily: 'L410_FAM', cockpitGroup: 'LET_L410' }),
  AC_B1900D: Object.freeze({ maintenanceFamily: 'B1900_FAM', cockpitGroup: 'BEECH_1900' }),
  AC_J31: Object.freeze({ maintenanceFamily: 'JETSTREAM_FAM', cockpitGroup: 'BAE_JETSTREAM' }),
  AC_J41: Object.freeze({ maintenanceFamily: 'JETSTREAM_FAM', cockpitGroup: 'BAE_JETSTREAM' }),
  AC_SH360: Object.freeze({ maintenanceFamily: 'SH360_FAM', cockpitGroup: 'SHORT_360' }),
  AC_E120ER: Object.freeze({ maintenanceFamily: 'EMB120_FAM', cockpitGroup: 'EMBRAER_EMB120' }),
  AC_SF340B: Object.freeze({ maintenanceFamily: 'SF340_FAM', cockpitGroup: 'SAAB_340' }),
  AC_SB2000: Object.freeze({ maintenanceFamily: 'SB2000_FAM', cockpitGroup: 'SAAB_2000' }),
  AC_DO328: Object.freeze({ maintenanceFamily: 'DO328_TP_FAM', cockpitGroup: 'DORNIER_328_TP' }),
  AC_J328: Object.freeze({ maintenanceFamily: 'DO328_JET_FAM', cockpitGroup: 'DORNIER_328_JET' }),
  AC_DHC7: Object.freeze({ maintenanceFamily: 'DHC7_FAM', cockpitGroup: 'DHC7_DASH7' }),
  AC_DH8_100: Object.freeze({ maintenanceFamily: 'DASH8_FAM', cockpitGroup: 'DHC8_DASH8' }),
  AC_DH8_200: Object.freeze({ maintenanceFamily: 'DASH8_FAM', cockpitGroup: 'DHC8_DASH8' }),
  AC_DH8_300: Object.freeze({ maintenanceFamily: 'DASH8_FAM', cockpitGroup: 'DHC8_DASH8' }),
  AC_DH8_400: Object.freeze({ maintenanceFamily: 'DASH8_FAM', cockpitGroup: 'DHC8_DASH8' }),
  AC_F50: Object.freeze({ maintenanceFamily: 'F50_FAM', cockpitGroup: 'FOKKER_50' }),
  AC_ATP: Object.freeze({ maintenanceFamily: 'BAE_ATP_FAM', cockpitGroup: 'BAE_ATP' }),
  AC_AT42_300: Object.freeze({ maintenanceFamily: 'ATR_FAM', cockpitGroup: 'ATR_42_72' }),
  AC_AT42_500: Object.freeze({ maintenanceFamily: 'ATR_FAM', cockpitGroup: 'ATR_42_72' }),
  AC_AT42_600: Object.freeze({ maintenanceFamily: 'ATR_FAM', cockpitGroup: 'ATR_42_72' }),
  AC_AT42_600S: Object.freeze({ maintenanceFamily: 'ATR_FAM', cockpitGroup: 'ATR_42_72' }),
  AC_AT72_200: Object.freeze({ maintenanceFamily: 'ATR_FAM', cockpitGroup: 'ATR_42_72' }),
  AC_AT72_500: Object.freeze({ maintenanceFamily: 'ATR_FAM', cockpitGroup: 'ATR_42_72' }),
  AC_AT72_600: Object.freeze({ maintenanceFamily: 'ATR_FAM', cockpitGroup: 'ATR_42_72' }),
  AC_MA60: Object.freeze({ maintenanceFamily: 'MA60_FAM', cockpitGroup: 'XIAN_MA60' }),
  AC_IL114: Object.freeze({ maintenanceFamily: 'IL114_FAM', cockpitGroup: 'ILYUSHIN_IL114' }),

  // Regional Jets
  AC_ERJ135: Object.freeze({ maintenanceFamily: 'ERJ_FAM', cockpitGroup: 'EMBRAER_ERJ' }),
  AC_ERJ140: Object.freeze({ maintenanceFamily: 'ERJ_FAM', cockpitGroup: 'EMBRAER_ERJ' }),
  AC_ERJ145: Object.freeze({ maintenanceFamily: 'ERJ_FAM', cockpitGroup: 'EMBRAER_ERJ' }),
  AC_ERJ145XR: Object.freeze({ maintenanceFamily: 'ERJ_FAM', cockpitGroup: 'EMBRAER_ERJ' }),
  AC_CRJ200: Object.freeze({ maintenanceFamily: 'CRJ_FAM', cockpitGroup: 'BOMBARDIER_CRJ' }),
  AC_CRJ550: Object.freeze({ maintenanceFamily: 'CRJ_FAM', cockpitGroup: 'BOMBARDIER_CRJ' }),
  AC_CRJ700: Object.freeze({ maintenanceFamily: 'CRJ_FAM', cockpitGroup: 'BOMBARDIER_CRJ' }),
  AC_CRJ900: Object.freeze({ maintenanceFamily: 'CRJ_FAM', cockpitGroup: 'BOMBARDIER_CRJ' }),
  AC_CRJ1000: Object.freeze({ maintenanceFamily: 'CRJ_FAM', cockpitGroup: 'BOMBARDIER_CRJ' }),
  AC_F28_4000: Object.freeze({ maintenanceFamily: 'F28_FAM', cockpitGroup: 'FOKKER_F28' }),
  AC_F70: Object.freeze({ maintenanceFamily: 'F70_F100_FAM', cockpitGroup: 'FOKKER_70_100' }),
  AC_F100: Object.freeze({ maintenanceFamily: 'F70_F100_FAM', cockpitGroup: 'FOKKER_70_100' }),
  AC_BAE146_100: Object.freeze({ maintenanceFamily: 'BAE146_FAM', cockpitGroup: 'BAE_146_AVRO' }),
  AC_BAE146_200: Object.freeze({ maintenanceFamily: 'BAE146_FAM', cockpitGroup: 'BAE_146_AVRO' }),
  AC_BAE146_300: Object.freeze({ maintenanceFamily: 'BAE146_FAM', cockpitGroup: 'BAE_146_AVRO' }),
  AC_AN148: Object.freeze({ maintenanceFamily: 'AN148_FAM', cockpitGroup: 'ANTONOV_148_158' }),
  AC_AN158: Object.freeze({ maintenanceFamily: 'AN148_FAM', cockpitGroup: 'ANTONOV_148_158' }),
  AC_SSJ100: Object.freeze({ maintenanceFamily: 'SSJ100_FAM', cockpitGroup: 'SUKHOI_SSJ100' }),
  AC_C909: Object.freeze({ maintenanceFamily: 'C909_FAM', cockpitGroup: 'COMAC_C909' }),

  // Classic & Other Narrowbodies
  AC_B707_320B: Object.freeze({ maintenanceFamily: 'B707_FAM', cockpitGroup: 'BOEING_707' }),
  AC_DC8_73: Object.freeze({ maintenanceFamily: 'DC8_FAM', cockpitGroup: 'DOUGLAS_DC8' }),
  AC_DC9_30: Object.freeze({ maintenanceFamily: 'DC9_FAM', cockpitGroup: 'DOUGLAS_DC9' }),
  AC_DC9_50: Object.freeze({ maintenanceFamily: 'DC9_FAM', cockpitGroup: 'DOUGLAS_DC9' }),
  AC_MD82: Object.freeze({ maintenanceFamily: 'MD80_MD90_FAM', cockpitGroup: 'MDD_MD80_90' }),
  AC_MD83: Object.freeze({ maintenanceFamily: 'MD80_MD90_FAM', cockpitGroup: 'MDD_MD80_90' }),
  AC_MD87: Object.freeze({ maintenanceFamily: 'MD80_MD90_FAM', cockpitGroup: 'MDD_MD80_90' }),
  AC_MD88: Object.freeze({ maintenanceFamily: 'MD80_MD90_FAM', cockpitGroup: 'MDD_MD80_90' }),
  AC_MD90: Object.freeze({ maintenanceFamily: 'MD80_MD90_FAM', cockpitGroup: 'MDD_MD80_90' }),
  AC_B717_200: Object.freeze({ maintenanceFamily: 'B717_FAM', cockpitGroup: 'BOEING_717' }),
  AC_B727_200: Object.freeze({ maintenanceFamily: 'B727_FAM', cockpitGroup: 'BOEING_727' }),
  AC_YK42D: Object.freeze({ maintenanceFamily: 'YAK42_FAM', cockpitGroup: 'YAKOVLEV_YAK42' }),
  AC_TU154M: Object.freeze({ maintenanceFamily: 'TU154_FAM', cockpitGroup: 'TUPOLEV_TU154' }),
  AC_TU204: Object.freeze({ maintenanceFamily: 'TU204_FAM', cockpitGroup: 'TUPOLEV_TU204' }),
  AC_TU214: Object.freeze({ maintenanceFamily: 'TU204_FAM', cockpitGroup: 'TUPOLEV_TU204' }),
  AC_C919: Object.freeze({ maintenanceFamily: 'C919_FAM', cockpitGroup: 'COMAC_C919' }),
  AC_MC21_300: Object.freeze({ maintenanceFamily: 'MC21_FAM', cockpitGroup: 'YAKOVLEV_MC21' }),

  // Classic Widebodies, Jumbos & Supersonic
  AC_DC10_10: Object.freeze({ maintenanceFamily: 'DC10_FAM', cockpitGroup: 'MDD_DC10' }),
  AC_DC10_30: Object.freeze({ maintenanceFamily: 'DC10_FAM', cockpitGroup: 'MDD_DC10' }),
  AC_MD11: Object.freeze({ maintenanceFamily: 'MD11_FAM', cockpitGroup: 'MDD_MD11' }),
  AC_MD11ER: Object.freeze({ maintenanceFamily: 'MD11_FAM', cockpitGroup: 'MDD_MD11' }),
  AC_L1011_100: Object.freeze({ maintenanceFamily: 'L1011_FAM', cockpitGroup: 'LOCKHEED_L1011' }),
  AC_L1011_500: Object.freeze({ maintenanceFamily: 'L1011_FAM', cockpitGroup: 'LOCKHEED_L1011' }),
  AC_IL86: Object.freeze({ maintenanceFamily: 'IL86_FAM', cockpitGroup: 'ILYUSHIN_IL86' }),
  AC_IL96_300: Object.freeze({ maintenanceFamily: 'IL96_FAM', cockpitGroup: 'ILYUSHIN_IL96' }),
  AC_IL96_400M: Object.freeze({ maintenanceFamily: 'IL96_FAM', cockpitGroup: 'ILYUSHIN_IL96' }),
  AC_B747SP: Object.freeze({
    maintenanceFamily: 'B747_CLASSIC_FAM',
    cockpitGroup: 'BOEING_747_CLASSIC',
  }),
  AC_B747_200B: Object.freeze({
    maintenanceFamily: 'B747_CLASSIC_FAM',
    cockpitGroup: 'BOEING_747_CLASSIC',
  }),
  AC_B747_300: Object.freeze({
    maintenanceFamily: 'B747_CLASSIC_FAM',
    cockpitGroup: 'BOEING_747_CLASSIC',
  }),
  AC_B747_400: Object.freeze({
    maintenanceFamily: 'B747_MODERN_FAM',
    cockpitGroup: 'BOEING_747_MODERN',
  }),
  AC_B747_400D: Object.freeze({
    maintenanceFamily: 'B747_MODERN_FAM',
    cockpitGroup: 'BOEING_747_MODERN',
  }),
  AC_B747_8I: Object.freeze({
    maintenanceFamily: 'B747_MODERN_FAM',
    cockpitGroup: 'BOEING_747_MODERN',
  }),
  AC_CONCORDE: Object.freeze({ maintenanceFamily: 'CONCORDE_FAM', cockpitGroup: 'CONCORDE_SST' }),
});

/**
 * Synthetic test catalog commonality lookup (`catalog-mvp-100-v1.json` & `catalog-m0-v1.json`)
 * when `carrierPositioningMode === 'v1'` (`ADR 0016 §2.2.2`).
 */
export const SYNTHETIC_AIRCRAFT_COMMONALITY_BY_ID: Readonly<
  Record<string, AircraftCommonalityClassification>
> = Object.freeze({
  AC_TP_50: Object.freeze({ maintenanceFamily: 'SYNTH_TP_FAM', cockpitGroup: 'SYNTH_TP_COCKPIT' }),
  AC_TP_78: Object.freeze({ maintenanceFamily: 'SYNTH_TP_FAM', cockpitGroup: 'SYNTH_TP_COCKPIT' }),
  AC_REG_70: Object.freeze({ maintenanceFamily: 'SYNTH_RJ_FAM', cockpitGroup: 'SYNTH_RJ_COCKPIT' }),
  AC_RJ_90: Object.freeze({ maintenanceFamily: 'SYNTH_RJ_FAM', cockpitGroup: 'SYNTH_RJ_COCKPIT' }),
  AC_NB_130: Object.freeze({
    maintenanceFamily: 'SYNTH_NB_FAM',
    cockpitGroup: 'SYNTH_FBW_COCKPIT',
  }),
  AC_NB_180: Object.freeze({
    maintenanceFamily: 'SYNTH_NB_FAM',
    cockpitGroup: 'SYNTH_FBW_COCKPIT',
  }),
  AC_NB_220LR: Object.freeze({
    maintenanceFamily: 'SYNTH_NB_FAM',
    cockpitGroup: 'SYNTH_FBW_COCKPIT',
  }),
  AC_WB_260: Object.freeze({
    maintenanceFamily: 'SYNTH_WB_FAM',
    cockpitGroup: 'SYNTH_FBW_COCKPIT',
  }),
  AC_WB_320: Object.freeze({
    maintenanceFamily: 'SYNTH_WB_FAM',
    cockpitGroup: 'SYNTH_FBW_COCKPIT',
  }),
  AC_WB_340: Object.freeze({
    maintenanceFamily: 'SYNTH_WB_FAM',
    cockpitGroup: 'SYNTH_FBW_COCKPIT',
  }),
  AC_WB_380ULR: Object.freeze({
    maintenanceFamily: 'SYNTH_WB_FAM',
    cockpitGroup: 'SYNTH_FBW_COCKPIT',
  }),
  AC_VL_460: Object.freeze({ maintenanceFamily: 'SYNTH_VL_FAM', cockpitGroup: 'SYNTH_VL_COCKPIT' }),
});

function buildKnownFamilyToCockpitMap(): Readonly<Record<string, string>> {
  const map: Record<string, string> = {};
  for (const table of [REAL_AIRCRAFT_COMMONALITY_BY_ID, SYNTHETIC_AIRCRAFT_COMMONALITY_BY_ID]) {
    for (const [id, entry] of Object.entries(table)) {
      const existing = map[entry.maintenanceFamily];
      if (existing !== undefined && existing !== entry.cockpitGroup) {
        throw new Error(
          `Functional commonality violation on ${id}: maintenanceFamily "${entry.maintenanceFamily}" maps to both "${existing}" and "${entry.cockpitGroup}"`,
        );
      }
      map[entry.maintenanceFamily] = entry.cockpitGroup;
    }
  }
  return Object.freeze(map);
}

export const KNOWN_MAINTENANCE_FAMILY_TO_COCKPIT_GROUP: Readonly<Record<string, string>> =
  buildKnownFamilyToCockpitMap();

/**
 * Resolves deterministic `(maintenanceFamily, cockpitGroup)` for any catalog or synthetic aircraft model,
 * enforcing the functional mapping `cockpitGroup = f(maintenanceFamily)` so `1 <= C <= F <= M` holds
 * across every non-empty fleet subset (`ADR 0016 §2.2.2`).
 */
export function resolveAircraftCommonality(
  acType: Pick<AircraftTypeFixture, 'id'> & {
    readonly maintenanceFamily?: string | undefined;
    readonly cockpitGroup?: string | undefined;
  },
): AircraftCommonalityClassification {
  const explicitFamily = acType.maintenanceFamily?.trim();
  const explicitCockpit = acType.cockpitGroup?.trim();
  const known =
    REAL_AIRCRAFT_COMMONALITY_BY_ID[acType.id] ?? SYNTHETIC_AIRCRAFT_COMMONALITY_BY_ID[acType.id];

  const maintenanceFamily =
    explicitFamily && explicitFamily.length > 0
      ? explicitFamily
      : (known?.maintenanceFamily ?? `MAINT_${acType.id}`);

  const knownCockpitForFamily = KNOWN_MAINTENANCE_FAMILY_TO_COCKPIT_GROUP[maintenanceFamily];
  if (knownCockpitForFamily !== undefined) {
    return {
      maintenanceFamily,
      cockpitGroup: knownCockpitForFamily,
    };
  }

  if (explicitCockpit && explicitCockpit.length > 0) {
    return {
      maintenanceFamily,
      cockpitGroup: explicitCockpit,
    };
  }

  if (explicitFamily && explicitFamily.length > 0) {
    return {
      maintenanceFamily,
      cockpitGroup: `COCKPIT_${maintenanceFamily}`,
    };
  }

  return {
    maintenanceFamily,
    cockpitGroup: known?.cockpitGroup ?? `COCKPIT_${acType.id}`,
  };
}

/**
 * Computes decoupled basis-point (`10_000 = 1.00x`) maintenance and crew commonality multipliers
 * from active fleet diversity counts `(M, F, C)` (`ADR 0016 §2.2.3`):
 * - `maintCommonalityMultiplierBps = 9_000 + 1_000 * (F - 1) + 200 * (M - F)` (pure `(F, M)`, zero `C` coupling)
 * - `crewCommonalityMultiplierBps = 10_000 + 800 * (C - 1) + 200 * (F - C)`
 * Returns neutral `10_000` (`1.00x`) when `activeAircraftCount <= 0`.
 */
export function computeCommonalityMultipliersFromCounts(
  activeAircraftCount: number,
  activeModelCount: number,
  activeMaintenanceFamilyCount: number,
  activeCockpitGroupCount: number,
): FleetCommonalityMetrics {
  if (activeAircraftCount <= 0 || activeModelCount <= 0) {
    return {
      activeAircraftCount: 0,
      activeModelCount: 0,
      activeMaintenanceFamilyCount: 0,
      activeCockpitGroupCount: 0,
      maintCommonalityMultiplierBps: 10_000,
      crewCommonalityMultiplierBps: 10_000,
    };
  }

  const m = Math.max(1, Math.trunc(activeModelCount));
  const f = Math.max(1, Math.min(m, Math.trunc(activeMaintenanceFamilyCount)));
  const c = Math.max(1, Math.min(f, Math.trunc(activeCockpitGroupCount)));

  const maintCommonalityMultiplierBps = 9_000 + 1_000 * (f - 1) + 200 * (m - f);
  const crewCommonalityMultiplierBps = 10_000 + 800 * (c - 1) + 200 * (f - c);

  return {
    activeAircraftCount: Math.trunc(activeAircraftCount),
    activeModelCount: m,
    activeMaintenanceFamilyCount: f,
    activeCockpitGroupCount: c,
    maintCommonalityMultiplierBps,
    crewCommonalityMultiplierBps,
  };
}

/**
 * Computes active-fleet `(M, F, C)` commonality counts and decoupled basis-point multipliers
 * over an airline's active (`lifecycle !== 'sold'`) aircraft type descriptors.
 */
export function computeFleetCommonalityMetrics(
  activeAircraftTypes: Iterable<
    Pick<AircraftTypeFixture, 'id'> & {
      readonly maintenanceFamily?: string | undefined;
      readonly cockpitGroup?: string | undefined;
    }
  >,
): FleetCommonalityMetrics {
  let activeAircraftCount = 0;
  const models = new Set<string>();
  const cockpitByFamily = new Map<string, string>();

  for (const acType of activeAircraftTypes) {
    activeAircraftCount += 1;
    models.add(acType.id);
    const resolved = resolveAircraftCommonality(acType);
    const existingCockpit = cockpitByFamily.get(resolved.maintenanceFamily);
    if (existingCockpit === undefined) {
      cockpitByFamily.set(resolved.maintenanceFamily, resolved.cockpitGroup);
    } else if (resolved.cockpitGroup < existingCockpit) {
      cockpitByFamily.set(resolved.maintenanceFamily, resolved.cockpitGroup);
    }
  }

  if (activeAircraftCount === 0) {
    return computeCommonalityMultipliersFromCounts(0, 0, 0, 0);
  }

  const cockpits = new Set<string>(cockpitByFamily.values());
  return computeCommonalityMultipliersFromCounts(
    activeAircraftCount,
    models.size,
    cockpitByFamily.size,
    cockpits.size,
  );
}

/**
 * Evaluates the exact marginal `(maintenance, crew)` multiplier impact and crew training
 * proficiency dilution tier of adding one `candidateAircraftType` to an airline's current
 * delivered active fleet (`ADR 0016 §2.2.3 & §2.3.3`):
 * - `0` active aircraft -> `first_aircraft` (`0.90x` maint, `1.00x` crew, `0` dilution)
 * - Already-operated model -> `in_fleet_model` (`+0` maint, `+0` crew)
 * - New variant in an active `maintenanceFamily` -> `same_family_variant` (`+200 bps` maint, `+0` crew, `0.35x` low dilution)
 * - New `maintenanceFamily` in an active `cockpitGroup` -> `shared_cockpit_ccq` (`+1_000 bps` maint, `+200 bps` crew, `0.60x` moderate dilution)
 * - New `maintenanceFamily` & new `cockpitGroup` -> `new_family_and_cockpit` (`+1_000 bps` maint, `+800 bps` crew, `1.00x` full dilution)
 */
export function evaluateMarginalAircraftCommonalityImpact(
  activeAircraftTypes: Iterable<
    Pick<AircraftTypeFixture, 'id'> & {
      readonly maintenanceFamily?: string | undefined;
      readonly cockpitGroup?: string | undefined;
    }
  >,
  candidateAircraftType: Pick<AircraftTypeFixture, 'id'> & {
    readonly maintenanceFamily?: string | undefined;
    readonly cockpitGroup?: string | undefined;
  },
): MarginalCommonalityImpact {
  const activeList = [...activeAircraftTypes];
  const before = computeFleetCommonalityMetrics(activeList);
  const candidateClassification = resolveAircraftCommonality(candidateAircraftType);
  const after = computeFleetCommonalityMetrics([...activeList, candidateAircraftType]);

  if (before.activeAircraftCount === 0) {
    return {
      tier: 'first_aircraft',
      candidateClassification,
      before,
      after,
      maintDeltaBps: after.maintCommonalityMultiplierBps - before.maintCommonalityMultiplierBps,
      crewDeltaBps: after.crewCommonalityMultiplierBps - before.crewCommonalityMultiplierBps,
      dilutionTier: 'none',
      dilutionFactorBps: 0,
    };
  }

  const activeModels = new Set<string>();
  const activeFamilies = new Set<string>();
  const activeCockpits = new Set<string>();
  for (const acType of activeList) {
    activeModels.add(acType.id);
    const comm = resolveAircraftCommonality(acType);
    activeFamilies.add(comm.maintenanceFamily);
    activeCockpits.add(comm.cockpitGroup);
  }

  const maintDeltaBps = after.maintCommonalityMultiplierBps - before.maintCommonalityMultiplierBps;
  const crewDeltaBps = after.crewCommonalityMultiplierBps - before.crewCommonalityMultiplierBps;

  if (activeModels.has(candidateAircraftType.id)) {
    return {
      tier: 'in_fleet_model',
      candidateClassification,
      before,
      after,
      maintDeltaBps,
      crewDeltaBps,
      dilutionTier: 'none',
      dilutionFactorBps: 0,
    };
  }

  if (activeFamilies.has(candidateClassification.maintenanceFamily)) {
    return {
      tier: 'same_family_variant',
      candidateClassification,
      before,
      after,
      maintDeltaBps,
      crewDeltaBps,
      dilutionTier: 'low',
      dilutionFactorBps: 3_500,
    };
  }

  if (activeCockpits.has(candidateClassification.cockpitGroup)) {
    return {
      tier: 'shared_cockpit_ccq',
      candidateClassification,
      before,
      after,
      maintDeltaBps,
      crewDeltaBps,
      dilutionTier: 'moderate',
      dilutionFactorBps: 6_000,
    };
  }

  return {
    tier: 'new_family_and_cockpit',
    candidateClassification,
    before,
    after,
    maintDeltaBps,
    crewDeltaBps,
    dilutionTier: 'full',
    dilutionFactorBps: 10_000,
  };
}
