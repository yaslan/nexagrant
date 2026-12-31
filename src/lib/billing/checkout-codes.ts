/**
 * Reason codes the checkout endpoint returns next to an error. The cart maps a
 * code to a sentence in the visitor's language; the English `error` text is for
 * logs and API callers only (NG-702).
 */

/** The amount of a line is below what the payment provider accepts (a 100% campaign). */
export const AMOUNT_BELOW_MINIMUM_CODE = 'AMOUNT_BELOW_MINIMUM';
