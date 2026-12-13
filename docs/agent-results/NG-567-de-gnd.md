# NG-567 — RELEASE_CHECKLIST Supabase satırlarını canlı VPS gerçeğine göre güncelle

**Hüküm:** BEKLEMEDE. Belge canlı gerçeğe göre düzeltildi ve ölçüldü. Tek açık konu K4 çelişkisi (`ensure_rls` kurulu mu) ve DB-2 TLS kararı; ikisi patron kararı bekliyor. Gate, push ve taslak PR yapılmadı.

**Platform beyanı:** doküman-yalnız değişiklik; kod yolu yok. Canlı ölçüm Linux (Ubuntu 24.04 VPS) üzerinde, salt okuma ile yapıldı. Yerel doğrulama Windows + WSL üzerinde.

## Ne yapıldı

- Canlı ölçüm (salt okuma, patron onayı: "onay veriyorum", oda turu 5C4PH). Yazma, DDL, DML, yeniden başlatma yok.
- `docs/RELEASE_CHECKLIST.md` düzeltildi: §1 (barındırma, 1.2), §2.1 (TLS), §3.1 (note, 2b, (i), (iii), 5), CI satırı.
- §3.1'deki "bu durumla güncellenmedi" cümlesi kaldırıldı.
- Yalnız `docs/RELEASE_CHECKLIST.md` ve bu sonuç dosyası değişti.

## Kanıt (ham çıktı, parola/sır yok)

### Konteyner (`docker inspect`, alan bazlı)
```
name=/fonbridge-postgres image=pgvector/pgvector:pg16 created=2026-12-06T11:06:55.097841809Z status=running started=2026-12-06T11:06:56.055295755Z
```
Konteyner revision etiketi boş. Worker imajı:
```
2026-12-08T11:49:23.422397494+03:00 370afb8a0efb489a089cc658cdfb6e96ad883d90
```
Port yayını:
```
5432/tcp -> 127.0.0.1:5432
```

### Sürüm ve roller (`psql -U fabrika -d fabrika`)
```
PostgreSQL 16.16 (Debian 16.16-1.pgdg12+1) on x86_64-pc-linux-gnu ...
fabrika|t|t|t          (rolname|rolsuper|rolbypassrls|rolcanlogin)
fabrika_app|f|f|t
fabrika_jobs|f|f|t
fabrika_owner|f|t|t
```
`anon`, `authenticated`, `supabase_admin`, `postgres` rolleri yok (sorgu sonucunda hiç satır dönmedi).

### Olay tetikleyicisi
```
ensure_rls|ddl_command_end|O
ensure_rls|rls_auto_enable()
public|rls_auto_enable|fabrika
```

### TLS
```
SHOW ssl; → off
```

### RLS sayımı (`public`, tablo)
```
rls_on=93 force_on=76 total=123
```

### PUBLIC EXECUTE
```
routine_privileges (grantee=PUBLIC, routine_schema=public) → 118
```

### Migration tablosu
```
to_regclass('public._prisma_migrations') IS NOT NULL → f
```

## Supabase maddelerinin durumu

| Satır | Madde | Durum | Gerekçe |
|---|---|---|---|
| §1 barındırma | DB Supabase'te | (a) | Ölçüm + RUNBOOK §4-D |
| §1.2 | PG 17.11 / Supabase | (a) | Ölçüm: PG 16.16 |
| §2.1 (satır 64) | DB TLS verify-full / Supabase CA | (b) | `SHOW ssl` = off; DB-2 için TLS kararı açık |
| §3.1 2b | `ensure_rls` | (a) + K4 çelişki | Tetikleyici kurulu (ölçüm); K4 "kurulmaz" |
| §3.1 (i) | `supabase_admin` kapalı | (a) | `fabrika` süper, `fabrika_app` değil (ölçüm) |
| §3.1 (iii) | `ensure_rls` platform nesnesi | (a) | Elle kurulmuş (RUNBOOK §4-D), ölçüm kurulu |
| §3.1 5 | `anon`/`authenticated` | (a) + açık soru | Roller yok; PUBLIC EXECUTE 118 fonksiyonda |
| CI satırı | canlı `ensure_rls` | (a) | Ölçümle uyumlu, K4 çelişkisi işaretli |

