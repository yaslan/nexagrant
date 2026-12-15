---
tip: hata
hüküm: Bitti: NG-455 bulgularının üçü (O-1 GDPR dışa aktarma, O-2 migration yorumu, O-3 pano notu sınırı) düzeltildi; canlı testler ve gate yeşil.
platform: Linux (WSL2 Ubuntu 24.04 üzerinde koşuldu). Windows ve mac'te koşulmadı. Değişen kod yolu platforma bağlı değil (Prisma sorguları ve Postgres); süreç, yol ya da kabuk bağımlılığı yok.
---

# NG-467 — GDPR/KVKK dışa aktarmaya OpportunityNote, küçük bulgular

**Ajan:** crw2 (Kod İnceleme Uzmanı) · **Kart:** TASK-MXCEYBQYZ6U7J · **Dal:** `task/ng-467` · **Hedef:** dev · **Kaynak:** NG-455 (PR #532, ONAY) — `docs/agent-results/NG-455-crw2.md`

## Ne yapıldı

- **O-1 (orta) — dışa aktarma.** `src/actions/user/export-data.ts`: `OpportunityNote` satırları, `authorUserId` = oturum kullanıcısı, tüm kiracılarda toplanıp `tables.OpportunityNote` altında dönüyor. Sorgu kart sahibine göre değil **yazara göre** kurulu: başka birinin kartındaki kendi notu dahil, aynı kartta bir meslektaşın notu hariç. Yazar silinince davranış mevcut desene uyuyor: migration'daki FK `ON DELETE SET NULL` yazar bağını koparır, not metni kiracıda kalır (`prisma/migrations/add-opportunity-note.sql`, `prisma/schema.prisma`). `purgeDueUsers` bu sütuna elle dokunmuyor, çünkü FK onu zaten boşaltıyor.
- **O-2 (düşük) — yanlış bölüm göndermesi.** Migration yorumu "`docs/DATA_MODEL.md` §5 erasure table" diyordu; §5 "Modül ve yetkilendirme", erasure tablosu ise §7.1.1. Yorum §7.1.1'e düzeltildi ve o tabloya `OpportunityNote.authorUserId` satırı eklendi (`docs/DATA_MODEL.md`).
- **O-3 (düşük) — pano notu sınırı.** `findBoardOpportunities` (`src/lib/k5-pipeline/opportunity-notes.ts`) artık her kart için en yeni 50 notu çekiyor (`take: 50`, azalan sıra), sonra eski→yeni sırasına çeviriyor. Notlar silinmiyor; sınır yalnız okuma tarafında. Eski notlar tabloda ve dışa aktarmada duruyor.

Commit: `01ccd548` (`feat(pipeline): export OpportunityNote in GDPR export, bound board notes (NG-467)`).

## Kanıt (ham çıktı)

Canlı suite'ler, izole Postgres (`fabrika_test_ng467`, `pgvector/pgvector:pg16`, 127.0.0.1:55467; paylaşılan `fabrika` DB'sine dokunulmadı):

```
tests/gdpr-data-subject.live.test.ts + tests/opportunity-note.live.test.ts
 Test Files  2 passed (2)
      Tests  27 passed (27)
```

Dışa aktarma kanıtı: `OpportunityNote` tablosu, abonenin kendi notunu (`subject-note-…`) içeriyor; aynı karttaki meslektaşın notu (`neighbour-note-…`) çıktıda yok. O-3 kanıtı: 52 notlu kart panoda 50 not dönüyor, sıra `bulk-2 … bulk-51`, DB'de 52 satır duruyor.

Tam gate (`pnpm gate`, kilit sırasında bekleyip koştu):

```
GATE_EXIT=0
787 passed (36.9m)   # e2e
```

Lint ve typecheck: `pnpm lint && pnpm typecheck` temiz.

Tam birim koşusunda kalan hatalar ortam kaynaklıydı ve düzeltildi/ayrıldı:
- `jobs-enqueue-force`: DB adı `fabrika_test_ng467` olunca koruma geçti (ad kuralı `fabrika_test_ng<n>`).
- `core-bare-guard`, `schema-contract`, `pre-push-hook`: WSL checkout'ta hook/betik yürütme biti ve worktree `.git` bağlantısı bozuktu. Yerelde `chmod +x` ve `git worktree repair` ile düzeltildi; **bu mod değişiklikleri commit'e girmedi**.
- `decision-log`, `g0-rescore-queue`, `invitation-accept`, `oauth-registration`: tam paralel koşuda Postgres bağlantı tavanı (`too many clients`) yüzünden düştü; `--fileParallelism=false` ile 72/72 geçti.
- `migration-owner-chain`: DB'ye migration bir kez uygulandığı için "ilk koşu" beklentisi bozuldu; bu suite gate'in kendi temiz DB'sinde geçti (gate yeşil).

## Değişen dosyalar

- `src/actions/user/export-data.ts` (+10)
- `src/lib/k5-pipeline/opportunity-notes.ts` (+21/-4)
- `tests/gdpr-data-subject.live.test.ts` (+13)
- `tests/opportunity-note.live.test.ts` (+26)
- `prisma/migrations/add-opportunity-note.sql` (yorum, 1 satır)
- `docs/DATA_MODEL.md` (+1 satır, §7.1.1)
- `docs/agent-results/NG-467-crw2.md` (bu rapor)

## Riskler

- **Pano sınırı (50).** Bir kartta 50'den fazla not varsa eski notlar panoda görünmez. Ürün kararı olabilir; şu an bir "daha fazla göster" yolu yok. Gate ve testler bunu kapsamıyor, yalnız sayı sınırını doğruluyor.
- **Yazar silindiğinde** `authorName` boş döner; pano bunu kendi çevirisiyle "bilinmeyen yazar" olarak gösterir (mevcut davranış, değişmedi).
- **Migration'ın uygulanmış olması.** `add-opportunity-note.sql` canlıya henüz uygulanmadı; dağıtımda `docs/RELEASE_CHECKLIST.md` §3.1 sırası izlenmeli.
- **Ortam notu.** Bu checkout'ta git dosya modu/sembolik bağ bilgisi bozuk (75 dosyada yalnız mod farkı, içerik farkı yok). Bu yüzden `git add` yalnız değişen dosyalarla yapıldı.

## Açık sorular

- Pano için "daha fazla not" yolu gerekli mi? Şu an yalnız son 50 gösteriliyor. Karar ürün tarafında; teknik olarak kolay ekleniyor. Yeri belirsiz bir karar olduğu için sormadım, "değiştirebilirsin" diye not düşüyorum.

## Sonraki adım

1. Rapor ve commit tek push ile gönderildi (`setsid`); pre-push kancası gate'i yeniden koşacak.
2. PR `task/ng-467` → `dev` açılacak; PR gövdesinde kabul kriterleri işaretlenecek.
3. Dağıtım öncesi migration `add-opportunity-note.sql` canlı sırasına göre uygulanacak.
