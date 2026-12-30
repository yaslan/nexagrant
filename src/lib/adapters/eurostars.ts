import { logger } from '../logger';
import { createAdapterAlert, reportSchemaDrift } from './alerts';
import { SOURCE_FETCH_TIMEOUT_MS, UpstreamHttpError, withFetchRetry, type FetchRetryOptions } from './fetch-retry';
import {
  type AdapterResult,
  adapterError,
  adapterOk,
  computeAgeInDays,
  type Deadline,
  errorMessage,
  OPEN_ELIGIBILITY,
} from './schemas/common';
import {
  EUROSTARS_CALL_PATTERNS,
  EUROSTARS_CARD_PATTERN,
  EurostarsTopicSchema,
  type ManualEurostarsCall,
  parseLongDate,
  type EurostarsTopic,
} from './schemas/eurostars';

export { EurostarsTopicSchema };
export type { EurostarsTopic };

export const EUROSTARS_SOURCE = 'eurostars';

/** `dd/mm/yyyy` or `dd-mm-yyyy` → ISO at 17:00 UTC, or null when unparseable. */
function parseShortDate(dateStr: string): string | null {
  const [day, month, year] = dateStr.split(/[/-]/);
  if (!day || !month || !year) return null;
  const date = new Date(
    `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}T17:00:00Z`
  );
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export class EurostarsAdapter {
  /**
   * The old participant portal (`eurostars-eureka.eu`) answers 403 to every
   * non-browser client, so the EUREKA programme page is the working source.
   * Override with `K1_EUROSTARS_URL` if the network moves it again.
   */
  private callsUrl =
    process.env.K1_EUROSTARS_URL ?? 'https://eurekanetwork.org/programmes/eurostars/';

  /** Pure — parses a captured page, so it is unit-testable without the network. */
  parseCallsFromHtml(html: string, now: Date = new Date()): EurostarsTopic[] {
    const byIdentifier = new Map<string, EurostarsTopic>();

    // Primary: "Deadline 10 September 2026 … Eurostars Call 11 for projects".
    EUROSTARS_CARD_PATTERN.lastIndex = 0;
    for (const match of html.matchAll(EUROSTARS_CARD_PATTERN)) {
      const [, day, month, year, callNumber] = match;
      if (!day || !month || !year || !callNumber) continue;

      const deadlineAt = parseLongDate(day, month, year);
      const identifier = `EUROSTARS-CALL-${callNumber}`;
      const topic = this.buildTopic({ identifier, deadlineAt, now });
      if (topic) byIdentifier.set(identifier, topic);
    }

    // Fallback: legacy call codes such as "EUROSTARS-2026-01".
    if (byIdentifier.size === 0) {
      for (const pattern of EUROSTARS_CALL_PATTERNS) {
        pattern.lastIndex = 0;
        for (const match of html.matchAll(pattern)) {
          const identifier = match[0].trim().replace(/\s/g, '-').toUpperCase();
          const deadlineMatch = html.match(
            new RegExp(
              `${identifier.replace(/[-\s]/g, '[-\\s]')}[^]*?(?:deadline|closing date)[:\\s]+(?:\\w+\\s+)?(\\d{1,2}[/-]\\d{1,2}[/-]\\d{4})`,
              'i'
            )
          );
          const deadlineAt = deadlineMatch?.[1] ? parseShortDate(deadlineMatch[1]) : null;
          const topic = this.buildTopic({ identifier, deadlineAt, now, html });
          if (topic) byIdentifier.set(identifier, topic);
        }
      }
    }

    return [...byIdentifier.values()];
  }

  /**
   * Manual entry path (NG-652, option E): one call copied by hand from an
   * official notice. Same normalisation as a scraped call, so the K1 upsert and
   * the status rule (CLOSED once the deadline has passed) stay in one place.
   * Returns null when the entry fails the schema — the caller reports it.
   */
  topicFromManualCall(entry: ManualEurostarsCall, now: Date = new Date()): EurostarsTopic | null {
    const identifier = `EUROSTARS-CALL-${entry.callNumber}`;
    return this.buildTopic({
      identifier,
      deadlineAt: new Date(entry.deadlineAt).toISOString(),
      now,
      sourceUrl: entry.sourceUrl,
      opensAt: entry.opensAt ? new Date(entry.opensAt).toISOString() : null,
    });
  }

  private buildTopic(args: {
    identifier: string;
    deadlineAt: string | null;
    now: Date;
    html?: string;
    sourceUrl?: string;
    /** Manual entries only: the opening instant, or null when the notice does not give one. */
    opensAt?: string | null;
  }): EurostarsTopic | null {
    const { identifier, deadlineAt, now, html, sourceUrl, opensAt = null } = args;

    let status: 'FORTHCOMING' | 'OPEN' | 'CLOSED' = 'OPEN';
    if (deadlineAt) {
      if (new Date(deadlineAt).getTime() < now.getTime()) status = 'CLOSED';
      else if (opensAt && new Date(opensAt).getTime() > now.getTime()) status = 'FORTHCOMING';
      else status = 'OPEN';
    } else if (html) {
      const statusMatch = html.match(
        new RegExp(`${identifier.replace(/[-\s]/g, '[-\\s]')}[^]*?(?:open|closed|forthcoming)`, 'i')
      );
      const statusText = statusMatch?.[0].toLowerCase() ?? '';
      if (statusText.includes('forthcoming')) status = 'FORTHCOMING';
      else if (statusText.includes('closed')) status = 'CLOSED';
    }

    const deadlines: Deadline[] = deadlineAt
      ? [{ stage: 1, at: deadlineAt, tz: 'Europe/Brussels' }]
      : [];

    const parsed = EurostarsTopicSchema.safeParse({
      identifier,
      title: `Eurostars Call ${identifier.replace(/^EUROSTARS-(CALL-)?/, '')}`,
      callIdentifier: identifier,
      callTitle: `Eurostars Call ${identifier.replace(/^EUROSTARS-(CALL-)?/, '')}`,
      status,
      typeOfAction: 'Research & Innovation',
      frameworkProgramme: 'EUROSTARS',
      isLumpSum: false,
      // Eurostars runs a single full-proposal submission per cut-off.
      isTwoStage: false,
      deadlines,
      nextDeadlineAt: deadlineAt,
      plannedOpeningDate: opensAt,
      ageInDays: computeAgeInDays(null, now),
      eligibility: {
        ...OPEN_ELIGIBILITY,
        notes:
          'Eurostars consortium: EUREKA member and associated countries — no single-country restriction',
      },
      keywords: ['research', 'innovation', 'eurostars', 'eureka', 'sme'],
      description:
        'Eurostars supports transnational R&D projects driven by SMEs in cooperation with research organisations',
      sourceUrl: sourceUrl ?? this.callsUrl,
    });

    if (!parsed.success) {
      logger.warn(`[EurostarsAdapter] Failed to parse call ${identifier}: ${parsed.error.message}`);
      return null;
    }
    return parsed.data;
  }

  /**
   * Primary K1 entry point. Never throws — a blocked or restructured page comes
   * back as `{ status: 'error', reason, topicsProcessed: 0 }`.
   */
  async fetchEurostarsTopics(options: FetchRetryOptions = {}): Promise<AdapterResult<EurostarsTopic>> {
    try {
      logger.info('[EurostarsAdapter] Fetching Eurostars calls');

      const html = await withFetchRetry(
        'EurostarsAdapter',
        async () => {
          const response = await fetch(this.callsUrl, {
            headers: { 'User-Agent': 'NexaGrant/1.0' },
            signal: AbortSignal.timeout(options.timeoutMs ?? SOURCE_FETCH_TIMEOUT_MS),
          });
          if (!response.ok) throw new UpstreamHttpError(response.status, response.statusText);
          return response.text();
        },
        options
      );
      const topics = this.parseCallsFromHtml(html);
      logger.info(`[EurostarsAdapter] Fetched ${topics.length} Eurostars calls`);

      // A 200 page with no recognizable call id means the markup changed.
      const schemaDrift =
        topics.length === 0
          ? ['Eurostars page returned 200 but matched no known call-id pattern']
          : [];
      await reportSchemaDrift(EUROSTARS_SOURCE, schemaDrift);

      return adapterOk(EUROSTARS_SOURCE, topics, schemaDrift);
    } catch (error) {
      const reason = errorMessage(error);
      logger.error('[EurostarsAdapter] Error fetching Eurostars calls:', error);
      await createAdapterAlert(
        EUROSTARS_SOURCE,
        'error',
        `Failed to fetch Eurostars calls: ${reason}`,
        undefined,
        `${EUROSTARS_SOURCE}:fetch-failed`
      );
      return adapterError<EurostarsTopic>(EUROSTARS_SOURCE, reason);
    }
  }

  /** Back-compatible plain list. */
  async fetchTopics(): Promise<EurostarsTopic[]> {
    const result = await this.fetchEurostarsTopics();
    return result.topics;
  }
}
