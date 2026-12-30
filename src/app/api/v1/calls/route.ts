import { NextResponse } from 'next/server';
import { internalError } from '@/lib/api-error';
import { z } from 'zod';
import { authenticateApiKey } from '@/lib/api-auth';
import { withTenant } from '@/lib/db';
import { effectiveTopicStatus, notPastDeadlineWhere, type TopicStatusCode } from '@/lib/call-display';
import { parseCallFilters, rowTrlFit, topicFilterWhere, type RowTrlFit } from '@/lib/calls-filters';
import { errorMessage } from '@/lib/errors';
import { isEuroCurrency, toDecimalString } from '@/lib/money';

/**
 * One row of GET /api/v1/calls.
 *
 * The published field *names* are unchanged; what changed is that they now
 * carry real data. This route used to select `topicId`, `programme`,
 * `deadlineAt`, `deadlineTz`, `budgetTotalEur` and `fundingType` off
 * `prisma.topic` — none of which are columns on `model Topic` in
 * prisma/schema.prisma. The query therefore threw on every request, the
 * try/catch swallowed the throw, and the endpoint answered 200 OK with four
 * hard-coded demo calls (a €180m "EIC Accelerator", a TÜBİTAK 1707 row) that no
 * database ever produced. That is exactly what CLAUDE.md rule 7 forbids. The
 * demo array is gone: rows come from Topic → Call → Programme, and a query
 * failure is reported as a failure.
 */
interface CallApiRow {
  /** `Topic.id` — the cuid, stable across re-imports of the same topic. */
  id: string;
  /** `Topic.identifier` — the published topic code, e.g. HORIZON-CL5-2026-D4-01. */
  topicId: string;
  title: string;
  /** `Programme.name` reached through the topic's call. */
  programme: string | null;
  /** `Call.callIdentifier` — the call the topic belongs to. */
  callId: string | null;
  /** `Topic.nextDeadlineAt`, ISO-8601 in UTC (CLAUDE.md rule 10). */
  deadlineAt: string | null;
  /** The IANA zone the deadline is published in, read out of `Topic.deadlines`. */
  deadlineTz: string | null;
  /** `Call.budgetCents` in euro — the whole call's budget. `null` when `Call.currency` is not euro (NG-163). */
  budgetTotalEur: number | null;
  /**
   * `Topic.budgetPerProjectCents` in euro — the indicative grant per project. `null` when the
   * topic's call is not in euro (`Call.currency`, e.g. TRY for TR agency calls): the amount is
   * never reported as euro and never converted (NG-163).
   */
  budgetPerProjectEur: number | null;
  /**
   * No column in prisma/schema.prisma carries a grant *range*; only the demo
   * rows ever had one ("€4,000,000 - €6,000,000"). The key stays so the
   * response shape does not change, the value says "not recorded" rather than
   * inventing a band. Use `budgetPerProjectEur` for the real figure.
   */
  expectedGrantRangeEur: string | null;
  /** `Topic.typeOfAction` — RIA / IA / CSA. */
  fundingType: string | null;
  /** `Topic.status` — OPEN | FORTHCOMING | CLOSED. */
  status: string;
  /** NG-46: `Topic.trl`, the topic's expected TRL 1..9; null = not known (never guessed). */
  trl: number | null;
  /**
   * NG-46: the TRL fit against the caller's `ideaTrl` (src/lib/scoring/trl-fit.ts).
   * Null when no `ideaTrl` was given. An unknown topic TRL gives `factor: null`,
   * `reason: "call_trl_unknown"`: the term stays neutral.
   */
  trlFit: RowTrlFit | null;
}

/** The Topic columns this endpoint reads, with its call and programme. */
interface TopicWithCall {
  id: string;
  identifier: string;
  title: string;
  status: TopicStatusCode;
  typeOfAction: string | null;
  nextDeadlineAt: Date | null;
  deadlines: unknown;
  budgetPerProjectCents: bigint | null;
  trl: number | null;
  call: {
    callIdentifier: string;
    budgetCents: bigint | null;
    currency: string | null;
    programme: { name: string } | null;
  } | null;
}

/** `Topic.status` is an enum; anything else is a client error, not an empty page. */
const StatusSchema = z.enum(['OPEN', 'FORTHCOMING', 'CLOSED']);

