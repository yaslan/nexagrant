/**
 * High-performance Translation Utility for EU Funding Calls & Topics
 * Translates English call titles and summaries into Turkish (and other target languages)
 * with in-memory LRU caching and fallback protection.
 *
 * Provider order: DeepL when `DEEPL_API_KEY` is set, otherwise (or when DeepL
 * refuses, is over quota, or fails) the free MyMemory service.
 */

import { env } from '@/lib/env';
import { logger } from '@/lib/logger';

const translationCache = new Map<string, string>();

/** Timeout of one DeepL call. DeepL answers a short text in well under a second. */
const DEEPL_TIMEOUT_MS = 5000;

/**
 * How long DeepL is skipped (calls go to MyMemory only) after each kind of refusal.
 * 456 = monthly quota exhausted: long. 403 = key rejected or wrong host: long.
 * 429 = per-second rate limit: short. 5xx, timeout or network error: a minute, so a
 * down service is not retried for every text of a batch (NG-493 Ö2, Ö3).
 */
export const DEEPL_QUOTA_PAUSE_MS = 10 * 60_000;
export const DEEPL_REJECTED_PAUSE_MS = 10 * 60_000;
export const DEEPL_RATE_PAUSE_MS = 30_000;
export const DEEPL_ERROR_PAUSE_MS = 60_000;

let deeplPausedUntil = 0;
let deeplRejectedWarned = false;

/** Skips DeepL until `now + ms`; a later pause never shortens an earlier, longer one. */
function pauseDeepl(ms: number, now = Date.now()): void {
  deeplPausedUntil = Math.max(deeplPausedUntil, now + ms);
}

/** Test seam: forget a DeepL pause so one test's refusal does not leak into the next. */
export function resetDeeplPause(): void {
  deeplPausedUntil = 0;
  deeplRejectedWarned = false;
}

/**
 * The DeepL endpoint for a key. A Free key ends in `:fx` and goes to the Free host;
 * any other key is a Pro key and goes to the Pro host. Surrounding whitespace is ignored.
 */
export function deeplEndpoint(apiKey: string): string {
  return apiKey.trim().endsWith(':fx')
    ? 'https://api-free.deepl.com/v2/translate'
    : 'https://api.deepl.com/v2/translate';
}

/**
 * One DeepL call. Returns the translation, or `null` when DeepL gives none (refused,
 * quota, timeout, network or malformed answer); the caller then uses MyMemory. The key
 * is sent only in the Authorization header. Nothing here logs or rethrows, so the key
 * cannot reach a log line or an error message.
 */
