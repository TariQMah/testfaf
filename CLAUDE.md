# Claude Code Guidelines (`testfaf`)

Read and follow [AGENTS.md](./AGENTS.md) before making any change in this repository.

## Non-Negotiable Boundary Rule

`testfaf` (this repo) is strictly the **open-source, self-hosted** test runner for running tests fast on your own hardware. **`testfaf.dev`** is a completely separate hosted product maintained elsewhere.

- **Never** add multi-tenancy (`cfg.tenant`, `TenantPool`, `acct_*`), billing/plans/quotas/subscriptions (`402`, Stripe `checkoutUrl`), `src/hosted/`, `deploy/hosted/`, VPS systemd units, or `testfaf-web` integration to this repo.
- **Never** default CLI commands, `action.yml`, or docs to `https://testfaf.dev` or `tfaf_live_*` keys; default to self-hosted (`http://127.0.0.1:8787` or user-supplied `--url` / `TESTFAF_URL` and `TESTFAF_API_TOKEN`).
- **Never** branch core services (`src/config.ts`, `src/services/*`, `src/sandbox/*`, `deploy/cloudflare/*`) on hosted vs. self-hosted mode.
