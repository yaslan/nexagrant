import type { TenantTx } from '../db';
import { isPresentId } from '../required-id';
import { DEFAULT_GATE_RULES } from '../scoring/defaults';
import { visibleSeatCandidates } from '../scoring/seat-candidate-view';
import { resolveG1Rules } from './g1-rules';

/**
 * The consortium half of G1 (spec §12): critical roles filled, a backup for each, and a letter of
 * intent from each member (NG-364, NG-20 F11).
 *
 * One place for the three seat rules, read by the gate (src/lib/gates/evaluate.ts) and by the
 * consortium screen through `loadG1ConsortiumInputs`, so the screen shows what the gate will decide
 * instead of keeping its own copy of the rules (NG-20 F5/F6).
 */

export type G1Seat = {
  id: string;
  roleKey: string;
  required: boolean;
  status: string;
  organizationId: string | null;
  partnerOrgId: string | null;
  memberStage: string | null;
  loiReceivedAt: Date | null;
  /** NG-390: when the seated member's NDA was signed; null = no NDA on file. */
  ndaSignedAt?: Date | null;
};

export type G1SeatCandidate = {
  seatId: string;
  organizationId: string | null;
  partnerOrgId: string | null;
  breakdown: unknown;
};

/** Someone sits on the seat: a CORDIS organisation or a tenant-private partner. */
export function seatNamesMember(seat: SeatMember): boolean {
  return Boolean(seat.organizationId || seat.partnerOrgId);
}

/** A CONFIRMED seat with no organisation confirms nobody (src/modules/m8/server/seat-transitions.ts). */
export function isSeatFilled(seat: G1Seat): boolean {
  return seat.status === 'CONFIRMED' && seatNamesMember(seat);
}

/** The two columns a seat or a candidate names its member by (the screen's rows carry them optionally). */
export type SeatMember = { organizationId: string | null; partnerOrgId?: string | null };

/**
 * A backup is someone other than whoever holds the seat; the matcher can list the holder too.
 * The consortium screen calls this as well (NG-20 Ö5): one rule, not a copy.
 */
export function isBackupFor(candidate: SeatMember, seat: SeatMember): boolean {
  const candidateOrg = candidate.organizationId ?? null;
  const candidatePartner = candidate.partnerOrgId ?? null;
  return (
    (candidateOrg !== null && candidateOrg !== (seat.organizationId ?? null)) ||
    (candidatePartner !== null && candidatePartner !== (seat.partnerOrgId ?? null))
  );
}

/** Stages at which the member has sent its letter of intent (MemberStage order: INTERESTED < MET < LOI < CONFIRMED). */
export const STAGES_WITH_LETTER: readonly string[] = ['LOI', 'CONFIRMED'];

/**
 * The seat's member has a letter of intent on file: someone sits on the seat, its stage is LOI or
 * later, and the letter's date is recorded. A stage moved back below LOI keeps the date for the
 * record but no longer counts. The columns are cleared when an invite seats another organisation,
 * so a former member's letter cannot count for the new one.
 */
export function hasLetterOfIntent(seat: Pick<G1Seat, 'organizationId' | 'partnerOrgId' | 'memberStage' | 'loiReceivedAt'>): boolean {
  return (
    seatNamesMember(seat) &&
    seat.memberStage !== null &&
    STAGES_WITH_LETTER.includes(seat.memberStage) &&
    seat.loiReceivedAt !== null
  );
}

export type G1ConsortiumFacts = {
  criticalSeats: G1Seat[];
  unfilled: G1Seat[];
  /** Only computed when candidates were read (`null` otherwise). */
  withoutBackup: G1Seat[] | null;
  /**
   * Critical seats whose member has no letter of intent. A seat that names nobody is not listed:
   * it is already in `unfilled`, and there is no member to ask a letter from.
   */
  withoutLetter: G1Seat[];
};

/** Pure: the G1 seat facts from the opportunity's seats and (optionally) their stored candidates. */
export function g1ConsortiumFacts(seats: readonly G1Seat[], candidates: readonly G1SeatCandidate[] | null): G1ConsortiumFacts {
  const criticalSeats = seats.filter((s) => s.required);
  // NG-100 B-1: a backup is a row the screens show, so gate and screen agree on who is a backup.
  const visible = candidates === null ? null : visibleSeatCandidates(candidates);
  return {
    criticalSeats,
    unfilled: criticalSeats.filter((s) => !isSeatFilled(s)),
    withoutBackup:
      visible === null ? null : criticalSeats.filter((s) => !visible.some((c) => c.seatId === s.id && isBackupFor(c, s))),
    withoutLetter: criticalSeats.filter((s) => seatNamesMember(s) && !hasLetterOfIntent(s)),
  };
}

