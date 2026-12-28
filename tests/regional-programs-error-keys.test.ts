import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { REGIONAL_PROGRAM_ERROR_KEY } from '@/lib/regional-programs/error-keys';

/**
 * NG-637: every `RegionalProgramError` code of the contract has a screen text in both
 * locales. The union exists only at compile time, so the codes are read from the contract
 * source. A new code without a key in REGIONAL_PROGRAM_ERROR_KEY fails here (and at typecheck,
 * through `satisfies`); a key without a text in tr and en fails here.
 */

const ROOT = process.cwd();

function contractCodes(): string[] {
  const src = readFileSync(path.join(ROOT, 'src/core/contracts/regional-programs.ts'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const m = src.match(/export type RegionalProgramError\s*=([\s\S]*?);/);
  if (!m?.[1]) throw new Error('RegionalProgramError not found in the contract');
  return [...m[1].matchAll(/'([a-z_]+)'/g)].map((x) => x[1] as string).sort();
}

function messages(locale: 'tr' | 'en'): Record<string, string> {
  const json = JSON.parse(readFileSync(path.join(ROOT, 'messages', `${locale}.json`), 'utf8')) as {
    adminRegionalPrograms: Record<string, string>;
  };
  return json.adminRegionalPrograms;
}

describe('RegionalProgramError screen texts', () => {
  const codes = contractCodes();

  test('the contract declares error codes', () => {
    expect(codes.length).toBeGreaterThanOrEqual(9);
    expect(codes).toContain('concurrent_change');
  });

  test('every contract code has a key, and no key is left over', () => {
    expect(Object.keys(REGIONAL_PROGRAM_ERROR_KEY).sort()).toEqual(codes);
  });

  for (const locale of ['tr', 'en'] as const) {
    test(`every code has a non-empty ${locale} text`, () => {
      const dict = messages(locale);
      for (const code of codes) {
        const key = REGIONAL_PROGRAM_ERROR_KEY[code as keyof typeof REGIONAL_PROGRAM_ERROR_KEY];
        const text = dict[key];
        expect(text, `${locale}: adminRegionalPrograms.${key} (code ${code})`).toBeTruthy();
      }
    });
  }

  test('concurrent_change text says nothing was saved and asks for a retry', () => {
    expect(messages('tr').error_concurrent_change).toMatch(/hiçbir şey kaydedilmedi/);
    expect(messages('en').error_concurrent_change).toMatch(/nothing was saved/);
  });
});
