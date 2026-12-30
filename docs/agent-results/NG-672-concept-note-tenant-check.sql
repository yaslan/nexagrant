-- NG-672 — SALT OKUNUR denetim: konsept notu, kendi kiracısına ait olmayan (ya da hiç var olmayan) bir fırsata bağlı mı?
-- Canlıda KOŞULMAZ: patron onayı ile çalıştırılır. Tek transaction, yalnız SELECT; hiçbir satır değişmez.
-- Kullanım: psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f docs/agent-results/NG-672-concept-note-tenant-check.sql
--
-- ConceptNote.opportunityId Prisma'da ilişki değil düz String; FK yok. Bu yüzden
-- yabancı ya da yetim fırsat kimliği veritabanı tarafından engellenmez.

BEGIN;
SET TRANSACTION READ ONLY;

-- 1) Özet: toplam not, yanlış kiracı, yetim fırsat
SELECT
  (SELECT count(*) FROM "ConceptNote")                                             AS total_notes,
  (SELECT count(*) FROM "ConceptNote" cn
     JOIN "Opportunity" o ON o.id = cn."opportunityId"
    WHERE o."tenantId" <> cn."tenantId")                                           AS cross_tenant_notes,
  (SELECT count(*) FROM "ConceptNote" cn
    WHERE NOT EXISTS (SELECT 1 FROM "Opportunity" o WHERE o.id = cn."opportunityId")) AS orphan_notes;

-- 2) Satır listesi (ilk 200): kiracı, not, fırsat, fırsatın kiracısı, zaman
SELECT
  cn.id              AS note_id,
  cn."tenantId"      AS note_tenant_id,
  cn."opportunityId" AS opportunity_id,
  o."tenantId"       AS opportunity_tenant_id,
  cn."createdBy"     AS created_by,
  cn."createdAt"     AS created_at,
  CASE WHEN o.id IS NULL THEN 'orphan' ELSE 'cross_tenant' END AS problem
FROM "ConceptNote" cn
LEFT JOIN "Opportunity" o ON o.id = cn."opportunityId"
WHERE o.id IS NULL OR o."tenantId" <> cn."tenantId"
ORDER BY cn."createdAt"
LIMIT 200;

COMMIT;
