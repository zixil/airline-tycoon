import {
  asOfferId,
  asPartnershipId,
  compareCodepoint,
  type AirlineId,
  type OfferId,
  type PartnershipId,
  type SimMinute,
} from '@airline-tycoon/shared';
import type { ValidationResult } from '../fleet/feasibility.js';
import type {
  PartnershipOfferState,
  PartnershipState,
  WorldState,
} from '../world/index.js';

/**
 * Normalizes an unordered bilateral airline pair `{a, b}` into canonical `(airlineAId, airlineBId)`
 * with `airlineAId < airlineBId` in codepoint order.
 */
export function canonicalizeAirlinePair(
  a: AirlineId,
  b: AirlineId,
): readonly [AirlineId, AirlineId] {
  return compareCodepoint(a, b) <= 0 ? [a, b] : [b, a];
}

/**
 * Evaluates whether a persisted bilateral `PartnershipState` is active at `atMinute`:
 * `effectiveFromMinute <= atMinute` and (`effectiveUntilMinute === null` or `atMinute < effectiveUntilMinute`).
 */
export function isPartnershipActiveAt(
  partnership: PartnershipState,
  atMinute: SimMinute,
): boolean {
  if (atMinute < partnership.effectiveFromMinute) {
    return false;
  }
  if (
    partnership.effectiveUntilMinute !== null &&
    atMinute >= partnership.effectiveUntilMinute
  ) {
    return false;
  }
  return true;
}

/**
 * Evaluates whether a `PartnershipState` occupies an active cap slot at `boundaryMinute`
 * (i.e. has not terminated at or before `boundaryMinute`).
 */
export function isPartnershipOccupyingSlotAt(
  partnership: PartnershipState,
  boundaryMinute: SimMinute,
): boolean {
  if (
    partnership.effectiveUntilMinute !== null &&
    partnership.effectiveUntilMinute <= boundaryMinute
  ) {
    return false;
  }
  return true;
}

/**
 * Strictly bilateral, nontransitive partner check (`GAME_DESIGN.md` §5):
 * `A-B` and `B-C` active NEVER grants `A-C` partner status. Same-airline returns `false`
 * (handled separately as `'same-airline'`).
 */
export function areAirlinesPartnersAt(
  state: Pick<WorldState, 'partnerships'>,
  airline1: AirlineId,
  airline2: AirlineId,
  atMinute: SimMinute,
): boolean {
  if (airline1 === airline2) {
    return false;
  }
  const [a, b] = canonicalizeAirlinePair(airline1, airline2);
  for (const p of Object.values(state.partnerships)) {
    if (p.airlineAId === a && p.airlineBId === b && isPartnershipActiveAt(p, atMinute)) {
      return true;
    }
  }
  return false;
}

/**
 * Computes `effectiveCap = min(maxPartnersPerAirline, max(0, totalAirlines - 1))` (`GAME_DESIGN.md` §5).
 */
export function computeEffectivePartnerCap(
  state: Pick<WorldState, 'airlines' | 'settings'>,
): number {
  const otherAirlines = Math.max(0, Object.keys(state.airlines).length - 1);
  return Math.min(state.settings.maxPartnersPerAirline, otherAirlines);
}

/**
 * Counts active/unterminated bilateral partnerships involving `airlineId` at `boundaryMinute`.
 * Pending offers do NOT consume active cap slots.
 */
export function countActivePartnershipsForAirline(
  state: Pick<WorldState, 'partnerships'>,
  airlineId: AirlineId,
  boundaryMinute: SimMinute,
): number {
  let count = 0;
  for (const p of Object.values(state.partnerships)) {
    if (
      (p.airlineAId === airlineId || p.airlineBId === airlineId) &&
      isPartnershipOccupyingSlotAt(p, boundaryMinute)
    ) {
      count += 1;
    }
  }
  return count;
}

