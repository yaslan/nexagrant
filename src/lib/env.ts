import { z } from 'zod';
import { assertTaxIdKeyIsNotFixture } from '@/lib/billing/tax-id-crypto';

/**
 * Optional URL setting. A variable that is present but blank
 * (`NEXT_PUBLIC_POSTHOG_HOST=`) is treated as unset: an unused endpoint must not
 * throw at import time and take down every route that reads config.
 */
const optionalUrl = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z.string().url().optional()
);

/** A present-but-blank variable (`SMTP_HOST=`) counts as unset. */
function blankToUndefined<T extends z.ZodTypeAny>(schema: T) {
  return z.preprocess((value) => (typeof value === 'string' && value.trim() === '' ? undefined : value), schema);
}

/**
 * True only when a UTC ISO timestamp names a real calendar instant. `Date.parse` rolls an
 * impossible day over (`2026-02-31T00:00:00Z` becomes 3 March), so the parsed instant's fields are
 * compared with the written ones: any rollover or out-of-range field makes them differ.
 */
export function isRealUtcTimestamp(value: string): boolean {
  const written = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?/.exec(value);
  const ms = Date.parse(value);
  if (!written || Number.isNaN(ms)) return false;
  const at = new Date(ms);
  const second = written[6] === undefined ? 0 : Number(written[6]); // seconds are optional (`09:00Z`)
  return (
    at.getUTCFullYear() === Number(written[1]) &&
    at.getUTCMonth() + 1 === Number(written[2]) &&
    at.getUTCDate() === Number(written[3]) &&
    at.getUTCHours() === Number(written[4]) &&
    at.getUTCMinutes() === Number(written[5]) &&
    at.getUTCSeconds() === second
  );
}

/**
 * NG-502 Ö-3: in production the opt-out key must be set on its own. Falling back to AUTH_SECRET
 * means a session-key rotation silently makes every opt-out already recorded or mailed unreachable,
 * so the fallback exists for development and tests only. `next build` (NEXT_PHASE set to
 * phase-production-build) collects page data with NODE_ENV=production before any runtime secret is
 * present; the check runs when the server or worker starts, which is where a missing key must stop.
 */
export function emailOptOutSecretMissing(source: {
  NODE_ENV?: string;
  EMAIL_OPTOUT_SECRET?: string;
  NEXT_PHASE?: string;
}): boolean {
  if (source.NODE_ENV !== 'production') return false;
  if (source.NEXT_PHASE === 'phase-production-build') return false;
  return !source.EMAIL_OPTOUT_SECRET?.trim();
}

