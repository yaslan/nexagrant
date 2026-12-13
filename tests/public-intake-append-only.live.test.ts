import { createHash, randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { envValue } from './helpers/dotenv';
import { acquireExpertPreRegLiveLock } from './helpers/expert-prereg-live-lock';
import { requireRlsTestUrl, skipOrFailInCi } from './helpers/live-db-role';
import {
  COOKIE_CONSENT_RECORD_LOCK,
  EXPERT_PREREG_ATTEMPT_LOCK,
  holdTestDbLock,
  PUBLIC_LEAD_TABLE_LOCK,
} from './helpers/test-db-lock';

/**
 * NG-243 (NG-9 review Ö-1) — the anonymous intake tables are append-only for the purposes
 * the anonymous visitor's request runs under.
 *
 * CookieConsentRecord ('cookie-consent'), PublicLead, ExpertPreRegAttempt and
 * ExpertPreRegistration ('public-intake') used to open UPDATE and DELETE to those purposes
 * as well, because their one policy `system_scope` is FOR ALL. prisma/rls.sql now adds two
 * RESTRICTIVE policies per table (intake_no_update, intake_no_delete): under an intake
 * purpose an UPDATE or DELETE touches 0 rows. The one exception is what the form itself does:
 *   - ExpertPreRegAttempt: rows older than 24 hours may be deleted (register.ts drops them
 *     before it counts). A recent attempt cannot be deleted, so the IP counter cannot be reset.
 * NG-392 (sec-gnd B-2): ExpertPreRegistration's pending exception is gone. It was bound to the
 * row's state, not its owner (anyone who knew an id could verify, rewrite or delete someone
 * else's pending row). The re-issue, the verification and the rollback of a failed mail now go
 * through expert_prereg_reissue / _verify / _rollback (SECURITY DEFINER, one row, keyed by the
 * raw token or by id + e-mail), measured below with a wrong token and the right one.
 * The other purposes (platform-admin, cross-tenant-job: admin lists, forwarder, retention
 * purge) keep UPDATE and DELETE, measured here too; except that NG-407 (sec-gnd NG-398 K3-d)
 * makes ExpertPreRegistration read-only for 'platform-admin' and 'platform-aggregate' (they only
 * read it: the /admin list and the founder seat count).
 *
 * Measured over DATABASE_URL_RLS_TEST (fabrika_app, NOBYPASSRLS). Every case runs in one
 * transaction that is rolled back: its fixture rows are inserted under FIXTURE_PURPOSE
 * ('cross-tenant-job', the retention jobs; NG-407: 'platform-admin' no longer writes
 * ExpertPreRegistration) in the same transaction, so nothing is committed and the suite is safe on
 * a shared database.
 */
const SUITE = 'public-intake append-only live test';
const RLS_URL = envValue('DATABASE_URL_RLS_TEST');
/**
 * ADR-0013: enter_system_scope is granted to fabrika_system alone, so the sealed scopes this file
 * opens are sealed on the system connection, and every statement that follows runs on it too.
 * The app role (RLS_URL) is still checked for RLS-subject-ness below; the app role's own
 * negatives (cannot seal, cannot forge) live in tests/system-role-injection.live.test.ts.
 */
const SYSTEM_URL = envValue('DATABASE_URL_SYSTEM');

const client = new pg.Client({ connectionString: SYSTEM_URL ?? 'postgresql://localhost:5432/unset', connectionTimeoutMillis: 3000 });
let ready = false;
let skipReason = '';
/**
 * NG-400: the policy-mutating files (rls-verify-system-scope-policy-set, the expert-prereg files,
 * the public-lead files) commit DDL on PublicLead and ExpertPreRegistration while they run, and
 * the NG-191 expert_directory policy makes every SELECT on ExpertPreRegistration through
 * fabrika_app return 0 rows while it is in place. This file reads and writes both tables, so it
 * holds the same two keys for its whole run, in the same order everywhere (PublicLead first,
 * then the expert serial key, then the expert directory key). Without them, its rows read back
 * as absent (dev CI 46160970343, 302dfa92: "expected +0 to be 1", "expected undefined to be 'pending'").
 *
 * NG-399 (K3-5 / lock gap): the file also writes CookieConsentRecord and ExpertPreRegAttempt (TABLES
 * below), and intakeBlock() runs DDL on both. It therefore holds COOKIE_CONSENT_RECORD_LOCK and
 * EXPERT_PREREG_ATTEMPT_LOCK for its whole run too. The full order is the documented one:
 * PUBLIC_LEAD → EXPERT_DIRECTORY_POLICY (inside acquireExpertPreRegLiveLock) → COOKIE_CONSENT_RECORD →
 * EXPERT_PREREG_ATTEMPT. Each lock is taken after the ones before it and released in reverse.
 */
const releaseSharedLocks: Array<() => Promise<void>> = [];

beforeAll(async () => {
  if (!requireRlsTestUrl(RLS_URL, SUITE)) {
    skipReason = 'DATABASE_URL_RLS_TEST is not set';
    return;
  }
  if (!SYSTEM_URL) throw new Error(`${SUITE}: DATABASE_URL_SYSTEM is not set (ADR-0013: pnpm db:rls-role)`);
  const reachable = await client.connect().then(() => true).catch(() => false);
  if (!reachable) {
    skipReason = 'database unavailable';
    skipOrFailInCi(SUITE, skipReason);
    return;
  }
  const role = (
    await client.query<{ rolsuper: boolean; rolbypassrls: boolean; u: string }>(
      'select current_user::text as u, rolsuper, rolbypassrls from pg_roles where rolname = current_user'
    )
  ).rows[0];
  if (!role || role.rolsuper || role.rolbypassrls) {
    throw new Error(`${SUITE}: connected as "${role?.u}" — RLS does not apply; point DATABASE_URL_RLS_TEST at fabrika_app`);
  }
  const ownerUrl = envValue('DATABASE_URL');
  if (!ownerUrl) throw new Error(`${SUITE}: DATABASE_URL is not set (the shared test locks need it)`);
  releaseSharedLocks.push(await holdTestDbLock(ownerUrl, PUBLIC_LEAD_TABLE_LOCK));
  releaseSharedLocks.push(await acquireExpertPreRegLiveLock());
  releaseSharedLocks.push(await holdTestDbLock(ownerUrl, COOKIE_CONSENT_RECORD_LOCK));
  releaseSharedLocks.push(await holdTestDbLock(ownerUrl, EXPERT_PREREG_ATTEMPT_LOCK));
  ready = true;
});

afterAll(async () => {
  for (const release of releaseSharedLocks.reverse()) await release().catch(() => {});
  await client.end().catch(() => {});
});

const id = () => `ng243-${randomBytes(6).toString('hex')}`;
const scope = (purpose: string) => client.query('select enter_system_scope($1)', [purpose]);
/** The purpose fixtures and backdated states are written under: opens every table here and may write it. */
const FIXTURE_PURPOSE = 'cross-tenant-job';
/** NG-407: the tables the read-only purposes may not write (rls-models.ts READ_ONLY_PURPOSE_TABLES). */
const READ_ONLY_FOR_ADMIN = new Set(['ExpertPreRegistration']);

/** Runs `body` in a transaction that is always rolled back. */
async function rolledBack(body: () => Promise<void>): Promise<void> {
  await client.query('begin');
  try {
    await body();
  } finally {
    await client.query('rollback');
  }
}

/** rowCount of a statement run inside a savepoint (an error is rethrown after the rollback to it). */
async function affected(sql: string, params: unknown[]): Promise<number> {
  await client.query('savepoint ng243');
  try {
    const r = await client.query(sql, params);
    return r.rowCount ?? -1;
  } finally {
    await client.query('rollback to savepoint ng243');
  }
}

type Table = {
  table: string;
  intakePurpose: string;
  insert: (rowId: string) => [string, unknown[]];
  /** A column update that is valid for any row of the table. */
  update: string;
};

const TABLES: Table[] = [
  {
    table: 'CookieConsentRecord',
    intakePurpose: 'cookie-consent',
    insert: (rowId) => [
      `insert into "CookieConsentRecord" (id, "visitorId", choice, analytics, marketing, "policyVersion", locale)
       values ($1, 'ng243-probe', 'reject_all', false, false, 'probe', 'tr')`,
      [rowId],
    ],
    update: `update "CookieConsentRecord" set choice = 'accept_all', analytics = true, marketing = true where id = $1`,
  },
  {
    table: 'PublicLead',
    intakePurpose: 'public-intake',
    insert: (rowId) => [
      `insert into "PublicLead" (id, name, email, organisation, "consentVersion", "consentAt", source, locale)
       values ($1, 'probe', $1 || '@ng243.invalid', 'probe', 'probe', now(), 'fon-hazirlik', 'tr')`,
      [rowId],
    ],
    update: `update "PublicLead" set email = 'changed@ng243.invalid' where id = $1`,
  },
  {
    table: 'ExpertPreRegAttempt',
    intakePurpose: 'public-intake',
    insert: (rowId) => [`insert into "ExpertPreRegAttempt" (id, "ipHash") values ($1, 'ng243-probe')`, [rowId]],
    update: `update "ExpertPreRegAttempt" set "ipHash" = 'changed' where id = $1`,
  },
  {
    table: 'ExpertPreRegistration',
    intakePurpose: 'public-intake',
    // A verified row: the one the intake must not change or remove.
    insert: (rowId) => [
      `insert into "ExpertPreRegistration" (id, "fullName", email, province, "isFreelancer", "expertiseAreas", roles, programmes, languages,
                                            "kvkkAcceptedAt", "visibilityConsentAt", locale, status, "emailVerifiedAt")
       values ($1, 'probe', $1 || '@ng243.invalid', '34', false, '{}', '{}', '{}', '{}', now(), now(), 'tr', 'verified', now())`,
      [rowId],
    ],
    update: `update "ExpertPreRegistration" set "fullName" = 'changed' where id = $1`,
  },
];

describe.each(TABLES)('$table', (t) => {
  it(`${t.intakePurpose}: UPDATE and DELETE touch no row, INSERT still works`, async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    await rolledBack(async () => {
      const rowId = id();
      await scope(FIXTURE_PURPOSE);
      await client.query(...t.insert(rowId));

      await scope(t.intakePurpose);
      expect(await affected(t.update, [rowId]), 'UPDATE under the intake purpose').toBe(0);
      expect(await affected(`delete from "${t.table}" where id = $1`, [rowId]), 'DELETE under the intake purpose').toBe(0);
      // The row is still there and readable to the intake (its rate-limit counts read it).
      expect((await client.query(`select 1 from "${t.table}" where id = $1`, [rowId])).rowCount).toBe(1);
      // The form's own write is not affected.
      expect(await affected(...t.insert(id()))).toBe(1);
    });
  });

  it('platform-admin may UPDATE (not ExpertPreRegistration, NG-407), cross-tenant-job may UPDATE and DELETE (admin console, retention purge)', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    await rolledBack(async () => {
      const rowId = id();
      await scope(FIXTURE_PURPOSE);
      await client.query(...t.insert(rowId));
      await scope('platform-admin');
      expect(await affected(t.update, [rowId]), 'UPDATE under platform-admin').toBe(READ_ONLY_FOR_ADMIN.has(t.table) ? 0 : 1);

      await scope('cross-tenant-job');
      expect(await affected(t.update, [rowId]), 'UPDATE under cross-tenant-job').toBe(1);
      expect(await affected(`delete from "${t.table}" where id = $1`, [rowId]), 'DELETE under cross-tenant-job').toBe(1);
    });
  });
});

