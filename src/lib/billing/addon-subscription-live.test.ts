import { describe, expect, it } from 'vitest';
import type { TenantTx } from '@/lib/db';
import { getEntitlements } from '@/lib/billing';

/**
 * NG-697: an add-on row only grants while its subscription is live (TRIALING or ACTIVE).
 * CANCELED, PAUSED and PAST_DUE keep the row open (`endedAt` null) but must grant nothing:
 * no module, no seats, no workspaces, no AI credits.
 */

const ADDON_CATALOG = [
  { sku: 'addon_m18', grantsModule: 'M18', grantsSeats: 2, grantsWorkspaces: 1, grantsCredits: 250 },
];

function txFor(status: string): TenantTx {
  return {
    tenant: {
      findUnique: async () => ({
        subscription: {
          planId: 'pro',
          status,
          planVersion: null,
          seatsExtra: 0,
          workspacesExtra: 0,
          addOns: [{ sku: 'addon_m18', quantity: 1, endedAt: null, cancelAt: null }],
        },
        moduleStates: [],
      }),
    },
    addOnCatalog: { findMany: async () => ADDON_CATALOG },
  } as unknown as TenantTx;
}

function txWithoutAddon(status: string): TenantTx {
  return {
    tenant: {
      findUnique: async () => ({
        subscription: {
          planId: 'pro',
          status,
          planVersion: null,
          seatsExtra: 0,
          workspacesExtra: 0,
          addOns: [],
        },
        moduleStates: [],
      }),
    },
    addOnCatalog: { findMany: async () => ADDON_CATALOG },
  } as unknown as TenantTx;
}

describe('add-on grants follow the subscription state (NG-697)', () => {
  it.each(['CANCELED', 'PAUSED', 'PAST_DUE'])(
    '%s: an open add-on row grants no module, seat, workspace or credit',
    async (status) => {
      const withRow = await getEntitlements('t', txFor(status));
      const withoutRow = await getEntitlements('t', txWithoutAddon(status));

      expect(withRow.allowedModules).not.toContain('M18');
      expect(withRow.seats).toBe(withoutRow.seats);
      expect(withRow.workspaces).toBe(withoutRow.workspaces);
      expect(withRow.aiCreditsMonthly).toBe(withoutRow.aiCreditsMonthly);
    }
  );

  it.each(['ACTIVE', 'TRIALING'])(
    '%s: an open add-on row still grants module, seats, workspaces and credits',
    async (status) => {
      const withRow = await getEntitlements('t', txFor(status));
      const withoutRow = await getEntitlements('t', txWithoutAddon(status));

      expect(withRow.allowedModules).toContain('M18');
      expect(withRow.seats).toBe(withoutRow.seats + 2);
      expect(withRow.workspaces).toBe(withoutRow.workspaces + 1);
      expect(withRow.aiCreditsMonthly).toBe(withoutRow.aiCreditsMonthly + 250);
    }
  );
});
