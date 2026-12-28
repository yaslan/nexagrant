/**
 * The list of tenant-scoped Prisma models, derived from prisma/schema.prisma.
 *
 * Shared by the two RLS gates so they can never disagree about what "covered"
 * means: scripts/check-rls.ts (does prisma/rls.sql *declare* a policy for each
 * model?) and scripts/check-rls-live.ts (does the *database* actually have one?).
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * System-wide tables: no tenantId, no policy expected.
 *
 * Membership here is an exemption from both gates, so it is only ever correct
 * for a table that holds no tenant data at all. `ClaimEvidenceLink` sat in this
 * set until TASK-MTU6HUB8FUHMG B-1 while joining one tenant's Claim to that
 * tenant's Evidence. It had no RLS at all, and both gates were programmed to
 * look away, so the gate could never go red for it. (`EvidenceReminder` was in
 * the same position and was dropped outright by TASK-MUXVOWBNIIQKD.)
 *
 * A table belongs here because it has no tenant, never because adding it makes
 * the gate quiet. `rls-coverage.test.ts` asserts no member carries a tenantId.
 */
export const SYSTEM_WIDE: ReadonlySet<string> = new Set([
  'Tenant', 'User', 'Account', 'Session', 'VerificationToken',
  'ModuleCatalog', 'Plan', 'AddOnCatalog',
  'Call', 'Topic', 'TopicStat', 'RawFetch',
  // NG-47: the public documents of a topic (call text, work programme, FAQ). Shared like Topic;
  // written only by the platform. See prisma/migrations/add-call-document-and-ai-summary.sql.
  'CallDocument',
  'CordisProject', 'CordisOrganization', 'CordisParticipation',
  'CordisProjectTopic', 'CordisProjectSciVoc', 'CordisImportRun',
  'CordisPartnerProfile', 'CordisCoParticipation',
  'SystemAlert',
  // TASK-MULR765AR5G0C: a contact request from an anonymous visitor of the
  // readiness scorecard. No account, hence no tenant. NG-175 (SEC NG-170 O-1): RLS on
  // with system_scope only (SYSTEM_SCOPE_POLICY), like ExpertPreRegistration.
  // See prisma/migrations/add-public-lead.sql and public-lead-rls.sql.
  'PublicLead',
  // TASK-MVBIXPP33UK1B: a public expert pre-registration. No account, hence no
  // tenant; read and written by the expert-prereg server code and the
  // platform-admin export only. See prisma/migrations/add-expert-pre-registration.sql.
  'ExpertPreRegistration',
  // TASK-MVBLYRLP9ID93 (FO-26): the submission counter of the same pre-registration; no
  // tenant. RLS on with system_scope only, like ExpertPreRegistration (SYSTEM_SCOPE_POLICY).
  'ExpertPreRegAttempt',
  // FO-50 (K-568932 = A): the founder-number counter of the expert pre-registration,
  // one row, no personal data. Same standing and policy as ExpertPreRegistration.
  // See prisma/migrations/add-expert-founder-counter.sql.
  'ExpertFounderCounter',
  // AKTAR-MURBCJ0A-1: a post on the public blog. Platform content shown to
  // anonymous visitors, owned by no tenant; written only by /admin/blog behind
  // requirePlatformAdmin(). See prisma/migrations/add-blog-post.sql.
  'BlogPost',
  // TASK-MUWDA86A7U4LK: the programme catalogue (HE, DEP, EUREKA, …) behind
  // Call. No tenantId, never was; it simply was never listed. Listed now so the
  // policy-less set below — and the DISABLE loop in prisma/rls.sql derived from
  // it — covers every table Supabase's ensure_rls trigger would lock.
  'Programme',
  // FO-58 (TASK-MVCH1YZXDOED): Funding & Tenders Portal partner-search data,
  // global reference data like CORDIS. No person rows, no tenant. The tenant's
  // own Discover counter (PartnerSearchQuotaUsage) is tenant-scoped, not here.
  // See prisma/migrations/add-partner-search.sql.
  'PartnerSearchAnnouncement', 'PartnerProfileSnapshot', 'PartnerSearchIngestionRun',
  'UnmatchedOrganization', 'PartnerSearchTopicStat',
  // FO-60 (TASK-MVCH2J271U5VY): the partner-search ingestion flag. See add-platform-setting.sql.
  'PlatformSetting',
  // FO-389: the daily shared budget of unsolicited PIC lookups. A count per UTC day, no tenant data.
  // See prisma/migrations/add-pic-lookup-budget.sql.
  'PicLookupBudget',
  // NG-543: shared request windows (the opt-out lift POST). A SHA-256 of a bucket name, a time and a
  // count; no tenant, no person. See prisma/migrations/add-rate-limit-window.sql.
  'RateLimitWindow',
  // NG-167: province -> consultancy tenant map for readiness leads. Platform data managed by the platform
  // admin; its tenantId is a TARGET, not an owner. RLS on with system_scope only (SYSTEM_SCOPE_POLICY).
  'ProvinceLeadRoute',
  // NG-635: development agencies (26) and their provinces (81). Platform data managed by the
  // platform admin; no tenant. RLS on with system_scope only. See prisma/migrations/add-regional-programs.sql.
  'RegionalProgram', 'RegionalProgramProvince',
  // NG-9: one row per saved cookie choice of an anonymous visitor (random visitor id, no
  // account, no tenant). RLS on with system_scope only (SYSTEM_SCOPE_POLICY).
  // See prisma/migrations/add-cookie-consent-record.sql.
  'CookieConsentRecord',
  // NG-54 (lawyer Q6): the platform-wide "do not write to me" list, an HMAC of the address and
  // nothing else. No tenant: a block binds every tenant. RLS on with system_scope only
  // (SYSTEM_SCOPE_POLICY). See prisma/migrations/add-first-contact-rules.sql.
  'ContactBlock',
]);

