import { z } from 'zod';

/**
 * NG-97 — the body of POST /api/outreach/first-message. Kept out of the route file: a Next.js
 * route module may export only HTTP handlers and config, so the schema lives here and the route
 * imports it. The unit test parses it directly (approved false / missing / "true" → refused).
 *
 * `approved` is the literal `true`: the coordinator's click on the exact draft is the approval.
 * A coerced or missing value must never pass for it.
 */

const FieldText = z.string().trim().max(500);

export const FirstMessageBody = z
  .object({
    recipient: z.string().trim().email().max(320),
    subject: z.string().trim().min(1).max(200),
    html: z.string().min(1).max(100_000),
    text: z.string().max(100_000).optional(),
    approved: z.literal(true),
    fields: z.object({
      senderOrganization: FieldText,
      senderPerson: FieldText,
      dataSource: FieldText,
      purpose: FieldText,
      privacyPolicyUrl: FieldText,
    }),
  })
  .strict();

export type FirstMessageBodyInput = z.infer<typeof FirstMessageBody>;
