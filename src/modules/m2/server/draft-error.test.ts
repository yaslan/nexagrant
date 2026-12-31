import { describe, expect, it } from 'vitest';
import { classifyDraftError } from './draft-error';
import { AI_OUTPUT_SAVE_UNCONFIRMED_DIGEST, AiOutputSaveUnconfirmedError } from '@/lib/ai-refund-note';
import { InvalidTemplateSectionError } from '../invalid-section';
import { NG_PLAN_LIMIT_REACHED } from '@/lib/billing/nexagrant/codes';
import { LLM_REFUSED_DIGEST, LLM_TRUNCATED_DIGEST } from '@/lib/llm-outcome';
import { PILOT_EXPIRED_DIGEST } from '@/lib/pilot-expired';

/**
 * NG-456 — every way an M2 AI draft fails maps to one code the editor can put
 * into words. The messages below are the ones src/lib/llm.ts and
 * src/lib/rag.ts throw today; a reworded throw lands in UNKNOWN, which these
 * tests then catch.
 */
describe('classifyDraftError', () => {
  it('a missing generation key is AI_NOT_CONFIGURED', () => {
    expect(classifyDraftError(new Error('ANTHROPIC_API_KEY not set'), 'generation')).toEqual({
      ok: false,
      code: 'AI_NOT_CONFIGURED',
    });
  });

  it('a missing embedding key during retrieval is AI_NOT_CONFIGURED, not RETRIEVAL_FAILED', () => {
    expect(classifyDraftError(new Error('OPENAI_API_KEY not set'), 'retrieval')).toEqual({
      ok: false,
      code: 'AI_NOT_CONFIGURED',
    });
  });

  it('a refused credit reservation is INSUFFICIENT_CREDITS', () => {
    const e = new Error('Insufficient AI credits. Please purchase more credits or upgrade your plan.');
    expect(classifyDraftError(e, 'generation')).toEqual({ ok: false, code: 'INSUFFICIENT_CREDITS' });
  });

  it('the NexaGrant monthly allowance is PLAN_LIMIT', () => {
    const e = Object.assign(new Error('NexaGrant plan limit reached: ai 50/50'), { digest: NG_PLAN_LIMIT_REACHED });
    expect(classifyDraftError(e, 'generation')).toEqual({ ok: false, code: 'PLAN_LIMIT' });
  });

  it('any other retrieval failure is RETRIEVAL_FAILED', () => {
    const e = new Error('OpenAI embeddings error 500: upstream');
    expect(classifyDraftError(e, 'retrieval')).toEqual({ ok: false, code: 'RETRIEVAL_FAILED' });
  });

  // The action answers an invalid section from the template before any call
  // (actions.test.ts); a caught one has nothing of its key passed on.
  it('a caught invalid-section error passes nothing of its digest on', () => {
    const result = classifyDraftError(new InvalidTemplateSectionError('impact'), 'setup');
    expect(result).toEqual({ ok: false, code: 'UNKNOWN' });
  });

  it.each([LLM_TRUNCATED_DIGEST, LLM_REFUSED_DIGEST, PILOT_EXPIRED_DIGEST])(
    'a known refusal digest (%s) is passed on with UNKNOWN',
    (digest) => {
      const e = Object.assign(new Error('withheld'), { digest });
      expect(classifyDraftError(e, 'generation')).toEqual({ ok: false, code: 'UNKNOWN', digest });
    }
  );

  it('any other digest is dropped', () => {
    const e = Object.assign(new Error('withheld'), { digest: '1217777615' });
    expect(classifyDraftError(e, 'generation')).toEqual({ ok: false, code: 'UNKNOWN' });
  });

  it('anything else is UNKNOWN with no digest and no message', () => {
    const result = classifyDraftError(new Error('ECONNRESET at db host 10.0.0.3'), 'generation');
    expect(result).toEqual({ ok: false, code: 'UNKNOWN' });
    expect(JSON.stringify(result)).not.toContain('ECONNRESET');
  });

  // Listed as a sanitiser in tests/api/action-leak-scan.ts: whatever it is given,
  // it answers `ok`, a code, and at most one of three digest constants.
  it('answers only a code and a known digest constant, whatever it is given', () => {
    const secret = 'postgres://fabrika:pw@10.0.0.3 sk-ant-secret';
    const inputs: unknown[] = [
      new Error(secret),
      Object.assign(new Error(secret), { digest: secret }),
      Object.assign(new Error(`ANTHROPIC_API_KEY not set ${secret}`), { digest: secret }),
      { message: secret, digest: LLM_REFUSED_DIGEST },
      secret,
      undefined,
    ];
    const codes = new Set(['AI_NOT_CONFIGURED', 'INSUFFICIENT_CREDITS', 'PLAN_LIMIT', 'RETRIEVAL_FAILED', 'UNKNOWN']);
    const digests = new Set([LLM_TRUNCATED_DIGEST, LLM_REFUSED_DIGEST, PILOT_EXPIRED_DIGEST, AI_OUTPUT_SAVE_UNCONFIRMED_DIGEST]);
    for (const input of inputs) {
      for (const stage of ['setup', 'retrieval', 'generation'] as const) {
        const result = classifyDraftError(input, stage);
        expect(Object.keys(result).every((k) => ['ok', 'code', 'digest'].includes(k))).toBe(true);
        expect(codes.has(result.code)).toBe(true);
        if (result.digest !== undefined) expect(digests.has(result.digest)).toBe(true);
        expect(JSON.stringify(result)).not.toContain('secret');
      }
    }
  });

  it('a save that could not be confirmed keeps its digest, so the editor shows the unconfirmed sentence (NG-698 2nd review)', () => {
    const error = new AiOutputSaveUnconfirmedError('concept note written but its refund could not be verified');
    expect(classifyDraftError(error, 'setup')).toEqual({
      ok: false,
      code: 'UNKNOWN',
      digest: 'AI_OUTPUT_SAVE_UNCONFIRMED',
    });
  });

  it('a non-Error throw is UNKNOWN', () => {
    expect(classifyDraftError('boom', 'generation')).toEqual({ ok: false, code: 'UNKNOWN' });
    expect(classifyDraftError(null, 'retrieval')).toEqual({ ok: false, code: 'RETRIEVAL_FAILED' });
  });
});
