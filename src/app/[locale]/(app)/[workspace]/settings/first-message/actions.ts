'use server';

import type { Prisma } from '@prisma/client';
import { revalidatePath } from 'next/cache';

import { withTenant } from '@/lib/db';
import {
  FirstContactSettingsSchema,
  SENDABLE_FIRST_MESSAGE_FIELDS,
  withFirstContact,
} from '@/lib/email/first-contact-settings';
import { requireTenantAction } from '@/lib/tenant';

/**
 * NG-511: Settings → First message (tr `/ayarlar/ilk-mesaj`). The five Q7 parts that every first
 * message carries are written to `Tenant.settings.firstContact`; the consortium page reads them
 * (src/app/[locale]/(app)/[workspace]/pipeline/[id]/consortium/first-message-control.ts).
 *
 * The door is `send_first_message` (src/lib/rbac.ts): TENANT_OWNER and TENANT_ADMIN only. A
 * server action is a public POST endpoint, so every field is parsed here and the tenant comes from
 * the session only. The audit row names the fields changed, never their values.
 */

export type FirstContactFormState = { status: 'idle' } | { status: 'ok' } | { status: 'error'; code: 'invalid' };

export async function saveFirstContactAction(
  _prev: FirstContactFormState,
  formData: FormData
): Promise<FirstContactFormState> {
  const scope = await requireTenantAction({ can: 'send_first_message' });

  const raw = Object.fromEntries(
    SENDABLE_FIRST_MESSAGE_FIELDS.map((name) => {
      const value = formData.get(name);
      return [name, typeof value === 'string' ? value : ''];
    })
  );
  const parsed = FirstContactSettingsSchema.safeParse(raw);
  if (!parsed.success) return { status: 'error', code: 'invalid' };

  await withTenant(scope.tenantId, async (tx) => {
    const row = await tx.tenant.findUnique({ where: { id: scope.tenantId }, select: { settings: true } });
    await tx.tenant.update({
      where: { id: scope.tenantId },
      data: { settings: withFirstContact(row?.settings, parsed.data) as Prisma.InputJsonValue },
    });
    await tx.auditEvent.create({
      data: {
        tenantId: scope.tenantId,
        actorId: scope.userId,
        type: 'tenant.first_contact.updated',
        target: 'firstContact',
        data: { fields: [...SENDABLE_FIRST_MESSAGE_FIELDS] },
      },
    });
  });

  revalidatePath('/', 'layout');
  return { status: 'ok' };
}