function allocateDeterministicOfferId(state: WorldState): OfferId {
  let counter = Object.keys(state.partnershipOffers).length + 1;
  while (state.partnershipOffers[`OFFER_${String(counter).padStart(4, '0')}`] !== undefined) {
    counter += 1;
  }
  return asOfferId(`OFFER_${String(counter).padStart(4, '0')}`);
}

function allocateDeterministicPartnershipId(state: WorldState): PartnershipId {
  let counter = Object.keys(state.partnerships).length + 1;
  while (state.partnerships[`PARTNER_${String(counter).padStart(4, '0')}`] !== undefined) {
    counter += 1;
  }
  return asPartnershipId(`PARTNER_${String(counter).padStart(4, '0')}`);
}

function findOccupyingPartnershipForPair(
  state: Pick<WorldState, 'partnerships'>,
  airline1: AirlineId,
  airline2: AirlineId,
  boundaryMinute: SimMinute,
): PartnershipState | undefined {
  const [a, b] = canonicalizeAirlinePair(airline1, airline2);
  const sortedIds = Object.keys(state.partnerships).sort(compareCodepoint);
  for (const id of sortedIds) {
    const p = state.partnerships[id];
    if (
      p &&
      p.airlineAId === a &&
      p.airlineBId === b &&
      isPartnershipOccupyingSlotAt(p, boundaryMinute)
    ) {
      return p;
    }
  }
  return undefined;
}

function findPendingOfferForPair(
  state: Pick<WorldState, 'partnershipOffers'>,
  airline1: AirlineId,
  airline2: AirlineId,
): PartnershipOfferState | undefined {
  const sortedIds = Object.keys(state.partnershipOffers).sort(compareCodepoint);
  for (const id of sortedIds) {
    const o = state.partnershipOffers[id];
    if (!o || o.status !== 'pending') continue;
    if (
      (o.fromAirlineId === airline1 && o.toAirlineId === airline2) ||
      (o.fromAirlineId === airline2 && o.toAirlineId === airline1)
    ) {
      return o;
    }
  }
  return undefined;
}

/**
 * Applies `OfferPartnership` (`GAME_DESIGN.md` §5):
 * - Records a pending bilateral offer (pending offers do NOT consume active cap slots, so an airline
 *   may extend multiple offers and revalidate caps upon acceptance).
 * - Rejects self-offers, unknown or bankrupt airlines, duplicate active/pending pairs, or worlds where
 *   `effectiveCap === 0`.
 */