// Exported for tests/env.opt-out-secret.test.ts (NG-502 F-2): the schema itself is what must refuse.
export const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  DATABASE_URL: optionalUrl,
  /**
   * ADR-0013 (K-591685 = A): the second pool for sealed system scopes (withSystemScope). It must
   * log in as `fabrika_system` (prisma/rls-system-role.sql); the pool refuses any other user, so
   * the app role can never be pointed here by mistake. Unset = withSystemScope fails closed.
   */
  DATABASE_URL_SYSTEM: optionalUrl,
  /**
   * NG-496 (avukat Q4, 08.12.2026): days a soft-hidden LeadContact (`deletedAt` set) is kept
   * before the nightly purge deletes it for good, with its ContactLog rows. Counted from
   * `deletedAt`. Unset or blank: 180 (six months). Whole days, 1..3650.
   */
  LEAD_CONTACT_PURGE_DAYS: blankToUndefined(
    z
      .string()
      .regex(/^[1-9][0-9]{0,3}$/, 'LEAD_CONTACT_PURGE_DAYS must be a positive whole number of days')
      // Same bound as leadContactRetentionDays(): a bad value fails at start-up, not every night.
      .refine((value) => Number(value) <= 3650, 'LEAD_CONTACT_PURGE_DAYS must be at most 3650 (ten years)')
      .default('180')
  ),
  /**
   * Password-less e-mail and demo-seat sign-in (src/lib/demo-login.ts). Only the
   * literal `true` turns it on; unset or blank is off. Anything else is rejected
   * at boot, so a typo such as `ture` or `1` cannot leave an operator believing
   * it is off while guessing what "on" means. With NODE_ENV=production the server
   * refuses to start while it is `true` (TASK-MULSCEK4JHK8X).
   */
  DEMO_LOGIN_ENABLED: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    z.enum(['true', 'false']).optional()
  ),
  /**
   * Whether `pnpm db:seed` also writes the demo tenant, its users and its
   * opportunities (FO-251, {@link seedDemoDecision}). Reference data (plans,
   * module catalogue, programmes, templates, rubrics) is written either way.
   * Unset or blank: on only when NODE_ENV is explicitly `development` or
   * `test`; off with NODE_ENV=production and off when NODE_ENV is not set.
   */
  SEED_DEMO: blankToUndefined(z.enum(['true', 'false']).optional()),
  NEXT_PUBLIC_POSTHOG_KEY: z.string().optional(),
  NEXT_PUBLIC_POSTHOG_HOST: optionalUrl,
  /**
   * CORDIS's own project-list widget on the landing page (FO-169,
   * src/components/CordisProjectsSection.tsx). The key ends up in the page as the
   * loader's `data-apikey`, so it is public by nature — but it is still the
   * owner's key and lives only in the environment. Unset or blank: the section
   * shows a plain link to the same CORDIS search instead of the widget.
   */
  NEXT_PUBLIC_CORDIS_WIDGET_KEY: blankToUndefined(z.string().optional()),
  /**
   * Scheduled jobs (graphile-worker, `pnpm jobs:worker`, ADR-0008).
   *
   * JOBS_CRON_ENABLED decides whether this worker schedules the crontab. It
   * must be set to `true` or `false` explicitly when NODE_ENV=production: the
   * switch from the old hosted scheduler is only safe once that one has stopped
   * firing, and a default would let a new worker and the old scheduler run the
   * same tick (ADR-0008 Ö-2, {@link jobsCronEnabled}). Outside production
   * unset means on. `false` still runs jobs added by hand.
   * JOBS_DATABASE_URL is the connection the worker uses for its own
   * `graphile_worker` schema (it creates and migrates it on start); unset =
   * DATABASE_URL. Job bodies always use DATABASE_URL through src/lib/db.ts.
   * JOBS_CONCURRENCY: jobs one worker process runs at once (default 2).
   */
  JOBS_CRON_ENABLED: blankToUndefined(z.enum(['true', 'false']).optional()),
  JOBS_DATABASE_URL: optionalUrl,
  JOBS_CONCURRENCY: blankToUndefined(
    z.string().regex(/^[1-9][0-9]*$/, 'JOBS_CONCURRENCY must be a positive integer').default('2')
  ),
  /**
   * Virus scan of uploaded evidence (NG-239, src/lib/clamav.ts). clamd's TCP
   * INSTREAM endpoint; it runs next to the app (docker-compose service
   * `clamav`, K-584192 = C). CLAMD_HOST unset or blank = no scanner: every scan
   * ends ERROR and no evidence file downloads (fail closed), it is never taken
   * as clean. INSTREAM has no authentication and no encryption, so the host
   * must be loopback or a private network, never the open internet.
   * CLAMD_PORT default 3310; CLAMD_TIMEOUT_MS one scan's whole budget
   * (connect + send + verdict), default 60000.
   */
  CLAMD_HOST: blankToUndefined(z.string().optional()),
  CLAMD_PORT: blankToUndefined(z.string().regex(/^\d{1,5}$/, 'CLAMD_PORT must be a port number').default('3310')),
  CLAMD_TIMEOUT_MS: blankToUndefined(
    z.string().regex(/^[1-9][0-9]*$/, 'CLAMD_TIMEOUT_MS must be a positive integer').default('60000')
  ),
  /**
   * Outgoing mail over our own SMTP server (src/lib/email/mailer.ts,
   * TASK-MUMLF57HOYFSB). SMTP_HOST unset or blank = no mail is sent; every
   * caller reports that (and in production writes a SystemAlert) instead of
   * counting the mail as sent. SMTP_SECURE unset = implicit TLS only on 465,
   * STARTTLS otherwise. SMTP_PASS is a credential — env only, never logged.
   * SMTP_FROM unset = `${PRODUCT_NAME} <NEXT_PUBLIC_SMTP_FROM_ADDRESS>`.
   */
  SMTP_HOST: blankToUndefined(z.string().optional()),
  // A string like every other entry (scripts treat `env` as a string record);
  // src/lib/email/mailer.ts turns it into a number.
  SMTP_PORT: blankToUndefined(z.string().regex(/^\d{1,5}$/, 'SMTP_PORT must be a port number').optional()),
  SMTP_SECURE: blankToUndefined(z.enum(['true', 'false']).optional()),
  SMTP_USER: blankToUndefined(z.string().optional()),
  SMTP_PASS: blankToUndefined(z.string().optional()),
  SMTP_FROM: blankToUndefined(z.string().optional()),
  /**
   * Key for the IP hash of the public expert pre-registration (TASK-MVBIXPP33UK1B,
   * src/lib/expert-prereg/server/). The per-IP limit stores HMAC(IP) under this
   * key, never the address. Unset = no IP is stored and the per-IP limit does not
   * apply; the route logs that once. Set it to a random string of 32+ characters.
   */
  EXPERT_PREREG_IP_SALT: blankToUndefined(z.string().min(32).optional()),
  /**
   * FO-396. The EU participant register's organisation-profile address (src/lib/pic-registry.ts).
   * Unset with NODE_ENV=production = the production address; unset anywhere else = no call at all
   * (fail-closed, the answer is UNKNOWN). Only `ec.europa.eu` is called, unless the test flag below
   * is on.
   */
  PIC_REGISTRY_URL: optionalUrl,
  /** FO-396. Test-only: lets the register check reach 127.0.0.1 / localhost (a local stub). Unset = off. */
  PIC_REGISTRY_ALLOW_LOCAL: blankToUndefined(z.enum(['true', 'false']).optional()),
  /** FO-396. Switches the register check off entirely (the e2e web server). Unset = off. */
  PIC_REGISTRY_OFF: blankToUndefined(z.enum(['true', 'false']).optional()),
  /**
   * NG-209. Test-only: on the e2e web server the M18 LLM calls are answered by the fake provider in
   * src/lib/llm.ts (no key, no network, no model; every other module's calls are untouched) and the
   * M18 website reader reads an in-process fake site. Only the literal `true` turns it on; unset = off. Default-deny: it works only in a
   * non-production build with NODE_ENV explicitly `development` or `test`; any other server
   * (NODE_ENV unset included) refuses to start with it (`assertFakeAiAllowed`, src/instrumentation.ts).
   */
  E2E_FAKE_AI: blankToUndefined(z.enum(['true', 'false']).optional()),
  /**
   * Signs the opt-out link of a first message (NG-42, src/lib/email/opt-out.ts).
   * The links do not expire and sit in mail already delivered, so this key must
   * NEVER rotate: changing it breaks every one of them. Unset or blank = AUTH_SECRET,
   * and then rotating AUTH_SECRET breaks them. 32+ random characters; not AUTH_SECRET.
   */
  EMAIL_OPTOUT_SECRET: blankToUndefined(z.string().min(32).optional()),
  /**
   * NG-54 (lawyer Q5/Q6, 2026-12-08): the HMAC key of a first-message recipient's address, as
   * stored in `ContactBlock` and `FirstContact` (src/lib/email/first-contact.ts). The block list
   * has no expiry, so this key must NEVER rotate: a new key makes every recorded block and every
   * cooldown unreachable. No fallback to AUTH_SECRET on purpose (rotating the session key would
   * silently lift every block). Unset = no first message can be checked, so none may go out
   * (claimFirstContact answers `not-configured`). 32+ random characters; not AUTH_SECRET.
   */
  CONTACT_SUBJECT_HASH_KEY: blankToUndefined(z.string().min(32).optional()),
  WORKER_URL: z.string().optional(),
  WORKER_TOKEN: z.string().optional(),
  /** Where the weekly beta feedback digest goes. Unset = digest computes but does not send. */
  FEEDBACK_DIGEST_TO: z.string().email().optional(),
  /**
   * Where the hourly `alerts-ops-digest` mail (new `error` SystemAlerts) goes
   * (FO-246). Unset or blank = the job skips and says so once; nothing is mailed.
   */
  ALERTS_OPS_EMAIL: blankToUndefined(z.string().email().optional()),
  /**
   * NG-594. The platform superadmin that `scripts/create-superadmin.ts` creates or promotes. No
   * default and no address in the code: the script stops with a clear error while either is unset
   * (src/lib/superadmin-identity.ts). Read through {@link readSuperadminIdentity}.
   */
  SUPERADMIN_EMAIL: blankToUndefined(z.string().email().optional()),
  SUPERADMIN_NAME: blankToUndefined(z.string().trim().min(1).max(120).optional()),
  /**
   * NG-179. Publication gate for the separate "transfer to the province's consultancy" box on the
   * readiness result form. Off (unset/blank/false) = the box never reaches the page and the server
   * never writes a transfer consent. Turn on only after the lawyer's written approval of
   * docs/legal/drafts/transfer-consent-v1.md (patron decision, 14.11.2026). Read via {@link leadTransferConsentEnabled}.
   */
  LEAD_TRANSFER_CONSENT_ENABLED: blankToUndefined(z.enum(['true', 'false']).optional()),
  /**
   * NG-250: refuse an invitation past the NexaGrant plan's seat limit. Unset/blank/false = off
   * (seats are counted and shown, not enforced) until the seat counts per plan are approved.
   * Read via `ngSeatEnforcementOn` (src/lib/billing/nexagrant/usage.ts).
   */
  NG_SEAT_LIMIT_ENFORCED: blankToUndefined(z.enum(['true', 'false']).optional()),
  /**
   * NG-53 (spec §6). Automatic sending of the seat invitation follow-ups (day 1/5/10/14). Off
   * (unset/blank/false) = the `m8-outreach-steps` job only drafts; no e-mail leaves the server.
   * Turn on only after the lawyer's approval (spec §6). Read via {@link outreachAutoSendEnabled}.
   */
  OUTREACH_AUTO_SEND_ENABLED: blankToUndefined(z.enum(['true', 'false']).optional()),
  /**
   * NG-531: only invited people can open a NEW account; existing users sign in as before.
   * Agency invite codes are closed too (owner decision 10.12: "ajans kodu da kapalı").
   * Unset/blank/false = off. Read via {@link signupInviteOnly}.
   */
  SIGNUP_INVITE_ONLY: blankToUndefined(z.enum(['true', 'false']).optional()),
  NEXT_PUBLIC_APP_URL: z.string().optional(),
  /** NextAuth.js standard for proxy environments (e.g., Passenger). Provides the public origin when req.url is rewritten to localhost. */
  AUTH_URL: z.string().optional(),
  /**
   * The session-signing key (NextAuth; NEXTAUTH_SECRET is the older name). Startup
   * refuses to run without a strong one (src/lib/auth-secret.ts); read it here
   * with {@link authSecret}.
   */
  AUTH_SECRET: blankToUndefined(z.string().optional()),
  NEXTAUTH_SECRET: blankToUndefined(z.string().optional()),
  /**
   * NG-518. The session-signing key AUTH_SECRET replaced, kept only while sessions signed with it
   * are still live: during a rotation it is still accepted for DECODING (never for signing).
   * Same length rule as AUTH_SECRET's startup check. Unset/blank = no rotation window. Read via
   * {@link authSessionSecret}; remove it once the old sessions have expired.
   */
  AUTH_SECRET_PREVIOUS: blankToUndefined(z.string().min(32).optional()),
  STRIPE_SECRET_KEY: z.string().optional(),
  STRIPE_WEBHOOK_SECRET: z.string().optional(),
  STRIPE_PUBLISHABLE_KEY: z.string().optional(),
  /**
   * iyzico (TRY billing, BILLING.md §4). Unset = the iyzico payment flow is
   * disabled and its webhook route refuses every delivery; it never falls back
   * to a demo key, because a demo key cannot verify a real notification
   * signature and an unverified notification must not reach the database.
   */
  IYZICO_API_KEY: z.string().optional(),
  IYZICO_SECRET_KEY: z.string().optional(),
  /** Defaults to the sandbox host; set to https://api.iyzipay.com only for live. */
  IYZICO_BASE_URL: optionalUrl,
  /**
   * Which early-bird discount tier billing runs under — a code from
   * `DISCOUNT_TIERS` in src/lib/billing/catalog.ts, or `NONE` for list price.
   * Unset = the advertised default tier. The discount rate is a server setting;
   * it is never taken from the browser.
   */
  BILLING_ACTIVE_TIER: z.string().optional(),
  /**
   * Email address used for outgoing mail (invitations, system notifications).
   * Defaults to info@nexagrant.com (patron, 30.10.2026, FO-233; was info@fonbridge.com,
   * decision 29.09.2026, TASK-MUN2PKA5AG2IV); can be overridden per environment.
   */
  NEXT_PUBLIC_SMTP_FROM_ADDRESS: z.string().default('info@nexagrant.com'),
  /**
   * Who FonBridge is on an invoice it issues: the seller's own fiscal identity.
   *
   * Every one of these is optional and has no default, deliberately. A supplier
   * VKN and tax office are facts about a registered company, not something an
   * application may pick: the route that exports an invoice
   * (`src/app/api/billing/invoices/[id]/export`) refuses to produce a document
   * while any of them is unset rather than printing a plausible-looking number.
   * They shipped hard-coded once — VKN 3810459281, "Maslak Vergi Dairesi" — on a
   * document that claimed a fiscal seal (TASK-MTRD9QBJ2G32E).
   *
   * INVOICE_SUPPLIER_EMAIL is genuinely optional: UBL-TR does not require it.
   */
  INVOICE_SUPPLIER_NAME: z.string().optional(),
  INVOICE_SUPPLIER_VKN: z.string().optional(),
  INVOICE_SUPPLIER_TAX_OFFICE: z.string().optional(),
  INVOICE_SUPPLIER_ADDRESS: z.string().optional(),
  INVOICE_SUPPLIER_CITY: z.string().optional(),
  INVOICE_SUPPLIER_COUNTRY: z.string().optional(),
  INVOICE_SUPPLIER_EMAIL: z.string().optional(),
  /**
   * The GİB e-invoice integrator (özel entegratör) FonBridge files through.
   *
   * Optional, like everything else here, and for the same reason: an
   * unconfigured integration must leave billing working rather than take the
   * process down at import time. `src/lib/efatura-integrator.ts` reports which
   * of them are missing and files nothing until all four are set — it never
   * invents a credential and never reports a document as filed.
   *
   * EFATURA_INTEGRATOR_TEST_MODE defaults to the vendor's test environment;
   * only the literal string `false` points a filing at production.
   */
  EFATURA_INTEGRATOR_PROVIDER: z.string().optional(),
  EFATURA_INTEGRATOR_BASE_URL: optionalUrl,
  EFATURA_INTEGRATOR_USERNAME: z.string().optional(),
  EFATURA_INTEGRATOR_PASSWORD: z.string().optional(),
  EFATURA_INTEGRATOR_TEST_MODE: z.string().optional(),
  /**
   * LLM provider credentials. Both optional and without a default: an
   * unconfigured provider must leave the app importable rather than throw at
   * module load. The call sites decide what "unset" means, and for the RAG path
   * (`src/lib/rag.ts`) it means refusing: it used to fall back to a
   * deterministic mock embedding, which wrote meaningless vectors into the real
   * `Chunk` table (TASK-MTUH5L8MJ6S8E). No placeholder key ever ships to a real
   * endpoint either: `sk-mock-key-for-testing` used to be handed to the OpenAI
   * SDK, which turned a missing credential into a 401 at request time instead
   * of a clear configuration error (TASK-MTSWVADF7RQ1B).
   */
  OPENAI_API_KEY: z.string().optional(),
  /**
   * Spend ceiling, in USD, for one run of the `k1-embeddings` job
   * (src/lib/scoring/embeddings.ts). The run stops before the call that would
   * cross it; the rows left over are embedded by the next run. Low by default so
   * a misconfigured catalogue cannot turn one night into a bill — raise it on
   * the worker for a one-off backfill.
   */
  K1_EMBEDDING_MAX_USD_PER_RUN: z
    .string()
    .regex(/^(0|[1-9][0-9]*)(\.[0-9]+)?$/, 'K1_EMBEDDING_MAX_USD_PER_RUN must be a non-negative number of USD')
    .default('0.05'),
  ANTHROPIC_API_KEY: z.string().optional(),
  /**
   * DeepL API key for call-text translation (src/lib/translation.ts). Optional:
   * unset or blank = the MyMemory path only. A key ending in `:fx` is a Free key
   * (api-free.deepl.com); any other key goes to the Pro endpoint (api.deepl.com).
   * The value is a credential: it is sent only in the Authorization header and
   * never appears in a log line or an error message.
   */
  DEEPL_API_KEY: blankToUndefined(z.string().trim().optional()),
  /** keep.eu Open Data API authentication key for Interreg project data. */
  KEEP_EU_API_KEY: z.string().optional(),
  /**
   * 256-bit AES-GCM encryption key for sensitive tokens in CalendarConnection.
   * If unset, token encryption/decryption will fail with 503 (CalendarEncryptionNotConfiguredError).
   */
  CALENDAR_ENCRYPTION_KEY: z.string().optional(),
  /**
   * 256-bit AES-GCM key for the buyer tax number (`buyerVknTckn`) on
   * TenantBillingIdentity and Invoice (NG-40, src/lib/billing/tax-id-crypto.ts).
   * 64 hex characters or `openssl rand -base64 32`. Unset = billing identity
   * and invoice writes fail closed; the number is never stored in clear.
   */
  TAX_ID_ENCRYPTION_KEY: z.string().optional(),
  /**
   * Where the TCMB daily exchange-rate bulletin is read from
   * (`src/lib/fx/tcmb.ts`). Unset = the real archive,
   * https://www.tcmb.gov.tr/kurlar — TCMB publishes it openly, so unlike every
   * other integration here this one needs no credential and works out of the box.
   *
   * It is overridable only so a test can point at a fixture host instead of the
   * live bank, never to substitute a different rate source: a rate on an invoice
   * is a fiscal assertion under VUK 280 (ADR-0002).
   */
  TCMB_BASE_URL: optionalUrl,
  /**
   * Cloudflare R2 object storage. Neither of these is a secret; the R2
   * credentials stay on `process.env` inside src/lib/storage.ts because moving
   * a credential is a different change from moving a brand string.
   *
   * R2_PUBLIC_HOST is the public base URL of R2_PUBLIC_BUCKET, a separate
   * bucket the store serves to anyone (blog images, TASK-MUU20NSV2TETW); it may
   * carry a path (MinIO `http://host:9000/<bucket>`, Supabase Storage
   * `https://<ref>.supabase.co/storage/v1/object/public/<bucket>`). The CSP
   * img-src and next.config `images.remotePatterns` read it too. Evidence is
   * never linked from it (B-2, TASK-MUNODY0DVDWC5): anyone holding such a URL
   * read the file, CONFIDENTIAL ones included. Evidence stays in the private
   * R2_BUCKET and is read through the authenticated download route, which
   * redirects to a short-lived presigned GET.
   *
   * R2_BUCKET keeps the historical bucket default that storage.ts applies: 50
   * Evidence rows already carry it, and a bucket name is an infrastructure
   * identifier rather than a brand surface — renaming it would orphan every
   * stored object.
   */
  R2_PUBLIC_HOST: optionalUrl,
  R2_PUBLIC_BUCKET: blankToUndefined(z.string().optional()),
  R2_BUCKET: z.string().optional(),
  /**
   * Object-store credentials for src/lib/storage.ts (NG-487). Moved here from
   * `process.env`, so every config read goes through this schema. They are
   * secrets: never log a value, never copy one into a file in the repo.
   * Blank or unset = no object store (`hasObjectStore` false). They are not
   * `optionalUrl`-validated on purpose: a malformed endpoint must not stop the
   * whole app from booting; storage.ts reports the missing store instead.
   */
  R2_ACCOUNT_ID: blankToUndefined(z.string().optional()),
  R2_ACCESS_KEY_ID: blankToUndefined(z.string().optional()),
  R2_SECRET_ACCESS_KEY: blankToUndefined(z.string().optional()),
  R2_ENDPOINT: blankToUndefined(z.string().optional()),
  R2_REGION: blankToUndefined(z.string().optional()),
  /**
   * How many *consecutive* failed runs of the daily orphan-alert sweep
   * (`src/lib/jobs/tasks/alerts-sweep.ts`) it takes before an `error`-level
   * alert is raised for the operator.
   *
   * A threshold rather than a constant because the right number is an
   * operations decision, not a code fact: a deployment whose database is
   * briefly unreachable during a nightly maintenance window wants a higher
   * number, one that runs the sweep manually wants 1. It is a setting and not
   * a literal for the same reason the sweep's own age floor is documented
   * rather than assumed — see that file.
   *
   * Default 3: the sweep runs once a day, so three runs is three days of the
   * orphan pile growing unattended, which is well inside the window before the
   * console's 300-row cap starts hiding real alerts, and comfortably outside a
   * single transient connection failure.
   *
   * Minimum 1 (= alert on the first failure); 0 and non-numeric text are
   * rejected at boot rather than silently meaning "never", because a threshold
   * that disables the alarm must be an explicit decision somewhere other than
   * an env var typo.
   *
   * Validated here but kept as a *string*, with the numeric view exported
   * separately below. Every other member of this object is a string, and
   * `scripts/efatura-preflight.ts` passes the whole `env` where a
   * `Partial<Record<string, string | undefined>>` is expected; a single number
   * field breaks `pnpm typecheck` at a call site that has nothing to do with
   * alerts. Measured, not guessed — that is exactly what happened when this
   * shipped as `z.coerce.number()`.
   */
  ALERTS_SWEEP_FAILURE_THRESHOLD: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    z
      .string()
      .regex(/^[1-9][0-9]*$/, 'must be a positive integer (1 = alert on the first failure)')
      .default('3')
  ),
  /**
   * Share of the M8 seat-candidate score carried by live partner demand
   * (src/lib/scoring/live-demand.ts, FO-63). A decimal in [0, 1]; unset or
   * blank = the 15 % default. Kept as a string like the threshold above, with
   * the numeric view exported below.
   */
  CONSORTIUM_LIVE_DEMAND_WEIGHT: blankToUndefined(
    z
      .string()
      .regex(/^(0(\.[0-9]+)?|1(\.0+)?)$/, 'must be a decimal between 0 and 1 (e.g. 0.15)')
      .optional()
  ),
  /**
   * NG-182: how many minutes a `routed` PublicLead may stay without a copy in its tenant (no
   * LeadContact / Deal with `sourceRef = public-lead:<id>`) before it counts as stuck — listed on
   * /admin/lead-routes and raised as a SystemAlert by the `public-lead-stuck` job
   * (src/lib/leads/stuck-leads.ts). A healthy forward writes the copy within the same request, so
   * the default 60 only has to outlast a slow port call and the job's own 15-minute tick. Positive
   * integer, at most 10080 (one week); blank = 60. Kept as a string like the settings above.
   */
  PUBLIC_LEAD_STUCK_AFTER_MINUTES: blankToUndefined(
    z
      .string()
      .regex(/^[1-9][0-9]*$/, 'PUBLIC_LEAD_STUCK_AFTER_MINUTES must be a positive integer (minutes)')
      .refine((value) => Number(value) <= 10_080, 'PUBLIC_LEAD_STUCK_AFTER_MINUTES must be at most 10080 (one week)')
      .default('60')
  ),
  /**
   * NG-387: how many minutes an M18 credit reservation (`usage:M18`, src/modules/m18/server/ai-credits.ts)
   * may stay with neither a `refund:M18` row nor a delivery marker (`AiUsageLog.refId`) before the
   * `ai-reservation-orphans` job counts it orphaned and refunds it (src/lib/ai/reservation-orphans.ts).
   * Must outlast the longest M18 action (five site reads plus one model call); blank = 60.
   * Positive integer, at most 10080 (one week). Kept as a string like the settings above.
   */
  RESERVATION_ORPHAN_MINUTES: blankToUndefined(
    z
      .string()
      .regex(/^[1-9][0-9]*$/, 'RESERVATION_ORPHAN_MINUTES must be a positive integer (minutes)')
      .refine((value) => Number(value) <= 10_080, 'RESERVATION_ORPHAN_MINUTES must be at most 10080 (one week)')
      .default('60')
  ),
  /**
   * NG-387 (B-1): the sweep cut-off of the `ai-reservation-orphans` job — ISO-8601 UTC, the deploy
   * moment of NG-387. Only a `usage:M18` row created at or after it can be an orphan; rows before
   * it predate the delivery marker and may have been delivered, so they are never refunded. Blank =
   * no cut-off: the job refunds nothing and logs one warning (src/lib/ai/reservation-orphans.ts).
   * Must end in `Z` (UTC).
   */
  ORPHAN_SWEEP_SINCE: blankToUndefined(
    z
      .string()
      .regex(
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?Z$/,
        'ORPHAN_SWEEP_SINCE must be an ISO-8601 UTC timestamp ending in Z, e.g. 2026-12-01T09:00:00Z',
      )
      .refine(isRealUtcTimestamp, 'ORPHAN_SWEEP_SINCE is not a real UTC date and time (e.g. 2026-02-31 does not exist)')
      .optional()
  ),
  /**
   * Connect timeout of the pg pool, in milliseconds (src/lib/db.ts). Unset or
   * blank = 1000, the production value, which fails fast into the fallback path.
   * Only the test/gate environment raises it (scripts/gate-isolated.sh sets
   * 10000): on a loaded machine a fresh connection can take longer than 1 s, and
   * the page answered 500 instead of waiting (FO-253). Capped at 60 s.
   */
  DB_CONNECT_TIMEOUT_MS: blankToUndefined(
    z
      .string()
      .regex(/^[1-9][0-9]*$/, 'DB_CONNECT_TIMEOUT_MS must be a positive integer (milliseconds)')
      .refine((value) => Number(value) <= 60_000, 'DB_CONNECT_TIMEOUT_MS must be at most 60000')
      .optional()
  ),
  /**
   * Prisma's `maxWait` for tenant-scoped transactions (src/lib/db.ts withTenantOn)
   * and system-scope transactions (src/lib/system-scope.ts withSystemScopeOn, e.g.
   * the Auth.jwt membership lookup): how long a transaction may wait for a free
   * connection before it starts.
   * Unset or blank = 2000 ms, the Prisma default and the live/dev value. CI and the
   * isolated gate set 10000: on a loaded runner the wait can expire before the
   * BEGIN answer is read (P2028). A caller's explicit maxWait always wins. Capped at 60 s.
   */
  DB_TX_MAX_WAIT_MS: blankToUndefined(
    z
      .string()
      .regex(/^[1-9][0-9]*$/, 'DB_TX_MAX_WAIT_MS must be a positive integer (milliseconds)')
      .refine((value) => Number(value) <= 60_000, 'DB_TX_MAX_WAIT_MS must be at most 60000')
      .optional()
  ),
  /**
   * Build identity (NG-488), frozen into the bundle by next.config.ts `env` at `next build`
   * (cPanel: deploy/cpanel/container-build.sh; VPS: Dockerfile builder stage). Read by
   * {@link buildIdentity} for GET /api/health. Blank or unset = `unknown` / `null`; never a boot failure.
   */
  FB_BUILD_COMMIT: blankToUndefined(z.string().optional()),
  FB_BUILD_AT: blankToUndefined(z.string().optional()),
}).superRefine((value, ctx) => {
  if (emailOptOutSecretMissing({ NODE_ENV: value.NODE_ENV, EMAIL_OPTOUT_SECRET: value.EMAIL_OPTOUT_SECRET, NEXT_PHASE: process.env.NEXT_PHASE })) {
    ctx.addIssue({
      code: 'custom',
      path: ['EMAIL_OPTOUT_SECRET'],
      message: 'required when NODE_ENV=production (32+ random characters, not AUTH_SECRET; it must never rotate)',
    });
  }
});

