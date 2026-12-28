import type { RegionalProgramError } from '@/core/contracts/regional-programs';

/**
 * Sözleşme hata kodu → `adminRegionalPrograms` mesaj anahtarı. `satisfies` her
 * `RegionalProgramError` kodunun burada bulunmasını derleme zamanında zorunlu kılar;
 * tests/regional-programs-error-keys.test.ts metinlerin iki dilde de var olduğunu denetler.
 */
export const REGIONAL_PROGRAM_ERROR_KEY = {
  program_not_found: 'error_program_not_found',
  province_invalid: 'error_province_invalid',
  province_already_mapped: 'error_province_already_mapped',
  province_not_mapped: 'error_province_not_mapped',
  invalid_url: 'error_invalid_url',
  not_verified: 'error_not_verified',
  tenant_not_found: 'error_tenant_not_found',
  tenant_ineligible: 'error_tenant_ineligible',
  concurrent_change: 'error_concurrent_change',
} as const satisfies Record<RegionalProgramError, string>;
