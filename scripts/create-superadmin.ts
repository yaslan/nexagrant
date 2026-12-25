import 'dotenv/config';
import { createIdentityUserIn, withSystemScope } from '../src/lib/system-scope';

import { prisma } from '../src/lib/db';
import { PRODUCT_NAME } from '../src/lib/brand';
import { errorMessage } from '../src/lib/errors';
import { withNewTenantGateRules } from '../src/lib/gates/g1-rules';
import { readSuperadminIdentity } from '../src/lib/superadmin-identity';

async function main() {
  // NG-594: the address and the name come from SUPERADMIN_EMAIL / SUPERADMIN_NAME only. A missing
  // value throws here, before any DB work, so the script stops and says which key is missing.
  const { email, name } = readSuperadminIdentity();

  console.log(`[Superadmin Seed] Creating/updating superadmin account: ${email}...`);

  try {
    // No membership include: this script never reads them, and the include is
    // what typed `user` as `User & { memberships }` while the transaction below
    // returns a plain `User`.
    let user = await prisma.user.findUnique({ where: { email } });

    if (!user) {
      user = await prisma.$transaction(async (tx) => {
        // NG-529 (ADR-0013 C): the user row comes from identity_create_user, in this transaction.
        // That function has no isPlatformAdmin parameter (a parameter would let an injected app
        // session create admins), so the flag is set below in its own platform-admin scope.
        const newUser = await createIdentityUserIn(tx, { email, name, locale: 'tr', evidence: 'operator' });

        const tenant = await tx.tenant.create({
          data: {
            name: `${PRODUCT_NAME} HQ`,
            slug: 'fabrika-hq',
            country: 'TR',
            orgType: 'CONSULTANCY',
            // NG-390 (K-589949 = A): a new tenant starts with the NDA and budget-share G1 rules on.
            settings: withNewTenantGateRules(),
          },
        });

        const workspace = await tx.workspace.create({
          data: {
            tenantId: tenant.id,
            name: 'Ana Yönetim Paneli',
            slug: 'default',
          },
        });

        await tx.membership.create({
          data: {
            userId: newUser.id,
            tenantId: tenant.id,
            role: 'TENANT_OWNER',
            workspaceIds: [workspace.id],
          },
        });

        return newUser;
      });

      // `user` is `User | null` here — the assignment above does not narrow the
      // declared type, and prisma-override.d.ts hid the TS18047. Reading `.id`
      // off null would abort the seed with a TypeError instead of a message
      // that says what went wrong.
      if (!user) throw new Error('Superadmin transaction returned no user row.');

      // Promotion happens after the transaction, in its own platform-admin scope. If it fails the
      // row exists without the flag and the next run takes the promote branch below, so nothing
      // is left half-built: the user, tenant and membership were committed together.
      const createdId = user.id;
      await withSystemScope('platform-admin', 'create-superadmin.grant', (tx) =>
        tx.user.update({ where: { id: createdId }, data: { isPlatformAdmin: true } })
      );

      console.log(`✓ Superadmin user successfully created in database with ID: ${user.id}`);
    } else {
      // Narrowed here; a closure would lose the narrowing of the `let user` binding.
      const existingId = user.id;
      await withSystemScope('platform-admin', 'create-superadmin.promote', (tx) =>
        tx.user.update({
          where: { id: existingId },
          data: {
            isPlatformAdmin: true,
            name,
          },
        })
      );
      console.log(`✓ Existing user updated to Superadmin (isPlatformAdmin = true) with ID: ${user.id}`);
    }
  } catch (err) {
    // NG-529 Ö-3: a failed seed is a failed run. Warning and exiting 0 hid a half-built superadmin.
    // NG-529 Ö-3: a failed seed is a failed run. Warning and exiting 0 hid a half-built superadmin.
    console.error(`✗ Superadmin seed failed: ${errorMessage(err)}`);
    process.exitCode = 1;
  }
}

main().catch((err: unknown) => {
  // A missing SUPERADMIN_* value (or any other startup failure) is a failed run: print the reason
  // and exit non-zero, never a bare stack that looks like a crash.
  console.error(`✗ ${errorMessage(err)}`);
  process.exitCode = 1;
});
