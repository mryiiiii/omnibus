#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# Step 5 (Phase B): Migrate Prisma DB & Boot App Against Shopify Dev Store
# ==============================================================================

APP_DIR="."
STORE_DOMAIN="omnibus-vault-dev-eu.myshopify.com"
SKIP_MIGRATE=false
RESET_TUNNEL=false
DRY_RUN=false

usage() {
  cat <<'EOF'
Usage: ./step5b-run-dev-store.sh [OPTIONS]

Runs Prisma generate + migrate dev (if schema exists), verifies shopify.app.toml,
and boots `shopify app dev` connected to your EU Dev Store.

Options:
  --app-dir <dir>     App directory (default: .)
  --store <domain>    Dev store name, URL, or *.myshopify.com domain
                      (default: omnibus-vault-dev-eu.myshopify.com)
  --skip-migrate      Skip `npx prisma generate` and `npx prisma migrate dev`
  --reset             Pass --reset to `shopify app dev` (re-link app/store)
  --dry-run           Print commands without executing them
  -h, --help          Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --app-dir)
      [[ $# -ge 2 ]] || { echo "ERROR: --app-dir requires a value" >&2; exit 1; }
      APP_DIR="$2"
      shift 2
      ;;
    --store)
      [[ $# -ge 2 ]] || { echo "ERROR: --store requires a value" >&2; exit 1; }
      STORE_DOMAIN="$2"
      shift 2
      ;;
    --skip-migrate) SKIP_MIGRATE=true; shift ;;
    --reset) RESET_TUNNEL=true; shift ;;
    --dry-run) DRY_RUN=true; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "ERROR: Unknown argument: $1" >&2; usage; exit 1 ;;
  esac
done

# Normalize pasted URL or bare store name -> <name>.myshopify.com
STORE_DOMAIN="${STORE_DOMAIN#https://}"
STORE_DOMAIN="${STORE_DOMAIN#http://}"
STORE_DOMAIN="${STORE_DOMAIN%%/*}"
STORE_DOMAIN="$(printf '%s' "$STORE_DOMAIN" | tr '[:upper:]' '[:lower:]')"
if [[ "$STORE_DOMAIN" != *.myshopify.com ]]; then
  STORE_DOMAIN="${STORE_DOMAIN}.myshopify.com"
fi

run_cmd() {
  if [[ "$DRY_RUN" == "true" ]]; then
    printf '[DRY-RUN] %s\n' "$*"
  else
    "$@"
  fi
}

echo "================================================================"
echo " STEP 5B :: Boot Local App on Dev Store (${STORE_DOMAIN})"
echo "================================================================"

cd "$APP_DIR"

# 1. Pre-flight config check
echo "[1/3] Checking project files & shopify.app.toml..."
if [[ ! -f "shopify.app.toml" ]]; then
  echo "ERROR: shopify.app.toml not found in $(pwd). Run Step 3 & Step 4 first." >&2
  exit 1
fi
if ! grep -q 'api_version = "2026-10"' shopify.app.toml; then
  echo "WARN: shopify.app.toml does not declare api_version = \"2026-10\". Consider running ./step4-configure-toml.sh." >&2
fi
if [[ ! -f ".env" ]]; then
  echo "WARN: .env not found in $(pwd). Run Step 3 or copy .env.example -> .env." >&2
fi

# 2. Prisma generate & migrate dev
if [[ "$SKIP_MIGRATE" == "false" ]]; then
  if [[ -f "prisma/schema.prisma" ]]; then
    echo "[2/3] Generating Prisma client & applying local migrations..."
    run_cmd npx prisma generate
    run_cmd npx prisma migrate dev
  else
    echo "[2/3] INFO: prisma/schema.prisma not found yet; skipping migration."
  fi
else
  echo "[2/3] Skipping Prisma migration (--skip-migrate)."
fi

# 3. Print live smoke test checklist & start shopify app dev
cat <<EOF

[3/3] Starting Shopify local dev tunnel...
When the server is ready, press 'P' to open the preview URL and click 'Install'.

Live Dev Store 5-Step Smoke Test Checklist:
  1. Cold Start Kill : Run 30-day Orders Bootstrap -> verify FLASH15 order sets floor, 0 PII stored.
  2. Shadow Mode     : Edit 100 EUR -> 70 EUR -> 100 EUR -> 60 EUR barring 100 EUR -> DEVIATION (+30 EUR, max -14%).
  3. Simulator       : Run What-If simulation in /app/simulator -> confirm 0 PriceEvent rows inserted.
  4. Align + Undo    : Click Align compareAtPrice -> check 70 EUR in Admin -> Rollback -> 100 EUR restored.
  5. Audit & Vault   : Export 1-SKU dossier in /app/audit -> Verify Vault Integrity (SHA-256 + RFC 3161).

EOF

DEV_ARGS=(shopify app dev --store "$STORE_DOMAIN")
if [[ "$RESET_TUNNEL" == "true" ]]; then
  DEV_ARGS+=(--reset)
fi

if [[ "$DRY_RUN" == "false" ]] && ! command -v shopify >/dev/null 2>&1; then
  echo "ERROR: Shopify CLI not found in PATH." >&2
  exit 1
fi

run_cmd "${DEV_ARGS[@]}"
