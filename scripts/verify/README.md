# dugong-verify

Local isolated verification harness for dugong (`docs/dugong-2.0/` step A1). Starts an isolated temporary hub, web frontend, and persistent Playwright Chromium driver without touching online hubs (`3006` / `3008`) or user data directories (`~/.dugong`, `~/.pitwall*`).

## Quick start

```bash
bun run verify -- up --seed pilot-lanes
bun run verify -- doctor
bun run verify -- goto /sessions --wait-text "Pilot: CI Failure Card"
bun run verify -- screenshot pilot-lanes
bun run verify -- click --text "Pilot: CI Failure Card"
bun run verify -- assert --text "PR #101 CI failed" --no-console-errors --no-page-errors --no-failed-requests
bun run verify -- network-log --failed
bun run verify -- evidence
bun run verify -- down
```

Or invoke `./scripts/verify/dugong-verify <command>` directly.

## Commands

- `up` — Allocate free loopback ports (never `3006`/`3008`), create an isolated temp `DUGONG_HOME`, optionally pre-seed SQLite (`--seed <preset>` or `--file <json>`), start isolated hub + Vite web (or `--mode built` for hub-served `web/dist`) + browser driver.
- `down` — Gracefully shut down browser driver, web server, and hub by exact PID/process group (never `pkill`), verify zero surviving processes, and remove temp state (`--keep-evidence` preserves the evidence directory).
- `status` — Show instance URLs, PIDs, liveness, and evidence path.
- `doctor` — Check Chromium resolution, online-isolation guards (ports, `DUGONG_HOME`/`DB_PATH`, browser origin), source-vs-build freshness (hub process age vs `hub/src` + `shared/src`, `web/dist` vs `web/src` + `shared/src`), hub `/health` + `/api/auth`, and web HTTP health.
- `seed [preset]` — Seed isolated SQLite DB (`empty`, `basic`, `pilot-lanes`, `codex-session`, `bug-reports`, or `--file <json>`, with optional `--reset`) and restart the isolated hub on the same port so `SessionCache` reloads cleanly.
- `goto <path-or-url>` — Navigate the isolated browser (refuses online ports or external origins unless `--allow-external`). Supports `--wait-text`, `--wait-selector`, `--workspace-user`, `--clear-logs`.
- `click` / `fill` / `press` / `wait` / `reload` — Drive real user interactions in the persistent browser session.
- `screenshot [name]` — Save PNG under `<evidenceDir>/screenshots/` (or `--out <path>`) with SHA-256 and metadata.
- `assert` — Evaluate visible/absent text & selectors, URL/title substrings, and console/page/network error checks; records structured results.
- `network-log` / `console-log` — Inspect or clear recorded browser requests and console/page errors (tokens redacted).
- `evidence` — Aggregate `steps`, `screenshots`, `assertions`, `network`, `console`, `seeds`, and latest `doctor` report into `evidence.json`.

## Isolation & browser discovery

- Subprocesses run with a minimal environment whitelist (`DUGONG_API_URL`, `DUGONG_HOME`, `DB_PATH`, `CLI_API_TOKEN`, push/notification tokens are stripped).
- Default `--instance` is hashed from the current worktree root so parallel worktrees on the same machine do not collide.
- Chromium resolution checks `PLAYWRIGHT_CHROME_PATH`, Playwright's default `chromium.executablePath()`, cached builds under `PLAYWRIGHT_BROWSERS_PATH` / `~/.cache/ms-playwright`, and system Chromium binaries without downloading external binaries.
