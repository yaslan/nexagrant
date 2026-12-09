#!/bin/sh
# NG-433: githooks/pre-commit senaryo probe'u. Geçici bir git repo kurar, kancayı
# ona kopyalar, sahte eslint/tsc koyar ve senaryoları koşar. Repo'ya dokunmaz.
#
# Kullanım: sh scripts/hook-probe-pre-commit.sh [KANCA_YOLU]
#   KANCA_YOLU verilmezse ../githooks/pre-commit koşulur (düzeltme sonrası).
#   Düzeltme öncesini ölçmek için eski kancanın yolunu ver.
# Çıkış: 0 = tüm senaryolar beklenen kodu verdi, 1 = en az biri farklı, 2 = kurulum hatası.
set -u

ROOT=$(cd "$(dirname "$0")/.." && pwd)
HOOK=${1:-$ROOT/githooks/pre-commit}
CORE=$ROOT/scripts/git-core-bare.sh
[ -f "$HOOK" ] && [ -f "$CORE" ] || { echo "kanca veya git-core-bare.sh bulunamadı"; exit 2; }
HOOK=$(cd "$(dirname "$HOOK")" && pwd)/$(basename "$HOOK")

T=$(mktemp -d) || exit 2
trap 'rm -rf "$T"' EXIT
cd "$T" || exit 2

git init -q . || exit 2
git config user.email probe@example.invalid
git config user.name probe
git config core.autocrlf false
mkdir -p githooks scripts src docs/agent-results node_modules/.bin
cp "$HOOK" githooks/pre-commit
cp "$CORE" scripts/git-core-bare.sh
chmod +x githooks/pre-commit

# Sahte eslint: her zaman temiz.
printf '#!/bin/sh\nexit 0\n' > node_modules/.bin/eslint
chmod +x node_modules/.bin/eslint

# Sahte tsc: FAKE_TSC moduna göre davranır.
cat > node_modules/.bin/tsc <<'EOF'
#!/bin/sh
case "$FAKE_TSC" in
  ok)        exit 0 ;;
  ts5058)    echo "error TS5058: The specified path does not exist: 'tsconfig.x.json'."; exit 1 ;;
  silent127) exit 127 ;;
  fileerr)   echo "src/a.ts(1,1): error TS2322: Type 'number' is not assignable to type 'string'."; echo "Found 1 error in src/a.ts:1"; exit 2 ;;
  othersmulti) echo "src/other.ts(1,1): error TS2322: Type 'number' is not assignable to type 'string'."; echo "  Type 'number' is not assignable to type 'string'."; echo "Found 1 error in src/other.ts:1"; exit 2 ;;
  mixed)     echo "src/other.ts(1,1): error TS2322: Type 'number' is not assignable to type 'string'."; echo "error TS5058: The specified path does not exist: 'tsconfig.x.json'."; echo "Found 2 errors."; exit 2 ;;
esac
exit 0
EOF
chmod +x node_modules/.bin/tsc

echo 'export const a = 1;' > src/a.ts
echo '# eski kanıt' > docs/agent-results/TASK-X-ajan.md
git add -A && git commit -q -m base || exit 2

FAIL=0
check() { # $1 senaryo, $2 beklenen rc, $3 gerçek rc
  if [ "$3" = "$2" ]; then s=OK; else s=FAIL; FAIL=1; fi
  echo "$1 rc=$3 (beklenen $2) $s"
}
run_hook() { # $1 = FAKE_TSC modu; sonuç HOOK_RC, çıktı $T/out
  FAKE_TSC=$1 sh githooks/pre-commit >"$T/out" 2>&1
  HOOK_RC=$?
}
reset_state() {
  git reset -q
  git checkout -q -- docs src 2>/dev/null
  rm -f docs/agent-results/TASK-Y-ajan.md README.md
}

# S1: var olan kanıt dosyası değişti -> BLOK
echo '# değişti' >> docs/agent-results/TASK-X-ajan.md
git add docs/agent-results/TASK-X-ajan.md
run_hook ok; check S1-kanit-degisti 1 "$HOOK_RC"
reset_state

# S2: yeni kanıt dosyası -> GEÇER
echo '# yeni' > docs/agent-results/TASK-Y-ajan.md
git add docs/agent-results/TASK-Y-ajan.md
run_hook ok; check S2-yeni-kanit 0 "$HOOK_RC"
reset_state

# S3: kanıt dışı dosya -> GEÇER
echo x > README.md
git add README.md
run_hook ok; check S3-kanit-disi 0 "$HOOK_RC"
reset_state

# S4 (B1): tsc config hatası, dosya-satır öneki yok -> BLOK
echo 'export const a = 2;' > src/a.ts
git add src/a.ts
run_hook ts5058; check S4-tsc-config-hatasi 1 "$HOOK_RC"
echo "    son satır: $(tail -1 "$T/out")"
reset_state

# S5: tsc sessiz, çıkış 127 -> BLOK
echo 'export const a = 2;' > src/a.ts
git add src/a.ts
run_hook silent127; check S5-tsc-sessiz-127 1 "$HOOK_RC"
reset_state

# S6: staged dosyada dosya-satır tsc hatası -> BLOK
echo 'export const a = 2;' > src/a.ts
git add src/a.ts
run_hook fileerr; check S6-staged-dosyada-tsc-hatasi 1 "$HOOK_RC"
reset_state

# S7: tsc temiz -> GEÇER
echo 'export const a = 2;' > src/a.ts
git add src/a.ts
run_hook ok; check S7-tsc-temiz 0 "$HOOK_RC"
reset_state

# S8 (N1): tsc çıktısında staged OLMAYAN dosyada dosya-satır hatası + dosyasız
# config hatası (TS5058) karışık -> BLOK. Eski kanca yalnız dosya hatasını
# "başkasının" diye uyarıp rc=0 veriyordu (ihlal).
echo 'export const a = 2;' > src/a.ts
git add src/a.ts
run_hook mixed; check S8-karisik-dosya-ve-ts5058 1 "$HOOK_RC"
echo "    son satır: $(tail -1 "$T/out")"
reset_state

# S9 (regresyon koruması): staged OLMAYAN dosyada girintili devam satırlı
# dosya hatası -> GEÇER (yalnız başkasının hatası; uyarı basılır, bloklanmaz).
echo 'export const a = 2;' > src/a.ts
git add src/a.ts
run_hook othersmulti; check S9-baskasinin-cok-satirli-hatasi 0 "$HOOK_RC"
reset_state

if [ "$FAIL" = 0 ]; then echo "SONUÇ: tüm senaryolar beklenen kodu verdi"; exit 0; fi
echo "SONUÇ: en az bir senaryo beklenenden farklı"; exit 1
