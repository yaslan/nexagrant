/**
 * Reason codes the checkout endpoint returns next to an error. The cart maps a
 * code to a sentence in the visitor's language; the English `error` text is for
 * logs and API callers only (NG-702).
 */

/** The tenant already has a subscription that has not ended; a second one would be charged as well (NG-699). */
export const SUBSCRIPTION_RUNNING_CODE = 'SUBSCRIPTION_RUNNING';