## Açık konular (karar gerekiyor)

1. **K4 çelişkisi:** `ensure_rls` canlı DB-2'de kurulu. K4 (FO-250) "kurulmaz" diyor. Öneri: tetikleyici kalsın, K4 metni ölçülen duruma güncellensin; kaldırma ayrı karar. (`karar_sor` üç kez `decisions_code_idx` hatası verdi; karar kaydı oluşmadı, bu yüzden odaya `[ODA] karar:` satırı olarak yazılacak.)
2. **DB-2 TLS:** `SHOW ssl` = off. Compose iç ağı kullanılıyor; DB-2 için TLS gerekip gerekmediği bir karar. Öneri: iç ağ + 127.0.0.1 yayını kabul edilsin, karar RUNBOOK K5'e eklensin.
3. **PUBLIC EXECUTE:** 118 `public` fonksiyonunda `PUBLIC` EXECUTE var. Rol yokluğunda NG-154 `REVOKE` döngüsü boş çalışır. Bu bir sec-gnd incelemesi.

## Öneri listesi (diğer belgeler; bu kartta düzeltilmedi)

- `deploy/vps/RUNBOOK.md` iç çelişkisi: satır ~8 ve §0 "Veritabanı canlıda Supabase (DB-1)" ile §0 üstündeki "GÜNCEL DURUM (DB-2)" kutusu çelişiyor; `.env.db` (~104) ve URL yer tutucuları (~141-142) hâlâ DB-1'i anlatıyor.
- `deploy/vps/.env.prod.example` satır 49 ve 56: DB-1 URL biçimi (`sslmode=verify-full`, `supabase-prod-ca-2021.crt`); DB-2 için karşılığı yok.
- `deploy/vps/RUNBOOK.md` §10 K4 ve K5: ölçülen duruma göre güncellenmeli.
- `certs/README.md`: DB-2 için CA gerekmez ise "yalnız Supabase" notu.
- `docs/adr/ADR-0012-hosting-hostinger-cloud-to-vps.md`: "DB Supabase'te kalır" ifadesi.

## Doğrulama

- Grep sonucu (`grep -n -i supabase docs/RELEASE_CHECKLIST.md`): 9 eşleşme. Her biri yukarıdaki tabloda (a)/(b) olarak işlendi.
- `pnpm lint`, `pnpm typecheck`, `pnpm i18n:check`: çalıştırılmadı. Değişiklik yalnız Markdown; kod yolu yok. Gate bu aşamada koşulmadı, çünkü push yok.
- Push ve taslak PR yapılmadı; K4 kararı bekleniyor.

## Değişen dosyalar

- `docs/RELEASE_CHECKLIST.md`
- `docs/agent-results/NG-567-de-gnd.md` (bu dosya)

## Riskler

- K4 kararı verilene kadar belge çelişkili bir durumu (tetikleyici kurulu, K4 kurulmaz) bilinçli olarak açık tutar.
- Ölçüm tek bir andaki durumu yansıtır; canlı roller ya da tetikleyici sonradan değişirse belge eskir.

## Açık sorular

- K4: tetikleyici kalsın mı, kaldırılsın mı?
- DB-2 TLS: iç ağ yeterli mi?

## Sonraki adım

1. Patron K4 ve DB-2 TLS kararını verir.
2. Karara göre RELEASE_CHECKLIST ve K4/K5 güncellenir.
3. Lint/typecheck/i18n:check ve gate koşulur, commit `task/ng-567` dalına gider, dev'e taslak PR açılır.
