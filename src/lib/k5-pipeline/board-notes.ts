import type { OpportunityItem } from '@/lib/k5-pipeline/pipelineStore';

/**
 * NG-467 (NG-455 O-3): the board loads only the newest N notes of each card. This constant is the
 * one place that number lives: the loader in `opportunity-notes.ts` takes it, and the board reads
 * it to say how many notes it is showing.
 *
 * This file is client-safe on purpose: it has no runtime imports, so the board can use it without
 * pulling the server-side store into the browser bundle.
 */
export const BOARD_NOTES_PER_OPPORTUNITY = 50;

/** The number of notes on a card, including those the board did not load. */
export function noteCountOf(opp: Pick<OpportunityItem, 'noteCount' | 'notesList'>): number {
  return opp.noteCount ?? opp.notesList?.length ?? 0;
}
