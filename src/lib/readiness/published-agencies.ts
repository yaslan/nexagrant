import { errorMessage } from '@/lib/errors';
import { prisma } from '@/lib/db';
import type { PublishedRegionalProgram } from '@/core/contracts/regional-programs';
import { listPublishedRegionalPrograms } from '@/lib/regional-programs/store';
import type { ReadinessAgency } from './agency';

/** A public page does not wait longer than this for the agency list. */
export const AGENCY_READ_TIMEOUT_MS = 3_000;

/**
 * NG-636 N-1: the database cancels the read after this long, below the page's own wait. The page
 * race alone only frees the page; without this the stuck query keeps its pool connection, and
 * ten of them starve every other query on the shared pool.
 */
export const AGENCY_STATEMENT_TIMEOUT_MS = 2_000;

/**
 * The default reader: one short transaction whose statement timeout is local to it
 * (`set_config(..., true)`), so the shared pool never sees the setting.
 */
export function readPublishedWithTimeout(): Promise<PublishedRegionalProgram[]> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('statement_timeout', ${String(AGENCY_STATEMENT_TIMEOUT_MS)}, true)`;
    return listPublishedRegionalPrograms(tx);
  });
}

/**
 * Published agencies for the scorecard, the dashboard card and the municipal call page.
 * Server only. Read on every request, no cache: an agency an admin unpublishes is gone on
 * the next page load. When the registry cannot be read (error or timeout) the list is
 * empty, so the page still renders, without an agency suggestion.
 */
export async function loadPublishedAgencies(
  read: () => Promise<PublishedRegionalProgram[]> = readPublishedWithTimeout,
  timeoutMs: number = AGENCY_READ_TIMEOUT_MS,
): Promise<ReadinessAgency[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const rows = await Promise.race([
      read(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`no answer in ${timeoutMs} ms`)), timeoutMs);
      }),
    ]);
    // Picked by hand: this list is serialised into a public page.
    return rows.map(({ agencyKey, nameTr, nameEn, abbreviation, officialUrl, provinces }) => ({
      agencyKey,
      nameTr,
      nameEn,
      abbreviation,
      officialUrl,
      provinces,
    }));
  } catch (e) {
    console.warn(`[Readiness.agencies] registry read failed, no agency suggested: ${errorMessage(e)}`);
    return [];
  } finally {
    clearTimeout(timer);
  }
}
