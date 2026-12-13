#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# Step 4: Configure shopify.app.toml (GraphQL 2026-10, Scopes, Webhooks & CSP)
# - Idempotent: safely updates managed sections without duplicating headers
# - Preserves template lifecycle webhooks (app/uninstalled, app/scopes_update)
# - Maps all 3 GDPR topics to their exact T11 routes (/webhooks/customers/*, /webhooks/shop/redact)
# - Backs up original to shopify.app.toml.bak before modifying
# ==============================================================================

APP_DIR="."
TOML_FILE=""
DRY_RUN=false

usage() {
  cat <<'EOF'
Usage: ./step4-configure-toml.sh [OPTIONS]

Idempotently configures shopify.app.toml for EU Omnibus Vault:
  - [webhooks] api_version = "2026-10"
  - Preserves app/uninstalled & app/scopes_update lifecycle webhooks
  - Subscribes to products/update -> /webhooks/products/update
  - Subscribes to all 3 GDPR compliance_topics matching T11 routes:
      * customers/data_request -> /webhooks/customers/data_request
      * customers/redact       -> /webhooks/customers/redact
      * shop/redact            -> /webhooks/shop/redact
  - [access_scopes] scopes = "write_products,read_orders,read_discounts,read_markets"
  - [network_access] allowed_sources = [] (mandatory from Dec 8, 2026)

Options:
  --app-dir <dir>   App directory containing shopify.app.toml (default: .)
  --toml <path>     Explicit path to shopify.app.toml (overrides --app-dir)
  --dry-run         Show planned configuration without modifying file
  -h, --help        Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --app-dir)
      [[ $# -ge 2 ]] || { echo "ERROR: --app-dir requires a value" >&2; exit 1; }
      APP_DIR="$2"
      shift 2
      ;;
    --toml)
      [[ $# -ge 2 ]] || { echo "ERROR: --toml requires a value" >&2; exit 1; }
      TOML_FILE="$2"
      shift 2
      ;;
    --dry-run) DRY_RUN=true; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "ERROR: Unknown argument: $1" >&2; usage; exit 1 ;;
  esac
done

if [[ -z "$TOML_FILE" ]]; then
  TOML_FILE="${APP_DIR%/}/shopify.app.toml"
fi

echo "================================================================"
echo " STEP 4 :: Configure shopify.app.toml (${TOML_FILE})"
echo "================================================================"

if [[ ! -f "$TOML_FILE" ]]; then
  if [[ "$DRY_RUN" == "true" ]]; then
    echo "[DRY-RUN] File '${TOML_FILE}' does not exist yet; would configure webhooks (2026-10), access_scopes, and [network_access] allowed_sources = []."
    exit 0
  fi
  echo "ERROR: '${TOML_FILE}' not found. Run Step 3 (shopify app init) first." >&2
  exit 1
fi

if [[ "$DRY_RUN" == "true" ]]; then
  echo "[DRY-RUN] Would back up ${TOML_FILE} -> ${TOML_FILE}.bak"
  echo "[DRY-RUN] Would set:"
  echo '  [webhooks] api_version = "2026-10"'
  echo '    - app/uninstalled, app/scopes_update (template lifecycle)'
  echo '    - products/update -> /webhooks/products/update'
  echo '    - customers/data_request, customers/redact, shop/redact -> T11 routes'
  echo '  [access_scopes] scopes = "write_products,read_orders,read_discounts,read_markets"'
  echo '  [network_access] allowed_sources = []'
  exit 0
fi

# Backup original before editing
cp "$TOML_FILE" "${TOML_FILE}.bak"

MANAGED_TOML_BLOCK='[webhooks]
api_version = "2026-10"

  [[webhooks.subscriptions]]
  topics = [ "app/uninstalled" ]
  uri = "/webhooks/app/uninstalled"

  [[webhooks.subscriptions]]
  topics = [ "app/scopes_update" ]
  uri = "/webhooks/app/scopes_update"

  [[webhooks.subscriptions]]
  topics = [ "products/update" ]
  uri = "/webhooks/products/update"

  [[webhooks.subscriptions]]
  compliance_topics = [ "customers/data_request" ]
  uri = "/webhooks/customers/data_request"

  [[webhooks.subscriptions]]
  compliance_topics = [ "customers/redact" ]
  uri = "/webhooks/customers/redact"

  [[webhooks.subscriptions]]
  compliance_topics = [ "shop/redact" ]
  uri = "/webhooks/shop/redact"

[access_scopes]
# write_products implies read_products (do not duplicate read_products)
scopes = "write_products,read_orders,read_discounts,read_markets"

[network_access]
# Mandatory from Dec 8, 2026 for Theme App Extension blocks.
# Empty array explicitly declares zero external storefront requests (Pure-Liquid / Zero-JS).
allowed_sources = []
'

# Update TOML cleanly (Node.js primary, Python 3 fallback), preserving unrelated keys & tables
if command -v node >/dev/null 2>&1; then
  TOML_FILE="$TOML_FILE" MANAGED_TOML_BLOCK="$MANAGED_TOML_BLOCK" node -e '
const fs = require("fs");
const path = process.env.TOML_FILE;
const lines = fs.readFileSync(path, "utf8").split(/\r?\n/);

const MANAGED_HEADERS = new Set([
  "[webhooks]",
  "[[webhooks.subscriptions]]",
  "[access_scopes]",
  "[network_access]"
]);

const kept = [];
let skipping = false;

for (const line of lines) {
  const trimmed = line.trim();
  const headerMatch = trimmed.match(/^(\[\[?[a-zA-Z0-9_.-]+\]?\])(?:\s*#.*)?$/);
  if (headerMatch) {
    skipping = MANAGED_HEADERS.has(headerMatch[1]);
  }
  if (!skipping) {
    kept.push(line);
  }
}

while (kept.length > 0 && kept[kept.length - 1].trim() === "") {
  kept.pop();
}

const output = (kept.length ? kept.join("\n") + "\n\n" : "") + process.env.MANAGED_TOML_BLOCK;
fs.writeFileSync(path, output, "utf8");
'
elif command -v python3 >/dev/null 2>&1; then
  TOML_FILE="$TOML_FILE" MANAGED_TOML_BLOCK="$MANAGED_TOML_BLOCK" python3 - <<'PY'
import os, re

path = os.environ["TOML_FILE"]
with open(path, "r", encoding="utf-8") as f:
    lines = f.read().splitlines()

managed = {
    "[webhooks]",
    "[[webhooks.subscriptions]]",
    "[access_scopes]",
    "[network_access]",
}

kept = []
skipping = False
header_re = re.compile(r"^(\[\[?[a-zA-Z0-9_.-]+\]?\])(?:\s*#.*)?$")

for line in lines:
    m = header_re.match(line.strip())
    if m:
        skipping = m.group(1) in managed
    if not skipping:
        kept.append(line)

while kept and kept[-1].strip() == "":
    kept.pop()

output = ("\n".join(kept) + "\n\n" if kept else "") + os.environ["MANAGED_TOML_BLOCK"]
with open(path, "w", encoding="utf-8", newline="\n") as f:
    f.write(output)
PY
else
  echo "ERROR: Either Node.js or Python 3 is required to safely update shopify.app.toml." >&2
  exit 1
fi

# Validate resulting TOML structure & exact declarations
if command -v python3 >/dev/null 2>&1 && python3 -c "import tomllib" 2>/dev/null; then
  TOML_FILE="$TOML_FILE" python3 - <<'PY'
import os, tomllib

path = os.environ["TOML_FILE"]
with open(path, "rb") as f:
    data = tomllib.load(f)

assert data["webhooks"]["api_version"] == "2026-10", "Bad webhooks.api_version"
subs = data["webhooks"]["subscriptions"]
assert len(subs) == 6, f"Expected 6 webhook subscriptions, got {len(subs)}"

topics = {t for s in subs for t in s.get("topics", [])}
comp = {t for s in subs for t in s.get("compliance_topics", [])}
assert {"app/uninstalled", "app/scopes_update", "products/update"}.issubset(topics)
assert comp == {"customers/data_request", "customers/redact", "shop/redact"}

scopes = [s.strip() for s in data["access_scopes"]["scopes"].split(",")]
assert scopes == ["write_products", "read_orders", "read_discounts", "read_markets"], f"Unexpected scopes: {scopes}"
assert "read_products" not in scopes, "read_products must not be duplicated alongside write_products"
assert data["network_access"]["allowed_sources"] == [], "network_access.allowed_sources must be []"

print("OK: Validated shopify.app.toml syntax (tomllib) and all 2026-10 security declarations.")
PY
elif command -v node >/dev/null 2>&1; then
  TOML_FILE="$TOML_FILE" node -e '
    const fs = require("fs");
    const text = fs.readFileSync(process.env.TOML_FILE, "utf8");
    const count = (re) => (text.match(re) || []).length;
    if (count(/^\[webhooks\]/gm) !== 1) throw new Error("Expected exactly 1 [webhooks] section");
    if (count(/^\s*\[\[webhooks\.subscriptions\]\]/gm) !== 6) throw new Error("Expected exactly 6 [[webhooks.subscriptions]] entries");
    if (count(/^\[access_scopes\]/gm) !== 1) throw new Error("Expected exactly 1 [access_scopes] section");
    if (count(/^\[network_access\]/gm) !== 1) throw new Error("Expected exactly 1 [network_access] section");
    for (const token of [
      "api_version = \"2026-10\"",
      "scopes = \"write_products,read_orders,read_discounts,read_markets\"",
      "allowed_sources = []",
      "/webhooks/app/uninstalled",
      "/webhooks/app/scopes_update",
      "/webhooks/products/update",
      "/webhooks/customers/data_request",
      "/webhooks/customers/redact",
      "/webhooks/shop/redact"
    ]) {
      if (!text.includes(token)) throw new Error("Missing required token: " + token);
    }
    console.log("OK: Validated shopify.app.toml sections and all 2026-10 security declarations.");
  '
else
  TOML_FILE="$TOML_FILE" python3 - <<'PY'
import os, re
text = open(os.environ["TOML_FILE"], "r", encoding="utf-8").read()
assert len(re.findall(r"^\[webhooks\]", text, re.M)) == 1
assert len(re.findall(r"^\s*\[\[webhooks\.subscriptions\]\]", text, re.M)) == 6
assert len(re.findall(r"^\[access_scopes\]", text, re.M)) == 1
assert len(re.findall(r"^\[network_access\]", text, re.M)) == 1
for token in [
    'api_version = "2026-10"',
    'scopes = "write_products,read_orders,read_discounts,read_markets"',
    "allowed_sources = []",
    "/webhooks/app/uninstalled",
    "/webhooks/app/scopes_update",
    "/webhooks/products/update",
    "/webhooks/customers/data_request",
    "/webhooks/customers/redact",
    "/webhooks/shop/redact",
]:
    assert token in text, f"Missing required token: {token}"
print("OK: Validated shopify.app.toml sections and all 2026-10 security declarations.")
PY
fi

cat <<EOF

================================================================
 STEP 4 COMPLETE :: shopify.app.toml configured
================================================================
Backup saved at: ${TOML_FILE}.bak

Reminders before external merchant install / App Store submission:
  - Keep expiring offline access tokens enabled (default in latest React Router template).
  - Enable Protected Customer Data (Level 1) in Dev/Partner Dashboard for read_orders.

Next step (Phase A - Offline Loop Build):
  ./step5a-run-build-loop.sh --app-dir "${APP_DIR}" --max-iterations 4
EOF
