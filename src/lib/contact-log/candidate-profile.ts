/**
 * NG-18 (FE-3.2, spec §17.3, architecture §9.3) — the reader behind the candidate profile screen.
 *
 * A candidate is an organisation on one consortium seat of an opportunity: the organisation the
 * seat holds (invited or confirmed) or one of the seat's listed candidates. Its people are the M18
 * records (`LeadContact`) of the `LeadOrganization` linked to it by CORDIS PIC (`cordisPic`) or
 * tenant-private partner (`partnerOrgId`). Its contact history is the `ContactLog` rows of this
 * opportunity that name one of those people (NG-56 writes them: records.ts).
 *
 * The two privacy rules of the screen live here, not in the page, so the browser only ever
 * receives what the viewer may see:
 *
 *  1. Contact details wait for acceptance. Until the candidate accepts (the seat is CONFIRMED
 *     with this organisation), only the inviting coordinator sees names, e-mail addresses and
 *     phone numbers: the opportunity's owner holding the invite permission (`manage_workspaces`,
 *     the permission the invite actions require). Every other viewer gets `contacts: null`, and
 *     the history rows come without the person they name. After acceptance any viewer of the
 *     consortium (`view_proposal`) sees them. Pure rule: `canSeeCandidateContact`.
 *  2. The duplicate warning carries one boolean. Whether the same organisation is invited to or
 *     confirmed on a seat of another live opportunity of this tenant is counted; no name, id, title
 *     or status of that other consortium is selected, so none can reach the screen.
 *
 * Every read runs in `withTenant`; another tenant's id answers like an id that does not exist.
 * This module imports `@/lib/db`, so it can only ever run on the server.
 */
import { withTenant, type TenantTx } from '@/lib/db';
import { asRole, can } from '@/lib/rbac';
import { visibleSeatCandidates } from '@/lib/scoring/seat-candidate-view';

import type { ContactChannelValue, Scope } from './records';

/** The permission the seat invite actions require (src/modules/m8/server/actions.ts). */
export const INVITE_PERMISSION = 'manage_workspaces' as const;
/** The permission the consortium screen stands behind (its page role door). */
export const VIEW_CONSORTIUM_PERMISSION = 'view_proposal' as const;

/** Statuses that make the organisation a member, or a would-be member, of another consortium. */
export const DUPLICATE_SEAT_STATUSES = ['INVITED', 'CONFIRMED'] as const;

/** History rows shown on one profile, newest first. */
export const CANDIDATE_HISTORY_LIMIT = 50;

const PARTNER_PREFIX = 'partner:';

/**
 * Pure rule 1 (see the header): may this viewer see the candidate's contact details?
 */
export function canSeeCandidateContact(input: {
  accepted: boolean;
  viewerRole: string | null | undefined;
  viewerUserId: string;
  opportunityOwnerId: string | null;
}): boolean {
  const role = asRole(input.viewerRole);
  if (input.accepted) return can(role, VIEW_CONSORTIUM_PERMISSION);
  return (
    can(role, INVITE_PERMISSION) &&
    input.opportunityOwnerId !== null &&
    input.opportunityOwnerId !== '' &&
    input.opportunityOwnerId === input.viewerUserId
  );
}

/** A CORDIS PIC, or `partner:<PartnerOrg id>` (the consortium screen's `partnerOrgKey`). */
export type CandidateOrgRef = { kind: 'cordis'; pic: string } | { kind: 'partner'; partnerOrgId: string };

export function parseCandidateOrgKey(key: string | null | undefined): CandidateOrgRef | null {
  const value = (key ?? '').trim();
  if (value === '') return null;
  if (value.startsWith(PARTNER_PREFIX)) {
    const id = value.slice(PARTNER_PREFIX.length).trim();
    return id === '' ? null : { kind: 'partner', partnerOrgId: id };
  }
  return { kind: 'cordis', pic: value };
}

export type CandidateStanding = 'listed' | 'invited' | 'accepted' | 'declined';

export interface CandidateContactView {
  id: string;
  fullName: string;
  title: string | null;
  email: string | null;
  phone: string | null;
  doNotContact: boolean;
}

export interface CandidateHistoryItem {
  id: string;
  channel: ContactChannelValue;
  /** The note; null when the viewer may not see contact details (the note may name the person). */
  summary: string | null;
  contactedAt: string;
  /** The person the row names; null when the viewer may not see contact details. */
  personName: string | null;
}

export interface CandidateProfile {
  opportunity: { id: string; title: string };
  seat: { id: string; roleKey: string; status: string };
  organization: { name: string; shortName: string | null; country: string | null; kind: CandidateOrgRef['kind'] };
  standing: CandidateStanding;
  score: number | null;
  /** null: the viewer may not see contact details (rule 1). [] : visible, but none on record. */
  contacts: CandidateContactView[] | null;
  history: CandidateHistoryItem[];
  /** Rule 2: true when another consortium of this tenant holds the same organisation. Nothing else. */
  duplicate: boolean;
}

function standingOf(seat: { status: string }, holdsOrg: boolean): CandidateStanding {
  if (!holdsOrg) return 'listed';
  if (seat.status === 'CONFIRMED') return 'accepted';
  if (seat.status === 'INVITED') return 'invited';
  if (seat.status === 'DECLINED') return 'declined';
  return 'listed';
}

function seatOrgWhere(ref: CandidateOrgRef) {
  return ref.kind === 'cordis' ? { organizationId: ref.pic } : { partnerOrgId: ref.partnerOrgId };
}

