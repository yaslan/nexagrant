/**
 * Call detail contract (NG-47 / BE-06).
 *
 * The plain shapes the call detail screen (NG-13, `src/components/calls/CallDetailSections.tsx`)
 * reads from the server: the archived documents of a topic, the tenant's AI summary of it, and
 * the preparation-time warning. Producer: `src/lib/calls/*` (server) and the route handlers under
 * `src/app/api/topics/[identifier]/`. Every instant is a UTC ISO string.
 *
 * Shapes match the NG-13 props as they are in PR #483:
 *   - `AiSummaryBox({ summary: CallAiSummary | null })` — `CallAiSummaryView` is a superset of the
 *     component's `CallAiSummary` ({ text, source, modelVersion, generatedAt }); pass it as is.
 *   - `PrepWarning({ message: string | null })` — the server decides *whether* to warn
 *     (`CallPrepWarning | null`); the page turns it into the message with
 *     `prepWarningMessage(warning, t)` from `src/lib/calls/prep-warning.ts`, so the text stays in
 *     messages/*.json (CLAUDE.md rule 8) and nothing is hard-coded on either side.
 */

/** The document kinds an archived call document can have (CHECK constraint in the migration). */
export const CALL_DOCUMENT_KINDS = [
  'CALL_TEXT',
  'WORK_PROGRAMME',
  'FAQ',
  'TEMPLATE',
  'ANNEX',
  'GUIDE',
  'OTHER',
] as const;
export type CallDocumentKind = (typeof CALL_DOCUMENT_KINDS)[number];

/** One archived document of a topic. */
export interface CallDocumentView {
  id: string;
  name: string;
  kind: CallDocumentKind;
  /** Where the platform took the document from. */
  sourceUrl: string;
  /** The archived copy, when one was made; null otherwise. */
  storageUrl: string | null;
  /** UTC ISO instant the platform took the document. */
  retrievedAt: string;
}

/**
 * The label every AI summary carries. A single value on purpose: an AI summary is a draft /
 * internal pre-assessment, never a verdict (ADR-005, CLAUDE.md "Yapma"). The database enforces
 * the same value with a CHECK constraint.
 */
export const CALL_AI_SUMMARY_LABEL = 'DRAFT' as const;
export type CallAiSummaryLabel = typeof CALL_AI_SUMMARY_LABEL;

/** The tenant's AI summary of one topic, as the screen shows it. */
export interface CallAiSummaryView {
  /** Always 'DRAFT'. The UI shows its own "Taslak / Draft" badge and must not hide it. */
  label: CallAiSummaryLabel;
  text: string;
  /** Human-readable source: the topic's source URL, or "SEDIA <identifier>". */
  source: string;
  /** "sha256:<16 hex>" of the exact source data sent to the model (kaynak sürümü). */
  sourceVersion: string;
  /** Model id as the provider reported it. */
  modelVersion: string;
  /** UTC ISO instant of generation. */
  generatedAt: string;
  locale: 'tr' | 'en';
  /**
   * True when the topic's source data changed since this summary was written: the summary is
   * shown, with a note that it was made from an older version. Regenerating is the user's choice.
   */
  stale: boolean;
}

/** Why the preparation-time warning fired. */
export type CallPrepWarningReason =
  /** Fewer calendar days left (in the deadline's own zone) than the threshold. */
  | 'SHORT_PREPARATION';

/** The preparation-time warning for one topic; the producer returns null when there is none. */
export interface CallPrepWarning {
  reason: CallPrepWarningReason;
  /** Whole calendar days from today to the deadline day, both read in `deadlineTz`. 0 = today. */
  daysLeft: number;
  /** The threshold the warning compares against. */
  thresholdDays: number;
  /** UTC ISO instant of the deadline the warning is about (the next upcoming stage). */
  deadlineAt: string;
  /** IANA zone the deadline is published in (usually Europe/Brussels); null when the source names none. */
  deadlineTz: string | null;
  /** Stage number of that deadline (1 for single-stage topics). */
  stage: number;
}

/** Everything the call detail screen reads in one response (GET /api/topics/[identifier]/detail). */
export interface CallDetailData {
  topicIdentifier: string;
  documents: CallDocumentView[];
  aiSummary: CallAiSummaryView | null;
  prepWarning: CallPrepWarning | null;
}
