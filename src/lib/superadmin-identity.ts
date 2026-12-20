import { z } from 'zod';
import { env } from '@/lib/env';

/**
 * NG-594. Identity of the platform superadmin that `scripts/create-superadmin.ts` creates or
 * promotes. It comes only from the environment (`SUPERADMIN_EMAIL`, `SUPERADMIN_NAME`, see
 * `.env.example`): the repository never names a real person, so the git history keeps no
 * address that a later commit could have to remove.
 */
export interface SuperadminIdentity {
  email: string;
  name: string;
}

export class SuperadminIdentityMissingError extends Error {
  constructor(public readonly missing: readonly string[]) {
    super(
      `Superadmin kimliği eksik: ${missing.join(', ')} tanımlı değil. ` +
        `Betik yönetici adresini koddan okumaz; .env dosyasına (bkz. .env.example) ` +
        `SUPERADMIN_EMAIL ve SUPERADMIN_NAME değerlerini yazıp yeniden çalıştırın.`
    );
    this.name = 'SuperadminIdentityMissingError';
  }
}

/**
 * A key is set but its value is not usable (today: not an e-mail address). Only the script that
 * uses the identity stops on it; the app's env schema accepts any string so it still boots.
 */
export class SuperadminIdentityInvalidError extends Error {
  constructor(public readonly key: string) {
    super(`${key} geçerli bir e-posta adresi değil. .env dosyasındaki değeri düzeltip yeniden çalıştırın.`);
    this.name = 'SuperadminIdentityInvalidError';
  }
}

type IdentitySource = { SUPERADMIN_EMAIL?: string | undefined; SUPERADMIN_NAME?: string | undefined };

const emailSchema = z.string().email();

/**
 * Returns the superadmin identity. Throws {@link SuperadminIdentityMissingError} naming every
 * missing key (blank counts as missing; the env schema maps blank to unset), or
 * {@link SuperadminIdentityInvalidError} when the e-mail is not an address.
 * Pure: `source` defaults to the validated env and is injected in tests.
 */
export function readSuperadminIdentity(source: IdentitySource = env): SuperadminIdentity {
  const missing: string[] = [];
  const email = source.SUPERADMIN_EMAIL?.trim();
  const name = source.SUPERADMIN_NAME?.trim();
  if (!email) missing.push('SUPERADMIN_EMAIL');
  if (!name) missing.push('SUPERADMIN_NAME');
  if (!email || !name) throw new SuperadminIdentityMissingError(missing);
  if (!emailSchema.safeParse(email).success) throw new SuperadminIdentityInvalidError('SUPERADMIN_EMAIL');
  return { email, name };
}