// The two FB_BUILD_* lines name the variables explicitly: next.config.ts `env` inlines
// `process.env.NAME` member expressions only, so a bare `process.env` object would miss them.
const _env = envSchema.safeParse({
  ...process.env,
  FB_BUILD_COMMIT: process.env.FB_BUILD_COMMIT,
  FB_BUILD_AT: process.env.FB_BUILD_AT,
});

if (!_env.success) {
  // `issues` names the offending variable; `format()` renders as `{}` on zod v4.
  const details = _env.error.issues
    .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
    .join('; ');
  console.error('❌ Invalid environment variables:', details);
  throw new Error(`Invalid environment variables — ${details}`);
}

// NG-40 sec F2: the published test key must never protect real tax numbers.
// The schema defaults NODE_ENV to 'development'; check the value the process really set.
assertTaxIdKeyIsNotFixture(process.env.NODE_ENV === undefined ? undefined : _env.data.NODE_ENV, _env.data.TAX_ID_ENCRYPTION_KEY);

export const env = _env.data;

/**
 * Build identity for GET /api/health (NG-488). `commit` is the first 8 hex digits of the
 * git revision the bundle was built from, or `unknown` (not built with FB_BUILD_COMMIT, or
 * a non-hex value). `builtAt` is the UTC build instant, or `null` when missing or not a
 * real timestamp. Nothing secret: a commit id and a build time.
 */
