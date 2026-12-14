#!/usr/bin/env node
// NG-560: gate ön koşul kontrolü için salt-okunur DB durumu. scripts/gate-preflight.mjs bunu ayrı
// süreçte çağırır (ön koşul senkron; pg istemcisi asenkron). Hiçbir şey yazmaz.
//
// Girdi: GATE_DB_STATE_URL ortam değişkeni (URL argümanda değil: parola süreç listesinde görünmesin).
// Çıktı (stdout, tek satır JSON):
//   { "maxConnections": 300, "applied": ["a.sql", ...], "tenants": 1, "users": 11 }
//   applied: null → kayıt fonksiyonu yok. tenants/users: NG-568 kalıntı ölçümü (salt sayım).
// Bağlantı ya da sorgu hatasında çıkış 1; hata metni stderr'e, URL ve parola yazılmadan.
import pg from 'pg'

const MARKER = 'public.fabrika_applied_migrations()'

const url = process.env.GATE_DB_STATE_URL
if (!url) {
  console.error('GATE_DB_STATE_URL yok')
  process.exit(1)
}

const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 10_000 })
try {
  await client.connect()
  const max = await client.query("select current_setting('max_connections')::int as n")
  const has = await client.query('select to_regprocedure($1) is not null as present', [MARKER])
  let applied = null
  if (has.rows[0]?.present) {
    applied = (await client.query(`select ${MARKER} as list`)).rows[0]?.list ?? []
  }
  const counts = await client.query('select (select count(*) from "Tenant")::int as tenants, (select count(*) from "User")::int as users')
  console.log(
    JSON.stringify({
      maxConnections: max.rows[0]?.n ?? null,
      applied,
      tenants: counts.rows[0]?.tenants ?? null,
      users: counts.rows[0]?.users ?? null,
    }),
  )
  await client.end()
} catch (err) {
  // pg hata mesajları URL içermez; yine de yalnız kodu ve kısa metni yaz.
  const code = err && typeof err === 'object' && 'code' in err ? ` (${err.code})` : ''
  console.error(`DB durumu okunamadı${code}: ${err instanceof Error ? err.message : String(err)}`)
  await client.end().catch(() => {})
  process.exit(1)
}