export function applyOfferPartnership(params: {
  readonly state: WorldState;
  readonly airlineId: AirlineId;
  readonly partnerAirlineId: AirlineId;
  readonly nextBoundaryMinute: SimMinute;
}): ValidationResult<{ readonly state: WorldState; readonly offerId: OfferId }> {
  const { state, airlineId, partnerAirlineId, nextBoundaryMinute } = params;

  if (airlineId === partnerAirlineId) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `Airline "${airlineId}" cannot offer a partnership to itself`,
        details: { reason: 'SELF_PARTNERSHIP', airlineId },
      },
    };
  }

  const fromAirline = state.airlines[airlineId];
  if (!fromAirline) {
    return {
      ok: false,
      error: {
        code: 'FORBIDDEN',
        message: `Unknown acting airline "${airlineId}"`,
      },
    };
  }

  const targetAirline = state.airlines[partnerAirlineId];
  if (!targetAirline) {
    return {
      ok: false,
      error: {
        code: 'NOT_FOUND',
        message: `Target partner airline "${partnerAirlineId}" not found`,
        details: { reason: 'UNKNOWN_PARTNER_AIRLINE', partnerAirlineId },
      },
    };
  }

  if (fromAirline.status === 'bankrupt' || targetAirline.status === 'bankrupt') {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: 'Bankrupt airlines cannot initiate or receive partnership offers',
        details: {
          reason: 'AIRLINE_BANKRUPT',
          fromAirlineId: airlineId,
          toAirlineId: partnerAirlineId,
        },
      },
    };
  }

  const effectiveCap = computeEffectivePartnerCap(state);
  if (effectiveCap <= 0) {
    return {
      ok: false,
      error: {
        code: 'PARTNER_LIMIT',
        message: 'Partnerships are disabled when effective partner cap is 0',
        details: { reason: 'PARTNER_CAP_ZERO', limit: 0 },
        params: { maxPartners: 0 },
      },
    };
  }

  const existingActive = findOccupyingPartnershipForPair(
    state,
    airlineId,
    partnerAirlineId,
    nextBoundaryMinute,
  );
  if (existingActive) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `Active partnership "${existingActive.id}" already exists between "${airlineId}" and "${partnerAirlineId}"`,
        details: {
          reason: 'PARTNERSHIP_ALREADY_ACTIVE',
          partnershipId: existingActive.id,
          partnerAirlineId,
        },
      },
    };
  }

  const existingOffer = findPendingOfferForPair(state, airlineId, partnerAirlineId);
  if (existingOffer) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `Pending partnership offer "${existingOffer.id}" already exists between "${airlineId}" and "${partnerAirlineId}"`,
        details: {
          reason: 'DUPLICATE_PENDING_OFFER',
          offerId: existingOffer.id,
          partnerAirlineId,
        },
      },
    };
  }

  const offerId = allocateDeterministicOfferId(state);
  const offer: PartnershipOfferState = {
    id: offerId,
    fromAirlineId: airlineId,
    toAirlineId: partnerAirlineId,
    proposedAtMinute: nextBoundaryMinute,
    status: 'pending',
  };

  return {
    ok: true,
    value: {
      offerId,
      state: {
        ...state,
        partnershipOffers: {
          ...state.partnershipOffers,
          [offerId]: offer,
        },
      },
    },
  };
}

/**
 * Applies `AcceptPartnership` (`GAME_DESIGN.md` §5):
 * - Mutual consent: ONLY the invited target airline (`offer.toAirlineId`) may execute acceptance.
 * - Atomically revalidates `effectiveCap = min(maxPartnersPerAirline, totalAirlines - 1)` for BOTH
 *   airlines (`PARTNER_LIMIT` on violation).
 * - Activates the bilateral partnership at `nextBoundaryMinute` (`effectiveFromMinute`).
 */