export function buildIdentity(source: { FB_BUILD_COMMIT?: string; FB_BUILD_AT?: string } = env): {
  commit: string;
  builtAt: string | null;
} {
  const raw = (source.FB_BUILD_COMMIT ?? '').trim().toLowerCase();
  const commit = /^[0-9a-f]{7,40}$/.test(raw) ? raw.slice(0, 8) : 'unknown';
  const at = source.FB_BUILD_AT?.trim() ?? '';
  const builtAt = at !== '' && isRealUtcTimestamp(at) ? at : null;
  return { commit, builtAt };
}

/**
 * NODE_ENV as the process actually set it, before the schema's
 * `.default('development')`: `undefined` when the variable is absent (a blank
 * one already fails the enum above).
 * Only for decisions that must fail closed when nobody said which environment
 * this is ({@link seedDemoDecision}); everything else keeps reading
 * `env.NODE_ENV`. A present value has already passed the enum above.
 */
export const declaredNodeEnv: 'development' | 'test' | 'production' | undefined =
  process.env.NODE_ENV === undefined ? undefined : env.NODE_ENV;

/**
 * The key NextAuth signs sessions with, for code that derives a labelled key of
 * its own from it (FO-29, src/lib/expert-prereg/server/verified-outcome.ts).
 * `null` only in a process that skipped the startup check.
 */