/**
 * The profile of one candidate on one seat, filtered for this viewer. `null` when the opportunity,
 * the seat or the candidate is not in this tenant (a 404 for the page).
 */
export async function loadCandidateProfile(
  scope: Scope,
  params: { opportunityId: string; seatId: string; orgKey: string },
): Promise<CandidateProfile | null> {
  if (!scope.tenantId || scope.tenantId.trim() === '') {
    throw new Error('loadCandidateProfile: tenantId is required');
  }
  const ref = parseCandidateOrgKey(params.orgKey);
  if (!ref || !params.opportunityId || !params.seatId) return null;
  const { tenantId } = scope;

  return withTenant(tenantId, async (tx: TenantTx) => {
    const opp = await tx.opportunity.findFirst({
      where: { id: params.opportunityId, tenantId, deletedAt: null },
      select: { id: true, title: true, ownerId: true },
    });
    if (!opp) return null;

    const seat = await tx.consortiumSeat.findFirst({
      where: { id: params.seatId, opportunityId: opp.id, tenantId },
      select: { id: true, roleKey: true, status: true, organizationId: true, partnerOrgId: true },
    });
    if (!seat) return null;

    const holdsOrg =
      ref.kind === 'cordis' ? seat.organizationId === ref.pic : seat.partnerOrgId === ref.partnerOrgId;
    const candidateRows = visibleSeatCandidates(
      await tx.seatCandidate.findMany({
        where: { tenantId, seatId: seat.id, ...seatOrgWhere(ref) },
        select: { score: true, breakdown: true },
        orderBy: { rank: 'asc' },
      }),
    );
    // Only an organisation the consortium screen shows on this seat has a profile here.
    if (!holdsOrg && candidateRows.length === 0) return null;

    const organization =
      ref.kind === 'cordis'
        ? await tx.cordisOrganization
            .findUnique({ where: { organisationId: ref.pic }, select: { name: true, shortName: true, country: true } })
            .then((o) => (o ? { ...o, kind: 'cordis' as const } : null))
        : await tx.partnerOrg
            .findFirst({ where: { id: ref.partnerOrgId, tenantId }, select: { name: true, country: true } })
            .then((o) => (o ? { name: o.name, shortName: null, country: o.country, kind: 'partner' as const } : null));
    if (!organization) return null;

    const standing = standingOf(seat, holdsOrg);
    const contactVisible = canSeeCandidateContact({
      accepted: standing === 'accepted',
      viewerRole: scope.role,
      viewerUserId: scope.userId,
      opportunityOwnerId: opp.ownerId ?? null,
    });

    const leadOrgs = await tx.leadOrganization.findMany({
      where: {
        tenantId,
        deletedAt: null,
        ...(ref.kind === 'cordis' ? { cordisPic: ref.pic } : { partnerOrgId: ref.partnerOrgId }),
      },
      select: { id: true },
    });
    const people =
      leadOrgs.length === 0
        ? []
        : await tx.leadContact.findMany({
            where: { tenantId, deletedAt: null, organizationId: { in: leadOrgs.map((o) => o.id) } },
            // The details are selected only for a viewer who may see them.
            select: contactVisible
              ? { id: true, fullName: true, title: true, email: true, phone: true, doNotContact: true }
              : { id: true },
            orderBy: { createdAt: 'asc' },
          });
    const personIds = people.map((p) => p.id);

    const logs =
      personIds.length === 0
        ? []
        : await tx.contactLog.findMany({
            where: { tenantId, opportunityId: opp.id, leadContactId: { in: personIds } },
            // K-590908 = A: the note is a free text that may name the person, so it is read only
            // for a viewer who may see the contact details (before acceptance: the coordinator).
            select: {
              id: true,
              channel: true,
              contactedAt: true,
              leadContactId: true,
              ...(contactVisible ? { summary: true } : {}),
            },
            orderBy: { contactedAt: 'desc' },
            take: CANDIDATE_HISTORY_LIMIT,
          });

    const contacts: CandidateContactView[] | null = contactVisible
      ? (people as CandidateContactView[]).map((p) => ({
          id: p.id,
          fullName: p.fullName,
          title: p.title ?? null,
          email: p.email ?? null,
          phone: p.phone ?? null,
          doNotContact: p.doNotContact === true,
        }))
      : null;
    const nameById = new Map((contacts ?? []).map((c) => [c.id, c.fullName]));

    // Rule 2: a count, never a row of the other consortium.
    const elsewhere = await tx.consortiumSeat.count({
      where: {
        tenantId,
        opportunityId: { not: opp.id },
        status: { in: [...DUPLICATE_SEAT_STATUSES] },
        opportunity: { deletedAt: null },
        ...seatOrgWhere(ref),
      },
    });

    return {
      opportunity: { id: opp.id, title: opp.title },
      seat: { id: seat.id, roleKey: seat.roleKey, status: seat.status },
      organization,
      standing,
      score: candidateRows[0]?.score ?? null,
      contacts,
      history: logs.map((l) => ({
        id: l.id,
        channel: l.channel as ContactChannelValue,
        // Null when the viewer may not see the note; the date and the channel stay visible.
        summary: contactVisible ? (l.summary ?? null) : null,
        contactedAt: l.contactedAt.toISOString(),
        personName: l.leadContactId ? (nameById.get(l.leadContactId) ?? null) : null,
      })),
      duplicate: elsewhere > 0,
    };
  });
}
