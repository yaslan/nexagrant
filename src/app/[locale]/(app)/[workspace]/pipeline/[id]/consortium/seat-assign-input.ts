import { z } from 'zod';

/**
 * NG-18 (7): the organisation id an invite is sent for. A partner candidate has no CORDIS id, so
 * null, undefined or a blank string is refused here, before any write.
 */
export const assignSeatInput = z.object({ organizationId: z.string().trim().min(1) });