export function authSecret(): string | null {
  return env.AUTH_SECRET ?? env.NEXTAUTH_SECRET ?? null;
}

/**
 * NG-518. The keys a session JWT is decoded with: the current key first (it signs), then the
 * previous one during a rotation (AUTH_SECRET_PREVIOUS). This is the ONE value both Auth.js
 * (`authConfig.secret`) and readSignedInUser (the NG-515 check) take, so they accept the same
 * cookies. If they ever read different keys, the check refuses a cookie Auth.js accepts, or the
 * reverse, and the NG-515 guard fails open. Null when no key is configured.
 */
export function authSessionSecret(): string | string[] | null {
  const current = authSecret();
  if (!current) return null;
  return env.AUTH_SECRET_PREVIOUS ? [current, env.AUTH_SECRET_PREVIOUS] : current;
}

/**
 * The key of the opt-out links and of the opt-out target hash. Its own when set. The session key
 * is a fallback for development and tests only (NG-502 Ö-3): in production the schema refuses to
 * start without EMAIL_OPTOUT_SECRET, and this returns `null` (fail closed) rather than AUTH_SECRET.
 */
export function emailOptOutSecret(): string | null {
  if (env.EMAIL_OPTOUT_SECRET) return env.EMAIL_OPTOUT_SECRET;
  if (env.NODE_ENV === 'production') return null;
  return authSecret();
}

