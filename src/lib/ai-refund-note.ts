/**
 * NG-698: the end of an error text that says what happened to the AI credit. It claims the credit is
 * back only once the refund is verified; when it is not, the text makes no such claim and the refund is
 * left for reconciliation (the refund failure is already alerted by llm.ts).
 */
export function refundedNote(refunded: boolean): string {
  return refunded
    ? "the AI credit was refunded."
    : "the AI credit could not be refunded automatically and is left for reconciliation.";
}
