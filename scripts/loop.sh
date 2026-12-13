#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# External Fresh-Context Loop Engineering Harness ("Ralph Loop") for Claude Code
# - Spawns a clean context window per atomic task (T01..T20) -> zero context rot
# - Enforces mechanical verification outside the LLM via ./scripts/verify-gate.sh
# - Commits atomically on green gate; triggers 3-strike circuit breaker on failure
# ==============================================================================

MAX_ITERATIONS=30
MAX_RETRIES_PER_TASK=3
DRY_RUN=false
NO_COMMIT=false
CLAUDE_MODEL=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --max-iterations) MAX_ITERATIONS="$2"; shift 2 ;;
    --max-retries) MAX_RETRIES_PER_TASK="$2"; shift 2 ;;
    --model) CLAUDE_MODEL="$2"; shift 2 ;;
    --dry-run) DRY_RUN=true; shift ;;
    --no-commit) NO_COMMIT=true; shift ;;
    *) echo "Unknown flag: $1" >&2; exit 1 ;;
  esac
done

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

if [[ ! -f "PLAN.md" || ! -f "CLAUDE.md" || ! -f "CONTRACTS.md" ]]; then
  echo "ERROR: Missing PLAN.md, CLAUDE.md, or CONTRACTS.md in $ROOT_DIR." >&2
  exit 1
fi

extract_next_task_line() {
  grep -m 1 -E '^- \[ \] \*\*T[0-9]{2}\*\*:' PLAN.md || true
}

CURRENT_TASK=""
CONSECUTIVE_FAILS=0
ITERATION=0

while [[ $ITERATION -lt $MAX_ITERATIONS ]]; do
  ITERATION=$((ITERATION + 1))

  if [[ -f "BLOCKER.md" ]]; then
    echo "CIRCUIT BREAKER ACTIVE: BLOCKER.md exists. Resolve blocker and delete BLOCKER.md to resume."
    exit 2
  fi

  NEXT_LINE="$(extract_next_task_line)"
  if [[ -z "$NEXT_LINE" ]]; then
    echo "ALL ATOMIC TASKS COMPLETE! Running final full gate..."
    ./scripts/verify-gate.sh all
    echo "SUCCESS: EU Omnibus Vault v0 passed all loop gates."
    exit 0
  fi

  TASK_ID="$(printf '%s' "$NEXT_LINE" | sed -E 's/^- \[ \] \*\*(T[0-9]{2})\*\*:.*/\1/')"
  TASK_TITLE="$(printf '%s' "$NEXT_LINE" | sed -E 's/^- \[ \] \*\*T[0-9]{2}\*\*: //')"

  if [[ "$TASK_ID" != "$CURRENT_TASK" ]]; then
    CURRENT_TASK="$TASK_ID"
    CONSECUTIVE_FAILS=0
    rm -f .loop-last-error.log
  fi

  echo ""
  echo "----------------------------------------------------------------"
  echo " LOOP ITERATION ${ITERATION}/${MAX_ITERATIONS} :: ${TASK_ID} — ${TASK_TITLE}"
  echo " Attempt $((CONSECUTIVE_FAILS + 1))/${MAX_RETRIES_PER_TASK}"
  echo "----------------------------------------------------------------"

  if [[ "$DRY_RUN" == "true" ]]; then
    echo "[DRY-RUN] Would invoke fresh Claude Code session for ${TASK_ID} and run ./scripts/verify-gate.sh ${TASK_ID}"
    exit 0
  fi

  if ! command -v claude >/dev/null 2>&1; then
    echo "ERROR: 'claude' CLI not found in PATH. Install Claude Code first." >&2
    exit 1
  fi

  ERROR_CONTEXT=""
  if [[ -f ".loop-last-error.log" ]]; then
    ERROR_CONTEXT="Previous attempt failed verification. Inspect .loop-last-error.log first and fix the root cause."
  fi

  PROMPT="You are running inside an automated fresh-context engineering loop.