async function translateWithDeepl(
  trimmed: string,
  targetLang: string,
  apiKey: string,
  signal?: AbortSignal
): Promise<string | null> {
  if (Date.now() < deeplPausedUntil) return null;
  const key = apiKey.trim();
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), DEEPL_TIMEOUT_MS);
  const cancel = () => controller.abort();
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    const res = await fetch(deeplEndpoint(key), {
      method: 'POST',
      headers: {
        Authorization: `DeepL-Auth-Key ${key}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        text: trimmed,
        source_lang: 'EN',
        target_lang: targetLang.toUpperCase(),
      }),
      signal: controller.signal,
    });
    if (res.status === 456) {
      pauseDeepl(DEEPL_QUOTA_PAUSE_MS);
      return null;
    }
    if (res.status === 429) {
      pauseDeepl(DEEPL_RATE_PAUSE_MS);
      return null;
    }
    if (res.status === 403) {
      pauseDeepl(DEEPL_REJECTED_PAUSE_MS);
      // Once per process, and never with the key: the operator sees why DeepL is idle.
      if (!deeplRejectedWarned) {
        deeplRejectedWarned = true;
        logger.warn('DeepL rejected the request (HTTP 403): check DEEPL_API_KEY and its plan (Free keys end in :fx). MyMemory is used meanwhile.');
      }
      return null;
    }
    if (!res.ok) {
      pauseDeepl(DEEPL_ERROR_PAUSE_MS);
      return null;
    }
    const data: unknown = await res.json();
    const first = (data as { translations?: Array<{ text?: unknown }> } | null)?.translations?.[0];
    const text = first?.text;
    if (typeof text !== 'string' || !text.trim()) return null;
    // Provider evidence for operators: the provider and the size only, never the text or key.
    logger.info(`translation: provider=deepl target=${targetLang.toUpperCase()} chars=${trimmed.length}`);
    return text;
  } catch (err) {
    // A client that gave up is not a DeepL failure: no pause and no log for it.
    if (!signal?.aborted) {
      pauseDeepl(DEEPL_ERROR_PAUSE_MS);
      // Operator evidence: the error type only. The message can echo the key, so it is never logged.
      const kind = err instanceof Error ? err.name : 'unknown';
      logger.warn(
        `translation: deepl failed (${kind}); deepl paused ${DEEPL_ERROR_PAUSE_MS / 1000}s, using mymemory`
      );
    }
    return null;
  } finally {
    clearTimeout(timeoutId);
    signal?.removeEventListener('abort', cancel);
  }
}

/**
 * Bounds on the free translation service (TASK-MUN66T2HM4A4E O-1). The cache is
 * capped so a stream of distinct titles cannot grow the heap without end (Map
 * keeps insertion order, so the oldest entry goes first), and at most
 * {@link MAX_CONCURRENT_TRANSLATIONS} outbound calls run at once across the
 * whole process, however many requests are translating.
 */
export const TRANSLATION_CACHE_MAX_ENTRIES = 5000;
export const MAX_CONCURRENT_TRANSLATIONS = 8;

let activeTranslations = 0;
const translationQueue: Array<() => void> = [];

/**
 * Runs `run` in one of the shared slots. A waiter whose `signal` fires leaves the
 * queue at once and never gets a slot, so a request the client has given up on
 * (or whose time budget ran out) stops holding a place in front of live ones
 * (TASK-MUS7OVUMOJZP3).
 */
async function withTranslationSlot<T>(run: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  if (activeTranslations >= MAX_CONCURRENT_TRANSLATIONS) {
    await new Promise<void>((resolve, reject) => {
      const drop = () => {
        const at = translationQueue.indexOf(wake);
        if (at === -1) return;
        translationQueue.splice(at, 1);
        reject(signal?.reason);
      };
      function wake() {
        signal?.removeEventListener('abort', drop);
        resolve();
      }
      translationQueue.push(wake);
      signal?.addEventListener('abort', drop, { once: true });
    });
  } else {
    activeTranslations++;
  }
  try {
    // The signal can fire after `wake` took the abort listener off but before this
    // line runs; `run` would then listen on an already-aborted signal and never hear it.
    signal?.throwIfAborted();
    return await run();
  } finally {
    const next = translationQueue.shift();
    // The slot passes straight to the next waiter, so the count only drops when nobody waits.
    if (next) next();
    else activeTranslations--;
  }
}

function cacheTranslation(key: string, value: string): void {
  if (translationCache.size >= TRANSLATION_CACHE_MAX_ENTRIES && !translationCache.has(key)) {
    const oldest = translationCache.keys().next().value;
    if (oldest !== undefined) translationCache.delete(oldest);
  }
  translationCache.set(key, value);
}

/** Test seam: the live counters, so a test can prove the bounds hold. */
export function translationStats(): { cacheSize: number; active: number; queued: number } {
  return { cacheSize: translationCache.size, active: activeTranslations, queued: translationQueue.length };
}

/**
 * After MyMemory refuses for quota (HTTP 429, or its "MYMEMORY WARNING" text),
 * no further calls go out for a while (FO-204). The first pause is short so a
 * Turkish list comes back soon after the quota resets; when the single probe call
 * after the pause is refused again, the pause doubles up to the cap.
 */
export const TRANSLATION_QUOTA_PAUSE_FIRST_MS = 60_000;
export const TRANSLATION_QUOTA_PAUSE_MAX_MS = 10 * 60_000;
let quotaPausedUntil = 0;
let quotaPauseMs = 0;
let quotaProbing = false;

/**
 * A refusal while the pause runs (a call sent before the pause) does not extend
 * it. A refusal after the pause ended is the probe failing, so the pause doubles.
 */
function pauseForQuota(now = Date.now()): void {
  if (now < quotaPausedUntil) return;
  quotaPauseMs =
    quotaPauseMs === 0
      ? TRANSLATION_QUOTA_PAUSE_FIRST_MS
      : Math.min(quotaPauseMs * 2, TRANSLATION_QUOTA_PAUSE_MAX_MS);
  quotaPausedUntil = now + quotaPauseMs;
  quotaProbing = false;
}

/** A translation came back: the service works, so the pause and its backoff are forgotten. */
function recoverFromQuota(): void {
  quotaPausedUntil = 0;
  quotaPauseMs = 0;
  quotaProbing = false;
}

/**
 * Decides whether a call may go out. While paused, nothing does. Once the pause
 * ends exactly one call goes out as the probe; the others wait for its answer.
 * Returns `null` for "do not call", otherwise whether this call is the probe.
 */
function claimQuotaCall(now = Date.now()): { probe: boolean } | null {
  if (now < quotaPausedUntil || quotaProbing) return null;
  if (quotaPausedUntil === 0) return { probe: false };
  quotaProbing = true;
  return { probe: true };
}

/** True while the service is paused after a quota refusal. */
export function translationQuotaPaused(now = Date.now()): boolean {
  return now < quotaPausedUntil;
}

/** Test seam: forget a pause so one test's refusal does not leak into the next. */
export function resetTranslationQuotaPause(): void {
  recoverFromQuota();
}

/**
 * Common EU Funding Terms Dictionary for fast & high-quality Turkish translations
 */
const EU_DICTIONARY: Record<string, string> = {
  'MSCA COFUND 2027': 'MSCA COFUND 2027 Doktora ve Postdoktora Programı',
  'Climate Change Adaptation': 'İklim Değişikliğine Uyum ve Dayanıklılık',
  'Digital democracy': 'Dijital Demokrasi ve Yönetişim',
  'Digital democracy and civic engagement': 'Dijital Demokrasi ve Sivil Katılım',
  'Quantum computing algorithms for SMEs': 'KOBİ\'ler ve Derin Teknoloji İçin Kuantum Hesaplama Algoritmaları',
  'Advanced AI solutions for climate modeling': 'İklim Modellemesi ve Risk Tahmini İçin İleri Düzey YZ Çözümleri',
  'Civil Security for Society': 'Toplum İçin Sivil Güvenlik',
  'Culture, creativity and inclusive society': 'Kültür, Yaratıcılık ve Kapsayıcı Toplum',
  'Food, Bioeconomy, Natural Resources, Agriculture and Environment': 'Gıda, Biyoekonomi, Doğal Kaynaklar, Tarım ve Çevre',
  'Digital, Industry and Space': 'Dijital, Sanayi ve Uzay',
  'Climate, Energy and Mobility': 'İklim, Enerji ve Mobilite',
  'Health': 'Sağlık',
  'European Innovation Council': 'Avrupa İnovasyon Konseyi (EIC)',
};

/**
 * Translates a single text string from English to target language (default Turkish 'tr').
 * Falls back to the original text when no translation comes back.
 */
export async function translateText(
  text: string,
  targetLang = 'tr',
  signal?: AbortSignal
): Promise<string> {
  return (await translateTextOrNull(text, targetLang, signal)) ?? text;
}

/**
 * The translation, or `null` when the service gave none (quota, timeout, cancel).
 */
async function translateTextOrNull(
  text: string,
  targetLang = 'tr',
  signal?: AbortSignal
): Promise<string | null> {
  if (!text || !text.trim() || targetLang === 'en') {
    return text;
  }

  const trimmed = text.trim();
  const cacheKey = `${targetLang}:${trimmed}`;

  // 1. Check in-memory cache
  if (translationCache.has(cacheKey)) {
    return translationCache.get(cacheKey)!;
  }

  // 2. Check EU dictionary exact match
  if (targetLang === 'tr' && EU_DICTIONARY[trimmed]) {
    const translated = EU_DICTIONARY[trimmed];
    cacheTranslation(cacheKey, translated);
    return translated;
  }

  // 3. One call per text at a time: a second caller asking for the same text while the
  // first is in flight waits for that answer instead of sending its own (NG-486 B5).
  // The shared call runs on the first caller's signal; if that caller gives up, the
  // others get no translation for this text and it is not cached.
  const pending = inFlight.get(cacheKey);
  if (pending) return pending;
  const call = fetchFromService(trimmed, targetLang, signal).finally(() => {
    inFlight.delete(cacheKey);
  });
  inFlight.set(cacheKey, call);
  return call;
}

/** Text in flight to the service, by cache key, so a second caller shares the call. */
const inFlight = new Map<string, Promise<string | null>>();

/** One outbound call through the shared slots and the quota gate. Caches a good answer. */
async function fetchFromService(
  trimmed: string,
  targetLang: string,
  signal?: AbortSignal
): Promise<string | null> {
  try {
    const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(trimmed)}&langpair=en|${targetLang}`;
    const translated = await withTranslationSlot(async () => {
      // DeepL first when a key is configured. A null answer (refused, quota, failure)
      // falls through to MyMemory below, so the batch still gets its translations.
      const apiKey = env.DEEPL_API_KEY?.trim();
      if (apiKey) {
        const viaDeepl = await translateWithDeepl(trimmed, targetLang, apiKey, signal);
        if (viaDeepl !== null) return viaDeepl;
      }
      // The client gave up while DeepL answered: no MyMemory call (and no quota) for a
      // request nobody waits for. An already-aborted signal would not fire the listener.
      signal?.throwIfAborted();
      // Checked inside the slot too, so calls already queued behind a refusal do not go out.
      const claim = claimQuotaCall();
      if (claim === null) return null;
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 3000);
      const cancel = () => controller.abort();
      signal?.addEventListener('abort', cancel, { once: true });
      try {
        const res = await fetch(url, { signal: controller.signal });
        if (res.status === 429) {
          pauseForQuota();
          return null;
        }
        if (!res.ok) return null;
        const data = await res.json();
        const text: unknown = data.responseData?.translatedText;
        if (typeof text !== 'string') return null;
        // MyMemory answers an exhausted quota with a 200 whose text is a warning, not a translation.
        if (text.includes('MYMEMORY WARNING')) {
          pauseForQuota();
          return null;
        }
        recoverFromQuota();
        logger.info(`translation: provider=mymemory target=${targetLang.toUpperCase()} chars=${trimmed.length}`);
        return text;
      } finally {
        clearTimeout(timeoutId);
        signal?.removeEventListener('abort', cancel);
        // A probe that ended without a quota answer (timeout, error) frees the next probe.
        if (claim.probe) quotaProbing = false;
      }
    }, signal);

    if (translated && !translated.includes('QUERY LENGTH LIMIT EXCEEDED')) {
      cacheTranslation(`${targetLang}:${trimmed}`, translated);
      return translated;
    }
  } catch {
    // Network or timeout error -> reported as no translation below
  }

  // No translation: the service failed, was over quota, or the call was cancelled.
  return null;
}

