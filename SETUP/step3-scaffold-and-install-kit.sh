#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# Step 3: Scaffold Shopify React Router App & Install EU Omnibus Loop Kit
# ==============================================================================

APP_DIR="omnibus-vault-app"
KIT_ZIP=""
TEMPLATE_URL="https://github.com/Shopify/shopify-app-template-react-router"
SKIP_PLAYWRIGHT_BROWSER=false
DRY_RUN=false

usage() {
  cat <<'EOF'
Usage: ./step3-scaffold-and-install-kit.sh --kit-zip <path-to-zip> [OPTIONS]

Scaffolds the official Shopify React Router (TypeScript) app into --app-dir,
unpacks the EU Omnibus Loop Engineering Starter Kit, generates a local
CRON_SECRET in .env, installs Vitest + Playwright, verifies the golden oracle
SHA-256, and creates a clean initial Git commit.

Options:
  --kit-zip <path>           Path to shopify-omnibus-vault-loop-kit.zip (required)
  --app-dir <dir>            Target project directory (default: omnibus-vault-app)
  --skip-playwright-browser  Skip `npx playwright install chromium`
  --dry-run                  Print commands without executing them
  -h, --help                 Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --kit-zip)
      [[ $# -ge 2 ]] || { echo "ERROR: --kit-zip requires a value" >&2; exit 1; }
      KIT_ZIP="$2"
      shift 2
      ;;
    --app-dir)
      [[ $# -ge 2 ]] || { echo "ERROR: --app-dir requires a value" >&2; exit 1; }
      APP_DIR="$2"
      shift 2
      ;;
    --skip-playwright-browser) SKIP_PLAYWRIGHT_BROWSER=true; shift ;;
    --dry-run) DRY_RUN=true; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "ERROR: Unknown argument: $1" >&2; usage; exit 1 ;;
  esac
done

if [[ -z "$KIT_ZIP" ]]; then
  echo "ERROR: --kit-zip is required." >&2
  usage
  exit 1
fi

if [[ "$DRY_RUN" == "false" && ! -f "$KIT_ZIP" ]]; then
  echo "ERROR: Starter kit ZIP not found at '$KIT_ZIP'." >&2
  exit 1
fi

# Resolve absolute path to KIT_ZIP before changing directories
if [[ -f "$KIT_ZIP" ]]; then
  KIT_ZIP_ABS="$(cd "$(dirname "$KIT_ZIP")" && pwd)/$(basename "$KIT_ZIP")"
else
  KIT_ZIP_ABS="$KIT_ZIP"
fi

# Split APP_DIR into parent + folder name so `shopify app init --path <parent> --name <folder>`
# lands directly in APP_DIR without nesting <app-dir>/<app-name>.
APP_DIR_CLEAN="${APP_DIR%/}"
APP_PARENT="$(dirname "$APP_DIR_CLEAN")"
APP_BASENAME="$(basename "$APP_DIR_CLEAN")"

run_cmd() {
  if [[ "$DRY_RUN" == "true" ]]; then
    printf '[DRY-RUN] %s\n' "$*"
  else
    "$@"
  fi
}

echo "================================================================"
echo " STEP 3 :: Scaffold App & Install Loop Starter Kit"
echo "================================================================"

# 1. Verify prerequisites (Node >= 22.12, npm, git, unzip, shopify)
echo "[1/7] Checking prerequisites..."
for bin in node npm git unzip shopify; do
  if [[ "$DRY_RUN" == "false" ]] && ! command -v "$bin" >/dev/null 2>&1; then
    echo "ERROR: Required command '$bin' not found in PATH." >&2
    exit 1
  fi
done

if [[ "$DRY_RUN" == "false" ]]; then
  NODE_OK="$(node -e 'const [maj,min]=process.versions.node.split(".").map(Number); console.log((maj>22 || (maj===22 && min>=12)) ? "ok" : "old");')"
  if [[ "$NODE_OK" != "ok" ]]; then
    echo "WARN: Node $(node -v) detected. Shopify CLI requires Node.js >= 22.12." >&2
  else
    echo "OK: Node $(node -v)"
  fi
fi

# 2. Scaffold Shopify React Router App (idempotent if package.json already exists)
echo "[2/7] Scaffolding Shopify React Router app into '${APP_DIR_CLEAN}'..."
if [[ -f "${APP_DIR_CLEAN}/package.json" ]]; then
  echo "INFO: '${APP_DIR_CLEAN}/package.json' already exists. Skipping 'shopify app init'."
else
  if [[ "$DRY_RUN" == "false" ]]; then
    mkdir -p "$APP_PARENT"
  fi
  run_cmd shopify app init \
    --path "$APP_PARENT" \
    --name "$APP_BASENAME" \
    --template "$TEMPLATE_URL"
fi

if [[ "$DRY_RUN" == "true" ]]; then
  echo "[DRY-RUN] cd ${APP_DIR_CLEAN}"
  echo "[DRY-RUN] git init (if needed)"
  echo "[DRY-RUN] unzip -o ${KIT_ZIP_ABS} -d ."
  echo "[DRY-RUN] chmod +x .claude/hooks/*.sh scripts/*.sh"
  echo "[DRY-RUN] Create .env from .env.example with random 64-hex CRON_SECRET"
  echo "[DRY-RUN] npm install -D vitest @playwright/test"
  if [[ "$SKIP_PLAYWRIGHT_BROWSER" == "false" ]]; then
    echo "[DRY-RUN] npx playwright install chromium"
  fi
  echo "[DRY-RUN] Verify fixtures/.checksums.sha256 & git commit baseline"
  exit 0
fi

if [[ ! -d "$APP_DIR_CLEAN" ]]; then
  echo "ERROR: Expected scaffolded directory '${APP_DIR_CLEAN}' was not created." >&2
  exit 1
fi

cd "$APP_DIR_CLEAN"

# 3. Initialize Git if needed
echo "[3/7] Ensuring Git repository..."
if [[ ! -d ".git" ]]; then
  git init
fi

# 4. Unpack starter kit & set executable permissions
echo "[4/7] Unpacking starter kit into $(pwd)..."
unzip -o "$KIT_ZIP_ABS" -d . >/dev/null
chmod +x .claude/hooks/*.sh scripts/*.sh

# Ensure local secrets & loop temp files are gitignored
touch .gitignore
for ignore_entry in ".env" ".loop-last-error.log" "dev.sqlite" "dev.sqlite-journal" "shopify.app.toml.bak"; do
  if ! grep -qxF "$ignore_entry" .gitignore; then
    echo "$ignore_entry" >> .gitignore
  fi
done

# 5. Create .env from .env.example with a cryptographically secure CRON_SECRET (non-destructive)
echo "[5/7] Configuring local .env..."
if [[ -f ".env" ]]; then
  echo "INFO: .env already exists; leaving existing values untouched."
else
  cp .env.example .env
  if command -v openssl >/dev/null 2>&1; then
    CRON_TOKEN="$(openssl rand -hex 32)"
  else
    CRON_TOKEN="$(node -e 'console.log(require("crypto").randomBytes(32).toString("hex"))')"
  fi
  # Portable replacement (avoids GNU vs BSD sed differences; appends if key missing)
  CRON_TOKEN="$CRON_TOKEN" node -e '
    const fs = require("fs");
    const env = fs.readFileSync(".env", "utf8");
    const line = `CRON_SECRET="${process.env.CRON_TOKEN}"`;
    const updated = /^CRON_SECRET=/m.test(env)
      ? env.replace(/^CRON_SECRET=.*$/m, line)
      : env.replace(/\s*$/, "\n" + line + "\n");
    fs.writeFileSync(".env", updated, "utf8");
  '
  echo "OK: Generated .env with random 64-char CRON_SECRET."
fi

# 6. Install Vitest & Playwright devDependencies
echo "[6/7] Installing Vitest & Playwright..."
npm install -D vitest @playwright/test
if [[ "$SKIP_PLAYWRIGHT_BROWSER" == "false" ]]; then
  npx playwright install chromium
fi

# 7. Verify immutable oracle checksum & create clean baseline commit
echo "[7/7] Verifying oracle SHA-256 & committing clean baseline..."
EXPECTED_HASH="$(awk '{print $1}' fixtures/.checksums.sha256)"
ACTUAL_HASH="$(node -e 'const c=require("crypto"),f=require("fs"); console.log(c.createHash("sha256").update(f.readFileSync("fixtures/omnibus.cases.json")).digest("hex"));')"
if [[ "$ACTUAL_HASH" != "$EXPECTED_HASH" ]]; then
  echo "ERROR: fixtures/omnibus.cases.json SHA-256 mismatch!" >&2
  exit 1
fi
echo "OK: Oracle checksum verified (${ACTUAL_HASH})."

git add -A
if ! git diff --cached --quiet; then
  if git config user.name >/dev/null 2>&1 && git config user.email >/dev/null 2>&1; then
    git commit -m "chore: scaffold React Router app and EU Omnibus loop harness"
    echo "OK: Created baseline Git commit."
  else
    echo "WARN: Git user.name / user.email not configured; files are staged but not committed." >&2
    echo "Run: git config user.name 'Your Name' && git config user.email 'you@example.com' && git commit -m 'chore: baseline'" >&2
  fi
else
  echo "INFO: Working tree already clean; no new commit needed."
fi

cat <<EOF

================================================================
 STEP 3 COMPLETE :: Project ready in $(pwd)
================================================================
Next step:
  ./step4-configure-toml.sh --app-dir "$(pwd)"
EOF
