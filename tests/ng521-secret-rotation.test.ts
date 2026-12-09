import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

/**
 * NG-521 — the registration invite cookie and the expert pre-registration IP salt read the
 * session key through src/lib/env.ts (authSecret / authSessionSecret), not process.env.
 *
 * - The invite cookie SIGNS with the current AUTH_SECRET only, and READS with the rotation list
 *   (current + AUTH_SECRET_PREVIOUS), so a cookie issued just before a key rotation still redeems.
 * - The IP salt falls back to a key derived from AUTH_SECRET when EXPERT_PREREG_IP_SALT is unset.
 *   Rotating AUTH_SECRET then changes every new IP hash (measured below).
 */

const CURRENT = 'ng521-current-signing-key-0123456789abcdef';
const PREVIOUS = 'ng521-previous-signing-key-fedcba9876543210';
const OTHER = 'ng521-unrelated-key-aaaaaaaaaaaaaaaaaaaaaa';
const IP = '203.0.113.7';

const ENV_KEYS = ['AUTH_SECRET', 'AUTH_SECRET_PREVIOUS', 'NEXTAUTH_SECRET', 'EXPERT_PREREG_IP_SALT'] as const;
const saved: Record<string, string | undefined> = {};

const jar = vi.hoisted(() => ({
  values: new Map<string, string>(),
  sets: [] as Array<{ name: string; value: string }>,
}));

vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => {
      const value = jar.values.get(name);
      return value === undefined ? undefined : { value };
    },
    set: (name: string, value: string) => {
      jar.sets.push({ name, value });
      jar.values.set(name, value);
    },
    delete: (name: string) => {
      jar.values.delete(name);
    },
  }),
}));

vi.mock('../src/lib/db', () => ({ prisma: {} }));

