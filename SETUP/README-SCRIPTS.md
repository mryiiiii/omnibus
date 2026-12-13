# Shopify EU Omnibus Vault — Setup & Run Scripts (Steps 2–5)

Automated, idempotent bash scripts covering Steps 2 through 5 of the Shopify test environment and app setup.

## Included Scripts

| Script | Step | What It Automates |
| :--- | :--- | :--- |
| `step2-create-dev-store.sh` | **Step 2** | Verifies Shopify CLI >= 4.8 & login, creates the EU Dev Store (idempotent), prints store info & 4-item EU test data seeding checklist. |
| `step3-scaffold-and-install-kit.sh` | **Step 3** | Checks Node >= 22.12 & tools, scaffolds `shopify-app-template-react-router`, unpacks `shopify-omnibus-vault-loop-kit.zip`, generates `.env` + 64-char `CRON_SECRET`, installs Vitest & Playwright, validates oracle SHA-256, creates baseline Git commit. |
| `step4-configure-toml.sh` | **Step 4** | Backs up `shopify.app.toml`, idempotently writes `2026-10` webhooks (preserving `app/uninstalled` & `app/scopes_update`, adding `products/update` + all 3 GDPR T11 routes), `access_scopes`, and mandatory `[network_access] allowed_sources = []`, then validates the file. |
| `step5a-run-build-loop.sh` | **Step 5 (Phase A)** | Pre-flights `./scripts/loop.sh --dry-run`, checks `BLOCKER.md` and remaining tasks, and runs Claude Code autonomous loop batches. |
| `step5b-run-dev-store.sh` | **Step 5 (Phase B)** | Runs `npx prisma generate && npx prisma migrate dev`, normalizes store domain, displays the 5-step smoke test checklist, and starts `shopify app dev --store ...`. |

## Quick Execution Sequence

```bash
chmod +x step*.sh

# Step 2: Create EU Dev Store (select Advanced or Plus plan when prompted)
./step2-create-dev-store.sh --name omnibus-vault-dev-eu

# Step 3: Scaffold app + unpack loop starter kit + install test runners
./step3-scaffold-and-install-kit.sh \
  --app-dir omnibus-vault-app \
  --kit-zip /path/to/shopify-omnibus-vault-loop-kit.zip

# Step 4: Configure shopify.app.toml (2026-10, scopes, zero-JS network_access)
./step4-configure-toml.sh --app-dir omnibus-vault-app

# Step 5A: Run autonomous build loop (e.g. Milestone 1 = 4 iterations)
./step5a-run-build-loop.sh --app-dir omnibus-vault-app --max-iterations 4

# Step 5B: Migrate local DB & boot app against your Dev Store
./step5b-run-dev-store.sh --app-dir omnibus-vault-app --store omnibus-vault-dev-eu
```

All scripts support `--help` and `--dry-run` so you can preview every action safely before running.
