/**
 * NG-577: a worker that dies in the middle of a send. Run as its own process by
 * tests/m8-outreach-send-outbox.live.test.ts, which kills it with SIGKILL while `send` is open.
 * DATABASE_URL is the fabrika_app URL, so the real `withTenant` runs under RLS. Not a test file.
 */
import { runOutreachSteps } from '@/lib/jobs/tasks/m8-outreach-steps';

const tenantId = process.env.FIXTURE_TENANT;
if (!tenantId) throw new Error('fixture: FIXTURE_TENANT is missing');

// Keeps the process alive while the send hangs.
setInterval(() => {}, 1000);

await runOutreachSteps({
  autoSend: true,
  tenantIds: [tenantId],
  moduleAccess: async () => ({ allowed: true }),
  send: async () => {
    console.log('IN_SEND');
    await new Promise<never>(() => {});
  },
});
