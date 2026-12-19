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

type IdentitySource = { SUPERADMIN_EMAIL?: string | undefined; SUPERADMIN_NAME?: string | undefined };

/**
 * Returns the superadmin identity, or throws {@link SuperadminIdentityMissingError} naming every
 * missing key. Blank values count as missing (the env schema already maps blank to unset).
 * Pure: `source` defaults to the validated env and is injected in tests.
 */
export function readSuperadminIdentity(source: IdentitySource = env): SuperadminIdentity {
  const missing: string[] = [];
  const email = source.SUPERADMIN_EMAIL?.trim();
  const name = source.SUPERADMIN_NAME?.trim();
  if (!email) missing.push('SUPERADMIN_EMAIL');
  if (!name) missing.push('SUPERADMIN_NAME');
  if (!email || !name) throw new SuperadminIdentityMissingError(missing);
  return { email, name };
}
