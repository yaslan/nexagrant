import { withTenant, type TenantTx } from '@/lib/db';
import { readModulesPlanView, type ModulesPlanView } from './plan-view';
import { readAddonStatus, addonEndsLabel, type AddonStatus, type AddonStatusView } from '@/lib/billing/addon-status';
import { errorMessage } from '@/lib/errors';

/** NG-624: the M18 add-on card as the page shows it. `null` = the read failed. */
export interface M18AddonCard {
  status: AddonStatus;
  endsAtLabel: string | null;
  /**
   * NG-681: `ending` whose end date is not in the future. The row stays live until Stripe's end
   * event arrives, so the card must not say "will end" for it.
   */
  endsInPast: boolean;
}

export interface ModulesPageState {
  tenantName: string | null;
  plan: ModulesPlanView | null;
  m18Addon: M18AddonCard | null;
}

export interface ModulesPageReadInput {
  tenantId: string;
  role: string;
  isPlatformAdmin: boolean;
  locale: string;
  now?: Date;
  /** Test seam. The default reads the M18 add-on with the real query. */
  readAddon?: (tx: TenantTx, tenantId: string) => Promise<AddonStatusView>;
}

/**
 * Reads what the modules settings page shows. The plan and the add-on are independent
 * reads: a failing add-on read must not take the plan and the module cards down with it.
 */
export async function readModulesPageState(input: ModulesPageReadInput): Promise<ModulesPageState> {
  const { tenantId, role, isPlatformAdmin, locale } = input;
  const now = input.now ?? new Date();
  const viewer = { role, isPlatformAdmin };
  const readAddon = input.readAddon ?? ((tx, id) => readAddonStatus(tx, id, 'M18'));

  let tenantName: string | null = null;
  let plan: ModulesPlanView | null = null;
  let m18Addon: M18AddonCard | null = null;

  // Own transaction and own try: a Postgres error aborts the whole transaction it
  // happened in, so the add-on cannot share one with the plan.
  try {
    const read = await withTenant(tenantId, async (tx) => {
      const tenant = await tx.tenant.findFirst({ where: { id: tenantId } });
      if (!tenant) return null;
      return {
        name: tenant.name as string,
        plan: await readModulesPlanView(tenantId, tx, locale, now, viewer),
      };
    });
    if (read) {
      tenantName = read.name;
      plan = read.plan;
    }
  } catch (err) {
    console.warn(`[ModulesSettings] plan/module read failed: ${errorMessage(err)}`);
  }

  try {
    const addon = await withTenant(tenantId, (tx) => readAddon(tx, tenantId));
    m18Addon = {
      status: addon.status,
      endsAtLabel: addon.endsAt ? addonEndsLabel(addon.endsAt, locale) : null,
      endsInPast: addon.status === 'ending' && addon.endsAt !== null && addon.endsAt.getTime() <= now.getTime(),
    };
  } catch (err) {
    console.warn(`[ModulesSettings] M18 add-on read failed: ${errorMessage(err)}`);
  }

  return { tenantName, plan, m18Addon };
}
