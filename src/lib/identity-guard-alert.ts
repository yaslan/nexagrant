import { isIdentityGuardRefusal } from './identity-guard';
import { recordAlert } from './observability/system-alert';

/**
 * NG-126 O-2 — turns a refused identity-table write (identity_write_guard trigger
 * or a missing table grant: both arrive as SQLSTATE 42501) into a SystemAlert.
 *
 * Never throws. The sign-in that hit the refusal must continue whatever happens
 * on the alert path, so a failing alert write is logged (without its message,
 * which can carry a connection string) and swallowed.
 */
export const IDENTITY_REFUSAL_ALERT_TEXT =
  'kimlik tablosu yazımı reddedildi (guard veya izin): Account satırı yazılamadı, giriş sürdü';

export const IDENTITY_REFUSAL_DEDUPE_KEY = 'identity-guard:account-link';

type RecordAlertFn = typeof recordAlert;

/** Returns true when an alert was recorded for a refusal; false otherwise. */
export async function alertIdentityWriteRefused(
  error: unknown,
  provider: string,
  record: RecordAlertFn = recordAlert
): Promise<boolean> {
  if (!isIdentityGuardRefusal(error)) return false;
  try {
    await record({
      level: 'error',
      source: 'identity-guard',
      message: IDENTITY_REFUSAL_ALERT_TEXT,
      meta: { provider },
      dedupeKey: IDENTITY_REFUSAL_DEDUPE_KEY,
    });
    return true;
  } catch {
    console.error('[identity-guard] SystemAlert yazılamadı; giriş sürüyor');
    return false;
  }
}