/**
 * Longest piece sent to MyMemory in one call. Its free tier refuses longer queries
 * ("QUERY LENGTH LIMIT EXCEEDED"), which is why a description used to be skipped
 * outright above 500 characters (NG-486). Kept under that limit with a margin.
 */
export const TRANSLATION_CHUNK_MAX_CHARS = 400;

/**
 * Cost cap per description: at most this many source characters of one description
 * are sent to the service. The rest stays in English and is counted as `overBudget`.
 */
export const TRANSLATION_DESCRIPTION_MAX_CHARS = 4000;

/**
 * Quota guard for one batch (one `/api/cagrilar` answer): at most this many uncached
 * source characters, titles included, go to the service. Texts past it stay English
 * and count as `overBudget`. A page of long descriptions otherwise spends the free
 * MyMemory quota in one search (NG-486 B2). Cached and dictionary texts are free.
 */
export const TRANSLATION_BATCH_MAX_CHARS = 6000;

/**
 * Splits a text into pieces of at most `maxChars`, at sentence ends where possible
 * and at word boundaries for a sentence that is itself too long. Order is kept, so
 * joining the pieces with a space gives back the same words.
 */
export function splitForTranslation(text: string, maxChars = TRANSLATION_CHUNK_MAX_CHARS): string[] {
  const chunks: string[] = [];
  let current = '';

  const add = (piece: string) => {
    if (!current) {
      current = piece;
    } else if (current.length + 1 + piece.length <= maxChars) {
      current += ' ' + piece;
    } else {
      chunks.push(current);
      current = piece;
    }
  };

  for (const sentence of text.trim().split(/(?<=[.!?])\s+/)) {
    if (!sentence) continue;
    let rest = sentence;
    while (rest.length > maxChars) {
      let cut = rest.lastIndexOf(' ', maxChars);
      if (cut <= 0) cut = maxChars;
      add(rest.slice(0, cut).trim());
      rest = rest.slice(cut).trim();
    }
    if (rest) add(rest);
  }
  if (current) chunks.push(current);
  return chunks;
}