function setEnv(values: Partial<Record<(typeof ENV_KEYS)[number], string>>) {
  for (const key of ENV_KEYS) {
    const value = values[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

const INVITE = { code: 'AGENCY-ABC', acknowledgement: 'ack-token', locale: 'tr' };

beforeEach(() => {
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  jar.values.clear();
  jar.sets.length = 0;
  vi.resetModules();
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

describe('registration invite cookie: decoding with the rotation list', () => {
  test('a cookie signed with the previous key is accepted while it is in the list', async () => {
    const { encodeRegistrationInvite, decodeRegistrationInvite } = await import('../src/lib/agency/registration-invite-cookie');
    const value = encodeRegistrationInvite(INVITE, PREVIOUS);
    expect(decodeRegistrationInvite(value, [CURRENT, PREVIOUS])).toEqual({ status: 'ok', invite: INVITE });
  });

  test('a cookie signed with the previous key is refused once the previous key is gone', async () => {
    const { encodeRegistrationInvite, decodeRegistrationInvite } = await import('../src/lib/agency/registration-invite-cookie');
    const value = encodeRegistrationInvite(INVITE, PREVIOUS);
    expect(decodeRegistrationInvite(value, [CURRENT])).toEqual({ status: 'invalid' });
    expect(decodeRegistrationInvite(value, CURRENT)).toEqual({ status: 'invalid' });
  });

  test('a cookie signed with the current key is accepted by the list', async () => {
    const { encodeRegistrationInvite, decodeRegistrationInvite } = await import('../src/lib/agency/registration-invite-cookie');
    const value = encodeRegistrationInvite(INVITE, CURRENT);
    expect(decodeRegistrationInvite(value, [CURRENT, PREVIOUS])).toEqual({ status: 'ok', invite: INVITE });
  });

  test('a cookie signed with an unknown key is refused by the whole list', async () => {
    const { encodeRegistrationInvite, decodeRegistrationInvite } = await import('../src/lib/agency/registration-invite-cookie');
    const value = encodeRegistrationInvite(INVITE, OTHER);
    expect(decodeRegistrationInvite(value, [CURRENT, PREVIOUS])).toEqual({ status: 'invalid' });
  });
});

describe('registration invite cookie: read and write through env.ts', () => {
  test('the cookie is written with the CURRENT key only', async () => {
    setEnv({ AUTH_SECRET: CURRENT, AUTH_SECRET_PREVIOUS: PREVIOUS });
    const { setRegistrationInviteCookie } = await import('../src/lib/agency/registration-invite-cookie');
    const { decodeRegistrationInvite } = await import('../src/lib/agency/registration-invite-cookie');
    await setRegistrationInviteCookie(INVITE);
    expect(jar.sets).toHaveLength(1);
    const written = jar.sets[0]!.value;
    expect(decodeRegistrationInvite(written, CURRENT)).toEqual({ status: 'ok', invite: INVITE });
    expect(decodeRegistrationInvite(written, PREVIOUS)).toEqual({ status: 'invalid' });
  });

  test('a cookie issued before the rotation still redeems while AUTH_SECRET_PREVIOUS is set', async () => {
    // env.ts reads process.env at import: set the keys first, then load fresh modules.
    setEnv({ AUTH_SECRET: CURRENT, AUTH_SECRET_PREVIOUS: PREVIOUS });
    vi.resetModules();
    const { encodeRegistrationInvite, readRegistrationInvite } = await import('../src/lib/agency/registration-invite-cookie');
    jar.values.set('fabrika_registration_invite', encodeRegistrationInvite(INVITE, PREVIOUS));
    await expect(readRegistrationInvite()).resolves.toEqual({ status: 'ok', invite: INVITE });
  });

  test('the same cookie is refused once AUTH_SECRET_PREVIOUS is removed', async () => {
    const { encodeRegistrationInvite } = await import('../src/lib/agency/registration-invite-cookie');
    jar.values.set('fabrika_registration_invite', encodeRegistrationInvite(INVITE, PREVIOUS));
    setEnv({ AUTH_SECRET: CURRENT });
    vi.resetModules();
    const { readRegistrationInvite } = await import('../src/lib/agency/registration-invite-cookie');
    await expect(readRegistrationInvite()).resolves.toEqual({ status: 'invalid' });
  });

  test('the legacy NEXTAUTH_SECRET name signs and reads when AUTH_SECRET is blank', async () => {
    setEnv({ AUTH_SECRET: '   ', NEXTAUTH_SECRET: CURRENT });
    const { setRegistrationInviteCookie, readRegistrationInvite } = await import('../src/lib/agency/registration-invite-cookie');
    await setRegistrationInviteCookie(INVITE);
    await expect(readRegistrationInvite()).resolves.toEqual({ status: 'ok', invite: INVITE });
  });
});

describe('expert pre-registration IP salt: rotation effect (NG-521 measurement)', () => {
  test('with EXPERT_PREREG_IP_SALT set, rotating AUTH_SECRET leaves the IP hash unchanged', async () => {
    const SALT = 'ng521-dedicated-ip-salt-0123456789abcdef';
    const { expertPreRegIpSalt, hashExpertIp } = await import('../src/lib/expert-prereg/server/register');
    const before = hashExpertIp(IP, expertPreRegIpSalt(SALT, CURRENT));
    const after = hashExpertIp(IP, expertPreRegIpSalt(SALT, PREVIOUS));
    expect(before).not.toBeNull();
    expect(after).toBe(before);
  });

  test('without EXPERT_PREREG_IP_SALT, rotating AUTH_SECRET changes the IP hash, so earlier attempts fall out of the per-IP count', async () => {
    const { expertPreRegIpSalt, hashExpertIp } = await import('../src/lib/expert-prereg/server/register');
    const before = hashExpertIp(IP, expertPreRegIpSalt(undefined, CURRENT));
    const after = hashExpertIp(IP, expertPreRegIpSalt(undefined, PREVIOUS));
    expect(before).not.toBeNull();
    expect(after).not.toBe(before);
  });
});
