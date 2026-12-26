import {
  AIRLINE_DESIGNATOR_CODE_REGEX,
  AirlinePolicyStateSchema,
  CABIN_CLASS4_ORDER,
  CARRIER_POSITIONING_MODES,
  MAX_AI_RIVAL_COUNT,
  MINUTES_PER_WEEK,
  MIN_AI_RIVAL_COUNT,
  WORLD_CLOCK_MODES,
  asSimMinute,
  compareCodepoint,
  computeConfiguredCabinStats,
  computeMaxExtraFlightMinutes,
  computeMaxRepeatsPerDay,
  hasRealAircraftPhysics,
} from '@airline-tycoon/shared';
import {
  RULES_VERSION,
  STATE_SCHEMA_VERSION,
  assertValidEventEnqueue,
} from '../clock/index.js';
import {
  computeLegBlockMinutes,
  validateAirportAircraftCompatibility,
} from '../fleet/feasibility.js';
import {
  getOccurrencesForAircraft,
  validateAircraftTimelineTransitions,
} from '../fleet/schedule.js';
import { verifyAccountingEquation } from '../ledger/index.js';
import type { CatalogIndex } from '../network/catalog.js';
import {
  computeEffectivePartnerCap,
  countActivePartnershipsForAirline,
  isPartnershipOccupyingSlotAt,
} from '../network/partnerships.js';
import { validateAllServiceDiscontinuations } from '../network/services.js';
import { validateGlobalAirportSlots } from '../network/slots.js';
import { getAirlineOperatingBaseIds, type WorldState } from './index.js';

export type WorldInvariantCategory =
  | 'VERSION_COMPATIBILITY'
  | 'LEDGER_BALANCE'
  | 'SEAT_AND_MANIFEST_CONSERVATION'
  | 'FLEET_AND_LOCATION_CONTINUITY'
  | 'LIFECYCLE_INTEGRITY'
  | 'EVENT_QUEUE_MONOTONICITY'
  | 'GLOBAL_SLOT_CAPACITY';

export interface WorldInvariantViolation {
  readonly category: WorldInvariantCategory;
  readonly message: string;
}

export type WorldInvariantValidationResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly violation: WorldInvariantViolation };

function fail(
  category: WorldInvariantCategory,
  message: string,
): WorldInvariantValidationResult {
  return { ok: false, violation: { category, message } };
}

/**
 * Performs comprehensive authoritative domain invariant validation on a deserialized WorldState
 * prior to publishing an imported save bundle or verifying recovered world integrity
 * (ARCHITECTURE.md §4):
 * 1. Schema, rules, and catalog version compatibility
 * 2. Double-entry ledger balance & gross asset / accumulated depreciation fleet reconciliation
 * 3. Occurrence seat bounds, passenger manifest seat conservation, and locked revenue conservation
 * 4. Event queue uniqueness & cursor monotonicity
 * 5. Service, through-service, and aircraft retirement/sale lifecycle integrity
 * 6. Circular multi-leg aircraft location continuity, turnaround, base maintenance, and global rolling slots.
 */
