# EU Omnibus Vault & Promo Simulator — Loop Engineering Starter Kit (v2)

Production-grade **Loop Engineering** harness for **Claude Code** to autonomously build a **100% deterministic, zero-LLM, back-office Shopify app** for EU Omnibus compliance (Art. L. 112-1-1 FR, Directive 98/6/CE Art. 6bis, CJEU *Aldi Süd* C-330/23).

## What Makes v2 True Loop Engineering

| Layer | Files | Mechanical Guarantee |
| :--- | :--- | :--- |
| **Claude Code Hooks** | `.claude/settings.json`, `.claude/hooks/*.sh` | `PreToolUse` physically blocks edits or shell writes to `fixtures/omnibus.cases.json` and harness scripts. `Stop` hook blocks turn completion on checksum drift or `.skip`/`@ts-ignore`. |
| **Mechanical Gate** | `scripts/verify-gate.sh`, `fixtures/.checksums.sha256` | Verifies oracle SHA-256 (`24990525187a...`), scans for anti-cheating tokens, enforces zero-REST & integer-cents, runs `typecheck`, `lint`, targeted Vitest/Playwright suites, and `build`. |
| **Fresh-Context External Loop** | `scripts/loop.sh` | Runs a clean-context **Ralph Loop**: picks next unchecked task `Txx`, runs Claude Code, independently executes `verify-gate.sh Txx`, commits atomically on green, or trips a 3-strike circuit breaker (`BLOCKER.md`). |
| **Atomic Task Graph & Memory** | `PLAN.md` (`T01`–`T20`), `PROGRESS.md` | 20 small tasks (1 task = 1 context = 1 commit) + append-only handoff memory preventing context rot. |
| **Pinned Spec & Oracle** | `CLAUDE.md`, `CONTRACTS.md`, `fixtures/omnibus.cases.json` | Regulator-audited legal invariants, GraphQL `2026-10` schemas, and 30 read-only test scenarios. |

---

## Step-by-Step Setup

### 1. Free Shopify Partner Setup (0 €)
1. Create a free **Shopify Partner** account (`partners.shopify.com`).
2. Create a free **Dev Store** (select *Advanced* or *Plus* to test Shopify Markets & Flow).

### 2. Scaffold the 2026 Shopify App & Initialize Git
```bash
npm init @shopify/app@latest
# Select: Start with React Router (TypeScript)
cd <your-app-folder>
git init
```

### 3. Unzip This Starter Kit Into the Repo Root
```bash
unzip -o shopify-omnibus-vault-starter-kit-v2.zip -d .
chmod +x .claude/hooks/*.sh scripts/*.sh
git add -A && git commit -m "chore: bootstrap EU Omnibus Vault loop engineering harness v2"
```

### 4. Install Test Dependencies (Vitest + Playwright)
```bash
npm install -D vitest @playwright/test
npx playwright install chromium
```

### 5. Configure `.env`
```env
DATABASE_URL="file:./dev.sqlite"
RFC3161_TSA_URL="https://freetsa.org/tsr"
RFC3161_ENABLED="true"
CRON_SECRET="replace-with-strong-random-hex"
```

---

## Running the Engineering Loop

### Option A — Fully Autonomous Fresh-Context Loop (Recommended)
Preview what the harness will execute first:
```bash
./scripts/loop.sh --dry-run
```

Then run a batch of atomic tasks (e.g. all of Milestone 1 = 4 iterations):
```bash
./scripts/loop.sh --max-iterations 4
```

Each task (`T01` -> `T02` -> `T03` -> `T04`) runs in a **fresh Claude Code context**, is verified independently by `./scripts/verify-gate.sh Txx`, appends handoff learnings to `PROGRESS.md`, and creates an atomic Git commit. If the same task fails 3 times consecutively, the harness writes `BLOCKER.md` and halts cleanly.

### Option B — Supervised Task-by-Task Mode
Open Claude Code interactively (`.claude/settings.json` hooks are still active!) and run:
```text
Read CLAUDE.md, PLAN.md, CONTRACTS.md, and PROGRESS.md.
Execute ONLY the next unchecked task in PLAN.md (starting with T01).
Write failing tests first, implement minimal code, pass ./scripts/verify-gate.sh T01, check off T01 in PLAN.md, and append a concise handoff entry to PROGRESS.md.
```

---

## Local Dev Store Verification (`shopify app dev`)
Once `T01`–`T20` are green and `./scripts/verify-gate.sh all` exits `0`:
1. **Day-1 Cold Start Kill**: Install on a Dev Store with 2–3 orders from the last 30 days -> confirm 30-day Orders Bootstrap populates historical floors in `< 2 minutes` with 0 customer PII stored.
2. **Shadow Mode**: Trigger a non-compliant promo (`100 € -> 70 € -> 100 € -> 60 €` barring `100 €`) -> confirm zero automatic price mutation, `DEVIATION` (`+30 €` gap, max `-14 %`, exact `nextSafeDate`).
3. **Simulator & Cooldown**: Simulate Singles Day (Nov 11) + Black Friday (Nov 27) -> confirm collision detection and 0 rows written to `PriceEvent`.
4. **1-Click Alignment + Rollback**: Align 1 deviating SKU -> verify in Shopify Admin -> click **Rollback** -> confirm original `compareAtPrice` restored.
5. **DGCCRF Audit Export & Vault Integrity**: Export a targeted 1-SKU dossier and click **Verify Vault Integrity** -> confirm valid SHA-256 chain + RFC 3161 anchor.