/**
 * SYSTEM_WIDE (or tenant-less) tables that DO carry policies: the read-only
 * platform block in prisma/rls.sql (platform_read + platform_no_*). Their RLS is
 * on on purpose. tests/rls-coverage.test.ts pins this set to that block.
 */
export const PLATFORM_POLICY: ReadonlySet<string> = new Set([
  'Plan', 'PlanVersion', 'PlanFeature',
  // FO-186: M17's assessment grids (Annex 7 as data). Reference rows written by
  // prisma/seed-interreg-rubrics.ts as owner; the app role only reads them.
  'InterregRubric', 'InterregRubricCriterion',
  // NG-57: the NexaGrant plan catalogue (prisma/migrations/add-nexagrant-plan-catalog.sql).
  'NgPlan', 'NgPlanFeature', 'NgPlanPrice', 'NgTrialPolicy',
]);

/**
 * SYSTEM_WIDE tables whose RLS is ON with one policy: `system_scope` alone, no
 * tenant policy and no platform_read. Personal data with no tenant (FO-45,
 * K-562266 = A). Reachable only through withSystemScope(). tests/rls-coverage.test.ts
 * pins this set to the block in prisma/rls.sql.
 */
export const SYSTEM_SCOPE_POLICY: ReadonlySet<string> = new Set(['ContactBlock', 'CookieConsentRecord', 'ExpertFounderCounter', 'ExpertPreRegistration', 'ExpertPreRegAttempt', 'ProvinceLeadRoute', 'PublicLead', 'RegionalProgram', 'RegionalProgramProvince']);

/**
 * NG-243 (NG-9 review Ö-1): the SYSTEM_SCOPE_POLICY tables an anonymous visitor writes. For the
 * intake purposes ('public-intake', 'cookie-consent') they are append-only: prisma/rls.sql adds
 * the RESTRICTIVE policies in INTAKE_APPEND_ONLY_POLICIES to each, next to system_scope, so an
 * UPDATE or DELETE under those purposes touches 0 rows (one narrow exception: ExpertPreRegAttempt
 * rows older than 24 hours, see rls.sql). NG-392: ExpertPreRegistration has none; its pending row is
 * written through token-bound SECURITY DEFINER functions (expert-prereg-token-writes.sql).
 * scripts/check-rls-live.ts allows exactly these names on exactly these tables and compares them
 * with rls.sql; tests/rls-coverage.test.ts pins this set to rls.sql's block and its migration.
 */
export const INTAKE_APPEND_ONLY: ReadonlySet<string> = new Set(['CookieConsentRecord', 'ExpertPreRegAttempt', 'ExpertPreRegistration', 'PublicLead']);

/** The RESTRICTIVE policies each INTAKE_APPEND_ONLY table carries, with the one command each covers. */
export const INTAKE_APPEND_ONLY_POLICIES: ReadonlyArray<{ policy: string; cmd: 'UPDATE' | 'DELETE' }> = [
  { policy: 'intake_no_update', cmd: 'UPDATE' },
  { policy: 'intake_no_delete', cmd: 'DELETE' },
];

