#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# Step 5 (Phase A): Run the Autonomous Loop Engineering Build (T01..T20)
# Wraps ./scripts/loop.sh with pre-flight safety checks
# ==============================================================================

APP_DIR="."
MAX_ITERATIONS=4
MAX_RETRIES=3
MODEL=""
NO_COMMIT=false
DRY_RUN=false

usage() {
  cat <<'EOF'
Usage: ./step5a-run-build-loop.sh [OPTIONS]

Pre-checks the loop harness and launches ./scripts/loop.sh for a milestone batch.

Options:
  --app-dir <dir>         App directory containing scripts/loop.sh (default: .)
  --max-iterations <n>    Max loop turns for this run (default: 4 = Milestone 1)
  --max-retries <n>       Max consecutive retries per task before BLOCKER.md (default: 3)
  --model <name>          Optional Claude model alias/name passed to loop.sh
  --no-commit             Disable automatic Git commits after green gates
  --dry-run               Run ./scripts/loop.sh --dry-run only
  -h, --help              Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --app-dir)
      [[ $# -ge 2 ]] || { echo "ERROR: --app-dir requires a value" >&2; exit 1; }
      APP_DIR="$2"
      shift 2
      ;;
    --max-iterations)
      [[ $# -ge 2 ]] || { echo "ERROR: --max-iterations requires a value" >&2; exit 1; }
      MAX_ITERATIONS="$2"
      shift 2
      ;;
    --max-retries)
      [[ $# -ge 2 ]] || { echo "ERROR: --max-retries requires a value" >&2; exit 1; }
      MAX_RETRIES="$2"
      shift 2
      ;;
    --model)
      [[ $# -ge 2 ]] || { echo "ERROR: --model requires a value" >&2; exit 1; }
      MODEL="$2"
      shift 2
      ;;
    --no-commit) NO_COMMIT=true; shift ;;
    --dry-run) DRY_RUN=true; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "ERROR: Unknown argument: $1" >&2; usage; exit 1 ;;
  esac
done

if [[ ! "$MAX_ITERATIONS" =~ ^[1-9][0-9]*$ ]]; then
  echo "ERROR: --max-iterations must be a positive integer (got '$MAX_ITERATIONS')." >&2
  exit 1
fi
if [[ ! "$MAX_RETRIES" =~ ^[1-9][0-9]*$ ]]; then
  echo "ERROR: --max-retries must be a positive integer (got '$MAX_RETRIES')." >&2
  exit 1
fi

echo "================================================================"
echo " STEP 5A :: Autonomous Build Loop (max_iterations=${MAX_ITERATIONS})"
echo "================================================================"

cd "$APP_DIR"

if [[ ! -x "scripts/loop.sh" || ! -x "scripts/verify-gate.sh" ]]; then
  echo "ERROR: Executable scripts/loop.sh or scripts/verify-gate.sh not found in $(pwd)." >&2
  echo "Run Step 3 first (or chmod +x scripts/*.sh .claude/hooks/*.sh)." >&2
  exit 1
fi

if [[ ! -f "PLAN.md" ]]; then
  echo "ERROR: PLAN.md not found in $(pwd)." >&2
  exit 1
fi

if [[ -f "BLOCKER.md" ]]; then
  echo "ERROR: BLOCKER.md is present in $(pwd). Inspect and resolve the blocker, then delete BLOCKER.md before resuming." >&2
  exit 2
fi

REMAINING="$(grep -cE '^- \[ \] \*\*T[0-9]{2}\*\*:' PLAN.md || true)"
COMPLETED="$(grep -cE '^- \[x\] \*\*T[0-9]{2}\*\*:' PLAN.md || true)"
echo "Task status: ${COMPLETED} completed, ${REMAINING} remaining."

# Always run dry-run pre-flight first
echo "[1/2] Pre-flight check: ./scripts/loop.sh --dry-run"
./scripts/loop.sh --dry-run

if [[ "$DRY_RUN" == "true" ]]; then
  echo "DRY-RUN complete. Remove --dry-run to execute Claude Code iterations."
  exit 0
fi

if ! command -v claude >/dev/null 2>&1; then
  echo "ERROR: 'claude' CLI not found in PATH. Install Claude Code before running the live loop." >&2
  exit 1
fi

LOOP_ARGS=(--max-iterations "$MAX_ITERATIONS" --max-retries "$MAX_RETRIES")
if [[ -n "$MODEL" ]]; then
  LOOP_ARGS+=(--model "$MODEL")
fi
if [[ "$NO_COMMIT" == "true" ]]; then
  LOOP_ARGS+=(--no-commit)
fi

echo "[2/2] Launching ./scripts/loop.sh ${LOOP_ARGS[*]}"
set +e
./scripts/loop.sh "${LOOP_ARGS[@]}"
LOOP_EXIT=$?
set -e

case "$LOOP_EXIT" in
  0)
    echo "SUCCESS: All tasks in PLAN.md passed! Proceed to ./step5b-run-dev-store.sh."
    ;;
  1)
    echo "PAUSED: Reached --max-iterations (${MAX_ITERATIONS}). Progress is safely committed. Re-run this script to continue."
    ;;
  2)
    echo "HALTED: Circuit breaker tripped (see BLOCKER.md)."
    ;;
  *)
    echo "ERROR: Loop exited with code ${LOOP_EXIT}."
    ;;
esac

exit "$LOOP_EXIT"