/** NG-54: the key of the recipient HMAC, or `null` when unset (fail closed, no fallback). */
export function contactSubjectHashKey(): string | null {
  return env.CONTACT_SUBJECT_HASH_KEY ?? null;
}

/**
 * The numeric view of `ALERTS_SWEEP_FAILURE_THRESHOLD`, converted once here so
 * no caller has to remember to. The schema above has already rejected anything
 * that is not a positive integer, so this cannot be `NaN`.
 */
export const alertsSweepFailureThreshold = Number(env.ALERTS_SWEEP_FAILURE_THRESHOLD);

export class JobsCronUnsetInProductionError extends Error {
  constructor() {
    super(
      '❌ JOBS_CRON_ENABLED is not set on a production worker. Set it to `false` until the old ' +
        'scheduler has stopped firing (deploy the web app first, see ADR-0008 §7 "Dağıtım sırası"), ' +
        'then to `true`. A default here could run the same tick twice.'
    );
    this.name = 'JobsCronUnsetInProductionError';
  }
}

/**
 * Whether a worker schedules the crontab (ADR-0008 Ö-2). Production refuses to
 * guess; anywhere else unset means on.
 */
export function jobsCronEnabled(
  source: { JOBS_CRON_ENABLED?: string; NODE_ENV?: string } = env
): boolean {
  if (source.JOBS_CRON_ENABLED === 'true') return true;
  if (source.JOBS_CRON_ENABLED === 'false') return false;
  if (source.NODE_ENV === 'production') throw new JobsCronUnsetInProductionError();
  return true;
}