describe('the one exception the forms need', () => {
  it('ExpertPreRegAttempt: public-intake deletes attempts older than 24 hours, not recent ones', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    await rolledBack(async () => {
      const old = id();
      const recent = id();
      await scope('public-intake');
      await client.query(`insert into "ExpertPreRegAttempt" (id, "ipHash", "createdAt") values ($1, 'ng243-probe', now() - interval '25 hours')`, [old]);
      await client.query(`insert into "ExpertPreRegAttempt" (id, "ipHash", "createdAt") values ($1, 'ng243-probe', now() - interval '23 hours')`, [recent]);
      // register.ts's cleanup shape: the old attempt goes, the recent one stays.
      const deleted = await client.query<{ id: string }>(`delete from "ExpertPreRegAttempt" where id = any($1) returning id`, [[old, recent]]);
      expect(deleted.rows).toEqual([{ id: old }]);
      expect((await client.query(`select id from "ExpertPreRegAttempt" where id = any($1)`, [[old, recent]])).rows).toEqual([{ id: recent }]);
    });
  });
});

describe('NG-392: ExpertPreRegistration has no pending exception; its writes go through token-bound functions', () => {
  // sec-gnd B-2 (PR #465, live probe): under public-intake the id of someone else's PENDING row was
  // enough to verify it, rewrite it or delete it (UPDATE 1, DELETE 1). The pending exception is gone:
  // the intake purposes cannot UPDATE or DELETE any ExpertPreRegistration row. The three writes the
  // forms need run in SECURITY DEFINER functions that touch one row, and only the row whose link
  // hash is sha256 of the raw token passed in (verify, rollback) or whose id AND e-mail match (re-issue).

  const sha256 = (raw: string) => createHash('sha256').update(raw, 'utf8').digest('hex');
  const token = () => randomBytes(32).toString('hex');
  const NOW = `(now() at time zone 'utc')::timestamp(3)`;

  /** A pending row with the link of `raw` (valid for a day, or until `expires`, a SQL expression). */
  const insertPending = (rowId: string, raw: string, expires = `${NOW} + interval '1 day'`) =>
    client.query(
      `insert into "ExpertPreRegistration" (id, "fullName", email, province, "isFreelancer", "expertiseAreas", roles, programmes, languages,
                                            "kvkkAcceptedAt", "visibilityConsentAt", locale, status, "verifyTokenHash", "verifyTokenExpiresAt")
       values ($1, 'probe', $1 || '@ng392.invalid', '34', false, '{}', '{}', '{}', '{}', now(), now(), 'tr', 'pending', $2,
               ${expires})`,
      [rowId, sha256(raw)]
    );

  const row = async (rowId: string) =>
    (
      await client.query<{ status: string; verified: boolean; fullName: string; verifyTokenHash: string | null; verifyMailCount: number; ipHash: string | null }>(
        `select status, "emailVerifiedAt" is not null as verified, "fullName", "verifyTokenHash", "verifyMailCount", "ipHash"
           from "ExpertPreRegistration" where id = $1`,
        [rowId]
      )
    ).rows[0];

  // NG-398: no clock argument: expiry and the verification time are the database's now().
  const verify = async (raw: string): Promise<number> =>
    Number((await client.query<{ n: number }>(`select public.expert_prereg_verify($1, null) as n`, [raw])).rows[0]?.n);
  // NG-398 K2-1: restore=false deletes a new row; restore=true puts back the row's own …Prev link. No link value is passed.
  const rollback = async (rowId: string, raw: string, restore = false): Promise<number> =>
    Number(
      (await client.query<{ n: number }>(`select public.expert_prereg_rollback($1, $2, $3::boolean) as n`, [rowId, raw, restore])).rows[0]?.n
    );
  // NG-398: five arguments; the counter, the window and the cooldown are the database's. The IP hash must be 64 hex or NULL.
  const IP_HASH = sha256('ng392-ip');
  const reissue = async (rowId: string, email: string, raw: string): Promise<number> =>
    Number(
      (
        await client.query<{ n: number }>(
          `select public.expert_prereg_reissue($1, $2, $3, ${NOW} + interval '1 day', $4) as n`,
          [rowId, email, raw, IP_HASH]
        )
      ).rows[0]?.n
    );

  it('(a) public-intake can neither UPDATE nor DELETE another person\'s PENDING row (the B-2 probe: was 1, is 0)', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    await rolledBack(async () => {
      const pending = id();
      await scope('public-intake');
      await insertPending(pending, token());
      const before = await row(pending);

      expect(await affected(`update "ExpertPreRegistration" set status = 'verified', "emailVerifiedAt" = now() where id = $1`, [pending]), 'verify by id').toBe(0);
      expect(await affected(`update "ExpertPreRegistration" set "fullName" = 'changed' where id = $1`, [pending]), 'rewrite by id').toBe(0);
      expect(await affected(`update "ExpertPreRegistration" set "lastSubmittedAt" = now() where id = $1`, [pending]), 'link columns by id').toBe(0);
      expect(await affected(`delete from "ExpertPreRegistration" where id = $1`, [pending]), 'delete by id').toBe(0);
      expect(await row(pending)).toEqual(before);
    });
  });

  it('(b) expert_prereg_verify verifies only the row of the raw token: a wrong token, the stored hash itself or an expired link touch nothing', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    await rolledBack(async () => {
      const pending = id();
      const raw = token();
      await scope('public-intake');
      await insertPending(pending, raw);

      expect(await verify(token()), 'wrong token').toBe(0);
      // The hash is readable to the intake (SELECT); it is not a key: the function hashes what it is given.
      expect(await verify(sha256(raw)), 'the stored hash passed as the token').toBe(0);
      expect(await verify('not-a-token'), 'malformed').toBe(0);
      expect((await row(pending))?.status).toBe('pending');

      expect(await verify(raw), 'right token').toBe(1);
      expect(await row(pending)).toMatchObject({ status: 'verified', verified: true });
      expect(await verify(raw), 'second click').toBe(0);
    });
  });

  it('(b2, NG-398 K3-1) an expired link is refused by the database clock: no caller time can revive it', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    await rolledBack(async () => {
      const expired = id();
      const raw = token();
      await scope('public-intake');
      // The row's link ended an hour ago; verify takes no clock, so nothing the caller sends can move that.
      await insertPending(expired, raw, `${NOW} - interval '1 hour'`);
      expect(await verify(raw), 'expired link, database clock').toBe(0);
      expect((await row(expired))?.status, 'expired row is still pending').toBe('pending');
    });
  });

  it('(c) expert_prereg_verify refuses a founder number the counter has not recorded', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    await rolledBack(async () => {
      const pending = id();
      const raw = token();
      await scope('public-intake');
      await insertPending(pending, raw);
      await client.query('savepoint ng392c');
      const error = await client
        .query(`select public.expert_prereg_verify($1, 2147483000)`, [raw])
        .then(() => null)
        .catch((e: unknown) => (e instanceof Error ? e.message : String(e)));
      await client.query('rollback to savepoint ng392c');
      expect(error).toMatch(/founder number/);
      expect((await row(pending))?.status).toBe('pending');
    });
  });

  it('(d) expert_prereg_rollback deletes only the pending row of its own link; restores only on the same token', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    await rolledBack(async () => {
      const pending = id();
      const raw = token();
      await scope('public-intake');
      await insertPending(pending, raw);

      expect(await rollback(pending, token()), 'wrong token').toBe(0);
      expect(await rollback(id(), raw), 'other id').toBe(0);
      // NG-398 K1 (sec-gnd on PR #482): the rollback puts back the link only. The re-issue below writes
      // the cooldown and the counters (count 1, lastSubmittedAt now); the restore must leave them as they are.
      // NG-398 K2-1: the restore takes no link value; it reads the row's own …Prev columns.
      expect(await rollback(pending, raw, true), 'restore on a row never re-issued (no Prev)').toBe(0);
      expect((await row(pending))?.verifyTokenHash, 'no Prev: nothing written').toBe(sha256(raw));
      const reissued = token();
      expect(await reissue(pending, `${pending}@ng392.invalid`, reissued), 'the re-issue the rollback undoes').toBe(1);
      const counters = async () =>
        (
          await client.query<{ verifyMailCount: number; lastSubmittedAt: Date | null; verifyMailWindowStart: Date | null }>(
            `select "verifyMailCount", "lastSubmittedAt", "verifyMailWindowStart" from "ExpertPreRegistration" where id = $1`,
            [pending]
          )
        ).rows[0];
      const written = await counters();
      expect(written?.verifyMailCount).toBe(1);
      expect(written?.lastSubmittedAt).not.toBeNull();
      expect(await rollback(pending, token(), true), 'restore with a wrong token').toBe(0);
      expect((await row(pending))?.verifyTokenHash).toBe(sha256(reissued));
      expect(await rollback(pending, reissued, true), 'restore with its own token').toBe(1);
      expect(await row(pending)).toMatchObject({ status: 'pending', verifyTokenHash: sha256(raw), fullName: 'probe' });
      // The cooldown and the counters are the re-issue's.
      expect(await counters()).toEqual(written);
      expect(await reissue(pending, `${pending}@ng392.invalid`, token()), 'still in the cooldown after the rollback').toBe(0);

      const second = id();
      const raw2 = token();
      await insertPending(second, raw2);
      expect(await rollback(second, raw2), 'delete with its own token').toBe(1);
      expect(await row(second)).toBeUndefined();

      // A verified row is out of reach, even with its own token.
      const done = id();
      const raw3 = token();
      await insertPending(done, raw3);
      expect(await verify(raw3)).toBe(1);
      expect(await rollback(done, raw3), 'verified row').toBe(0);
      expect((await row(done))?.status).toBe('verified');
    });
  });

  describe('(d2, NG-398 K2-1, sec-gnd 2nd re-verify on PR #482) the restore cannot revive, lengthen or choose a link', () => {
    // sec-gnd's probes C9 / C10 / C11 against 0545da8c returned 1 (rollback trusted p_previous's hash and
    // expiry). The restore now reads only the row's own …Prev columns, needs a live current link, never
    // writes a later expiry, and clears Prev. Each case below was 1 there and must be 0 here.
    const email = (rowId: string) => `${rowId}@ng392.invalid`;
    const link = async (rowId: string) =>
      (
        await client.query<{ hash: string | null; expires: Date | null; hashPrev: string | null; expiresPrev: Date | null; ipHashPrev: string | null; count: number; last: Date | null }>(
          `select "verifyTokenHash" as hash, "verifyTokenExpiresAt" as expires, "verifyTokenHashPrev" as "hashPrev",
                  "verifyTokenExpiresAtPrev" as "expiresPrev", "ipHashPrev", "verifyMailCount" as count, "lastSubmittedAt" as last
             from "ExpertPreRegistration" where id = $1`,
          [rowId]
        )
      ).rows[0];
    /** The intake cannot UPDATE the row; FIXTURE_PURPOSE sets the state a run of requests would leave. */
    const setState = async (rowId: string, sql: string) => {
      await scope(FIXTURE_PURPOSE);
      await client.query(`update "ExpertPreRegistration" set ${sql} where id = $1`, [rowId]);
      await scope('public-intake');
    };
    /**
     * The pre-K2-1 call shape: a caller-built link in a jsonb p_previous. That overload is dropped, so the
     * call must fail; it is attempted inside a savepoint so the case can go on and measure verify().
     * (If a jsonb overload that trusts p_previous ever comes back, the call succeeds and C11's verify turns 1.)
     */
    const legacyRollback = async (rowId: string, raw: string, previous: Record<string, unknown>): Promise<string | number> => {
      await client.query('savepoint ng398k21');
      try {
        const r = await client.query<{ n: number }>(`select public.expert_prereg_rollback($1, $2, $3::jsonb) as n`, [rowId, raw, JSON.stringify(previous)]);
        await client.query('release savepoint ng398k21');
        return Number(r.rows[0]?.n);
      } catch (e) {
        await client.query('rollback to savepoint ng398k21');
        return e instanceof Error ? e.message : String(e);
      }
    };
    const plusHours = (h: number) => new Date(Date.now() + h * 60 * 60 * 1000).toISOString();

    it('C9: an expired current link is not revived (restore 0, verify 0 for both links)', async (ctx) => {
      if (!ready) return ctx.skip(skipReason);
      await rolledBack(async () => {
        const pending = id();
        const oldRaw = token();
        await scope('public-intake');
        await insertPending(pending, oldRaw);
        const mine = token();
        expect(await reissue(pending, email(pending), mine), 're-issue (Prev = old link)').toBe(1);
        // Both links ended an hour ago.
        await setState(pending, `"verifyTokenExpiresAt" = now() at time zone 'utc' - interval '1 hour', "verifyTokenExpiresAtPrev" = now() at time zone 'utc' - interval '1 hour'`);
        expect(await rollback(pending, mine, true), 'C9 restore on an expired row').toBe(0);
        // The effect is measured before the call's own result, so a mutant fails on what it does (verify 1).
        const legacy = await legacyRollback(pending, mine, { verifyTokenHash: sha256(mine), verifyTokenExpiresAt: plusHours(24), ipHash: null });
        expect(await verify(mine), 'C9 verify(current token)').toBe(0);
        expect(await verify(oldRaw), 'C9 verify(old token)').toBe(0);
        expect((await link(pending))?.hash, 'row unchanged').toBe(sha256(mine));
        expect(legacy, 'C9 legacy jsonb call').toMatch(/does not exist/);
      });
    });

    it('C10: a restore never lengthens the link and works once (second restore 0)', async (ctx) => {
      if (!ready) return ctx.skip(skipReason);
      await rolledBack(async () => {
        const pending = id();
        const oldRaw = token();
        await scope('public-intake');
        // The old link has one hour left; the re-issued one a day.
        await insertPending(pending, oldRaw, `${NOW} + interval '1 hour'`);
        const oldExpires = (await link(pending))!.expires!;
        const mine = token();
        expect(await reissue(pending, email(pending), mine), 're-issue').toBe(1);
        const afterReissue = (await link(pending))!;
        expect(afterReissue).toMatchObject({ hashPrev: sha256(oldRaw), expiresPrev: oldExpires });
        expect(afterReissue.expires!.getTime()).toBeGreaterThan(oldExpires.getTime());

        expect(await rollback(pending, mine, true), 'C10 restore #1').toBe(1);
        const restored = (await link(pending))!;
        // The earlier of the two expiries: the old link keeps its hour, it does not get the re-issue's day.
        expect(restored).toMatchObject({ hash: sha256(oldRaw), expires: oldExpires, hashPrev: null, expiresPrev: null, ipHashPrev: null });
        expect(restored.count, 'K1: counter stays').toBe(afterReissue.count);
        expect(restored.last, 'K1: cooldown stays').toEqual(afterReissue.last);

        expect(await rollback(pending, mine, true), 'C10 restore #2 with the re-issued token').toBe(0);
        expect(await rollback(pending, oldRaw, true), 'C10 restore #2 with the restored token (Prev cleared)').toBe(0);
        const legacy = await legacyRollback(pending, oldRaw, { verifyTokenHash: sha256(oldRaw), verifyTokenExpiresAt: plusHours(24), ipHash: null });
        expect((await link(pending))?.expires, 'C10 expiry not lengthened').toEqual(oldExpires);
        expect(legacy, 'C10 legacy jsonb call').toMatch(/does not exist/);
      });
    });

    it('C11: with the cooldown active and the day quota full, a caller cannot get a token of its own choosing verified', async (ctx) => {
      if (!ready) return ctx.skip(skipReason);
      await rolledBack(async () => {
        const pending = id();
        const oldRaw = token();
        await scope('public-intake');
        await insertPending(pending, oldRaw);
        const mine = token();
        expect(await reissue(pending, email(pending), mine), 're-issue (Prev = old link)').toBe(1);
        // Cooldown active (last mail 1 min ago) and quota full (3 in an open window).
        await setState(
          pending,
          `"lastSubmittedAt" = now() at time zone 'utc' - interval '1 minute', "verifyMailCount" = 3, "verifyMailWindowStart" = now() at time zone 'utc' - interval '1 hour'`
        );
        expect(await reissue(pending, email(pending), token()), 'C11 gates: re-issue refused').toBe(0);

        const chosen = token();
        // The pre-K2-1 route: a caller-built hash in p_previous. Must not exist any more.
        const legacy = await legacyRollback(pending, mine, { verifyTokenHash: sha256(chosen), verifyTokenExpiresAt: plusHours(1), ipHash: null });
        expect(await verify(chosen), 'C11 verify(chosen token) after the legacy call').toBe(0);
        expect(legacy, 'C11 legacy jsonb call').toMatch(/does not exist/);
        // The current route restores the database's own former link, never the chosen one.
        expect(await rollback(pending, mine, true), 'C11 restore').toBe(1);
        expect((await link(pending))?.hash, 'C11 restored hash is the stored former link').toBe(sha256(oldRaw));
        expect(await verify(chosen), 'C11 verify(chosen token)').toBe(0);
        expect((await row(pending))?.status, 'C11 row still pending').toBe('pending');
      });
    });
  });

  it('(e) expert_prereg_reissue moves only the link columns of the pending row with this id AND e-mail', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    await rolledBack(async () => {
      const pending = id();
      await scope('public-intake');
      await insertPending(pending, token());
      const fresh = token();

      expect(await reissue(pending, 'someone-else@ng392.invalid', fresh), 'wrong e-mail').toBe(0);
      expect(await reissue(pending, `${pending}@ng392.invalid`, 'not-a-token'), 'malformed token').toBe(0);
      expect(await reissue(pending, `${pending}@ng392.invalid`, fresh), 'own id and e-mail').toBe(1);
      expect(await row(pending)).toMatchObject({ status: 'pending', verified: false, fullName: 'probe', verifyTokenHash: sha256(fresh), verifyMailCount: 1, ipHash: IP_HASH });

      // NG-398 K2-2: the cooldown is the database's: a second re-issue within five minutes is refused, and the row keeps its link.
      expect(await reissue(pending, `${pending}@ng392.invalid`, token()), 'within the 5-minute cooldown').toBe(0);
      expect((await row(pending))?.verifyTokenHash).toBe(sha256(fresh));

      expect(await verify(fresh)).toBe(1);
      expect(await reissue(pending, `${pending}@ng392.invalid`, token()), 'verified row').toBe(0);

      // NG-398 K2-b: p_expires comes from the application's clock. One minute of slack past 24 h is
      // accepted (an app clock a little ahead of the database), more is refused, a past expiry too.
      const skewed = id();
      await insertPending(skewed, token());
      const reissueUntil = async (expires: string): Promise<number> =>
        Number(
          (
            await client.query<{ n: number }>(`select public.expert_prereg_reissue($1, $2, $3, ${expires}, $4) as n`, [
              skewed,
              `${skewed}@ng392.invalid`,
              token(),
              IP_HASH,
            ])
          ).rows[0]?.n
        );
      expect(await reissueUntil(`${NOW} + interval '24 hours 2 minutes'`), '24 h + 2 min: beyond the slack').toBe(0);
      expect(await reissueUntil(`${NOW} - interval '1 second'`), 'already expired').toBe(0);
      expect(await reissueUntil(`${NOW} + interval '24 hours 30 seconds'`), '24 h + 30 s: app clock 30 s ahead').toBe(1);
    });
  });

  it('(e2, NG-398 K2-2) the day window and the counter are the database\'s: at the daily limit a re-issue is refused, a new window restarts at 1', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    await rolledBack(async () => {
      const pending = id();
      await scope('public-intake');
      await insertPending(pending, token());
      const email = `${pending}@ng392.invalid`;
      // The intake cannot UPDATE a pending row; FIXTURE_PURPOSE sets the state a day-long run would leave.
      const setState = async (sql: string) => {
        await scope(FIXTURE_PURPOSE);
        await client.query(`update "ExpertPreRegistration" set ${sql} where id = $1`, [pending]);
        await scope('public-intake');
      };

      // Ten minutes after the last link, the window open at 3 mails: the daily limit (3) refuses.
      await setState(`"lastSubmittedAt" = now() at time zone 'utc' - interval '10 minutes', "verifyMailCount" = 3, "verifyMailWindowStart" = now() at time zone 'utc' - interval '1 hour'`);
      expect(await reissue(pending, email, token()), 'at the daily limit').toBe(0);
      expect(await row(pending)).toMatchObject({ verifyMailCount: 3 });

      // The window is 24 h old: it has closed, so the count restarts at 1 whatever the stored count said.
      await setState(`"verifyMailWindowStart" = now() at time zone 'utc' - interval '25 hours'`);
      const fresh = token();
      expect(await reissue(pending, email, fresh), 'new window').toBe(1);
      expect(await row(pending)).toMatchObject({ verifyMailCount: 1, verifyTokenHash: sha256(fresh) });
    });
  });

  // KNOWN RESIDUAL (sec-gnd K1-1 on PR #468, accepted by the owner 2026-11-28). The application, not
  // the database, makes the token and sends the mail, so SQL run inside 'public-intake' can re-issue a
  // pending row whose id and e-mail it read with a token of its own, then verify (P3) or delete (P4)
  // that row. These two cases pin the residual at its current value (1): they are NOT the desired
  // behaviour. If the chain is ever narrowed (a value turns 0), this test goes red on purpose: update
  // the "Remaining risk" text in prisma/rls.sql, expert-prereg-token-writes.sql, docs/DATA_MODEL.md,
  // scripts/tenant-bypass-baseline.json and token-writes.ts together with it, then flip the expectation.
  it('(P3, known residual K1-1) reissue with the caller\'s own token, then verify: another person\'s pending row is verified', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    await rolledBack(async () => {
      const victim = id();
      await scope('public-intake');
      await insertPending(victim, token());
      // What the intake can read: id and e-mail of a pending row (the form's own lookup).
      const seen = (await client.query<{ id: string; email: string }>(`select id, email from "ExpertPreRegistration" where id = $1 and status = 'pending'`, [victim])).rows[0];
      expect(seen?.id).toBe(victim);
      const mine = token();
      expect(await reissue(victim, seen!.email, mine), 'reissue with the attacker\'s token (residual)').toBe(1);
      expect(await verify(mine), 'verify with the attacker\'s token (residual)').toBe(1);
      expect(await row(victim)).toMatchObject({ status: 'verified', verified: true, fullName: 'probe' });
    });
  });

  it('(P4, known residual K1-1) reissue with the caller\'s own token, then rollback(NULL): another person\'s pending row is deleted', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    await rolledBack(async () => {
      const victim = id();
      await scope('public-intake');
      await insertPending(victim, token());
      const seen = (await client.query<{ email: string }>(`select email from "ExpertPreRegistration" where id = $1`, [victim])).rows[0];
      const mine = token();
      expect(await reissue(victim, seen!.email, mine), 'reissue with the attacker\'s token (residual)').toBe(1);
      expect(await rollback(victim, mine), 'rollback(NULL) with the attacker\'s token (residual)').toBe(1);
      expect(await row(victim)).toBeUndefined();
    });
  });

  it('(P5, sec-gnd K2-1) outside a sealed public-intake scope the three functions touch nothing', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    await rolledBack(async () => {
      const pending = id();
      const raw = token();
      const email = `${pending}@ng392.invalid`;
      await scope('public-intake');
      await insertPending(pending, raw);
      const before = await row(pending);
      const all = async (label: string) => {
        expect(await reissue(pending, email, token()), `${label}: reissue`).toBe(0);
        expect(await verify(raw), `${label}: verify`).toBe(0);
        expect(await rollback(pending, raw), `${label}: rollback`).toBe(0);
      };

      // Another sealed purpose.
      await scope('platform-admin');
      await all('platform-admin');
      // The purpose forged after another purpose was entered: the seal no longer matches.
      await client.query(`select set_config('app.system_scope_purpose', 'public-intake', true)`);
      await all('forged purpose');
      // No scope at all (what a tenant session holds).
      await client.query(
        `select set_config('app.system_scope', '', true), set_config('app.system_scope_purpose', '', true), set_config('app.system_scope_token', '', true)`
      );
      await all('no scope');
      // The scope flag and purpose set by hand, without enter_system_scope's seal.
      await client.query(`select set_config('app.system_scope', 'on', true), set_config('app.system_scope_purpose', 'public-intake', true)`);
      await all('unsealed public-intake');

      // Positive control: the same calls inside a sealed public-intake scope reach the row.
      await scope('public-intake');
      expect(await row(pending)).toEqual(before);
      expect(await verify(raw), 'sealed public-intake: verify').toBe(1);
    });
  });

  it('(f, NG-407 K3-d) platform-admin and platform-aggregate read ExpertPreRegistration and write nothing; cross-tenant-job still does', async (ctx) => {
    // sec-gnd NG-398 K3-d: both purposes only read the table (admin.ts list, seats.ts count), yet a sealed
    // scope of either could UPDATE any column, DELETE and INSERT (measured 1 each before NG-407).
    if (!ready) return ctx.skip(skipReason);
    await rolledBack(async () => {
      const pending = id();
      await scope('public-intake');
      await insertPending(pending, token());
      const before = await row(pending);
      const verifiedInsert = (rowId: string): [string, unknown[]] => [
        `insert into "ExpertPreRegistration" (id, "fullName", email, province, "isFreelancer", "expertiseAreas", roles, programmes, languages,
                                              "kvkkAcceptedAt", "visibilityConsentAt", locale, status, "emailVerifiedAt")
         values ($1, 'probe', $1 || '@ng407.invalid', '34', false, '{}', '{}', '{}', '{}', now(), now(), 'tr', 'verified', now())`,
        [rowId],
      ];
      for (const purpose of ['platform-admin', 'platform-aggregate']) {
        await scope(purpose);
        expect((await client.query(`select 1 from "ExpertPreRegistration" where id = $1`, [pending])).rowCount, `${purpose}: SELECT`).toBe(1);
        expect(await affected(`update "ExpertPreRegistration" set status = 'disabled' where id = $1`, [pending]), `${purpose}: UPDATE status`).toBe(0);
        expect(await affected(`update "ExpertPreRegistration" set "verifyTokenHash" = $2 where id = $1`, [pending, sha256(token())]), `${purpose}: UPDATE link hash`).toBe(0);
        expect(
          await affected(`update "ExpertPreRegistration" set "verifyTokenHashPrev" = $2, "verifyTokenExpiresAtPrev" = now() + interval '30 days' where id = $1`, [pending, sha256(token())]),
          `${purpose}: UPDATE …Prev`
        ).toBe(0);
        expect(await affected(`delete from "ExpertPreRegistration" where id = $1`, [pending]), `${purpose}: DELETE`).toBe(0);
        await expect(affected(...verifiedInsert(id())), `${purpose}: INSERT`).rejects.toThrow(/row-level security/);
      }
      await scope('public-intake');
      expect(await row(pending), 'row unchanged').toEqual(before);
      // The writers keep their writes: the retention job updates and deletes, the form inserts.
      await scope('cross-tenant-job');
      expect(await affected(`update "ExpertPreRegistration" set status = 'disabled' where id = $1`, [pending]), 'cross-tenant-job: UPDATE').toBe(1);
      expect(await affected(`delete from "ExpertPreRegistration" where id = $1`, [pending]), 'cross-tenant-job: DELETE').toBe(1);
      await scope('public-intake');
      expect(await affected(`insert into "ExpertPreRegistration" (id, "fullName", email, province, "isFreelancer", "expertiseAreas", roles, programmes, languages, "kvkkAcceptedAt", "visibilityConsentAt", locale)
                              values ($1, 'probe', $1 || '@ng407.invalid', '34', false, '{}', '{}', '{}', '{}', now(), now(), 'tr')`, [id()]), 'public-intake: INSERT').toBe(1);
    });
  });

  describe('(h, NG-407 K3-b) the former link a re-issue keeps is cleared once the mail went out, and restorable only briefly', () => {
    // sec-gnd NG-398 K3-b: after a successful mail the …Prev columns stayed filled until verification, so the
    // holder of the current raw token could bring the former link back with a rollback at any time.
    const settle = async (rowId: string, raw: string): Promise<number> =>
      Number((await client.query<{ n: number }>(`select public.expert_prereg_settle($1, $2) as n`, [rowId, raw])).rows[0]?.n);
    const prev = async (rowId: string) =>
      (await client.query<{ hashPrev: string | null; expiresPrev: Date | null; ipHashPrev: string | null }>(
        `select "verifyTokenHashPrev" as "hashPrev", "verifyTokenExpiresAtPrev" as "expiresPrev", "ipHashPrev" from "ExpertPreRegistration" where id = $1`,
        [rowId]
      )).rows[0];
    const backdate = async (rowId: string, minutes: number) => {
      await scope(FIXTURE_PURPOSE);
      await client.query(`update "ExpertPreRegistration" set "lastSubmittedAt" = now() at time zone 'utc' - make_interval(mins => $2::int) where id = $1`, [rowId, minutes]);
      await scope('public-intake');
    };

    it('B1: settle after the mail clears the …Prev columns; a later restore touches nothing (was 1)', async (ctx) => {
      if (!ready) return ctx.skip(skipReason);
      await rolledBack(async () => {
        const pending = id();
        const oldRaw = token();
        await scope('public-intake');
        await insertPending(pending, oldRaw);
        const mine = token();
        expect(await reissue(pending, `${pending}@ng392.invalid`, mine), 're-issue').toBe(1);
        expect((await prev(pending))?.hashPrev, 'Prev = old link').toBe(sha256(oldRaw));
        expect(await settle(pending, token()), 'settle with a wrong token').toBe(0);
        expect(await settle(pending, sha256(mine)), 'settle with the stored hash as token').toBe(0);
        expect(await settle(pending, mine), 'settle with the current token').toBe(1);
        expect(await prev(pending)).toEqual({ hashPrev: null, expiresPrev: null, ipHashPrev: null });
        expect(await settle(pending, mine), 'second settle: nothing stored').toBe(0);
        expect(await rollback(pending, mine, true), 'restore after settle').toBe(0);
        expect(await verify(oldRaw), 'old link').toBe(0);
        expect((await row(pending))?.verifyTokenHash, 'current link kept').toBe(sha256(mine));
      });
    });

    it('B2: without settle (the process died), a restore works within 10 minutes of the re-issue and not after', async (ctx) => {
      if (!ready) return ctx.skip(skipReason);
      await rolledBack(async () => {
        const pending = id();
        const oldRaw = token();
        await scope('public-intake');
        await insertPending(pending, oldRaw);
        const mine = token();
        expect(await reissue(pending, `${pending}@ng392.invalid`, mine), 're-issue').toBe(1);
        await backdate(pending, 11);
        expect(await rollback(pending, mine, true), 'restore 11 minutes after the re-issue').toBe(0);
        expect((await row(pending))?.verifyTokenHash, 'current link kept').toBe(sha256(mine));
        // Positive control: the same restore 9 minutes after the re-issue (a failed mail) still works.
        await backdate(pending, 9);
        expect(await rollback(pending, mine, true), 'restore 9 minutes after the re-issue').toBe(1);
        expect((await row(pending))?.verifyTokenHash, 'old link back').toBe(sha256(oldRaw));
      });
    });

    it('B3: settle outside a sealed public-intake scope touches nothing', async (ctx) => {
      if (!ready) return ctx.skip(skipReason);
      await rolledBack(async () => {
        const pending = id();
        await scope('public-intake');
        await insertPending(pending, token());
        const mine = token();
        expect(await reissue(pending, `${pending}@ng392.invalid`, mine), 're-issue').toBe(1);
        for (const purpose of ['platform-admin', 'cross-tenant-job']) {
          await scope(purpose);
          expect(await settle(pending, mine), `${purpose}: settle`).toBe(0);
        }
        await client.query(`select set_config('app.system_scope_purpose', 'public-intake', true)`);
        expect(await settle(pending, mine), 'forged purpose: settle').toBe(0);
        await scope('public-intake');
        expect((await prev(pending))?.hashPrev, 'Prev still stored').not.toBeNull();
      });
    });
  });

  it('(g) the four functions are SECURITY DEFINER with a fixed search_path; PUBLIC may not call them', async (ctx) => {
    if (!ready) return ctx.skip(skipReason);
    const facts = await client.query<{ fn: string; definer: boolean; config: string[] | null; pub: boolean; me: boolean }>(
      `select p.oid::regprocedure::text as fn, p.prosecdef as definer, p.proconfig as config,
              exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where a.grantee = 0 and a.privilege_type = 'EXECUTE') as pub,
              has_function_privilege(current_user, p.oid, 'EXECUTE') as me
         from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.proname in ('expert_prereg_verify', 'expert_prereg_reissue', 'expert_prereg_rollback', 'expert_prereg_settle')
        order by 1`
    );
    // NG-398: no caller clock and no caller counters in any signature (K2-2, K3-1): the only overloads are these.
    expect(facts.rows.map((r) => r.fn)).toEqual([
      'expert_prereg_reissue(text,text,text,timestamp without time zone,text)',
      'expert_prereg_rollback(text,text,boolean)',
      'expert_prereg_settle(text,text)',
      'expert_prereg_verify(text,integer)',
    ]);
    for (const r of facts.rows) {
      expect(r, r.fn).toMatchObject({ definer: true, pub: false, me: true });
      expect((r.config ?? []).some((c) => c.startsWith('search_path=')), r.fn).toBe(true);
    }
  });
});