/** A PartnerBudgetShare row as G1 reads it: only whether the range was agreed (NG-33). */
export type G1BudgetShare = { seatId: string; agreedAt: Date | null };

/**
 * Critical seats whose member has no agreed budget share (spec §12 G1, NG-33). A share that is only
 * proposed (`agreedAt` null) does not count. A seat that names nobody is not listed: it is already in
 * `unfilled`, and there is no member to agree a share with.
 */
export function g1SeatsWithoutAgreedShare(seats: readonly G1Seat[], shares: readonly G1BudgetShare[]): G1Seat[] {
  return seats.filter(
    (s) => s.required && seatNamesMember(s) && !shares.some((b) => b.seatId === s.id && b.agreedAt !== null),
  );
}

/**
 * Critical seats whose seated member has no NDA on file (NG-390, K-589950 = A). A seat that names
 * nobody is not listed (it is already in `unfilled`). Whether G1 refuses on this list is the tenant's
 * `requireNdaForCriticalSeats` (g1-rules.ts), not this function's.
 */
export function g1SeatsWithoutNda(seats: readonly G1Seat[]): G1Seat[] {
  return seats.filter((s) => s.required && seatNamesMember(s) && !(s.ndaSignedAt ?? null));
}

/** The budget share rows of these seats, inside the tenant. */
export function readG1BudgetShares(tx: TenantTx, tenantId: string, seatIds: string[]): Promise<G1BudgetShare[]> {
  return tx.partnerBudgetShare.findMany({
    where: { tenantId, seatId: { in: seatIds } },
    select: { seatId: true, agreedAt: true },
  });
}

/** The stored candidates of these seats, inside the tenant. */
export function readG1Candidates(tx: TenantTx, tenantId: string, seatIds: string[]): Promise<G1SeatCandidate[]> {
  return tx.seatCandidate.findMany({
    where: { tenantId, seatId: { in: seatIds } },
    select: { seatId: true, organizationId: true, partnerOrgId: true, breakdown: true },
  });
}

export type G1ConsortiumSeatView = {
  seatId: string;
  roleKey: string;
  required: boolean;
  filled: boolean;
  hasBackup: boolean;
  memberStage: string | null;
  memberStageAt: string | null;
  letterOfIntent: { onFile: boolean; receivedAt: string | null; documentUrl: string | null };
  /** NG-390: the seated member's NDA; `onFile` is false for a seat that names nobody too. */
  nda: { onFile: boolean; signedAt: string | null };
};

/** What the consortium screen needs to show the G1 conditions; the same facts the gate files as inputs. */
export type G1ConsortiumInputs = {
  criticalSeatsCount: number;
  unfilledCriticalRoles: string[];
  criticalRolesWithoutBackup: string[];
  criticalRolesWithoutLoi: string[];
  /**
   * Whether G1 refuses on `criticalRolesWithoutLoi` (`requireLetterOfIntentForCriticalSeats`). Off by
   * default (NG-364, owner decision 25.11.2026): the screen shows a missing letter, not a blocker.
   */
  letterOfIntentRequired: boolean;
  /**
   * NG-391: critical roles whose seated member has no agreed budget share (`g1SeatsWithoutAgreedShare`,
   * the gate's own rule). Listed whether or not the rule is on, as the missing letters are. `null` when
   * the caller could not read the share rows: the screen then says nothing about agreed shares.
   */
  criticalRolesWithoutAgreedShare: string[] | null;
  /**
   * The same seats, by seat id: the screen marks a seat, not a role. Two seats can share a role
   * (`addSeat` does not forbid it), and only the one without an agreed share may carry the blocker.
   * `null` exactly when `criticalRolesWithoutAgreedShare` is `null`.
   */
  criticalSeatsWithoutAgreedShare: { seatId: string; roleKey: string }[] | null;
  /**
   * Whether G1 refuses on `criticalRolesWithoutAgreedShare` (`requireAgreedBudgetShareForCriticalSeats`).
   * Off by default (NG-33): the screen shows an unagreed share as information until the rule is on.
   */
  budgetShareRequired: boolean;
  /**
   * NG-390: critical roles whose seated member has no NDA on file (`g1SeatsWithoutNda`), listed as the
   * other seat facts are, whether or not the rule is on.
   */
  criticalRolesWithoutNda: string[];
  /** The same seats by seat id, as `criticalSeatsWithoutAgreedShare` is. */
  criticalSeatsWithoutNda: { seatId: string; roleKey: string }[];
  /** Whether G1 refuses on `criticalSeatsWithoutNda` (`requireNdaForCriticalSeats`, tenant-controlled). */
  ndaRequired: boolean;
  seats: G1ConsortiumSeatView[];
};

