import { errorMessage } from '@/lib/errors';
import { listPublishedRegionalPrograms } from '@/lib/regional-programs/store';
import type { ReadinessAgency } from './agency';

/** A public page does not wait longer than this for the agency list. */
export const AGENCY_READ_TIMEOUT_MS = 3_000;

/**
 * Published agencies for the scorecard, the dashboard card and the municipal call page.
 * Server only. Read on every request, no cache: an agency an admin unpublishes is gone on
 * the next page load. When the registry cannot be read (error or timeout) the list is
 * empty, so the page still renders, without an agency suggestion.
 */
export async function loadPublishedAgencies(
  read: typeof listPublishedRegionalPrograms = listPublishedRegionalPrograms,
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
