#!/usr/bin/env bash
set -euo pipefail

TARGET="${1:-all}"
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

echo "================================================================"
echo " OMNIBUS VERIFY GATE :: target=${TARGET}"
echo "================================================================"

has_npm_script() {
  local script_name="$1"
  node -e "const p=require('./package.json'); process.exit(p.scripts && p.scripts['$script_name'] ? 0 : 1);" 2>/dev/null
}

# 1. Immutable Oracle SHA-256 Check
echo "[1/6] Checking immutable oracle checksum (fixtures/omnibus.cases.json)..."
if [[ ! -f "fixtures/.checksums.sha256" || ! -f "fixtures/omnibus.cases.json" ]]; then
  echo "FAIL: Missing fixtures/omnibus.cases.json or fixtures/.checksums.sha256" >&2
  exit 1
fi

EXPECTED_HASH="$(awk '{print $1}' fixtures/.checksums.sha256)"
if command -v sha256sum >/dev/null 2>&1; then
  ACTUAL_HASH="$(sha256sum fixtures/omnibus.cases.json | awk '{print $1}')"
elif command -v shasum >/dev/null 2>&1; then
  ACTUAL_HASH="$(shasum -a 256 fixtures/omnibus.cases.json | awk '{print $1}')"
elif command -v node >/dev/null 2>&1; then
  ACTUAL_HASH="$(node -e 'const c=require("crypto"),f=require("fs"); console.log(c.createHash("sha256").update(f.readFileSync("fixtures/omnibus.cases.json")).digest("hex"));')"
else
  ACTUAL_HASH="$(python3 -c 'import hashlib; print(hashlib.sha256(open("fixtures/omnibus.cases.json","rb").read()).hexdigest())')"
fi

if [[ "$ACTUAL_HASH" != "$EXPECTED_HASH" ]]; then
  echo "FAIL: Oracle checksum mismatch! expected=$EXPECTED_HASH actual=$ACTUAL_HASH" >&2
  exit 1
fi
echo "OK: Oracle checksum verified ($ACTUAL_HASH)."

# 2. Anti-Cheating Static Scan
echo "[2/6] Running anti-cheating static scan..."
SCAN_DIRS=()
[[ -d "app" ]] && SCAN_DIRS+=("app")
[[ -d "tests" ]] && SCAN_DIRS+=("tests")

if [[ ${#SCAN_DIRS[@]} -gt 0 ]]; then
  VIOLATIONS="$(grep -rnE '(\.(skip|only)\(|(it|test)\.todo\(|@ts-ignore|@ts-expect-error|:[[:space:]]*any\b|\bas[[:space:]]+any\b)' "${SCAN_DIRS[@]}" || true)"
  if [[ -n "$VIOLATIONS" ]]; then
    echo "FAIL: Forbidden anti-cheating or unsafe TypeScript pattern found:" >&2
    printf '%s\n' "$VIOLATIONS" >&2
    exit 1
  fi
fi

# 3. Integer-Cents & Zero-REST Guard
echo "[3/6] Checking zero-REST & integer-cents invariants..."
if [[ -d "app/core" ]]; then
  FLOAT_HITS="$(grep -rnE '\bparseFloat\(' app/core || true)"
  if [[ -n "$FLOAT_HITS" ]]; then
    echo "FAIL: parseFloat() detected inside app/core. Convert Shopify decimal strings to integer cents strictly at the API boundary:" >&2
    printf '%s\n' "$FLOAT_HITS" >&2
    exit 1
  fi
fi
if [[ -d "app" ]]; then
  REST_HITS="$(grep -rnE '/admin/api/[0-9-]+/(products|orders|variants)\.json' app || true)"
  if [[ -n "$REST_HITS" ]]; then
    echo "FAIL: Deprecated Shopify REST Admin API endpoint detected. Use GraphQL Admin API 2026-10 ONLY:" >&2
    printf '%s\n' "$REST_HITS" >&2
    exit 1
  fi
fi
echo "OK: Static invariants passed."

# 4. Typecheck & Lint
echo "[4/6] Running typecheck & lint..."
if has_npm_script "typecheck"; then
  npm run typecheck
else
  npx tsc --noEmit
fi

if has_npm_script "lint"; then
  npm run lint
else
  echo "INFO: No 'lint' script in package.json yet; skipping."
fi

# 5. Targeted Test Suite (Backpressure)
echo "[5/6] Running tests for target=${TARGET}..."
case "$TARGET" in
  T01|T02|T03|T04|M1)
    if has_npm_script "test:core"; then npm run test:core; else npm test; fi
    if [[ "$TARGET" != "T01" && "$TARGET" != "T02" ]] && has_npm_script "test:golden"; then
      npm run test:golden
    fi
    ;;
  T05|T06|T07|M2)
    has_npm_script "test:core" && npm run test:core
    has_npm_script "test:golden" && npm run test:golden
    if has_npm_script "test:vault"; then npm run test:vault; else npm test; fi
    ;;
  T08|T09|T10|T11|M3)
    npm test
    has_npm_script "test:webhook" && npm run test:webhook
    ;;
  T12|T13|T14|M4)
    npm test
    ;;
  T15|T16|T17|M5)
    npm test
    has_npm_script "test:simulator" && npm run test:simulator
    ;;
  T18|T19|T20|M6|all)
    npm test
    if [[ "$TARGET" == "T20" || "$TARGET" == "M6" || "$TARGET" == "all" ]] && has_npm_script "test:pw"; then
      echo "Running Playwright headless smoke tests..."
      npm run test:pw
    fi
    ;;
  *)
    npm test
    ;;
esac

# 6. Build Check (from T08 / M3 onward)
echo "[6/6] Running build verification..."
case "$TARGET" in
  T01|T02|T03|T04|T05|T06|T07|M1|M2)
    echo "INFO: Build check deferred until T08 (Shopify app integration)."
    ;;
  *)
    if has_npm_script "build"; then
      npm run build
    fi
    ;;
esac

echo "================================================================"
echo " GATE PASSED :: target=${TARGET}"
echo "================================================================"