/**
 * The G1 consortium inputs of one opportunity, for the screen. `null` when the opportunity is not
 * this tenant's. Run inside `withTenant`; every read also carries its own `tenantId` clause.
 * Reads only, files nothing: the gate itself (`evaluateGate`) is what records a decision.
 */
export async function loadG1ConsortiumInputs(
  tx: TenantTx,
  tenantId: string,
  opportunityId: string,
  /**
   * NG-391: the seats' budget share rows, as the caller read them. The consortium page reads them
   * on their own (a failed read empties only the budget column), so they are passed in rather than
   * read here, where a failed read would take the whole G1 band down. `null`: not read.
   */
  budgetShares: readonly G1BudgetShare[] | null = null,
): Promise<G1ConsortiumInputs | null> {
  if (!isPresentId(tenantId) || !isPresentId(opportunityId)) return null;
  const opp = await tx.opportunity.findFirst({ where: { id: opportunityId, tenantId }, select: { id: true } });
  if (!opp) return null;
  // The same tenant rules the gate reads (evaluate.ts), so the screen cannot show a rule the gate lacks.
  const rules = resolveG1Rules((await tx.tenant.findUnique({ where: { id: tenantId }, select: { settings: true } }))?.settings);

  const seats = await tx.consortiumSeat.findMany({
    where: { tenantId, opportunityId },
    orderBy: { id: 'asc' },
    select: {
      id: true,
      roleKey: true,
      required: true,
      status: true,
      organizationId: true,
      partnerOrgId: true,
      memberStage: true,
      memberStageAt: true,
      loiReceivedAt: true,
      loiDocumentUrl: true,
      ndaSignedAt: true,
    },
  });
  const candidates = visibleSeatCandidates(await readG1Candidates(tx, tenantId, seats.map((s) => s.id)));
  const facts = g1ConsortiumFacts(seats, candidates);
  const withoutBackup = facts.withoutBackup ?? [];
  const withoutNda = g1SeatsWithoutNda(seats);

  return {
    criticalRolesWithoutNda: withoutNda.map((s) => s.roleKey),
    criticalSeatsWithoutNda: withoutNda.map((s) => ({ seatId: s.id, roleKey: s.roleKey })),
    ndaRequired: rules.requireNdaForCriticalSeats,
    criticalSeatsCount: facts.criticalSeats.length,
    unfilledCriticalRoles: facts.unfilled.map((s) => s.roleKey),
    criticalRolesWithoutBackup: withoutBackup.map((s) => s.roleKey),
    criticalRolesWithoutLoi: facts.withoutLetter.map((s) => s.roleKey),
    letterOfIntentRequired: DEFAULT_GATE_RULES.G1.requireLetterOfIntentForCriticalSeats,
    criticalRolesWithoutAgreedShare:
      budgetShares === null ? null : g1SeatsWithoutAgreedShare(seats, budgetShares).map((s) => s.roleKey),
    criticalSeatsWithoutAgreedShare:
      budgetShares === null
        ? null
        : g1SeatsWithoutAgreedShare(seats, budgetShares).map((s) => ({ seatId: s.id, roleKey: s.roleKey })),
    budgetShareRequired: rules.requireAgreedBudgetShareForCriticalSeats,
    seats: seats.map((s) => ({
      seatId: s.id,
      roleKey: s.roleKey,
      required: s.required,
      filled: isSeatFilled(s),
      hasBackup: candidates.some((c) => c.seatId === s.id && isBackupFor(c, s)),
      memberStage: s.memberStage,
      memberStageAt: s.memberStageAt?.toISOString() ?? null,
      letterOfIntent: {
        onFile: hasLetterOfIntent(s),
        receivedAt: s.loiReceivedAt?.toISOString() ?? null,
        documentUrl: s.loiDocumentUrl,
      },
      nda: {
        onFile: seatNamesMember(s) && s.ndaSignedAt !== null,
        signedAt: s.ndaSignedAt?.toISOString() ?? null,
      },
    })),
  };
}