export function applyAcceptPartnership(params: {
  readonly state: WorldState;
  readonly airlineId: AirlineId;
  readonly offerId: OfferId;
  readonly nextBoundaryMinute: SimMinute;
}): ValidationResult<{ readonly state: WorldState; readonly partnershipId: PartnershipId }> {
  const { state, airlineId, offerId, nextBoundaryMinute } = params;

  const offer = state.partnershipOffers[offerId];
  if (!offer) {
    return {
      ok: false,
      error: {
        code: 'NOT_FOUND',
        message: `Partnership offer "${offerId}" not found`,
        details: { reason: 'OFFER_NOT_FOUND', offerId },
      },
    };
  }

  if (offer.toAirlineId !== airlineId) {
    return {
      ok: false,
      error: {
        code: 'FORBIDDEN',
        message: `Only invited airline "${offer.toAirlineId}" can accept partnership offer "${offerId}"`,
        details: {
          reason: 'NOT_OFFER_RECIPIENT',
          offerId,
          invitedAirlineId: offer.toAirlineId,
          actingAirlineId: airlineId,
        },
      },
    };
  }

  if (offer.status !== 'pending') {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `Partnership offer "${offerId}" is in status "${offer.status}" (expected "pending")`,
        details: { reason: 'OFFER_NOT_PENDING', offerId, status: offer.status },
      },
    };
  }

  const fromAirline = state.airlines[offer.fromAirlineId];
  const toAirline = state.airlines[offer.toAirlineId];
  if (!fromAirline || !toAirline) {
    return {
      ok: false,
      error: {
        code: 'NOT_FOUND',
        message: `Airline referenced by partnership offer "${offerId}" no longer exists`,
        details: { offerId },
      },
    };
  }

  if (fromAirline.status === 'bankrupt' || toAirline.status === 'bankrupt') {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: 'Cannot accept partnership involving a bankrupt airline',
        details: {
          reason: 'AIRLINE_BANKRUPT',
          offerId,
          fromAirlineId: offer.fromAirlineId,
          toAirlineId: offer.toAirlineId,
        },
      },
    };
  }

  const existingActive = findOccupyingPartnershipForPair(
    state,
    offer.fromAirlineId,
    offer.toAirlineId,
    nextBoundaryMinute,
  );
  if (existingActive) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `Partnership "${existingActive.id}" is already active between "${offer.fromAirlineId}" and "${offer.toAirlineId}"`,
        details: {
          reason: 'PARTNERSHIP_ALREADY_ACTIVE',
          partnershipId: existingActive.id,
          offerId,
        },
      },
    };
  }

  const effectiveCap = computeEffectivePartnerCap(state);
  const fromDegree = countActivePartnershipsForAirline(
    state,
    offer.fromAirlineId,
    nextBoundaryMinute,
  );
  if (fromDegree >= effectiveCap) {
    return {
      ok: false,
      error: {
        code: 'PARTNER_LIMIT',
        message: `Airline "${offer.fromAirlineId}" has reached the partner cap (${String(fromDegree)}/${String(effectiveCap)})`,
        details: {
          reason: 'INITIATOR_AT_PARTNER_LIMIT',
          offerId,
          airlineId: offer.fromAirlineId,
          activePartnerships: fromDegree,
          limit: effectiveCap,
        },
        params: { maxPartners: effectiveCap },
      },
    };
  }

  const toDegree = countActivePartnershipsForAirline(
    state,
    offer.toAirlineId,
    nextBoundaryMinute,
  );
  if (toDegree >= effectiveCap) {
    return {
      ok: false,
      error: {
        code: 'PARTNER_LIMIT',
        message: `Airline "${offer.toAirlineId}" has reached the partner cap (${String(toDegree)}/${String(effectiveCap)})`,
        details: {
          reason: 'RECIPIENT_AT_PARTNER_LIMIT',
          offerId,
          airlineId: offer.toAirlineId,
          activePartnerships: toDegree,
          limit: effectiveCap,
        },
        params: { maxPartners: effectiveCap },
      },
    };
  }

  const [airlineAId, airlineBId] = canonicalizeAirlinePair(
    offer.fromAirlineId,
    offer.toAirlineId,
  );
  const partnershipId = allocateDeterministicPartnershipId(state);
  const partnership: PartnershipState = {
    id: partnershipId,
    airlineAId,
    airlineBId,
    effectiveFromMinute: nextBoundaryMinute,
    effectiveUntilMinute: null,
  };

  return {
    ok: true,
    value: {
      partnershipId,
      state: {
        ...state,
        partnershipOffers: {
          ...state.partnershipOffers,
          [offer.id]: {
            ...offer,
            status: 'accepted',
          },
        },
        partnerships: {
          ...state.partnerships,
          [partnershipId]: partnership,
        },
      },
    },
  };
}

/**
 * Applies unilateral `EndPartnership` (`GAME_DESIGN.md` §5):
 * - Takes effect at `nextBoundaryMinute` (`effectiveUntilMinute`).
 * - All already-booked `BookingManifestState`s and their locked `legRevenueCents` remain grandfathered.
 */