/**
 * The zone a topic's deadline is published in.
 *
 * `Topic.deadlines` is `[{ stage, at, tz }]`; `nextDeadlineAt` is one of those
 * `at` values hoisted into a column for indexing. Match on the instant so a
 * two-stage topic reports the zone of the stage that is actually next, and fall
 * back to the first stage that names one. Never defaults to "Europe/Brussels":
 * a guessed timezone silently moves a deadline by an hour.
 */
function deadlineTimezone(deadlines: unknown, nextDeadlineAt: Date | null): string | null {
  if (!Array.isArray(deadlines)) return null;
  const stages = deadlines.filter(
    (d): d is { at?: unknown; tz?: unknown } => typeof d === 'object' && d !== null
  );
  const target = nextDeadlineAt?.getTime();
  const matched =
    target === undefined
      ? undefined
      : stages.find((d) => typeof d.at === 'string' && new Date(d.at).getTime() === target);
  const withTz = matched ?? stages.find((d) => typeof d.tz === 'string' && d.tz.trim() !== '');
  const tz = withTz?.tz;
  return typeof tz === 'string' && tz.trim() !== '' ? tz.trim() : null;
}

/**
 * Minor units → euro, through src/lib/money.ts (CLAUDE.md rule 9): no ad-hoc
 * `/ 100` on an amount. `null` for an amount too large to be an exact JSON
 * number — better absent than silently rounded.
 */
function centsToEur(cents: bigint | null | undefined): number | null {
  if (cents === null || cents === undefined) return null;
  const limit = BigInt(Number.MAX_SAFE_INTEGER);
  if (cents > limit || cents < -limit) return null;
  return Number(toDecimalString(Number(cents), 'EUR'));
}

function toApiRow(topic: TopicWithCall, ideaTrl: number | undefined, now: Date): CallApiRow {
  return {
    id: topic.id,
    topicId: topic.identifier,
    title: topic.title,
    programme: topic.call?.programme?.name ?? null,
    callId: topic.call?.callIdentifier ?? null,
    // DB is UTC (CLAUDE.md rule 10); `deadlineTz` says which local clock the
    // published cut-off is quoted on.
    deadlineAt: topic.nextDeadlineAt ? new Date(topic.nextDeadlineAt).toISOString() : null,
    deadlineTz: deadlineTimezone(topic.deadlines, topic.nextDeadlineAt),
    budgetTotalEur: isEuroCurrency(topic.call?.currency) ? centsToEur(topic.call?.budgetCents ?? null) : null,
    budgetPerProjectEur: isEuroCurrency(topic.call?.currency) ? centsToEur(topic.budgetPerProjectCents) : null,
    expectedGrantRangeEur: null,
    fundingType: topic.typeOfAction,
    // NG-653: the effective status (src/lib/call-display.ts). A passed deadline reads CLOSED
    // even when the stored status is still OPEN or FORTHCOMING.
    status: effectiveTopicStatus({ status: topic.status, nextDeadlineAt: topic.nextDeadlineAt }, now),
    trl: topic.trl,
    trlFit: rowTrlFit(ideaTrl, topic.trl),
  };
}