/**
 * Whether the seed writes the demo data (FO-251). `SEED_DEMO` wins when set.
 * Unset fails closed: demo data only when NODE_ENV is explicitly `development`
 * or `test`; with NODE_ENV=production *or no NODE_ENV at all* (a `pnpm db:seed`
 * from a server shell, FO-296) the seed fills the catalogue without opening
 * `demo-tenant`. The default source therefore reads {@link declaredNodeEnv},
 * not `env.NODE_ENV`, whose schema default would turn "unset" into
 * `development`. An explicit `true` in production is obeyed, with a warning
 * for the seed to print.
 */
export function seedDemoDecision(
  source: { SEED_DEMO?: string; NODE_ENV?: string } = { SEED_DEMO: env.SEED_DEMO, NODE_ENV: declaredNodeEnv }
): { enabled: boolean; warning: string | null } {
  const production = source.NODE_ENV === 'production';
  if (source.SEED_DEMO === 'false') return { enabled: false, warning: null };
  if (source.SEED_DEMO === 'true') {
    return {
      enabled: true,
      warning: production
        ? '⚠️  SEED_DEMO=true with NODE_ENV=production: writing demo-tenant and its demo users into this database.'
        : null,
    };
  }
  return { enabled: source.NODE_ENV === 'development' || source.NODE_ENV === 'test', warning: null };
}