/**
 * NG-407 (sec-gnd NG-398 K3-d): the SYSTEM_SCOPE_POLICY tables whose read-only purposes may not write.
 * ExpertPreRegistration is opened to 'platform-admin' and 'platform-aggregate' only to be read (the
 * /admin list, the founder seat count); prisma/rls.sql adds the RESTRICTIVE policies in
 * READ_ONLY_PURPOSE_POLICIES so an INSERT under those purposes is refused and an UPDATE or DELETE
 * touches 0 rows. scripts/check-rls-live.ts allows exactly these names on exactly these tables and
 * measures the writes; tests/rls-coverage.test.ts pins the set to rls.sql's block and its migration.
 */
export const READ_ONLY_PURPOSE_TABLES: ReadonlySet<string> = new Set(['ExpertPreRegistration']);

/** The purposes READ_ONLY_PURPOSE_POLICIES shut for writing. */
export const READ_ONLY_PURPOSES: ReadonlyArray<string> = ['platform-admin', 'platform-aggregate'];

/** The RESTRICTIVE policies each READ_ONLY_PURPOSE_TABLES table carries, with the one command each covers. */
export const READ_ONLY_PURPOSE_POLICIES: ReadonlyArray<{ policy: string; cmd: 'INSERT' | 'UPDATE' | 'DELETE' }> = [
  { policy: 'read_only_no_insert', cmd: 'INSERT' },
  { policy: 'read_only_no_update', cmd: 'UPDATE' },
  { policy: 'read_only_no_delete', cmd: 'DELETE' },
];

/**
 * Tables designed with no RLS at all: SYSTEM_WIDE minus PLATFORM_POLICY and SYSTEM_SCOPE_POLICY.
 *
 * TASK-MUWDA86A7U4LK: the live Supabase project has an `ensure_rls` event
 * trigger (ddl_command_end → public.rls_auto_enable(), owned by the platform,
 * not by us) that runs ENABLE ROW LEVEL SECURITY on every table created in
 * `public`. On one of these tables that means RLS on with zero policies — deny
 * all for fabrika_app: 0 rows read, every INSERT refused. BlogPost was in that
 * state on live (06.10.2026, TASK-MUTP1R1C13GE3). So each of them is DISABLEd
 * explicitly: in the migration that creates it (CHECK 4c,
 * scripts/rls-migrations.ts) and again by the loop in prisma/rls.sql, whose
 * list tests/rls-coverage.test.ts pins to this function.
 */
export function policylessSystemWide(): string[] {
  return [...SYSTEM_WIDE].filter((t) => !PLATFORM_POLICY.has(t) && !SYSTEM_SCOPE_POLICY.has(t)).sort();
}

/**
 * Nullable tenantId where NULL means "shared with every tenant": covered by the
 * tenant_or_shared policy, not tenant_isolation.
 *
 * `AuditEvent` is NOT here, although its tenantId is `String?`. It sat here from
 * TASK-MTU6HUB8FUHMG C-2 until TASK-MULUJ8O4JH1PF, and the shared policy made
 * its NULL rows — platform plan events and tenant-less KVKK/GDPR erasure
 * records, which belong to NO tenant — readable and writable by every tenant.
 * It is strict now; its NULL rows go through withSystemScope. A table belongs
 * here only if its NULL rows are meant to be public to all tenants.
 */
export const NULLABLE_TENANT: ReadonlySet<string> = new Set([
  'Document', 'Chunk', 'ConceptTemplate',
]);

export function tenantScopedModels(): string[] {
  const schema = readFileSync(resolve(process.cwd(), 'prisma/schema.prisma'), 'utf8');
  const modelRegex = /model\s+([A-Za-z0-9_]+)\s*\{([\s\S]*?)^}/gm;
  const models: string[] = [];

  let match: RegExpExecArray | null;
  while ((match = modelRegex.exec(schema)) !== null) {
    const name = match[1];
    const body = match[2];
    if (!name || !body) continue;
    if (!/^\s*tenantId\s+String/m.test(body)) continue;
    if (SYSTEM_WIDE.has(name) || NULLABLE_TENANT.has(name)) continue;
    models.push(name);
  }
  return models.sort();
}