export async function GET(req: Request) {
  // NG-657: the API door is `call_api`, not `call_search`, so opening the screen's call list on
  // the free tier does not open the Partner API for it.
  const authRes = await authenticateApiKey(req, { action: 'search_calls', feature: 'call_api' });
  if (!authRes.authenticated) {
    return authRes.errorResponse;
  }

  const { searchParams } = new URL(req.url);
  const programme = searchParams.get('programme')?.trim(); // "Horizon Europe", "HE", "Eurostars", "TUBITAK"
  const limit = Math.min(50, Math.max(1, parseInt(searchParams.get('limit') || '20', 10) || 20));

  const statusParam = searchParams.get('status')?.trim().toUpperCase() || 'OPEN';
  const parsedStatus = StatusSchema.safeParse(statusParam);
  if (!parsedStatus.success) {
    return NextResponse.json(
      {
        error: 'Bad Request',
        message: `Unknown status "${statusParam}". Expected one of: ${StatusSchema.options.join(', ')}.`,
        code: 'CALLS_INVALID_STATUS',
      },
      { status: 400 }
    );
  }

  // NG-46: applicant type, country and TRL, all optional (src/lib/calls-filters.ts).
  const parsedFilters = parseCallFilters(searchParams);
  if (!parsedFilters.ok) {
    return NextResponse.json(
      {
        error: 'Bad Request',
        message: `Invalid "${parsedFilters.field}": ${parsedFilters.message}.`,
        code: 'CALLS_INVALID_FILTER',
      },
      { status: 400 }
    );
  }
  const filters = parsedFilters.filters;

  // NG-653: the status a caller asks for is the *effective* one. A topic whose deadline has passed
  // is CLOSED whatever its stored status says, so the deadline rule goes into the query itself:
  // `take: limit` then counts only rows that really match, and past-deadline rows never fill a page.
  const now = new Date();
  const where: Record<string, unknown> = {};
  if (parsedStatus.data === 'CLOSED') {
    // Stored CLOSED, or a stored OPEN/FORTHCOMING whose deadline has passed: the complement of
    // notPastDeadlineWhere.
    where.OR = [{ status: 'CLOSED' }, { NOT: notPastDeadlineWhere(now) }];
  } else {
    where.status = parsedStatus.data;
    where.OR = notPastDeadlineWhere(now).OR;
  }
  const filterWhere = topicFilterWhere(filters);
  if (filterWhere.length > 0) where.AND = filterWhere;
  if (programme) {
    // The programme lives on the topic's call, not on the topic. Accept either
    // the short id ("HE") or a fragment of the display name ("Horizon").
    where.call = {
      programme: {
        OR: [
          { id: programme.toUpperCase() },
          { name: { contains: programme, mode: 'insensitive' } },
        ],
      },
    };
  }

  let topics: TopicWithCall[];
  try {
    // Call / Topic / Programme are shared reference data: none of them carries
    // a `tenantId` (Call and Topic are listed as SYSTEM_WIDE in
    // scripts/rls-models.ts), so no tenant_isolation policy narrows the rows.
    // The read still runs inside the key's tenant transaction (NG-46): the
    // route takes one database path, the same one every tenant read takes.
    // The API key decides *who may ask*; `meta.authenticatedTenant` records it.
    topics = await withTenant(authRes.data.tenantId, (tx) => tx.topic.findMany({
      where,
      take: limit,
      orderBy: { nextDeadlineAt: 'asc' },
      select: {
        id: true,
        identifier: true,
        title: true,
        status: true,
        typeOfAction: true,
        nextDeadlineAt: true,
        deadlines: true,
        budgetPerProjectCents: true,
        trl: true,
        call: {
          select: {
            callIdentifier: true,
            budgetCents: true,
            currency: true,
            programme: { select: { name: true } },
          },
        },
      },
    }));
  } catch (e) {
    // Reported, not replaced with invented rows. The old catch fell through to
    // a demo array, which is how a permanently broken query shipped unnoticed.
    console.error(`[/api/v1/calls] query failed: ${errorMessage(e)}`);
    return internalError({
      error: 'Internal Server Error',
      message: 'Call lookup failed.',
      code: 'CALLS_QUERY_FAILED',
    });
  }

  const calls = topics.map((topic) => toApiRow(topic, filters.ideaTrl, now));

  return NextResponse.json({
    success: true,
    meta: {
      // The number of rows in `data`, not the number of matches in the database.
      total: calls.length,
      limit,
      statusFilter: parsedStatus.data,
      programmeFilter: programme || null,
      // NG-46: echoed as parsed; null = not given.
      orgTypeFilter: filters.orgType ?? null,
      countryFilter: filters.country ?? null,
      trlFilter:
        filters.trlMin === undefined && filters.trlMax === undefined
          ? null
          : { min: filters.trlMin ?? null, max: filters.trlMax ?? null, includeUnknown: filters.includeUnknownTrl ?? false },
      ideaTrl: filters.ideaTrl ?? null,
      // NG-660: the same `now` the deadline rule used, not a second clock reading.
      queriedAt: now.toISOString(),
      authenticatedTenant: authRes.data.tenantId,
    },
    data: calls,
  });
}