/**
 * The numeric view of `CONSORTIUM_LIVE_DEMAND_WEIGHT`; `undefined` when unset,
 * so the scorer falls back to its own default.
 */
export const consortiumLiveDemandWeight: number | undefined =
  env.CONSORTIUM_LIVE_DEMAND_WEIGHT === undefined ? undefined : Number(env.CONSORTIUM_LIVE_DEMAND_WEIGHT);

/**
 * The numeric view of `DB_CONNECT_TIMEOUT_MS`; 1000 ms when unset (production).
 * Read by {@link createDbClient} in src/lib/db.ts.
 */
export const dbConnectTimeoutMs: number =
  env.DB_CONNECT_TIMEOUT_MS === undefined ? 1000 : Number(env.DB_CONNECT_TIMEOUT_MS);

/**
 * The numeric view of `DB_TX_MAX_WAIT_MS`; 2000 ms when unset (Prisma's default, live and dev).
 * Read by {@link withTenantOn} in src/lib/db.ts.
 */
export const dbTxMaxWaitMs: number = env.DB_TX_MAX_WAIT_MS === undefined ? 2000 : Number(env.DB_TX_MAX_WAIT_MS);

/**
 * The numeric view of `PUBLIC_LEAD_STUCK_AFTER_MINUTES` (NG-182). The schema has already rejected
 * anything that is not a positive integer, so this cannot be `NaN`. A function, not a `const`: the
 * server-action leak scan (tests/api/action-leak-scan.ts) treats an export built by a call as a
 * caught value (fail-closed), and the admin action returns this number.
 */
export function publicLeadStuckAfterMinutes(): number {
  return Number(env.PUBLIC_LEAD_STUCK_AFTER_MINUTES);
}

/**
 * The numeric view of `RESERVATION_ORPHAN_MINUTES` (NG-387). The schema has already rejected
 * anything that is not a positive integer, so this cannot be `NaN`.
 */
export function reservationOrphanMinutes(): number {
  return Number(env.RESERVATION_ORPHAN_MINUTES);
}

/**
 * The orphan sweep cut-off (NG-387 B-1), or `null` when `ORPHAN_SWEEP_SINCE` is blank: no cut-off,
 * no refund. The schema has already rejected anything that is not a UTC ISO timestamp.
 */
export function orphanSweepSince(): Date | null {
  return env.ORPHAN_SWEEP_SINCE ? new Date(env.ORPHAN_SWEEP_SINCE) : null;
}

/**
 * NG-179 publication gate: true only when LEAD_TRANSFER_CONSENT_ENABLED is the literal `true`.
 * Read by the transfer box's organisation lookup and by the lead write, so both sides close together.
 */
export function leadTransferConsentEnabled(source: { LEAD_TRANSFER_CONSENT_ENABLED?: string } = env): boolean {
  return source.LEAD_TRANSFER_CONSENT_ENABLED === 'true';
}

/** NG-531: true only when SIGNUP_INVITE_ONLY is the literal `true`. Default off. */
export function signupInviteOnly(source: { SIGNUP_INVITE_ONLY?: string } = env): boolean {
  return source.SIGNUP_INVITE_ONLY === 'true';
}

/** NG-53: true only when OUTREACH_AUTO_SEND_ENABLED is the literal `true`. Default off. */
export function outreachAutoSendEnabled(source: { OUTREACH_AUTO_SEND_ENABLED?: string } = env): boolean {
  return source.OUTREACH_AUTO_SEND_ENABLED === 'true';
}
