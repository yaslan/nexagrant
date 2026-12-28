import type { PublishedRegionalProgram } from '@/core/contracts/regional-programs';
import type { PublicOrgType } from '@/lib/public-sector/catalog';
import type { TrProvince } from './provinces';

/**
 * NG-636 — the regional development agency of a province, as the scorecard shows it.
 * The record comes from the database (`listPublishedRegionalPrograms`, NG-635); this file
 * is pure so the client scorecard and the server pages share one rule.
 *
 * Only registry fields are carried. Co-financing, amounts and applicant lists differ per
 * agency and per call and are not in the registry, so no screen may state them.
 */
export type ReadinessAgency = Pick<
  PublishedRegionalProgram,
  'agencyKey' | 'nameTr' | 'nameEn' | 'abbreviation' | 'officialUrl' | 'provinces'
>;

/**
 * Who may be shown an agency's support programmes: local governments and their unions.
 * Source: Kalkınma Ajansları Proje ve Faaliyet Destekleme Yönetmeliği, art. 7/A(1)(a) (public
 * bodies, unions; read 2026-12-28). A development agency gives this support, it does not apply for it.
 */
const AGENCY_APPLICANT_ORG_TYPES: readonly PublicOrgType[] = [
  'municipality',
  'metropolitan',
  'union_of_municipalities',
];

export function canApplyToAgencies(orgType: PublicOrgType): boolean {
  return AGENCY_APPLICANT_ORG_TYPES.includes(orgType);
}

/** The published agency serving this province, or `null` (no province, wrong org type, not published). */
export function agencyFor(
  orgType: PublicOrgType,
  province: TrProvince | null | undefined,
  agencies: readonly ReadinessAgency[],
): ReadinessAgency | null {
  if (!province || !canApplyToAgencies(orgType)) return null;
  return agencies.find((a) => a.provinces.includes(province)) ?? null;
}

/** "Orta Karadeniz Kalkınma Ajansı (OKA)"; the name alone when the agency has no abbreviation. */
export function agencyName(agency: Pick<ReadinessAgency, 'nameTr' | 'nameEn' | 'abbreviation'>, locale: string): string {
  const name = locale === 'tr' ? agency.nameTr : agency.nameEn;
  return agency.abbreviation ? `${name} (${agency.abbreviation})` : name;
}

/** "Amasya, Çorum, Samsun ve Tokat" / "Amasya, Çorum, Samsun and Tokat", in Turkish alphabetical order. */
export function provinceList(provinces: readonly string[], locale: string): string {
  const sorted = [...provinces].sort((a, b) => a.localeCompare(b, 'tr'));
  return new Intl.ListFormat(locale === 'tr' ? 'tr' : 'en-GB', { type: 'conjunction' }).format(sorted);
}