export function applyEndPartnership(params: {
  readonly state: WorldState;
  readonly airlineId: AirlineId;
  readonly partnerAirlineId: AirlineId;
  readonly nextBoundaryMinute: SimMinute;
}): ValidationResult<{ readonly state: WorldState; readonly partnershipId: PartnershipId }> {
  const { state, airlineId, partnerAirlineId, nextBoundaryMinute } = params;

  if (airlineId === partnerAirlineId) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `Airline "${airlineId}" cannot end a partnership with itself`,
        details: { reason: 'SELF_PARTNERSHIP', airlineId },
      },
    };
  }

  if (!state.airlines[partnerAirlineId]) {
    return {
      ok: false,
      error: {
        code: 'NOT_FOUND',
        message: `Partner airline "${partnerAirlineId}" not found`,
        details: { reason: 'UNKNOWN_PARTNER_AIRLINE', partnerAirlineId },
      },
    };
  }

  const active = findOccupyingPartnershipForPair(
    state,
    airlineId,
    partnerAirlineId,
    nextBoundaryMinute,
  );
  if (!active) {
    return {
      ok: false,
      error: {
        code: 'NOT_FOUND',
        message: `No active partnership exists between "${airlineId}" and "${partnerAirlineId}"`,
        details: {
          reason: 'ACTIVE_PARTNERSHIP_NOT_FOUND',
          airlineId,
          partnerAirlineId,
        },
      },
    };
  }

  const cutoff =
    nextBoundaryMinute >= active.effectiveFromMinute
      ? nextBoundaryMinute
      : active.effectiveFromMinute;

  return {
    ok: true,
    value: {
      partnershipId: active.id,
      state: {
        ...state,
        partnerships: {
          ...state.partnerships,
          [active.id]: {
            ...active,
            effectiveUntilMinute: cutoff,
          },
        },
      },
    },
  };
}

/**
 * Applies `SetPartnerLimit` (`GAME_DESIGN.md` §5):
 * - World owner (`isHuman`) only.
 * - Integer in `[0, otherAirlines]`.
 * - Rejects lowering below ANY airline's current active partnership degree (`PARTNER_LIMIT`, no silent removal).
 */
export function applySetPartnerLimit(params: {
  readonly state: WorldState;
  readonly actingAirlineIsHuman: boolean;
  readonly maxPartnersPerAirline: number;
  readonly nextBoundaryMinute: SimMinute;
}): ValidationResult<WorldState> {
  const { state, actingAirlineIsHuman, maxPartnersPerAirline, nextBoundaryMinute } = params;

  if (!actingAirlineIsHuman) {
    return {
      ok: false,
      error: {
        code: 'FORBIDDEN',
        message: 'Only the world owner can change partner limits',
      },
    };
  }

  const sortedAirlineIds = Object.keys(state.airlines).sort(compareCodepoint);
  const otherAirlineCount = Math.max(0, sortedAirlineIds.length - 1);
  if (
    !Number.isSafeInteger(maxPartnersPerAirline) ||
    maxPartnersPerAirline < 0 ||
    maxPartnersPerAirline > otherAirlineCount
  ) {
    return {
      ok: false,
      error: {
        code: 'PARTNER_LIMIT',
        message: `maxPartnersPerAirline must be in [0, ${String(otherAirlineCount)}]`,
        details: {
          reason: 'PARTNER_LIMIT_OUT_OF_RANGE',
          requestedLimit: maxPartnersPerAirline,
          maxAllowed: otherAirlineCount,
        },
        params: { maxPartners: maxPartnersPerAirline },
      },
    };
  }

  for (const rawAirlineId of sortedAirlineIds) {
    const airline = state.airlines[rawAirlineId];
    if (!airline) continue;
    const activeDegree = countActivePartnershipsForAirline(
      state,
      airline.id,
      nextBoundaryMinute,
    );
    if (activeDegree > maxPartnersPerAirline) {
      return {
        ok: false,
        error: {
          code: 'PARTNER_LIMIT',
          message: `Cannot lower maxPartnersPerAirline to ${String(maxPartnersPerAirline)}: airline "${airline.id}" currently has ${String(activeDegree)} active partnerships`,
          details: {
            reason: 'BELOW_ACTIVE_PARTNER_DEGREE',
            airlineId: airline.id,
            activePartnerships: activeDegree,
            requestedLimit: maxPartnersPerAirline,
          },
          params: { maxPartners: maxPartnersPerAirline },
        },
      };
    }
  }

  return {
    ok: true,
    value: {
      ...state,
      settings: {
        ...state.settings,
        maxPartnersPerAirline,
      },
    },
  };
}
