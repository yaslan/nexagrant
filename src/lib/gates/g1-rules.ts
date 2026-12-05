import type { JsonObject } from '@/types/json';
import { DEFAULT_GATE_RULES } from '../scoring/defaults';

/**
 * NG-390 (K-589949 = A): the G1 rules a tenant may switch for itself.
 *
 * The code defaults (`DEFAULT_GATE_RULES.G1`) stay the rules of every tenant that has not chosen;
 * a tenant's choice is stored in `Tenant.settings.gateRules.G1.<key>` as a boolean. Tenants created
 * after NG-390 start with both rules on (`withNewTenantGateRules`, written by the tenant creation
 * paths); tenants created before have no key and keep the code default (off), with no backfill. No
 * screen writes these keys yet (NG-390 adds no settings control); only tenant creation sets them.
 *
 * One reader for the gate (src/lib/gates/evaluate.ts) and the consortium screen
 * (`loadG1ConsortiumInputs`), so the screen cannot show a rule the gate does not apply.
 */

export const TENANT_G1_RULE_KEYS = ['requireAgreedBudgetShareForCriticalSeats', 'requireNdaForCriticalSeats'] as const;
export type TenantG1RuleKey = (typeof TENANT_G1_RULE_KEYS)[number];

export type G1Rules = { -readonly [K in keyof typeof DEFAULT_GATE_RULES.G1]: boolean };

/** What a tenant created from NG-390 on starts with (K-589949 = A). */
export const NEW_TENANT_G1_RULES: Readonly<Record<TenantG1RuleKey, boolean>> = {
  requireAgreedBudgetShareForCriticalSeats: true,
  requireNdaForCriticalSeats: true,
};

function asObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** The tenant's own G1 choices, `{}` when there are none or the stored value does not decode. */
export function readTenantG1Choices(settings: unknown): Partial<Record<TenantG1RuleKey, boolean>> {
  const g1 = asObject(asObject(asObject(settings)?.gateRules)?.G1);
  const choices: Partial<Record<TenantG1RuleKey, boolean>> = {};
  if (!g1) return choices;
  for (const key of TENANT_G1_RULE_KEYS) {
    const value = g1[key];
    if (typeof value === 'boolean') choices[key] = value;
  }
  return choices;
}

/**
 * The G1 rules for one tenant: the code defaults, with the tenant's own boolean choices on top.
 * A missing or malformed choice is no choice: the default applies (read at call time).
 */
export function resolveG1Rules(settings: unknown): G1Rules {
  return { ...DEFAULT_GATE_RULES.G1, ...readTenantG1Choices(settings) };
}

function toJsonObject(settings: unknown): JsonObject {
  const object = asObject(settings);
  return object ? (JSON.parse(JSON.stringify(object)) as JsonObject) : {};
}

/** `settings` with one G1 choice written; every other key is kept as it was. */
export function withTenantG1Rule(settings: unknown, key: TenantG1RuleKey, on: boolean): JsonObject {
  const next = toJsonObject(settings);
  const gateRules = asObject(next.gateRules) ? (next.gateRules as JsonObject) : {};
  const g1 = asObject(gateRules.G1) ? (gateRules.G1 as JsonObject) : {};
  return { ...next, gateRules: { ...gateRules, G1: { ...g1, [key]: on } } };
}

/** The settings a new tenant is created with: `base` plus the NG-390 G1 rules switched on. */
export function withNewTenantGateRules(base?: JsonObject | null): JsonObject {
  let settings: JsonObject = base ? toJsonObject(base) : {};
  for (const key of TENANT_G1_RULE_KEYS) {
    settings = withTenantG1Rule(settings, key, NEW_TENANT_G1_RULES[key]);
  }
  return settings;
}