export interface TranslateBatchOptions {
  chunkMaxChars?: number;
  descriptionMaxChars?: number;
  batchMaxChars?: number;
}

/**
 * True when a text is answered without a network call: the dictionary has it, or the
 * cache does. Such a text costs nothing against the batch budget.
 */
function answeredLocally(text: string, targetLang: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || targetLang === 'en') return true;
  if (translationCache.has(`${targetLang}:${trimmed}`)) return true;
  return targetLang === 'tr' && EU_DICTIONARY[trimmed] !== undefined;
}

/** A text to translate, and whether this batch may send it (false = keep it in English). */
interface PlannedText {
  text: string;
  sent: boolean;
}

/**
 * Translates a batch of topics (titles and descriptions) into `targetLang`.
 * Once `signal` fires, queued calls are dropped, calls in flight are aborted and
 * the remaining texts come back untranslated. `untranslated` counts the texts that
 * came back in English because the service gave no translation (quota, timeout,
 * error), so the caller can tell a complete result from a partial one.
 * `overBudget` counts texts (titles and description pieces) left in English by a cost
 * cap: the per-description cap, or the per-batch budget (`batchMaxChars`).
 * The result always carries every text, translated or not; the caller decides what to show.
 */
export async function translateTopicsBatch<T extends { title: string; description?: string }>(
  topics: T[],
  targetLang = 'tr',
  signal?: AbortSignal,
  options: TranslateBatchOptions = {}
): Promise<{ items: T[]; untranslated: number; overBudget: number }> {
  if (targetLang === 'en' || !topics || topics.length === 0) {
    return { items: topics, untranslated: 0, overBudget: 0 };
  }

  const opts: Required<TranslateBatchOptions> = {
    chunkMaxChars: options.chunkMaxChars ?? TRANSLATION_CHUNK_MAX_CHARS,
    descriptionMaxChars: options.descriptionMaxChars ?? TRANSLATION_DESCRIPTION_MAX_CHARS,
    batchMaxChars: options.batchMaxChars ?? TRANSLATION_BATCH_MAX_CHARS,
  };

  // Pass 1, synchronous and in order: decide which texts go out. The budget is taken
  // here, before any call, so the batch total is fixed up front. A text asked twice in
  // this batch is counted once.
  let budgetLeft = opts.batchMaxChars;
  const planned = new Set<string>();
  const takeBudget = (text: string): boolean => {
    if (answeredLocally(text, targetLang) || planned.has(text.trim())) return true;
    if (text.trim().length > budgetLeft) return false;
    budgetLeft -= text.trim().length;
    planned.add(text.trim());
    return true;
  };

  // Pieces go in order: once one is kept English, the ones after it are too.
  const planDescription = (text: string): PlannedText[] => {
    let usedHere = 0;
    let stopped = false;
    return splitForTranslation(text, opts.chunkMaxChars).map((chunk) => {
      const sent =
        !stopped && usedHere + chunk.length <= opts.descriptionMaxChars && takeBudget(chunk);
      if (sent) usedHere += chunk.length;
      else stopped = true;
      return { text: chunk, sent };
    });
  };

  const plans = topics.map((topic) => ({
    topic,
    title: { text: topic.title, sent: takeBudget(topic.title) } as PlannedText,
    description:
      topic.description && topic.description.trim() ? planDescription(topic.description) : undefined,
  }));

  // Pass 2: send what was planned. Topics run side by side; within one topic the title
  // is answered first and the description pieces follow, so a quota refusal on the title
  // keeps the description from going out at all (as before).
  const run = async (piece: PlannedText): Promise<{ text: string; missed: number; overBudget: number }> => {
    if (!piece.sent) return { text: piece.text, missed: 0, overBudget: 1 };
    const out = await translateTextOrNull(piece.text, targetLang, signal);
    return out === null
      ? { text: piece.text, missed: 1, overBudget: 0 }
      : { text: out, missed: 0, overBudget: 0 };
  };

  const results = await Promise.all(
    plans.map(async ({ topic, title, description }) => {
      const titleOut = await run(title);
      const pieceOuts = await Promise.all((description ?? []).map(run));
      return {
        item: {
          ...topic,
          title: titleOut.text,
          description: description ? pieceOuts.map((o) => o.text).join(' ') : topic.description,
        },
        missed: titleOut.missed + pieceOuts.reduce((sum, o) => sum + o.missed, 0),
        overBudget: titleOut.overBudget + pieceOuts.reduce((sum, o) => sum + o.overBudget, 0),
      };
    })
  );

  return {
    items: results.map((r) => r.item),
    untranslated: results.reduce((sum, r) => sum + r.missed, 0),
    overBudget: results.reduce((sum, r) => sum + r.overBudget, 0),
  };
}
