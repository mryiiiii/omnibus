#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# Step 2: Create Shopify EU Dev Store & Display Test Data Seeding Checklist
# Requires: Shopify CLI >= 4.8 (`shopify store create dev`)
# ==============================================================================

STORE_NAME="omnibus-vault-dev-eu"
WITH_DEMO_DATA=false
DRY_RUN=false
SKIP_LOGIN=false

usage() {
  cat <<'EOF'
Usage: ./step2-create-dev-store.sh [OPTIONS]

Create a Shopify Dev Store for EU Omnibus Vault testing via Shopify CLI.

Options:
  --name <store-name>   Dev store name or *.myshopify.com domain
                        (default: omnibus-vault-dev-eu)
  --with-demo-data      Pass --with-demo-data to populate sample products
  --skip-login          Skip `shopify auth login` check
  --dry-run             Print commands without executing them
  -h, --help            Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --name)
      [[ $# -ge 2 ]] || { echo "ERROR: --name requires a value" >&2; exit 1; }
      STORE_NAME="$2"
      shift 2
      ;;
    --with-demo-data) WITH_DEMO_DATA=true; shift ;;
    --skip-login) SKIP_LOGIN=true; shift ;;
    --dry-run) DRY_RUN=true; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "ERROR: Unknown argument: $1" >&2; usage; exit 1 ;;
  esac
done

# Normalize input: strip protocol, trailing path, and .myshopify.com suffix if pasted
STORE_NAME="${STORE_NAME#https://}"
STORE_NAME="${STORE_NAME#http://}"
STORE_NAME="${STORE_NAME%%/*}"
STORE_NAME="${STORE_NAME%.myshopify.com}"
STORE_NAME="$(printf '%s' "$STORE_NAME" | tr '[:upper:]' '[:lower:]')"

# Validate Shopify subdomain format
if [[ ! "$STORE_NAME" =~ ^[a-z0-9][a-z0-9-]{1,58}[a-z0-9]$ ]]; then
  echo "ERROR: Invalid store name '$STORE_NAME'. Use 3-60 lowercase letters, numbers, or hyphens." >&2
  exit 1
fi

STORE_DOMAIN="${STORE_NAME}.myshopify.com"

run_cmd() {
  if [[ "$DRY_RUN" == "true" ]]; then
    printf '[DRY-RUN] %s\n' "$*"
  else
    "$@"
  fi
}

echo "================================================================"
echo " STEP 2 :: Create Shopify EU Dev Store (${STORE_NAME})"
echo "================================================================"

if [[ "$DRY_RUN" == "false" ]]; then
  if ! command -v shopify >/dev/null 2>&1; then
    echo "ERROR: Shopify CLI not found. Install it first: npm install -g @shopify/cli@latest" >&2
    exit 1
  fi

  CLI_VERSION="$(shopify version 2>/dev/null | head -n 1 || true)"
  echo "Detected Shopify CLI: ${CLI_VERSION:-unknown}"

  # Verify `shopify store` subcommand exists (added in Shopify CLI 4.8)
  if ! shopify store --help >/dev/null 2>&1; then
    echo "ERROR: Your Shopify CLI does not support 'shopify store create dev' (requires CLI >= 4.8)." >&2
    echo "Upgrade with: npm install -g @shopify/cli@latest" >&2
    exit 1
  fi
fi

# 1. Authenticate with Shopify Partner / Dev Dashboard
if [[ "$SKIP_LOGIN" == "false" ]]; then
  echo "[1/3] Ensuring Shopify CLI authentication..."
  if [[ "$DRY_RUN" == "true" ]]; then
    echo "[DRY-RUN] shopify auth login (if not already authenticated)"
  else
    if ! shopify store list >/dev/null 2>&1; then
      shopify auth login
    else
      echo "OK: Already authenticated with Shopify CLI."
    fi
  fi
fi

# 2. Idempotency check: skip creation if store already exists
STORE_EXISTS=false
if [[ "$DRY_RUN" == "false" ]]; then
  if shopify store list 2>/dev/null | grep -qiF "$STORE_DOMAIN"; then
    STORE_EXISTS=true
  fi
fi

echo "[2/3] Creating Dev Store '${STORE_NAME}'..."
if [[ "$STORE_EXISTS" == "true" ]]; then
  echo "INFO: Dev Store '${STORE_DOMAIN}' already exists in your organization. Skipping creation."
else
  CREATE_ARGS=(shopify store create dev --name "$STORE_NAME")
  if [[ "$WITH_DEMO_DATA" == "true" ]]; then
    CREATE_ARGS+=(--with-demo-data)
  fi
  echo "TIP: When prompted for a plan, select 'Advanced' or 'Plus' (needed for Shopify Markets & Flow)."
  run_cmd "${CREATE_ARGS[@]}"
fi

# 3. Inspect store metadata
echo "[3/3] Inspecting Dev Store info..."
run_cmd shopify store info --store "$STORE_DOMAIN" || true

cat <<EOF

================================================================
 STEP 2 COMPLETE :: Next Manual Seeding in Dev Store Admin
================================================================
Open https://${STORE_DOMAIN}/admin and seed these 4 test items:

  1. Markets (Settings -> Markets):
     - France (EUR): active primary market
     - Germany (EUR): fixed catalog price (tests FR/DE isolation)
     - Poland (PLN): automatic FX conversion (tests dynamic FX tolerance)

  2. Test Payments (Settings -> Payments):
     - Activate Shopify 'Bogus Gateway' (or Test Mode)

  3. Sample Products (Products):
     - Active physical product at 100.00 EUR (Online Store, stock > 0)
     - Digital/service product ('physical product' unchecked) for FR check
     - 1 DRAFT product + 1 Out-of-Stock product (ghost-price filter test)

  4. Public Discount & Past Orders (for Day-1 30d Order Bootstrap):
     - Create public discount code 'FLASH15' (15% off, All customers)
     - Place 2-3 test orders via Bogus Gateway (at least 1 using FLASH15)

Next step:
  ./step3-scaffold-and-install-kit.sh --app-dir omnibus-vault-app --kit-zip /path/to/shopify-omnibus-vault-loop-kit.zip
EOF
