import trMessages from '../../../../../../../messages/tr.json';
import enMessages from '../../../../../../../messages/en.json';
import { titlesFromCatalogs } from './task-template';

/**
 * NG-626 — the T-6 template's step titles in every catalog language, computed once from the
 * catalogs. The page passes them to the browser's panel; the create action checks a step's title
 * against them. One computation, so the two never read different lists.
 */
export const TEMPLATE_TITLES = titlesFromCatalogs([trMessages, enMessages]);