export function validateWorldStateInvariants(params: {
  readonly state: WorldState;
  readonly catalog: CatalogIndex;
  readonly expectedRulesVersion?: string;
  readonly expectedSchemaVersion?: number;
}): WorldInvariantValidationResult {
  const { state, catalog } = params;
  const expectedRules = params.expectedRulesVersion ?? RULES_VERSION;
  const expectedSchema = params.expectedSchemaVersion ?? STATE_SCHEMA_VERSION;

  // 1. Version & catalog compatibility
  if (state.schemaVersion !== expectedSchema) {
    return fail(
      'VERSION_COMPATIBILITY',
      `Unsupported schemaVersion ${String(state.schemaVersion)}, expected ${String(expectedSchema)}`,
    );
  }
  if (state.rulesVersion !== expectedRules) {
    return fail(
      'VERSION_COMPATIBILITY',
      `Incompatible rulesVersion "${state.rulesVersion}", expected "${expectedRules}"`,
    );
  }
  if (state.catalogId !== catalog.catalogId || state.catalogVersion !== catalog.version) {
    return fail(
      'VERSION_COMPATIBILITY',
      `Catalog mismatch: state expects ${state.catalogId}@${state.catalogVersion}, host loaded ${catalog.catalogId}@${catalog.version}`,
    );
  }

  const settledSet = new Set(state.settledIds);
  if (settledSet.size !== state.settledIds.length) {
    return fail('LIFECYCLE_INTEGRITY', 'WorldState.settledIds contains duplicate settlement IDs');
  }

  // 2. Airlines & double-entry ledger balance + fleet book-value reconciliation
  if (Object.keys(state.airlines).length === 0) {
    return fail('LEDGER_BALANCE', 'WorldState must contain at least one airline');
  }

  const fleetAssetsByAirline = new Map<string, bigint>();
  const fleetDeprByAirline = new Map<string, bigint>();
  const operatingBaseSetsByAirline = new Map<string, Set<string>>();

  for (const airline of Object.values(state.airlines)) {
    if (!catalog.airports.has(airline.homeAirportId)) {
      return fail(
        'FLEET_AND_LOCATION_CONTINUITY',
        `Airline "${airline.id}" home airport "${airline.homeAirportId}" is missing from catalog`,
      );
    }
    const bases = getAirlineOperatingBaseIds(airline);
    if (bases.length === 0) {
      return fail(
        'FLEET_AND_LOCATION_CONTINUITY',
        `Airline "${airline.id}" operatingBaseIds must be non-empty`,
      );
    }
    const baseSet = new Set<string>();
    for (const baseId of bases) {
      if (baseSet.has(baseId)) {
        return fail(
          'FLEET_AND_LOCATION_CONTINUITY',
          `Airline "${airline.id}" operatingBaseIds contains duplicate airport "${baseId}"`,
        );
      }
      if (!catalog.airports.has(baseId)) {
        return fail(
          'FLEET_AND_LOCATION_CONTINUITY',
          `Airline "${airline.id}" operating base "${baseId}" is missing from catalog`,
        );
      }
      baseSet.add(baseId);
    }
    operatingBaseSetsByAirline.set(airline.id, baseSet);

    if (airline.flightLines !== undefined) {
      for (const [flKey, fl] of Object.entries(airline.flightLines)) {
        if (fl.id !== flKey) {
          return fail(
            'LIFECYCLE_INTEGRITY',
            `Airline "${airline.id}" flightLine key "${flKey}" does not match id "${fl.id}"`,
          );
        }
        if (fl.stopAirportIds.length < 2 || fl.stopAirportIds.length > 5) {
          return fail(
            'LIFECYCLE_INTEGRITY',
            `FlightLine "${fl.id}" must have 2..5 stopAirportIds`,
          );
        }
        if (fl.stopAirportIds[0] !== fl.baseId || !catalog.airports.has(fl.baseId)) {
          return fail(
            'LIFECYCLE_INTEGRITY',
            `FlightLine "${fl.id}" baseId "${fl.baseId}" must equal stopAirportIds[0] and exist in catalog`,
          );
        }
        const seenStops = new Set<string>();
        for (const stopId of fl.stopAirportIds) {
          if (seenStops.has(stopId) || !catalog.airports.has(stopId)) {
            return fail(
              'LIFECYCLE_INTEGRITY',
              `FlightLine "${fl.id}" has invalid or duplicate stop airport "${stopId}"`,
            );
          }
          seenStops.add(stopId);
        }
        const flAircraftType = catalog.aircraftTypes.get(fl.aircraftTypeId);
        if (!flAircraftType) {
          return fail(
            'LIFECYCLE_INTEGRITY',
            `FlightLine "${fl.id}" references unknown aircraftTypeId "${fl.aircraftTypeId}"`,
          );
        }
        const legsPerRun = 2 * (fl.stopAirportIds.length - 1);
        const repeats = fl.repeatsPerDay ?? 1;
        if (!Number.isSafeInteger(repeats) || repeats < 1 || repeats > 24) {
          return fail(
            'LIFECYCLE_INTEGRITY',
            `FlightLine "${fl.id}" repeatsPerDay (${String(repeats)}) out of [1, 24]`,
          );
        }
        const expandedLegs = legsPerRun * repeats;
        const actualLegs = fl.legServiceIds.length;
        const isExpandedRuns = actualLegs === expandedLegs;
        const isCompactLegacyRuns = actualLegs === legsPerRun;
        if (
          (!isExpandedRuns && !isCompactLegacyRuns) ||
          fl.legDwellMinutes.length !== actualLegs ||
          fl.legFlightNumbers.length !== actualLegs ||
          (fl.legExtraFlightMinutes !== undefined && fl.legExtraFlightMinutes.length !== actualLegs)
        ) {
          return fail(
            'LIFECYCLE_INTEGRITY',
            `FlightLine "${fl.id}" leg arrays must have length ${String(expandedLegs)} (or ${String(legsPerRun)})`,
          );
        }
        const stopSeq: string[] = [
          ...fl.stopAirportIds,
          ...fl.stopAirportIds.slice(0, -1).reverse(),
        ];
        let totalScheduledMinutes = 0;
        for (let i = 0; i < actualLegs; i += 1) {
          const legInRun = i % legsPerRun;
          const svcId = fl.legServiceIds[i];
          const svc = svcId ? state.services[svcId] : undefined;
          if (
            !svc ||
            svc.airlineId !== airline.id ||
            svc.originId !== stopSeq[legInRun] ||
            svc.destinationId !== stopSeq[legInRun + 1]
          ) {
            return fail(
              'LIFECYCLE_INTEGRITY',
              `FlightLine "${fl.id}" leg ${String(i + 1)} service "${svcId ?? ''}" does not match airline/endpoints`,
            );
          }
          const dist = catalog.getPairDistanceMeters(svc.originId, svc.destinationId);
          const minBlock = computeLegBlockMinutes(dist, flAircraftType.cruiseKmh);
          let extra = 0;
          if (fl.legExtraFlightMinutes !== undefined) {
            const rawExtra = fl.legExtraFlightMinutes[i];
            const maxExtra = computeMaxExtraFlightMinutes(minBlock);
            if (
              rawExtra === undefined ||
              !Number.isSafeInteger(rawExtra) ||
              rawExtra < 0 ||
              rawExtra > maxExtra
            ) {
              return fail(
                'LIFECYCLE_INTEGRITY',
                `FlightLine "${fl.id}" leg ${String(i + 1)} extraFlightMinutes (${String(rawExtra)}) out of [0, ${String(maxExtra)}]`,
              );
            }
            extra = rawExtra;
          }
          totalScheduledMinutes += minBlock + extra + (fl.legDwellMinutes[i] ?? 0);
        }
        if (repeats > 1) {
          if (isExpandedRuns) {
            if (totalScheduledMinutes > 1440) {
              return fail(
                'LIFECYCLE_INTEGRITY',
                `FlightLine "${fl.id}" ${String(repeats)} daily runs total ${String(totalScheduledMinutes)}m (> 1440m 24h limit)`,
              );
            }
          } else {
            const maxRepeats = computeMaxRepeatsPerDay(totalScheduledMinutes);
            if (repeats > maxRepeats) {
              return fail(
                'LIFECYCLE_INTEGRITY',
                `FlightLine "${fl.id}" repeatsPerDay (${String(repeats)}) out of [1, ${String(maxRepeats)}] for ${String(totalScheduledMinutes)}m cycle`,
              );
            }
          }
        }
      }
    }
  }

  for (const aircraft of Object.values(state.fleet)) {
    if (!state.airlines[aircraft.ownerAirlineId]) {
      return fail(
        'FLEET_AND_LOCATION_CONTINUITY',
        `Aircraft "${aircraft.id}" references unknown owner airline "${aircraft.ownerAirlineId}"`,
      );
    }
    const aircraftType = catalog.aircraftTypes.get(aircraft.typeId);
    if (!aircraftType) {
      return fail(
        'FLEET_AND_LOCATION_CONTINUITY',
        `Aircraft "${aircraft.id}" references unknown aircraftType "${aircraft.typeId}"`,
      );
    }
    const baseAirport = catalog.airports.get(aircraft.maintenanceBaseId);
    const curAirport = catalog.airports.get(aircraft.currentAirportId);
    if (!baseAirport || !curAirport) {
      return fail(
        'FLEET_AND_LOCATION_CONTINUITY',
        `Aircraft "${aircraft.id}" references unknown airport`,
      );
    }
    if (aircraft.cabinConfig !== undefined) {
      if (!hasRealAircraftPhysics(aircraftType)) {
        return fail(
          'FLEET_AND_LOCATION_CONTINUITY',
          `Aircraft "${aircraft.id}" defines cabinConfig on non-physics aircraftType "${aircraft.typeId}"`,
        );
      }
      const cabinStats = computeConfiguredCabinStats(aircraftType, aircraft.cabinConfig.sections);
      if (!cabinStats.valid) {
        return fail(
          'FLEET_AND_LOCATION_CONTINUITY',
          `Aircraft "${aircraft.id}" has invalid cabinConfig (totalSeats=${String(cabinStats.totalSeats)}, floorLengthUsedCm=${String(cabinStats.floorLengthUsedCm)}, zfw=${String(cabinStats.zeroFuelWeightKg)})`,
        );
      }
    }
    const baseCompatErr = validateAirportAircraftCompatibility(
      baseAirport,
      aircraftType,
      aircraft.cabinConfig,
    );
    if (baseCompatErr !== null) {
      return fail('FLEET_AND_LOCATION_CONTINUITY', baseCompatErr.message);
    }

    if (
      aircraft.purchasePriceCents <= 0n ||
      aircraft.accumulatedDepreciationCents < 0n ||
      aircraft.accumulatedDepreciationCents > aircraft.purchasePriceCents
    ) {
      return fail(
        'LEDGER_BALANCE',
        `Aircraft "${aircraft.id}" has invalid book value / accumulated depreciation`,
      );
    }

    if (aircraft.lifecycle === 'sold') {
      if (!aircraft.saleSettlementId || !settledSet.has(aircraft.saleSettlementId)) {
        return fail(
          'LIFECYCLE_INTEGRITY',
          `Sold aircraft "${aircraft.id}" is missing its persisted saleSettlementId marker`,
        );
      }
      if (aircraft.pendingTransition !== undefined) {
        return fail(
          'LIFECYCLE_INTEGRITY',
          `Sold aircraft "${aircraft.id}" cannot carry a pendingTransition`,
        );
      }
      if (aircraft.inFlightOccurrenceId) {
        return fail(
          'LIFECYCLE_INTEGRITY',
          `Sold aircraft "${aircraft.id}" cannot be airborne`,
        );
      }
      const sched = state.schedules[aircraft.id];
      if (sched && (sched.activeRevision !== null || sched.pendingRevisions.length > 0)) {
        return fail(
          'LIFECYCLE_INTEGRITY',
          `Sold aircraft "${aircraft.id}" cannot retain active or pending schedule revisions`,
        );
      }
    } else {
      const ownerBaseSet = operatingBaseSetsByAirline.get(aircraft.ownerAirlineId);
      if (!ownerBaseSet || !ownerBaseSet.has(aircraft.maintenanceBaseId)) {
        return fail(
          'FLEET_AND_LOCATION_CONTINUITY',
          `Aircraft "${aircraft.id}" maintenanceBaseId "${aircraft.maintenanceBaseId}" is not in owner airline "${aircraft.ownerAirlineId}" operatingBaseIds`,
        );
      }
      fleetAssetsByAirline.set(
        aircraft.ownerAirlineId,
        (fleetAssetsByAirline.get(aircraft.ownerAirlineId) ?? 0n) + aircraft.purchasePriceCents,
      );
      fleetDeprByAirline.set(
        aircraft.ownerAirlineId,
        (fleetDeprByAirline.get(aircraft.ownerAirlineId) ?? 0n) +
          aircraft.accumulatedDepreciationCents,
      );

      if (aircraft.lifecycle === 'retiring' && aircraft.retirementEffectiveMinute === null) {
        return fail(
          'LIFECYCLE_INTEGRITY',
          `Retiring aircraft "${aircraft.id}" is missing retirementEffectiveMinute`,
        );
      }

      if (aircraft.pendingTransition !== undefined) {
      const pt = aircraft.pendingTransition;
      if (!Number.isSafeInteger(pt.queuedAtMinute) || pt.queuedAtMinute < 0) {
        return fail(
          'LIFECYCLE_INTEGRITY',
          `Aircraft "${aircraft.id}" pendingTransition has invalid queuedAtMinute`,
        );
      }
      const pendingCabinConfig =
        pt.action.kind === 'reconfigure_cabin'
          ? pt.action.cabinConfig
          : pt.action.kind === 'unassign_and_followup'
            ? pt.action.cabinConfig
            : pt.action.kind === 'ferry_recall_to_base'
              ? pt.action.followup?.cabinConfig
              : undefined;
      const followup =
        pt.action.kind === 'unassign_and_followup'
          ? pt.action
          : pt.action.kind === 'ferry_recall_to_base'
            ? pt.action.followup
            : undefined;
      if (pendingCabinConfig !== undefined) {
        if (!hasRealAircraftPhysics(aircraftType)) {
          return fail(
            'FLEET_AND_LOCATION_CONTINUITY',
            `Aircraft "${aircraft.id}" pendingTransition defines cabinConfig on non-physics aircraftType "${aircraft.typeId}"`,
          );
        }
        const pendingCabinStats = computeConfiguredCabinStats(
          aircraftType,
          pendingCabinConfig.sections,
        );
        if (!pendingCabinStats.valid) {
          return fail(
            'FLEET_AND_LOCATION_CONTINUITY',
            `Aircraft "${aircraft.id}" pendingTransition has invalid cabinConfig`,
          );
        }
      }
      if (followup?.rebaseToAirportId !== undefined) {
        const targetBase = catalog.airports.get(followup.rebaseToAirportId);
        if (!targetBase) {
          return fail(
            'FLEET_AND_LOCATION_CONTINUITY',
            `Aircraft "${aircraft.id}" pendingTransition references unknown rebaseToAirportId "${followup.rebaseToAirportId}"`,
          );
        }
        const ownerAirline = state.airlines[aircraft.ownerAirlineId];
        if (
          ownerAirline &&
          !getAirlineOperatingBaseIds(ownerAirline).includes(followup.rebaseToAirportId)
        ) {
          return fail(
            'FLEET_AND_LOCATION_CONTINUITY',
            `Aircraft "${aircraft.id}" pendingTransition targets non-owned base "${followup.rebaseToAirportId}"`,
          );
        }
        const targetCompatErr = validateAirportAircraftCompatibility(
          targetBase,
          aircraftType,
          followup.cabinConfig ?? aircraft.cabinConfig,
        );
        if (targetCompatErr !== null) {
          return fail('FLEET_AND_LOCATION_CONTINUITY', targetCompatErr.message);
        }
      }
    }

    if (aircraft.inFlightOccurrenceId !== undefined && aircraft.inFlightOccurrenceId !== null) {
        const airborneOcc = state.occurrences[aircraft.inFlightOccurrenceId];
        if (!airborneOcc || airborneOcc.aircraftId !== aircraft.id) {
          return fail(
            'FLEET_AND_LOCATION_CONTINUITY',
            `Aircraft "${aircraft.id}" airborne occurrence "${aircraft.inFlightOccurrenceId}" is missing or mismatched`,
          );
        }
        if (
          airborneOcc.departureMinute > state.clock.simMinute ||
          airborneOcc.arrivalMinute < state.clock.simMinute ||
          aircraft.currentAirportId !== airborneOcc.originId
        ) {
          return fail(
            'FLEET_AND_LOCATION_CONTINUITY',
            `Aircraft "${aircraft.id}" airborne state on "${airborneOcc.id}" is inconsistent with clock or origin airport`,
          );
        }
      } else {
        const acOccurrences = [...getOccurrencesForAircraft(state.occurrences, aircraft.id)].sort(
          (a, b) => a.departureMinute - b.departureMinute,
        );
        const settledLegs = acOccurrences.filter((o) => settledSet.has(`leg-settle:${o.id}`));
        const lastSettled = settledLegs[settledLegs.length - 1];
        const rebasedAfterLastSettled =
          lastSettled !== undefined &&
          aircraft.rebasedAtMinute !== undefined &&
          lastSettled.arrivalMinute <= aircraft.rebasedAtMinute &&
          aircraft.currentAirportId === aircraft.maintenanceBaseId;
        if (
          lastSettled &&
          !rebasedAfterLastSettled &&
          aircraft.currentAirportId !== lastSettled.destinationId
        ) {
          return fail(
            'FLEET_AND_LOCATION_CONTINUITY',
            `Aircraft "${aircraft.id}" currentAirportId "${aircraft.currentAirportId}" disagrees with latest settled arrival "${lastSettled.destinationId}"`,
          );
        }
        const nextUnflown = acOccurrences.find(
          (o) => !settledSet.has(`leg-settle:${o.id}`) && o.departureMinute >= state.clock.simMinute,
        );
        if (nextUnflown && nextUnflown.originId !== aircraft.currentAirportId) {
          return fail(
            'FLEET_AND_LOCATION_CONTINUITY',
            `Aircraft "${aircraft.id}" currentAirportId "${aircraft.currentAirportId}" disagrees with next scheduled departure origin "${nextUnflown.originId}"`,
          );
        }
      }
    }
  }

  for (const airline of Object.values(state.airlines)) {
    if (!catalog.airports.has(airline.homeAirportId)) {
      return fail(
        'FLEET_AND_LOCATION_CONTINUITY',
        `Airline "${airline.id}" home airport "${airline.homeAirportId}" is missing from catalog`,
      );
    }
    const l = airline.ledger;
    if (
      l.aircraft_assets < 0n ||
      l.accumulated_depreciation < 0n ||
      l.debt < 0n ||
      l.equity < 0n ||
      l.ticket_revenue < 0n ||
      l.ancillary_revenue < 0n ||
      l.depreciation_expense < 0n ||
      l.interest_expense < 0n
    ) {
      return fail(
        'LEDGER_BALANCE',
        `Airline "${airline.id}" has invalid negative non-cash account balance`,
      );
    }
    if (airline.code !== undefined && !AIRLINE_DESIGNATOR_CODE_REGEX.test(airline.code)) {
      return fail(
        'LIFECYCLE_INTEGRITY',
        `Airline "${airline.id}" has invalid 2-char designator code "${airline.code}"`,
      );
    }
    if (airline.brandColorHex !== undefined && !/^#[0-9A-Fa-f]{6}$/.test(airline.brandColorHex)) {
      return fail(
        'LIFECYCLE_INTEGRITY',
        `Airline "${airline.id}" has invalid brandColorHex "${airline.brandColorHex}"`,
      );
    }
    if (airline.policy !== undefined && !AirlinePolicyStateSchema.safeParse(airline.policy).success) {
      return fail(
        'LIFECYCLE_INTEGRITY',
        `Airline "${airline.id}" has invalid policy state`,
      );
    }
    if (
      airline.lastPolicyChangeMinute !== undefined &&
      (!Number.isSafeInteger(airline.lastPolicyChangeMinute) ||
        airline.lastPolicyChangeMinute < 0 ||
        airline.lastPolicyChangeMinute > state.clock.simMinute)
    ) {
      return fail(
        'LIFECYCLE_INTEGRITY',
        `Airline "${airline.id}" has invalid lastPolicyChangeMinute (${String(airline.lastPolicyChangeMinute)})`,
      );
    }
    for (const [bpsField, bpsVal] of [
      ['staffProficiencyBps', airline.staffProficiencyBps],
      ['premiumnessReputationBps', airline.premiumnessReputationBps],
      ['satisfactionReputationBps', airline.satisfactionReputationBps],
    ] as const) {
      if (
        bpsVal !== undefined &&
        (!Number.isSafeInteger(bpsVal) || bpsVal < 0 || bpsVal > 10_000)
      ) {
        return fail(
          'LIFECYCLE_INTEGRITY',
          `Airline "${airline.id}" ${bpsField} (${String(bpsVal)}) violates [0, 10000]`,
        );
      }
    }
    if (airline.recentDisruptions !== undefined) {
      for (const dis of airline.recentDisruptions) {
        if (
          !Number.isSafeInteger(dis.atMinute) ||
          dis.atMinute < 0 ||
          dis.atMinute > state.clock.simMinute ||
          !Number.isSafeInteger(dis.voidedPassengers) ||
          dis.voidedPassengers <= 0
        ) {
          return fail(
            'LIFECYCLE_INTEGRITY',
            `Airline "${airline.id}" contains invalid recentDisruptions record`,
          );
        }
      }
    }
    if (!verifyAccountingEquation(l)) {
      return fail(
        'LEDGER_BALANCE',
        `Double-entry accounting equation failed for airline "${airline.id}"`,
      );
    }
    const expectedAssets = fleetAssetsByAirline.get(airline.id) ?? 0n;
    const expectedDepr = fleetDeprByAirline.get(airline.id) ?? 0n;
    if (l.aircraft_assets !== expectedAssets || l.accumulated_depreciation !== expectedDepr) {
      return fail(
        'LEDGER_BALANCE',
        `Airline "${airline.id}" ledger aircraft_assets/accumulated_depreciation does not reconcile with active fleet book values`,
      );
    }
  }

  // 3. Occurrences, seat bounds, manifest seat conservation, and locked revenue conservation
  const manifestSeatsByOccurrence = new Map<string, number>();

  for (const booking of Object.values(state.bookings)) {
    if (booking.passengerCount <= 0) {
      return fail(
        'SEAT_AND_MANIFEST_CONSERVATION',
        `Booking "${booking.id}" must have positive passengerCount`,
      );
    }
    if (!state.airlines[booking.itinerary.nestOwnerAirlineId]) {
      return fail(
        'SEAT_AND_MANIFEST_CONSERVATION',
        `Booking "${booking.id}" references unknown nestOwnerAirlineId "${booking.itinerary.nestOwnerAirlineId}"`,
      );
    }
    const legIds = booking.itinerary.legOccurrenceIds;
    if (
      legIds.length === 0 ||
      booking.legRevenueCents.length !== legIds.length ||
      booking.itinerary.connectionKinds.length !== legIds.length - 1
    ) {
      return fail(
        'SEAT_AND_MANIFEST_CONSERVATION',
        `Booking "${booking.id}" legOccurrenceIds, connectionKinds, and legRevenueCents length mismatch`,
      );
    }
    if (booking.itinerary.totalFareCents < 0n) {
      return fail(
        'SEAT_AND_MANIFEST_CONSERVATION',
        `Booking "${booking.id}" has negative totalFareCents`,
      );
    }

    let revSum = 0n;
    for (const split of booking.legRevenueCents) {
      if (split < 0n) {
        return fail(
          'SEAT_AND_MANIFEST_CONSERVATION',
          `Booking "${booking.id}" has negative legRevenueCents entry`,
        );
      }
      revSum += split;
    }
    const expectedRev = booking.itinerary.totalFareCents * BigInt(booking.passengerCount);
    if (revSum !== expectedRev) {
      return fail(
        'SEAT_AND_MANIFEST_CONSERVATION',
        `Booking "${booking.id}" legRevenueCents sum (${revSum.toString()}) !== totalFareCents * passengerCount (${expectedRev.toString()})`,
      );
    }

    const visitedAirports = new Set<string>();
    for (let i = 0; i < legIds.length; i += 1) {
      const occId = legIds[i];
      if (!occId) continue;
      const occ = state.occurrences[occId];
      if (!occ) {
        return fail(
          'SEAT_AND_MANIFEST_CONSERVATION',
          `Booking "${booking.id}" references missing occurrence "${occId}"`,
        );
      }
      if (i === 0) {
        visitedAirports.add(occ.originId);
      }
      if (visitedAirports.has(occ.destinationId)) {
        return fail(
          'FLEET_AND_LOCATION_CONTINUITY',
          `Booking "${booking.id}" itinerary repeats airport "${occ.destinationId}"`,
        );
      }
      visitedAirports.add(occ.destinationId);
      if (i > 0) {
        const prevOccId = legIds[i - 1];
        const prevOcc = prevOccId ? state.occurrences[prevOccId] : undefined;
        if (!prevOcc || prevOcc.destinationId !== occ.originId || occ.departureMinute < prevOcc.arrivalMinute) {
          return fail(
            'FLEET_AND_LOCATION_CONTINUITY',
            `Booking "${booking.id}" multi-leg itinerary "${prevOccId ?? ''}" -> "${occId}" has broken airport or time continuity`,
          );
        }
      }
      manifestSeatsByOccurrence.set(
        occId,
        (manifestSeatsByOccurrence.get(occId) ?? 0) + booking.passengerCount,
      );
    }

    const settledLegSet = new Set(booking.settledLegOccurrenceIds);
    if (settledLegSet.size !== booking.settledLegOccurrenceIds.length) {
      return fail(
        'LIFECYCLE_INTEGRITY',
        `Booking "${booking.id}" contains duplicate settledLegOccurrenceIds`,
      );
    }
    for (const sId of settledLegSet) {
      if (!legIds.includes(sId)) {
        return fail(
          'LIFECYCLE_INTEGRITY',
          `Booking "${booking.id}" settledLegOccurrenceIds contains non-constituent leg "${sId}"`,
        );
      }
    }
    if (booking.status === 'completed' && settledLegSet.size !== legIds.length) {
      return fail(
        'LIFECYCLE_INTEGRITY',
        `Booking "${booking.id}" marked completed before all constituent legs settled`,
      );
    }
  }

  for (const occ of Object.values(state.occurrences)) {
    if (occ.isFerry === true) {
      if (occ.capacity !== 0 || occ.reservedSeats !== 0) {
        return fail(
          'SEAT_AND_MANIFEST_CONSERVATION',
          `Ferry occurrence "${occ.id}" must have capacity === 0 and reservedSeats === 0`,
        );
      }
    } else if (occ.capacity <= 0) {
      return fail(
        'SEAT_AND_MANIFEST_CONSERVATION',
        `Occurrence "${occ.id}" must have positive capacity`,
      );
    }
    if (occ.reservedSeats < 0 || occ.reservedSeats > occ.capacity) {
      return fail(
        'SEAT_AND_MANIFEST_CONSERVATION',
        `Occurrence "${occ.id}" reservedSeats (${String(occ.reservedSeats)}) violates [0, capacity=${String(occ.capacity)}]`,
      );
    }
    const manifestTotal = manifestSeatsByOccurrence.get(occ.id) ?? 0;
    if (occ.reservedSeats !== manifestTotal) {
      return fail(
        'SEAT_AND_MANIFEST_CONSERVATION',
        `Occurrence "${occ.id}" reservedSeats (${String(occ.reservedSeats)}) !== booked manifest sum (${String(manifestTotal)})`,
      );
    }
    if (occ.reservedSeatsByCabin !== undefined) {
      let cabinReservedSum = 0;
      for (const cabin of CABIN_CLASS4_ORDER) {
        const count = occ.reservedSeatsByCabin[cabin];
        if (count !== undefined) {
          if (!Number.isSafeInteger(count) || count < 0) {
            return fail(
              'SEAT_AND_MANIFEST_CONSERVATION',
              `Occurrence "${occ.id}" has invalid reservedSeatsByCabin.${cabin} (${String(count)})`,
            );
          }
          cabinReservedSum += count;
        }
      }
      if (cabinReservedSum > occ.reservedSeats) {
        return fail(
          'SEAT_AND_MANIFEST_CONSERVATION',
          `Occurrence "${occ.id}" reservedSeatsByCabin sum (${String(cabinReservedSum)}) exceeds reservedSeats (${String(occ.reservedSeats)})`,
        );
      }
    }
    if (occ.originId === occ.destinationId || occ.arrivalMinute <= occ.departureMinute) {
      return fail(
        'FLEET_AND_LOCATION_CONTINUITY',
        `Occurrence "${occ.id}" has invalid endpoints or non-positive duration`,
      );
    }
    if (!state.fleet[occ.aircraftId] || (!occ.isFerry && !state.services[occ.serviceId])) {
      return fail(
        'FLEET_AND_LOCATION_CONTINUITY',
        `Occurrence "${occ.id}" references missing aircraft or service`,
      );
    }
  }

  // 4. Event queue uniqueness & cursor monotonicity
  const seenEventIds = new Set<string>();
  const seenEventSeqs = new Set<number>();
  for (const ev of state.eventQueue) {
    if (seenEventIds.has(ev.id)) {
      return fail('EVENT_QUEUE_MONOTONICITY', `Duplicate event id "${ev.id}" in eventQueue`);
    }
    seenEventIds.add(ev.id);
    if (seenEventSeqs.has(ev.sequence)) {
      return fail(
        'EVENT_QUEUE_MONOTONICITY',
        `Duplicate event sequence ${String(ev.sequence)} in eventQueue`,
      );
    }
    seenEventSeqs.add(ev.sequence);

    try {
      assertValidEventEnqueue(state.clock, ev);
    } catch (err) {
      return fail(
        'EVENT_QUEUE_MONOTONICITY',
        err instanceof Error ? err.message : 'Event queue cursor violation',
      );
    }
    if (
      ev.simMinute === state.clock.simMinute &&
      ev.priority === state.clock.phase &&
      ev.sequence <= state.clock.sequence
    ) {
      return fail(
        'EVENT_QUEUE_MONOTONICITY',
        `Queued event "${ev.id}" at cursor (${String(ev.simMinute)}, ${String(ev.priority)}) has non-advancing sequence ${String(ev.sequence)} <= ${String(state.clock.sequence)}`,
      );
    }
  }

  // 5. Commercial service & through-service lifecycles + upcoming week schedule & global slot checks
  for (const svc of Object.values(state.services)) {
    if (!state.airlines[svc.airlineId]) {
      return fail('LIFECYCLE_INTEGRITY', `Service "${svc.id}" references unknown airline`);
    }
    if (svc.originId === svc.destinationId || !catalog.airports.has(svc.originId) || !catalog.airports.has(svc.destinationId)) {
      return fail('LIFECYCLE_INTEGRITY', `Service "${svc.id}" has invalid airport endpoints`);
    }
    if (svc.fareCents < 0n) {
      return fail('LIFECYCLE_INTEGRITY', `Service "${svc.id}" has negative fareCents`);
    }
    if (
      svc.maxBoardedPassengers !== undefined &&
      (!Number.isSafeInteger(svc.maxBoardedPassengers) || svc.maxBoardedPassengers < 1)
    ) {
      return fail(
        'LIFECYCLE_INTEGRITY',
        `Service "${svc.id}" has invalid maxBoardedPassengers ${String(svc.maxBoardedPassengers)}`,
      );
    }
    if (svc.lifecycle !== 'active' && svc.discontinueEffectiveMinute === null) {
      return fail(
        'LIFECYCLE_INTEGRITY',
        `Service "${svc.id}" in lifecycle "${svc.lifecycle}" is missing discontinueEffectiveMinute`,
      );
    }
  }

  for (const ts of Object.values(state.throughServices)) {
    if (!state.airlines[ts.airlineId]) {
      return fail('LIFECYCLE_INTEGRITY', `ThroughService "${ts.id}" references unknown airline`);
    }
    if (ts.fareCents < 0n) {
      return fail('LIFECYCLE_INTEGRITY', `ThroughService "${ts.id}" has negative fareCents`);
    }
    if (ts.lifecycle !== 'active' && ts.discontinueEffectiveMinute === null) {
      return fail(
        'LIFECYCLE_INTEGRITY',
        `ThroughService "${ts.id}" in lifecycle "${ts.lifecycle}" is missing discontinueEffectiveMinute`,
      );
    }
  }

  const isRealtimeClock = state.settings.clockMode === 'realtime';
  const nextBoundaryMinute = isRealtimeClock
    ? state.clock.simMinute
    : asSimMinute(Math.ceil(Number(state.clock.simMinute) / MINUTES_PER_WEEK) * MINUTES_PER_WEEK);

  // 5b. Bilateral partnership offers, active relationships, cutoffs, and configurable cap integrity
  if (
    !Number.isSafeInteger(state.settings.maxPartnersPerAirline) ||
    state.settings.maxPartnersPerAirline < 0
  ) {
    return fail(
      'LIFECYCLE_INTEGRITY',
      `WorldState.settings.maxPartnersPerAirline must be a nonnegative integer`,
    );
  }
  if (
    state.settings.baseEstablishmentCostCents !== undefined &&
    state.settings.baseEstablishmentCostCents < 0n
  ) {
    return fail(
      'LIFECYCLE_INTEGRITY',
      `WorldState.settings.baseEstablishmentCostCents must be nonnegative`,
    );
  }
  if (
    state.settings.extraBaseWeeklyOverheadCents !== undefined &&
    state.settings.extraBaseWeeklyOverheadCents < 0n
  ) {
    return fail(
      'LIFECYCLE_INTEGRITY',
      `WorldState.settings.extraBaseWeeklyOverheadCents must be nonnegative`,
    );
  }
  if (
    state.settings.aiCount !== undefined &&
    (!Number.isSafeInteger(state.settings.aiCount) ||
      state.settings.aiCount < MIN_AI_RIVAL_COUNT ||
      state.settings.aiCount > MAX_AI_RIVAL_COUNT)
  ) {
    return fail(
      'LIFECYCLE_INTEGRITY',
      `WorldState.settings.aiCount (${String(state.settings.aiCount)}) must be an integer in [${String(MIN_AI_RIVAL_COUNT)}, ${String(MAX_AI_RIVAL_COUNT)}]`,
    );
  }
  if (
    state.settings.clockMode !== undefined &&
    !(WORLD_CLOCK_MODES as readonly unknown[]).includes(state.settings.clockMode)
  ) {
    return fail(
      'LIFECYCLE_INTEGRITY',
      `WorldState.settings.clockMode must be "realtime" | "weekly"`,
    );
  }
  if (
    state.settings.carrierPositioningMode !== undefined &&
    !(CARRIER_POSITIONING_MODES as readonly unknown[]).includes(
      state.settings.carrierPositioningMode,
    )
  ) {
    return fail(
      'LIFECYCLE_INTEGRITY',
      `WorldState.settings.carrierPositioningMode must be "legacy" | "v1"`,
    );
  }
  if (state.rollingSettledLegs !== undefined) {
    for (const rec of state.rollingSettledLegs) {
      if (rec.legRevenueCents < 0n || rec.legOperatingCostCents < 0n) {
        return fail(
          'LEDGER_BALANCE',
          `RollingSettledLegRecord "${rec.occurrenceId}" has negative revenue or operating cost`,
        );
      }
      if (
        rec.ancillaryRevenueCents !== undefined &&
        (rec.ancillaryRevenueCents < 0n || rec.ancillaryRevenueCents > rec.legRevenueCents)
      ) {
        return fail(
          'LEDGER_BALANCE',
          `RollingSettledLegRecord "${rec.occurrenceId}" ancillaryRevenueCents (${rec.ancillaryRevenueCents.toString()}) violates [0, legRevenueCents=${rec.legRevenueCents.toString()}]`,
        );
      }
      if (
        rec.turnaroundSlackMinutes !== undefined &&
        (!Number.isSafeInteger(rec.turnaroundSlackMinutes) || rec.turnaroundSlackMinutes < 0)
      ) {
        return fail(
          'LIFECYCLE_INTEGRITY',
          `RollingSettledLegRecord "${rec.occurrenceId}" has negative turnaroundSlackMinutes`,
        );
      }
    }
  }

  const pendingOfferPairs = new Set<string>();
  for (const offer of Object.values(state.partnershipOffers)) {
    if (!state.airlines[offer.fromAirlineId] || !state.airlines[offer.toAirlineId]) {
      return fail(
        'LIFECYCLE_INTEGRITY',
        `PartnershipOffer "${offer.id}" references unknown airline`,
      );
    }
    if (offer.fromAirlineId === offer.toAirlineId) {
      return fail(
        'LIFECYCLE_INTEGRITY',
        `PartnershipOffer "${offer.id}" cannot target the same airline "${offer.fromAirlineId}"`,
      );
    }
    if (offer.status === 'pending') {
      const pairKey =
        compareCodepoint(offer.fromAirlineId, offer.toAirlineId) <= 0
          ? `${offer.fromAirlineId}:${offer.toAirlineId}`
          : `${offer.toAirlineId}:${offer.fromAirlineId}`;
      if (pendingOfferPairs.has(pairKey)) {
        return fail(
          'LIFECYCLE_INTEGRITY',
          `Duplicate pending partnership offers exist for pair "${pairKey}"`,
        );
      }
      pendingOfferPairs.add(pairKey);
    }
  }

  const activePartnerPairs = new Set<string>();
  for (const p of Object.values(state.partnerships)) {
    if (!state.airlines[p.airlineAId] || !state.airlines[p.airlineBId]) {
      return fail('LIFECYCLE_INTEGRITY', `Partnership "${p.id}" references unknown airline`);
    }
    if (p.airlineAId === p.airlineBId || compareCodepoint(p.airlineAId, p.airlineBId) > 0) {
      return fail(
        'LIFECYCLE_INTEGRITY',
        `Partnership "${p.id}" must reference distinct canonically ordered airlines`,
      );
    }
    if (p.effectiveUntilMinute !== null && p.effectiveUntilMinute < p.effectiveFromMinute) {
      return fail(
        'LIFECYCLE_INTEGRITY',
        `Partnership "${p.id}" effectiveUntilMinute (${String(p.effectiveUntilMinute)}) precedes effectiveFromMinute (${String(p.effectiveFromMinute)})`,
      );
    }
    if (isPartnershipOccupyingSlotAt(p, nextBoundaryMinute)) {
      const pairKey = `${p.airlineAId}:${p.airlineBId}`;
      if (activePartnerPairs.has(pairKey)) {
        return fail(
          'LIFECYCLE_INTEGRITY',
          `Duplicate active partnerships exist for pair "${pairKey}"`,
        );
      }
      activePartnerPairs.add(pairKey);
    }
  }

  const effectivePartnerCap = computeEffectivePartnerCap(state);
  for (const airline of Object.values(state.airlines)) {
    const activeDeg = countActivePartnershipsForAirline(state, airline.id, nextBoundaryMinute);
    if (activeDeg > effectivePartnerCap) {
      return fail(
        'LIFECYCLE_INTEGRITY',
        `Airline "${airline.id}" active partnerships (${String(activeDeg)}) exceed effective partner cap (${String(effectivePartnerCap)})`,
      );
    }
  }

  const discCheck = validateAllServiceDiscontinuations({
    state,
    nextBoundaryMinute,
    catalog,
  });
  if (!discCheck.ok) {
    return fail('LIFECYCLE_INTEGRITY', discCheck.error.message);
  }

  // 6. Circular multi-leg schedule location continuity, 420m base maintenance, and global rolling slots
  for (const aircraft of Object.values(state.fleet)) {
    if (aircraft.lifecycle === 'sold') continue;
    const sched = state.schedules[aircraft.id];
    if (!sched || (sched.activeRevision === null && sched.pendingRevisions.length === 0)) {
      continue;
    }
    const timelineCheck = validateAircraftTimelineTransitions({
      state,
      aircraftId: aircraft.id,
      nextBoundaryMinute,
      catalog,
    });
    if (!timelineCheck.ok) {
      return fail('FLEET_AND_LOCATION_CONTINUITY', timelineCheck.error.message);
    }
  }

  const slotCheck = validateGlobalAirportSlots({
    state,
    nextBoundaryMinute,
    catalog,
  });
  if (!slotCheck.ok) {
    return fail('GLOBAL_SLOT_CAPACITY', slotCheck.error.message);
  }

  return { ok: true };
}