Read CLAUDE.md, PLAN.md, CONTRACTS.md, and PROGRESS.md.
${ERROR_CONTEXT}

YOUR SINGLE ASSIGNMENT FOR THIS ITERATION:
Execute ONLY atomic task ${TASK_ID} (${TASK_TITLE}) from PLAN.md.

MANDATORY STEPS:
1. Write or update failing Vitest/Playwright tests FIRST for ${TASK_ID} and confirm they fail.
2. Implement the minimal, strict TypeScript code required to satisfy ${TASK_ID} and CONTRACTS.md.
3. Run ./scripts/verify-gate.sh ${TASK_ID} and fix any failures until it exits 0.
4. Check off ONLY ${TASK_ID} in PLAN.md (- [ ] -> - [x]).
5. Append a concise 3-5 line entry for ${TASK_ID} to PROGRESS.md (files created, key decisions, gotchas for future iterations).
6. Stop immediately after ${TASK_ID} passes. Do NOT start the next task."

  CLAUDE_ARGS=(-p "$PROMPT" --allowedTools "Read,Write,Edit,MultiEdit,Glob,Grep,Bash")
  if [[ -n "$CLAUDE_MODEL" ]]; then
    CLAUDE_ARGS+=(--model "$CLAUDE_MODEL")
  fi

  set +e
  claude "${CLAUDE_ARGS[@]}"
  CLAUDE_EXIT=$?
  set -e

  if [[ -f "BLOCKER.md" ]]; then
    echo "AGENT TRIGGERED CIRCUIT BREAKER (BLOCKER.md created). Halting loop."
    exit 2
  fi

  echo "Running external mechanical gate: ./scripts/verify-gate.sh ${TASK_ID}..."
  set +e
  ./scripts/verify-gate.sh "$TASK_ID" > .loop-last-error.log 2>&1
  GATE_EXIT=$?
  set -e

  if [[ $CLAUDE_EXIT -eq 0 && $GATE_EXIT -eq 0 ]] && grep -qE "^- \[x\] \*\*${TASK_ID}\*\*:" PLAN.md; then
    echo "PASS: ${TASK_ID} verified externally."
    rm -f .loop-last-error.log

    if [[ "$NO_COMMIT" == "false" ]] && git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
      git add -A
      if ! git diff --cached --quiet; then
        git commit -m "feat(omnibus): complete ${TASK_ID} - ${TASK_TITLE}"
        echo "COMMITTED: ${TASK_ID}"
      fi
    fi
    CONSECUTIVE_FAILS=0
  else
    CONSECUTIVE_FAILS=$((CONSECUTIVE_FAILS + 1))
    echo "FAIL: ${TASK_ID} did not pass external gate (claude_exit=${CLAUDE_EXIT}, gate_exit=${GATE_EXIT})."
    tail -n 30 .loop-last-error.log || true

    if [[ $CONSECUTIVE_FAILS -ge $MAX_RETRIES_PER_TASK ]]; then
      {
        echo "# BLOCKER.md — Loop Circuit Breaker Triggered"
        echo ""
        echo "- **Task**: ${TASK_ID} — ${TASK_TITLE}"
        echo "- **Attempts**: ${CONSECUTIVE_FAILS} consecutive failures"
        echo "- **Timestamp**: $(date -u +"%Y-%m-%dT%H:%M:%SZ")"
        echo ""
        echo "## Last Gate Output"
        echo '```text'
        tail -n 80 .loop-last-error.log || true
        echo '```'
      } > BLOCKER.md

      echo "CIRCUIT BREAKER TRIPPED on ${TASK_ID}. Wrote BLOCKER.md and halting."
      exit 2
    fi
  fi
done

echo "Reached --max-iterations (${MAX_ITERATIONS}) before completing all tasks. Re-run ./scripts/loop.sh to continue."
exit 1
