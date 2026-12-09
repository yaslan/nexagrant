import { prisma } from '@/lib/db';
import { logger } from '@/lib/logger';

/**
 * NG-97 — the switch that lets the app send a first message at all. PlatformSetting row
 * `first_message_send_enabled`. Fail closed in every direction:
 *   - no row, a value other than the JSON `true`, or a read error → OFF;
 *   - the row is not seeded by any migration, so a fresh database cannot send.
 * Turning it on in production is a publish step and needs the owner's approval (lawyer
 * answer 8, 2026-12-08: "Canlıda ayarı açmak ayrıca patron onayı ister").
 */
export const FIRST_MESSAGE_SEND_SETTING = 'first_message_send_enabled';

export function isFirstMessageSendOn(value: unknown): boolean {
  return value === true;
}

export async function readFirstMessageSendEnabled(): Promise<boolean> {
  try {
    const row = await prisma.platformSetting.findUnique({
      where: { key: FIRST_MESSAGE_SEND_SETTING },
      select: { value: true },
    });
    return isFirstMessageSendOn(row?.value);
  } catch (error) {
    logger.error('[first-message-send] could not read the switch; sending stays off', {
      error: error instanceof Error ? error.name : 'unknown',
    });
    return false;
  }
}
