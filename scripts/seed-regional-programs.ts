/**
 * NG-635 (NG-638 E-1) — the 26 development agencies and their 81 provinces, into a database without
 * re-running the whole seed.
 *
 * `prisma/seed.ts` calls the same function, but a full seed also writes plans, the concept template and
 * the blog (it resets their values), which a live database must not get from adding the agencies. This
 * entry point writes only `RegionalProgram` and `RegionalProgramProvince`. Insert-only and idempotent:
 * an agency that exists is left alone (its name, link, publish state and provinces included), and a
 * province an admin moved or removed is not brought back.
 *
 * Run with the OWNER role (DATABASE_URL), like `db:seed-blog`. Why the owner works (NG-646 N-3): the two
 * tables are ENABLE ROW LEVEL SECURITY but not FORCE, so the table owner is exempt from RLS. The system_scope
 * policy has an owner branch (prisma/rls.sql, pg_has_role(... relowner ...)), but it also needs app.system_scope = on,
 * and this script does not turn that on, so the branch never applies here. The application role fabrika_app is
 * subject to the policy and is refused. See docs/RELEASE_CHECKLIST.md §3.1a step 3.
 *
 * Usage: pnpm db:seed-regional-programs
 */
import 'dotenv/config';
import { prisma } from '@/lib/db';
import { seedRegionalPrograms } from '../prisma/regional-programs-seed';

async function main() {
  const result = await seedRegionalPrograms(prisma);
  console.log(
    `Regional programs seeded (${result.agenciesAdded} agencies added, ${result.provincesAdded} provinces added, ${result.provincesSkipped} kept as the admin set them).`
  );
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
